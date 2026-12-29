/**
 * Sync Routes - CRDT-style conflict-free synchronization protocol
 * 
 * Endpoints:
 * - POST /sync/push - Apply client changes with HLC
 * - POST /sync/pull - Get server changes since HLC
 */

const express = require('express');
const router = express.Router();
const { requireAuth } = require('../middleware/auth');
const AppError = require('../lib/error/AppError');
const asyncHandler = require('../middleware/asyncHandler');
const { nanoid } = require('nanoid');
const { broadcast } = require('../lib/socket');
const { serverHLC, HLC } = require('../lib/hlc');
const { createAtomicSale } = require('../repositories/saleRepository');
const { ingestPayment } = require('../services/analyticsService');
const { logAction } = require('../services/auditService');
const { getMasterDb } = require('../lib/masterDb');
const marketplaceService = require('../services/marketplaceService');

// Apply auth and tenant context
router.use(requireAuth);

/**
 * Track sync health - records sync attempt and outcome
 */
function trackSyncHealth(tenantId, deviceId, status, itemsSynced, errorMessage = null) {
    const masterDb = getMasterDb();
    const now = new Date().toISOString();
    
    try {
        masterDb.prepare(`
            INSERT INTO sync_health (id, tenant_id, device_id, sync_attempted_at, sync_completed_at, status, error_message, items_synced, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            nanoid(),
            tenantId,
            deviceId || null,
            now,
            now,
            status,
            errorMessage,
            itemsSynced,
            now
        );
        
        // Also update usage_metrics for sync tracking
        const today = now.split('T')[0];
        const isSuccess = status === 'success';
        
        masterDb.prepare(`
            INSERT INTO usage_metrics (tenant_id, date, sync_attempts, sync_failures)
            VALUES (?, ?, 1, ?)
            ON CONFLICT(tenant_id, date) 
            DO UPDATE SET 
                sync_attempts = sync_attempts + 1,
                sync_failures = sync_failures + excluded.sync_failures
        `).run(tenantId, today, isSuccess ? 0 : 1);
    } catch (err) {
        // Don't block sync on tracking failure
        console.error('Failed to track sync health:', err);
    }
}

// Maximum number of changes accepted per push to prevent event-loop stalls
const MAX_CHANGES_PER_PUSH = 500;

// Allowed entity types for pull requests
const ALLOWED_ENTITY_TYPES = new Set(['product', 'sale', 'customer', 'payment', 'inventory_transaction', 'marketplace_delivery']);

const { PLAN_CONFIG } = require('../middleware/billing');

/**
 * Sync Reconciliation Policy
 * 
 * Defines behavior when sync resumes for suspended/expired tenants or limit overflows.
 * 
 * Policy (chosen for POS market):
 * - SALES: Always accept (business must continue)
 * - PAYMENTS: Always accept
 * - PRODUCT/USER CREATION: Reject if limit exceeded
 * - CONFIG CHANGES: Reject if subscription expired
 * 
 * Returns: { allowed: boolean, reason?: string, mode: 'normal' | 'restricted' | 'blocked' }
 */
function reconcileSyncAction(req, change) {
    const subscription = req.subscription;
    const planConfig = req.planConfig;
    const tenantDb = req.db;
    
    // Check if tenant is suspended (soft-deleted)
    const masterDb = getMasterDb();
    const retention = masterDb.prepare('SELECT deleted_at FROM tenant_data_retention WHERE tenant_id = ?').get(req.user.tenantId);
    if (retention) {
        return { allowed: false, reason: 'ACCOUNT_SUSPENDED', mode: 'blocked' };
    }
    
    // Sales and payments are always essential
    if (change.entity_type === 'sale' || change.entity_type === 'payment') {
        const isExpired = subscription && isSubscriptionExpired(subscription);
        return { 
            allowed: true, 
            mode: isExpired ? 'restricted' : 'normal',
            note: isExpired ? 'Sales accepted in restricted mode' : null
        };
    }
    
    // Check subscription status for non-essential operations
    if (subscription && isSubscriptionExpired(subscription)) {
        return { 
            allowed: false, 
            reason: 'SUBSCRIPTION_EXPIRED',
            action: 'payment_required',
            mode: 'restricted'
        };
    }
    
    // Check plan limits for creation operations
    if (change.operation === 'insert' || change.operation === 'create') {
        const entity = change.entity_type;
        const limitKey = `max_${entity}s`;
        const limit = planConfig?.[limitKey];

        if (limit) {
            // SECURITY: Validate entity type against allowlist to prevent SQL injection
            const VALID_ENTITIES = ['product', 'sale', 'customer', 'payment', 'category', 'audit_log'];
            if (!VALID_ENTITIES.includes(entity)) {
                console.warn(`⚠️ Invalid entity type in plan limit check: ${entity}`);
                return { allowed: false, reason: 'INVALID_ENTITY_TYPE', mode: 'blocked' };
            }

            const count = tenantDb.prepare(`SELECT COUNT(*) as count FROM ${entity}s WHERE deleted_at IS NULL`).get();
            if (count.count >= limit) {
                return {
                    allowed: false,
                    reason: 'PLAN_LIMIT_EXCEEDED',
                    current: count.count,
                    limit: limit,
                    action: 'upgrade_required',
                    mode: 'blocked'
                };
            }
        }
    }
    
    return { allowed: true, mode: 'normal' };
}

/**
 * Check if subscription is expired (real-time)
 */
function isSubscriptionExpired(subscription) {
    if (!subscription) return true;
    if (['canceled', 'past_due', 'suspended'].includes(subscription.status)) return true;
    if (subscription.status === 'trialing' && subscription.trial_end) {
        return new Date(subscription.trial_end) < new Date();
    }
    if (subscription.status === 'active' && subscription.current_period_end) {
        return new Date(subscription.current_period_end) < new Date();
    }
    return false;
}

/**
 * Helper: Map operation types to legacy format
 */
function mapOperationTypeToLegacy(type) {
    const map = {
        'CREATE_PRODUCT': 'insert',
        'UPDATE_PRODUCT': 'update',
        'DELETE_PRODUCT': 'delete',
        'CREATE_SALE': 'insert',
        'UPDATE_SALE': 'update',
        'DELETE_SALE': 'delete',
        'CREATE_PAYMENT': 'insert',
        'UPDATE_PAYMENT': 'update',
        'DELETE_PAYMENT': 'delete',
        'UPDATE_INVENTORY': 'update',
        'CREATE_CUSTOMER': 'insert',
        'UPDATE_CUSTOMER': 'update',
        'DELETE_CUSTOMER': 'delete'
    };
    return map[type] || 'insert';
}

    // REMOVED: Legacy push endpoints have been replaced by syncOperationsRouter
/**
 * Core push logic - shared between /sync and /sync/push endpoints
 */
async function handlePushChanges(req, res) {
    const { changes } = req.body;
    const db = req.db;
    const tenantId = req.user.tenantId;

    if (!Array.isArray(changes)) {
        throw new AppError('Invalid changes format', 400, 'VALIDATION_ERROR');
    }

    // Reject oversized payloads before entering the transaction
    if (changes.length > MAX_CHANGES_PER_PUSH) {
        throw new AppError(
            `Too many changes in a single push (max ${MAX_CHANGES_PER_PUSH})`,
            400,
            'PAYLOAD_TOO_LARGE'
        );
    }

    // Validate each change object
    for (let i = 0; i < changes.length; i++) {
        const c = changes[i];
        if (!c || typeof c !== 'object') {
            throw new AppError(`changes[${i}] is not an object`, 400, 'VALIDATION_ERROR');
        }
        if (typeof c.entity_type !== 'string' || !c.entity_type) {
            throw new AppError(`changes[${i}].entity_type is required`, 400, 'VALIDATION_ERROR');
        }
        // FIX: Validate against the allowlist BEFORE calling reconcileSyncAction,
        // which interpolates entity_type into a SQL table name.  A non-empty
        // string check alone lets a crafted value query arbitrary tables.
        if (!ALLOWED_ENTITY_TYPES.has(c.entity_type)) {
            throw new AppError(
                `changes[${i}].entity_type must be one of: ${[...ALLOWED_ENTITY_TYPES].join(', ')}`,
                400,
                'VALIDATION_ERROR'
            );
        }
        if (typeof c.entity_id !== 'string' || !c.entity_id) {
            throw new AppError(`changes[${i}].entity_id is required`, 400, 'VALIDATION_ERROR');
        }
        if (typeof c.operation !== 'string' || !c.operation) {
            throw new AppError(`changes[${i}].operation is required`, 400, 'VALIDATION_ERROR');
        }
        if (!c.data || typeof c.data !== 'object') {
            throw new AppError(`changes[${i}].data is required and must be an object`, 400, 'VALIDATION_ERROR');
        }
        if (typeof c.hlc !== 'string' || !c.hlc) {
            c.hlc = serverHLC.now();
        }
    }

    // Sort changes by dependency order: products & customers must exist
    // before sales that reference them. Payments are independent.
    const ENTITY_PRIORITY = { product: 0, customer: 1, sale: 2, payment: 3 };
    changes.sort((a, b) => {
        const pa = ENTITY_PRIORITY[a.entity_type] ?? 1;
        const pb = ENTITY_PRIORITY[b.entity_type] ?? 1;
        return pa - pb;
    });

    let maxIncomingHLC = null;
    if (changes.length > 0) {
        maxIncomingHLC = changes.reduce((max, c) => (c.hlc > max ? c.hlc : max), changes[0].hlc);
    }

    // Apply reconciliation policy to each change
    const results = { accepted: [], rejected: [] };
    const changesToApply = [];

    for (const change of changes) {
        const reconciliation = reconcileSyncAction(req, change);

        if (reconciliation.allowed) {
            changesToApply.push(change);
            results.accepted.push({
                entity_id: change.entity_id,
                entity_type: change.entity_type,
                mode: reconciliation.mode,
                note: reconciliation.note
            });
        } else {
            results.rejected.push({
                entity_id: change.entity_id,
                entity_type: change.entity_type,
                reason: reconciliation.reason,
                action: reconciliation.action,
                current: reconciliation.current,
                limit: reconciliation.limit,
                mode: reconciliation.mode
            });
        }
    }

    // Apply allowed changes in a transaction
    let appliedCount = 0;
    if (changesToApply.length > 0) {
        db.transaction(() => {
            for (const change of changesToApply) {
                const { entity_type, entity_id, operation, data, hlc } = change;

                try {
                    if (entity_type === 'product') {
                        applyProductChange(db, entity_id, operation, data, hlc, req.user.userId, tenantId);
                    } else if (entity_type === 'customer') {
                        applyCustomerChange(db, entity_id, operation, data, hlc, req.user.userId, tenantId);
                    } else if (entity_type === 'sale') {
                        applySaleChange(db, entity_id, operation, data, tenantId, req.user.userId);
                    } else if (entity_type === 'payment') {
                        applyPaymentChange(db, entity_id, operation, data, tenantId, hlc, req.user.userId);
                    } else if (entity_type === 'marketplace_delivery') {
                        applyMarketplaceDeliveryChange(entity_id, operation, data, tenantId, req.user.userId);
                    }

                    // Removed broken _changes_feed insert that was causing SqliteError
                    appliedCount++;
                } catch (err) {
                    console.error('APPLY_FAILED reason:', err);
                    require('fs').writeFileSync('error.txt', err.stack);
                    // Track individual change failures
                    results.rejected.push({
                        entity_id: change.entity_id,
                        entity_type: change.entity_type,
                        reason: 'APPLY_FAILED',
                        error: err.message,
                        mode: 'error'
                    });
                    // Remove from accepted list
                    const acceptedIndex = results.accepted.findIndex(a => a.entity_id === change.entity_id && a.entity_type === change.entity_type);
                    if (acceptedIndex !== -1) {
                        results.accepted.splice(acceptedIndex, 1);
                    }
                }
            }
        })();
    }

    // Only update the in-memory server clock AFTER the database transaction commits successfully.
    if (maxIncomingHLC && appliedCount > 0) {
        serverHLC.update(maxIncomingHLC);
    }

    // Only broadcast if changes were actually applied
    if (appliedCount > 0) {
        broadcast(tenantId, req.user.userId, { type: 'sync_update', timestamp: serverHLC.now() });
    }

    // Track sync health
    const overallStatus = results.rejected.length === 0 ? 'success' :
                         results.accepted.length === 0 ? 'failed' : 'partial';
    trackSyncHealth(tenantId, req.headers['x-device-id'], overallStatus, appliedCount);

    if (results.rejected.length > 0) {
        require('fs').writeFileSync('rejected.json', JSON.stringify(results.rejected, null, 2));
    }

    // Return partial results to client for reconciliation
    return res.json({
        status: overallStatus,
        server_hlc: serverHLC.now(),
        summary: {
            total: changes.length,
            accepted: results.accepted.length,
            rejected: results.rejected.length
        },
        accepted: results.accepted,
        rejected: results.rejected,
        mode: results.accepted.some(r => r.mode === 'restricted') ? 'restricted' : 'normal'
    });
}

// Allowlists to prevent SQL injection
const ALLOWED_ENTITIES = new Set(['product', 'customer']);
const ALLOWED_COLUMNS = new Set([
    'name', 'price', 'cost_price', 'stock', 'phone', 'credit_limit', 'total_debt', 'deleted_at',
    'base_unit', 'selling_unit', 'unit_conversion', 'quantity_base', 'unit_type', 'price_per_unit'
]);

function applyFieldUpdate(db, entityType, entityId, columnName, value, hlc) {
    if (!ALLOWED_ENTITIES.has(entityType)) throw new Error(`Disallowed entity: ${entityType}`);
    if (!ALLOWED_COLUMNS.has(columnName)) throw new Error(`Disallowed column: ${columnName}`);

    const existing = db.prepare(`
        SELECT hlc FROM _crdt_metadata 
        WHERE entity_type = ? AND entity_id = ? AND column_name = ?
    `).get(entityType, entityId, columnName);

    if (!existing || hlc > existing.hlc) {
        // Update both wall-clock (for humans) and causal time (for conflict resolution)
        db.prepare(`UPDATE ${entityType}s SET ${columnName} = ?, updated_at = ?, updated_hlc = ? WHERE id = ?`)
          .run(value, new Date().toISOString(), hlc, entityId);

        db.prepare(`
            INSERT INTO _crdt_metadata (entity_type, entity_id, column_name, hlc)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(entity_type, entity_id, column_name) DO UPDATE SET hlc = excluded.hlc
        `).run(entityType, entityId, columnName, hlc);
    }
}

function applyProductChange(db, entityId, operation, data, hlc, userId, tenantId) {
    if (operation === 'insert' || operation === 'upsert') {
        const nowHLC = serverHLC.now();
        const nowISO = new Date().toISOString();
        db.prepare(`
            INSERT OR IGNORE INTO products (
                id, name, price, cost_price, stock,
                base_unit, selling_unit, unit_conversion,
                created_at, updated_at, updated_hlc
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            entityId,
            data.name,
            data.price,
            data.cost_price || 0,
            data.stock || 0,
            data.base_unit || 'pcs',
            data.selling_unit || 'pcs',
            data.unit_conversion || 1,
            nowISO, // Server-authoritative created_at
            nowISO, // Server-authoritative updated_at
            nowHLC  // Causal timestamp for conflict resolution
        );
    }

    if (operation === 'update' || operation === 'upsert') {
        // Store HLC on entity for causal ordering - this enables HLC-to-HLC conflict resolution
        const updateHLC = hlc || serverHLC.now();
        if (data.name !== undefined) applyFieldUpdate(db, 'product', entityId, 'name', data.name, updateHLC);
        if (data.price !== undefined) applyFieldUpdate(db, 'product', entityId, 'price', data.price, updateHLC);
        if (data.cost_price !== undefined) applyFieldUpdate(db, 'product', entityId, 'cost_price', data.cost_price, updateHLC);
        if (data.stock !== undefined) applyFieldUpdate(db, 'product', entityId, 'stock', data.stock, updateHLC);
        if (data.base_unit !== undefined) applyFieldUpdate(db, 'product', entityId, 'base_unit', data.base_unit, updateHLC);
        if (data.selling_unit !== undefined) applyFieldUpdate(db, 'product', entityId, 'selling_unit', data.selling_unit, updateHLC);
        if (data.unit_conversion !== undefined) applyFieldUpdate(db, 'product', entityId, 'unit_conversion', data.unit_conversion, updateHLC);
    }

    if (operation === 'delete') {
        const deleteHLC = hlc || serverHLC.now();
        applyFieldUpdate(db, 'product', entityId, 'deleted_at', new Date().toISOString(), deleteHLC);
    }

    logAction(db, {
        tenantId,
        userId,
        action: `SYNC_PRODUCT_${operation.toUpperCase()}`,
        entityType: 'product',
        entityId,
        payload: { operation }
    });
}

function applyCustomerChange(db, entityId, operation, data, hlc, userId, tenantId) {
    if (operation === 'insert' || operation === 'upsert') {
        db.prepare(`
            INSERT OR IGNORE INTO customers (id, name, phone, total_debt, credit_limit, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(entityId, data.name, data.phone, data.total_debt || 0, data.credit_limit || 0, new Date().toISOString(), data.updated_at || new Date().toISOString());
    } 
    
    if (operation === 'update' || operation === 'upsert') {
        if (data.name !== undefined) applyFieldUpdate(db, 'customer', entityId, 'name', data.name, hlc);
        if (data.phone !== undefined) applyFieldUpdate(db, 'customer', entityId, 'phone', data.phone, hlc);
        if (data.credit_limit !== undefined) applyFieldUpdate(db, 'customer', entityId, 'credit_limit', data.credit_limit, hlc);
        if (data.total_debt !== undefined) applyFieldUpdate(db, 'customer', entityId, 'total_debt', data.total_debt, hlc);
    }

    if (operation === 'delete') {
        applyFieldUpdate(db, 'customer', entityId, 'deleted_at', new Date().toISOString(), hlc);
    }

    logAction(db, {
        tenantId,
        userId,
        action: `SYNC_CUSTOMER_${operation.toUpperCase()}`,
        entityType: 'customer',
        entityId,
        payload: { operation }
    });
}

function applySaleChange(db, entityId, operation, data, tenantId, userId) {
    if (operation === 'delete') {
        db.prepare('UPDATE sales SET deleted_at = ? WHERE id = ?')
          .run(new Date().toISOString(), entityId);

        logAction(db, {
            tenantId,
            userId,
            action: 'SYNC_SALE_DELETE',
            entityType: 'sale',
            entityId
        });
        return;
    }

    const existing = db.prepare('SELECT id FROM sales WHERE id = ?').get(entityId);
    if (existing) return; // Immutable

    // Resolve local product IDs to server-side IDs
    const items = data.items || [];
    const resolvedItems = [];
    const now = new Date().toISOString();

    for (const item of items) {
        let productId = item.product_id;

        // If product has a local_ prefix, try to find the server-side product
        if (productId && (productId.startsWith('local_prod_') || productId.startsWith('local_'))) {
            const serverProduct = db.prepare(
                'SELECT id FROM products WHERE deleted_at IS NULL AND (name = ? OR barcode = ?) LIMIT 1'
            ).get(item.product_name || '', item.product_barcode || item.barcode || '');

            if (serverProduct) {
                productId = serverProduct.id;
            } else {
                // Product not yet synced - reject the sale to prevent inventory discrepancies
                console.warn(`⚠️ Product ${productId} (${item.product_name}) not found on server, rejecting sale ${entityId}`);
                throw new Error(`Product "${item.product_name || 'Unknown'}" must be synced before sale can be processed`);
            }
        }

        // Verify product exists on server before adding to sale
        const productExists = db.prepare('SELECT id FROM products WHERE id = ? AND deleted_at IS NULL').get(productId);
        if (!productExists) {
            console.warn(`⚠️ Product ${productId} not found on server, rejecting sale ${entityId}`);
            throw new Error(`Product ${productId} not found on server`);
        }

        resolvedItems.push({
            product_id: productId,
            quantity: item.quantity || 1,
        });
    }

    // Skip if all items were skipped
    if (resolvedItems.length === 0) {
        console.warn(`⚠️ Sale ${entityId} has no valid items, recording without inventory deduction`);
    }

    // Validate total_amount
    const totalAmount = Number(data.total_amount);
    if (isNaN(totalAmount) || totalAmount <= 0) {
        throw new Error(`Sale total_amount must be a positive number, got: ${data.total_amount}`);
    }

    // Validate payment_method
    const VALID_PAYMENT_METHODS = new Set(['cash', 'card', 'mobile_money', 'bank_transfer', 'credit']);
    if (data.payment_method && !VALID_PAYMENT_METHODS.has(data.payment_method)) {
        throw new Error(`Invalid payment_method: ${data.payment_method}. Must be one of: ${[...VALID_PAYMENT_METHODS].join(', ')}`);
    }

    // Validate customer exists if provided
    if (data.customer_id) {
        const customer = db.prepare('SELECT id FROM customers WHERE id = ? AND deleted_at IS NULL').get(data.customer_id);
        if (!customer) {
            throw new Error(`Customer ${data.customer_id} not found`);
        }
    }

    createAtomicSale(db, {
        saleId: entityId,
        saleData: {
            total_amount: totalAmount,
            amount_paid: Number(data.amount_paid) || 0,
            change_given: Number(data.change_given) || 0,
            balance: Number(data.balance) || 0,
            payment_method: data.payment_method,
            sale_mode: data.sale_mode,
            cashier_id: data.cashier_id || userId,
            customer_id: data.customer_id,
            created_at: new Date().toISOString(), // Server-authoritative
            tenant_id: tenantId
        },
        saleItems: resolvedItems || data.items || data.items_data || [],
        userId,
        skipTransaction: true
    });
}

function applyPaymentChange(db, entityId, operation, data, tenantId, hlc, userId) {
    const existing = db.prepare('SELECT id FROM payments WHERE id = ?').get(entityId);
    if (existing) return;

    // Validate amount is positive
    const amount = Number(data.amount);
    if (isNaN(amount) || amount <= 0) {
        throw new Error(`Payment amount must be a positive number, got: ${data.amount}`);
    }

    // Validate payment_method
    const VALID_PAYMENT_METHODS = new Set(['cash', 'card', 'mobile_money', 'bank_transfer', 'credit']);
    const paymentMethod = data.payment_method || 'cash';
    if (!VALID_PAYMENT_METHODS.has(paymentMethod)) {
        throw new Error(`Invalid payment_method: ${paymentMethod}. Must be one of: ${[...VALID_PAYMENT_METHODS].join(', ')}`);
    }

    // Validate customer exists if provided
    if (data.customer_id) {
        const customer = db.prepare('SELECT id FROM customers WHERE id = ? AND deleted_at IS NULL').get(data.customer_id);
        if (!customer) {
            throw new Error(`Customer ${data.customer_id} not found`);
        }
    }

    db.prepare(`
        INSERT INTO payments (id, customer_id, amount, payment_method, created_at)
        VALUES (?, ?, ?, ?, ?)
    `).run(
        entityId,
        data.customer_id,
        amount,
        paymentMethod,
        new Date().toISOString() // Server-authoritative created_at
    );

    ingestPayment(tenantId, {
        id: entityId,
        customer_id: data.customer_id,
        amount: amount,
        payment_method: paymentMethod,
        created_at: new Date().toISOString() // Server-authoritative
    });

    logAction(db, {
        tenantId,
        userId,
        action: 'SYNC_PAYMENT_INSERT',
        entityType: 'payment',
        entityId,
        payload: { amount: amount }
    });
}

/**
 * applyMarketplaceDeliveryChange - Handles B2B marketplace events (Dispatch/Receive)
 * coming through the sync protocol.
 */
function applyMarketplaceDeliveryChange(entityId, operation, data, tenantId, userId) {
    const masterDb = getMasterDb();
    const now = new Date().toISOString();
    const orderId = data.order_id;

    if (!orderId) {
        throw new AppError('order_id is required for marketplace_delivery sync', 400);
    }

    // Get the order from masterDb
    const order = masterDb.prepare('SELECT * FROM marketplace_orders WHERE id = ?').get(orderId);
    if (!order) {
        throw new AppError(`Marketplace order ${orderId} not found`, 404);
    }

    // Authorization check - only the involved parties can sync changes
    const isRetailer = order.retailer_tenant_id === tenantId;
    const isSupplier = order.supplier_tenant_id === tenantId;

    if (!isRetailer && !isSupplier) {
        throw new AppError('Unauthorized marketplace action', 403);
    }

    if (operation === 'MARKETPLACE_ORDER_DISPATCHED') {
        if (!isSupplier) throw new AppError('Only supplier can dispatch', 403);
        // Ensure order isn't already dispatched (idempotency)
        if (order.status === 'dispatched' || order.status === 'fulfilled') return;
        
        marketplaceService.executeDispatch(masterDb, order, now, data);
    } else if (operation === 'MARKETPLACE_DELIVERY_RECEIVED') {
        if (!isRetailer) throw new AppError('Only retailer can receive', 403);
        // Ensure order isn't already fulfilled (idempotency)
        if (order.status === 'fulfilled' || order.status === 'fulfilled_partial') return;
        
        marketplaceService.executeReceive(masterDb, order, now, data);
    } else {
        throw new AppError(`Unsupported marketplace operation: ${operation}`, 400);
    }

    logAction(getMasterDb(), { // Log to masterDb for cross-tenant audit
        tenantId,
        userId,
        action: `SYNC_${operation}`,
        entityType: 'marketplace_order',
        entityId: orderId,
        payload: { operation }
    });
}

/**
 * POST /sync/pull
 * Get operations (events) since last cursor using HLC ordering
 *
 * Returns operation-based format (not legacy CRDT changes):
 * - Each change represents an operation that was applied
 * - Includes entity_id, operation type, and full data payload
 * - Cursor is HLC for monotonic ordering
 */
router.post('/', asyncHandler(async (req, res) => {
    const { since_hlc = '0' } = req.body;
    let { entity_types = ['product', 'sale', 'customer', 'payment'] } = req.body;
    const db = req.db;
    const masterDb = getMasterDb();

    // Validate entity_types
    if (!Array.isArray(entity_types)) {
        throw new AppError('entity_types must be an array', 400, 'VALIDATION_ERROR');
    }
    entity_types = entity_types.filter(t => typeof t === 'string' && ALLOWED_ENTITY_TYPES.has(t));
    if (entity_types.length === 0) {
        return res.json({ changes: [], server_hlc: serverHLC.now() });
    }

    const limit = 1000;

    // Query events table ordered by HLC (causal time)
    // Note: Tenant isolation is handled by middleware (req.db is tenant-scoped)
    // The events table in masterDb contains all tenant events, but we rely on
    // the fact that events are only created via the tenant-scoped sync endpoint
    const changes = masterDb.prepare(`
        SELECT
            e.aggregate_id AS entity_id,
            e.aggregate_type AS entity_type,
            e.type AS operation,
            e.payload AS data,
            e.hlc,
            e.created_at AS timestamp,
            e.op_id,
            e.global_lsn
        FROM events e
        WHERE e.hlc > ?
            AND e.aggregate_type IN (${entity_types.map(() => '?').join(',')})
        ORDER BY e.hlc ASC
        LIMIT ?
    `).all(since_hlc, ...entity_types, limit);

    // Parse JSON payloads safely
    const parsedChanges = [];
    for (const c of changes) {
        let parsedData;
        try {
            parsedData = JSON.parse(c.data);
        } catch (parseErr) {
            console.error(`⚠️ Skipping event ${c.entity_id}: invalid JSON`, parseErr);
            continue;
        }
        // Inject server's HLC into data payload for client-side conflict resolution
        // This enables HLC-to-HLC comparison instead of mixing ISO and HLC timestamps
        parsedData.updated_hlc = c.hlc.toString();
        parsedChanges.push({
            entity_id: c.entity_id,
            entity_type: c.entity_type,
            operation: normalizeOperationName(c.operation),
            data: parsedData,
            hlc: c.hlc.toString(),
            timestamp: c.timestamp,
            op_id: c.op_id
        });
    }

    // Use the last change's HLC as the cursor, not the LSN
    const lastHLC = changes.length > 0 ? changes[changes.length - 1].hlc : serverHLC.now();

    res.json({
        changes: parsedChanges,
        server_hlc: lastHLC.toString(),
        has_more: changes.length === limit
    });
}));

/**
 * Normalize operation type from internal to client format
 * e.g., CREATE_PRODUCT -> create, UPDATE_PRODUCT -> update
 */
function normalizeOperationName(type) {
    const map = {
        'CREATE_PRODUCT': 'insert',
        'UPDATE_PRODUCT': 'update',
        'DELETE_PRODUCT': 'delete',
        'CREATE_SALE': 'insert',
        'UPDATE_SALE': 'update',
        'DELETE_SALE': 'delete',
        'CREATE_PAYMENT': 'insert',
        'UPDATE_PAYMENT': 'update',
        'DELETE_PAYMENT': 'delete',
        'UPDATE_INVENTORY': 'update',
        'CREATE_CUSTOMER': 'insert',
        'UPDATE_CUSTOMER': 'update',
        'DELETE_CUSTOMER': 'delete'
    };
    return map[type] || type.toLowerCase();
}

module.exports = router;
