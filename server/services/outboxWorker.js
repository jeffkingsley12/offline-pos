const { getMasterDb } = require('../lib/masterDb');
const { getOrCreateTenantDb } = require('../lib/dbPool');
const { ingest, isTenantLocked } = require('./analyticsService');
const { nanoid } = require('nanoid');

const POLL_INTERVAL = 10000; // 10 seconds
const MAX_ATTEMPTS = 5;
const CLAIM_TIMEOUT_MS = 60000; // 1 minute - stale claim timeout
const HEARTBEAT_INTERVAL_MS = 15000; // 15 seconds - extend active claims
const BATCH_SIZE = 100;

let isRunning = false;
let workerTimeout = null;
let heartbeatInterval = null;
const workerId = nanoid(); // Unique ID for this worker instance
// Per-tenant claim tracking: Map<tenantId, Set<eventId>>
const activeClaimsByTenant = new Map();
// Per-tenant DB handles for heartbeat: Map<tenantId, db>
const activeDbByTenant = new Map();

/**
 * Outbox Worker
 * Polls all tenant databases for unprocessed events and processes them.
 */
async function startOutboxWorker() {
    console.log('🚀 Outbox worker started');
    startHeartbeat();
    scheduleWorker();
}

function scheduleWorker() {
    workerTimeout = setTimeout(async () => {
        if (isRunning) {
            scheduleWorker();
            return;
        }
        isRunning = true;
        try {
            const masterDb = getMasterDb();
            if (!masterDb) {
                console.error('❌ Master DB is null, cannot process outbox');
                return;
            }
            const tenants = masterDb.prepare('SELECT id FROM tenants').all();

            for (const tenant of tenants) {
                await processTenantOutbox(tenant.id);
            }
        } catch (err) {
            console.error('❌ Outbox worker error:', err);
        } finally {
            isRunning = false;
            scheduleWorker();
        }
    }, POLL_INTERVAL);
}

function stopOutboxWorker() {
    if (workerTimeout) {
        clearTimeout(workerTimeout);
        workerTimeout = null;
    }
    stopHeartbeat();
}

/**
 * Process outbox events for a single tenant using claim-based locking
 * Prevents multiple workers from processing the same events
 */
async function processTenantOutbox(tenantId) {
    const db = await getOrCreateTenantDb(tenantId);
    if (!db) {
        console.error(`❌ Failed to get DB for tenant ${tenantId}, skipping`);
        return;
    }
    const now = new Date().toISOString();
    
    // 0. Skip if tenant is under replay/maintenance lock
    if (isTenantLocked(tenantId)) {
        console.log(`🔒 Tenant ${tenantId} is locked, skipping`);
        return;
    }
    
    // Always clean up stale claims first (don't skip if we have a backlog)
    cleanupStaleClaims(db, now);
    
    try {
        // 1. Claim a batch of unprocessed events atomically
        // This prevents other workers from grabbing these rows
        const claimed = claimEvents(db, now);
        
        if (claimed.length === 0) {
            return; // No events to process
        }
        
        // Track claims for heartbeat (per-tenant)
        const tenantClaims = new Set(claimed.map(e => e.id));
        activeClaimsByTenant.set(tenantId, tenantClaims);
        activeDbByTenant.set(tenantId, db);
        
        // 2. Process claimed events
        for (const event of claimed) {
            await processEvent(tenantId, db, event);
            tenantClaims.delete(event.id);
        }
        
        // 3. Handle permanently failed events (dead letter)
        markDeadLetters(db);

    } catch (err) {
        // Release only this tenant's claims on error
        releaseClaims(db, workerId);
        activeClaimsByTenant.delete(tenantId);
        activeDbByTenant.delete(tenantId);
        
        if (!err.message.includes('busy')) {
            console.error(`❌ Error processing outbox for tenant ${tenantId}:`, err);
        }
    } finally {
        // Clean up tracking for this tenant
        activeClaimsByTenant.delete(tenantId);
        activeDbByTenant.delete(tenantId);
    }
}

/**
 * Atomically claim unprocessed events for this worker
 */
function claimEvents(db, now) {
    const claimStmt = db.prepare(`
        UPDATE outbox_events
        SET processing = 1,
            claimed_at = ?,
            claim_id = ?
        WHERE id IN (
            SELECT id FROM outbox_events
            WHERE processing = 0
              AND processed = 0
              AND attempts < ?
            ORDER BY rowid ASC
            LIMIT ?
        )
        RETURNING *
    `);
    
    return claimStmt.all(now, workerId, MAX_ATTEMPTS, BATCH_SIZE);
}

/**
 * Release claims held by this worker (for error recovery)
 */
function releaseClaims(db, claimId) {
    db.prepare(`
        UPDATE outbox_events
        SET processing = 0,
            claimed_at = NULL,
            claim_id = NULL
        WHERE claim_id = ? AND processed = 0
    `).run(claimId);
}

/**
 * Clean up stale claims from crashed workers
 */
function cleanupStaleClaims(db, now) {
    if (!db) {
        console.error('❌ cleanupStaleClaims: db is null');
        return;
    }
    const staleThreshold = new Date(Date.now() - CLAIM_TIMEOUT_MS).toISOString();
    
    const result = db.prepare(`
        UPDATE outbox_events
        SET processing = 0,
            claimed_at = NULL,
            claim_id = NULL
        WHERE processing = 1 
          AND processed = 0
          AND claimed_at < ?
    `).run(staleThreshold);
    
    if (result.changes > 0) {
        console.log(`🧹 Cleaned up ${result.changes} stale claims`);
    }
}

/**
 * Heartbeat: Extend claims for events still being processed
 * Prevents long-running batches from being reclaimed
 */
function startHeartbeat() {
    if (heartbeatInterval) return;
    
    heartbeatInterval = setInterval(() => {
        if (activeClaimsByTenant.size === 0) return;
        
        const now = new Date().toISOString();
        
        for (const [tenantId, db] of activeDbByTenant) {
            const claims = activeClaimsByTenant.get(tenantId);
            if (!claims || claims.size === 0) continue;
            
            try {
                // Extend claimed_at for all active claims from this worker
                db.prepare(`
                    UPDATE outbox_events 
                    SET claimed_at = ?
                    WHERE claim_id = ? AND processed = 0
                `).run(now, workerId);
                
                console.log(`💓 Heartbeat: ${claims.size} claims extended for ${tenantId}`);
            } catch (err) {
                console.error(`❌ Heartbeat failed for ${tenantId}:`, err);
            }
        }
    }, HEARTBEAT_INTERVAL_MS);
}

function stopHeartbeat() {
    if (heartbeatInterval) {
        clearInterval(heartbeatInterval);
        heartbeatInterval = null;
    }
}

/**
 * Mark permanently failed events as dead letters
 */
function markDeadLetters(db) {
    db.prepare(`
        UPDATE outbox_events
        SET processed = 1,
            processing = 0,
            last_error = 'DEAD: exceeded max attempts (' || attempts || '/' || ? || ')',
            claimed_at = NULL,
            claim_id = NULL
        WHERE processed = 0 
          AND attempts >= ?
          AND processing = 0
    `).run(MAX_ATTEMPTS, MAX_ATTEMPTS);
}

/**
 * Process a single event using causal ingestion contract
 */
async function processEvent(tenantId, db, event) {
    let success = false;
    let errorMsg = null;

    try {
        // Parse payload with error boundary
        let payload;
        try {
            payload = JSON.parse(event.payload);
        } catch (parseErr) {
            throw new Error(`Invalid JSON payload: ${parseErr.message}`);
        }

        if (event.type === 'sale.created') {
            const { sale, items } = payload;

            if (!sale || !sale.id) {
                throw new Error('Payload missing sale.id');
            }
            if (!Array.isArray(items) || items.length === 0) {
                console.warn(`⚠️ Event ${event.id} has no items, skipping`);
                success = true;
            } else {
                // Convert to causal event format with signed values
                // All values are positive for created events
                const totalCost = items.reduce((sum, i) => sum + (i.unit_cost || 0) * i.quantity, 0);
                
                const result = ingest(tenantId, {
                    event_id: `outbox-${event.id}`,
                    event_type: 'sale.created',
                    entity_id: sale.id,
                    occurred_at: sale.created_at,
                    payload: {
                        total_amount: sale.total_amount,
                        total_cost: totalCost,
                        order_count: 1,
                        items: items.map(item => ({
                            product_id: item.product_id,
                            product_name: item.product_name || item.name,
                            quantity: item.quantity,  // Positive for created
                            unit_price: item.unit_price,
                            unit_cost: item.unit_cost,
                            revenue: (item.unit_price || 0) * item.quantity,
                            cost: (item.unit_cost || 0) * item.quantity
                        }))
                    }
                });
                
                // Deduplicated events are still successfully processed (idempotent)
                success = true;
            }
        } else if (event.type === 'sale.refunded' || event.type === 'sale.voided') {
            // Handle reversals with NEGATIVE signed values
            const { sale, items } = payload;
            
            if (!sale || !sale.id) {
                throw new Error('Payload missing sale.id for reversal');
            }
            
            const totalCost = items ? items.reduce((sum, i) => sum + (i.unit_cost || 0) * (i.quantity || 0), 0) : 0;
            
            // Use refund timestamp if available, not original sale date
            const refundTimestamp = payload.refunded_at || payload.voided_at || now;
            
            const result = ingest(tenantId, {
                event_id: `outbox-${event.id}`,
                event_type: event.type,  // 'sale.refunded' or 'sale.voided'
                entity_id: sale.id,
                occurred_at: refundTimestamp,
                payload: {
                    total_amount: -(sale.refund_amount || sale.total_amount || 0),  // NEGATIVE
                    total_cost: -totalCost,  // NEGATIVE
                    order_count: -1,  // NEGATIVE
                    items: (items || []).map(item => ({
                        product_id: item.product_id,
                        product_name: item.product_name || item.name,
                        quantity: -(item.quantity || 0),  // NEGATIVE
                        unit_price: item.unit_price,
                        unit_cost: item.unit_cost,
                        revenue: -((item.unit_price || 0) * (item.quantity || 0)),  // NEGATIVE
                        cost: -((item.unit_cost || 0) * (item.quantity || 0))  // NEGATIVE
                    }))
                }
            });
            
            success = true;
        } else {
            console.warn(`⚠️ Unknown event type: ${event.type} (id=${event.id})`);
            success = true; // Mark as processed to stop retrying unknown types
        }
    } catch (err) {
        console.error(`❌ Failed to process event ${event.id} (tenant=${tenantId}, attempt=${event.attempts + 1}/${MAX_ATTEMPTS}):`, err);
        errorMsg = err.message;
    }

    // Update event status (release claim and mark result)
    if (success) {
        db.prepare(`
            UPDATE outbox_events 
            SET processed = 1, 
                processing = 0,
                last_error = NULL,
                claimed_at = NULL,
                claim_id = NULL
            WHERE id = ?
        `).run(event.id);
    } else {
        db.prepare(`
            UPDATE outbox_events 
            SET attempts = attempts + 1, 
                last_error = ?,
                processed = 0,
                processing = 0,
                claimed_at = NULL,
                claim_id = NULL
            WHERE id = ?
        `).run(errorMsg, event.id);
    }
}

module.exports = { startOutboxWorker, stopOutboxWorker };
