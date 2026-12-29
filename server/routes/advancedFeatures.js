/**
 * Advanced Features Routes v21.0
 * Customer Features, Financial Operations, Staff & Platform
 */
'use strict';

const express = require('express');
const { nanoid } = require('nanoid');
const asyncHandler = require('../middleware/asyncHandler');
const AppError = require('../lib/error/AppError');
const auditService = require('../services/auditService');
const paymentService = require('../services/paymentService');

const router = express.Router();

// ═══════════════════════════════════════════════════════════════════════════════
// LOYALTY PROGRAM - Tiers
// ═══════════════════════════════════════════════════════════════════════════════

router.get('/loyalty/tiers', asyncHandler(async (req, res) => {
    const db = req.db;
    const tiers = db.prepare('SELECT * FROM loyalty_tiers ORDER BY min_points ASC').all();
    res.json(tiers);
}));

router.post('/loyalty/tiers', asyncHandler(async (req, res) => {
    const db = req.db;
    const { name, min_points, points_multiplier, discount_percent, benefits } = req.body;
    const id = nanoid();
    const now = new Date().toISOString();

    db.prepare(`INSERT INTO loyalty_tiers (id, name, min_points, points_multiplier, discount_percent, benefits, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, name, min_points || 0, points_multiplier || 1.0, discount_percent || 0, benefits || null, now, now);

    auditService.log(db, req.user.userId, 'CREATE_LOYALTY_TIER', 'loyalty_tier', id, null, { name, min_points });
    res.status(201).json({ id, name, min_points, points_multiplier, discount_percent });
}));

router.put('/loyalty/tiers/:id', asyncHandler(async (req, res) => {
    const db = req.db;
    const { name, min_points, points_multiplier, discount_percent, benefits, is_active } = req.body;
    const existing = db.prepare('SELECT * FROM loyalty_tiers WHERE id = ?').get(req.params.id);
    if (!existing) throw new AppError('Tier not found', 404);

    const now = new Date().toISOString();
    db.prepare(`UPDATE loyalty_tiers SET name = COALESCE(?, name), min_points = COALESCE(?, min_points),
        points_multiplier = COALESCE(?, points_multiplier), discount_percent = COALESCE(?, discount_percent),
        benefits = COALESCE(?, benefits), is_active = COALESCE(?, is_active), updated_at = ? WHERE id = ?`)
        .run(name, min_points, points_multiplier, discount_percent, benefits, is_active, now, req.params.id);

    auditService.log(db, req.user.userId, 'UPDATE_LOYALTY_TIER', 'loyalty_tier', req.params.id, existing, req.body);
    res.json({ id: req.params.id, message: 'Tier updated' });
}));

// ═══════════════════════════════════════════════════════════════════════════════
// LOYALTY PROGRAM - Customer Points
// ═══════════════════════════════════════════════════════════════════════════════

router.get('/loyalty/customers/:customerId', asyncHandler(async (req, res) => {
    const db = req.db;
    const customer = db.prepare(`SELECT c.id, c.name, c.loyalty_points, c.total_lifetime_spent, c.last_purchase_date,
        t.name as tier_name, t.points_multiplier, t.discount_percent, t.benefits
        FROM customers c LEFT JOIN loyalty_tiers t ON c.loyalty_tier_id = t.id
        WHERE c.id = ? AND c.deleted_at IS NULL`).get(req.params.customerId);

    if (!customer) throw new AppError('Customer not found', 404);

    const transactions = db.prepare('SELECT * FROM loyalty_transactions WHERE customer_id = ? ORDER BY created_at DESC LIMIT 50')
        .all(req.params.customerId);

    res.json({ customer, transactions });
}));

router.post('/loyalty/adjust-points', asyncHandler(async (req, res) => {
    if (req.user.role !== 'owner' && req.user.role !== 'manager') {
        throw new AppError('Unauthorized', 403);
    }
    const db = req.db;
    const { customer_id, points_change, reason } = req.body;

    const customer = db.prepare('SELECT loyalty_points FROM customers WHERE id = ?').get(customer_id);
    if (!customer) throw new AppError('Customer not found', 404);

    const newBalance = customer.loyalty_points + points_change;
    if (newBalance < 0) throw new AppError('Points cannot go negative', 400);

    const now = new Date().toISOString();
    const txId = nanoid();

    db.prepare(`INSERT INTO loyalty_transactions (id, customer_id, points_change, points_balance, transaction_type, description, created_at)
        VALUES (?, ?, ?, ?, 'manual_adjustment', ?, ?)`)
        .run(txId, customer_id, points_change, newBalance, reason || 'Manual adjustment', now);

    db.prepare('UPDATE customers SET loyalty_points = ? WHERE id = ?').run(newBalance, customer_id);
    auditService.log(db, req.user.userId, 'LOYALTY_ADJUST_POINTS', 'customer', customer_id,
        { old_points: customer.loyalty_points }, { new_points: newBalance, reason });

    res.json({ id: txId, customer_id, points_change, new_balance: newBalance });
}));

// ═══════════════════════════════════════════════════════════════════════════════
// GIFT CARDS
// ═══════════════════════════════════════════════════════════════════════════════

router.get('/gift-cards', asyncHandler(async (req, res) => {
    const db = req.db;
    const { status, search } = req.query;
    let sql = 'SELECT * FROM gift_cards WHERE 1=1';
    const params = [];

    if (status) { sql += ' AND status = ?'; params.push(status); }
    if (search) {
        sql += ' AND (card_number LIKE ? OR recipient_name LIKE ? OR recipient_email LIKE ?)';
        const like = `%${search}%`;
        params.push(like, like, like);
    }
    sql += ' ORDER BY created_at DESC';
    res.json(db.prepare(sql).all(...params));
}));

router.post('/gift-cards', asyncHandler(async (req, res) => {
    const db = req.db;
    const { card_number, initial_balance, recipient_name, recipient_email, recipient_phone, giver_name, expiry_date } = req.body;

    if (!card_number || !initial_balance) throw new AppError('Card number and initial balance required', 400);

    const existing = db.prepare('SELECT id FROM gift_cards WHERE card_number = ?').get(card_number);
    if (existing) throw new AppError('Card number already exists', 409);

    const id = nanoid();
    const now = new Date().toISOString();

    db.prepare(`INSERT INTO gift_cards (id, card_number, initial_balance, current_balance, status,
        recipient_name, recipient_email, recipient_phone, giver_name, expiry_date, created_by, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, card_number, initial_balance, initial_balance, recipient_name || null,
            recipient_email || null, recipient_phone || null, giver_name || null,
            expiry_date || null, req.user.userId, now, now);

    auditService.log(db, req.user.userId, 'CREATE_GIFT_CARD', 'gift_card', id, null, { card_number, initial_balance });
    res.status(201).json({ id, card_number, initial_balance, current_balance: initial_balance });
}));

router.get('/gift-cards/:cardNumber/balance', asyncHandler(async (req, res) => {
    const db = req.db;
    const card = db.prepare('SELECT id, card_number, current_balance, status, expiry_date, recipient_name FROM gift_cards WHERE card_number = ?')
        .get(req.params.cardNumber);
    if (!card) throw new AppError('Gift card not found', 404);

    if (card.expiry_date && new Date(card.expiry_date) < new Date()) card.status = 'expired';

    res.json({ card_number: card.card_number, current_balance: card.current_balance, status: card.status,
        expires: card.expiry_date, recipient: card.recipient_name });
}));

// ═══════════════════════════════════════════════════════════════════════════════
// RETURNS & REFUNDS
// ═══════════════════════════════════════════════════════════════════════════════

router.get('/return-reasons', asyncHandler(async (req, res) => {
    res.json(req.db.prepare('SELECT * FROM return_reasons WHERE is_active = 1 ORDER BY name').all());
}));

router.post('/returns', asyncHandler(async (req, res) => {
    const db = req.db;
    const { original_sale_id, items, return_reason, reason_description, refund_method, refund_amount, notes } = req.body;

    if (!original_sale_id || !items || !items.length) throw new AppError('Original sale ID and items required', 400);

    const originalSale = db.prepare('SELECT * FROM sales WHERE id = ?').get(original_sale_id);
    if (!originalSale) throw new AppError('Original sale not found', 404);

    const now = new Date().toISOString();
    const returnId = nanoid();

    db.prepare(`INSERT INTO sales (id, tenant_id, total_amount, discount_amount, tax_amount, paid_amount,
        change_amount, payment_method, status, cashier_id, customer_id, notes, is_return, original_sale_id,
        return_reason, return_status, created_at)
        VALUES (?, ?, ?, 0, 0, ?, 0, ?, 'completed', ?, ?, ?, 1, ?, ?, 'processed', ?)`)
        .run(returnId, req.tenantId, -Math.abs(refund_amount), Math.abs(refund_amount),
            refund_method || originalSale.payment_method, req.user.userId, originalSale.customer_id,
            notes || null, original_sale_id, return_reason || null, now);

    for (const item of items) {
        const returnItemId = nanoid();
        db.prepare(`INSERT INTO sale_items (id, sale_id, product_id, quantity, unit_price, total_price, unit_cost, total_cost)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(returnItemId, returnId, item.product_id, -Math.abs(item.quantity), item.unit_price,
                -Math.abs(item.total_price), item.unit_cost || 0, -(item.unit_cost * item.quantity) || 0);

        db.prepare('UPDATE products SET stock = stock + ? WHERE id = ?').run(item.quantity, item.product_id);

        const invTxId = nanoid();
        db.prepare(`INSERT INTO inventory_transactions (id, product_id, type, quantity, reference_id, reference_type, notes, created_at)
            VALUES (?, ?, 'return', ?, ?, 'sale', ?, ?)`)
            .run(invTxId, item.product_id, item.quantity, returnId, `Return: ${return_reason || 'No reason'}`, now);
    }

    auditService.log(db, req.user.userId, 'PROCESS_RETURN', 'sale', returnId,
        { original_sale_id }, { refund_amount, items: items.length });

    res.status(201).json({ return_id: returnId, original_sale_id, refund_amount, items_processed: items.length, status: 'processed' });
}));

router.get('/returns', asyncHandler(async (req, res) => {
    const db = req.db;
    const { limit = 50, offset = 0, customer_id } = req.query;

    let sql = `SELECT s.*, c.name as customer_name FROM sales s
        LEFT JOIN customers c ON s.customer_id = c.id WHERE s.is_return = 1`;
    const params = [];

    if (customer_id) { sql += ' AND s.customer_id = ?'; params.push(customer_id); }
    sql += ' ORDER BY s.created_at DESC LIMIT ? OFFSET ?';
    params.push(parseInt(limit), parseInt(offset));

    res.json(db.prepare(sql).all(...params));
}));

// ═══════════════════════════════════════════════════════════════════════════════
// CASH MANAGEMENT - Registers & Shifts
// ═══════════════════════════════════════════════════════════════════════════════

router.get('/cash/registers', asyncHandler(async (req, res) => {
    const db = req.db;
    res.json(db.prepare(`SELECT r.*, l.name as location_name FROM registers r
        LEFT JOIN locations l ON r.location_id = l.id WHERE r.is_active = 1 ORDER BY r.name`).all());
}));

router.post('/cash/registers', asyncHandler(async (req, res) => {
    const db = req.db;
    const { name, location_id, device_id } = req.body;
    if (!name) throw new AppError('Register name required', 400);

    const id = nanoid();
    const now = new Date().toISOString();

    db.prepare('INSERT INTO registers (id, name, location_id, device_id, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)')
        .run(id, name, location_id || null, device_id || null, now, now);

    auditService.log(db, req.user.userId, 'CREATE_REGISTER', 'register', id, null, { name, location_id });
    res.status(201).json({ id, name, location_id });
}));

router.get('/cash/shifts', asyncHandler(async (req, res) => {
    const db = req.db;
    const { register_id, user_id, is_closed, limit = 50 } = req.query;

    let sql = `SELECT s.*, r.name as register_name, u.name as user_name, c.name as closed_by_name
        FROM cash_shifts s JOIN registers r ON s.register_id = r.id
        JOIN users u ON s.user_id = u.id LEFT JOIN users c ON s.closed_by = c.id WHERE 1=1`;
    const params = [];

    if (register_id) { sql += ' AND s.register_id = ?'; params.push(register_id); }
    if (user_id) { sql += ' AND s.user_id = ?'; params.push(user_id); }
    if (is_closed !== undefined) { sql += ' AND s.is_closed = ?'; params.push(is_closed === 'true' ? 1 : 0); }

    sql += ' ORDER BY s.opened_at DESC LIMIT ?';
    params.push(parseInt(limit));

    res.json(db.prepare(sql).all(...params));
}));

router.get('/cash/shifts/current', asyncHandler(async (req, res) => {
    const db = req.db;
    const shift = db.prepare(`SELECT s.*, r.name as register_name FROM cash_shifts s
        JOIN registers r ON s.register_id = r.id
        WHERE s.user_id = ? AND s.is_closed = 0 ORDER BY s.opened_at DESC LIMIT 1`).get(req.user.userId);

    if (!shift) return res.json({ open_shift: null });

    const transactions = db.prepare('SELECT * FROM cash_transactions WHERE shift_id = ? ORDER BY created_at DESC').all(shift.id);
    res.json({ open_shift: shift, transactions });
}));

router.post('/cash/shifts/open', asyncHandler(async (req, res) => {
    const db = req.db;
    const { register_id, opening_balance } = req.body;

    if (!register_id || opening_balance === undefined) throw new AppError('Register ID and opening balance required', 400);

    const existing = db.prepare('SELECT id FROM cash_shifts WHERE user_id = ? AND is_closed = 0').get(req.user.userId);
    if (existing) throw new AppError('You already have an open shift', 400);

    const id = nanoid();
    const now = new Date().toISOString();

    db.prepare(`INSERT INTO cash_shifts (id, register_id, user_id, opened_at, opening_balance, is_closed, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 0, ?, ?)`)
        .run(id, register_id, req.user.userId, now, opening_balance, now, now);

    auditService.log(db, req.user.userId, 'OPEN_CASH_SHIFT', 'cash_shift', id, null, { register_id, opening_balance });
    res.status(201).json({ id, register_id, opening_balance, opened_at: now });
}));

router.post('/cash/shifts/:id/close', asyncHandler(async (req, res) => {
    const db = req.db;
    const { actual_closing_balance, discrepancy_note } = req.body;

    const shift = db.prepare('SELECT * FROM cash_shifts WHERE id = ?').get(req.params.id);
    if (!shift) throw new AppError('Shift not found', 404);
    if (shift.is_closed) throw new AppError('Shift already closed', 400);
    if (shift.user_id !== req.user.userId && req.user.role !== 'owner' && req.user.role !== 'manager') {
        throw new AppError('Unauthorized', 403);
    }

    const expectedBalance = shift.opening_balance + shift.total_cash_sales - shift.total_cash_refunds + shift.total_cash_in - shift.total_cash_out;
    const discrepancy = actual_closing_balance - expectedBalance;
    const now = new Date().toISOString();

    db.prepare(`UPDATE cash_shifts SET closed_at = ?, expected_closing_balance = ?, actual_closing_balance = ?,
        discrepancy = ?, discrepancy_note = ?, is_closed = 1, closed_by = ?, updated_at = ? WHERE id = ?`)
        .run(now, expectedBalance, actual_closing_balance, discrepancy, discrepancy_note || null, req.user.userId, now, req.params.id);

    auditService.log(db, req.user.userId, 'CLOSE_CASH_SHIFT', 'cash_shift', req.params.id,
        { opening_balance: shift.opening_balance },
        { actual_closing_balance, discrepancy, expected_balance: expectedBalance });

    res.json({ shift_id: req.params.id, opening_balance: shift.opening_balance, expected_balance: expectedBalance,
        actual_closing_balance, discrepancy, closed_at: now });
}));

router.post('/cash/shifts/:id/pay-in', asyncHandler(async (req, res) => {
    const db = req.db;
    const { amount, description } = req.body;
    if (!amount || amount <= 0) throw new AppError('Valid amount required', 400);

    const shift = db.prepare('SELECT * FROM cash_shifts WHERE id = ? AND is_closed = 0').get(req.params.id);
    if (!shift) throw new AppError('Active shift not found', 404);

    const id = nanoid();
    const now = new Date().toISOString();

    db.prepare(`INSERT INTO cash_transactions (id, shift_id, transaction_type, amount, description, created_by, created_at)
        VALUES (?, ?, 'pay_in', ?, ?, ?, ?)`)
        .run(id, req.params.id, amount, description || 'Cash in', req.user.userId, now);

    db.prepare('UPDATE cash_shifts SET total_cash_in = total_cash_in + ? WHERE id = ?').run(amount, req.params.id);
    auditService.log(db, req.user.userId, 'CASH_PAY_IN', 'cash_transaction', id, null, { amount, description });
    res.json({ id, shift_id: req.params.id, amount, type: 'pay_in' });
}));

router.post('/cash/shifts/:id/pay-out', asyncHandler(async (req, res) => {
    const db = req.db;
    const { amount, description } = req.body;
    if (!amount || amount <= 0) throw new AppError('Valid amount required', 400);

    const shift = db.prepare('SELECT * FROM cash_shifts WHERE id = ? AND is_closed = 0').get(req.params.id);
    if (!shift) throw new AppError('Active shift not found', 404);

    const id = nanoid();
    const now = new Date().toISOString();

    db.prepare(`INSERT INTO cash_transactions (id, shift_id, transaction_type, amount, description, created_by, created_at)
        VALUES (?, ?, 'pay_out', ?, ?, ?, ?)`)
        .run(id, req.params.id, -Math.abs(amount), description || 'Cash out', req.user.userId, now);

    db.prepare('UPDATE cash_shifts SET total_cash_out = total_cash_out + ? WHERE id = ?').run(amount, req.params.id);
    auditService.log(db, req.user.userId, 'CASH_PAY_OUT', 'cash_transaction', id, null, { amount, description });
    res.json({ id, shift_id: req.params.id, amount: -Math.abs(amount), type: 'pay_out' });
}));

// ═══════════════════════════════════════════════════════════════════════════════
// EXPENSE TRACKING
// ═══════════════════════════════════════════════════════════════════════════════

router.get('/expenses/categories', asyncHandler(async (req, res) => {
    res.json(req.db.prepare('SELECT * FROM expense_categories WHERE is_active = 1 ORDER BY name').all());
}));

router.get('/expenses', asyncHandler(async (req, res) => {
    const db = req.db;
    const { from, to, category_id, status, location_id, limit = 50 } = req.query;

    let sql = `SELECT e.*, ec.name as category_name, l.name as location_name
        FROM expenses e JOIN expense_categories ec ON e.category_id = ec.id
        LEFT JOIN locations l ON e.location_id = l.id WHERE 1=1`;
    const params = [];

    if (from) { sql += ' AND e.expense_date >= ?'; params.push(from); }
    if (to) { sql += ' AND e.expense_date <= ?'; params.push(to); }
    if (category_id) { sql += ' AND e.category_id = ?'; params.push(category_id); }
    if (status) { sql += ' AND e.status = ?'; params.push(status); }
    if (location_id) { sql += ' AND e.location_id = ?'; params.push(location_id); }

    sql += ' ORDER BY e.expense_date DESC LIMIT ?';
    params.push(parseInt(limit));
    res.json(db.prepare(sql).all(...params));
}));

router.post('/expenses', asyncHandler(async (req, res) => {
    const db = req.db;
    const { category_id, amount, description, vendor, receipt_number, location_id, expense_date } = req.body;
    if (!category_id || !amount || !expense_date) throw new AppError('Category, amount, and expense date required', 400);

    const id = nanoid();
    const now = new Date().toISOString();

    db.prepare(`INSERT INTO expenses (id, category_id, amount, description, vendor, receipt_number,
        location_id, expense_date, created_by, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`)
        .run(id, category_id, amount, description || null, vendor || null, receipt_number || null,
            location_id || null, expense_date, req.user.userId, now, now);

    auditService.log(db, req.user.userId, 'CREATE_EXPENSE', 'expense', id, null, { category_id, amount, description });
    res.status(201).json({ id, category_id, amount, status: 'pending' });
}));

router.get('/expenses/summary', asyncHandler(async (req, res) => {
    const db = req.db;
    const { from, to } = req.query;

    const summary = db.prepare(`SELECT ec.name as category_name, COUNT(*) as count,
        SUM(e.amount) as total_amount, ec.is_tax_deductible
        FROM expenses e JOIN expense_categories ec ON e.category_id = ec.id
        WHERE e.status = 'approved' AND (? IS NULL OR e.expense_date >= ?) AND (? IS NULL OR e.expense_date <= ?)
        GROUP BY e.category_id ORDER BY total_amount DESC`).all(from || null, from || null, to || null, to || null);

    const total = summary.reduce((sum, s) => sum + s.total_amount, 0);
    res.json({ summary, total, from, to });
}));

// ═══════════════════════════════════════════════════════════════════════════════
// INVOICING
// ═══════════════════════════════════════════════════════════════════════════════

router.get('/invoices', asyncHandler(async (req, res) => {
    const db = req.db;
    const { status, customer_id, from, to, limit = 50 } = req.query;

    let sql = `SELECT i.*, c.name as customer_name, c.email as customer_email
        FROM invoices i JOIN customers c ON i.customer_id = c.id WHERE 1=1`;
    const params = [];

    if (status) { sql += ' AND i.status = ?'; params.push(status); }
    if (customer_id) { sql += ' AND i.customer_id = ?'; params.push(customer_id); }
    if (from) { sql += ' AND i.issue_date >= ?'; params.push(from); }
    if (to) { sql += ' AND i.issue_date <= ?'; params.push(to); }

    sql += ' ORDER BY i.issue_date DESC LIMIT ?';
    params.push(parseInt(limit));
    res.json(db.prepare(sql).all(...params));
}));

router.post('/invoices', asyncHandler(async (req, res) => {
    const db = req.db;
    const { customer_id, items, terms_days, notes, terms_conditions } = req.body;
    if (!customer_id || !items || !items.length) throw new AppError('Customer and items required', 400);

    const customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(customer_id);
    if (!customer) throw new AppError('Customer not found', 404);

    const id = nanoid();
    const now = new Date().toISOString();
    const invoiceNumber = `INV-${Date.now()}`;

    let subtotal = 0;
    for (const item of items) subtotal += item.quantity * item.unit_price;
    const taxAmount = Math.round(subtotal * 0.15);
    const totalAmount = subtotal + taxAmount;
    const dueDays = terms_days || 30;
    const dueDate = new Date();
    dueDate.setDate(dueDate.getDate() + dueDays);

    db.prepare(`INSERT INTO invoices (id, customer_id, invoice_number, subtotal, tax_amount, total_amount,
        balance_due, terms_days, issue_date, due_date, notes, terms_conditions, created_by, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unpaid', ?, ?)`)
        .run(id, customer_id, invoiceNumber, subtotal, taxAmount, totalAmount, totalAmount, dueDays,
            now, dueDate.toISOString(), notes || null, terms_conditions || null, req.user.userId, now, now);

    for (const item of items) {
        const itemId = nanoid();
        const totalPrice = item.quantity * item.unit_price;
        db.prepare(`INSERT INTO invoice_items (id, invoice_id, description, quantity, unit_price, total_price)
            VALUES (?, ?, ?, ?, ?, ?)`)
            .run(itemId, id, item.description, item.quantity, item.unit_price, totalPrice);
    }

    auditService.log(db, req.user.userId, 'CREATE_INVOICE', 'invoice', id, null,
        { customer_id, total_amount: totalAmount, invoice_number: invoiceNumber });

    res.status(201).json({ id, invoice_number: invoiceNumber, customer_id, total_amount: totalAmount,
        balance_due: totalAmount, due_date: dueDate.toISOString(), status: 'unpaid' });
}));

router.post('/invoices/:id/payment', asyncHandler(async (req, res) => {
    const db = req.db;
    const { amount, payment_method, reference_number } = req.body;
    if (!amount || amount <= 0) throw new AppError('Valid amount required', 400);

    const invoice = db.prepare('SELECT * FROM invoices WHERE id = ?').get(req.params.id);
    if (!invoice) throw new AppError('Invoice not found', 404);

    const newPaid = invoice.amount_paid + amount;
    const newBalance = invoice.total_amount - newPaid;
    let status = 'partial';
    if (newBalance <= 0) status = 'paid';
    else if (new Date(invoice.due_date) < new Date()) status = 'overdue';

    const now = new Date().toISOString();
    db.prepare(`UPDATE invoices SET amount_paid = ?, balance_due = ?, status = ?, paid_date = ?,
        updated_at = ? WHERE id = ?`).run(newPaid, newBalance, status, newBalance <= 0 ? now : null, now, req.params.id);

    auditService.log(db, req.user.userId, 'INVOICE_PAYMENT', 'invoice', req.params.id,
        { previous_balance: invoice.balance_due }, { payment: amount, new_balance: newBalance });

    res.json({ invoice_id: req.params.id, amount_paid: amount, new_balance: newBalance, status });
}));

// ═══════════════════════════════════════════════════════════════════════════════
// TIME CLOCK - Staff Attendance
// ═══════════════════════════════════════════════════════════════════════════════

router.get('/time-entries', asyncHandler(async (req, res) => {
    const db = req.db;
    const { user_id, from, to, limit = 50 } = req.query;

    let sql = `SELECT t.*, u.name as user_name, l.name as location_name, a.name as approved_by_name
        FROM time_entries t JOIN users u ON t.user_id = u.id
        LEFT JOIN locations l ON t.location_id = l.id
        LEFT JOIN users a ON t.approved_by = a.id WHERE 1=1`;
    const params = [];

    if (user_id) { sql += ' AND t.user_id = ?'; params.push(user_id); }
    if (from) { sql += ' AND t.timestamp >= ?'; params.push(from); }
    if (to) { sql += ' AND t.timestamp <= ?'; params.push(to); }

    sql += ' ORDER BY t.timestamp DESC LIMIT ?';
    params.push(parseInt(limit));
    res.json(db.prepare(sql).all(...params));
}));

router.post('/time-entries', asyncHandler(async (req, res) => {
    const db = req.db;
    const { entry_type, location_id, notes, latitude, longitude } = req.body;

    const id = nanoid();
    const now = new Date().toISOString();

    db.prepare(`INSERT INTO time_entries (id, user_id, location_id, entry_type, timestamp, notes,
        latitude, longitude, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, req.user.userId, location_id || null, entry_type, now, notes || null,
            latitude || null, longitude || null, now);

    auditService.log(db, req.user.userId, 'TIME_CLOCK', 'time_entry', id, null, { entry_type, location_id });
    res.status(201).json({ id, user_id: req.user.userId, entry_type, timestamp: now });
}));

// ═══════════════════════════════════════════════════════════════════════════════
// SHRINKAGE TRACKING
// ═══════════════════════════════════════════════════════════════════════════════

router.get('/shrinkage', asyncHandler(async (req, res) => {
    const db = req.db;
    const { from, to, product_id, location_id, reason_category } = req.query;

    let sql = `SELECT s.*, p.name as product_name, l.name as location_name
        FROM shrinkage_events s
        JOIN products p ON s.product_id = p.id
        LEFT JOIN locations l ON s.location_id = l.id WHERE 1=1`;
    const params = [];

    if (from) { sql += ' AND s.discovered_at >= ?'; params.push(from); }
    if (to) { sql += ' AND s.discovered_at <= ?'; params.push(to); }
    if (product_id) { sql += ' AND s.product_id = ?'; params.push(product_id); }
    if (location_id) { sql += ' AND s.location_id = ?'; params.push(location_id); }
    if (reason_category) { sql += ' AND s.reason_category = ?'; params.push(reason_category); }

    sql += ' ORDER BY s.discovered_at DESC';
    res.json(db.prepare(sql).all(...params));
}));

router.post('/shrinkage', asyncHandler(async (req, res) => {
    const db = req.db;
    const { product_id, location_id, quantity_lost, unit_cost, reason_category, reason_description, discovered_at } = req.body;

    if (!product_id || !quantity_lost) throw new AppError('Product and quantity required', 400);

    const product = db.prepare('SELECT cost_price, stock FROM products WHERE id = ?').get(product_id);
    if (!product) throw new AppError('Product not found', 404);

    const cost = unit_cost || product.cost_price;
    const totalValue = quantity_lost * cost;

    const id = nanoid();
    const now = new Date().toISOString();

    db.prepare(`INSERT INTO shrinkage_events (id, product_id, location_id, quantity_lost, unit_cost,
        total_value, reason_category, reason_description, discovered_at, recorded_by, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, product_id, location_id || null, quantity_lost, cost, totalValue,
            reason_category || null, reason_description || null, discovered_at || now, req.user.userId, now);

    // Adjust inventory
    db.prepare('UPDATE products SET stock = stock - ? WHERE id = ?').run(quantity_lost, product_id);

    const invTxId = nanoid();
    db.prepare(`INSERT INTO inventory_transactions (id, product_id, type, quantity, reference_id, reference_type, notes, created_at)
        VALUES (?, ?, 'shrinkage', ?, ?, 'shrinkage', ?, ?)`)
        .run(invTxId, product_id, -quantity_lost, id, `Shrinkage: ${reason_category || 'Unknown'}`, now);

    auditService.log(db, req.user.userId, 'RECORD_SHRINKAGE', 'shrinkage', id, null,
        { product_id, quantity_lost, total_value, reason_category });

    res.status(201).json({ id, product_id, quantity_lost, total_value, reason_category });
}));

router.get('/shrinkage/summary', asyncHandler(async (req, res) => {
    const db = req.db;
    const { from, to } = req.query;

    const summary = db.prepare(`SELECT reason_category, COUNT(*) as count,
        SUM(quantity_lost) as total_quantity, SUM(total_value) as total_value
        FROM shrinkage_events
        WHERE (? IS NULL OR discovered_at >= ?) AND (? IS NULL OR discovered_at <= ?)
        GROUP BY reason_category ORDER BY total_value DESC`)
        .all(from || null, from || null, to || null, to || null);

    const total = summary.reduce((sum, s) => sum + s.total_value, 0);
    res.json({ summary, total, from, to });
}));

// ═══════════════════════════════════════════════════════════════════════════════
// DATA EXPORT
// ═══════════════════════════════════════════════════════════════════════════════

router.get('/export/sales', asyncHandler(async (req, res) => {
    const db = req.db;
    const { from, to } = req.query;

    const sales = db.prepare(`SELECT s.id, s.created_at, s.total_amount, s.discount_amount, s.tax_amount,
        s.paid_amount, s.payment_method, s.status, c.name as customer_name, u.name as cashier_name
        FROM sales s LEFT JOIN customers c ON s.customer_id = c.id
        LEFT JOIN users u ON s.cashier_id = u.id
        WHERE s.is_return = 0 AND (? IS NULL OR s.created_at >= ?) AND (? IS NULL OR s.created_at <= ?)`)
        .all(from || null, from || null, to || null, to || null);

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="sales.csv"');

    const headers = ['ID', 'Date', 'Total', 'Discount', 'Tax', 'Paid', 'Payment Method', 'Status', 'Customer', 'Cashier'];
    let csv = headers.join(',') + '\n';
    for (const s of sales) {
        csv += `${s.id},${s.created_at},${s.total_amount},${s.discount_amount},${s.tax_amount},${s.paid_amount},${s.payment_method},${s.status},${s.customer_name || ''},${s.cashier_name || ''}\n`;
    }
    res.send(csv);
}));

router.get('/export/products', asyncHandler(async (req, res) => {
    const products = req.db.prepare(`SELECT id, name, sku, price, cost_price, stock, category,
        low_stock_threshold, created_at FROM products WHERE deleted_at IS NULL`).all();

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="products.csv"');

    const headers = ['ID', 'Name', 'SKU', 'Price', 'Cost Price', 'Stock', 'Category', 'Low Stock Threshold', 'Created'];
    let csv = headers.join(',') + '\n';
    for (const p of products) {
        csv += `${p.id},"${p.name}",${p.sku || ''},${p.price},${p.cost_price},${p.stock},${p.category || ''},${p.low_stock_threshold},${p.created_at}\n`;
    }
    res.send(csv);
}));

router.get('/export/customers', asyncHandler(async (req, res) => {
    const customers = req.db.prepare(`SELECT id, name, phone, email, credit_limit, total_debt,
        loyalty_points, total_lifetime_spent, last_purchase_date, created_at
        FROM customers WHERE deleted_at IS NULL`).all();

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="customers.csv"');

    const headers = ['ID', 'Name', 'Phone', 'Email', 'Credit Limit', 'Total Debt', 'Loyalty Points', 'Lifetime Spent', 'Last Purchase', 'Created'];
    let csv = headers.join(',') + '\n';
    for (const c of customers) {
        csv += `${c.id},"${c.name}",${c.phone || ''},${c.email || ''},${c.credit_limit},${c.total_debt},${c.loyalty_points},${c.total_lifetime_spent},${c.last_purchase_date || ''},${c.created_at}\n`;
    }
    res.send(csv);
}));

// ═══════════════════════════════════════════════════════════════════════════════
// MOBILE MONEY POS CHECKOUT
// ═══════════════════════════════════════════════════════════════════════════════

router.post('/payments/mobile-money/collect', asyncHandler(async (req, res) => {
    const { phone_number, amount, provider } = req.body;
    if (!phone_number || !amount || amount <= 0) {
        throw new AppError('Valid phone number and amount required', 400);
    }

    // Auto-detect provider if needed
    let detectedProvider = provider;
    if (!detectedProvider || detectedProvider === 'auto') {
        const cleaned = phone_number.replace(/\D/g, '');
        if (/^(?:256|0)?(77|78|76)/.test(cleaned)) {
            detectedProvider = 'mtn_mobile_money';
        } else if (/^(?:256|0)?(70|75|74)/.test(cleaned)) {
            detectedProvider = 'airtel_money';
        } else {
            detectedProvider = 'mtn_mobile_money';
        }
    }

    const referenceId = `pos_sale_${req.user.tenantId}_${nanoid(8)}`;

    try {
        let result;
        if (detectedProvider === 'airtel_money' && process.env.AIRTEL_API_KEY) {
            result = await paymentService.initiateAirtelPayment(req.user.tenantId, amount, phone_number, referenceId);
        } else if (process.env.MTN_API_KEY) {
            result = await paymentService.initiateMtnPayment(req.user.tenantId, amount, phone_number, referenceId);
        } else {
            // Mock sandbox payment prompt for development/testing
            result = {
                success: true,
                transactionId: `mock_${nanoid(12)}`,
                status: 'pending',
                provider: detectedProvider,
                isMock: true
            };
        }

        res.json({
            success: true,
            referenceId,
            transactionId: result.transactionId || referenceId,
            provider: detectedProvider,
            message: `USSD push prompt sent to ${phone_number}. Awaiting customer PIN authorization.`
        });
    } catch (err) {
        throw new AppError(err.message || 'Mobile money collection request failed', 500);
    }
}));

module.exports = router;


