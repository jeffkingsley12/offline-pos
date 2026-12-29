const { getMasterDb } = require('../lib/masterDb');
const fs = require('fs');
const { nanoid } = require('nanoid');
const notificationService = require('./notificationService');
const { closeTenantDb } = require('../lib/dbPool');

/**
 * Billing Cron Service
 * Handles automated billing lifecycle tasks:
 * - Expire trials past trial_end date
 * - Suspend tenants with past_due subscriptions
 * - Cleanup canceled tenants after grace period
 */

const GRACE_PERIOD_DAYS = 7; // Days after cancel before data deletion

/**
 * Check and expire trials that have passed trial_end date
 * Updates status from 'trialing' to 'canceled'
 */
function expireTrials() {
    const masterDb = getMasterDb();
    const now = new Date().toISOString();
    
    const expiredTrials = masterDb.prepare(`
        SELECT id, tenant_id, trial_end 
        FROM subscriptions 
        WHERE status = 'trialing' 
        AND trial_end < ?
    `).all(now);
    
    if (expiredTrials.length === 0) return 0;
    
    const stmt = masterDb.prepare(`
        UPDATE subscriptions 
        SET status = 'canceled', updated_at = ?
        WHERE id = ?
    `);
    
    const expiredCount = expiredTrials.length;
    for (const sub of expiredTrials) {
        stmt.run(now, sub.id);
        console.log(`🚫 Trial expired: ${sub.tenant_id} (trial ended ${sub.trial_end})`);
    }
    
    console.log(`✅ Expired ${expiredCount} trials`);
    return expiredCount;
}

/**
 * Auto-suspend tenants that are past due for too long
 * After 30 days past_due, mark as suspended (data preserved)
 */
function suspendOverdue() {
    const masterDb = getMasterDb();
    const now = new Date().toISOString();
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    
    // Get subscriptions that have been past_due for > 30 days
    // Uses became_past_due_at (set once when status changes) instead of updated_at
    // Falls back to updated_at if became_past_due_at is NULL (backward compatibility)
    const overdue = masterDb.prepare(`
        SELECT s.id, s.tenant_id, COALESCE(s.became_past_due_at, s.updated_at) as past_due_since
        FROM subscriptions s
        WHERE s.status = 'past_due'
        AND COALESCE(s.became_past_due_at, s.updated_at) < ?
    `).all(thirtyDaysAgo);
    
    if (overdue.length === 0) return 0;
    
    const stmt = masterDb.prepare(`
        UPDATE subscriptions 
        SET status = 'suspended', updated_at = ?
        WHERE id = ?
    `);
    
    for (const sub of overdue) {
        stmt.run(now, sub.id);
        console.log(`🔒 Suspended tenant: ${sub.tenant_id} (past due since ${sub.past_due_since})`);
    }
    
    console.log(`✅ Suspended ${overdue.length} overdue tenants`);
    return overdue.length;
}

/**
 * Soft delete tenant - archive data, block access, preserve for retention period
 * Hard deletion only happens after data_retention_until date
 */
async function softDeleteTenant(masterDb, tenantId, reason = 'subscription_canceled') {
    const now = new Date().toISOString();
    const retentionDays = 90; // 90-day retention for legal/audit purposes
    const retentionUntil = new Date(Date.now() + retentionDays * 24 * 60 * 60 * 1000).toISOString();
    
    // Archive tenant database path
    const tenant = masterDb.prepare('SELECT db_path FROM tenants WHERE id = ?').get(tenantId);
    const archivedPath = tenant?.db_path ? `${tenant.db_path}.archived.${Date.now()}` : null;
    
    // Create data retention record
    masterDb.prepare(`
        INSERT INTO tenant_data_retention (tenant_id, deleted_at, data_retention_until, deletion_reason, archived_db_path, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(tenant_id) DO UPDATE SET
            deleted_at = excluded.deleted_at,
            data_retention_until = excluded.data_retention_until,
            deletion_reason = excluded.deletion_reason,
            archived_db_path = excluded.archived_db_path
    `).run(tenantId, now, retentionUntil, reason, archivedPath, now);
    
    // Close DB connection before archiving (prevents corruption)
    closeTenantDb(tenantId);
    
    // Archive database file if it exists
    if (tenant?.db_path && fs.existsSync(tenant.db_path)) {
        try {
            fs.renameSync(tenant.db_path, archivedPath);
            console.log(`📦 Archived tenant DB: ${tenantId} → ${archivedPath}`);
        } catch (err) {
            console.error(`⚠️ Failed to archive DB for ${tenantId}:`, err);
        }
    }
    
    return { archived_path: archivedPath, retention_until: retentionUntil };
}

/**
 * Hard delete tenant after retention period expires
 * This permanently removes all data
 */
async function hardDeleteTenant(masterDb, tenantId) {
    const retention = masterDb.prepare('SELECT archived_db_path FROM tenant_data_retention WHERE tenant_id = ?').get(tenantId);
    
    // Delete archived DB file first (before DB records)
    // This ensures we don't leave orphaned files if the DB transaction fails
    if (retention?.archived_db_path && fs.existsSync(retention.archived_db_path)) {
        try {
            fs.unlinkSync(retention.archived_db_path);
        } catch (err) {
            console.error(`⚠️ Failed to delete archived DB for ${tenantId}:`, err);
            throw err; // Abort if we can't delete the file
        }
    }
    
    // Clean up related records in a single transaction
    // If this fails, the archived file is already deleted but master DB records remain
    // This is recoverable - manual cleanup can remove the orphaned master records
    try {
        masterDb.transaction(() => {
            masterDb.prepare('DELETE FROM subscriptions WHERE tenant_id = ?').run(tenantId);
            masterDb.prepare('DELETE FROM users WHERE tenant_id = ?').run(tenantId);
            masterDb.prepare('DELETE FROM payments WHERE tenant_id = ?').run(tenantId);
            masterDb.prepare('DELETE FROM usage_metrics WHERE tenant_id = ?').run(tenantId);
            masterDb.prepare('DELETE FROM sync_health WHERE tenant_id = ?').run(tenantId);
            masterDb.prepare('DELETE FROM tenant_data_retention WHERE tenant_id = ?').run(tenantId);
            masterDb.prepare('DELETE FROM tenants WHERE id = ?').run(tenantId);
        })();
    } catch (err) {
        console.error(`🚨 CRITICAL: Failed to delete master DB records for ${tenantId} after file deletion. Manual cleanup required.`, err);
        throw err;
    }
    
    console.log(`🗑️ Hard deleted tenant: ${tenantId}`);
}

/**
 * Cleanup canceled tenants after grace period
 * Uses soft delete first, hard delete only after retention period
 */
async function cleanupCanceledTenants() {
    const masterDb = getMasterDb();
    const now = new Date().toISOString();
    const gracePeriodAgo = new Date(Date.now() - GRACE_PERIOD_DAYS * 24 * 60 * 60 * 1000).toISOString();
    
    // Get canceled subscriptions past grace period that haven't been soft-deleted
    const toSoftDelete = masterDb.prepare(`
        SELECT s.id, s.tenant_id, s.updated_at
        FROM subscriptions s
        LEFT JOIN tenant_data_retention tdr ON s.tenant_id = tdr.tenant_id
        WHERE s.status = 'canceled'
        AND s.updated_at < ?
        AND tdr.tenant_id IS NULL
        AND NOT EXISTS (
            SELECT 1 FROM subscriptions s2 
            WHERE s2.tenant_id = s.tenant_id 
            AND s2.status IN ('active', 'trialing')
        )
    `).all(gracePeriodAgo);
    
    let softDeleted = 0;
    for (const sub of toSoftDelete) {
        try {
            await softDeleteTenant(masterDb, sub.tenant_id, 'subscription_canceled');
            console.log(`🚫 Soft deleted tenant: ${sub.tenant_id} (canceled on ${sub.updated_at})`);
            softDeleted++;
        } catch (err) {
            console.error(`❌ Failed to soft delete tenant ${sub.tenant_id}:`, err);
        }
    }
    
    // Hard delete tenants whose retention period has expired
    const toHardDelete = masterDb.prepare(`
        SELECT tenant_id FROM tenant_data_retention
        WHERE data_retention_until < ?
    `).all(now);
    
    let hardDeleted = 0;
    for (const record of toHardDelete) {
        try {
            await hardDeleteTenant(masterDb, record.tenant_id);
            hardDeleted++;
        } catch (err) {
            console.error(`❌ Failed to hard delete tenant ${record.tenant_id}:`, err);
        }
    }
    
    console.log(`✅ Cleanup complete: ${softDeleted} soft-deleted, ${hardDeleted} hard-deleted`);
    return { soft_deleted: softDeleted, hard_deleted: hardDeleted };
}

/**
 * Send warning notifications to expiring trials
 */
async function notifyExpiringTrials() {
    const masterDb = getMasterDb();
    const threeDaysFromNow = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
    const tomorrow = new Date(Date.now() + 1 * 24 * 60 * 60 * 1000).toISOString();
    
    // Trials expiring in 3 days or 1 day
    const expiringSoon = masterDb.prepare(`
        SELECT s.id, s.tenant_id, s.trial_end, t.name as tenant_name, u.email, u.phone
        FROM subscriptions s
        JOIN tenants t ON s.tenant_id = t.id
        JOIN users u ON u.tenant_id = t.id AND u.role = 'owner'
        WHERE s.status = 'trialing'
        AND (
            (s.trial_end BETWEEN ? AND ? AND s.trial_warning_3d_sent = 0) -- 3 days warning
            OR (s.trial_end BETWEEN ? AND ? AND s.trial_warning_1d_sent = 0) -- 1 day warning
        )
    `).all(
        new Date().toISOString(), threeDaysFromNow,
        new Date(Date.now() + 23 * 60 * 60 * 1000).toISOString(), tomorrow
    );
    
    let warningsSent = 0;
    const markWarning = masterDb.prepare(`
        UPDATE subscriptions SET trial_warning_3d_sent = ?, trial_warning_1d_sent = ?, updated_at = ?
        WHERE id = ?
    `);
    for (const tenant of expiringSoon) {
        const daysLeft = Math.ceil((new Date(tenant.trial_end) - new Date()) / (1000 * 60 * 60 * 24));
        const success = await notificationService.sendTrialExpiryWarning(tenant.tenant_id, daysLeft);
        if (success) {
            warningsSent++;
            // Mark warning as sent so it's not resent on subsequent cron runs
            const is3Day = daysLeft >= 3;
            markWarning.run(
                is3Day ? 1 : 0,
                is3Day ? 0 : 1,
                new Date().toISOString(),
                tenant.id
            );
        }
        console.log(`📧 Trial expiry warning sent to ${tenant.email}: ${daysLeft} days left`);
    }
    
    return warningsSent;
}

/**
 * Auto-expire marketplace orders past their 24h SLA
 * Prevents retailer capital being locked in pending orders indefinitely
 */
async function expireMarketplaceOrders() {
    const masterDb = getMasterDb();
    const now = new Date().toISOString();
    
    // Find pending orders that have expired
    const expiredOrders = masterDb.prepare(`
        SELECT id, retailer_tenant_id, supplier_tenant_id, supplier_id, total_amount, expires_at
        FROM marketplace_orders
        WHERE status = 'pending' AND expires_at < ?
    `).all(now);
    
    if (expiredOrders.length === 0) return 0;
    
    let expiredCount = 0;
    
    for (const order of expiredOrders) {
        // Use transaction to ensure atomic stock release
        masterDb.transaction(() => {
            // Update order status
            masterDb.prepare(`
                UPDATE marketplace_orders
                SET status = 'expired', updated_at = ?
                WHERE id = ?
            `).run(now, order.id);
            
            // RELEASE RESERVED STOCK - order expired, make available again
            const items = masterDb.prepare(`
                SELECT * FROM marketplace_order_items WHERE order_id = ?
            `).all(order.id);
            
            for (const item of items) {
                const listing = masterDb.prepare(`
                    SELECT l.* FROM marketplace_listings l
                    WHERE l.product_id = ? AND l.supplier_id = ?
                `).get(item.product_id, order.supplier_id);
                
                if (listing) {
                    masterDb.prepare(`
                        UPDATE marketplace_listings
                        SET stock_reserved = MAX(0, stock_reserved - ?),
                            stock_available = stock_available + ?,
                            updated_at = ?
                        WHERE id = ?
                    `).run(item.quantity_ordered, item.quantity_ordered, now, listing.id);
                }
            }
            
            // Create sync event to notify retailer
            masterDb.prepare(`
                INSERT INTO marketplace_sync_events (
                    id, event_type, target_tenant_id, source_order_id, payload, status, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?)
            `).run(
                nanoid(),
                'ORDER_EXPIRED',
                order.retailer_tenant_id,
                order.id,
                JSON.stringify({
                    order_id: order.id,
                    expired_at: now,
                    message: 'Order expired after 24 hours without supplier response',
                    total_amount: order.total_amount
                }),
                'pending',
                now
            );
        })();
        
        expiredCount++;
        console.log(`⏰ Marketplace order expired (stock released): ${order.id} (${order.total_amount} UGX)`);
    }
    
    console.log(`✅ Expired ${expiredCount} marketplace orders with stock released`);
    return expiredCount;
}

/**
 * Main cron job runner
 * Should be called by a scheduler (node-cron, system cron, etc.)
 */
async function runBillingCron() {
    console.log('\n⏰ Running billing cron job...');
    const startTime = Date.now();
    
    const results = {
        trials_expired: expireTrials(),
        tenants_suspended: suspendOverdue(),
        warnings_sent: await notifyExpiringTrials(),
        marketplace_expired: 0,
        cleanup: { deleted: 0, errors: 0 }
    };
    
    // Marketplace order expiry
    results.marketplace_expired = await expireMarketplaceOrders();
    
    // Cleanup is async, so handle separately
    const cleanup = await cleanupCanceledTenants();
    results.cleanup = cleanup;
    
    const duration = Date.now() - startTime;
    console.log(`✅ Billing cron complete in ${duration}ms`, results);
    
    return results;
}

let billingCronTimeout = null;
let isBillingCronRunning = false;

/**
 * Start the billing cron scheduler
 * Runs every hour by default
 * Uses recursive setTimeout to prevent overlapping cycles
 */
function startBillingCron(intervalMinutes = 60) {
    const interval = intervalMinutes * 60 * 1000;
    
    async function scheduleNext() {
        if (isBillingCronRunning) {
            console.log('⏰ Previous billing cron still running, skipping this cycle');
            billingCronTimeout = setTimeout(scheduleNext, interval);
            return;
        }
        
        isBillingCronRunning = true;
        try {
            await runBillingCron();
        } catch (err) {
            console.error('Billing cron error:', err);
        } finally {
            isBillingCronRunning = false;
            billingCronTimeout = setTimeout(scheduleNext, interval);
        }
    }
    
    // Run immediately on startup
    scheduleNext();
    
    console.log(`⏰ Billing cron scheduled every ${intervalMinutes} minutes`);
}

/**
 * Stop the billing cron scheduler
 */
function stopBillingCron() {
    if (billingCronTimeout) {
        clearTimeout(billingCronTimeout);
        billingCronTimeout = null;
    }
}

module.exports = {
    runBillingCron,
    startBillingCron,
    stopBillingCron,
    expireTrials,
    suspendOverdue,
    cleanupCanceledTenants,
    notifyExpiringTrials,
    softDeleteTenant,
    expireMarketplaceOrders
};
