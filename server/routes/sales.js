const express = require('express');
const router = express.Router();
const AppError = require('../lib/error/AppError');
const asyncHandler = require('../middleware/asyncHandler');
const { requireAuth } = require('../middleware/auth');
const { createAtomicSale } = require('../repositories/saleRepository');
const { broadcast } = require('../lib/socket');

// Apply auth and tenant context to all routes
router.use(requireAuth);

// ISO date / datetime pattern used to validate dateFrom / dateTo query params
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(T[\d:.Z+-]+)?$/;

// Allowed payment methods - validated on sale creation
const VALID_PAYMENT_METHODS = new Set(['cash', 'card', 'mobile_money', 'credit']);

// Allowed summary periods
const VALID_PERIODS = new Set(['today', 'week', 'month']);

/**
 * GET /sales
 * List sales for tenant
 */
router.get('/', asyncHandler(async (req, res) => {
    const { limit = 50, offset = 0, dateFrom, dateTo } = req.query;

    const parsedLimit = Math.min(Math.max(parseInt(limit) || 50, 1), 500);
    const parsedOffset = Math.max(parseInt(offset) || 0, 0);

    // Reject malformed date strings before they reach SQLite
    if (dateFrom && !ISO_DATE_RE.test(dateFrom)) {
        throw new AppError('Invalid dateFrom format; expected ISO 8601', 400, 'INVALID_DATE_FORMAT');
    }
    if (dateTo && !ISO_DATE_RE.test(dateTo)) {
        throw new AppError('Invalid dateTo format; expected ISO 8601', 400, 'INVALID_DATE_FORMAT');
    }

    // FIX: Reject logically inverted date ranges.
    if (dateFrom && dateTo && dateFrom > dateTo) {
        throw new AppError('dateFrom must not be later than dateTo', 400, 'INVALID_DATE_RANGE');
    }

    let query = 'SELECT * FROM sales WHERE deleted_at IS NULL';
    let params = [];

    if (dateFrom) {
        query += ' AND created_at >= ?';
        params.push(dateFrom);
    }

    if (dateTo) {
        query += ' AND created_at <= ?';
        params.push(dateTo);
    }

    query += ' ORDER BY created_at DESC LIMIT ? OFFSET ?';
    params.push(parsedLimit, parsedOffset);

    const sales = req.db.prepare(query).all(...params);

    if (sales.length === 0) {
        return res.json({ sales: [], count: 0 });
    }

    const saleIds = sales.map(s => s.id);
    const placeholders = saleIds.map(() => '?').join(',');
    const allItems = req.db.prepare(`
        SELECT si.*, p.name as product_name
        FROM sale_items si
        LEFT JOIN products p ON si.product_id = p.id
        WHERE si.sale_id IN (${placeholders})
    `).all(...saleIds);

    // Group items by sale_id
    const itemsBySaleId = {};
    for (const item of allItems) {
        if (!itemsBySaleId[item.sale_id]) itemsBySaleId[item.sale_id] = [];
        itemsBySaleId[item.sale_id].push(item);
    }

    const salesWithItems = sales.map(sale => ({
        ...sale,
        items: itemsBySaleId[sale.id] || []
    }));

    res.json({
        sales: salesWithItems,
        count: sales.length
    });
}));

/**
 * POST /sales
 * Create a new sale
 */
router.post('/', asyncHandler(async (req, res) => {
    const { 
        items, 
        total_amount, 
        amount_paid, 
        change_given, 
        balance, 
        payment_method, 
        customer_id 
    } = req.body;

    // FIX: Validate required sale fields before passing to createAtomicSale.

    if (!Array.isArray(items) || items.length === 0) {
        throw new AppError('items must be a non-empty array', 400, 'VALIDATION_ERROR');
    }

    if (typeof total_amount !== 'number' || isNaN(total_amount) || total_amount < 0) {
        throw new AppError('total_amount must be a non-negative number', 400, 'VALIDATION_ERROR');
    }

    if (typeof amount_paid !== 'number' || isNaN(amount_paid) || amount_paid < 0) {
        throw new AppError('amount_paid must be a non-negative number', 400, 'VALIDATION_ERROR');
    }

    // FIX: Validate payment_method against an explicit allowlist.
    if (!payment_method || !VALID_PAYMENT_METHODS.has(payment_method)) {
        throw new AppError(
            `payment_method must be one of: ${[...VALID_PAYMENT_METHODS].join(', ')}`, 
            400, 
            'VALIDATION_ERROR'
        );
    }

    // FIX: Validate each item's required fields.
    for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (!item || typeof item !== 'object') {
            throw new AppError(`items[${i}] must be an object`, 400, 'VALIDATION_ERROR');
        }
        if (typeof item.product_id !== 'string' || !item.product_id) {
            throw new AppError(`items[${i}].product_id is required`, 400, 'VALIDATION_ERROR');
        }
        if (typeof item.quantity !== 'number' || item.quantity <= 0) {
            throw new AppError(`items[${i}].quantity must be a positive number`, 400, 'VALIDATION_ERROR');
        }
        if (typeof item.unit_price !== 'number' || item.unit_price < 0) {
            throw new AppError(`items[${i}].unit_price must be a non-negative number`, 400, 'VALIDATION_ERROR');
        }
    }

    const saleData = {
        total_amount,
        amount_paid,
        change_given,
        balance,
        payment_method,
        customer_id,
        tenant_id: req.user.tenantId,
        created_at: new Date().toISOString()
    };

    // Execute transactional sale (writes outbox_events atomically)
    const completedSale = createAtomicSale(req.db, { 
        saleData, 
        saleItems: items,
        userId: req.user.userId 
    });

    // Broadcast real-time update to other clients in the same tenant
    broadcast(req.user.tenantId, req.user.userId, {
        type: 'sync_update',
        timestamp: Date.now(),
        entity: 'sale',
        operation: 'create',
        entity_id: completedSale.id
    });

    res.status(201).json(completedSale);
}));

/**
 * GET /sales/stats/summary
 * Get sales statistics
 */
router.get('/stats/summary', asyncHandler(async (req, res) => {
    const { period = 'today' } = req.query;

    // FIX: Reject unknown period values.
    if (!VALID_PERIODS.has(period)) {
        throw new AppError(
            `period must be one of: ${[...VALID_PERIODS].join(', ')}`, 
            400, 
            'INVALID_PERIOD'
        );
    }

    let mainWhereClause = 'WHERE deleted_at IS NULL';
    let mainParams = [];
    let topProductsJoin = 'JOIN sales s ON si.sale_id = s.id WHERE s.deleted_at IS NULL';
    let topProductsParams = [];
    const now = new Date();

    if (period === 'today') {
        const today = now.toISOString().split('T')[0];
        mainWhereClause += ' AND DATE(created_at) = ?';
        mainParams = [today];
        topProductsJoin += ' AND DATE(s.created_at) = ?';
        topProductsParams = [today];
    } else if (period === 'week') {
        const weekAgo = new Date(now - 7 * 24 * 60 * 60 * 1000).toISOString();
        mainWhereClause += ' AND created_at >= ?';
        mainParams = [weekAgo];
        topProductsJoin += ' AND s.created_at >= ?';
        topProductsParams = [weekAgo];
    } else if (period === 'month') {
        const monthAgo = new Date(now - 30 * 24 * 60 * 60 * 1000).toISOString();
        mainWhereClause += ' AND created_at >= ?';
        mainParams = [monthAgo];
        topProductsJoin += ' AND s.created_at >= ?';
        topProductsParams = [monthAgo];
    }

    const stats = req.db.prepare(`
        SELECT 
            COUNT(*) as total_sales,
            COALESCE(SUM(total_amount), 0) as total_revenue,
            COALESCE(AVG(total_amount), 0) as avg_sale_amount
        FROM sales
        ${mainWhereClause}
    `).get(...mainParams);

    const topProducts = req.db.prepare(`
        SELECT 
            p.id,
            p.name,
            SUM(si.quantity) as total_sold,
            SUM(si.total_price) as total_revenue
        FROM sale_items si
        JOIN products p ON si.product_id = p.id
        ${topProductsJoin}
        GROUP BY p.id, p.name
        ORDER BY total_sold DESC
        LIMIT 5
    `).all(...topProductsParams);

    res.json({
        period,
        ...stats,
        topProducts
    });
}));

/**
 * GET /sales/:id
 * Get a single sale
 */
router.get('/:id', asyncHandler(async (req, res) => {
    const sale = req.db.prepare('SELECT * FROM sales WHERE id = ? AND deleted_at IS NULL').get(req.params.id);

    if (!sale) {
        throw new AppError('Sale not found', 404, 'SALE_NOT_FOUND');
    }

    const items = req.db.prepare(`
        SELECT si.*, p.name as product_name
        FROM sale_items si
        LEFT JOIN products p ON si.product_id = p.id
        WHERE si.sale_id = ?
    `).all(sale.id);

    res.json({
        ...sale,
        items
    });
}));

module.exports = router;
