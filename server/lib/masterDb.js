const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const { serverHLC } = require('./hlc');
const { getOrCreateTenantDb } = require('./dbPool');

const DATA_DIR = path.join(__dirname, '../data');
const MASTER_DB_PATH = path.join(DATA_DIR, 'master', 'master.db');

// Ensure directories exist
function ensureDirectories() {
    const dirs = [
        DATA_DIR,
        path.join(DATA_DIR, 'master'),
        path.join(DATA_DIR, 'tenants')
    ];

    for (const dir of dirs) {
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }
    }
}

// Initialize master database
function initMasterDb() {
    ensureDirectories();

    const db = new Database(MASTER_DB_PATH);

    // Enable WAL mode for better concurrency
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('wal_autocheckpoint = 1000');

    // Initialize WAL tracking for master DB
    const { getWalTracker } = require('./dbPool');
    getWalTracker('master');

     // Create tenants table
     db.exec(`
         CREATE TABLE IF NOT EXISTS tenants (
             id TEXT PRIMARY KEY,
             name TEXT NOT NULL,
             currency TEXT DEFAULT '$',
             timezone TEXT DEFAULT 'UTC',
             db_path TEXT,
             location TEXT,
             phone TEXT,
             plan TEXT DEFAULT 'free',
             status TEXT DEFAULT 'active',
             created_at TEXT NOT NULL,
             updated_at TEXT
         )
     `);

    // Create users table with unique email constraint and phone field
    db.exec(`
        CREATE TABLE IF NOT EXISTS users (
            id TEXT PRIMARY KEY,
            email TEXT NOT NULL UNIQUE,
            password_hash TEXT NOT NULL,
            tenant_id TEXT NOT NULL,
            role TEXT DEFAULT 'cashier',
            phone TEXT,
            is_owner INTEGER DEFAULT 0,
            email_verified INTEGER DEFAULT 0,
            last_login TEXT,
            created_at TEXT NOT NULL,
            FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
        )
    `);

    db.exec(`
        CREATE INDEX IF NOT EXISTS idx_users_tenant_id ON users(tenant_id)
    `);

    // Create subscriptions table - billing lifecycle separate from tenants
    db.exec(`
        CREATE TABLE IF NOT EXISTS subscriptions (
            id TEXT PRIMARY KEY,
            tenant_id TEXT NOT NULL,
            plan TEXT NOT NULL DEFAULT 'basic',
            status TEXT NOT NULL DEFAULT 'trialing', -- active, trialing, past_due, canceled
            current_period_start TEXT,
            current_period_end TEXT,
            trial_end TEXT,
            trial_warning_3d_sent INTEGER DEFAULT 0,  -- Track 3-day warning sent
            trial_warning_1d_sent INTEGER DEFAULT 0,  -- Track 1-day warning sent
            became_past_due_at TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
        )
    `);

    db.exec(`
        CREATE INDEX IF NOT EXISTS idx_subscriptions_tenant ON subscriptions(tenant_id)
    `);

    db.exec(`
        CREATE INDEX IF NOT EXISTS idx_subscriptions_status ON subscriptions(status)
    `);

    // Migrations for existing master db
    try { db.exec(`ALTER TABLE subscriptions ADD COLUMN became_past_due_at TEXT`); } catch (e) { console.warn('Migration: became_past_due_at column already exists'); }
    try { db.exec(`ALTER TABLE subscriptions ADD COLUMN trial_warning_3d_sent INTEGER DEFAULT 0`); } catch (e) { console.warn('Migration: trial_warning_3d_sent column already exists'); }
    try { db.exec(`ALTER TABLE subscriptions ADD COLUMN trial_warning_1d_sent INTEGER DEFAULT 0`); } catch (e) { console.warn('Migration: trial_warning_1d_sent column already exists'); }
    
    // Create usage_metrics table - decoupled daily tracking
    db.exec(`
        CREATE TABLE IF NOT EXISTS usage_metrics (
            tenant_id TEXT NOT NULL,
            date TEXT NOT NULL,
            api_calls INTEGER DEFAULT 0,
            storage_mb INTEGER DEFAULT 0,
            sync_attempts INTEGER DEFAULT 0,
            sync_failures INTEGER DEFAULT 0,
            PRIMARY KEY (tenant_id, date),
            FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
        )
    `);

    db.exec(`
        CREATE INDEX IF NOT EXISTS idx_usage_metrics_date ON usage_metrics(date)
    `);

    // Create sync_health table - track sync failures per tenant
    db.exec(`
        CREATE TABLE IF NOT EXISTS sync_health (
            id TEXT PRIMARY KEY,
            tenant_id TEXT NOT NULL,
            device_id TEXT,
            sync_attempted_at TEXT NOT NULL,
            sync_completed_at TEXT,
            status TEXT NOT NULL, -- success, failed, timeout
            error_message TEXT,
            items_synced INTEGER DEFAULT 0,
            created_at TEXT NOT NULL,
            FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
        )
    `);

    db.exec(`
        CREATE INDEX IF NOT EXISTS idx_sync_health_tenant ON sync_health(tenant_id, sync_attempted_at)
    `);

    db.exec(`
        CREATE INDEX IF NOT EXISTS idx_sync_health_status ON sync_health(status)
    `);

    // Create idempotency_keys table - prevent duplicate billing actions
    db.exec(`
        CREATE TABLE IF NOT EXISTS idempotency_keys (
            key TEXT PRIMARY KEY,
            tenant_id TEXT NOT NULL,
            endpoint TEXT NOT NULL,
            request_hash TEXT,
            response_body TEXT,
            created_at TEXT NOT NULL,
            FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
        )
    `);

    db.exec(`
        CREATE INDEX IF NOT EXISTS idx_idempotency_tenant ON idempotency_keys(tenant_id, created_at)
    `);

    // Create payments table - decouple payment state from subscription
    db.exec(`
        CREATE TABLE IF NOT EXISTS payments (
            id TEXT PRIMARY KEY,
            tenant_id TEXT NOT NULL,
            subscription_id TEXT,
            amount INTEGER NOT NULL,
            currency TEXT DEFAULT 'UGX',
            status TEXT NOT NULL, -- pending, success, failed, refunded
            provider TEXT, -- mtn_mobile_money, airtel_money, card
            provider_reference TEXT,
            failure_reason TEXT,
            metadata TEXT, -- JSON for provider-specific data
            created_at TEXT NOT NULL,
            completed_at TEXT,
            FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE,
            FOREIGN KEY (subscription_id) REFERENCES subscriptions(id) ON DELETE SET NULL
        )
    `);

    db.exec(`
        CREATE INDEX IF NOT EXISTS idx_payments_tenant ON payments(tenant_id, created_at)
    `);

     db.exec(`
         CREATE INDEX IF NOT EXISTS idx_payments_status ON payments(status)
     `);

     // Create payment_adjustments table - tracks payment updates (refunds/adjustments)
     db.exec(`
         CREATE TABLE IF NOT EXISTS payment_adjustments (
             id TEXT PRIMARY KEY,
             payment_id TEXT NOT NULL,
             adjustment_type TEXT NOT NULL, -- refund, correction, manual
             amount INTEGER NOT NULL,
             reason TEXT,
             created_at TEXT NOT NULL,
             FOREIGN KEY (payment_id) REFERENCES payments(id) ON DELETE CASCADE
         )
     `);

     db.exec(`
         CREATE INDEX IF NOT EXISTS idx_payment_adjustments_payment ON payment_adjustments(payment_id)
     `);

    // Create tenant_data_retention table - for soft delete tracking
    db.exec(`
        CREATE TABLE IF NOT EXISTS tenant_data_retention (
            tenant_id TEXT PRIMARY KEY,
            deleted_at TEXT,
            data_retention_until TEXT,
            deletion_reason TEXT,
            archived_db_path TEXT,
            created_at TEXT NOT NULL,
            FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
        )
    `);

    // Create super_admins table for administrative access
    db.exec(`
        CREATE TABLE IF NOT EXISTS super_admins (
            id TEXT PRIMARY KEY,
            email TEXT NOT NULL UNIQUE,
            password_hash TEXT NOT NULL,
            name TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT
        )
    `);

     // Create processed_ops table - idempotency cache for sync operations
     db.exec(`
         CREATE TABLE IF NOT EXISTS processed_ops (
             op_id TEXT PRIMARY KEY,
             tenant_id TEXT NOT NULL,
             result TEXT NOT NULL,
             created_at TEXT NOT NULL,
             FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
         )
     `);

     db.exec(`
         CREATE INDEX IF NOT EXISTS idx_processed_ops_tenant ON processed_ops(tenant_id, created_at)
     `);

     // Create ops table - immutable log of all operations (source of truth)
     db.exec(`
         CREATE TABLE IF NOT EXISTS ops (
             id TEXT PRIMARY KEY,                    -- op_id from client
             tenant_id TEXT NOT NULL,
             type TEXT NOT NULL,                     -- operation type
             entity TEXT NOT NULL,                   -- entity name
             entity_id TEXT NOT NULL,                -- entity identifier
             payload TEXT NOT NULL,                  -- JSON payload
             base_version INTEGER NOT NULL,          -- client's known version
             timestamp INTEGER NOT NULL,             -- client timestamp (ms)
             client_id TEXT NOT NULL,                -- client identifier
             received_at TEXT NOT NULL,              -- server receipt time (ISO)
             FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
         )
     `);

     db.exec(`
         CREATE INDEX IF NOT EXISTS idx_ops_tenant_entity ON ops(tenant_id, entity, entity_id)
     `);

     db.exec(`
         CREATE INDEX IF NOT EXISTS idx_ops_timestamp ON ops(timestamp)
     `);

     db.exec(`
         CREATE INDEX IF NOT EXISTS idx_ops_client_id ON ops(client_id)
     `);

     // Create events table - write-ahead log for projections
     db.exec(`
         CREATE TABLE IF NOT EXISTS events (
             id INTEGER PRIMARY KEY AUTOINCREMENT,
             aggregate_id TEXT NOT NULL,             -- entity_id (product, sale, etc.)
             aggregate_type TEXT NOT NULL,           -- entity type
             op_id TEXT NOT NULL,                    -- references ops.id
             type TEXT NOT NULL,                     -- operation type
             payload TEXT NOT NULL,                  -- JSON state after op
             version INTEGER NOT NULL,               -- per-aggregate sequence
             global_lsn INTEGER NOT NULL,            -- global log sequence (monotonic)
             hlc TEXT NOT NULL,                      -- hybrid logical clock (causal time)
             created_at TEXT NOT NULL,               -- event timestamp (ISO)
             UNIQUE(aggregate_id, version),
             FOREIGN KEY (op_id) REFERENCES ops(id) ON DELETE CASCADE
         )
     `);

    // ═══════════════════════════════════════════════════════════════
    // MARKETPLACE TABLES - Cross-tenant B2B supply chain
    // ═══════════════════════════════════════════════════════════════

    // Suppliers registry (wholesalers accessible to retailers)
    db.exec(`
        CREATE TABLE IF NOT EXISTS marketplace_suppliers (
            id TEXT PRIMARY KEY,
            tenant_id TEXT NOT NULL,                    -- wholesaler's tenant ID
            name TEXT NOT NULL,
            description TEXT,
            contact_phone TEXT,
            contact_email TEXT,
            location TEXT,                              -- e.g., "Kampala Downtown"
            delivery_areas TEXT,                        -- JSON array of areas served
            min_order_amount INTEGER DEFAULT 0,         -- in UGX
            rating REAL DEFAULT 5.0,                    -- 1.0 to 5.0
            total_orders INTEGER DEFAULT 0,
            successful_orders INTEGER DEFAULT 0,
            avg_dispatch_hours REAL,                    -- average time to dispatch
            is_active BOOLEAN DEFAULT 1,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
        )
    `);

    db.exec(`
        CREATE INDEX IF NOT EXISTS idx_marketplace_suppliers_tenant ON marketplace_suppliers(tenant_id, is_active)
    `);

    db.exec(`
        CREATE INDEX IF NOT EXISTS idx_marketplace_suppliers_rating ON marketplace_suppliers(rating DESC)
    `);

    // Marketplace listings (supplier products available to retailers)
    // CRITICAL: Uses reservation model to prevent overselling
    db.exec(`
        CREATE TABLE IF NOT EXISTS marketplace_listings (
            id TEXT PRIMARY KEY,
            supplier_id TEXT NOT NULL,                  -- reference to marketplace_suppliers
            tenant_id TEXT NOT NULL,                    -- supplier's tenant_id (for easy lookup)
            product_id TEXT NOT NULL,                   -- supplier's internal product ID
            product_name TEXT NOT NULL,
            description TEXT,
            unit_price INTEGER NOT NULL,                -- wholesale price in UGX
            stock_total INTEGER NOT NULL DEFAULT 0,     -- total physical stock
            stock_reserved INTEGER NOT NULL DEFAULT 0,  -- reserved by pending orders
            stock_available INTEGER NOT NULL DEFAULT 0, -- calculated: total - reserved
            is_active BOOLEAN DEFAULT 1,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            FOREIGN KEY (supplier_id) REFERENCES marketplace_suppliers(id) ON DELETE CASCADE,
            FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE,
            CHECK (stock_reserved >= 0),
            CHECK (stock_available >= 0),
            CHECK (stock_total >= stock_reserved)
        )
    `);

    db.exec(`
        CREATE INDEX IF NOT EXISTS idx_marketplace_listings_supplier ON marketplace_listings(supplier_id, is_active)
    `);

    db.exec(`
        CREATE INDEX IF NOT EXISTS idx_marketplace_listings_tenant ON marketplace_listings(tenant_id, is_active)
    `);

    db.exec(`
        CREATE INDEX IF NOT EXISTS idx_marketplace_listings_price ON marketplace_listings(unit_price)
        WHERE is_active = 1
    `);

    // Marketplace orders (B2B transactions)
    db.exec(`
        CREATE TABLE IF NOT EXISTS marketplace_orders (
            id TEXT PRIMARY KEY,
            retailer_tenant_id TEXT NOT NULL,           -- buyer (retailer)
            supplier_tenant_id TEXT NOT NULL,             -- seller (wholesaler)
            supplier_id TEXT NOT NULL,                  -- reference to marketplace_suppliers
            status TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'accepted', 'rejected', 'expired',
                                  'dispatched', 'fulfilled', 'fulfilled_partial',
                                  'canceled', 'disputed')),
            total_amount INTEGER NOT NULL,              -- in UGX
            currency TEXT DEFAULT 'UGX',
            expires_at TEXT NOT NULL,                   -- SLA: 24h auto-expiry
            expected_delivery_date TEXT,                -- promised by supplier
            actual_delivery_date TEXT,                  -- when retailer confirmed receipt
            dispatch_notes TEXT,                          -- tracking info, driver phone, etc.
            fulfillment_status TEXT,                    -- JSON: { dispatched_items: [], missing_items: [] }
            retailer_rating INTEGER,                    -- 1-5 stars after fulfillment
            retailer_review TEXT,                       -- text feedback
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            FOREIGN KEY (retailer_tenant_id) REFERENCES tenants(id) ON DELETE CASCADE,
            FOREIGN KEY (supplier_tenant_id) REFERENCES tenants(id) ON DELETE CASCADE,
            FOREIGN KEY (supplier_id) REFERENCES marketplace_suppliers(id) ON DELETE CASCADE
        )
    `);

    db.exec(`
        CREATE INDEX IF NOT EXISTS idx_marketplace_orders_retailer ON marketplace_orders(retailer_tenant_id, status, created_at)
    `);

    // Migration for marketplace_orders updated_hlc
    try {
        db.exec(`ALTER TABLE marketplace_orders ADD COLUMN updated_hlc TEXT DEFAULT '000000000000000:00000:server'`);
    } catch (e) {
        // Column might already exist
    }

    db.exec(`
        CREATE INDEX IF NOT EXISTS idx_marketplace_orders_supplier ON marketplace_orders(supplier_tenant_id, status, created_at)
    `);

    db.exec(`
        CREATE INDEX IF NOT EXISTS idx_marketplace_orders_expires ON marketplace_orders(expires_at)
        WHERE status = 'pending'
    `);

    // Marketplace order items (line items with partial fulfillment tracking)
    db.exec(`
        CREATE TABLE IF NOT EXISTS marketplace_order_items (
            id TEXT PRIMARY KEY,
            order_id TEXT NOT NULL,
            product_id TEXT NOT NULL,                   -- supplier's product ID
            product_name TEXT NOT NULL,                 -- snapshot at order time
            unit_price INTEGER NOT NULL,                -- snapshot at order time
            quantity_ordered INTEGER NOT NULL,
            quantity_dispatched INTEGER DEFAULT 0,      -- what supplier actually sent
            quantity_received INTEGER DEFAULT 0,        -- what retailer confirmed
            status TEXT DEFAULT 'pending'
                CHECK (status IN ('pending', 'dispatched', 'received', 'missing', 'partial')),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            FOREIGN KEY (order_id) REFERENCES marketplace_orders(id) ON DELETE CASCADE
        )
    `);

    db.exec(`
        CREATE INDEX IF NOT EXISTS idx_marketplace_items_order ON marketplace_order_items(order_id)
    `);

    // Cross-tenant sync events queue (for injection into retailer POS)
    db.exec(`
        CREATE TABLE IF NOT EXISTS marketplace_sync_events (
            id TEXT PRIMARY KEY,
            event_type TEXT NOT NULL,                   -- ORDER_ACCEPTED, ORDER_DISPATCHED, etc.
            target_tenant_id TEXT NOT NULL,             -- retailer to notify
            source_order_id TEXT NOT NULL,              -- marketplace_orders.id
            payload TEXT NOT NULL,                      -- JSON event data
            status TEXT DEFAULT 'pending'
                CHECK (status IN ('pending', 'delivered', 'failed')),
            retry_count INTEGER DEFAULT 0,
            delivered_at TEXT,
            created_at TEXT NOT NULL,
            FOREIGN KEY (target_tenant_id) REFERENCES tenants(id) ON DELETE CASCADE,
            FOREIGN KEY (source_order_id) REFERENCES marketplace_orders(id) ON DELETE CASCADE
        )
    `);

    db.exec(`
        CREATE INDEX IF NOT EXISTS idx_marketplace_sync_pending ON marketplace_sync_events(target_tenant_id, status)
        WHERE status = 'pending'
    `);

    // ═══════════════════════════════════════════════════════════════

     // Migration: Add hlc column to events table if it exists from old schema
     try {
         db.exec(`ALTER TABLE events ADD COLUMN hlc TEXT`);
         db.exec(`UPDATE events SET hlc = created_at WHERE hlc IS NULL`);
     } catch (err) {
         // Column already exists - ignore
         console.warn('Migration: hlc column already exists in events table');
     }

     db.exec(`
         CREATE INDEX IF NOT EXISTS idx_events_aggregate ON events(aggregate_id, aggregate_type)
     `);

     db.exec(`
         CREATE INDEX IF NOT EXISTS idx_events_global_lsn ON events(global_lsn)
     `);

     // hlc index - may fail if column doesn't exist yet (wrapped in try-catch)
     try {
         db.exec(`
             CREATE INDEX IF NOT EXISTS idx_events_hlc ON events(hlc)
         `);
     } catch (err) {
         console.warn('⚠️ Could not create idx_events_hlc index:', err.message);
     }

     db.exec(`
         CREATE INDEX IF NOT EXISTS idx_events_op_id ON events(op_id)
     `);

     // Global LSN counter (monotonic sequence for total ordering)
     db.exec(`
         CREATE TABLE IF NOT EXISTS global_lsn_counter (
             id INTEGER PRIMARY KEY CHECK (id = 1),
             next_lsn INTEGER NOT NULL DEFAULT 1
         )
     `);

     db.exec(`
         INSERT OR IGNORE INTO global_lsn_counter (id, next_lsn) VALUES (1, 1)
     `);

    // Migrations
     try {
         db.exec(`ALTER TABLE tenants ADD COLUMN currency TEXT DEFAULT '$'`);
     } catch (err) { console.warn('Migration: tenants.currency column already exists'); }

     try {
         db.exec(`ALTER TABLE tenants ADD COLUMN db_path TEXT`);
     } catch (err) { console.warn('Migration: tenants.db_path column already exists'); }

     try {
         db.exec(`ALTER TABLE tenants ADD COLUMN location TEXT`);
     } catch (err) { console.warn('Migration: tenants.location column already exists'); }

     try {
         db.exec(`ALTER TABLE tenants ADD COLUMN phone TEXT`);
     } catch (err) { console.warn('Migration: tenants.phone column already exists'); }

     try {
         db.exec(`ALTER TABLE tenants ADD COLUMN plan TEXT DEFAULT 'free'`);
     } catch (err) { console.warn('Migration: tenants.plan column already exists'); }

     try {
         db.exec(`ALTER TABLE tenants ADD COLUMN status TEXT DEFAULT 'active'`);
     } catch (err) { console.warn('Migration: tenants.status column already exists'); }

     try {
         db.exec(`ALTER TABLE tenants ADD COLUMN timezone TEXT DEFAULT 'UTC'`);
     } catch (err) { console.warn('Migration: tenants.timezone column already exists'); }

     try {
         db.exec(`ALTER TABLE users ADD COLUMN role TEXT DEFAULT 'cashier'`);
     } catch (err) { console.warn('Migration: users.role column already exists'); }

     try {
         db.exec(`ALTER TABLE users ADD COLUMN phone TEXT`);
     } catch (err) { console.warn('Migration: users.phone column already exists'); }

     try {
         db.exec(`ALTER TABLE users ADD COLUMN is_owner INTEGER DEFAULT 0`);
     } catch (err) { console.warn('Migration: users.is_owner column already exists'); }

     try {
         db.exec(`ALTER TABLE users ADD COLUMN email_verified INTEGER DEFAULT 0`);
     } catch (err) { console.warn('Migration: users.email_verified column already exists'); }

     try {
         db.exec(`ALTER TABLE users ADD COLUMN last_login TEXT`);
     } catch (err) { console.warn('Migration: users.last_login column already exists'); }

    console.log('✅ Master database initialized');
    return db;
}

// Singleton pattern for master DB
let masterDb = null;

function getMasterDb() {
    if (!masterDb) {
        masterDb = initMasterDb();
    }
    // Check if DB is still open (will throw if closed)
    try {
        masterDb.prepare('SELECT 1').get();
    } catch (err) {
        console.warn('⚠️ Master DB was closed, re-initializing');
        masterDb = initMasterDb();
    }
    return masterDb;
}

 // Close master DB (for graceful shutdown)
 function closeMasterDb() {
     if (masterDb) {
         // Checkpoint before closing
         try {
             const { checkpointWal } = require('./dbPool');
             checkpointWal(masterDb, 'master', { force: true, reason: 'close' });
         } catch (err) {
             console.warn('⚠️ Master DB pre-close checkpoint failed:', err.message);
         }
         masterDb.close();
         masterDb = null;
         console.log('✅ Master database closed');
     }
 }

 /**
 * Get next global log sequence number (LSN) - monotonic counter
 * Uses atomic UPDATE ... RETURNING for correctness under concurrency
 */
function nextGlobalLsn() {
    if (!masterDb) initMasterDb();

    // Atomic increment and fetch prevents gaps and race conditions
    const row = masterDb.prepare(`
        UPDATE global_lsn_counter 
        SET next_lsn = next_lsn + 1 
        WHERE id = 1 
        RETURNING next_lsn - 1 as lsn
    `).get();

    return row.lsn;
}

 /**
 * Projector - Applies an operation to the event stream and projections.
 *
 * Writes:
 * 1. ops table - immutable operation log
 * 2. events table - event stream per aggregate
 *
 * CROSS-DATABASE ATOMICITY LIMITATION:
 * This function runs a masterDb.transaction() to record the operation, but the actual
 * entity mutation (handler's write to tenant's SQLite file) happens BEFORE this call
 * in syncOperations.js. SQLite transactions cannot span two separate database files.
 *
 * If the process crashes after the handler writes to tenant DB but before this transaction
 * commits, the two stores permanently diverge with no automatic recovery path.
 *
 * A full fix would require:
 * - Restructuring to write to masterDb FIRST, then tenant DB
 * - Compensating transactions if tenant DB write fails
 * - Or migrating to a database that supports cross-database transactions (e.g., PostgreSQL with 2PC)
 *
 * For now, this is a known architectural limitation. The system relies on the handler
 * being called before projectOperation in syncOperations.js, and we accept the risk of
 * rare crash inconsistencies in exchange for the simplicity of the current architecture.
 */
async function projectOperation({ op, tenantId, result, clientId, tenantDb }) {
    if (!masterDb) initMasterDb();

    const receivedAt = new Date().toISOString();
    const hlc = serverHLC.now();

    // Resolve final entity_id (handler may replace temp_ ids)
    const actualEntityId = result.entity_id || op.entity_id;

    // Get tenant database connection if not provided (must be async before transaction)
    const db = tenantDb || await getOrCreateTenantDb(tenantId);

    return masterDb.transaction(() => {
        // 1. Atomically get next LSN (prevents gaps on rollback)
        const globalLsn = masterDb.prepare(`
            UPDATE global_lsn_counter SET next_lsn = next_lsn + 1 WHERE id = 1 RETURNING next_lsn - 1 as lsn
        `).get().lsn;

        // 2. Record immutable operation in ops table
        masterDb.prepare(`
            INSERT INTO ops (id, tenant_id, type, entity, entity_id, payload, base_version, timestamp, client_id, received_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            op.op_id,
            tenantId,
            op.type,
            op.entity,
            actualEntityId,
            JSON.stringify(op.payload),
            op.base_version || 0,
            op.timestamp || Date.now(),
            clientId || 'unknown',
            receivedAt
        );

        // 3. Determine aggregate version
        const lastEvent = masterDb.prepare(`
            SELECT version FROM events
            WHERE aggregate_type = ? AND aggregate_id = ?
            ORDER BY version DESC LIMIT 1
        `).get(op.entity, actualEntityId);

        const newVersion = (lastEvent?.version || 0) + 1;

        // 4. Read the resulting entity state after handler applied it to DB
        const entityState = result.status === 'applied' ? readProjectedState(db, op, actualEntityId) : null;

        // 5. Build event payload
        const eventPayload = buildEventPayload(op, result, entityState);

        // 6. Insert event with HLC
        masterDb.prepare(`
            INSERT INTO events (aggregate_id, aggregate_type, op_id, type, payload, version, global_lsn, hlc, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            actualEntityId,
            op.entity,
            op.op_id,
            op.type,
            JSON.stringify(eventPayload),
            newVersion,
            globalLsn,
            hlc,
            receivedAt
        );

        return { opId: op.op_id, version: newVersion, globalLsn, hlc };
    })();
 }

 /**
 * Read the current state of the projected entity after update.
 * NOTE: This queries the tenant DB, not masterDb. Requires tenantDb parameter.
 */
function readProjectedState(tenantDb, op, entityId) {
    switch (op.entity) {
        case 'product':
            return tenantDb.prepare('SELECT * FROM products WHERE id = ?').get(entityId);
        case 'sale':
            return tenantDb.prepare('SELECT * FROM sales WHERE id = ?').get(entityId);
        case 'customer':
            return tenantDb.prepare('SELECT * FROM customers WHERE id = ?').get(entityId);
        case 'payment':
            return tenantDb.prepare('SELECT * FROM payments WHERE id = ?').get(entityId);
        default:
            return null;
    }
}

 /**
 * Build event payload containing the state after this operation.
 * Contains minimal metadata + full entity state (or null for failures).
 */
function buildEventPayload(op, result, entityState) {
    // FIX: Return just the entity state, not wrapped in operation metadata
    // The operation metadata (op_id, type, etc.) is already in the events table columns
    // Wrapping it in the JSON payload causes client-side pollution where the wrapped
    // structure gets saved to IndexedDB and then re-queued as pending changes
    if (result.status === 'applied') {
        return entityState;
    }

    // Failed/conflict events still recorded for audit - include error info
    return {
        error: result.error,
        message: result.message,
        // Include entity state if available for debugging
        ...(entityState && { data: entityState })
    };
}

module.exports = {
    getMasterDb,
    closeMasterDb,
    ensureDirectories,
    DATA_DIR,
    MASTER_DB_PATH,
    // New exports
    nextGlobalLsn,
    projectOperation
};
