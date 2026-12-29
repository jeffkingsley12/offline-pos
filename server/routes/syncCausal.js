/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * CRDT SYNC ENGINE - Causal + Conflict-free Replicated Data Types
 * ═══════════════════════════════════════════════════════════════════════════════
 * 
 * Hybrid architecture:
 * 1. Causal Layer (HLC): Orders events, ensures deterministic delivery
 * 2. CRDT Layer: Defines merge semantics per field type
 * 
 * Field Types:
 * - LWW Register: price, name, description (last-write-wins)
 * - PN-Counter: stock, inventory (increment/decrement merge)
 * - OR-Set: tags, categories (add-wins set)
 * - Tombstone: deleted_at (LWW tombstone)
 */

const { serverHLC, HLC } = require('../lib/hlc');
const { LWWRegister, PNCounter, ORSet } = require('../lib/crdt');
const { getOrCreateTenantDb } = require('../lib/dbPool');
const { getMasterDb } = require('../lib/masterDb');

let wsManager = null;

function setWebSocketManager(manager) {
    wsManager = manager;
}

function compareHlc(a, b) {
    return HLC.compare(a, b);
}

/**
 * CRDT Operation Type
 * {
 *   op_id: string,
 *   entity: 'product' | 'sale' | 'customer',
 *   entity_id: string,
 *   ops: [                 // CRDT operations array
 *     { type: 'lww', field: 'price', value: 1000, hlc: '...' },
 *     { type: 'pn_counter', field: 'stock', delta: +5, node: 'deviceA', hlc: '...' }
 *   ],
 *   hlc: string,
 *   client_id: string
 * }
 */
async function applyCausalOperation({ op, db, tenantId }) {
    const { op_id, entity, entity_id, ops, hlc, client_id } = op;
    
    // Validate required fields
    if (!entity || !entity_id || !ops || !hlc) {
        return { status: 'rejected', reason: 'MISSING_FIELDS', message: 'Missing required fields' };
    }
    
    // Get current entity state
    const table = entity === 'product' ? 'products' : 
                  entity === 'sale' ? 'sales' : 
                  entity === 'customer' ? 'customers' : null;
    
    if (!table) {
        return { status: 'rejected', reason: 'UNKNOWN_ENTITY', message: `Unknown entity: ${entity}` };
    }
    
    const current = db.prepare(`SELECT * FROM ${table} WHERE id = ? AND deleted_at IS NULL`).get(entity_id);
    
    // New entity - check if it's a create
    if (!current) {
        return await applyCreateCRDT({ op, db, table, tenantId });
    }
    
    // Get current HLC
    const currentHlc = current.updated_hlc || HLC.ZERO;
    
    // CAUSAL CHECK: Is this a duplicate?
    const hlcComparison = compareHlc(hlc, currentHlc);
    
    if (hlcComparison === 0) {
        return { status: 'rejected', reason: 'DUPLICATE', message: 'Operation already applied' };
    }

    // NOTE: We REMOVED the STALE_HLC (hlcComparison < 0) rejection.
    // In a CRDT system, "stale" updates should be merged at the field level.
    // For PN-Counters, the order is irrelevant.
    // For LWW-Registers, the field-level HLC comparison handles the conflict.
    
    // HLC is different - apply CRDT operations
    const serverHlc = serverHLC.update(hlc);
    
    // Parse current CRDT state from JSON columns
    const crdtState = loadCRDTState(current, entity);
    
    // Apply each CRDT operation
    const mergedOps = [];
    for (const crdtOp of (Array.isArray(ops) ? ops : [ops])) {
        const result = applyCRDTOperation(crdtState, crdtOp, entity);
        if (result.changed) {
            mergedOps.push(crdtOp);
        }
    }
    
    if (mergedOps.length === 0) {
        return { status: 'applied', server_hlc: serverHlc, ops_applied: 0 };
    }
    
    // Build UPDATE with merged CRDT state
    const { updates, values } = buildCRDTUpdate(crdtState, entity);
    
    // Add common fields
    updates.push('updated_hlc = ?', 'updated_at = ?');
    values.push(serverHlc, new Date().toISOString());
    
    // Add WHERE clause parameter
    values.push(entity_id);
    
    try {
        const stmt = db.prepare(`UPDATE ${table} SET ${updates.join(', ')} WHERE id = ?`);
        stmt.run(...values);
        
        // recordEvent removed - sync uses state-based causal pull
        
        // Broadcast to other clients
        broadcastChange({
            type: 'entity_updated',
            entity,
            entity_id,
            ops: mergedOps,
            hlc: serverHlc,
            exclude_client: client_id
        });
        
        return {
            status: 'applied',
            server_hlc: serverHlc,
            ops_applied: mergedOps
        };
        
    } catch (err) {
        console.error('Causal apply failed:', err);
        return { status: 'rejected', reason: 'APPLY_FAILED', message: err.message };
    }
}

async function applyCreate({ op, db, table, tenantId }) {
    const { op_id, entity_id, patch, hlc, client_id } = op;
    const serverHlc = serverHLC.update(hlc);
    const now = new Date().toISOString();
    
    const allowedFields = getAllowedFields(op.entity);
    const fields = ['id', 'updated_hlc', 'updated_at', 'created_at'];
    const values = [entity_id, serverHlc, now, now];
    const placeholders = ['?', '?', '?', '?'];
    
    for (const [field, value] of Object.entries(patch)) {
        if (allowedFields.includes(field) && !fields.includes(field)) {
            fields.push(field);
            values.push(value);
            placeholders.push('?');
        }
    }
    
    try {
        const stmt = db.prepare(`INSERT INTO ${table} (${fields.join(', ')}) VALUES (${placeholders.join(', ')})`);
        stmt.run(...values);
        
        // recordEvent removed - sync uses state-based causal pull
        
        broadcastChange({
            type: 'entity_created',
            entity: op.entity,
            entity_id,
            patch,
            hlc: serverHlc,
            exclude_client: client_id
        });
        
        return {
            status: 'applied',
            server_hlc: serverHlc,
            patch_applied: patch
        };
        
    } catch (err) {
        if (err.message.includes('UNIQUE constraint failed')) {
            return { status: 'rejected', reason: 'DUPLICATE_ID', message: 'Entity already exists' };
        }
        return { status: 'rejected', reason: 'CREATE_FAILED', message: err.message };
    }
}

function getAllowedFields(entity) {
    const common = ['name', 'updated_hlc', 'updated_at', 'deleted_at'];
    
    switch (entity) {
        case 'product':
            return [...common, 'price', 'cost_price', 'wholesale_price', 'stock', 'stock_reserved', 
                    'category', 'sku', 'barcode', 'base_unit', 'selling_unit', 'unit_conversion',
                    'low_stock_threshold', 'image', 'description', 'moq'];
        case 'sale':
            return [...common, 'items', 'total', 'customer_id', 'payment_method', 'status'];
        case 'customer':
            return [...common, 'phone', 'email', 'balance'];
        default:
            return common;
    }
}

// recordEvent was here, removed as it was dead code (events table doesn't exist in tenantDb)

function broadcastChange({ type, entity, entity_id, ops, hlc, exclude_client }) {
    if (!wsManager) {
        console.log('No WebSocket manager - change not broadcast');
        return;
    }
    
    wsManager.broadcast({
        type,
        entity,
        entity_id,
        ops,
        hlc,
        timestamp: Date.now()
    }, exclude_client);
    
    console.log(`📡 Broadcast ${type} for ${entity}:${entity_id} (HLC: ${hlc})`);
}

/**
 * Express route handler for /api/sync/push
 */
async function handleCausalPush(req, res) {
    const { ops, client_id, last_sync_cursor } = req.body;
    const tenantId = req.user.tenantId;
    
    console.log('📥 CRDT Push received:', { tenantId, client_id, opsCount: ops?.length });
    
    if (!Array.isArray(ops)) {
        return res.status(400).json({ error: 'ops must be an array' });
    }
    
    const db = await getOrCreateTenantDb(tenantId);
    const results = [];
    
    // Process each operation
    for (const op of ops) {
        console.log('🔍 Processing operation:', JSON.stringify(op, null, 2));
        const result = await applyCausalOperation({ op, db, tenantId });
        console.log('📊 Operation result:', result);
        results.push({
            op_id: op.op_id,
            ...result
        });
    }
    
    res.json({ results, server_hlc: serverHLC.now() });
}

/**
 * Express route handler for /api/sync/pull
 */
async function handleCausalPull(req, res) {
    const { since_hlc, entity_types, client_id } = req.body;
    const tenantId = req.user.tenantId;
    
    const db = await getOrCreateTenantDb(tenantId);
    
    const changes = [];
    const defaultTypes = ['product', 'sale', 'customer', 'payment', 'ledger', 'audit_log', 'inventory_transaction', 'marketplace_delivery'];
    const requestedTypes = Array.isArray(entity_types) ? entity_types : defaultTypes;

    for (const entity of requestedTypes) {
        const table = entity === 'product' ? 'products' : 
                      entity === 'sale' ? 'sales' : 
                      entity === 'customer' ? 'customers' : 
                      entity === 'payment' ? 'payments' :
                      entity === 'ledger' ? 'ledger_entries' :
                      entity === 'audit_log' ? 'audit_logs' :
                      entity === 'inventory_transaction' ? 'inventory_transactions' :
                      entity === 'category' ? 'categories' :
                      entity === 'marketplace_delivery' ? 'marketplace_orders' : null;
        
        if (!table) continue;
        
        // For marketplace_delivery, we must query masterDb since it's cross-tenant.
        // For others, use the tenant-isolated db.
        const targetDb = entity === 'marketplace_delivery' ? getMasterDb() : db;
        
        // Get entities updated since client's HLC. 
        // We REMOVED "AND deleted_at IS NULL" to return tombstones.
        const rows = targetDb.prepare(`
            SELECT * FROM ${table} 
            WHERE updated_hlc > ?
            ORDER BY updated_hlc ASC
            LIMIT 200
        `).all(since_hlc || HLC.ZERO);
        
        for (const row of rows) {
            changes.push({
                entity_type: entity,
                entity_id: row.id,
                operation: row.deleted_at ? 'delete' : 'upsert',
                data: sanitizeRow(row),
                hlc: row.updated_hlc
            });
        }
    }
    
    // Sort all changes by HLC to ensure causal order across entities
    changes.sort((a, b) => HLC.compare(a.hlc, b.hlc));

    res.json({
        changes,
        server_hlc: serverHLC.now(),
        has_more: changes.length >= 100 // Approximation
    });
}

function sanitizeRow(row) {
    // Keep internal fields for CRDT merging if they exist
    const sanitized = { ...row };
    
    // FIX: Convert stock_crdt (server storage format) to stock_p/stock_n (client format)
    if (row.stock_crdt && !row.stock_p && !row.stock_n) {
        try {
            const stockCounter = PNCounter.fromJSON(JSON.parse(row.stock_crdt));
            sanitized.stock_p = stockCounter.p;
            sanitized.stock_n = stockCounter.n;
        } catch (e) {
            console.warn('Failed to parse stock_crdt:', e);
        }
    }
    
    // Also convert price_crdt, name_crdt, category_crdt to _meta format if needed
    // (Client expects _meta for LWW fields, but currently handles raw values)
    
    return sanitized;
}

// ═══════════════════════════════════════════════════════════════════════════════
// CRDT HELPER FUNCTIONS
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Load CRDT state from database row
 */
function loadCRDTState(row, entity) {
    const state = { fields: {}, crdt: {} };
    
    if (entity === 'product') {
        // Load PN-Counter state for stock
        if (row.stock_crdt) {
            try {
                state.crdt.stock = PNCounter.fromJSON(JSON.parse(row.stock_crdt));
            } catch (e) {
                state.crdt.stock = new PNCounter();
            }
        } else {
            state.crdt.stock = new PNCounter();
            // Initialize from current stock value
            if (row.stock !== undefined) {
                state.crdt.stock.increment('initial', row.stock, row.updated_hlc || HLC.ZERO);
            }
        }
        
        // Load LWW registers for other fields
        state.crdt.price = LWWRegister.fromJSON(row.price_crdt ? JSON.parse(row.price_crdt) : null);
        state.crdt.name = LWWRegister.fromJSON(row.name_crdt ? JSON.parse(row.name_crdt) : null);
        state.crdt.category = LWWRegister.fromJSON(row.category_crdt ? JSON.parse(row.category_crdt) : null);
        
        // Bootstrap missing LWW metadata from current values if needed
        if (!row.price_crdt && row.price !== undefined) state.crdt.price.value = row.price;
        if (!row.name_crdt && row.name !== undefined) state.crdt.name.value = row.name;
        if (!row.category_crdt && row.category !== undefined) state.crdt.category.value = row.category;

        // Set current values
        state.fields.stock = state.crdt.stock.value();
        state.fields.price = state.crdt.price.value ?? row.price ?? 0;
        state.fields.name = state.crdt.name.value ?? row.name ?? '';
        state.fields.category = state.crdt.category.value ?? row.category ?? '';
    }
    
    return state;
}

/**
 * Apply a single CRDT operation
 */
function applyCRDTOperation(state, op, entity) {
    const { type, field, hlc } = op;
    
    switch (type) {
        case 'lww': {
            // Last-Write-Wins register
            if (!state.crdt[field]) {
                state.crdt[field] = new LWWRegister();
            }
            const result = state.crdt[field].merge(op.value, hlc);
            if (result.changed) {
                state.fields[field] = state.crdt[field].value;
            }
            return result;
        }
        
        case 'pn_counter': {
            // Positive-Negative counter for stock
            if (!state.crdt[field]) {
                state.crdt[field] = new PNCounter();
            }
            const { delta, node } = op;
            if (delta > 0) {
                state.crdt[field].increment(node || 'unknown', delta, hlc);
            } else if (delta < 0) {
                state.crdt[field].decrement(node || 'unknown', Math.abs(delta), hlc);
            }
            const oldValue = state.fields[field];
            state.fields[field] = state.crdt[field].value();
            return { changed: oldValue !== state.fields[field] };
        }
        
        default:
            return { changed: false };
    }
}

/**
 * Build SQL update columns from CRDT state
 */
function buildCRDTUpdate(state, entity) {
    const updates = [];
    const values = [];
    
    if (entity === 'product') {
        // Add field updates
        if (state.fields.stock !== undefined) {
            updates.push('stock = ?');
            values.push(state.fields.stock);
        }
        if (state.fields.price !== undefined) {
            updates.push('price = ?');
            values.push(state.fields.price);
        }
        if (state.fields.name !== undefined) {
            updates.push('name = ?');
            values.push(state.fields.name);
        }
        if (state.fields.category !== undefined) {
            updates.push('category = ?');
            values.push(state.fields.category);
        }
        
        // Add CRDT metadata columns (for future merges)
        if (state.crdt.stock) {
            updates.push('stock_crdt = ?');
            values.push(JSON.stringify(state.crdt.stock.toJSON()));
        }
        if (state.crdt.price) {
            updates.push('price_crdt = ?');
            values.push(JSON.stringify(state.crdt.price.toJSON()));
        }
        if (state.crdt.name) {
            updates.push('name_crdt = ?');
            values.push(JSON.stringify(state.crdt.name.toJSON()));
        }
        if (state.crdt.category) {
            updates.push('category_crdt = ?');
            values.push(JSON.stringify(state.crdt.category.toJSON()));
        }
    }
    
    return { updates, values };
}

/**
 * Apply CRDT create operation
 */
async function applyCreateCRDT({ op, db, table, tenantId }) {
    const { op_id, entity_id, ops, hlc, client_id } = op;
    const serverHlc = serverHLC.update(hlc);
    const now = new Date().toISOString();
    
    // Build fields from CRDT ops
    const state = { fields: {}, crdt: {} };
    for (const crdtOp of (Array.isArray(ops) ? ops : [ops])) {
        applyCRDTOperation(state, crdtOp, op.entity);
    }
    
    const fields = ['id', 'updated_hlc', 'updated_at', 'created_at'];
    const values = [entity_id, serverHlc, now, now];
    const placeholders = ['?', '?', '?', '?'];
    
    // Add CRDT fields
    for (const [key, value] of Object.entries(state.fields)) {
        if (value !== undefined && value !== null) {
            fields.push(key);
            values.push(value);
            placeholders.push('?');
        }
    }
    
    // Add CRDT metadata columns
    for (const [field, crdt] of Object.entries(state.crdt)) {
        const metaColumn = `${field}_crdt`;
        // Check if the column exists in the table (basic safety)
        // In this schema, we have price_crdt, name_crdt, category_crdt, stock_crdt for products
        fields.push(metaColumn);
        values.push(JSON.stringify(crdt.toJSON()));
        placeholders.push('?');
    }
    
    try {
        const stmt = db.prepare(`INSERT INTO ${table} (${fields.join(', ')}) VALUES (${placeholders.join(', ')})`);
        stmt.run(...values);
        
        // recordEvent removed - sync uses state-based causal pull
        
        broadcastChange({
            type: 'entity_created',
            entity: op.entity,
            entity_id,
            ops,
            hlc: serverHlc,
            exclude_client: client_id
        });
        
        return { status: 'applied', server_hlc: serverHlc };
    } catch (err) {
        if (err.message.includes('UNIQUE constraint failed')) {
            return { status: 'rejected', reason: 'DUPLICATE_ID' };
        }
        return { status: 'rejected', reason: 'CREATE_FAILED', message: err.message };
    }
}

const express = require('express');
const router = express.Router();
const { requireAuth } = require('../middleware/auth');
const { tenantContext } = require('../middleware/auth');

// Apply auth and tenant middleware
router.use(requireAuth);
router.use(tenantContext);

// POST /api/sync/push (CRDT format)
router.post('/', async (req, res) => {
    return handleCausalPush(req, res);
});

// POST /api/sync/pull (CRDT format)
router.post('/pull', async (req, res) => {
    return handleCausalPull(req, res);
});

module.exports = router;
module.exports.setWebSocketManager = setWebSocketManager;
module.exports.handleCausalPush = handleCausalPush;
module.exports.handleCausalPull = handleCausalPull;
module.exports.applyCausalOperation = applyCausalOperation;
