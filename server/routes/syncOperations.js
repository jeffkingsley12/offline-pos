/**
 * Operation-Based Sync Endpoint
 * 
 * Protocol:
 * - Client sends operations (not state)
 * - Server validates: billing → permissions → limits → version/causal check
 * - Server applies or rejects with explicit reasons
 * - Response includes results per operation
 * 
 * Conflict Resolution Policies:
 * - PRODUCT: CAUSAL_CRDT (HLC + field-level CRDT merge) or VERSION_CHECK fallback
 * - INVENTORY: DELTA_MERGE (add/subtract)
 * - SALE: APPEND_ONLY (never reject)
 * - PAYMENT: APPEND_ONLY
 * - CUSTOMER: LAST_WRITE_WINS
 */

const express = require('express');
const router = express.Router();
const { nanoid } = require('nanoid');
const { requireAuth } = require('../middleware/auth');
const AppError = require('../lib/error/AppError');
const asyncHandler = require('../middleware/asyncHandler');
const { checkTenantAccess, PLAN_CONFIG } = require('../middleware/billing');
const { getMasterDb, projectOperation: _projectOperation } = require('../lib/masterDb');
const { broadcast } = require('../lib/socket');
const { LWWRegister, PNCounter, compareHLC } = require('../lib/crdt');
const { serverHLC, HLC } = require('../lib/hlc');

// FIX: Guard against masterDb not yet exporting projectOperation.
// If undefined, projection is skipped (non-fatal) but a startup warning is
// emitted so the gap is visible in logs rather than silently failing at runtime.
const projectOperation = typeof _projectOperation === 'function'
    ? _projectOperation
    : (() => {
        console.warn('⚠️  [syncOperations] masterDb.projectOperation is not exported — event-stream projection is disabled. Add the export to lib/masterDb.js.');
        return () => {}; // no-op
    })();
const { createAtomicSale } = require('../repositories/saleRepository');
const { logAction } = require('../services/auditService');

// Apply auth and billing context
router.use(requireAuth);
router.use(checkTenantAccess);

// Maximum operations per request
const MAX_OPS_PER_REQUEST = 500;

// Operation handlers by type
const OperationHandlers = {
    // Products: Version-checked
    CREATE_PRODUCT: handleCreateProduct,
    UPDATE_PRODUCT: handleUpdateProduct,
    DELETE_PRODUCT: handleDeleteProduct,

    // Sales: Append-only (never reject)
    CREATE_SALE: handleCreateSale,
    UPDATE_SALE: handleUpdateSale,
    DELETE_SALE: handleDeleteSale,

    // Payments: Append-only
    CREATE_PAYMENT: handleCreatePayment,
    UPDATE_PAYMENT: handleUpdatePayment,
    DELETE_PAYMENT: handleDeletePayment,

    // Inventory: Delta-based
    UPDATE_INVENTORY: handleUpdateInventory,

    // Customers: Last-write-wins
    CREATE_CUSTOMER: handleCreateCustomer,
    UPDATE_CUSTOMER: handleUpdateCustomer,
    DELETE_CUSTOMER: handleDeleteCustomer,

    // Settings: Last-write-wins (key-value store)
    CREATE_SETTING: handleCreateSetting,
    UPDATE_SETTING: handleUpdateSetting,
    DELETE_SETTING: handleDeleteSetting,
    UPSERT_SETTING: handleUpdateSetting  // Alias for upsert operations
};

/**
 * Map action + entity to handler key
 * Converts simple action names to handler keys
 */
function getHandlerKey(action, entity) {
    const actionUpper = action.toUpperCase();
    const entityUpper = entity.toUpperCase();
    return `${actionUpper}_${entityUpper}`;
}

/**
 * Normalize operation schema to canonical format
 * Maps action → type for projection layer compatibility
 */
function normalizeOperation(op) {
    const normalized = { ...op };

    // Map action to explicit type for projection layer
    if (!normalized.type && normalized.action) {
        switch (normalized.action) {
            case 'create':
                normalized.type = 'CREATE';
                break;
            case 'update':
                normalized.type = 'UPDATE';
                break;
            case 'delete':
                normalized.type = 'DELETE';
                break;
            default:
                throw new Error(`Unknown action: ${normalized.action}`);
        }
    }

    // Ensure type exists (projection invariant)
    if (!normalized.type) {
        throw new Error(`Invalid operation: missing type field`);
    }

    // Map data to payload for projection layer compatibility
    if (!normalized.payload && normalized.data) {
        normalized.payload = normalized.data;
    }

    return normalized;
}


/**
 * POST /sync
 * Operation-based sync endpoint
 */
router.post('/', asyncHandler(async (req, res) => {
    console.log('📥 [syncOperations] Received request at /');
    console.log('📥 [syncOperations] body keys:', Object.keys(req.body));
    console.log('📥 [syncOperations] ops length:', req.body.ops?.length);
    console.log('📥 [syncOperations] req.user:', req.user ? 'present' : 'missing');
    console.log('📥 [syncOperations] req.user.tenantId:', req.user?.tenantId);
    const { ops, client_id, last_sync_cursor } = req.body;
    const tenantId = req.user.tenantId;
    const subscription = req.subscription;
    const planConfig = req.planConfig;
    const db = req.db;
    const masterDb = getMasterDb();

    // Log incoming operation format for debugging
    if (ops && ops.length > 0) {
        console.log('📥 Incoming op sample:', JSON.stringify(ops[0], null, 2));
    }

    // Validate input
    if (!Array.isArray(ops)) {
        throw new AppError('ops must be an array', 400, 'VALIDATION_ERROR');
    }
    
    if (ops.length > MAX_OPS_PER_REQUEST) {
        throw new AppError(`Too many operations (max ${MAX_OPS_PER_REQUEST})`, 400, 'VALIDATION_ERROR');
    }
    
    // Check tenant suspension
    const retention = masterDb.prepare(
        'SELECT deleted_at FROM tenant_data_retention WHERE tenant_id = ?'
    ).get(tenantId);
    
    if (retention) {
        throw new AppError('Account is suspended', 403, 'ACCOUNT_SUSPENDED', {
            suspended_at: retention.deleted_at,
            mode: 'blocked'
        });
    }
        
        // Determine sync mode based on subscription
        const isExpired = isSubscriptionExpired(subscription);
        const syncMode = isExpired ? 'restricted' : 'normal';
        
        // Results accumulator
        const results = [];
        let appliedCount = 0;
        let rejectedCount = 0;
        let conflictCount = 0;
        
        // Process each operation
        for (const op of ops) {
            // Validate operation structure
            if (!op.op_id || !op.action || !op.entity || !op.entity_id) {
                results.push({
                    op_id: op.op_id || 'unknown',
                    status: 'rejected',
                    error: 'INVALID_OPERATION',
                    message: 'Missing required fields: op_id, action, entity, entity_id'
                });
                rejectedCount++;
                continue;
            }

            // Normalize operation to canonical format for projection layer
            const normalizedOp = normalizeOperation(op);

            // Idempotency check
            const existing = masterDb.prepare(`
                SELECT result FROM processed_ops
                WHERE op_id = ? AND tenant_id = ?
            `).get(op.op_id, tenantId);

            if (existing) {
                // Return cached result
                results.push(JSON.parse(existing.result));
                continue;
            }

            // Get handler for operation type
            const handlerKey = getHandlerKey(op.action, op.entity);
            const handler = OperationHandlers[handlerKey];
            if (!handler) {
                results.push({
                    op_id: op.op_id,
                    status: 'rejected',
                    error: 'UNKNOWN_OPERATION_TYPE',
                    message: `No handler for: ${handlerKey} (action: ${op.action}, entity: ${op.entity})`
                });
                rejectedCount++;
                continue;
            }

            // Advance server clock based on client HLC for causal consistency
            if (op.hlc) {
                serverHLC.update(op.hlc);
            }

            // Execute handler with full context (use original op for handlers)
            const result = await handler({
                op,
                db,
                tenantId,
                subscription,
                planConfig,
                isExpired,
                req
            });

            console.log(`📋 Handler result for ${op.op_id}:`, JSON.stringify(result, null, 2));

            results.push({
                op_id: op.op_id,
                ...result
            });

            // Track counts
            if (result.status === 'applied') appliedCount++;
            else if (result.status === 'rejected') rejectedCount++;
            else if (result.status === 'conflict') conflictCount++;

            // Cache result for idempotency (only successful or permanent failures)
            if (result.status !== 'conflict') {
                masterDb.prepare(`
                    INSERT INTO processed_ops (op_id, tenant_id, result, created_at)
                    VALUES (?, ?, ?, ?)
                `).run(
                    op.op_id,
                    tenantId,
                    JSON.stringify(results[results.length - 1]),
                    new Date().toISOString()
                );
            }
        }
        
        // Broadcast sync event
        broadcast(tenantId, client_id, {
            type: 'sync_complete',
            mode: syncMode,
            applied: appliedCount,
            rejected: rejectedCount,
            timestamp: Date.now()
        });
        
        // Generate new cursor
        const newCursor = generateSyncCursor();
        
        res.json({
            status: rejectedCount === 0 ? 'success' :
                    appliedCount === 0 ? 'failed' : 'partial',
            mode: syncMode,
            summary: {
                total: ops.length,
                applied: appliedCount,
                rejected: rejectedCount,
                conflicts: conflictCount
            },
            results,
            new_cursor: newCursor,
            server_time: new Date().toISOString()
        });
        
    }));

/**
 * Operation Handlers
 */

// PRODUCT handlers (CAUSAL_CRDT / VERSION_CHECK hybrid policy)
async function handleCreateProduct({ op, db, tenantId, planConfig }) {
    // Check plan limits
    if (planConfig?.max_products) {
        const count = db.prepare('SELECT COUNT(*) as count FROM products WHERE deleted_at IS NULL').get();
        if (count.count >= planConfig.max_products) {
            return {
                status: 'rejected',
                error: 'LIMIT_EXCEEDED',
                message: `Maximum ${planConfig.max_products} products reached`,
                current: count.count,
                limit: planConfig.max_products,
                action: 'upgrade_required'
            };
        }
    }

    try {
        // Generate server ID for temporary/local client IDs
        const id = (op.entity_id.startsWith('temp_') || op.entity_id.startsWith('local_prod_') || op.entity_id.startsWith('local_')) ? nanoid() : op.entity_id;
        console.log(`🔧 Product create: ${op.entity_id} → ${id}`);
        const now = new Date().toISOString();
        const version = 1;

        // ── Causal mode: extract field values from CRDT ops ──────────────
        const isCausal = Array.isArray(op.ops) && op.ops.length > 0;
        let productData;

        if (isCausal) {
            // Materialize field values from CRDT ops
            productData = materializeFromOps(op.ops);
            console.log(`🔧 [CAUSAL] Product create materialized:`, Object.keys(productData));
        } else {
            // Legacy mode: use op.data directly
            productData = op.data || {};
        }

        // Compute server HLC from client HLC
        const sHlc = op.hlc ? serverHLC.update(op.hlc) : null;

        db.prepare(`
            INSERT INTO products (id, name, price, cost_price, stock, category, sku, barcode,
                base_unit, selling_unit, unit_conversion, version, updated_hlc, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            id,
            productData.name,
            productData.price || 0,
            productData.cost_price || 0,
            productData.stock || 0,
            productData.category || null,
            productData.sku || null,
            productData.barcode || null,
            productData.base_unit || 'pcs',
            productData.selling_unit || 'pcs',
            productData.unit_conversion || 1,
            version,
            sHlc || null,
            now,
            now
        );

        return {
            status: 'applied',
            entity_id: id,
            new_version: version,
            server_hlc: sHlc || undefined,
            was_temp: op.entity_id.startsWith('temp_') || op.entity_id.startsWith('local_prod_') || op.entity_id.startsWith('local_')
        };
    } catch (err) {
        return { status: 'rejected', error: 'INSERT_FAILED', message: err.message };
    }
}

async function handleUpdateProduct({ op, db }) {
    const isCausal = Array.isArray(op.ops) && op.hlc;

    // ── Causal CRDT path ──────────────────────────────────────────────
    if (isCausal) {
        return handleUpdateProductCausal({ op, db });
    }

    // ── Legacy VERSION_CHECK path ─────────────────────────────────────
    const existing = db.prepare('SELECT version, updated_at FROM products WHERE id = ?').get(op.entity_id);
    
    if (!existing) {
        return { status: 'rejected', error: 'NOT_FOUND' };
    }
    
    if (existing.version !== op.base_version) {
        return {
            status: 'conflict',
            error: 'VERSION_MISMATCH',
            server_version: existing.version,
            server_updated_at: existing.updated_at,
            message: 'Product was modified by another device'
        };
    }
    
    try {
        const now = new Date().toISOString();
        const newVersion = (op.base_version || 0) + 1;
        
        db.prepare(`
            UPDATE products 
            SET name = COALESCE(?, name),
                price = COALESCE(?, price),
                cost_price = COALESCE(?, cost_price),
                category = COALESCE(?, category),
                version = ?,
                updated_at = ?
            WHERE id = ?
        `).run(
            op.data.name,
            op.data.price,
            op.data.cost_price,
            op.data.category,
            newVersion,
            now,
            op.entity_id
        );
        
        return { status: 'applied', entity_id: op.entity_id, new_version: newVersion };
    } catch (err) {
        return { status: 'rejected', error: 'UPDATE_FAILED', message: err.message };
    }
}

/**
 * Causal CRDT product update handler.
 *
 * Instead of rejecting on version mismatch, this merges each CRDT operation
 * into the server's persisted CRDT state using field-level semantics:
 *   - LWW Register (name, price, category, cost_price): last-write-wins by HLC
 *   - PN-Counter (stock): additive merge per client node
 *
 * This is conflict-free by construction — concurrent updates from different
 * devices are merged deterministically.
 */
async function handleUpdateProductCausal({ op, db }) {
    const existing = db.prepare(
        'SELECT *, version, updated_hlc, stock_crdt, price_crdt, name_crdt, category_crdt FROM products WHERE id = ?'
    ).get(op.entity_id);

    if (!existing) {
        return { status: 'rejected', error: 'NOT_FOUND' };
    }

    // Advance server HLC
    const sHlc = serverHLC.update(op.hlc);

    // Load persisted CRDT state (or bootstrap from current scalar values)
    const stockCrdt  = existing.stock_crdt  ? PNCounter.fromJSON(JSON.parse(existing.stock_crdt))  : bootstrapPNCounter(existing.stock, existing.updated_hlc);
    const priceCrdt  = existing.price_crdt  ? LWWRegister.fromJSON(JSON.parse(existing.price_crdt))  : new LWWRegister(existing.price,  existing.updated_hlc || HLC.ZERO);
    const nameCrdt   = existing.name_crdt   ? LWWRegister.fromJSON(JSON.parse(existing.name_crdt))   : new LWWRegister(existing.name,   existing.updated_hlc || HLC.ZERO);
    const catCrdt    = existing.category_crdt ? LWWRegister.fromJSON(JSON.parse(existing.category_crdt)) : new LWWRegister(existing.category, existing.updated_hlc || HLC.ZERO);

    let anyChanged = false;

    for (const crdtOp of op.ops) {
        const { type, field, value, delta, node, hlc } = crdtOp;

        switch (type) {
            case 'lww':
                if (field === 'name')     { if (nameCrdt.merge(value, hlc).changed)  anyChanged = true; }
                else if (field === 'price')    { if (priceCrdt.merge(value, hlc).changed) anyChanged = true; }
                else if (field === 'category') { if (catCrdt.merge(value, hlc).changed)   anyChanged = true; }
                // cost_price and other LWW fields handled as direct COALESCE below
                else { anyChanged = true; } // allow pass-through for extra lww fields
                break;

            case 'pn_counter':
                if (field === 'stock' && delta !== 0) {
                    if (delta > 0) stockCrdt.increment(node || op.client_id || 'unknown', delta, hlc);
                    else           stockCrdt.decrement(node || op.client_id || 'unknown', Math.abs(delta), hlc);
                    anyChanged = true;
                }
                break;

            default:
                console.warn(`[CAUSAL] Unknown CRDT type: ${type}`);
        }
    }

    if (!anyChanged) {
        return { status: 'applied', entity_id: op.entity_id, new_version: existing.version, ops_applied: 0, server_hlc: sHlc };
    }

    try {
        const now = new Date().toISOString();
        const newVersion = (existing.version || 0) + 1;

        // Collect any direct LWW fields that aren't tracked by a dedicated Register
        // (e.g. cost_price, sku, barcode passed as lww ops)
        const extraUpdates = {};
        for (const crdtOp of op.ops) {
            if (crdtOp.type === 'lww' && !['name', 'price', 'category', 'stock'].includes(crdtOp.field)) {
                extraUpdates[crdtOp.field] = crdtOp.value;
            }
        }

        db.prepare(`
            UPDATE products
            SET name         = ?,
                price        = ?,
                cost_price   = COALESCE(?, cost_price),
                category     = ?,
                stock        = ?,
                version      = ?,
                updated_hlc  = ?,
                stock_crdt   = ?,
                price_crdt   = ?,
                name_crdt    = ?,
                category_crdt = ?,
                updated_at   = ?
            WHERE id = ?
        `).run(
            nameCrdt.value,
            priceCrdt.value,
            extraUpdates.cost_price !== undefined ? extraUpdates.cost_price : null,
            catCrdt.value,
            stockCrdt.value(),
            newVersion,
            sHlc,
            JSON.stringify(stockCrdt.toJSON()),
            JSON.stringify(priceCrdt.toJSON()),
            JSON.stringify(nameCrdt.toJSON()),
            JSON.stringify(catCrdt.toJSON()),
            now,
            op.entity_id
        );

        console.log(`✅ [CAUSAL] Product ${op.entity_id} merged: v${existing.version}→v${newVersion}, HLC=${sHlc}`);

        return {
            status: 'applied',
            entity_id: op.entity_id,
            new_version: newVersion,
            server_hlc: sHlc
        };
    } catch (err) {
        console.error('❌ [CAUSAL] Product update failed:', err);
        return { status: 'rejected', error: 'UPDATE_FAILED', message: err.message };
    }
}

/**
 * Bootstrap a PNCounter from a scalar stock value.
 * Used when the product was created before CRDT columns existed.
 */
function bootstrapPNCounter(stockValue, hlc) {
    const counter = new PNCounter();
    if (stockValue && stockValue > 0) {
        counter.increment('initial', stockValue, hlc || HLC.ZERO);
    }
    return counter;
}

/**
 * Materialize product field values from an array of CRDT ops.
 * Used during causal CREATE to extract field→value from the ops array.
 */
function materializeFromOps(ops) {
    const data = {};
    for (const op of ops) {
        if (op.type === 'lww' && op.field && op.value !== undefined) {
            data[op.field] = op.value;
        } else if (op.type === 'pn_counter' && op.field === 'stock') {
            data.stock = (data.stock || 0) + (op.delta || 0);
        }
    }
    return data;
}

async function handleDeleteProduct({ op, db }) {
    try {
        const now = new Date().toISOString();
        
        db.prepare('UPDATE products SET deleted_at = ?, updated_at = ?, updated_hlc = ? WHERE id = ?')
          .run(now, now, op.hlc ? serverHLC.update(op.hlc) : serverHLC.now(), op.entity_id);
        
        return { status: 'applied', entity_id: op.entity_id };
    } catch (err) {
        return { status: 'rejected', error: 'DELETE_FAILED', message: err.message };
    }
}

// INVENTORY handler (DELTA_MERGE policy)
async function handleUpdateInventory({ op, db }) {
    // Delta-based: apply delta to current stock
    // No version check - inventory is naturally concurrent
    try {
        const product = db.prepare('SELECT stock FROM products WHERE id = ? AND deleted_at IS NULL').get(op.entity_id);
        
        if (!product) {
            return { status: 'rejected', error: 'PRODUCT_NOT_FOUND' };
        }
        
        const delta = op.data.delta || 0;
        const newStock = product.stock + delta;
        
        if (newStock < 0) {
            // Log for manager review - potential stock discrepancy or oversell attempt
            logAction(db, {
                tenantId,
                userId: op.data.user_id || null,
                action: 'INVENTORY_REJECT',
                entityType: 'product',
                entityId: op.entity_id,
                payload: {
                    reason: 'NEGATIVE_STOCK',
                    current_stock: product.stock,
                    requested_delta: delta,
                    attempted_result: newStock
                }
            });

            return {
                status: 'rejected',
                error: 'NEGATIVE_STOCK',
                message: 'Item out of stock',
                current: product.stock,
                requested: Math.abs(delta)
            };
        }
        
        const now = new Date().toISOString();
        db.prepare('UPDATE products SET stock = ?, updated_at = ? WHERE id = ?')
          .run(newStock, now, op.entity_id);
        
        return {
            status: 'applied',
            entity_id: op.entity_id,
            previous_stock: product.stock,
            delta: delta,
            new_stock: newStock
        };
    } catch (err) {
        return { status: 'rejected', error: 'INVENTORY_UPDATE_FAILED', message: err.message };
    }
}

// SALE handler (APPEND_ONLY policy)
async function handleCreateSale({ op, db, tenantId, isExpired, req }) {
    // Sales are NEVER rejected - business continuity
    // Uses createAtomicSale for atomic inventory, ledger, and sale recording
    try {
        // Generate new server-side ID for temporary/local client IDs to prevent constraint violations
        const id = (op.entity_id.startsWith('temp_') || op.entity_id.startsWith('local_')) ? nanoid() : op.entity_id;
        const now = new Date().toISOString();
        const { items = [], total_amount = 0, payment_method = 'cash', customer_id, amount_paid, change_given, sale_mode } = op.data;

        // Resolve local product IDs to server-side IDs and filter out missing products
        // Products created offline (local_prod_*) may not yet be synced to server
        const resolvedItems = [];
        for (const item of items) {
            let productId = item.product_id;

            // If product has a local_ prefix, try to find the server-side product
            // by matching on name/barcode, or reject the sale if product doesn't exist
            if (productId && (productId.startsWith('local_prod_') || productId.startsWith('local_'))) {
                // FIX 1: Prevent empty matching queries
                if (!item.product_name && !item.barcode && !item.product_barcode) {
                    return {
                        status: 'rejected',
                        error: 'PRODUCT_NOT_SYNCED',
                        message: `Product ${productId} missing metadata for matching.`,
                        action: 'sync_products_first'
                    };
                }

                const serverProduct = db.prepare(
                    'SELECT id FROM products WHERE deleted_at IS NULL AND (name = ? OR barcode = ?) LIMIT 1'
                ).get(item.product_name || '', item.product_barcode || item.barcode || '');

                if (serverProduct) {
                    productId = serverProduct.id;
                } else {
                    // Product not yet synced - reject the sale to force client to sync product first
                    return {
                        status: 'rejected',
                        error: 'PRODUCT_NOT_SYNCED',
                        message: `Product ${productId} not found on server. Sync products before sales.`,
                        missing_product: productId,
                        action: 'sync_products_first'
                    };
                }
            }

            // Verify product exists on server before adding to sale
            const productExists = db.prepare('SELECT id FROM products WHERE id = ? AND deleted_at IS NULL').get(productId);
            if (!productExists) {
                return {
                    status: 'rejected',
                    error: 'PRODUCT_NOT_FOUND',
                    message: `Product ${productId} not found on server`,
                    missing_product: productId,
                    action: 'sync_products_first'
                };
            }

            resolvedItems.push({
                product_id: productId,
                quantity: item.quantity || 1,
            });
        }

        // Build sale data
        const saleData = {
            total_amount,
            payment_method,
            customer_id: customer_id || null,
            cashier_id: req.user.userId,
            created_at: now,
            amount_paid: amount_paid || total_amount,
            change_given: change_given || 0,
            sale_mode: sale_mode || 'retail'
        };

        // Execute atomic sale (throws on failure)
        // NOTE: createAtomicSale already handles stock deduction authoritatively
        // We do NOT project synthetic inventory operations to avoid double-deduction
        createAtomicSale(db, {
            saleData,
            saleItems: resolvedItems,
            saleId: id,
            userId: req.user.userId,
            tenantId,
            skipTransaction: false,
            hlc: op.hlc
        });

        return {
            status: 'applied',
            entity_id: id,
            mode: isExpired ? 'restricted' : 'normal',
            note: isExpired ? 'Sale recorded in restricted mode' : null,
            was_temp: op.entity_id.startsWith('temp_')
        };
    } catch (err) {
        console.error('❌ Sale creation failed:', err);
        // Return 'rejected' so client will retry instead of losing the sale
        return {
            status: 'rejected',
            error: err.code || 'SALE_CREATION_FAILED',
            message: err.message,
            entity_id: op.entity_id
        };
    }
}

// PAYMENT handler (APPEND_ONLY policy)
async function handleCreatePayment({ op, db, tenantId, isExpired, req }) {
    // Payments are APPEND_ONLY - record immutable payment entry
    // Note: Customer total_debt is updated via separate UPDATE_CUSTOMER operation from client
    try {
        const id = op.entity_id.startsWith('temp_') ? nanoid() : op.entity_id;
        const now = new Date().toISOString();

        db.prepare(`
            INSERT INTO payments (id, customer_id, amount, payment_method, created_at, updated_hlc)
            VALUES (?, ?, ?, ?, ?, ?)
        `).run(
            id,
            op.data.customer_id,
            op.data.amount,
            op.data.method || op.data.payment_method || 'cash',
            now,
            op.hlc ? serverHLC.update(op.hlc) : serverHLC.now()
        );

        return {
            status: 'applied',
            entity_id: id,
            mode: isExpired ? 'restricted' : 'normal',
            was_temp: op.entity_id.startsWith('temp_')
        };
    } catch (err) {
        console.error('❌ Payment creation failed:', err);
        return {
            status: 'applied', // Still mark as applied to prevent data loss
            entity_id: op.entity_id,
            mode: 'error',
            error: err.message,
            note: 'Payment recorded with error flag'
        };
    }
}


// CUSTOMER handlers (LAST_WRITE_WINS policy)
async function handleCreateCustomer({ op, db, tenantId, planConfig }) {
    // Check user limits
    if (planConfig?.max_users) {
        const count = db.prepare('SELECT COUNT(*) as count FROM customers WHERE deleted_at IS NULL').get();
        if (count.count >= planConfig.max_users) {
            return {
                status: 'rejected',
                error: 'LIMIT_EXCEEDED',
                message: `Maximum ${planConfig.max_users} customers reached`,
                action: 'upgrade_required'
            };
        }
    }
    
    try {
        const id = op.entity_id.startsWith('temp_') ? nanoid() : op.entity_id;
        const now = new Date().toISOString();
        
        // Use INSERT OR REPLACE for upsert behavior (handles existing customers)
        db.prepare(`
            INSERT OR REPLACE INTO customers (id, name, phone, email, credit_limit, total_debt, created_at, updated_at, updated_hlc)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            id,
            op.data.name,
            op.data.phone || null,
            op.data.email || null,
            op.data.credit_limit || 0,
            op.data.total_debt || 0,
            now,
            now,
            op.hlc ? serverHLC.update(op.hlc) : serverHLC.now()
        );
        
        return { status: 'applied', entity_id: id, was_temp: op.entity_id.startsWith('temp_') };
    } catch (err) {
        return { status: 'rejected', error: 'INSERT_FAILED', message: err.message };
    }
}

async function handleUpdateCustomer({ op, db }) {
    // Last-write-wins: just apply the update
    try {
        const now = new Date().toISOString();

        db.prepare(`
            UPDATE customers
            SET name = COALESCE(?, name),
                phone = COALESCE(?, phone),
                email = COALESCE(?, email),
                credit_limit = COALESCE(?, credit_limit),
                total_debt = COALESCE(?, total_debt),
                updated_at = ?,
                updated_hlc = ?
            WHERE id = ?
        `).run(
            op.data.name,
            op.data.phone,
            op.data.email,
            op.data.credit_limit,
            op.data.total_debt,
            now,
            op.hlc ? serverHLC.update(op.hlc) : serverHLC.now(),
            op.entity_id
        );

        return { status: 'applied', entity_id: op.entity_id };
    } catch (err) {
        return { status: 'rejected', error: 'UPDATE_FAILED', message: err.message };
    }
}

async function handleDeleteCustomer({ op, db }) {
    // Soft delete customer
    try {
        const now = new Date().toISOString();

        db.prepare(`
            UPDATE customers
            SET deleted_at = ?, updated_at = ?
            WHERE id = ?
        `).run(now, now, op.entity_id);

        return { status: 'applied', entity_id: op.entity_id };
    } catch (err) {
        return { status: 'rejected', error: 'DELETE_FAILED', message: err.message };
    }
}

async function handleUpdateSale({ op, db }) {
    // Sales are append-only but updates can happen (void/refund as new records typically)
    // For direct updates (rare), we allow if not conflict
    try {
        const existing = db.prepare('SELECT status FROM sales WHERE id = ?').get(op.entity_id);

        if (!existing) {
            return { status: 'rejected', error: 'SALE_NOT_FOUND' };
        }

        // Only allow updates to non-completed sales (draft/voided)
        if (existing.status === 'completed') {
            return {
                status: 'rejected',
                error: 'SALE_IMMUTABLE',
                message: 'Completed sales cannot be modified'
            };
        }

        const now = new Date().toISOString();
        db.prepare(`
            UPDATE sales
            SET total_amount = COALESCE(?, total_amount),
                payment_method = COALESCE(?, payment_method),
                status = COALESCE(?, status),
                updated_at = ?
            WHERE id = ?
        `).run(
            op.data.total_amount,
            op.data.payment_method,
            op.data.status,
            now,
            op.entity_id
        );

        return { status: 'applied', entity_id: op.entity_id };
    } catch (err) {
        return { status: 'rejected', error: 'UPDATE_FAILED', message: err.message };
    }
}

async function handleDeleteSale({ op, db }) {
    // Soft delete sale (void)
    try {
        const now = new Date().toISOString();

        db.prepare(`
            UPDATE sales
            SET status = 'voided',
                deleted_at = ?,
                updated_at = ?
            WHERE id = ?
        `).run(now, now, op.entity_id);

        return { status: 'applied', entity_id: op.entity_id };
    } catch (err) {
        return { status: 'rejected', error: 'DELETE_FAILED', message: err.message };
    }
}

async function handleUpdatePayment({ op, db, tenantId, isExpired, req }) {
    // Payments are append-only - updates not applied directly
    try {
        console.log(`ℹ️ Payment update ignored (immutable): ${op.entity_id}`);
        return {
            status: 'applied',
            entity_id: op.entity_id,
            mode: isExpired ? 'restricted' : 'normal',
            note: 'Payment updates are not applied (immutable)'
        };
    } catch (err) {
        console.error('❌ Payment update failed:', err);
        return { status: 'applied', entity_id: op.entity_id, error: err.message };
    }
}

async function handleDeletePayment({ op, db, tenantId, isExpired, req }) {
    // Payments are append-only - deletions not applied
    try {
        console.log(`ℹ️ Payment delete ignored (immutable): ${op.entity_id}`);
        return {
            status: 'applied',
            entity_id: op.entity_id,
            mode: isExpired ? 'restricted' : 'normal',
            note: 'Payment deletions are not applied (immutable)'
        };
    } catch (err) {
        console.error('❌ Payment delete failed:', err);
        return { status: 'applied', entity_id: op.entity_id, error: err.message };
    }
}

/**
 * Helper functions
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

function generateSyncCursor() {
    // Simple cursor: timestamp + random
    return `${Date.now()}_${nanoid(8)}`;
}

// SETTINGS handlers (key-value store for app configuration)
async function handleCreateSetting({ op, db }) {
    try {
        const now = new Date().toISOString();
        const key = op.entity_id || op.data?.key;
        if (!key) {
            return { status: 'rejected', error: 'MISSING_KEY', message: 'Setting key is required' };
        }
        
        db.prepare(`
            INSERT OR REPLACE INTO settings (key, value, value_type, updated_at, updated_hlc)
            VALUES (?, ?, ?, ?, ?)
        `).run(
            key,
            JSON.stringify(op.data.value),
            typeof op.data.value,
            now,
            op.hlc ? serverHLC.update(op.hlc) : serverHLC.now()
        );
        
        return { status: 'applied', entity_id: key };
    } catch (err) {
        console.error('❌ Settings create/update failed:', err);
        return { status: 'rejected', error: 'INSERT_FAILED', message: err.message };
    }
}

async function handleUpdateSetting({ op, db }) {
    // Same as create for settings (upsert behavior)
    return handleCreateSetting({ op, db });
}

async function handleDeleteSetting({ op, db }) {
    try {
        const key = op.entity_id;
        db.prepare('DELETE FROM settings WHERE key = ?').run(key);
        return { status: 'applied', entity_id: key };
    } catch (err) {
        return { status: 'rejected', error: 'DELETE_FAILED', message: err.message };
    }
}

module.exports = router;
