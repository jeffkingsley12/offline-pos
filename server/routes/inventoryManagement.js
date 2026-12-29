/**
 * Inventory Management Routes v2.0
 */
const express = require('express');
const router = express.Router();
const { nanoid } = require('nanoid');
const AppError = require('../lib/error/AppError');
const asyncHandler = require('../middleware/asyncHandler');
const { logAction } = require('../services/auditService');

// ═══════════════════════════════════════════════════════════════
// LOCATIONS
// ═══════════════════════════════════════════════════════════════

router.get('/locations', asyncHandler(async (req, res) => {
    const db = req.db;
    const locations = db.prepare(`SELECT * FROM locations WHERE is_active = 1 ORDER BY is_default DESC, name ASC`).all();
    res.json(locations);
}));

router.post('/locations', asyncHandler(async (req, res) => {
    const db = req.db;
    const { name, type = 'store', address, phone, manager_name } = req.body;
    if (!name?.trim()) throw new AppError('Location name required', 400);
    const id = nanoid(), now = new Date().toISOString();
    db.prepare(`INSERT INTO locations (id, name, type, address, phone, manager_name, is_active, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`).run(id, name.trim(), type, address || null, phone || null, manager_name || null, now, now);
    logAction(db, { tenantId: req.user.tenantId, userId: req.user.userId, action: 'LOCATION_CREATE', entityType: 'location', entityId: id, payload: { name, type } });
    res.status(201).json(db.prepare('SELECT * FROM locations WHERE id = ?').get(id));
}));

router.put('/locations/:id', asyncHandler(async (req, res) => {
    const db = req.db, { id } = req.params;
    const existing = db.prepare('SELECT * FROM locations WHERE id = ?').get(id);
    if (!existing) throw new AppError('Location not found', 404);
    const updates = [], params = [];
    ['name', 'type', 'address', 'phone', 'manager_name'].forEach(field => {
        if (req.body[field] !== undefined) { updates.push(`${field} = ?`); params.push(req.body[field]); }
    });
    if (req.body.is_active !== undefined) { updates.push('is_active = ?'); params.push(req.body.is_active ? 1 : 0); }
    if (updates.length === 0) return res.json(existing);
    updates.push('updated_at = ?'); params.push(new Date().toISOString(), id);
    db.prepare(`UPDATE locations SET ${updates.join(', ')} WHERE id = ?`).run(...params);
    res.json(db.prepare('SELECT * FROM locations WHERE id = ?').get(id));
}));

// ═══════════════════════════════════════════════════════════════
// PURCHASE ORDERS
// ═══════════════════════════════════════════════════════════════

router.get('/purchase-orders', asyncHandler(async (req, res) => {
    const db = req.db, { status, supplier_id, limit = 50, offset = 0 } = req.query;
    let query = `SELECT po.*, l.name as location_name FROM purchase_orders po LEFT JOIN locations l ON po.location_id = l.id WHERE 1=1`;
    const params = [];
    if (status) { query += ' AND po.status = ?'; params.push(status); }
    if (supplier_id) { query += ' AND po.supplier_id = ?'; params.push(supplier_id); }
    query += ' ORDER BY po.created_at DESC LIMIT ? OFFSET ?';
    params.push(parseInt(limit), parseInt(offset));
    res.json(db.prepare(query).all(...params));
}));

router.get('/purchase-orders/:id', asyncHandler(async (req, res) => {
    const db = req.db, { id } = req.params;
    const order = db.prepare(`SELECT po.*, l.name as location_name FROM purchase_orders po LEFT JOIN locations l ON po.location_id = l.id WHERE po.id = ?`).get(id);
    if (!order) throw new AppError('Purchase order not found', 404);
    const items = db.prepare(`SELECT poi.*, p.name as product_name, p.sku as product_sku FROM purchase_order_items poi JOIN products p ON poi.product_id = p.id WHERE poi.purchase_order_id = ?`).all(id);
    res.json({ ...order, items });
}));

router.post('/purchase-orders', asyncHandler(async (req, res) => {
    const db = req.db, { supplier_id, supplier_name, location_id, items, notes, expected_date } = req.body;
    if (!items?.length) throw new AppError('At least one item required', 400);
    for (const item of items) {
        if (!item.product_id || !item.quantity_ordered || item.quantity_ordered <= 0) throw new AppError('Invalid item data', 400);
    }
    const id = nanoid(), now = new Date().toISOString(), userId = req.user.userId;
    let totalItems = 0, totalQuantity = 0, subtotal = 0;
    const orderItems = items.map(item => {
        const product = db.prepare('SELECT name, cost_price FROM products WHERE id = ?').get(item.product_id);
        if (!product) throw new AppError(`Product not found: ${item.product_id}`, 404);
        const unitPrice = item.unit_price || product.cost_price || 0, totalPrice = unitPrice * item.quantity_ordered;
        totalItems++; totalQuantity += item.quantity_ordered; subtotal += totalPrice;
        return { id: nanoid(), purchase_order_id: id, product_id: item.product_id, product_name: product.name, quantity_ordered: item.quantity_ordered, quantity_received: 0, unit_price: unitPrice, total_price: totalPrice, notes: item.notes || null, created_at: now, updated_hlc: '000000000000000:00000:server' };
    });
    db.transaction(() => {
        db.prepare(`INSERT INTO purchase_orders (id, supplier_id, supplier_name, location_id, status, total_items, total_quantity, subtotal, tax_amount, total_amount, notes, expected_date, created_by, created_at, updated_at, updated_hlc) 
            VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)`)
            .run(id, supplier_id || null, supplier_name || null, location_id || null, totalItems, totalQuantity, subtotal, subtotal, notes || null, expected_date || null, userId, now, now, '000000000000000:00000:server');
        const itemStmt = db.prepare(`INSERT INTO purchase_order_items (id, purchase_order_id, product_id, product_name, quantity_ordered, quantity_received, unit_price, total_price, notes, created_at, updated_hlc) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`);
        orderItems.forEach(item => itemStmt.run(item.id, item.purchase_order_id, item.product_id, item.product_name, item.quantity_ordered, item.unit_price, item.total_price, item.notes, item.created_at, item.updated_hlc));
    })();
    logAction(db, { tenantId: req.user.tenantId, userId, action: 'PO_CREATE', entityType: 'purchase_order', entityId: id, payload: { supplier_name, total_items: totalItems, total_amount: subtotal } });
    const created = db.prepare(`SELECT po.*, l.name as location_name FROM purchase_orders po LEFT JOIN locations l ON po.location_id = l.id WHERE po.id = ?`).get(id);
    res.status(201).json({ ...created, items: orderItems });
}));

router.post('/purchase-orders/:id/receive', asyncHandler(async (req, res) => {
    const db = req.db, { id } = req.params, { received_items, batch_details } = req.body;
    const order = db.prepare('SELECT * FROM purchase_orders WHERE id = ?').get(id);
    if (!order) throw new AppError('Purchase order not found', 404);
    if (order.status === 'completed') throw new AppError('Already completed', 400);
    const now = new Date().toISOString(), userId = req.user.userId;
    db.transaction(() => {
        for (const received of received_items) {
            const item = db.prepare('SELECT * FROM purchase_order_items WHERE id = ? AND purchase_order_id = ?').get(received.item_id, id);
            if (!item) continue;
            const newReceived = Math.min(item.quantity_received + received.quantity_received, item.quantity_ordered);
            db.prepare(`UPDATE purchase_order_items SET quantity_received = ?, updated_hlc = ? WHERE id = ?`).run(newReceived, '000000000000000:00000:server', received.item_id);
            const product = db.prepare('SELECT * FROM products WHERE id = ?').get(item.product_id);
            if (product) {
                const conversion = product.unit_conversion || 1, quantityBase = Math.round(received.quantity_received * conversion);
                db.prepare('UPDATE products SET stock = stock + ?, updated_at = ? WHERE id = ?').run(quantityBase, now, item.product_id);
                db.prepare(`INSERT INTO inventory_transactions (id, product_id, type, quantity, quantity_change, quantity_display, unit_price, total_value, reference_id, reference_type, notes, created_at, created_by, updated_hlc) 
                    VALUES (?, ?, 'PURCHASE', ?, ?, ?, ?, ?, ?, 'purchase_order', ?, ?, ?, ?)`)
                    .run(nanoid(), item.product_id, quantityBase, quantityBase, received.quantity_received, item.unit_price, received.quantity_received * item.unit_price, id, `Received from PO ${id}`, now, userId, '000000000000000:00000:server');
                if (product.track_batches || product.track_expiry || batch_details) {
                    const batchDetail = batch_details?.find(b => b.item_id === received.item_id);
                    db.prepare(`INSERT INTO inventory_batches (id, product_id, location_id, batch_number, quantity_received, quantity_remaining, unit_cost, expiry_date, received_date, supplier_id, purchase_order_id, notes, created_at, updated_hlc)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
                        .run(nanoid(), item.product_id, order.location_id, batchDetail?.batch_number || null, received.quantity_received, received.quantity_received, item.unit_price, batchDetail?.expiry_date || null, now, order.supplier_id, id, `From PO ${id}`, now, '000000000000000:00000:server');
                }
            }
        }
        const remaining = db.prepare(`SELECT SUM(quantity_ordered - quantity_received) as remaining FROM purchase_order_items WHERE purchase_order_id = ?`).get(id);
        const newStatus = remaining.remaining <= 0 ? 'completed' : 'partial';
        db.prepare(`UPDATE purchase_orders SET status = ?, received_date = ?, updated_at = ?, updated_hlc = ? WHERE id = ?`).run(newStatus, now, now, '000000000000000:00000:server', id);
    })();
    logAction(db, { tenantId: req.user.tenantId, userId, action: 'PO_RECEIVE', entityType: 'purchase_order', entityId: id, payload: { received_items } });
    res.json({ success: true, message: 'Stock received' });
}));

// ═══════════════════════════════════════════════════════════════
// STOCK TRANSFERS
// ═══════════════════════════════════════════════════════════════

router.get('/stock-transfers', asyncHandler(async (req, res) => {
    const db = req.db, { status, from_location, to_location, limit = 50, offset = 0 } = req.query;
    let query = `SELECT st.*, fl.name as from_location_name, tl.name as to_location_name FROM stock_transfers st JOIN locations fl ON st.from_location_id = fl.id JOIN locations tl ON st.to_location_id = tl.id WHERE 1=1`;
    const params = [];
    if (status) { query += ' AND st.status = ?'; params.push(status); }
    if (from_location) { query += ' AND st.from_location_id = ?'; params.push(from_location); }
    if (to_location) { query += ' AND st.to_location_id = ?'; params.push(to_location); }
    query += ' ORDER BY st.created_at DESC LIMIT ? OFFSET ?';
    params.push(parseInt(limit), parseInt(offset));
    res.json(db.prepare(query).all(...params));
}));

router.get('/stock-transfers/:id', asyncHandler(async (req, res) => {
    const db = req.db, { id } = req.params;
    const transfer = db.prepare(`SELECT st.*, fl.name as from_location_name, tl.name as to_location_name FROM stock_transfers st JOIN locations fl ON st.from_location_id = fl.id JOIN locations tl ON st.to_location_id = tl.id WHERE st.id = ?`).get(id);
    if (!transfer) throw new AppError('Stock transfer not found', 404);
    const items = db.prepare(`SELECT sti.*, p.name as product_name, p.sku as product_sku FROM stock_transfer_items sti JOIN products p ON sti.product_id = p.id WHERE sti.transfer_id = ?`).all(id);
    res.json({ ...transfer, items });
}));

router.post('/stock-transfers', asyncHandler(async (req, res) => {
    const db = req.db, { from_location_id, to_location_id, items, notes } = req.body;
    if (!from_location_id || !to_location_id) throw new AppError('Both locations required', 400);
    if (from_location_id === to_location_id) throw new AppError('Cannot transfer to same location', 400);
    if (!items?.length) throw new AppError('At least one item required', 400);
    const id = nanoid(), now = new Date().toISOString(), userId = req.user.userId;
    let totalItems = 0, totalQuantity = 0;
    db.transaction(() => {
        db.prepare(`INSERT INTO stock_transfers (id, from_location_id, to_location_id, status, total_items, total_quantity, notes, requested_by, created_at, updated_at, updated_hlc) 
            VALUES (?, ?, ?, 'pending', 0, 0, ?, ?, ?, ?, ?)`).run(id, from_location_id, to_location_id, notes || null, userId, now, now, '000000000000000:00000:server');
        const itemStmt = db.prepare(`INSERT INTO stock_transfer_items (id, transfer_id, product_id, product_name, quantity_sent, quantity_received, unit_cost, notes, created_at, updated_hlc) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`);
        for (const item of items) {
            const product = db.prepare('SELECT name, cost_price FROM products WHERE id = ?').get(item.product_id);
            if (!product) throw new AppError(`Product not found: ${item.product_id}`, 404);
            totalItems++; totalQuantity += item.quantity;
            itemStmt.run(nanoid(), id, item.product_id, product.name, item.quantity, product.cost_price || 0, item.notes || null, now, '000000000000000:00000:server');
        }
        db.prepare('UPDATE stock_transfers SET total_items = ?, total_quantity = ? WHERE id = ?').run(totalItems, totalQuantity, id);
    })();
    logAction(db, { tenantId: req.user.tenantId, userId, action: 'TRANSFER_CREATE', entityType: 'stock_transfer', entityId: id, payload: { from_location_id, to_location_id, total_items: totalItems } });
    const created = db.prepare(`SELECT st.*, fl.name as from_location_name, tl.name as to_location_name FROM stock_transfers st JOIN locations fl ON st.from_location_id = fl.id JOIN locations tl ON st.to_location_id = tl.id WHERE st.id = ?`).get(id);
    res.status(201).json(created);
}));

router.post('/stock-transfers/:id/send', asyncHandler(async (req, res) => {
    const db = req.db, { id } = req.params;
    const transfer = db.prepare('SELECT * FROM stock_transfers WHERE id = ?').get(id);
    if (!transfer) throw new AppError('Transfer not found', 404);
    if (transfer.status !== 'pending') throw new AppError('Must be pending', 400);
    const now = new Date().toISOString(), items = db.prepare('SELECT * FROM stock_transfer_items WHERE transfer_id = ?').all(id);
    db.transaction(() => {
        for (const item of items) {
            const product = db.prepare('SELECT * FROM products WHERE id = ?').get(item.product_id);
            if (product) {
                const conversion = product.unit_conversion || 1, quantityBase = Math.round(item.quantity_sent * conversion);
                if (product.stock < quantityBase) throw new AppError(`Insufficient stock for ${product.name}`, 400);
                db.prepare('UPDATE products SET stock = stock - ? WHERE id = ?').run(quantityBase, item.product_id);
            }
        }
        db.prepare(`UPDATE stock_transfers SET status = 'sent', sent_date = ?, updated_at = ?, updated_hlc = ? WHERE id = ?`).run(now, now, '000000000000000:00000:server', id);
    })();
    logAction(db, { tenantId: req.user.tenantId, userId: req.user.userId, action: 'TRANSFER_SEND', entityType: 'stock_transfer', entityId: id, payload: { items: items.length } });
    res.json({ success: true });
}));

router.post('/stock-transfers/:id/receive', asyncHandler(async (req, res) => {
    const db = req.db, { id } = req.params, { received_items } = req.body;
    const transfer = db.prepare('SELECT * FROM stock_transfers WHERE id = ?').get(id);
    if (!transfer) throw new AppError('Transfer not found', 404);
    if (transfer.status !== 'sent') throw new AppError('Must be sent first', 400);
    const now = new Date().toISOString();
    db.transaction(() => {
        for (const received of received_items) {
            const item = db.prepare('SELECT * FROM stock_transfer_items WHERE id = ?').get(received.item_id);
            if (!item || item.transfer_id !== id) continue;
            db.prepare(`UPDATE stock_transfer_items SET quantity_received = ?, updated_hlc = ? WHERE id = ?`).run(received.quantity_received, '000000000000000:00000:server', received.item_id);
            const product = db.prepare('SELECT * FROM products WHERE id = ?').get(item.product_id);
            if (product) {
                const conversion = product.unit_conversion || 1, quantityBase = Math.round(received.quantity_received * conversion);
                db.prepare('UPDATE products SET stock = stock + ? WHERE id = ?').run(quantityBase, item.product_id);
            }
        }
        db.prepare(`UPDATE stock_transfers SET status = 'received', received_date = ?, updated_at = ?, updated_hlc = ? WHERE id = ?`).run(now, now, '000000000000000:00000:server', id);
    })();
    logAction(db, { tenantId: req.user.tenantId, userId: req.user.userId, action: 'TRANSFER_RECEIVE', entityType: 'stock_transfer', entityId: id, payload: { received_items } });
    res.json({ success: true });
}));

// ═══════════════════════════════════════════════════════════════
// INVENTORY AUDITS
// ═══════════════════════════════════════════════════════════════

router.get('/audits', asyncHandler(async (req, res) => {
    const db = req.db, { status, location_id, limit = 50, offset = 0 } = req.query;
    let query = `SELECT ia.*, l.name as location_name FROM inventory_audits ia LEFT JOIN locations l ON ia.location_id = l.id WHERE 1=1`;
    const params = [];
    if (status) { query += ' AND ia.status = ?'; params.push(status); }
    if (location_id) { query += ' AND ia.location_id = ?'; params.push(location_id); }
    query += ' ORDER BY ia.created_at DESC LIMIT ? OFFSET ?';
    params.push(parseInt(limit), parseInt(offset));
    res.json(db.prepare(query).all(...params));
}));

router.post('/audits', asyncHandler(async (req, res) => {
    const db = req.db, { location_id, audit_type = 'full', product_ids } = req.body;
    const id = nanoid(), now = new Date().toISOString(), userId = req.user.userId;
    let products;
    if (audit_type === 'partial' && product_ids?.length) {
        products = db.prepare(`SELECT id, name, stock, cost_price, price, unit_conversion FROM products WHERE id IN (${product_ids.map(() => '?').join(',')}) AND deleted_at IS NULL`).all(...product_ids);
    } else {
        products = db.prepare(`SELECT id, name, stock, cost_price, price, unit_conversion FROM products WHERE deleted_at IS NULL`).all();
    }
    db.transaction(() => {
        db.prepare(`INSERT INTO inventory_audits (id, location_id, audit_type, status, total_products, counted_products, variance_value, conducted_by, started_at, created_at, updated_hlc) 
            VALUES (?, ?, ?, 'in_progress', ?, 0, 0, ?, ?, ?, ?)`).run(id, location_id || null, audit_type, products.length, userId, now, now, '000000000000000:00000:server');
        const itemStmt = db.prepare(`INSERT INTO audit_items (id, audit_id, product_id, expected_quantity, created_at, updated_hlc) VALUES (?, ?, ?, ?, ?, ?)`);
        for (const product of products) {
            const expectedDisplay = product.stock / (product.unit_conversion || 1);
            itemStmt.run(nanoid(), id, product.id, expectedDisplay, now, '000000000000000:00000:server');
        }
    })();
    logAction(db, { tenantId: req.user.tenantId, userId, action: 'AUDIT_START', entityType: 'inventory_audit', entityId: id, payload: { audit_type, total_products: products.length } });
    const audit = db.prepare(`SELECT ia.*, l.name as location_name FROM inventory_audits ia LEFT JOIN locations l ON ia.location_id = l.id WHERE ia.id = ?`).get(id);
    res.status(201).json(audit);
}));

router.get('/audits/:id/items', asyncHandler(async (req, res) => {
    const db = req.db, { id } = req.params, { uncounted_only } = req.query;
    let query = `SELECT ai.*, p.name as product_name, p.sku, p.selling_unit FROM audit_items ai JOIN products p ON ai.product_id = p.id WHERE ai.audit_id = ?`;
    const params = [id];
    if (uncounted_only === 'true') query += ' AND ai.counted_quantity IS NULL';
    query += ' ORDER BY p.name';
    res.json(db.prepare(query).all(...params));
}));

router.post('/audits/:id/count', asyncHandler(async (req, res) => {
    const db = req.db, { id } = req.params, { counts } = req.body;
    const audit = db.prepare('SELECT * FROM inventory_audits WHERE id = ?').get(id);
    if (!audit) throw new AppError('Audit not found', 404);
    if (audit.status === 'completed') throw new AppError('Already completed', 400);
    const now = new Date().toISOString(), userId = req.user.userId;
    db.transaction(() => {
        for (const count of counts) {
            const item = db.prepare('SELECT * FROM audit_items WHERE id = ? AND audit_id = ?').get(count.item_id, id);
            if (!item) continue;
            const variance = (count.counted_quantity || 0) - item.expected_quantity;
            const product = db.prepare('SELECT cost_price FROM products WHERE id = ?').get(item.product_id);
            const varianceValue = variance * (product?.cost_price || 0);
            db.prepare(`UPDATE audit_items SET counted_quantity = ?, variance_quantity = ?, variance_value = ?, notes = ?, counted_at = ?, counted_by = ?, updated_hlc = ? WHERE id = ?`)
                .run(count.counted_quantity, variance, varianceValue, count.notes || null, now, userId, '000000000000000:00000:server', count.item_id);
        }
        const progress = db.prepare(`SELECT COUNT(*) as total, COUNT(counted_quantity) as counted, SUM(variance_value) as total_variance FROM audit_items WHERE audit_id = ?`).get(id);
        db.prepare(`UPDATE inventory_audits SET counted_products = ?, variance_value = ?, updated_hlc = ? WHERE id = ?`).run(progress.counted, progress.total_variance || 0, '000000000000000:00000:server', id);
    })();
    res.json({ success: true });
}));

router.post('/audits/:id/complete', asyncHandler(async (req, res) => {
    const db = req.db, { id } = req.params, { apply_adjustments = true } = req.body;
    const audit = db.prepare('SELECT * FROM inventory_audits WHERE id = ?').get(id);
    if (!audit) throw new AppError('Audit not found', 404);
    const now = new Date().toISOString(), userId = req.user.userId, items = db.prepare('SELECT * FROM audit_items WHERE audit_id = ?').all(id);
    db.transaction(() => {
        if (apply_adjustments) {
            for (const item of items) {
                if (item.variance_quantity !== 0 && item.counted_quantity !== null) {
                    const product = db.prepare('SELECT * FROM products WHERE id = ?').get(item.product_id);
                    if (product) {
                        const conversion = product.unit_conversion || 1, varianceBase = Math.round(item.variance_quantity * conversion);
                        db.prepare('UPDATE products SET stock = stock + ? WHERE id = ?').run(varianceBase, item.product_id);
                        db.prepare(`INSERT INTO inventory_transactions (id, product_id, type, quantity, quantity_change, quantity_display, reference_id, reference_type, notes, created_at, created_by, updated_hlc) 
                            VALUES (?, ?, 'ADJUSTMENT', ?, ?, ?, ?, 'audit', ?, ?, ?, ?)`)
                            .run(nanoid(), item.product_id, varianceBase, varianceBase, item.variance_quantity, id, `Audit: ${item.variance_quantity > 0 ? '+' : ''}${item.variance_quantity}`, now, userId, '000000000000000:00000:server');
                    }
                }
            }
        }
        db.prepare(`UPDATE inventory_audits SET status = 'completed', completed_at = ?, reviewed_by = ?, updated_hlc = ? WHERE id = ?`).run(now, userId, '000000000000000:00000:server', id);
    })();
    logAction(db, { tenantId: req.user.tenantId, userId, action: 'AUDIT_COMPLETE', entityType: 'inventory_audit', entityId: id, payload: { apply_adjustments, items_adjusted: items.length } });
    res.json({ success: true });
}));

// ═══════════════════════════════════════════════════════════════
// PRODUCT VARIANTS
// ═══════════════════════════════════════════════════════════════

router.get('/products/:id/variants', asyncHandler(async (req, res) => {
    const db = req.db, { id } = req.params;
    res.json(db.prepare(`SELECT * FROM product_variants WHERE product_id = ? AND is_active = 1 ORDER BY variant_name`).all(id));
}));

router.post('/products/:id/variants', asyncHandler(async (req, res) => {
    const db = req.db, { id } = req.params, { sku, barcode, variant_name, option_1_name, option_1_value, option_2_name, option_2_value, option_3_name, option_3_value, price_adjustment = 0, cost_price = 0, stock = 0 } = req.body;
    if (!variant_name) throw new AppError('Variant name required', 400);
    const product = db.prepare('SELECT * FROM products WHERE id = ?').get(id);
    if (!product) throw new AppError('Product not found', 404);
    const variantId = nanoid(), now = new Date().toISOString();
    db.prepare(`INSERT INTO product_variants (id, product_id, sku, barcode, variant_name, option_1_name, option_1_value, option_2_name, option_2_value, option_3_name, option_3_value, price_adjustment, cost_price, stock, is_active, created_at, updated_at, updated_hlc) 
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`)
        .run(variantId, id, sku || null, barcode || null, variant_name, option_1_name || null, option_1_value || null, option_2_name || null, option_2_value || null, option_3_name || null, option_3_value || null, price_adjustment, cost_price, stock, now, now, '000000000000000:00000:server');
    db.prepare('UPDATE products SET has_variants = 1 WHERE id = ?').run(id);
    logAction(db, { tenantId: req.user.tenantId, userId: req.user.userId, action: 'VARIANT_CREATE', entityType: 'product_variant', entityId: variantId, payload: { product_id: id, variant_name, sku } });
    res.status(201).json(db.prepare('SELECT * FROM product_variants WHERE id = ?').get(variantId));
}));

// ═══════════════════════════════════════════════════════════════
// PRODUCT BUNDLES
// ═══════════════════════════════════════════════════════════════

router.get('/products/:id/bundles', asyncHandler(async (req, res) => {
    const db = req.db, { id } = req.params;
    const bundles = db.prepare(`SELECT pb.*, (SELECT COUNT(*) FROM bundle_components WHERE bundle_id = pb.id) as component_count FROM product_bundles pb WHERE pb.product_id = ? AND pb.is_active = 1`).all(id);
    for (const bundle of bundles) {
        bundle.components = db.prepare(`SELECT bc.*, p.name as product_name, p.sku FROM bundle_components bc JOIN products p ON bc.product_id = p.id WHERE bc.bundle_id = ?`).all(bundle.id);
    }
    res.json(bundles);
}));

router.post('/products/:id/bundles', asyncHandler(async (req, res) => {
    const db = req.db, { id } = req.params, { bundle_name, bundle_price, components } = req.body;
    if (!bundle_name || !bundle_price || !components?.length) throw new AppError('Bundle name, price, and components required', 400);
    const product = db.prepare('SELECT * FROM products WHERE id = ?').get(id);
    if (!product) throw new AppError('Product not found', 404);
    const bundleId = nanoid(), now = new Date().toISOString();
    db.transaction(() => {
        db.prepare(`INSERT INTO product_bundles (id, product_id, bundle_name, bundle_price, is_active, created_at, updated_at, updated_hlc) VALUES (?, ?, ?, ?, 1, ?, ?, ?)`)
            .run(bundleId, id, bundle_name, bundle_price, now, now, '000000000000000:00000:server');
        const compStmt = db.prepare(`INSERT INTO bundle_components (id, bundle_id, product_id, variant_id, quantity_required, is_optional, created_at, updated_hlc) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
        for (const comp of components) {
            compStmt.run(nanoid(), bundleId, comp.product_id, comp.variant_id || null, comp.quantity_required || 1, comp.is_optional ? 1 : 0, now, '000000000000000:00000:server');
        }
        db.prepare('UPDATE products SET is_bundle = 1 WHERE id = ?').run(id);
    })();
    logAction(db, { tenantId: req.user.tenantId, userId: req.user.userId, action: 'BUNDLE_CREATE', entityType: 'product_bundle', entityId: bundleId, payload: { product_id: id, bundle_name, component_count: components.length } });
    const bundle = db.prepare('SELECT * FROM product_bundles WHERE id = ?').get(bundleId);
    bundle.components = db.prepare(`SELECT bc.*, p.name as product_name, p.sku FROM bundle_components bc JOIN products p ON bc.product_id = p.id WHERE bc.bundle_id = ?`).all(bundleId);
    res.status(201).json(bundle);
}));

// ═══════════════════════════════════════════════════════════════
// INVENTORY BATCHES / EXPIRY TRACKING
// ═══════════════════════════════════════════════════════════════

router.get('/batches', asyncHandler(async (req, res) => {
    const db = req.db, { product_id, location_id, expiring_before, expired_only, limit = 100 } = req.query;
    let query = `SELECT b.*, p.name as product_name, p.sku, l.name as location_name FROM inventory_batches b JOIN products p ON b.product_id = p.id LEFT JOIN locations l ON b.location_id = l.id WHERE b.is_active = 1 AND b.quantity_remaining > 0`;
    const params = [];
    if (product_id) { query += ' AND b.product_id = ?'; params.push(product_id); }
    if (location_id) { query += ' AND b.location_id = ?'; params.push(location_id); }
    if (expiring_before) { query += ' AND b.expiry_date <= ?'; params.push(expiring_before); }
    if (expired_only === 'true') { query += ` AND b.expiry_date < date('now')`; }
    query += ' ORDER BY b.expiry_date ASC NULLS LAST, b.created_at DESC LIMIT ?';
    params.push(parseInt(limit));
    res.json(db.prepare(query).all(...params));
}));

router.get('/expiry-alerts', asyncHandler(async (req, res) => {
    const db = req.db, { days = 30 } = req.query;
    const batches = db.prepare(`SELECT b.*, p.name as product_name, p.sku, l.name as location_name, julianday(b.expiry_date) - julianday('now') as days_until_expiry 
        FROM inventory_batches b JOIN products p ON b.product_id = p.id LEFT JOIN locations l ON b.location_id = l.id 
        WHERE b.is_active = 1 AND b.quantity_remaining > 0 AND b.expiry_date IS NOT NULL AND b.expiry_date <= date('now', '+${parseInt(days)} days') AND b.expiry_date >= date('now') ORDER BY b.expiry_date ASC`).all();
    const byProduct = {};
    for (const batch of batches) {
        if (!byProduct[batch.product_id]) {
            byProduct[batch.product_id] = { product_id: batch.product_id, product_name: batch.product_name, sku: batch.sku, batches: [], total_quantity: 0 };
        }
        byProduct[batch.product_id].batches.push(batch);
        byProduct[batch.product_id].total_quantity += batch.quantity_remaining;
    }
    res.json({ alert_count: batches.length, products_affected: Object.keys(byProduct).length, batches, by_product: Object.values(byProduct) });
}));

// ═══════════════════════════════════════════════════════════════
// INVENTORY DASHBOARD
// ═══════════════════════════════════════════════════════════════

router.get('/dashboard', asyncHandler(async (req, res) => {
    const db = req.db;
    const lowStock = db.prepare(`SELECT id, name, sku, stock, low_stock_threshold, selling_unit FROM products WHERE stock <= low_stock_threshold * unit_conversion AND deleted_at IS NULL ORDER BY (stock / unit_conversion) ASC LIMIT 20`).all();
    const pendingPOs = db.prepare(`SELECT COUNT(*) as count, SUM(total_amount) as value FROM purchase_orders WHERE status IN ('draft', 'partial')`).get();
    const pendingTransfers = db.prepare(`SELECT COUNT(*) as count FROM stock_transfers WHERE status IN ('pending', 'sent')`).get();
    const activeAudits = db.prepare(`SELECT COUNT(*) as count FROM inventory_audits WHERE status = 'in_progress'`).get();
    const expiringSoon = db.prepare(`SELECT COUNT(*) as count, SUM(quantity_remaining) as quantity FROM inventory_batches WHERE is_active = 1 AND quantity_remaining > 0 AND expiry_date IS NOT NULL AND expiry_date <= date('now', '+30 days') AND expiry_date >= date('now')`).get();
    const valuation = db.prepare(`SELECT SUM(stock * cost_price) as total_cost, SUM(stock * price) as total_retail_value FROM products WHERE deleted_at IS NULL`).get();
    res.json({
        low_stock: { count: lowStock.length, products: lowStock },
        pending_purchase_orders: pendingPOs,
        pending_transfers: pendingTransfers,
        active_audits: activeAudits,
        expiry_alerts: expiringSoon,
        valuation: { total_cost: valuation.total_cost || 0, total_retail_value: valuation.total_retail_value || 0, potential_profit: (valuation.total_retail_value || 0) - (valuation.total_cost || 0) }
    });
}));

module.exports = router;
