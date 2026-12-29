/**
 * Inventory Routes - Stock Management & Multi-Unit Support
 * 
 * Features:
 * - Record inventory transactions (purchase, adjustment, return)
 * - Multi-unit pricing and conversions
 * - Stock audit trail
 * - Low stock alerts
 */

const express = require('express');
const router = express.Router();
const AppError = require('../lib/error/AppError');
const asyncHandler = require('../middleware/asyncHandler');
const { nanoid } = require('nanoid');
const { authMiddleware } = require('../middleware/auth');
const { logAction } = require('../services/auditService');

router.use(authMiddleware);

/**
 * GET /inventory/transactions/:productId
 * Get transaction history for a product
 */
router.get('/transactions/:productId', asyncHandler(async (req, res) => {
    const db = req.db;
    const { productId } = req.params;
    const { limit = 50, offset = 0 } = req.query;

    const transactions = db.prepare(`
        SELECT 
            it.*,
            p.name as product_name,
            p.base_unit,
            p.selling_unit
        FROM inventory_transactions it
        JOIN products p ON it.product_id = p.id
        WHERE it.product_id = ?
        ORDER BY it.created_at DESC
        LIMIT ? OFFSET ?
    `).all(productId, parseInt(limit), parseInt(offset));

    const summary = db.prepare(`
        SELECT 
            SUM(CASE WHEN type = 'PURCHASE' THEN quantity_display ELSE 0 END) as total_purchased,
            SUM(CASE WHEN type = 'SALE' THEN ABS(quantity_display) ELSE 0 END) as total_sold,
            SUM(CASE WHEN type = 'ADJUSTMENT' THEN quantity_display ELSE 0 END) as total_adjusted,
            SUM(CASE WHEN type = 'RETURN' THEN quantity_display ELSE 0 END) as total_returns
        FROM inventory_transactions
        WHERE product_id = ?
    `).get(productId);

    res.json({ transactions, summary });
}));

/**
 * POST /inventory/add-stock
 * Add stock via purchase or adjustment
 */
router.post('/add-stock', asyncHandler(async (req, res) => {
    const db = req.db;
    const { productId, quantity, unitType = 'selling', unitPrice, notes, reference } = req.body;
    const userId = req.user.userId;

    if (!productId || !quantity || quantity <= 0) {
        throw new AppError('Product ID and positive quantity required', 400, 'VALIDATION_ERROR');
    }

    const product = db.prepare('SELECT * FROM products WHERE id = ?').get(productId);
    if (!product) {
        throw new AppError('Product not found', 404, 'PRODUCT_NOT_FOUND');
    }

    // Convert to base units for stock tracking
    const conversion = product.unit_conversion || 1;
    const quantityBase = unitType === 'selling' 
        ? Math.round(quantity * conversion)
        : Math.round(quantity);
    const quantityDisplay = unitType === 'selling'
        ? quantity
        : quantity / conversion;

    const totalValue = unitPrice ? Math.round(quantityDisplay * unitPrice) : null;
    const txId = nanoid();

    db.transaction(() => {
        // Update product stock
        db.prepare('UPDATE products SET stock = stock + ?, updated_at = ? WHERE id = ?')
          .run(quantityBase, new Date().toISOString(), productId);

        // Record transaction
        db.prepare(`
            INSERT INTO inventory_transactions
            (id, product_id, type, quantity, quantity_change, quantity_display, unit_price, total_value,
             reference_type, notes, created_by, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            txId, productId, 'PURCHASE', quantityBase, quantityBase, quantityDisplay, unitPrice || null, totalValue,
            reference?.type || 'manual', notes || null, userId, new Date().toISOString()
        );

        // Audit log
        logAction(db, {
            tenantId: req.user.tenantId,
            userId,
            action: 'INVENTORY_ADD',
            entityType: 'product',
            entityId: productId,
            payload: { quantity: quantityDisplay, unit: product.selling_unit, unitPrice }
        });
    })();

    const updated = db.prepare('SELECT stock, (stock / ?) as display_stock FROM products WHERE id = ?')
                     .get(conversion, productId);

    res.json({
        success: true,
        transactionId: txId,
        newStock: updated.stock,
        displayStock: updated.display_stock,
        unit: product.selling_unit
    });
}));

/**
 * POST /inventory/remove-stock
 * Remove stock (adjustment, damage, etc.)
 */
router.post('/remove-stock', asyncHandler(async (req, res) => {
    const db = req.db;
    const { productId, quantity, unitType = 'selling', reason, notes } = req.body;
    const userId = req.user.userId;

    if (!productId || !quantity || quantity <= 0) {
        throw new AppError('Product ID and positive quantity required', 400, 'VALIDATION_ERROR');
    }

    const product = db.prepare('SELECT * FROM products WHERE id = ?').get(productId);
    if (!product) {
        throw new AppError('Product not found', 404, 'PRODUCT_NOT_FOUND');
    }

    const conversion = product.unit_conversion || 1;
    const quantityBase = unitType === 'selling'
        ? Math.round(quantity * conversion)
        : Math.round(quantity);

    // Check sufficient stock
    if (product.stock < quantityBase) {
        throw new AppError('Insufficient stock', 400, 'INSUFFICIENT_STOCK');
    }

    db.transaction(() => {
        db.prepare('UPDATE products SET stock = stock - ?, updated_at = ? WHERE id = ?')
          .run(quantityBase, new Date().toISOString(), productId);

        const txId = nanoid();
        db.prepare(`
            INSERT INTO inventory_transactions
            (id, product_id, type, quantity, quantity_change, quantity_display, unit_price, total_value,
             reference_type, notes, created_by, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            txId, productId, 'ADJUSTMENT', -quantityBase, -quantityBase, -quantity, null, null,
            reason || 'adjustment', notes || null, userId, new Date().toISOString()
        );

        logAction(db, {
            tenantId: req.user.tenantId,
            userId,
            action: 'INVENTORY_REMOVE',
            entityType: 'product',
            entityId: productId,
            payload: { quantity, reason, notes }
        });
    })();

    const updated = db.prepare('SELECT stock, (stock / ?) as display_stock FROM products WHERE id = ?')
                     .get(conversion, productId);

    res.json({
        success: true,
        newStock: updated.stock,
        displayStock: updated.display_stock,
        unit: product.selling_unit
    });
}));

/**
 * GET /inventory/low-stock
 * Get products below threshold
 */
router.get('/low-stock', asyncHandler(async (req, res) => {
    const db = req.db;
    const products = db.prepare(`
        SELECT 
            id, name, sku, stock, low_stock_threshold,
            base_unit, selling_unit, unit_conversion,
            (stock / unit_conversion) as display_stock
        FROM products
        WHERE stock <= low_stock_threshold
          AND deleted_at IS NULL
        ORDER BY (stock * 1.0 / low_stock_threshold) ASC
    `).all();

    res.json(products);
}));

/**
 * GET /inventory/valuation
 * Get inventory valuation report
 */
router.get('/valuation', asyncHandler(async (req, res) => {
    const db = req.db;
    
    // By category with unit normalization
    const byCategory = db.prepare(`
        SELECT 
            COALESCE(category, 'Uncategorized') as category,
            COUNT(*) as product_count,
            SUM(stock) as total_base_units,
            SUM(stock * cost_price) as total_cost_value,
            SUM(stock * price) as total_retail_value,
            SUM(stock * wholesale_price) as total_wholesale_value
        FROM products
        WHERE deleted_at IS NULL
        GROUP BY category
        ORDER BY total_retail_value DESC
    `).all();

    // Overall summary
    const summary = db.prepare(`
        SELECT 
            COUNT(*) as total_products,
            SUM(stock) as total_base_units,
            SUM(stock * cost_price) as total_cost,
            SUM(stock * price) as total_retail_value
        FROM products
        WHERE deleted_at IS NULL
    `).get();

    res.json({ summary, byCategory });
}));

module.exports = router;
