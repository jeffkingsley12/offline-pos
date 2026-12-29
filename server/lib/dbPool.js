const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const fsPromises = require('fs').promises;

// Configuration
const MAX_CONNECTIONS = parseInt(process.env.MAX_DB_CONNECTIONS) || 100;
const IDLE_TIMEOUT = parseInt(process.env.DB_IDLE_TIMEOUT) || 30 * 60 * 1000;
const CLEANUP_INTERVAL = 5 * 60 * 1000;

// ═══════════════════════════════════════════════════════════════
// WAL CHECKPOINTING CONFIGURATION
// ═══════════════════════════════════════════════════════════════
const WAL_MAX_SIZE_MB = parseInt(process.env.WAL_MAX_SIZE_MB) || 100;
const WAL_WRITES_THRESHOLD = parseInt(process.env.WAL_WRITES_THRESHOLD) || 5000;
const WAL_CHECKPOINT_INTERVAL_MS = parseInt(process.env.WAL_CHECKPOINT_INTERVAL_MS) || 60000;

// Cache: tenantId → { db, lastUsed, schemaInitialized, writeCount, lastCheckpoint }
const cache = new Map();
const accessOrder = new Map();

// Track write activity per database for proactive checkpointing
// Key: tenantId (or 'master'), Value: { count: number, lastCheckpoint: number, lastSizeCheck: number }
const walWriteTracker = new Map();

/**
 * Get or initialize WAL tracking entry for a database
 */
function getWalTracker(dbKey) {
    if (!walWriteTracker.has(dbKey)) {
        walWriteTracker.set(dbKey, {
            count: 0,
            lastCheckpoint: Date.now(),
            lastSizeCheck: Date.now()
        });
    }
    return walWriteTracker.get(dbKey);
}

let cleanupTimer = null;

/**
 * Perform WAL checkpoint with size/time/write-based triggers
 * @param {Database} db - better-sqlite3 instance
 * @param {string} dbKey - 'master' or tenantId for tracking
 * @param {Object} options - { force: boolean, reason: string }
 * @returns {Object} checkpoint stats or null if skipped
 */
function checkpointWal(db, dbKey, options = {}) {
    if (!db || db.inTransaction) return null;
    
    const tracker = getWalTracker(dbKey);
    const now = Date.now();
    
    // Skip if recently checkpointed (unless forced)
    if (!options.force && (now - tracker.lastCheckpoint) < WAL_CHECKPOINT_INTERVAL_MS) {
        return null;
    }
    
    // Check WAL file size (only if enough time has passed since last size check)
    let shouldCheckpoint = options.force;
    let triggerReason = options.reason || 'forced';
    
    if (!shouldCheckpoint && (now - tracker.lastSizeCheck) >= 10000) {
        tracker.lastSizeCheck = now;
        try {
            // Get WAL size via PRAGMA (returns pages; page_size typically 4096 bytes)
            const pageSize = db.pragma('page_size', { simple: true }) || 4096;
            const walSizeResult = db.pragma('wal_checkpoint(PASSIVE)', { simple: true });
            // wal_checkpoint returns { busy: 0, log: pages, checkpointed: pages }
            const walPages = walSizeResult?.log || 0;
            const walSizeMB = (walPages * pageSize) / (1024 * 1024);
            
            if (walSizeMB >= WAL_MAX_SIZE_MB) {
                shouldCheckpoint = true;
                triggerReason = `size (${walSizeMB.toFixed(1)}MB)`;
            }
        } catch (err) {
            console.warn(`⚠️ WAL size check failed for ${dbKey}:`, err.message);
        }
    }
    
    // Check write volume threshold
    if (!shouldCheckpoint && tracker.count >= WAL_WRITES_THRESHOLD) {
        shouldCheckpoint = true;
        triggerReason = `writes (${tracker.count} writes)`;
    }
    
    if (!shouldCheckpoint) return null;
    
    // Perform the checkpoint
    const startTime = Date.now();
    try {
        // TRUNCATE mode: checkpoint and truncate WAL file
        const result = db.pragma('wal_checkpoint(TRUNCATE)', { simple: true });
        const duration = Date.now() - startTime;
        
        // Reset tracker
        tracker.count = 0;
        tracker.lastCheckpoint = now;
        
        // Log if significant work was done
        if (result?.checkpointed > 0) {
            const pages = result.checkpointed;
            const pageSize = db.pragma('page_size', { simple: true }) || 4096;
            const mb = (pages * pageSize) / (1024 * 1024);
            console.log(`📦 WAL checkpoint [${dbKey}]: ${mb.toFixed(1)}MB → 0.0MB in ${duration}ms`);
        } else {
            console.debug(`📦 WAL checkpoint [${dbKey}]: no pages to checkpoint (${duration}ms)`);
        }
        
        return { pages: result?.checkpointed || 0, duration, trigger: triggerReason };
    } catch (err) {
        console.error(`❌ WAL checkpoint failed for ${dbKey}:`, err.message);
        // Don't reset tracker on failure - retry on next opportunity
        return null;
    }
}

/**
 * Record a write operation for proactive checkpointing
 * Call this after batch write operations to track write volume
 * @param {string} tenantId - 'master' for master DB, or tenant ID
 */
function recordWrite(tenantId) {
    const dbKey = tenantId || 'master';
    const tracker = getWalTracker(dbKey);
    tracker.count = (tracker.count || 0) + 1;
    
    // Proactively checkpoint if threshold exceeded
    if (tracker.count >= WAL_WRITES_THRESHOLD) {
        // Note: We can't checkpoint here without the db instance.
        // The caller should checkpoint after their batch completes.
        // This function just tracks; checkpointWal() does the work.
        console.debug(`📦 WAL threshold reached for ${dbKey}: ${tracker.count} writes`);
    }
}

/**
 * Reset write counter after successful checkpoint
 */
function resetWriteCounter(tenantId) {
    const dbKey = tenantId || 'master';
    const tracker = getWalTracker(dbKey);
    tracker.count = 0;
    tracker.lastCheckpoint = Date.now();
}

function startCleanupInterval() {
    if (cleanupTimer) return;
    cleanupTimer = setInterval(() => {
        const now = Date.now();

        // 1. Checkpoint master DB proactively
        const { getMasterDb } = require('./masterDb');
        try {
            const masterDb = getMasterDb();
            if (masterDb) {
                checkpointWal(masterDb, 'master');
            }
        } catch (e) {
            // Master DB not available yet
        }

        // 2. Checkpoint tenant DBs and cleanup idle connections
        for (const [tenantId, entry] of cache.entries()) {
            if (entry.promise) continue;
            if (!entry.db) continue;

            // Proactive checkpoint (size, writes, or time triggers)
            checkpointWal(entry.db, tenantId);

            // Cleanup idle connections
            if (now - entry.lastUsed > IDLE_TIMEOUT) {
                console.log(`🔌 Closing idle connection for tenant ${tenantId}`);
                closeDb(tenantId);
            }
        }
    }, CLEANUP_INTERVAL);
    cleanupTimer.unref?.();
}

// Ensure tenant database directory exists (async to avoid blocking)
async function ensureTenantDir() {
    const tenantDir = path.join(__dirname, '../data/tenants');
    try {
        await fsPromises.access(tenantDir);
    } catch {
        await fsPromises.mkdir(tenantDir, { recursive: true });
    }
    return tenantDir;
}

// Open a new database connection for a tenant
async function openDb(tenantId) {
    const { getMasterDb } = require('./masterDb');
    const masterDb = getMasterDb();
    const tenant = masterDb.prepare('SELECT name, db_path FROM tenants WHERE id = ?').get(tenantId);

    if (!tenant) {
        const err = new Error(`Tenant not found: ${tenantId}`);
        err.statusCode = 404;
        err.code = 'TENANT_NOT_FOUND';
        throw err;
    }

    const storeName = tenant.name;
    let dbPath = tenant.db_path;

    if (!dbPath) {
        const sanitizedName = storeName.replace(/[^a-z0-9]/gi, '_').toLowerCase();
        const tenantDir = await ensureTenantDir();
        const storeDir = path.join(tenantDir, `${sanitizedName}_${tenantId}`);
        
        try {
            await fsPromises.access(storeDir);
        } catch {
            await fsPromises.mkdir(storeDir, { recursive: true });
        }
        
        dbPath = path.join(storeDir, `pos.db`);
        const legacyPath = path.join(tenantDir, `${tenantId}.db`);
        
        try {
            await fsPromises.access(legacyPath);
            try {
                await fsPromises.access(dbPath);
            } catch {
                await fsPromises.rename(legacyPath, dbPath);
            }
        } catch {}
        
        masterDb.prepare('UPDATE tenants SET db_path = ? WHERE id = ?').run(dbPath, tenantId);
    }

    const db = new Database(dbPath);
    db.tenantId = tenantId;
    db.storeName = storeName;
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('wal_autocheckpoint = 1000');

    // Initialize WAL tracking for this connection
    getWalTracker(db.tenantId || 'master');

    const version = db.pragma('user_version', { simple: true });
    console.log(`📊 Tenant ${tenantId} database version: ${version}`);
    db.pragma('foreign_keys = ON');
    db.pragma('cache_size = -2000');

    return db;
}

function initTenantSchema(db) {
    const runMigration = db.transaction(() => {
        const version = db.pragma('user_version', { simple: true });

        if (version < 1) {
            db.exec(`
                CREATE TABLE IF NOT EXISTS products (
                    id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT,
                    price REAL NOT NULL, cost REAL DEFAULT 0, cost_price REAL DEFAULT 0, wholesale_price REAL DEFAULT 0, moq INTEGER DEFAULT 1,
                    unit_conversion REAL DEFAULT 1, low_stock_threshold INTEGER DEFAULT 5, base_unit TEXT DEFAULT 'pcs', selling_unit TEXT DEFAULT 'pcs', barcode TEXT, stock INTEGER DEFAULT 0,
                    stock_reserved INTEGER DEFAULT 0, deleted_at TEXT, category TEXT, sku TEXT UNIQUE,
                    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
                )
            `);
            db.exec(`
                CREATE TABLE IF NOT EXISTS categories (
                    id TEXT PRIMARY KEY, name TEXT NOT NULL,
                    description TEXT, created_at TEXT NOT NULL,
                    updated_hlc TEXT DEFAULT '000000000000000:00000:server'
                )
            `);
            db.exec(`
                CREATE TABLE IF NOT EXISTS sales (
                    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL,
                    total_amount REAL NOT NULL, discount_amount REAL DEFAULT 0,
                    tax_amount REAL DEFAULT 0, paid_amount REAL NOT NULL,
                    change_amount REAL DEFAULT 0, payment_method TEXT,
                    status TEXT DEFAULT 'completed', cashier_id TEXT,
                    customer_id TEXT, notes TEXT, created_at TEXT NOT NULL
                )
            `);
            db.exec(`
                CREATE TABLE IF NOT EXISTS sale_items (
                    id TEXT PRIMARY KEY, sale_id TEXT NOT NULL,
                    product_id TEXT NOT NULL, quantity INTEGER NOT NULL,
                    unit_price REAL NOT NULL, unit_cost REAL DEFAULT 0,
                    total_price REAL NOT NULL, total_cost REAL DEFAULT 0,
                    discount REAL DEFAULT 0,
                    FOREIGN KEY (sale_id) REFERENCES sales(id) ON DELETE CASCADE
                )
            `);
            db.exec(`
                CREATE TABLE IF NOT EXISTS refunds (
                    id TEXT PRIMARY KEY, sale_id TEXT NOT NULL,
                    amount REAL NOT NULL, reason TEXT,
                    processed_at TEXT NOT NULL,
                    FOREIGN KEY (sale_id) REFERENCES sales(id) ON DELETE CASCADE
                )
            `);
            db.exec(`
                CREATE TABLE IF NOT EXISTS inventory_transactions (
                    id TEXT PRIMARY KEY, product_id TEXT NOT NULL,
                    type TEXT NOT NULL, quantity INTEGER NOT NULL,
                    reference_id TEXT, reference_type TEXT, notes TEXT,
                    created_at TEXT NOT NULL,
                    updated_hlc TEXT DEFAULT '000000000000000:00000:server',
                    FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
                )
            `);
            db.exec(`
                CREATE TABLE IF NOT EXISTS audit_logs (
                    id TEXT PRIMARY KEY, tenant_id TEXT,
                    user_id TEXT, action TEXT NOT NULL,
                    entity_type TEXT, entity_id TEXT,
                    old_values TEXT, new_values TEXT,
                    created_at TEXT NOT NULL,
                    updated_hlc TEXT DEFAULT '000000000000000:00000:server'
                )
            `);
            db.exec(`
                CREATE TABLE IF NOT EXISTS sync_health (
                    tenant_id TEXT PRIMARY KEY,
                    last_sync_at TEXT, sync_status TEXT,
                    last_error TEXT
                )
            `);
            db.exec(`
                CREATE TABLE IF NOT EXISTS outbox_events (
                    id TEXT PRIMARY KEY, type TEXT NOT NULL,
                    payload TEXT NOT NULL, processed INTEGER DEFAULT 0,
                    processing INTEGER DEFAULT 0, attempts INTEGER DEFAULT 0,
                    last_error TEXT, claimed_at TEXT, claim_id TEXT,
                    created_at TEXT NOT NULL
                )
            `);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_products_category ON products(category)`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_products_sku ON products(sku)`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_sales_created ON sales(created_at)`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_sale_items_sale ON sale_items(sale_id)`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_sale_items_product ON sale_items(product_id)`);
            db.pragma('user_version = 1');
        }

        if (version < 2) {
            // Add columns that might be missing from pre-migration databases
            safeAddColumn(db, 'sales', 'tenant_id', 'TEXT NOT NULL DEFAULT \'unknown\'');
            safeAddColumn(db, 'sales', 'deleted_at', 'TEXT');
            safeAddColumn(db, 'products', 'deleted_at', 'TEXT');
            safeAddColumn(db, 'products', 'cost_price', 'REAL DEFAULT 0');
            safeAddColumn(db, 'products', 'barcode', 'TEXT');
            safeAddColumn(db, 'products', 'low_stock_threshold', 'INTEGER DEFAULT 5');
            safeAddColumn(db, 'products', 'unit_conversion', 'REAL DEFAULT 1');
            safeAddColumn(db, 'products', 'base_unit', "TEXT DEFAULT 'pcs'");
            safeAddColumn(db, 'products', 'selling_unit', "TEXT DEFAULT 'pcs'");
            safeAddColumn(db, 'products', 'stock_reserved', 'INTEGER DEFAULT 0');
            safeAddColumn(db, 'audit_logs', 'tenant_id', 'TEXT');
            safeAddColumn(db, 'outbox_events', 'processing', 'INTEGER DEFAULT 0');
            safeAddColumn(db, 'outbox_events', 'claimed_at', 'TEXT');
            safeAddColumn(db, 'outbox_events', 'claim_id', 'TEXT');
            // Create indexes after ensuring columns exist
            safeCreateIndex(db, 'idx_sales_tenant', 'sales(tenant_id)');
            safeCreateIndex(db, 'idx_audit_tenant', 'audit_logs(tenant_id)');
            safeCreateIndex(db, 'idx_outbox_processing', 'outbox_events(processed, processing, attempts)');
            safeCreateIndex(db, 'idx_outbox_claimed', 'outbox_events(claimed_at)');
            db.pragma('user_version = 2');
        }

        if (version < 3) {
            migrateToIntegerCurrency(db);
            db.pragma('user_version = 3');
        }

        if (version < 4) {
            safeAddColumn(db, 'ledger_entries', 'balance_after', 'INTEGER');
            db.pragma('user_version = 4');
        }

        if (version < 5) {
            safeAddColumn(db, 'subscriptions', 'trial_end', 'TEXT');
            safeAddColumn(db, 'subscriptions', 'became_past_due_at', 'TEXT');
            db.pragma('user_version = 5');
        }

        if (version < 6) {
            // Fix: Add deleted_at to sales table (was missed in v2)
            safeAddColumn(db, 'sales', 'deleted_at', 'TEXT');
            db.pragma('user_version = 6');
        }

        if (version < 7) {
            // Add version column for sync conflict detection
            safeAddColumn(db, 'products', 'version', 'INTEGER DEFAULT 1');
            db.pragma('user_version = 7');
        }

        if (version < 8) {
            // Add customers table
            db.exec(`
                CREATE TABLE IF NOT EXISTS customers (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    phone TEXT,
                    email TEXT,
                    credit_limit INTEGER DEFAULT 0,
                    total_debt INTEGER DEFAULT 0,
                    deleted_at TEXT,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                )
            `);
            // Add payments table
            db.exec(`
                CREATE TABLE IF NOT EXISTS payments (
                    id TEXT PRIMARY KEY,
                    customer_id TEXT,
                    amount INTEGER NOT NULL,
                    payment_method TEXT,
                    created_at TEXT NOT NULL
                )
            `);
            // Add wholesale pricing columns for B2B/wholesale sale mode
            safeAddColumn(db, 'products', 'wholesale_price', 'REAL DEFAULT 0');
            safeAddColumn(db, 'products', 'moq', 'INTEGER DEFAULT 1');
            db.pragma('user_version = 8');
        }

        if (version < 9) {
            // Fix: Add missing sales columns used by syncOperations
            // The sync handler uses amount_paid/change_given but schema has paid_amount/change_amount
            safeAddColumn(db, 'sales', 'amount_paid', 'REAL DEFAULT 0');
            safeAddColumn(db, 'sales', 'change_given', 'REAL DEFAULT 0');
            safeAddColumn(db, 'sales', 'balance', 'REAL DEFAULT 0');
            safeAddColumn(db, 'sales', 'sale_mode', "TEXT DEFAULT 'retail'");
            
            // Migrate data from old column names to new ones
            try {
                db.exec(`UPDATE sales SET amount_paid = paid_amount WHERE amount_paid = 0 AND paid_amount > 0`);
                db.exec(`UPDATE sales SET change_given = change_amount WHERE change_given = 0 AND change_amount > 0`);
            } catch (e) {
                console.warn('Could not migrate paid_amount/change_amount:', e.message);
            }
            
            db.pragma('user_version = 9');
        }

        if (version < 10) {
            // Add updated_hlc column for Hybrid Logical Clock timestamps (sync conflict resolution)
            safeAddColumn(db, 'products', 'updated_hlc', 'TEXT');
            safeAddColumn(db, 'sales', 'updated_hlc', 'TEXT');
            safeAddColumn(db, 'customers', 'updated_hlc', 'TEXT');
            safeAddColumn(db, 'payments', 'updated_hlc', 'TEXT');
            db.pragma('user_version = 10');
        }
        if (version < 11) {
            // Add payload column to audit_logs which is used by auditService.js
            safeAddColumn(db, 'audit_logs', 'payload', 'TEXT');
            db.pragma('user_version = 11');
        }

        if (version < 12) {
            // Add multi-unit support columns to sale_items for unit conversion
            safeAddColumn(db, 'sale_items', 'quantity_base', 'REAL DEFAULT 0');
            safeAddColumn(db, 'sale_items', 'unit_type', 'TEXT DEFAULT "selling"');
            safeAddColumn(db, 'sale_items', 'price_per_unit', 'REAL DEFAULT 0');
            db.pragma('user_version = 12');
        }

        if (version < 13) {
            // Add multi-unit support columns to inventory_transactions
            console.log(`🔄 Migrating tenant ${db.tenantId} to version 13...`);
            safeAddColumn(db, 'inventory_transactions', 'quantity_change', 'REAL DEFAULT 0');
            safeAddColumn(db, 'inventory_transactions', 'quantity_display', 'REAL DEFAULT 0');
            safeAddColumn(db, 'inventory_transactions', 'unit_price', 'REAL DEFAULT 0');
            safeAddColumn(db, 'inventory_transactions', 'total_value', 'REAL DEFAULT 0');
            safeAddColumn(db, 'inventory_transactions', 'created_by', 'TEXT');
            db.pragma('user_version = 13');
            console.log(`✅ Migrated tenant ${db.tenantId} to version 13`);
        }

        if (version < 14) {
            // Re-apply inventory_transactions columns (force migration)
            console.log(`🔄 Migrating tenant ${db.tenantId} to version 14...`);
            safeAddColumn(db, 'inventory_transactions', 'reference_id', 'TEXT');
            safeAddColumn(db, 'inventory_transactions', 'reference_type', 'TEXT');
            safeAddColumn(db, 'inventory_transactions', 'unit_price', 'REAL DEFAULT 0');
            safeAddColumn(db, 'inventory_transactions', 'total_value', 'REAL DEFAULT 0');
            safeAddColumn(db, 'inventory_transactions', 'created_by', 'TEXT');
            db.pragma('user_version = 14');
            console.log(`✅ Migrated tenant ${db.tenantId} to version 14`);
        }

        if (version < 15) {
            // Create ledger_entries table for double-entry accounting
            console.log(`🔄 Migrating tenant ${db.tenantId} to version 15...`);
            db.exec(`
                CREATE TABLE IF NOT EXISTS ledger_entries (
                    id TEXT PRIMARY KEY,
                    account_id TEXT NOT NULL,
                    type TEXT NOT NULL,
                    amount INTEGER NOT NULL,
                    balance_after INTEGER NOT NULL,
                    reference_type TEXT,
                    reference_id TEXT,
                    description TEXT,
                    created_at TEXT NOT NULL,
                    entry_seq INTEGER DEFAULT 0,
                    updated_hlc TEXT DEFAULT '000000000000000:00000:server'
                )
            `);
            db.pragma('user_version = 15');
            console.log(`✅ Migrated tenant ${db.tenantId} to version 15`);
        }

        if (version < 16) {
            // Add entry_seq column to existing ledger_entries for deterministic ordering
            // Only needed for databases that were at version 15 before the entry_seq was added to CREATE TABLE
            console.log(`🔄 Migrating tenant ${db.tenantId} to version 16...`);
            const columns = db.prepare(`PRAGMA table_info(ledger_entries)`).all();
            const hasEntrySeq = columns.some(c => c.name === 'entry_seq');
            if (!hasEntrySeq) {
                safeAddColumn(db, 'ledger_entries', 'entry_seq', 'INTEGER DEFAULT 0');
            }
            db.pragma('user_version = 16');
            console.log(`✅ Migrated tenant ${db.tenantId} to version 16`);
        }

        if (version < 17) {
            // Add CRDT metadata columns for causal sync (conflict-free merging)
            console.log(`🔄 Migrating tenant ${db.tenantId} to version 17...`);
            safeAddColumn(db, 'products', 'stock_crdt', 'TEXT');    // PNCounter JSON
            safeAddColumn(db, 'products', 'price_crdt', 'TEXT');    // LWWRegister JSON
            safeAddColumn(db, 'products', 'name_crdt', 'TEXT');     // LWWRegister JSON
            safeAddColumn(db, 'products', 'category_crdt', 'TEXT'); // LWWRegister JSON
            db.pragma('user_version = 17');
            console.log(`✅ Migrated tenant ${db.tenantId} to version 17`);
        }

        if (version < 18) {
            // FIX: Ensure updated_hlc column exists on products table (was missing in some databases)
            console.log(`🔄 Migrating tenant ${db.tenantId} to version 18...`);
            safeAddColumn(db, 'products', 'updated_hlc', 'TEXT DEFAULT \'0:0:0\'');
            safeAddColumn(db, 'sales', 'updated_hlc', 'TEXT DEFAULT \'0:0:0\'');
            safeAddColumn(db, 'customers', 'updated_hlc', 'TEXT DEFAULT \'0:0:0\'');
            safeAddColumn(db, 'payments', 'updated_hlc', 'TEXT DEFAULT \'0:0:0\'');
            db.pragma('user_version = 18');
            console.log(`✅ Migrated tenant ${db.tenantId} to version 18`);
        }

        if (version < 19) {
            // Add updated_hlc to all tables that the client pulls
            console.log(`🔄 Migrating tenant ${db.tenantId} to version 19...`);
            safeAddColumn(db, 'ledger_entries', 'updated_hlc', "TEXT DEFAULT '000000000000000:00000:server'");
            safeAddColumn(db, 'audit_logs', 'updated_hlc', "TEXT DEFAULT '000000000000000:00000:server'");
            safeAddColumn(db, 'inventory_transactions', 'updated_hlc', "TEXT DEFAULT '000000000000000:00000:server'");
            safeAddColumn(db, 'categories', 'updated_hlc', "TEXT DEFAULT '000000000000000:00000:server'");
            db.pragma('user_version = 19');
            console.log(`✅ Migrated tenant ${db.tenantId} to version 19`);
        }

        if (version < 20) {
            // ═══════════════════════════════════════════════════════════════
            // INVENTORY MANAGEMENT v2.0 - Comprehensive Features
            // ═══════════════════════════════════════════════════════════════
            console.log(`🔄 Migrating tenant ${db.tenantId} to version 20 - Inventory Management...`);

            // 1. LOCATIONS - Track warehouses, stores, storage areas
            db.exec(`
                CREATE TABLE IF NOT EXISTS locations (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    type TEXT NOT NULL DEFAULT 'store',
                    address TEXT,
                    phone TEXT,
                    manager_name TEXT,
                    is_active INTEGER DEFAULT 1,
                    is_default INTEGER DEFAULT 0,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    updated_hlc TEXT DEFAULT '000000000000000:00000:server'
                )
            `);

            // 2. PURCHASE ORDERS - Track incoming stock from suppliers
            db.exec(`
                CREATE TABLE IF NOT EXISTS purchase_orders (
                    id TEXT PRIMARY KEY,
                    supplier_id TEXT,
                    supplier_name TEXT,
                    location_id TEXT,
                    status TEXT NOT NULL DEFAULT 'draft',
                    total_items INTEGER DEFAULT 0,
                    total_quantity REAL DEFAULT 0,
                    subtotal REAL DEFAULT 0,
                    tax_amount REAL DEFAULT 0,
                    total_amount REAL DEFAULT 0,
                    notes TEXT,
                    expected_date TEXT,
                    received_date TEXT,
                    created_by TEXT,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    updated_hlc TEXT DEFAULT '000000000000000:00000:server',
                    FOREIGN KEY (location_id) REFERENCES locations(id)
                )
            `);

            // 3. PURCHASE ORDER ITEMS - Line items in purchase orders
            db.exec(`
                CREATE TABLE IF NOT EXISTS purchase_order_items (
                    id TEXT PRIMARY KEY,
                    purchase_order_id TEXT NOT NULL,
                    product_id TEXT NOT NULL,
                    product_name TEXT,
                    quantity_ordered REAL NOT NULL,
                    quantity_received REAL DEFAULT 0,
                    unit_price REAL DEFAULT 0,
                    total_price REAL DEFAULT 0,
                    notes TEXT,
                    created_at TEXT NOT NULL,
                    updated_hlc TEXT DEFAULT '000000000000000:00000:server',
                    FOREIGN KEY (purchase_order_id) REFERENCES purchase_orders(id) ON DELETE CASCADE,
                    FOREIGN KEY (product_id) REFERENCES products(id)
                )
            `);

            // 4. STOCK TRANSFERS - Move inventory between locations
            db.exec(`
                CREATE TABLE IF NOT EXISTS stock_transfers (
                    id TEXT PRIMARY KEY,
                    from_location_id TEXT NOT NULL,
                    to_location_id TEXT NOT NULL,
                    status TEXT NOT NULL DEFAULT 'pending',
                    total_items INTEGER DEFAULT 0,
                    total_quantity REAL DEFAULT 0,
                    notes TEXT,
                    requested_by TEXT,
                    approved_by TEXT,
                    sent_date TEXT,
                    received_date TEXT,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    updated_hlc TEXT DEFAULT '000000000000000:00000:server',
                    FOREIGN KEY (from_location_id) REFERENCES locations(id),
                    FOREIGN KEY (to_location_id) REFERENCES locations(id)
                )
            `);

            // 5. STOCK TRANSFER ITEMS - Line items in transfers
            db.exec(`
                CREATE TABLE IF NOT EXISTS stock_transfer_items (
                    id TEXT PRIMARY KEY,
                    transfer_id TEXT NOT NULL,
                    product_id TEXT NOT NULL,
                    product_name TEXT,
                    quantity_sent REAL NOT NULL,
                    quantity_received REAL DEFAULT 0,
                    unit_cost REAL DEFAULT 0,
                    notes TEXT,
                    created_at TEXT NOT NULL,
                    updated_hlc TEXT DEFAULT '000000000000000:00000:server',
                    FOREIGN KEY (transfer_id) REFERENCES stock_transfers(id) ON DELETE CASCADE,
                    FOREIGN KEY (product_id) REFERENCES products(id)
                )
            `);

            // 6. INVENTORY AUDITS - Physical count records
            db.exec(`
                CREATE TABLE IF NOT EXISTS inventory_audits (
                    id TEXT PRIMARY KEY,
                    location_id TEXT,
                    audit_type TEXT NOT NULL DEFAULT 'full',
                    status TEXT NOT NULL DEFAULT 'in_progress',
                    total_products INTEGER DEFAULT 0,
                    counted_products INTEGER DEFAULT 0,
                    variance_value REAL DEFAULT 0,
                    notes TEXT,
                    conducted_by TEXT,
                    reviewed_by TEXT,
                    started_at TEXT NOT NULL,
                    completed_at TEXT,
                    created_at TEXT NOT NULL,
                    updated_hlc TEXT DEFAULT '000000000000000:00000:server',
                    FOREIGN KEY (location_id) REFERENCES locations(id)
                )
            `);

            // 7. AUDIT ITEMS - Individual product counts in audits
            db.exec(`
                CREATE TABLE IF NOT EXISTS audit_items (
                    id TEXT PRIMARY KEY,
                    audit_id TEXT NOT NULL,
                    product_id TEXT NOT NULL,
                    expected_quantity REAL NOT NULL,
                    counted_quantity REAL,
                    variance_quantity REAL DEFAULT 0,
                    variance_value REAL DEFAULT 0,
                    notes TEXT,
                    counted_at TEXT,
                    counted_by TEXT,
                    created_at TEXT NOT NULL,
                    updated_hlc TEXT DEFAULT '000000000000000:00000:server',
                    FOREIGN KEY (audit_id) REFERENCES inventory_audits(id) ON DELETE CASCADE,
                    FOREIGN KEY (product_id) REFERENCES products(id)
                )
            `);

            // 8. PRODUCT VARIANTS - Size, color, SKU matrix support
            db.exec(`
                CREATE TABLE IF NOT EXISTS product_variants (
                    id TEXT PRIMARY KEY,
                    product_id TEXT NOT NULL,
                    sku TEXT UNIQUE,
                    barcode TEXT,
                    variant_name TEXT NOT NULL,
                    option_1_name TEXT,
                    option_1_value TEXT,
                    option_2_name TEXT,
                    option_3_name TEXT,
                    option_2_value TEXT,
                    option_3_value TEXT,
                    price_adjustment REAL DEFAULT 0,
                    cost_price REAL DEFAULT 0,
                    stock INTEGER DEFAULT 0,
                    is_active INTEGER DEFAULT 1,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    updated_hlc TEXT DEFAULT '000000000000000:00000:server',
                    FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
                )
            `);

            // 9. PRODUCT BUNDLES - Bundle/Kits definitions
            db.exec(`
                CREATE TABLE IF NOT EXISTS product_bundles (
                    id TEXT PRIMARY KEY,
                    product_id TEXT NOT NULL,
                    bundle_name TEXT NOT NULL,
                    bundle_price REAL NOT NULL,
                    is_active INTEGER DEFAULT 1,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    updated_hlc TEXT DEFAULT '000000000000000:00000:server',
                    FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
                )
            `);

            // 10. BUNDLE COMPONENTS - Components in bundles
            db.exec(`
                CREATE TABLE IF NOT EXISTS bundle_components (
                    id TEXT PRIMARY KEY,
                    bundle_id TEXT NOT NULL,
                    product_id TEXT NOT NULL,
                    variant_id TEXT,
                    quantity_required REAL NOT NULL DEFAULT 1,
                    is_optional INTEGER DEFAULT 0,
                    created_at TEXT NOT NULL,
                    updated_hlc TEXT DEFAULT '000000000000000:00000:server',
                    FOREIGN KEY (bundle_id) REFERENCES product_bundles(id) ON DELETE CASCADE,
                    FOREIGN KEY (product_id) REFERENCES products(id),
                    FOREIGN KEY (variant_id) REFERENCES product_variants(id)
                )
            `);

            // 11. INVENTORY BATCHES - For expiry tracking
            db.exec(`
                CREATE TABLE IF NOT EXISTS inventory_batches (
                    id TEXT PRIMARY KEY,
                    product_id TEXT NOT NULL,
                    variant_id TEXT,
                    location_id TEXT,
                    batch_number TEXT,
                    quantity_received REAL NOT NULL,
                    quantity_remaining REAL NOT NULL,
                    unit_cost REAL DEFAULT 0,
                    expiry_date TEXT,
                    received_date TEXT NOT NULL,
                    supplier_id TEXT,
                    purchase_order_id TEXT,
                    notes TEXT,
                    is_active INTEGER DEFAULT 1,
                    created_at TEXT NOT NULL,
                    updated_hlc TEXT DEFAULT '000000000000000:00000:server',
                    FOREIGN KEY (product_id) REFERENCES products(id),
                    FOREIGN KEY (variant_id) REFERENCES product_variants(id),
                    FOREIGN KEY (location_id) REFERENCES locations(id),
                    FOREIGN KEY (purchase_order_id) REFERENCES purchase_orders(id)
                )
            `);

            // Add product-level flags for inventory features
            safeAddColumn(db, 'products', 'has_variants', 'INTEGER DEFAULT 0');
            safeAddColumn(db, 'products', 'is_bundle', 'INTEGER DEFAULT 0');
            safeAddColumn(db, 'products', 'track_expiry', 'INTEGER DEFAULT 0');
            safeAddColumn(db, 'products', 'track_batches', 'INTEGER DEFAULT 0');

            // Create indexes for performance
            db.exec(`CREATE INDEX IF NOT EXISTS idx_po_supplier ON purchase_orders(supplier_id)`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_po_status ON purchase_orders(status)`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_po_items_order ON purchase_order_items(purchase_order_id)`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_transfers_from ON stock_transfers(from_location_id)`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_transfers_to ON stock_transfers(to_location_id)`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_transfers_status ON stock_transfers(status)`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_transfer_items_transfer ON stock_transfer_items(transfer_id)`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_audits_location ON inventory_audits(location_id)`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_audit_items_audit ON audit_items(audit_id)`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_variants_product ON product_variants(product_id)`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_variants_sku ON product_variants(sku)`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_bundles_product ON product_bundles(product_id)`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_bundle_components_bundle ON bundle_components(bundle_id)`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_batches_product ON inventory_batches(product_id)`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_batches_expiry ON inventory_batches(expiry_date)`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_batches_location ON inventory_batches(location_id)`);

            // Insert default location if none exists
            const locationCount = db.prepare('SELECT COUNT(*) as count FROM locations').get();
            if (locationCount.count === 0) {
                const defaultId = require('nanoid').nanoid();
                const now = new Date().toISOString();
                db.prepare(`
                    INSERT INTO locations (id, name, type, is_default, is_active, created_at, updated_at)
                    VALUES (?, 'Main Store', 'store', 1, 1, ?, ?)
                `).run(defaultId, now, now);
                console.log(`✅ Created default location for tenant ${db.tenantId}`);
            }

            db.pragma('user_version = 20');
            console.log(`✅ Migrated tenant ${db.tenantId} to version 20 - Inventory Management`);
        }

        if (version < 21) {
            // ═══════════════════════════════════════════════════════════════════════════════
            // VERSION 21 - Customer Features, Financial Operations, Staff & Platform Features
            // ═══════════════════════════════════════════════════════════════════════════════
            console.log(`🔄 Migrating tenant ${db.tenantId} to version 21 - Advanced Features...`);

            // 1. LOYALTY PROGRAM - Points, tiers, and rewards
            db.exec(`
                CREATE TABLE IF NOT EXISTS loyalty_tiers (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    min_points INTEGER NOT NULL DEFAULT 0,
                    points_multiplier REAL DEFAULT 1.0,
                    discount_percent REAL DEFAULT 0,
                    benefits TEXT,
                    is_active INTEGER DEFAULT 1,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                )
            `);

            // Add loyalty fields to customers
            safeAddColumn(db, 'customers', 'loyalty_points', 'INTEGER DEFAULT 0');
            safeAddColumn(db, 'customers', 'loyalty_tier_id', 'TEXT');
            safeAddColumn(db, 'customers', 'total_lifetime_spent', 'INTEGER DEFAULT 0');
            safeAddColumn(db, 'customers', 'last_purchase_date', 'TEXT');

            // Loyalty points transactions
            db.exec(`
                CREATE TABLE IF NOT EXISTS loyalty_transactions (
                    id TEXT PRIMARY KEY,
                    customer_id TEXT NOT NULL,
                    sale_id TEXT,
                    points_change INTEGER NOT NULL,
                    points_balance INTEGER NOT NULL,
                    transaction_type TEXT NOT NULL,
                    description TEXT,
                    expiry_date TEXT,
                    created_at TEXT NOT NULL,
                    FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE,
                    FOREIGN KEY (sale_id) REFERENCES sales(id)
                )
            `);

            // 2. GIFT CARDS - Stored value cards
            db.exec(`
                CREATE TABLE IF NOT EXISTS gift_cards (
                    id TEXT PRIMARY KEY,
                    card_number TEXT UNIQUE NOT NULL,
                    pin_hash TEXT,
                    initial_balance INTEGER NOT NULL,
                    current_balance INTEGER NOT NULL,
                    status TEXT NOT NULL DEFAULT 'active',
                    recipient_name TEXT,
                    recipient_email TEXT,
                    recipient_phone TEXT,
                    giver_name TEXT,
                    expiry_date TEXT,
                    activated_at TEXT,
                    last_used_at TEXT,
                    created_by TEXT,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                )
            `);

            db.exec(`
                CREATE TABLE IF NOT EXISTS gift_card_transactions (
                    id TEXT PRIMARY KEY,
                    gift_card_id TEXT NOT NULL,
                    sale_id TEXT,
                    amount_change INTEGER NOT NULL,
                    balance_after INTEGER NOT NULL,
                    transaction_type TEXT NOT NULL,
                    description TEXT,
                    created_at TEXT NOT NULL,
                    FOREIGN KEY (gift_card_id) REFERENCES gift_cards(id) ON DELETE CASCADE,
                    FOREIGN KEY (sale_id) REFERENCES sales(id)
                )
            `);

            // 3. RETURNS & REFUNDS - Full and partial returns with reasons
            safeAddColumn(db, 'sales', 'is_return', 'INTEGER DEFAULT 0');
            safeAddColumn(db, 'sales', 'original_sale_id', 'TEXT');
            safeAddColumn(db, 'sales', 'return_reason', 'TEXT');
            safeAddColumn(db, 'sales', 'return_status', 'TEXT');

            db.exec(`
                CREATE TABLE IF NOT EXISTS return_reasons (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    category TEXT,
                    requires_approval INTEGER DEFAULT 0,
                    is_active INTEGER DEFAULT 1,
                    created_at TEXT NOT NULL
                )
            `);

            // Insert default return reasons
            const now = new Date().toISOString();
            db.prepare(`
                INSERT OR IGNORE INTO return_reasons (id, name, category, created_at) VALUES
                (?, 'Defective Product', 'quality', ?),
                (?, 'Wrong Item', 'order_error', ?),
                (?, 'Not as Described', 'description', ?),
                (?, 'Changed Mind', 'customer', ?),
                (?, 'Damaged in Shipping', 'shipping', ?)
            `).run(
                require('nanoid').nanoid(), now,
                require('nanoid').nanoid(), now,
                require('nanoid').nanoid(), now,
                require('nanoid').nanoid(), now,
                require('nanoid').nanoid(), now
            );

            // 4. CASH MANAGEMENT - Register drawers and shifts
            db.exec(`
                CREATE TABLE IF NOT EXISTS registers (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    location_id TEXT,
                    device_id TEXT,
                    is_active INTEGER DEFAULT 1,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    FOREIGN KEY (location_id) REFERENCES locations(id)
                )
            `);

            db.exec(`
                CREATE TABLE IF NOT EXISTS cash_shifts (
                    id TEXT PRIMARY KEY,
                    register_id TEXT NOT NULL,
                    user_id TEXT NOT NULL,
                    opened_at TEXT NOT NULL,
                    closed_at TEXT,
                    opening_balance INTEGER NOT NULL,
                    expected_closing_balance INTEGER,
                    actual_closing_balance INTEGER,
                    discrepancy INTEGER,
                    discrepancy_note TEXT,
                    total_cash_sales INTEGER DEFAULT 0,
                    total_cash_refunds INTEGER DEFAULT 0,
                    total_cash_in INTEGER DEFAULT 0,
                    total_cash_out INTEGER DEFAULT 0,
                    is_closed INTEGER DEFAULT 0,
                    closed_by TEXT,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    FOREIGN KEY (register_id) REFERENCES registers(id),
                    FOREIGN KEY (user_id) REFERENCES users(id)
                )
            `);

            db.exec(`
                CREATE TABLE IF NOT EXISTS cash_transactions (
                    id TEXT PRIMARY KEY,
                    shift_id TEXT NOT NULL,
                    transaction_type TEXT NOT NULL,
                    amount INTEGER NOT NULL,
                    description TEXT,
                    reference_id TEXT,
                    created_by TEXT,
                    created_at TEXT NOT NULL,
                    FOREIGN KEY (shift_id) REFERENCES cash_shifts(id) ON DELETE CASCADE
                )
            `);

            // 5. EXPENSE TRACKING - Operating expenses separate from COGS
            db.exec(`
                CREATE TABLE IF NOT EXISTS expense_categories (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    description TEXT,
                    account_code TEXT,
                    is_recurring INTEGER DEFAULT 0,
                    is_tax_deductible INTEGER DEFAULT 0,
                    is_active INTEGER DEFAULT 1,
                    created_at TEXT NOT NULL
                )
            `);

            db.exec(`
                CREATE TABLE IF NOT EXISTS expenses (
                    id TEXT PRIMARY KEY,
                    category_id TEXT NOT NULL,
                    amount INTEGER NOT NULL,
                    description TEXT,
                    vendor TEXT,
                    receipt_number TEXT,
                    receipt_image_url TEXT,
                    location_id TEXT,
                    expense_date TEXT NOT NULL,
                    is_recurring INTEGER DEFAULT 0,
                    recurrence_pattern TEXT,
                    next_occurrence TEXT,
                    created_by TEXT,
                    approved_by TEXT,
                    approved_at TEXT,
                    status TEXT DEFAULT 'pending',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    FOREIGN KEY (category_id) REFERENCES expense_categories(id),
                    FOREIGN KEY (location_id) REFERENCES locations(id)
                )
            `);

            // Insert default expense categories
            db.prepare(`
                INSERT OR IGNORE INTO expense_categories (id, name, created_at) VALUES
                (?, 'Rent/Utilities', ?),
                (?, 'Salaries & Wages', ?),
                (?, 'Marketing', ?),
                (?, 'Office Supplies', ?),
                (?, 'Equipment Maintenance', ?),
                (?, 'Insurance', ?),
                (?, 'Travel & Entertainment', ?)
            `).run(
                require('nanoid').nanoid(), now,
                require('nanoid').nanoid(), now,
                require('nanoid').nanoid(), now,
                require('nanoid').nanoid(), now,
                require('nanoid').nanoid(), now,
                require('nanoid').nanoid(), now,
                require('nanoid').nanoid(), now
            );

            // 6. SPLIT PAYMENTS - Multiple payment methods per sale
            db.exec(`
                CREATE TABLE IF NOT EXISTS sale_payments (
                    id TEXT PRIMARY KEY,
                    sale_id TEXT NOT NULL,
                    payment_method TEXT NOT NULL,
                    amount INTEGER NOT NULL,
                    reference_number TEXT,
                    gift_card_id TEXT,
                    is_primary INTEGER DEFAULT 0,
                    processed_at TEXT NOT NULL,
                    FOREIGN KEY (sale_id) REFERENCES sales(id) ON DELETE CASCADE,
                    FOREIGN KEY (gift_card_id) REFERENCES gift_cards(id)
                )
            `);

            // 7. INVOICING - Net-30 terms for B2B customers
            db.exec(`
                CREATE TABLE IF NOT EXISTS invoices (
                    id TEXT PRIMARY KEY,
                    customer_id TEXT NOT NULL,
                    invoice_number TEXT UNIQUE NOT NULL,
                    sale_id TEXT,
                    subtotal INTEGER NOT NULL,
                    tax_amount INTEGER DEFAULT 0,
                    total_amount INTEGER NOT NULL,
                    amount_paid INTEGER DEFAULT 0,
                    balance_due INTEGER NOT NULL,
                    terms_days INTEGER DEFAULT 30,
                    issue_date TEXT NOT NULL,
                    due_date TEXT NOT NULL,
                    paid_date TEXT,
                    status TEXT DEFAULT 'unpaid',
                    notes TEXT,
                    terms_conditions TEXT,
                    created_by TEXT,
                    sent_at TEXT,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    FOREIGN KEY (customer_id) REFERENCES customers(id),
                    FOREIGN KEY (sale_id) REFERENCES sales(id)
                )
            `);

            db.exec(`
                CREATE TABLE IF NOT EXISTS invoice_items (
                    id TEXT PRIMARY KEY,
                    invoice_id TEXT NOT NULL,
                    description TEXT NOT NULL,
                    quantity REAL NOT NULL,
                    unit_price INTEGER NOT NULL,
                    total_price INTEGER NOT NULL,
                    FOREIGN KEY (invoice_id) REFERENCES invoices(id) ON DELETE CASCADE
                )
            `);

            // 8. TIME CLOCK - Staff attendance tracking
            db.exec(`
                CREATE TABLE IF NOT EXISTS time_entries (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL,
                    location_id TEXT,
                    entry_type TEXT NOT NULL,
                    timestamp TEXT NOT NULL,
                    notes TEXT,
                    approved_by TEXT,
                    approved_at TEXT,
                    is_approved INTEGER DEFAULT 0,
                    device_id TEXT,
                    latitude REAL,
                    longitude REAL,
                    photo_url TEXT,
                    created_at TEXT NOT NULL
                )
            `);

            // 9. STAFF PERFORMANCE METRICS - Sales per employee, etc.
            db.exec(`
                CREATE TABLE IF NOT EXISTS staff_daily_metrics (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL,
                    date TEXT NOT NULL,
                    shift_id TEXT,
                    sales_count INTEGER DEFAULT 0,
                    sales_total INTEGER DEFAULT 0,
                    items_sold INTEGER DEFAULT 0,
                    average_transaction INTEGER DEFAULT 0,
                    refunds_count INTEGER DEFAULT 0,
                    refunds_total INTEGER DEFAULT 0,
                    opening_time TEXT,
                    closing_time TEXT,
                    hours_worked REAL,
                    UNIQUE(user_id, date)
                )
            `);

            // 10. WEBHOOK EVENTS - For external integrations
            db.exec(`
                CREATE TABLE IF NOT EXISTS webhook_subscriptions (
                    id TEXT PRIMARY KEY,
                    tenant_id TEXT NOT NULL,
                    endpoint_url TEXT NOT NULL,
                    secret_key TEXT,
                    event_types TEXT NOT NULL,
                    is_active INTEGER DEFAULT 1,
                    failure_count INTEGER DEFAULT 0,
                    last_triggered_at TEXT,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                )
            `);

            db.exec(`
                CREATE TABLE IF NOT EXISTS webhook_deliveries (
                    id TEXT PRIMARY KEY,
                    subscription_id TEXT NOT NULL,
                    event_type TEXT NOT NULL,
                    payload TEXT NOT NULL,
                    response_status INTEGER,
                    response_body TEXT,
                    delivered_at TEXT,
                    retry_count INTEGER DEFAULT 0,
                    error_message TEXT,
                    created_at TEXT NOT NULL,
                    FOREIGN KEY (subscription_id) REFERENCES webhook_subscriptions(id) ON DELETE CASCADE
                )
            `);

            // 11. DIGITAL RECEIPTS - Email/SMS receipts tracking
            db.exec(`
                CREATE TABLE IF NOT EXISTS digital_receipts (
                    id TEXT PRIMARY KEY,
                    sale_id TEXT NOT NULL,
                    receipt_type TEXT NOT NULL,
                    recipient TEXT NOT NULL,
                    status TEXT DEFAULT 'pending',
                    sent_at TEXT,
                    error_message TEXT,
                    opened_at TEXT,
                    created_at TEXT NOT NULL,
                    FOREIGN KEY (sale_id) REFERENCES sales(id) ON DELETE CASCADE
                )
            `);

            // 12. SHRINKAGE TRACKING - Inventory loss/damage
            db.exec(`
                CREATE TABLE IF NOT EXISTS shrinkage_events (
                    id TEXT PRIMARY KEY,
                    product_id TEXT NOT NULL,
                    location_id TEXT,
                    quantity_lost REAL NOT NULL,
                    unit_cost INTEGER,
                    total_value INTEGER,
                    reason_category TEXT,
                    reason_description TEXT,
                    discovered_at TEXT,
                    recorded_by TEXT,
                    is_insurance_claim INTEGER DEFAULT 0,
                    claim_status TEXT,
                    claim_reference TEXT,
                    created_at TEXT NOT NULL,
                    FOREIGN KEY (product_id) REFERENCES products(id),
                    FOREIGN KEY (location_id) REFERENCES locations(id)
                )
            `);

            // Create indexes for new tables
            db.exec(`CREATE INDEX IF NOT EXISTS idx_loyalty_customer ON loyalty_transactions(customer_id)`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_gift_card_number ON gift_cards(card_number)`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_gift_card_tx_card ON gift_card_transactions(gift_card_id)`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_cash_shifts_user ON cash_shifts(user_id)`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_cash_shifts_register ON cash_shifts(register_id)`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_cash_shifts_open ON cash_shifts(opened_at)`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_expenses_date ON expenses(expense_date)`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_expenses_category ON expenses(category_id)`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_sale_payments_sale ON sale_payments(sale_id)`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_invoices_customer ON invoices(customer_id)`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_invoices_due ON invoices(due_date)`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_invoices_status ON invoices(status)`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_time_entries_user ON time_entries(user_id)`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_time_entries_date ON time_entries(timestamp)`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_staff_metrics_user ON staff_daily_metrics(user_id)`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_sub ON webhook_deliveries(subscription_id)`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_digital_receipts_sale ON digital_receipts(sale_id)`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_shrinkage_product ON shrinkage_events(product_id)`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_shrinkage_date ON shrinkage_events(discovered_at)`);

            // Insert default loyalty tier
            db.prepare(`
                INSERT OR IGNORE INTO loyalty_tiers (id, name, min_points, points_multiplier, discount_percent, created_at, updated_at)
                VALUES (?, 'Bronze', 0, 1.0, 0, ?, ?)
            `).run(require('nanoid').nanoid(), now, now);

            db.pragma('user_version = 21');
            console.log(`✅ Migrated tenant ${db.tenantId} to version 21 - Advanced Features`);
        }

        // Version 22 - Settings table for app configuration sync
        if (version < 22) {
            console.log(`🔄 Migrating tenant ${db.tenantId} to version 22 - Settings Table`);
            
            db.exec(`
                CREATE TABLE IF NOT EXISTS settings (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL,
                    value_type TEXT DEFAULT 'string',
                    updated_at TEXT NOT NULL,
                    updated_hlc TEXT DEFAULT '000000000000000:00000:server'
                )
            `);
            
            db.exec(`CREATE INDEX IF NOT EXISTS idx_settings_updated ON settings(updated_at)`);
            
            db.pragma('user_version = 22');
            console.log(`✅ Migrated tenant ${db.tenantId} to version 22 - Settings Table`);
        }
    });

    try {
        runMigration();
    } catch (err) {
        console.error('Critical Schema Failure for tenant', db.tenantId, ':', err);
        throw err;
    }
}

// Allowlist of valid table names for DDL operations
const ALLOWED_TABLES = new Set([
    'products', 'sales', 'sale_items', 'customers', 'payments',
    'inventory_transactions', 'ledger_entries', 'daily_sales',
    'analytics_event_log', 'tenants', 'users', 'subscriptions',
    'audit_logs', 'outbox_events', 'categories', 'refunds', 'sync_health',
    'locations', 'purchase_orders', 'purchase_order_items', 'stock_transfers',
    'stock_transfer_items', 'inventory_audits', 'audit_items', 'product_variants',
    'product_bundles', 'bundle_components', 'inventory_batches',
    // Version 21 - Customer Features
    'loyalty_tiers', 'loyalty_transactions', 'gift_cards', 'gift_card_transactions',
    'return_reasons', 'digital_receipts', 'shrinkage_events',
    // Version 21 - Financial Operations
    'registers', 'cash_shifts', 'cash_transactions', 'expense_categories', 'expenses',
    'sale_payments', 'invoices', 'invoice_items',
    // Version 21 - Staff & Platform
    'time_entries', 'staff_daily_metrics', 'webhook_subscriptions', 'webhook_deliveries',
    // Version 22 - Settings
    'settings'
]);

// Validate column name pattern (alphanumeric and underscore only)
function isValidColumnName(name) {
    return /^[a-z_][a-z0-9_]*$/i.test(name);
}

function safeAddColumn(db, table, column, definition) {
    if (!ALLOWED_TABLES.has(table)) {
        throw new Error(`Unexpected table: ${table}`);
    }
    if (!isValidColumnName(column)) {
        throw new Error(`Invalid column name: ${column}`);
    }

    const columns = db.prepare(`PRAGMA table_info(${table})`).all();
    if (!columns.some(c => c.name === column)) {
        try {
            console.log(`🔧 Adding column ${column} to ${table}...`);
            db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
            console.log(`✅ Added column ${column} to ${table}`);
        } catch (e) {
            console.warn(`Failed to add column ${column} to ${table}:`, e.message);
        }
    } else {
        console.log(`ℹ️ Column ${column} already exists in ${table}`);
    }
}

function safeCreateIndex(db, indexName, tableAndColumns) {
    try {
        db.exec(`CREATE INDEX IF NOT EXISTS ${indexName} ON ${tableAndColumns}`);
    } catch (e) {
        console.warn(`Failed to create index ${indexName}:`, e.message);
    }
}

function migrateToIntegerCurrency(db) {
    const columns = db.prepare('PRAGMA table_info(products)').all();
    const hasPriceNew = columns.some(c => c.name === 'price_new');
    const hasPrice = columns.some(c => c.name === 'price');
    const priceType = columns.find(c => c.name === 'price')?.type;
    
    if (!hasPrice || priceType === 'INTEGER') return;
    
    try {
        if (!hasPriceNew) {
            db.exec('ALTER TABLE products ADD COLUMN price_new INTEGER');
        }
        db.exec('UPDATE products SET price_new = CAST(price * 100 AS INTEGER) WHERE price_new IS NULL');
        db.exec('ALTER TABLE products DROP COLUMN price');
        db.exec('ALTER TABLE products RENAME COLUMN price_new TO price');
    } catch (e) {
        console.error('Currency migration failed:', e);
        throw e;
    }
}

function migrateLedgerSchema(db) {
    safeAddColumn(db, 'ledger_entries', 'balance_after', 'INTEGER');
}

function closeDb(tenantId) {
    const entry = cache.get(tenantId);
    if (!entry) return;
    
    // Checkpoint before closing to flush WAL to main DB file
    if (entry.db && !entry.db.inTransaction) {
        try {
            checkpointWal(entry.db, tenantId, { force: true, reason: 'close' });
        } catch (err) {
            console.warn(`⚠️ Pre-close checkpoint failed for ${tenantId}:`, err.message);
        }
    }
    
    cache.delete(tenantId);
    accessOrder.delete(tenantId);
    walWriteTracker.delete(tenantId); // Clean up tracker
    
    const closeIt = (d) => {
        if (!d || d.inTransaction) return;
        try { d.close(); } catch (err) {
            console.error(`❌ Error closing db for tenant ${tenantId}:`, err);
        }
    };

    if (entry.db) {
        closeIt(entry.db);
    } else if (entry.promise) {
        entry.promise.then(closeIt).catch(() => {});
    }
}

function evictLRU() {
    for (const [tenantId] of accessOrder) {
        const entry = cache.get(tenantId);
        if (entry?.db) { // only evict resolved entries
            closeDb(tenantId);
            return;
        }
    }
}

function updateAccessOrder(tenantId) {
    accessOrder.delete(tenantId);
    accessOrder.set(tenantId, Date.now());
}

async function getOrCreateTenantDb(tenantId) {
    if (!cleanupTimer) startCleanupInterval();

    const entry = cache.get(tenantId);
    if (entry) {
        entry.lastUsed = Date.now();
        updateAccessOrder(tenantId);
        if (entry.db) return entry.db;         // already resolved — fast path
        if (entry.promise) return entry.promise; // still initializing — coalesce
        // entry exists but both db and promise are null → failed init, re-try
        cache.delete(tenantId);
        accessOrder.delete(tenantId);
    }

    if (cache.size >= MAX_CONNECTIONS) evictLRU();

    const newEntry = { promise: null, db: null, lastUsed: Date.now() };
    cache.set(tenantId, newEntry);
    updateAccessOrder(tenantId);

    const dbPromise = (async () => {
        const db = await openDb(tenantId);
        initTenantSchema(db);
        newEntry.db = db;
        newEntry.promise = null;
        return db;
    })();

    newEntry.promise = dbPromise;
    dbPromise.catch((err) => {
        console.error(`❌ [DB_POOL] Failed to initialize database for tenant ${tenantId}:`, err);
        newEntry.promise = null; // allow retry on failure
    });

    return dbPromise;
}

module.exports = {
    getOrCreateTenantDb,
    closeDb,
    closeTenantDb: closeDb, // Alias for backward compatibility with billingCron and cleanup
    startCleanupInterval,
    startIdleCleanupWorker: startCleanupInterval,
    stopCleanupInterval: () => {
        if (cleanupTimer) {
            clearInterval(cleanupTimer);
            cleanupTimer = null;
        }
    },
    recordWrite,  // Export for write tracking (call after INSERT/UPDATE/DELETE operations)
    getWalTracker,  // Export for master DB initialization
    checkpointWal   // Export for explicit checkpointing when needed
};
