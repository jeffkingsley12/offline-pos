'use strict';

/**
 * Main Express server
 *
 * Startup order:
 *   1. Initialize master DB and analytics DB (fail-fast)
 *   2. Mount all route groups
 *   3. Start background workers (outbox, billing cron)
 *   4. Begin accepting HTTP connections
 *
 * Graceful shutdown:
 *   SIGTERM / SIGINT → stop accepting → stop workers → close DBs → exit(0)
 *   Forced exit after 15 s if graceful path hangs.
 */

const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { nanoid } = require('nanoid');

// ── Error Handling Infrastructure ─────────────────────────────────────────────
const AppError = require('./lib/error/AppError');
const logger = require('./lib/error/logger');
const globalErrorHandler = require('./middleware/errorHandler')();

// ── Core infrastructure ───────────────────────────────────────────────────────
const { getMasterDb } = require('./lib/masterDb');
const { getAnalyticsDb } = require('./lib/analyticsDb');
const { getOrCreateTenantDb, startIdleCleanupWorker } = require('./lib/dbPool');
const { TenantSafeAnalytics, AdminAnalytics } = require('./lib/TenantSafeAnalytics');
const { JWT_SECRET, BCRYPT_SALT_ROUNDS } = require('./lib/config');

// ── Services ──────────────────────────────────────────────────────────────────
const {
    signupFlow,
    login,
    verifyToken,
    registerStaff,
    listStaff
} = require('./services/signupFlow');
const { unifiedSignup, upgradeToSupplier } = require('./services/unifiedSignup');
const analyticsService = require('./services/analyticsService');
const auditService = require('./services/auditService');
const { startBillingCron, stopBillingCron } = require('./services/billingCron');
const { startOutboxWorker, stopOutboxWorker } = require('./services/outboxWorker');
const { startDirtyWindowReconciler, stopDirtyWindowReconciler } = require('./services/dirtyWindowReconciler');
const paymentService = require('./services/paymentService');
const { provisionTenant, deleteTenant } = require('./services/provisionTenant');
const { generateEODReport } = require('./services/reportService');
const ledgerService = require('./services/ledgerService');
const { initSocket, broadcast, closeSocket } = require('./lib/socket');
const { PNCounter } = require('./lib/crdt');
const { serverHLC, HLC } = require('./lib/hlc');
const { startBackupScheduler, stopBackupScheduler, backupAll, listBackups } = require('./lib/backup');

// ── Middleware ─────────────────────────────────────────────────────────────────
const {
    authMiddleware,
    tenantContext,
    requireRole
} = require('./middleware/auth');
const asyncHandler = require('./middleware/asyncHandler');
const {
    checkTenantAccess,
    trackApiUsage,
    checkRateLimit,
    PLAN_CONFIG
} = require('./middleware/billing');

// ── App setup ─────────────────────────────────────────────────────────────────
const app = express();
const PORT = process.env.PORT || 3001;
const HOST = process.env.HOST || '0.0.0.0';

// Security headers omitted (helmet not installed)

// CORS — allow both localhost variants so the CRA/Vite dev server and any deployed
// front-end can reach the API.  In production set CORS_ORIGIN explicitly.
// NOTE: WebSocket connections bypass the Vite proxy and connect directly to port 3001,
// so we must include port 5173 in the whitelist.
const allowedOrigins = (process.env.CORS_ORIGIN || 'http://localhost:3000,http://127.0.0.1:3000,http://localhost:5173,http://127.0.0.1:5173')
    .split(',')
    .map(o => o.trim());

app.use(cors({
    origin: (origin, cb) => {
        // Allow same-origin (server-side) requests where origin is undefined.
        if (!origin || allowedOrigins.includes(origin)) return cb(null, true);
        cb(new Error(`CORS: origin ${origin} not allowed`));
    },
    credentials: true
}));

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// Attach a per-request trace ID for log correlation.
app.use((req, _res, next) => {
    req.requestId = crypto.randomUUID();
    next();
});

// ─────────────────────────────────────────────────────────────────────────────
// Health check  (unauthenticated — used by load-balancers / Docker HEALTHCHECK)
// ─────────────────────────────────────────────────────────────────────────────
app.get('/health', (_req, res) => {
    res.json({
        status: 'ok',
        timestamp: new Date().toISOString(),
        version: process.env.npm_package_version || '1.0.0'
    });
});

// ═════════════════════════════════════════════════════════════════════════════
// AUTH ROUTES   /auth/*
// ═════════════════════════════════════════════════════════════════════════════
const authRouter = express.Router();

// POST /auth/signup — legacy retailer-only signup
authRouter.post('/signup', async (req, res) => {
    const { email, password, businessName, phone, role, location } = req.body;
    if (!email || !password || !businessName) {
        return res.status(400).json({ error: 'email, password, and businessName are required' });
    }
    try {
        const result = await signupFlow({ email, password, businessName, phone, role, location });
        res.status(201).json(result);
    } catch (err) {
        if (err.code === 'EMAIL_EXISTS') return res.status(409).json({ error: err.message, code: err.code });
        console.error('❌ Signup error:', err);
        res.status(500).json({ error: 'Signup failed' });
    }
});

// POST /auth/signup-unified — retailer / supplier / hybrid
authRouter.post('/signup-unified', async (req, res) => {
    const { email, password, businessName } = req.body;
    if (!email || !password || !businessName) {
        return res.status(400).json({ error: 'email, password, and businessName are required' });
    }
    try {
        const result = await unifiedSignup(req.body);
        res.status(201).json(result);
    } catch (err) {
        if (err.code === 'EMAIL_EXISTS') return res.status(409).json({ error: err.message, code: err.code });
        console.error('❌ Unified signup error:', err);
        res.status(500).json({ error: 'Signup failed' });
    }
});

// POST /auth/upgrade-to-supplier
authRouter.post('/upgrade-to-supplier', authMiddleware, async (req, res) => {
    try {
        const result = await upgradeToSupplier(req.user.userId, req.body);
        res.json(result);
    } catch (err) {
        if (err.message === 'Already registered as supplier') return res.status(409).json({ error: err.message });
        console.error('❌ Upgrade error:', err);
        res.status(500).json({ error: 'Upgrade failed' });
    }
});

// POST /auth/login
authRouter.post('/login', async (req, res) => {
    const { email, password } = req.body;
    if (!email || !password) return res.status(400).json({ error: 'email and password are required' });
    try {
        const result = await login({ email, password });
        res.json(result);
    } catch (err) {
        if (err.code === 'INVALID_CREDENTIALS') return res.status(401).json({ error: err.message, code: err.code });
        console.error('❌ Login error:', err);
        res.status(500).json({ error: 'Login failed' });
    }
});

// GET /auth/me — fetch fresh user context (used after page reload)
authRouter.get('/me', authMiddleware, (req, res) => {
    console.log(`🔍 [AUTH] /me request for userId: ${req.user.userId}`);
    const masterDb = getMasterDb();
    const user = masterDb.prepare(`
        SELECT u.id, u.email, u.role, u.phone, u.tenant_id,
               t.name AS business_name, t.currency, t.location
        FROM users u
        JOIN tenants t ON u.tenant_id = t.id
        WHERE u.id = ?
    `).get(req.user.userId);

    if (!user) {
        console.warn(`⚠️ [AUTH] User not found in DB for id: ${req.user.userId}`);
        return res.status(404).json({ error: 'User not found' });
    }

    res.json({
        id: user.id,
        email: user.email,
        role: user.role,
        phone: user.phone,
        tenantId: user.tenant_id,
        businessName: user.business_name,
        currency: user.currency,
        location: user.location
    });
});


// GET /auth/staff
authRouter.get('/staff', authMiddleware, (req, res) => {
    res.json(listStaff(req.user.tenantId));
});

// POST /auth/register-staff
authRouter.post('/register-staff', authMiddleware, requireRole(['owner', 'manager']), async (req, res) => {
    const { email, password, phone, role } = req.body;
    if (!email || !password) return res.status(400).json({ error: 'email and password are required' });
    try {
        const result = await registerStaff({ email, password, phone, role, tenantId: req.user.tenantId });
        res.status(201).json(result);
    } catch (err) {
        if (err.code === 'EMAIL_EXISTS') return res.status(409).json({ error: err.message, code: err.code });
        console.error('❌ Register staff error:', err);
        res.status(500).json({ error: 'Failed to register staff member' });
    }
});

app.use('/api/auth', authRouter);

// ═════════════════════════════════════════════════════════════════════════════
// TENANT MIDDLEWARE STACK  (reused by products / sales / analytics / inventory)
// ═════════════════════════════════════════════════════════════════════════════
const tenantGuard = [authMiddleware, tenantContext, checkTenantAccess, trackApiUsage, checkRateLimit];

// ═════════════════════════════════════════════════════════════════════════════
// PRODUCTS ROUTES   /products/*
// ═════════════════════════════════════════════════════════════════════════════
const productsRouter = express.Router();
productsRouter.use(...tenantGuard);

// GET /products
productsRouter.get('/', (req, res) => {
    const { search, category, limit = 100, lastId, lowStock } = req.query;

    let sql = 'SELECT * FROM products WHERE deleted_at IS NULL';
    const params = [];

    if (search) {
        const term = `%${search}%`;
        sql += ' AND (name LIKE ? OR sku LIKE ? OR barcode LIKE ?)';
        params.push(term, term, term);
    }
    if (category) { sql += ' AND category = ?'; params.push(category); }
    if (lowStock === 'true') { sql += ' AND stock <= low_stock_threshold'; }

    // Use cursor-based pagination for better scalability
    if (lastId) {
        sql += ' AND id > ?';
        params.push(lastId);
    }

    sql += ' ORDER BY id ASC LIMIT ?';
    params.push(Number(limit));

    const products = req.db.prepare(sql).all(...params);
    const total = req.db.prepare('SELECT COUNT(*) AS count FROM products WHERE deleted_at IS NULL').get().count;
    res.json({ products, total });
});

// GET /products/low-stock  — must precede /:id to avoid route clash
productsRouter.get('/low-stock', (req, res) => {
    try {
        const products = req.db.prepare(`
            SELECT * FROM products
            WHERE deleted_at IS NULL AND stock <= low_stock_threshold
            ORDER BY stock ASC
        `).all();
        res.json({ products });
    } catch (error) {
        console.error('Low-stock fetch error:', error);
        res.status(500).json({ error: 'Failed to load low stock products', details: error.message });
    }
});

// GET /products/:id  — single product lookup
productsRouter.get('/:id', (req, res) => {
    const product = req.db.prepare(
        'SELECT * FROM products WHERE id = ? AND deleted_at IS NULL'
    ).get(req.params.id);
    if (!product) return res.status(404).json({ error: 'Product not found' });
    res.json(product);
});

// POST /products
productsRouter.post('/', (req, res) => {
    const { name, sku, barcode, category, price, cost_price, stock, low_stock_threshold, base_unit } = req.body;
    if (!name) return res.status(400).json({ error: 'Product name is required' });

    const id = nanoid();
    const now = new Date().toISOString();

    try {
        const parsedPrice = price !== undefined ? Number(price) : 0;
        const parsedCostPrice = cost_price !== undefined ? Number(cost_price) : 0;
        const parsedStock = stock !== undefined ? Number(stock) : 0;
        const parsedLowStockThreshold = low_stock_threshold !== undefined ? Number(low_stock_threshold) : 5;

        req.db.transaction(() => {
            req.db.prepare(`
                INSERT INTO products (id, name, sku, barcode, category, price, cost_price,
                                      stock, low_stock_threshold, base_unit, created_at, updated_at, updated_hlc)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(id, name, sku || null, barcode || null, category || null,
                parsedPrice, parsedCostPrice, parsedStock, parsedLowStockThreshold,
                base_unit || 'pcs', now, now, serverHLC.now());

            auditService.logAction(req.db, {
                tenantId: req.user.tenantId,
                userId: req.user.userId, action: 'product.created',
                entityType: 'product', entityId: id, payload: { name, sku }
            });
        })();

        res.status(201).json(req.db.prepare('SELECT * FROM products WHERE id = ?').get(id));
    } catch (err) {
        if (err.message.includes('UNIQUE constraint')) {
            return res.status(409).json({ error: 'SKU or barcode already exists' });
        }
        console.error('❌ Create product error:', err);
        res.status(500).json({ error: 'Failed to create product' });
    }
});

// PUT /products/:id
productsRouter.put('/:id', (req, res) => {
    const existing = req.db.prepare('SELECT id FROM products WHERE id = ? AND deleted_at IS NULL').get(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Product not found' });

    const { name, sku, barcode, category, price, cost_price, stock, low_stock_threshold, base_unit } = req.body;
    const now = new Date().toISOString();
    try {
        const parsedPrice = price !== undefined ? Number(price) : null;
        const parsedCostPrice = cost_price !== undefined ? Number(cost_price) : null;
        const parsedStock = stock !== undefined ? Number(stock) : null;
        const parsedLowStockThreshold = low_stock_threshold !== undefined ? Number(low_stock_threshold) : null;

        const product = req.db.prepare('SELECT stock, stock_crdt, updated_hlc FROM products WHERE id = ?').get(req.params.id);
        const hlc = serverHLC.now();
        let crdtUpdate = ', updated_hlc = ?';
        const crdtParams = [hlc];

        if (parsedStock !== null && parsedStock !== product.stock) {
            const delta = parsedStock - product.stock;
            let crdt;
            if (product.stock_crdt) {
                try {
                    crdt = PNCounter.fromJSON(JSON.parse(product.stock_crdt));
                } catch (e) {
                    crdt = new PNCounter();
                    crdt.increment('initial', product.stock, product.updated_hlc || HLC.ZERO);
                }
            } else {
                crdt = new PNCounter();
                crdt.increment('initial', product.stock, product.updated_hlc || HLC.ZERO);
            }
            
            if (delta > 0) crdt.increment('server', delta, hlc);
            else if (delta < 0) crdt.decrement('server', Math.abs(delta), hlc);
            
            crdtUpdate = ', stock_crdt = ?, updated_hlc = ?';
            crdtParams.unshift(JSON.stringify(crdt.toJSON()));
        }

        req.db.prepare(`
            UPDATE products SET
                name                = COALESCE(?, name),
                sku                 = COALESCE(?, sku),
                barcode             = COALESCE(?, barcode),
                category            = COALESCE(?, category),
                price               = COALESCE(?, price),
                cost_price          = COALESCE(?, cost_price),
                stock               = COALESCE(?, stock),
                low_stock_threshold = COALESCE(?, low_stock_threshold),
                base_unit           = COALESCE(?, base_unit),
                updated_at          = ?
                ${crdtUpdate}
            WHERE id = ? AND deleted_at IS NULL
        `).run(name || null, sku || null, barcode || null, category || null,
            parsedPrice, parsedCostPrice, parsedStock, parsedLowStockThreshold,
            base_unit || null, now, ...crdtParams, req.params.id);

        auditService.logAction(req.db, {
            tenantId: req.user.tenantId,
            userId: req.user.userId, action: 'product.updated',
            entityType: 'product', entityId: req.params.id, payload: req.body
        });

        res.json(req.db.prepare('SELECT * FROM products WHERE id = ?').get(req.params.id));
    } catch (err) {
        console.error('❌ Update product error:', err);
        res.status(500).json({ error: 'Failed to update product' });
    }
});

// DELETE /products/:id  (soft delete — preserves sales history)
productsRouter.delete('/:id', (req, res) => {
    const existing = req.db.prepare('SELECT id FROM products WHERE id = ? AND deleted_at IS NULL').get(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Product not found' });

    req.db.prepare('UPDATE products SET deleted_at = ?, updated_hlc = ? WHERE id = ?').run(
        new Date().toISOString(), 
        serverHLC.now(),
        req.params.id
    );
    auditService.logAction(req.db, { tenantId: req.user.tenantId, userId: req.user.userId, action: 'product.deleted', entityType: 'product', entityId: req.params.id });
    res.json({ success: true });
});

app.use('/api/products', productsRouter);

// ═════════════════════════════════════════════════════════════════════════════
// SALES ROUTES   /sales/*
// ═════════════════════════════════════════════════════════════════════════════
const salesRouter = express.Router();

salesRouter.use(...tenantGuard);

// GET /sales/stats/summary  — must precede /:id
salesRouter.get('/stats/summary', (req, res) => {
    const { period = 'today' } = req.query;
    const analyticsDb = getAnalyticsDb();
    const tenantId = req.user.tenantId;
    const now = new Date();

    const fromDate = period === 'week'
        ? new Date(now - 7 * 24 * 60 * 60 * 1000).toISOString().split('T')[0]
        : period === 'month'
            ? new Date(now.getFullYear(), now.getMonth(), 1).toISOString().split('T')[0]
            : now.toISOString().split('T')[0]; // today

    const stats = analyticsDb.prepare(`
        SELECT COALESCE(SUM(total_sales),  0) AS total_revenue,
               COALESCE(SUM(order_count),  0) AS total_orders,
               COALESCE(SUM(total_profit), 0) AS total_profit
        FROM daily_sales WHERE tenant_id = ? AND date >= ?
    `).get(tenantId, fromDate);

    res.json(stats || { total_revenue: 0, total_orders: 0, total_profit: 0 });
});

// GET /sales
salesRouter.get('/', (req, res) => {
    const { limit = 50, lastDate, from, to, cashier_id } = req.query;
    let sql = 'SELECT * FROM sales WHERE deleted_at IS NULL';
    const params = [];

    if (from) { sql += ' AND created_at >= ?'; params.push(from); }
    if (to) { sql += ' AND created_at <= ?'; params.push(to); }
    if (cashier_id) { sql += ' AND cashier_id = ?'; params.push(cashier_id); }

    if (lastDate) {
        sql += ' AND created_at < ?';
        params.push(lastDate);
    }

    sql += ' ORDER BY created_at DESC LIMIT ?';
    params.push(Number(limit));

    const sales = req.db.prepare(sql).all(...params).map(sale => {
        const items = req.db.prepare(`
            SELECT si.*, p.name AS product_name
            FROM sale_items si LEFT JOIN products p ON si.product_id = p.id
            WHERE si.sale_id = ?
        `).all(sale.id);
        return { ...sale, items };
    });

    // Return shape matches what syncEngine.fullSync expects: { sales: [...] }
    res.json({ sales });
});

// GET /sales/:id
salesRouter.get('/:id', (req, res) => {
    const sale = req.db.prepare('SELECT * FROM sales WHERE id = ? AND deleted_at IS NULL').get(req.params.id);
    if (!sale) return res.status(404).json({ error: 'Sale not found' });

    const items = req.db.prepare(`
        SELECT si.*, p.name AS product_name
        FROM sale_items si LEFT JOIN products p ON si.product_id = p.id
        WHERE si.sale_id = ?
    `).all(sale.id);

    res.json({ ...sale, items });
});

// POST /sales - Atomic transaction with race-condition protection
salesRouter.post('/', (req, res) => {
    const { items, payment_method, customer_id, notes } = req.body;
    if (!Array.isArray(items) || items.length === 0) {
        return res.status(400).json({ error: 'items must be a non-empty array' });
    }

    const saleId = nanoid();
    const now = new Date().toISOString();

    try {
        const result = req.db.transaction(() => {
            let totalAmount = 0;
            let totalCost = 0;
            const enrichedItems = [];

            for (const item of items) {
                // 1. Fetch product INSIDE transaction for atomicity
                const product = req.db.prepare(
                    'SELECT *, stock_crdt, updated_hlc FROM products WHERE id = ? AND deleted_at IS NULL'
                ).get(item.product_id);

                if (!product) {
                    throw Object.assign(new Error(`Product not found: ${item.product_id}`), { code: 'PRODUCT_NOT_FOUND' });
                }

                // Reject placeholder products created during incomplete sync
                if (!product.name || product.name === 'Unknown Product') {
                    throw Object.assign(new Error(`Invalid product (ID: ${item.product_id}). Please check product data.`), { code: 'INVALID_PRODUCT' });
                }

                const quantity = Number(item.quantity) || 0;

                // 2. Atomic Stock Check - inside transaction prevents race condition
                if (product.stock < quantity) {
                    throw Object.assign(new Error(`Insufficient stock for ${product.name}`), { code: 'INSUFFICIENT_STOCK' });
                }

                const unitPrice = item.unit_price !== undefined ? Number(item.unit_price) : product.price;
                const unitCost = product.cost_price || 0;
                const totalPrice = unitPrice * quantity;
                const itemCost = unitCost * quantity;
                totalAmount += totalPrice;
                totalCost += itemCost;

                // 3. Update Inventory atomically with CRDT support
                console.log(`🔍 [DEBUG POST /sales] DEDUCTING: product=${item.product_id}, name=${product.name}, oldStock=${product.stock}, qty=${quantity}`);
                
                let crdt;
                if (product.stock_crdt) {
                    try {
                        crdt = PNCounter.fromJSON(JSON.parse(product.stock_crdt));
                    } catch (e) {
                        crdt = new PNCounter();
                        crdt.increment('initial', product.stock, product.updated_hlc || HLC.ZERO);
                    }
                } else {
                    crdt = new PNCounter();
                    crdt.increment('initial', product.stock, product.updated_hlc || HLC.ZERO);
                }
                
                const hlc = serverHLC.now();
                crdt.decrement('server', quantity, hlc);
                
                req.db.prepare('UPDATE products SET stock = stock - ?, stock_crdt = ?, updated_at = ?, updated_hlc = ? WHERE id = ?')
                    .run(quantity, JSON.stringify(crdt.toJSON()), now, hlc, item.product_id);

                // 4. Record Line Item
                req.db.prepare(`
                    INSERT INTO sale_items (id, sale_id, product_id, quantity, unit_price, unit_cost, total_price, total_cost)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                `).run(nanoid(), saleId, item.product_id, quantity, unitPrice, unitCost, totalPrice, itemCost);

                enrichedItems.push({ ...item, product, quantity, unitPrice, unitCost, totalPrice });
            }

            // 5. Insert Sale Header
            req.db.prepare(`
                INSERT INTO sales (id, cashier_id, customer_id, total_amount, payment_method, notes, created_at, updated_at, updated_hlc)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(saleId, req.user.userId, customer_id || null, totalAmount, payment_method || 'cash', notes || null, now, now, serverHLC.now());

            // 5b. Update cash shift if payment was in cash
            if ((payment_method === 'cash' || !payment_method) && totalAmount > 0) {
                try {
                    req.db.prepare('UPDATE cash_shifts SET total_cash_sales = total_cash_sales + ? WHERE user_id = ? AND is_closed = 0')
                        .run(totalAmount, req.user.userId);
                } catch (_) {}
            }

            // 6. Ledger Entries (Double-Entry)
            if (totalAmount > 0) {
                ledgerService.recordTransaction(req.db, {
                    entries: [
                        { accountId: ledgerService.ACCOUNTS.CASH, type: 'DEBIT', amount: totalAmount, description: `Sale ${saleId}` },
                        { accountId: ledgerService.ACCOUNTS.SALES, type: 'CREDIT', amount: totalAmount, description: `Sale ${saleId}` },
                        { accountId: ledgerService.ACCOUNTS.COGS, type: 'DEBIT', amount: totalCost, description: `COGS ${saleId}` },
                        { accountId: ledgerService.ACCOUNTS.INVENTORY, type: 'CREDIT', amount: totalCost, description: `Inventory reduction ${saleId}` }
                    ],
                    referenceType: 'SALE',
                    referenceId: saleId
                });
            }

            // 7. Queue outbox event for async analytics
            req.db.prepare(`
                INSERT INTO outbox_events (id, type, payload, created_at)
                VALUES (?, ?, ?, ?)
            `).run(
                nanoid(), 'sale.created',
                JSON.stringify({
                    sale: { id: saleId, total_amount: totalAmount, created_at: now, cashier_id: req.user.userId },
                    items: enrichedItems.map(i => ({
                        product_id: i.product_id,
                        product_name: i.product.name,
                        quantity: i.quantity,
                        unit_price: i.unitPrice,
                        unit_cost: i.unitCost,
                        total_price: i.totalPrice
                    }))
                }),
                now
            );

            auditService.logAction(req.db, {
                tenantId: req.user.tenantId,
                userId: req.user.userId, action: 'sale.created',
                entityType: 'sale', entityId: saleId,
                payload: { total_amount: totalAmount, item_count: items.length }
            });

            return { saleId, totalAmount };
        })();

        res.status(201).json({ id: result.saleId, total_amount: result.totalAmount, created_at: now });

        // 8. Real-time broadcast to other clients in same tenant
        broadcast(req.user.tenantId, req.user.userId, {
            type: 'sale_created',
            saleId: result.saleId,
            totalAmount: result.totalAmount,
            timestamp: now
        });
    } catch (err) {
        if (err.code === 'PRODUCT_NOT_FOUND' || err.code === 'INSUFFICIENT_STOCK') {
            return res.status(400).json({ error: err.message, code: err.code });
        }
        console.error('❌ Create sale error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
});

app.use('/api/sales', salesRouter);

// ═════════════════════════════════════════════════════════════════════════════
// ANALYTICS ROUTES   /analytics/*
// ═════════════════════════════════════════════════════════════════════════════
const analyticsRouter = express.Router();
// Rate limiting excluded — analytics is read-only and heavier queries are
// acceptable.  We still enforce billing gate and usage tracking.
analyticsRouter.use(authMiddleware, tenantContext, checkTenantAccess, trackApiUsage);

// GET /analytics/overview
analyticsRouter.get('/overview', (req, res) => {
    try {
        const tenantId = req.user.tenantId;
        
        const todayStats = TenantSafeAnalytics.getTodayStats(tenantId);
        const allTime = TenantSafeAnalytics.getAllTimeStats(tenantId);
        
        const productCount = req.db.prepare('SELECT COUNT(*) AS c FROM products  WHERE deleted_at IS NULL').get().c;
        const customerCount = req.db.prepare('SELECT COUNT(*) AS c FROM customers WHERE deleted_at IS NULL').get()?.c || 0;

        res.json({
            today: todayStats || { todayRevenue: 0, todayOrders: 0, todayProfit: 0 },
            allTime: allTime || { totalRevenue: 0, totalOrders: 0, totalProfit: 0 },
            productCount,
            customerCount
        });
    } catch (error) {
        console.error('Analytics overview error:', error);
        res.status(500).json({ error: 'Failed to load overview', details: error.message });
    }
});

// GET /analytics/timeseries
analyticsRouter.get('/timeseries', (req, res) => {
    try {
        const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 365);
        res.json(TenantSafeAnalytics.getTimeSeries(req.user.tenantId, days));
    } catch (error) {
        console.error('Analytics timeseries error:', error);
        res.status(500).json({ error: 'Failed to load timeseries', details: error.message });
    }
});

// GET /analytics/top-products
analyticsRouter.get('/top-products', (req, res) => {
    try {
        const limit = Math.min(Number(req.query.limit) || 5, 50);
        res.json(TenantSafeAnalytics.getTopProducts(req.user.tenantId, limit));
    } catch (error) {
        console.error('Analytics top-products error:', error);
        res.status(500).json({ error: 'Failed to load top products', details: error.message });
    }
});

// GET /analytics/hourly
analyticsRouter.get('/hourly', (req, res) => {
    try {
        const days = Math.min(Number(req.query.days) || 7, 30);
        res.json(TenantSafeAnalytics.getHourlyDistribution(req.user.tenantId, days));
    } catch (error) {
        console.error('Analytics hourly error:', error);
        res.status(500).json({ error: 'Failed to load hourly data', details: error.message });
    }
});

// GET /analytics/dashboard
analyticsRouter.get('/dashboard', (req, res) => {
    try {
        const tenantId = req.user.tenantId;
        const days = Math.min(Number(req.query.days) || 30, 365);
        const from = new Date(Date.now() - days * 864e5).toISOString().split('T')[0];

        // Get payment methods from tenant DB (physically isolated)
        const paymentMethods = req.db.prepare(`
            SELECT payment_method as name, COUNT(*) as value
            FROM sales
            WHERE created_at >= ? AND deleted_at IS NULL
            GROUP BY payment_method
        `).all(from);

        const dashboard = TenantSafeAnalytics.getDashboard(tenantId, days);
        dashboard.paymentMethods = paymentMethods;
        
        res.json(dashboard);
    } catch (error) {
        console.error('Analytics dashboard error:', error);
        res.status(500).json({ error: 'Failed to load dashboard', details: error.message });
    }
});

// GET /analytics/workers
analyticsRouter.get('/workers', (req, res) => {
    try {
        const days = Math.min(Number(req.query.days) || 30, 365);
        const from = new Date(Date.now() - days * 864e5).toISOString();
        const masterDb = getMasterDb();

        // Get users from master DB
        const users = masterDb.prepare(
            'SELECT id, email, role FROM users WHERE tenant_id = ?'
        ).all(req.user.tenantId);

        // FIX: SQLite rejects `IN ()` (empty list) as a syntax error.
        // If the tenant has no users yet, return early with an empty array.
        if (users.length === 0) {
            return res.json([]);
        }

        // Get sales stats from tenant DB for each user
        const userIds = users.map(u => u.id);
        const salesStats = req.db.prepare(`
            SELECT cashier_id,
                   COUNT(id) AS orders_processed,
                   COALESCE(SUM(total_amount), 0) AS revenue_generated
            FROM sales
            WHERE cashier_id IN (${userIds.map(() => '?').join(',')})
              AND deleted_at IS NULL
              AND created_at >= ?
            GROUP BY cashier_id
        `).all(...userIds, from);

        // Merge results
        const statsMap = new Map(salesStats.map(s => [s.cashier_id, s]));
        const result = users.map(u => ({
            id: u.id,
            email: u.email,
            role: u.role,
            orders_processed: statsMap.get(u.id)?.orders_processed || 0,
            revenue_generated: statsMap.get(u.id)?.revenue_generated || 0
        })).sort((a, b) => b.revenue_generated - a.revenue_generated);

        res.json(result);
    } catch (error) {
        console.error('Analytics workers error:', error);
        res.status(500).json({ error: 'Failed to load worker performance', details: error.message });
    }
});

// GET /analytics/sales-debug - Diagnostic endpoint to check for data issues
analyticsRouter.get('/sales-debug', (req, res) => {
    const days = Math.min(Number(req.query.days) || 30, 365);
    const from = new Date(Date.now() - days * 864e5).toISOString();

    // Check for sales with NULL or zero total_amount
    const nullOrZeroSales = req.db.prepare(`
        SELECT id, total_amount, created_at, cashier_id
        FROM sales
        WHERE deleted_at IS NULL
          AND created_at >= ?
          AND (total_amount IS NULL OR total_amount = 0)
        ORDER BY created_at DESC
        LIMIT 20
    `).all(from);

    // Get summary stats
    const stats = req.db.prepare(`
        SELECT 
            COUNT(*) as total_sales,
            SUM(CASE WHEN total_amount IS NULL OR total_amount = 0 THEN 1 ELSE 0 END) as zero_amount_sales,
            SUM(CASE WHEN total_amount > 0 THEN 1 ELSE 0 END) as valid_sales,
            SUM(total_amount) as total_revenue
        FROM sales
        WHERE deleted_at IS NULL
          AND created_at >= ?
    `).get(from);

    res.json({
        stats,
        nullOrZeroSales,
        message: nullOrZeroSales.length > 0 
            ? `Found ${nullOrZeroSales.length} sales with NULL/zero total_amount`
            : 'All sales have valid total_amount'
    });
});

// GET /analytics/workers/:id/details
analyticsRouter.get('/workers/:id/details', (req, res) => {
    const tenantId = req.user.tenantId;
    const days = Math.min(Number(req.query.days) || 1, 30);
    const from = new Date(Date.now() - days * 864e5).toISOString();
    const masterDb = getMasterDb();

    const worker = masterDb.prepare(
        'SELECT id, email, role FROM users WHERE id = ? AND tenant_id = ?'
    ).get(req.params.id, tenantId);

    if (!worker) return res.status(404).json({ error: 'Worker not found' });

    const sales = req.db.prepare(`
        SELECT s.*,
               (SELECT COUNT(*) FROM sale_items si WHERE si.sale_id = s.id) AS item_count
        FROM sales s
        WHERE s.cashier_id = ? AND s.deleted_at IS NULL AND s.created_at >= ?
        ORDER BY s.created_at DESC
    `).all(req.params.id, from);

    res.json({ worker, sales });
});

// GET /analytics/report/eod — returns PDF binary
analyticsRouter.get('/report/eod', async (req, res) => {
    const tenantId = req.user.tenantId;
    const today = new Date().toISOString().split('T')[0];
    const masterDb = getMasterDb();

    const tenant = masterDb.prepare('SELECT name FROM tenants WHERE id = ?').get(tenantId);
    const overview = TenantSafeAnalytics.getTodayStats(tenantId);
    const topProducts = TenantSafeAnalytics.getTopProducts(tenantId, 10);

    // Get users from master DB
    const users = masterDb.prepare(
        'SELECT id, email FROM users WHERE tenant_id = ?'
    ).all(tenantId);

    // Guard: if no users exist, use empty array for worker performance
    let workerPerformance = [];
    if (users.length > 0) {
        // Get sales stats from tenant DB for each user
        const userIds = users.map(u => u.id);
        const salesStats = req.db.prepare(`
            SELECT cashier_id,
                   COUNT(id) AS orders_processed,
                   COALESCE(SUM(total_amount), 0) AS revenue_generated
            FROM sales
            WHERE cashier_id IN (${userIds.map(() => '?').join(',')})
              AND deleted_at IS NULL
              AND date(created_at) = ?
            GROUP BY cashier_id
        `).all(...userIds, today);

        // Merge results
        const statsMap = new Map(salesStats.map(s => [s.cashier_id, s]));
        workerPerformance = users.map(u => ({
            email: u.email,
            orders_processed: statsMap.get(u.id)?.orders_processed || 0,
            revenue_generated: statsMap.get(u.id)?.revenue_generated || 0
        })).sort((a, b) => b.revenue_generated - a.revenue_generated);
    }

    try {
        const buf = await generateEODReport({
            tenantName: tenant?.name || 'Unknown',
            date: today,
            overview,
            topProducts,
            workerPerformance
        });

        res.set({
            'Content-Type': 'application/pdf',
            'Content-Disposition': `attachment; filename="eod-${today}.pdf"`,
            'Content-Length': buf.length
        });
        res.send(buf);
    } catch (err) {
        console.error('❌ EOD report generation failed:', err);
        res.status(500).json({ error: 'Failed to generate report' });
    }
});

app.use('/api/analytics', analyticsRouter);

// ═════════════════════════════════════════════════════════════════════════════
// INVENTORY ROUTES   /inventory/*
// ═════════════════════════════════════════════════════════════════════════════
const inventoryRouter = express.Router();
inventoryRouter.use(authMiddleware, tenantContext, checkTenantAccess, trackApiUsage);

const prepareInventoryTx = (db) => db.prepare(`
    INSERT INTO inventory_transactions (id, product_id, type, quantity, quantity_change, quantity_display, unit_price, total_value, reference_type, notes, created_by, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

// GET /inventory/transactions/:productId
inventoryRouter.get('/transactions/:productId', (req, res) => {
    const { limit = 50, lastId } = req.query;
    let sql = 'SELECT * FROM inventory_transactions WHERE product_id = ?';
    const params = [req.params.productId];

    // FIX: The previous code added the `?` placeholder but never pushed
    // `lastId` into params, causing a SQLite "Too few bind parameters" crash.
    // Use created_at for chronological cursor ordering — nanoid values are
    // not lexicographically monotonic so `id < ?` gave wrong results anyway.
    if (lastId) {
        sql += ' AND created_at < (SELECT created_at FROM inventory_transactions WHERE id = ?)';
        params.push(lastId);
    }

    sql += ' ORDER BY created_at DESC LIMIT ?';
    params.push(Number(limit));

    res.json(req.db.prepare(sql).all(...params));
});

// POST /inventory/add-stock
inventoryRouter.post('/add-stock', (req, res) => {
    const { product_id, quantity, cost_per_unit, note } = req.body;
    const parsedQuantity = Number(quantity);
    const parsedCost = cost_per_unit !== undefined ? Number(cost_per_unit) : null;

    if (!product_id || !(parsedQuantity > 0)) {
        return res.status(400).json({ error: 'product_id and a positive quantity are required' });
    }

    const product = req.db.prepare('SELECT * FROM products WHERE id = ? AND deleted_at IS NULL').get(product_id);
    if (!product) return res.status(404).json({ error: 'Product not found' });

    const txId = nanoid();
    const now = new Date().toISOString();

    req.db.transaction(() => {
        prepareInventoryTx(req.db).run(txId, product_id, 'addition', parsedQuantity, parsedQuantity, parsedQuantity, parsedCost, parsedCost * parsedQuantity, 'manual', note || null, req.user.userId, now);
        req.db.prepare('UPDATE products SET stock = stock + ?, updated_at = ? WHERE id = ?')
            .run(parsedQuantity, now, product_id);
    })();

    auditService.logAction(req.db, {
        tenantId: req.user.tenantId,
        userId: req.user.userId, action: 'inventory.add_stock',
        entityType: 'product', entityId: product_id, payload: { quantity: parsedQuantity, cost_per_unit: parsedCost }
    });

    res.json({ success: true, transaction_id: txId });
});

// POST /inventory/remove-stock
inventoryRouter.post('/remove-stock', (req, res) => {
    const { product_id, quantity, note } = req.body;
    const parsedQuantity = Number(quantity);

    if (!product_id || !(parsedQuantity > 0)) {
        return res.status(400).json({ error: 'product_id and a positive quantity are required' });
    }

    const product = req.db.prepare('SELECT * FROM products WHERE id = ? AND deleted_at IS NULL').get(product_id);
    if (!product) return res.status(404).json({ error: 'Product not found' });
    if (product.stock < parsedQuantity) return res.status(400).json({ error: 'Insufficient stock', code: 'INSUFFICIENT_STOCK' });

    const txId = nanoid();
    const now = new Date().toISOString();

    req.db.transaction(() => {
        prepareInventoryTx(req.db).run(txId, product_id, 'removal', -parsedQuantity, -parsedQuantity, -parsedQuantity, null, null, 'manual', note || null, req.user.userId, now);
        req.db.prepare('UPDATE products SET stock = stock - ?, updated_at = ? WHERE id = ?')
            .run(parsedQuantity, now, product_id);
    })();

    res.json({ success: true, transaction_id: txId });
});

// GET /inventory/low-stock
inventoryRouter.get('/low-stock', (req, res) => {
    res.json(req.db.prepare(`
        SELECT * FROM products WHERE deleted_at IS NULL AND stock <= low_stock_threshold
        ORDER BY stock ASC
    `).all());
});

// GET /inventory/valuation
inventoryRouter.get('/valuation', (req, res) => {
    res.json(req.db.prepare(`
        SELECT COUNT(*)                        AS product_count,
               COALESCE(SUM(stock * cost_price), 0) AS total_cost_value,
               COALESCE(SUM(stock * price),      0) AS total_retail_value
        FROM products WHERE deleted_at IS NULL
    `).get());
});

app.use('/api/inventory', inventoryRouter);

// ═════════════════════════════════════════════════════════════════════════════
// INVENTORY MANAGEMENT ROUTES v2.0  /inventory/v2/*
// Purchase Orders, Stock Transfers, Audits, Variants, Bundles, Expiry Tracking
// ═════════════════════════════════════════════════════════════════════════════
const inventoryManagementRouter = require('./routes/inventoryManagement');
app.use('/api/inventory/v2', ...tenantGuard, inventoryManagementRouter);

// ═════════════════════════════════════════════════════════════════════════════
// ADVANCED FEATURES ROUTES v21.0  /api/v2/*
// Loyalty, Gift Cards, Returns, Cash Management, Expenses, Invoicing,
// Time Clock, Shrinkage Tracking, Data Export
// ═════════════════════════════════════════════════════════════════════════════
const advancedFeaturesRouter = require('./routes/advancedFeatures');
app.use('/api/v2', ...tenantGuard, advancedFeaturesRouter);

// ═════════════════════════════════════════════════════════════════════════════
// BILLING WEBHOOK ROUTES   /billing/*
// These are called by MTN / Airtel servers so they must NOT require auth.
// Validate payloads by looking up the provider_reference in our payments table.
// ═════════════════════════════════════════════════════════════════════════════
const billingRouter = express.Router();

billingRouter.post('/webhook/mtn', async (req, res) => {
    // Verify webhook signature before processing
    if (!paymentService.verifyMtnWebhook(req)) {
        console.warn('⚠️ Rejected unauthorized MTN webhook');
        return res.status(401).json({ error: 'Invalid webhook signature' });
    }

    const { transactionId, status, externalId } = req.body;
    console.log('📥 MTN webhook:', { transactionId, status, externalId });

    const masterDb = getMasterDb();
    const payment = masterDb.prepare('SELECT * FROM payments WHERE provider_reference = ?')
        .get(transactionId || externalId);

    if (!payment) {
        // Acknowledge to prevent endless retries from MTN.
        return res.json({ received: true });
    }

    try {
        if (status === 'SUCCESSFUL') {
            await paymentService.updatePaymentStatus(payment.id, 'completed', new Date().toISOString());
            if (payment.subscription_id) {
                const now = new Date();
                const periodEnd = new Date(now);
                periodEnd.setMonth(periodEnd.getMonth() + 1);
                masterDb.prepare(`
                    UPDATE subscriptions
                    SET status = 'active', current_period_start = ?, current_period_end = ?, updated_at = ?
                    WHERE id = ?
                `).run(now.toISOString(), periodEnd.toISOString(), now.toISOString(), payment.subscription_id);
            }
        } else if (status === 'FAILED') {
            await paymentService.updatePaymentStatus(payment.id, 'failed');
        }
    } catch (err) {
        console.error('❌ MTN webhook processing error:', err);
        // Still acknowledge so MTN doesn't retry indefinitely.
    }

    res.json({ received: true });
});

billingRouter.post('/webhook/airtel', async (req, res) => {
    // Verify webhook signature before processing
    if (!paymentService.verifyAirtelWebhook(req)) {
        console.warn('⚠️ Rejected unauthorized Airtel webhook');
        return res.status(401).json({ error: 'Invalid webhook signature' });
    }

    const { transaction, status } = req.body;
    console.log('📥 Airtel webhook:', { transactionId: transaction?.id, status });

    const masterDb = getMasterDb();
    const payment = masterDb.prepare('SELECT * FROM payments WHERE provider_reference = ?')
        .get(transaction?.id);

    if (!payment) return res.json({ received: true });

    try {
        if (status === 'SUCCESS') {
            await paymentService.updatePaymentStatus(payment.id, 'completed', new Date().toISOString());
        } else if (status === 'FAILED' || status === 'CANCELLED') {
            await paymentService.updatePaymentStatus(payment.id, 'failed');
        }
    } catch (err) {
        console.error('❌ Airtel webhook processing error:', err);
    }

    res.json({ received: true });
});

app.use('/api/billing', billingRouter);

// ═════════════════════════════════════════════════════════════════════════════
// MARKETPLACE ROUTES   /marketplace/*   (B2B supply chain)
// ═════════════════════════════════════════════════════════════════════════════
const marketplaceRouter = require('./routes/marketplace');
app.use('/api/marketplace', marketplaceRouter);

// ═════════════════════════════════════════════════════════════════════════════
// SYNC ROUTES   /sync/*   (used by syncEngine.js)
// ═════════════════════════════════════════════════════════════════════════════
const syncRouter = require('./routes/sync');
const syncOperationsRouter = require('./routes/syncOperations');
const syncCausalRouter = require('./routes/syncCausal');

// Format detection layer for /api/sync/push
// Detects CRDT format (ops array in operations) vs legacy format (data + base_version)
app.use('/api/sync/push', (req, res, next) => {
    // Check if operations use CRDT format (have 'ops' field) vs legacy format (have 'data' field)
    const ops = req.body?.ops;
    if (Array.isArray(ops) && ops.length > 0) {
        // Check the first operation to determine format
        const firstOp = ops[0];
        const isCrdtFormat = firstOp && Array.isArray(firstOp.ops);
        
        if (isCrdtFormat) {
            console.log('🔀 Routing to CRDT handler (operation has ops array)');
            return syncCausalRouter(req, res, next);
        }
    }
    
    console.log('🔀 Routing to legacy handler (operation has data object)');
    return syncOperationsRouter(req, res, next);
});

app.post('/api/sync/pull', authMiddleware, tenantContext, checkTenantAccess, asyncHandler(syncCausalRouter.handleCausalPull));

// ═════════════════════════════════════════════════════════════════════════════
// SUPER ADMIN ROUTES   /super-admin-api/*
// Uses a separate JWT role ('super_admin') — not the tenant JWT.
// ═════════════════════════════════════════════════════════════════════════════

/**
 * Super-admin auth middleware.
 * Validates that the token payload carries role === 'super_admin'.
 */
function adminAuthMiddleware(req, res, next) {
    const header = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) {
        return res.status(401).json({ error: 'Admin authorization required' });
    }
    const payload = verifyToken(header.substring(7));
    if (!payload || payload.role !== 'super_admin') {
        return res.status(401).json({ error: 'Invalid or insufficient admin token' });
    }
    req.admin = payload;
    next();
}

const adminRouter = express.Router();

// POST /super-admin-api/login  (unauthenticated)
adminRouter.post('/login', async (req, res) => {
    const { email, password } = req.body;
    if (!email || !password) return res.status(400).json({ error: 'email and password are required' });

    const masterDb = getMasterDb();
    const admin = masterDb.prepare('SELECT * FROM super_admins WHERE email = ?')
        .get(email.toLowerCase().trim());

    // Use constant-time comparison regardless of whether the admin exists.
    const dummyHash = '$2a$12$dummy.hash.to.prevent.timing.attacks.on.lookup';
    const isValid = admin
        ? await bcrypt.compare(password, admin.password_hash)
        : await bcrypt.compare(password, dummyHash).then(() => false);

    if (!admin || !isValid) {
        return res.status(401).json({ error: 'Invalid credentials' });
    }

    const token = jwt.sign(
        { id: admin.id, email: admin.email, role: 'super_admin' },
        JWT_SECRET,
        { expiresIn: '8h' }
    );

    res.json({ token, admin: { id: admin.id, email: admin.email, name: admin.name } });
});

// All routes below require admin auth
adminRouter.use(adminAuthMiddleware);

// GET /super-admin-api/metrics/overview
adminRouter.get('/metrics/overview', (req, res) => {
    const masterDb = getMasterDb();
    const systemOverview = AdminAnalytics.getSystemOverview();

    res.json({
        tenant_count: masterDb.prepare('SELECT COUNT(*) AS c FROM tenants').get().c,
        active_subscriptions: masterDb.prepare(
            "SELECT COUNT(*) AS c FROM subscriptions WHERE status IN ('active','trialing')"
        ).get().c,
        total_revenue: systemOverview.totalRevenue,
        total_orders: systemOverview.totalOrders,
        new_tenants_today: masterDb.prepare(
            "SELECT COUNT(*) AS c FROM tenants WHERE date(created_at) = date('now')"
        ).get().c
    });
});

// GET /super-admin-api/metrics/top-tenants
adminRouter.get('/metrics/top-tenants', (req, res) => {
    const masterDb = getMasterDb();

    const rows = AdminAnalytics.getTopTenants(10);

    res.json(rows.map(r => {
        const t = masterDb.prepare('SELECT name FROM tenants WHERE id = ?').get(r.id);
        return { ...r, name: t?.name || r.id };
    }));
});

// GET /super-admin-api/metrics/timeseries
adminRouter.get('/metrics/timeseries', (req, res) => {
    const days = Math.min(Number(req.query.days) || 30, 365);

    const data = AdminAnalytics.getSystemTimeSeries(days);
    res.json(data.map(d => ({
        date: d.date,
        revenue: d.revenue,
        orders: d.orders,
        active_tenants: d.active_tenants || 0
    })));
});

// GET /super-admin-api/stats
adminRouter.get('/stats', (req, res) => {
    const masterDb = getMasterDb();
    res.json({
        tenants: masterDb.prepare('SELECT COUNT(*) AS c FROM tenants').get().c,
        users: masterDb.prepare('SELECT COUNT(*) AS c FROM users').get().c,
        subscriptions: masterDb.prepare('SELECT status, COUNT(*) AS count FROM subscriptions GROUP BY status').all()
    });
});

// POST /super-admin-api/analytics/replay - Trigger analytics replay for tenant
adminRouter.post('/analytics/replay', async (req, res) => {
    const { tenantId } = req.body;
    if (!tenantId) {
        return res.status(400).json({ error: 'tenantId is required' });
    }
    try {
        const result = await analyticsService.replayProjections(tenantId);
        res.json({ success: true, replayed: result.totalProcessed });
    } catch (err) {
        console.error('❌ Analytics replay error:', err);
        res.status(500).json({ error: err.message || 'Failed to replay analytics' });
    }
});

// GET /super-admin-api/tenants
adminRouter.get('/tenants', (req, res) => {
    res.json(getMasterDb().prepare(`
        SELECT t.*, s.status AS subscription_status, s.plan, s.trial_end
        FROM tenants t
        LEFT JOIN subscriptions s ON s.tenant_id = t.id
        ORDER BY t.created_at DESC
    `).all());
});

// DELETE /super-admin-api/tenants/:id
adminRouter.delete('/tenants/:id', (req, res) => {
    if (req.headers['x-confirm-delete'] !== 'DELETE') {
        return res.status(400).json({ error: 'X-Confirm-Delete: DELETE header required' });
    }
    try {
        const deleted = deleteTenant(req.params.id);
        res.json({ success: true, deleted });
    } catch (err) {
        console.error('❌ Delete tenant error:', err);
        res.status(500).json({ error: 'Failed to delete tenant' });
    }
});

// POST /super-admin-api/tenants - Provision new tenant
adminRouter.post('/tenants', async (req, res) => {
    const { name, email, password } = req.body;
    if (!name || !email || !password) {
        return res.status(400).json({ error: 'name, email, and password are required' });
    }
    try {
        const tenant = await provisionTenant({ name, email, password });
        res.status(201).json({ success: true, tenant });
    } catch (err) {
        console.error('❌ Provision tenant error:', err);
        res.status(500).json({ error: 'Failed to provision tenant' });
    }
});

// GET /super-admin-api/admins
adminRouter.get('/admins', (req, res) => {
    console.log('🔍 [super-admin-api/admins] Fetching admins for user:', req.admin?.email);
    try {
        const masterDb = getMasterDb();
        const admins = masterDb.prepare(
            'SELECT id, email, name, created_at FROM super_admins ORDER BY created_at DESC'
        ).all();
        const enriched = admins.map(a => ({ ...a, is_super_admin: true }));
        console.log(`✅ [super-admin-api/admins] Returning ${enriched.length} admins:`, enriched.map(a => a.email));
        res.json(enriched);
    } catch (err) {
        console.error('❌ [super-admin-api/admins] Error fetching admins:', err);
        res.status(500).json({ error: 'Failed to fetch admins', details: err.message });
    }
});

// GET /super-admin-api/billing
adminRouter.get('/billing', (req, res) => {
    console.log('🔍 [super-admin-api/billing] Fetching billing data');
    try {
        const masterDb = getMasterDb();
        
        const subscriptions = masterDb.prepare(`
            SELECT s.*, t.name as tenant_name
            FROM subscriptions s
            LEFT JOIN tenants t ON t.id = s.tenant_id
            ORDER BY s.created_at DESC
        `).all();
        
        const payments = masterDb.prepare(`
            SELECT p.*, t.name as tenant_name
            FROM payments p
            LEFT JOIN tenants t ON t.id = p.tenant_id
            ORDER BY p.created_at DESC
            LIMIT 50
        `).all();
        
        const stats = {
            activeSubscriptions: masterDb.prepare(
                "SELECT COUNT(*) AS c FROM subscriptions WHERE status = 'active'"
            ).get().c,
            trialingSubscriptions: masterDb.prepare(
                "SELECT COUNT(*) AS c FROM subscriptions WHERE status = 'trialing'"
            ).get().c,
            totalRevenue: masterDb.prepare(
                "SELECT COALESCE(SUM(amount), 0) AS total FROM payments WHERE status = 'completed'"
            ).get().total
        };
        
        console.log(`✅ [super-admin-api/billing] Returning ${subscriptions.length} subscriptions, ${payments.length} payments`);
        res.json({ subscriptions, payments, stats });
    } catch (err) {
        console.error('❌ [super-admin-api/billing] Error:', err);
        res.status(500).json({ error: 'Failed to fetch billing data', details: err.message });
    }
});

// POST /super-admin-api/admins
adminRouter.post('/admins', async (req, res) => {
    const { email, password, name } = req.body;
    if (!email || !password) return res.status(400).json({ error: 'email and password are required' });

    const masterDb = getMasterDb();
    const passwordHash = await bcrypt.hash(password, BCRYPT_SALT_ROUNDS);
    const id = nanoid();
    const now = new Date().toISOString();

    try {
        masterDb.prepare(
            'INSERT INTO super_admins (id, email, password_hash, name, created_at) VALUES (?, ?, ?, ?, ?)'
        ).run(id, email.toLowerCase().trim(), passwordHash, name || null, now);
        res.status(201).json({ id, email, name });
    } catch (err) {
        if (err.message.includes('UNIQUE constraint')) return res.status(409).json({ error: 'Email already registered' });
        console.error('❌ Create admin error:', err);
        res.status(500).json({ error: 'Failed to create admin' });
    }
});

// PUT /super-admin-api/admins/:id
adminRouter.put('/admins/:id', async (req, res) => {
    const { name, email, password } = req.body;
    const masterDb = getMasterDb();
    const now = new Date().toISOString();

    try {
        if (password) {
            const hash = await bcrypt.hash(password, BCRYPT_SALT_ROUNDS);
            masterDb.prepare(
                'UPDATE super_admins SET name = COALESCE(?, name), email = COALESCE(?, email), password_hash = ?, updated_at = ? WHERE id = ?'
            ).run(name ?? null, email ? email.toLowerCase().trim() : null, hash, now, req.params.id);
        } else {
            masterDb.prepare(
                'UPDATE super_admins SET name = COALESCE(?, name), email = COALESCE(?, email), updated_at = ? WHERE id = ?'
            ).run(name ?? null, email ? email.toLowerCase().trim() : null, now, req.params.id);
        }

        res.json({ success: true });
    } catch (err) {
        if (err.message && err.message.includes('UNIQUE constraint')) {
            return res.status(409).json({ error: 'Email already registered' });
        }
        console.error('❌ Update admin error:', err);
        res.status(500).json({ error: 'Failed to update admin' });
    }
});

// DELETE /super-admin-api/admins/:id
adminRouter.delete('/admins/:id', (req, res) => {
    getMasterDb().prepare('DELETE FROM super_admins WHERE id = ?').run(req.params.id);
    res.json({ success: true });
});

// POST /super-admin-api/backup/now - Trigger on-demand backup
adminRouter.post('/backup/now', async (req, res) => {
    try {
        console.log('💾 [super-admin-api] Triggering manual backup on demand...');
        const files = await backupAll();
        res.json({
            success: true,
            message: `Manual backup complete. ${files.length} database(s) backed up.`,
            files
        });
    } catch (err) {
        console.error('❌ Manual backup failed:', err);
        res.status(500).json({ error: 'Backup failed', details: err.message });
    }
});

// GET /super-admin-api/backup/list - List existing backups
adminRouter.get('/backup/list', (req, res) => {
    try {
        const backups = listBackups();
        res.json({ backups });
    } catch (err) {
        res.status(500).json({ error: 'Failed to list backups', details: err.message });
    }
});

app.use('/api/super-admin-api', adminRouter);

// ═════════════════════════════════════════════════════════════════════════════
// GLOBAL ERROR HANDLERS
// ═════════════════════════════════════════════════════════════════════════════
// 404 catch-all — must come after all route registrations
app.use((req, res, next) => {
    next(new AppError(`Route not found: ${req.method} ${req.path}`, 404, 'ROUTE_NOT_FOUND'));
});

// Global error handler (must be last middleware)
app.use(globalErrorHandler);

// ═════════════════════════════════════════════════════════════════════════════
// PROCESS-LEVEL ERROR HANDLERS (unhandled rejections, uncaught exceptions)
// ═════════════════════════════════════════════════════════════════════════════
process.on('unhandledRejection', (reason, promise) => {
    logger.error('Unhandled Rejection at promise:', {
        reason: reason?.message || reason,
        stack: reason?.stack,
        promise: promise?.toString()
    });
    // Optionally: process.exit(1) - but we'll keep running for availability
});

process.on('uncaughtException', (err) => {
    logger.error('Uncaught Exception - shutting down:', {
        message: err.message,
        stack: err.stack
    });
    // Graceful shutdown recommended for uncaught exceptions
    process.exit(1);
});

// ═════════════════════════════════════════════════════════════════════════════
// MODULE EXPORTS
// ═════════════════════════════════════════════════════════════════════════════
module.exports = app;

// ═════════════════════════════════════════════════════════════════════════════
// AUTO-CREATE SUPER ADMIN FROM ENV
// ═════════════════════════════════════════════════════════════════════════════
async function ensureSuperAdmin() {
    const email = process.env.SUPER_ADMIN_EMAIL;
    const password = process.env.SUPER_ADMIN_PASSWORD;
    
    if (!email || !password) {
        console.log('⚠️  SUPER_ADMIN_EMAIL or SUPER_ADMIN_PASSWORD not set in .env');
        console.log('   Skipping auto-creation of super admin');
        return;
    }
    
    try {
        const masterDb = getMasterDb();
        
        // Check if super admin already exists
        const existing = masterDb.prepare('SELECT id FROM super_admins WHERE email = ?').get(email.toLowerCase().trim());
        if (existing) {
            console.log(`👤 Super admin already exists: ${email}`);
            return;
        }
        
        // Create super admin
        const id = nanoid();
        const passwordHash = await bcrypt.hash(password, BCRYPT_SALT_ROUNDS);
        const now = new Date().toISOString();
        
        masterDb.prepare(
            'INSERT INTO super_admins (id, email, password_hash, name, created_at) VALUES (?, ?, ?, ?, ?)'
        ).run(id, email.toLowerCase().trim(), passwordHash, 'System Administrator', now);
        
        console.log('✅ Auto-created super admin from .env');
        console.log(`   Email: ${email}`);
        console.log(`   Login: POST /api/super-admin-api/login`);
    } catch (err) {
        console.error('❌ Failed to auto-create super admin:', err.message);
    }
}

// ═════════════════════════════════════════════════════════════════════════════
if (require.main === module && process.env.NODE_ENV !== 'test') {
    ensureSuperAdmin(); // Call the ensureSuperAdmin function here
    const server = app.listen(PORT, HOST, () => {
        console.log(`🚀 POS server running on http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
        console.log(`📊 Analytics DB initialized`);
        console.log(`🌐 Health check: http://localhost:${PORT}/health`);

        // FIX: Initialize WebSocket inside the callback.
        // Ensures we only attach WS if the HTTP server successfully bound to the port.
        initSocket(server);
        console.log(`🔌 WebSocket server initialized on ws://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);

        // Start outbox worker to process sales events and populate analytics
        startOutboxWorker();
        console.log(`📬 Outbox worker started`);

        // Start dirty window reconciler for eventual consistency of late-arriving events
        startDirtyWindowReconciler();
        console.log(`🧹 Dirty window reconciler started`);

        // FIX: startBillingCron was imported but never called — subscription
        // renewals and trial-expiry checks were silently skipped in production.
        startBillingCron();
        console.log(`💳 Billing cron started`);

        // FIX: startIdleCleanupWorker was imported but never called — tenant
        // DB connections were never evicted from the pool, causing unbounded
        // file-descriptor growth under sustained multi-tenant load.
        startIdleCleanupWorker();
        console.log(`🧹 Idle DB cleanup worker started`);

        // Automated periodic SQLite backups (every 6h with 7d retention)
        startBackupScheduler();
        console.log(`💾 Automated SQLite backup scheduler started`);
    });

    server.on('error', (err) => {
        if (err.code === 'EADDRINUSE') {
            console.error(`❌ Port ${PORT} is already in use. Another instance may be running.`);
            process.exit(1);
        } else {
            console.error('❌ Server startup error:', err);
            process.exit(1);
        }
    });

    // FIX: Track active connections to prevent Keep-Alive sockets from hanging the shutdown
    const connections = new Set();
    server.on('connection', (conn) => {
        connections.add(conn);
        conn.on('close', () => connections.delete(conn));
    });

    // Graceful shutdown sequence
    const shutdown = async (signal) => {
        console.log(`\n${signal} received. Shutting down gracefully...`);

        // 0. Stop background workers (prevent new work)
        stopOutboxWorker();
        stopDirtyWindowReconciler();
        stopBillingCron();
        stopBackupScheduler();
        console.log('📬 Background workers stopped');

        // 1. Stop accepting new WebSocket traffic
        closeSocket();

        // 2. Stop accepting new HTTP traffic
        server.close(() => {
            console.log('✅ HTTP server closed. All connections drained.');
            process.exit(0);
        });

        // 3. Gracefully close active connections if they take too long
        setTimeout(() => {
            if (connections.size > 0) {
                console.warn(`⚠️ Forcefully closing ${connections.size} lingering Keep-Alive connections...`);
                for (const conn of connections) {
                    conn.destroy();
                }
            }
        }, 10000); // 10s wait

        // 4. Absolute fail-safe kill
        setTimeout(() => {
            console.error('❌ Forced shutdown after 15s timeout');
            process.exit(1);
        }, 15000);
    };

    // Standard production signals (Docker/Kubernetes/Systemd)
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));

    // FIX: Handle Nodemon restarts (SIGUSR2)
    process.once('SIGUSR2', () => {
        console.log('\n[nodemon] SIGUSR2 received. Restarting...');
        closeSocket();

        // Destroy connections immediately to speed up dev restarts
        for (const conn of connections) {
            conn.destroy();
        }

        server.close(() => {
            process.kill(process.pid, 'SIGUSR2');
        });
    });
}
