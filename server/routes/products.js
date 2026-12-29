const express = require('express');
const router = express.Router();
const AppError = require('../lib/error/AppError');
const asyncHandler = require('../middleware/asyncHandler');
const { requireAuth } = require('../middleware/auth');
const { nanoid } = require('nanoid');
const { PLAN_CONFIG } = require('../middleware/billing');
const { PNCounter } = require('../lib/crdt');

// Apply auth and tenant context to all routes
router.use(requireAuth);

/**
 * Convert server-side CRDT format (stock_crdt JSON) to client format (stock_p/stock_n)
 */
function convertProductForClient(product) {
    if (!product) return product;
    
    const converted = { ...product };
    
    // Convert stock_crdt to stock_p/stock_n for client compatibility
    if (product.stock_crdt && !product.stock_p && !product.stock_n) {
        try {
            const stockCounter = PNCounter.fromJSON(JSON.parse(product.stock_crdt));
            converted.stock_p = stockCounter.p;
            converted.stock_n = stockCounter.n;
        } catch (e) {
            console.warn('Failed to parse stock_crdt for product', product.id, e);
        }
    }
    
    return converted;
}

/**
 * Check if tenant has reached plan limits
 * Enforces server-side to prevent offline sync violations
 */
function checkPlanLimit(req, entityType) {
    const planConfig = req.planConfig;
    const tenantDb = req.db;
    
    if (!planConfig) return { allowed: true }; // No limits if no plan config
    
    const limit = planConfig[`max_${entityType}s`];
    if (!limit) return { allowed: true }; // No limit defined

    // SECURITY: Validate entity type against allowlist to prevent SQL injection
    const VALID_ENTITY_TYPES = ['product', 'sale', 'customer', 'payment', 'category', 'audit_log'];
    if (!VALID_ENTITY_TYPES.includes(entityType)) {
        console.warn(`⚠️ Invalid entity type in plan limit check: ${entityType}`);
        return { allowed: false, error: 'Invalid entity type' };
    }

    // Count existing entities
    const count = tenantDb.prepare(`SELECT COUNT(*) as count FROM ${entityType}s WHERE deleted_at IS NULL`).get();
    
    if (count.count >= limit) {
        return {
            allowed: false,
            error: `Plan limit exceeded: maximum ${limit} ${entityType}s on ${planConfig.name || 'current'} plan`,
            current: count.count,
            limit: limit,
            upgrade_url: '/billing/upgrade'
        };
    }
    
    return { allowed: true, current: count.count, limit };
}

// Maximum product name length stored in the database
const MAX_NAME_LENGTH = 255;

// Valid unit options
const VALID_UNITS = ['pcs', 'g', 'kg', 'ml', 'l', 'box', 'pack', 'bottle', 'bar'];

/**
 * GET /products/low-stock
 * Fetch products where stock is at or below threshold
 */
router.get('/low-stock', asyncHandler(async (req, res) => {
    const db = req.db;
    // FIX: Compare stock (in base units) against threshold converted to base units
    const products = db.prepare(`
        SELECT *, (stock / unit_conversion) AS display_stock
        FROM products
        WHERE deleted_at IS NULL
            AND stock <= low_stock_threshold * unit_conversion
        ORDER BY stock ASC
    `).all();
    // Convert CRDT format for client compatibility
    res.json(products.map(convertProductForClient));
}));

/**
 * GET /products
 * List all products for tenant
 */
router.get('/', asyncHandler(async (req, res) => {
    const parsedLimit  = Math.min(Math.max(parseInt(req.query.limit)  || 50, 1), 500);
    const parsedOffset = Math.max(parseInt(req.query.offset) || 0, 0);
    const { search = '' } = req.query;

    let query = 'SELECT * FROM products WHERE deleted_at IS NULL';
    let params = [];

    if (search) {
        query += ' AND (name LIKE ? OR sku LIKE ? OR barcode = ?)';
        params = [`%${search}%`, `%${search}%`, search];
    }

    query += ' ORDER BY created_at DESC LIMIT ? OFFSET ?';
    params.push(parsedLimit, parsedOffset);

    const products = req.db.prepare(query).all(...params);

    // Add display_stock and convert CRDT format for client compatibility
    const productsWithDisplay = products.map(p => ({
        ...convertProductForClient(p),
        display_stock: p.stock / (p.unit_conversion || 1)
    }));

    res.json({
        products: productsWithDisplay,
        count: products.length,
        empty: products.length === 0
    });
}));

/**
 * POST /products
 * Create a new product
 */
router.post('/', asyncHandler(async (req, res) => {
    const {
        name, price, cost_price = 0, stock = 0, category, sku, barcode,
        base_unit = 'pcs', selling_unit = 'pcs', unit_conversion = 1
    } = req.body;

    // Validation
    if (!name || price === undefined) {
        throw new AppError('Name and price are required', 400, 'VALIDATION_ERROR');
    }

    // FIX: Validate that name is a string.
    if (typeof name !== 'string' || !name.trim()) {
        throw new AppError('Name must be a non-empty string', 400, 'VALIDATION_ERROR');
    }

    // FIX: Enforce a maximum name length.
    if (name.length > MAX_NAME_LENGTH) {
        throw new AppError(`Name must not exceed ${MAX_NAME_LENGTH} characters`, 400, 'VALIDATION_ERROR');
    }

    if (typeof price !== 'number' || isNaN(price)) {
        throw new AppError('Price must be a number', 400, 'VALIDATION_ERROR');
    }
    if (typeof stock !== 'number' || isNaN(stock)) {
        throw new AppError('Stock must be a number', 400, 'VALIDATION_ERROR');
    }
    if (typeof cost_price !== 'number' || isNaN(cost_price)) {
        throw new AppError('Cost price must be a number', 400, 'VALIDATION_ERROR');
    }

    if (price < 0 || stock < 0 || cost_price < 0) {
        throw new AppError('Price, cost price and stock must be non-negative', 400, 'VALIDATION_ERROR');
    }

    // Unit validation
    if (!VALID_UNITS.includes(base_unit)) {
        throw new AppError(`Invalid base_unit. Must be one of: ${VALID_UNITS.join(', ')}`, 400, 'VALIDATION_ERROR');
    }
    if (!VALID_UNITS.includes(selling_unit)) {
        throw new AppError(`Invalid selling_unit. Must be one of: ${VALID_UNITS.join(', ')}`, 400, 'VALIDATION_ERROR');
    }
    if (typeof unit_conversion !== 'number' || unit_conversion <= 0 || !isFinite(unit_conversion)) {
        throw new AppError('unit_conversion must be a positive number', 400, 'VALIDATION_ERROR');
    }

    // Check plan limits
    const limitCheck = checkPlanLimit(req, 'product');
    if (!limitCheck.allowed) {
        throw new AppError(limitCheck.error, 403, 'PLAN_LIMIT_EXCEEDED');
    }

    // Stock is in selling units — convert to base unit for storage
    const stockInBase = stock * unit_conversion;

    const id = nanoid();
    const now = new Date().toISOString();

    try {
        req.db.prepare(`
            INSERT INTO products (
                id, name, price, cost_price, stock, category, sku, barcode,
                base_unit, selling_unit, unit_conversion,
                created_at, updated_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            id, name.trim(), price, cost_price, stockInBase,
            category || null, sku || null, barcode || null,
            base_unit, selling_unit, unit_conversion,
            now, now
        );

        const product = req.db.prepare('SELECT * FROM products WHERE id = ?').get(id);
        res.status(201).json(convertProductForClient(product));
    } catch (err) {
        // Handle constraint violations specifically
        if (err.message && err.message.includes('UNIQUE constraint failed')) {
            if (err.message.includes('sku')) {
                throw new AppError('SKU must be unique', 409, 'DUPLICATE_SKU');
            }
            if (err.message.includes('barcode')) {
                throw new AppError('Barcode must be unique', 409, 'DUPLICATE_BARCODE');
            }
            throw new AppError('Duplicate unique field', 409, 'DUPLICATE_RESOURCE');
        }
        // Re-throw unexpected errors for global handler
        throw err;
    }
}));

/**
 * GET /products/barcode/:code
 * Fast lookup by barcode
 */
router.get('/barcode/:code', asyncHandler(async (req, res) => {
    const product = req.db.prepare('SELECT * FROM products WHERE barcode = ? AND deleted_at IS NULL').get(req.params.code);

    if (!product) {
        throw new AppError('Product not found', 404, 'PRODUCT_NOT_FOUND');
    }

    // Add display_stock (guard against null/zero conversion)
    product.display_stock = product.stock / (product.unit_conversion || 1);

    // Convert CRDT format for client compatibility
    res.json(convertProductForClient(product));
}));

/**
 * GET /products/:id
 * Get a single product
 */
router.get('/:id', asyncHandler(async (req, res) => {
    const product = req.db.prepare('SELECT * FROM products WHERE id = ? AND deleted_at IS NULL').get(req.params.id);

    if (!product) {
        throw new AppError('Product not found', 404, 'PRODUCT_NOT_FOUND');
    }

    // Add display_stock
    product.display_stock = product.stock / product.unit_conversion;

    // Convert CRDT format for client compatibility
    res.json(convertProductForClient(product));
}));

/**
 * PUT /products/:id
 * Update a product
 */
router.put('/:id', asyncHandler(async (req, res) => {
    const { id } = req.params;

    // Check if product exists
    const existing = req.db.prepare('SELECT * FROM products WHERE id = ?').get(id);
    if (!existing) {
        throw new AppError('Product not found', 404, 'PRODUCT_NOT_FOUND');
    }

    const allowedFields = ['name', 'price', 'cost_price', 'stock', 'category', 'sku', 'barcode', 'base_unit', 'selling_unit', 'unit_conversion'];
    const updates = [];
    const params = [];

    for (const field of allowedFields) {
        if (Object.prototype.hasOwnProperty.call(req.body, field)) {
            // Type-check numeric fields
            if (['price', 'cost_price', 'stock', 'unit_conversion'].includes(field)) {
                const val = req.body[field];
                if (val !== null && (typeof val !== 'number' || isNaN(val) || val < 0)) {
                    throw new AppError(`${field} must be a non-negative number or null`, 400, 'VALIDATION_ERROR');
                }
            }

            // FIX: Validate name on update.
            if (field === 'name') {
                const nameVal = req.body[field];
                if (nameVal !== null) {
                    if (typeof nameVal !== 'string' || !nameVal.trim()) {
                        throw new AppError('Name must be a non-empty string', 400, 'VALIDATION_ERROR');
                    }
                    if (nameVal.length > MAX_NAME_LENGTH) {
                        throw new AppError(`Name must not exceed ${MAX_NAME_LENGTH} characters`, 400, 'VALIDATION_ERROR');
                    }
                }
            }

            // FIX: Validate unit fields
            if (field === 'base_unit' || field === 'selling_unit') {
                const unitVal = req.body[field];
                if (unitVal && !VALID_UNITS.includes(unitVal)) {
                    throw new AppError(`Invalid ${field}. Must be one of: ${VALID_UNITS.join(', ')}`, 400, 'VALIDATION_ERROR');
                }
            }

            // Handle stock conversion
            if (field === 'stock') {
                const conversion = req.body.unit_conversion ?? existing.unit_conversion ?? 1;
                updates.push(`stock = ?`);
                params.push(req.body.stock * conversion);
                continue;
            }

            // Unit conversion must be > 0
            if (field === 'unit_conversion') {
                const val = req.body.unit_conversion;
                if (val !== null && (typeof val !== 'number' || val <= 0 || !isFinite(val))) {
                    throw new AppError('unit_conversion must be a positive number', 400, 'VALIDATION_ERROR');
                }
            }

            updates.push(`${field} = ?`);
            params.push(req.body[field] !== undefined ? req.body[field] : null);
        }
    }

    if (updates.length === 0) {
        return res.json(existing);
    }

    const now = new Date().toISOString();
    updates.push('updated_at = ?');
    params.push(now, id);

    try {
        req.db.prepare(`
            UPDATE products SET ${updates.join(', ')} WHERE id = ?
        `).run(...params);
    } catch (err) {
        // Handle constraint violations
        if (err.message && err.message.includes('UNIQUE constraint failed')) {
            if (err.message.includes('sku')) {
                throw new AppError('SKU must be unique', 409, 'DUPLICATE_SKU');
            }
            if (err.message.includes('barcode')) {
                throw new AppError('Barcode must be unique', 409, 'DUPLICATE_BARCODE');
            }
            throw new AppError('Duplicate unique field', 409, 'DUPLICATE_RESOURCE');
        }
        throw err;
    }

    const product = req.db.prepare('SELECT * FROM products WHERE id = ?').get(id);
    res.json(convertProductForClient(product));
}));

/**
 * DELETE /products/:id
 * Delete a product
 */
router.delete('/:id', asyncHandler(async (req, res) => {
    const { id } = req.params;

    // Check if product exists
    const existing = req.db.prepare('SELECT * FROM products WHERE id = ?').get(id);
    if (!existing) {
        throw new AppError('Product not found', 404, 'PRODUCT_NOT_FOUND');
    }

    // Check if product is used in any sales
    const saleItems = req.db.prepare('SELECT COUNT(*) as count FROM sale_items WHERE product_id = ?').get(id);
    if (saleItems.count > 0) {
        throw new AppError('Cannot delete product that has sales history', 409, 'PRODUCT_IN_USE');
    }

    req.db.prepare('DELETE FROM products WHERE id = ?').run(id);

    res.json({ success: true, deleted: id });
}));

module.exports = router;
