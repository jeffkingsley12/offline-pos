const { getAnalyticsDb } = require('../lib/analyticsDb');
const { nanoid } = require('nanoid');

// Initialize causal analytics schema at module load
(function ensureCausalSchema() {
    const db = getAnalyticsDb();
    
    // Single source of truth: event log with built-in dedup
    db.exec(`
        CREATE TABLE IF NOT EXISTS analytics_event_log (
            sequence INTEGER PRIMARY KEY AUTOINCREMENT,
            event_id TEXT UNIQUE NOT NULL,
            tenant_id TEXT NOT NULL,
            event_type TEXT NOT NULL,
            entity_id TEXT NOT NULL,
            occurred_at TEXT NOT NULL,
            processed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            payload TEXT NOT NULL
        )
    `);
    
    // Index for efficient tenant queries and replay
    db.exec(`CREATE INDEX IF NOT EXISTS idx_event_log_tenant ON analytics_event_log(tenant_id, sequence)`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_event_log_entity ON analytics_event_log(tenant_id, entity_id)`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_event_log_occurred ON analytics_event_log(occurred_at)`);
    
    // Composite index for time-based partitioning queries (e.g., cleanup old events)
    db.exec(`CREATE INDEX IF NOT EXISTS idx_event_log_tenant_time ON analytics_event_log(tenant_id, occurred_at)`);
    
    // Dirty window tracking for late-arriving events
    db.exec(`
        CREATE TABLE IF NOT EXISTS projection_dirty_ranges (
            tenant_id TEXT NOT NULL,
            date TEXT NOT NULL,
            detected_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (tenant_id, date)
        )
    `);
    
    // Analytics operation locks (replay, migration)
    db.exec(`
        CREATE TABLE IF NOT EXISTS analytics_locks (
            tenant_id TEXT PRIMARY KEY,
            locked_at TEXT NOT NULL,
            lock_type TEXT NOT NULL
        )
    `);
    
    // Legacy payment schema (kept for compatibility)
    db.exec(`
        CREATE TABLE IF NOT EXISTS customer_payments (
            id TEXT PRIMARY KEY,
            tenant_id TEXT NOT NULL,
            customer_id TEXT NOT NULL,
            amount REAL NOT NULL,
            payment_method TEXT,
            created_at TEXT NOT NULL
        )
    `);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_payments_tenant_date ON customer_payments(tenant_id, created_at)`);
})();

/**
 * Causal ingestion: single event log with atomic dedup and projection updates
 * 
 * Contract:
 * - event.event_id: unique per occurrence
 * - event.entity_id: the business entity (e.g., sale_id)
 * - event.event_type: 'sale.created' | 'sale.refunded' | etc.
 * - event.occurred_at: business timestamp (not ingestion time)
 * - event.payload: contains SIGNED values (negative for reversals)
 * 
 * All values in payload must be self-describing - no sign logic in ingestion.
 */
function ingest(tenantId, event) {
    const db = getAnalyticsDb();

    // Validate event contract
    if (!event.event_id || typeof event.event_id !== 'string') {
        throw new Error(`analyticsService.ingest: event_id missing or invalid`);
    }
    if (!event.entity_id || typeof event.entity_id !== 'string') {
        throw new Error(`analyticsService.ingest: entity_id missing for event ${event.event_id}`);
    }
    if (!event.event_type || typeof event.event_type !== 'string') {
        throw new Error(`analyticsService.ingest: event_type missing for event ${event.event_id}`);
    }
    if (!event.occurred_at || typeof event.occurred_at !== 'string') {
        throw new Error(`analyticsService.ingest: occurred_at missing for event ${event.event_id}`);
    }
    if (!event.payload || typeof event.payload !== 'object') {
        throw new Error(`analyticsService.ingest: payload missing for event ${event.event_id}`);
    }

    const insertEvent = db.prepare(`
        INSERT INTO analytics_event_log 
        (event_id, tenant_id, event_type, entity_id, occurred_at, payload)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(event_id) DO NOTHING
    `);

    const markDirty = db.prepare(`
        INSERT INTO projection_dirty_ranges (tenant_id, date, detected_at)
        VALUES (?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(tenant_id, date) DO UPDATE SET detected_at = CURRENT_TIMESTAMP
    `);

    const now = new Date();
    const eventDate = event.occurred_at.split('T')[0];

    const tx = db.transaction(() => {
        // 1. Atomic dedup via event_log (single source of truth)
        const result = insertEvent.run(
            event.event_id,
            tenantId,
            event.event_type,
            event.entity_id,
            event.occurred_at,
            JSON.stringify(event.payload)
        );

        if (result.changes === 0) {
            console.log(`⏭️ Event ${event.event_id} already processed, skipping`);
            return { deduplicated: true, event_id: event.event_id };
        }

        // 2. Update projections (signed values)
        updateProjections(tenantId, event);

        // 3. Mark dirty window if late-arriving (>5 min old)
        const occurredTime = new Date(event.occurred_at).getTime();
        if (now.getTime() - occurredTime > 5 * 60 * 1000) {
            markDirty.run(tenantId, eventDate);
        }

        return { deduplicated: false, event_id: event.event_id };
    });

    try {
        return tx();
    } catch (err) {
        console.error(`❌ Analytics ingestion failed for event ${event.event_id}:`, err);
        throw err;
    }
}

/**
 * Update projections using SIGNED values from event payload.
 * All arithmetic uses direct values - no conditional sign logic.
 */
function updateProjections(tenantId, event) {
    const db = getAnalyticsDb();
    const { payload, occurred_at } = event;
    const date = occurred_at.split('T')[0];

    // Daily sales projection with signed values
    const upsertDaily = db.prepare(`
        INSERT INTO daily_sales
        (tenant_id, date, total_sales, total_cost, total_profit, order_count)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(tenant_id, date) DO UPDATE SET
            total_sales = total_sales + excluded.total_sales,
            total_cost = total_cost + excluded.total_cost,
            total_profit = total_profit + excluded.total_profit,
            order_count = order_count + excluded.order_count
    `);

    // Product sales projection with signed values
    const upsertProduct = db.prepare(`
        INSERT INTO product_sales 
        (tenant_id, product_id, product_name, total_sold, total_revenue, total_cost, total_profit)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(tenant_id, product_id) DO UPDATE SET
            product_name = COALESCE(excluded.product_name, product_name),
            total_sold = total_sold + excluded.total_sold,
            total_revenue = total_revenue + excluded.total_revenue,
            total_cost = total_cost + excluded.total_cost,
            total_profit = total_profit + excluded.total_profit
    `);

    // Payload uses signed values: positive for sales, negative for refunds
    const signedAmount = payload.total_amount ?? 0;
    const signedCost = payload.total_cost ?? 0;
    const signedProfit = signedAmount - signedCost;
    const signedCount = payload.order_count ?? 0;

    // Update daily rollup
    upsertDaily.run(tenantId, date, signedAmount, signedCost, signedProfit, signedCount);

    // Update per-product rollups if items present
    if (Array.isArray(payload.items)) {
        for (const item of payload.items) {
            const itemQuantity = item.quantity ?? 0;  // Signed: positive/negative
            const itemRevenue = item.revenue ?? ((item.unit_price ?? 0) * itemQuantity);
            const itemCost = item.cost ?? ((item.unit_cost ?? 0) * itemQuantity);
            const itemProfit = itemRevenue - itemCost;

            upsertProduct.run(
                tenantId,
                item.product_id,
                item.product_name || item.name || null,
                itemQuantity,
                itemRevenue,
                itemCost,
                itemProfit
            );
        }
    }
}

/**
 * Acquire exclusive lock for analytics operations (replay, heavy migration)
 * Returns true if lock acquired, false if already locked
 */
function acquireAnalyticsLock(tenantId, lockType = 'general') {
    const db = getAnalyticsDb();
    const now = new Date().toISOString();
    
    try {
        db.prepare(`
            INSERT INTO analytics_locks (tenant_id, locked_at, lock_type)
            VALUES (?, ?, ?)
        `).run(tenantId, now, lockType);
        return true;
    } catch (err) {
        // Only suppress UNIQUE constraint errors (lock already held)
        if (err.code === 'SQLITE_CONSTRAINT_PRIMARYKEY' || err.code === 'SQLITE_CONSTRAINT_UNIQUE' || err.code === 'SQLITE_CONSTRAINT') {
            return false;
        }
        // Re-throw genuine errors (disk full, schema mismatch, etc.)
        throw err;
    }
}

/**
 * Release analytics lock
 */
function releaseAnalyticsLock(tenantId) {
    const db = getAnalyticsDb();
    db.prepare(`DELETE FROM analytics_locks WHERE tenant_id = ?`).run(tenantId);
}

/**
 * Check if tenant is locked (used by worker to skip processing)
 */
function isTenantLocked(tenantId) {
    const db = getAnalyticsDb();
    const row = db.prepare(`SELECT 1 FROM analytics_locks WHERE tenant_id = ?`).get(tenantId);
    return !!row;
}

/**
 * Full replay: rebuild all projections from event log.
 * This is the recovery path when projections are corrupted or schema changes.
 * Acquires exclusive lock to prevent concurrent worker ingestion.
 */
async function replayProjections(tenantId) {
    const db = getAnalyticsDb();
    
    // 0. Acquire exclusive lock
    if (!acquireAnalyticsLock(tenantId, 'replay')) {
        throw new Error(`Tenant ${tenantId} is currently locked. Another replay or maintenance may be in progress.`);
    }
    
    try {
        console.log(`🔄 Replaying projections for tenant ${tenantId}...`);

        // 1. Clear existing projections
        db.prepare('DELETE FROM daily_sales WHERE tenant_id = ?').run(tenantId);
        db.prepare('DELETE FROM product_sales WHERE tenant_id = ?').run(tenantId);
        db.prepare('DELETE FROM projection_dirty_ranges WHERE tenant_id = ?').run(tenantId);

    // 2. Rebuild from event log (ordered by sequence for determinism)
    const PAGE_SIZE = 500;
    let lastSequence = 0;
    let totalProcessed = 0;

    while (true) {
        const events = db.prepare(`
            SELECT * FROM analytics_event_log
            WHERE tenant_id = ? AND sequence > ?
            ORDER BY sequence ASC
            LIMIT ?
        `).all(tenantId, lastSequence, PAGE_SIZE);

        if (events.length === 0) break;

        const tx = db.transaction(() => {
            for (const row of events) {
                const event = {
                    event_id: row.event_id,
                    event_type: row.event_type,
                    entity_id: row.entity_id,
                    occurred_at: row.occurred_at,
                    payload: JSON.parse(row.payload)
                };
                
                updateProjections(tenantId, event);
                lastSequence = row.sequence;
                totalProcessed++;
            }
        });

        tx();

        if (events.length < PAGE_SIZE) break;
    }
    
        console.log(`✅ Replay complete for tenant ${tenantId}: ${totalProcessed} events processed`);
        
        return { totalProcessed };
    } finally {
        // Always release lock, even on error
        releaseAnalyticsLock(tenantId);
    }
}

/**
 * Legacy reconciliation (kept for compatibility).
 * Now routes through causal ingestion.
 */
async function reconcileTenantAnalytics(tenantId) {
    const { getOrCreateTenantDb } = require('../lib/dbPool');
    const db = await getOrCreateTenantDb(tenantId);
    
    console.log(`🔄 Reconciling analytics for tenant ${tenantId}...`);

    const PAGE_SIZE = 500;
    let offset = 0;
    let totalProcessed = 0;

    while (true) {
        const sales = db.prepare(
            'SELECT * FROM sales WHERE deleted_at IS NULL ORDER BY rowid ASC LIMIT ? OFFSET ?'
        ).all(PAGE_SIZE, offset);

        if (sales.length === 0) break;

        for (const sale of sales) {
            const items = db.prepare(`
                SELECT si.*, p.name as product_name
                FROM sale_items si
                LEFT JOIN products p ON si.product_id = p.id
                WHERE si.sale_id = ?
            `).all(sale.id);
            
            // Convert to causal event format with signed values
            ingest(tenantId, {
                event_id: `reconcile-${sale.id}`,
                event_type: 'sale.created',
                entity_id: sale.id,
                occurred_at: sale.created_at,
                payload: {
                    total_amount: sale.total_amount,
                    total_cost: items.reduce((sum, i) => sum + (i.unit_cost || 0) * i.quantity, 0),
                    order_count: 1,
                    items: items.map(item => ({
                        product_id: item.product_id,
                        product_name: item.product_name || item.name,
                        quantity: item.quantity,
                        unit_price: item.unit_price,
                        unit_cost: item.unit_cost,
                        revenue: item.total_price,
                        cost: item.total_cost
                    }))
                }
            });
        }

        totalProcessed += sales.length;
        offset += PAGE_SIZE;

        if (sales.length < PAGE_SIZE) break;
    }
    
    console.log(`✅ Reconciliation complete for tenant ${tenantId}: ${totalProcessed} sales processed`);
}

/**
 * Ingest a customer payment (debt repayment) into analytics
 * This records the payment as received cash. Payments are tracked separately
 * from sales revenue to avoid double-counting. Use getCustomerPayments() 
 * to query payment history.
 */
function ingestPayment(tenantId, paymentData) {
    const db = getAnalyticsDb();

    // Guard against a missing or malformed created_at field.
    if (!paymentData.created_at || typeof paymentData.created_at !== 'string') {
        throw new Error(`analyticsService.ingestPayment: created_at missing or invalid for payment ${paymentData.id}`);
    }

    // Guard against invalid amount
    if (typeof paymentData.amount !== 'number' || paymentData.amount <= 0) {
        throw new Error(`analyticsService.ingestPayment: invalid amount for payment ${paymentData.id}`);
    }

    // Note: customer_payments table and index are created at module load time
    // (see ensurePaymentSchema at the top of this file) — not here.

    try {
        const date = paymentData.created_at.split('T')[0];

        const insertPayment = db.prepare(`
            INSERT OR IGNORE INTO customer_payments
            (id, tenant_id, customer_id, amount, payment_method, created_at)
            VALUES (?, ?, ?, ?, ?, ?)
        `);

        const tx = db.transaction(() => {
            // Record the payment. Payments are separately queried from sales
            // and should NOT be added to total_sales to avoid revenue inflation.
            insertPayment.run(
                paymentData.id,
                tenantId,
                paymentData.customer_id,
                paymentData.amount,
                paymentData.payment_method || 'cash',
                paymentData.created_at
            );
        });

        tx();
    } catch (err) {
        console.error('❌ Payment analytics ingestion failed:', err);
        throw err;
    }
}

module.exports = {
    ingest,
    ingestPayment,
    reconcileTenantAnalytics,
    replayProjections,
    acquireAnalyticsLock,
    releaseAnalyticsLock,
    isTenantLocked
};
