/**
 * Dirty Window Reconciler
 * 
 * Background job that recomputes projections for dates that received
 * late-arriving events (events ingested >5 min after their occurred_at time).
 * 
 * This ensures eventual consistency between the event log and projections
 * without blocking real-time ingestion.
 */

const { getAnalyticsDb } = require('../lib/analyticsDb');

const RECONCILE_INTERVAL_MS = 30000; // 30 seconds
const BATCH_SIZE = 50;

let reconcilerTimeout = null;
let isRunning = false;

/**
 * Start the background reconciler
 */
function startDirtyWindowReconciler() {
    console.log('🧹 Dirty window reconciler started');
    scheduleReconciler();
}

/**
 * Stop the background reconciler
 */
function stopDirtyWindowReconciler() {
    if (reconcilerTimeout) {
        clearTimeout(reconcilerTimeout);
        reconcilerTimeout = null;
    }
}

function scheduleReconciler() {
    reconcilerTimeout = setTimeout(async () => {
        if (isRunning) {
            scheduleReconciler();
            return;
        }
        
        isRunning = true;
        try {
            await reconcileDirtyWindows();
        } catch (err) {
            console.error('❌ Dirty window reconciler error:', err);
        } finally {
            isRunning = false;
            scheduleReconciler();
        }
    }, RECONCILE_INTERVAL_MS);
}

/**
 * Recompute projections for dirty date windows
 */
async function reconcileDirtyWindows() {
    const db = getAnalyticsDb();
    
    // Get oldest dirty windows (prioritize stalest)
    const dirtyWindows = db.prepare(`
        SELECT tenant_id, date, detected_at
        FROM projection_dirty_ranges
        ORDER BY detected_at ASC
        LIMIT ?
    `).all(BATCH_SIZE);
    
    if (dirtyWindows.length === 0) {
        return;
    }
    
    console.log(`🔄 Reconciling ${dirtyWindows.length} dirty windows...`);
    
    for (const window of dirtyWindows) {
        try {
            await recomputeDate(db, window.tenant_id, window.date);
            
            // Remove from dirty list after successful recompute
            db.prepare(`
                DELETE FROM projection_dirty_ranges
                WHERE tenant_id = ? AND date = ?
            `).run(window.tenant_id, window.date);
            
            console.log(`✅ Reconciled ${window.tenant_id}:${window.date}`);
        } catch (err) {
            console.error(`❌ Failed to reconcile ${window.tenant_id}:${window.date}:`, err);
            // Don't remove - will be retried on next cycle
        }
    }
}

/**
 * Recompute projections for a specific tenant+date from event log
 * This is more accurate than incrementally updating because it handles:
 * - Multiple events for same entity
 * - Out-of-order arrival
 * - Corrections/refunds
 */
async function recomputeDate(db, tenantId, date) {
    // 1. Get all events for this tenant+date from event log
    const events = db.prepare(`
        SELECT payload FROM analytics_event_log
        WHERE tenant_id = ? 
          AND occurred_at >= ? 
          AND occurred_at < date(?, '+1 day')
        ORDER BY sequence ASC
    `).all(tenantId, date, date);
    
    // 2. Aggregate fresh from events (source of truth)
    let totalSales = 0;
    let totalCost = 0;
    let orderCount = 0;
    const productMap = new Map();
    
    for (const row of events) {
        const payload = JSON.parse(row.payload);
        
        // Aggregate daily totals
        totalSales += payload.total_amount ?? 0;
        totalCost += payload.total_cost ?? 0;
        orderCount += payload.order_count ?? 0;
        
        // Aggregate per-product
        if (Array.isArray(payload.items)) {
            for (const item of payload.items) {
                const key = item.product_id;
                const existing = productMap.get(key) || {
                    product_id: item.product_id,
                    product_name: item.product_name || item.name || 'Unknown',
                    total_sold: 0,
                    total_revenue: 0,
                    total_cost: 0,
                    total_profit: 0
                };
                
                const itemRevenue = item.revenue ?? ((item.unit_price ?? 0) * (item.quantity ?? 0));
                const itemCost = item.cost ?? ((item.unit_cost ?? 0) * (item.quantity ?? 0));
                
                existing.total_sold += item.quantity ?? 0;
                existing.total_revenue += itemRevenue;
                existing.total_cost += itemCost;
                existing.total_profit += itemRevenue - itemCost;
                
                productMap.set(key, existing);
            }
        }
    }
    
    const totalProfit = totalSales - totalCost;
    
    // 3. Transactional update: replace projection values
    const tx = db.transaction(() => {
        // Update daily_sales with recomputed values
        db.prepare(`
            INSERT INTO daily_sales (tenant_id, date, total_sales, total_cost, total_profit, order_count)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(tenant_id, date) DO UPDATE SET
                total_sales = excluded.total_sales,
                total_cost = excluded.total_cost,
                total_profit = excluded.total_profit,
                order_count = excluded.order_count
        `).run(tenantId, date, totalSales, totalCost, totalProfit, orderCount);

        // Note: Product-level reconciliation is more complex
        // For now, we trust the signed-value upserts to be correct
        // Full product reconciliation would require rebuilding product_sales entirely
    });
    
    tx();
}

module.exports = {
    startDirtyWindowReconciler,
    stopDirtyWindowReconciler,
    reconcileDirtyWindows
};