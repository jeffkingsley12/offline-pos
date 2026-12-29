const { getMasterDb } = require('../lib/masterDb');
const { nanoid } = require('nanoid');

/**
 * Write Contract Layer
 * 
 * Centralized execution wrapper for ALL mutations.
 * Guarantees:
 * - Billing status validation (no suspended/expired tenants)
 * - Plan limits enforcement (prevents overflow)
 * - Audit logging (who did what)
 * - Consistent error handling
 * 
 * Usage:
 *   await executeWrite({
 *     req,
 *     action: { type: 'CREATE_PRODUCT', entityId: productId },
 *     handler: async (req) => { // actual write logic }
 *   });
 */

// Action types that bypass billing limits (sales must work even if suspended)
const ESSENTIAL_ACTIONS = new Set([
    'CREATE_SALE',
    'UPDATE_SALE',
    'SYNC_SALES'
]);

// Actions that respect plan limits
const LIMITED_ACTIONS = {
    CREATE_PRODUCT: { entity: 'product', limitKey: 'max_products' },
    CREATE_USER: { entity: 'user', limitKey: 'max_users' },
    CREATE_BRANCH: { entity: 'branch', limitKey: 'max_branches' }
};

// FIX: Explicit allowlist of entity types whose operations are always permitted
// regardless of subscription state.  The previous reconcileSyncAction used
// `actionType.includes('sale')` which is a substring check that also matches
// unintended strings (e.g. "wholesale", "resale", "presale").
const ESSENTIAL_ENTITY_TYPES = new Set(['sale', 'payment']);

/**
 * Execute a write operation with full contract enforcement
 */
async function executeWrite({ req, action, handler }) {
    const tenantId = req.user?.tenantId;
    const subscription = req.subscription;
    const planConfig = req.planConfig;
    const tenantDb = req.db;
    const masterDb = getMasterDb();
    
    // 1. Validate tenant not suspended (even for essential actions)
    const retentionRecord = masterDb.prepare(`
        SELECT deleted_at FROM tenant_data_retention WHERE tenant_id = ?
    `).get(tenantId);
    
    if (retentionRecord) {
        return {
            success: false,
            error: 'ACCOUNT_SUSPENDED',
            message: 'Account is suspended',
            suspended_at: retentionRecord.deleted_at,
            mode: 'blocked'
        };
    }
    
    // 2. Determine execution mode based on subscription status
    const isEssential = ESSENTIAL_ACTIONS.has(action.type);
    const isExpired = subscription && isSubscriptionExpired(subscription);
    
    if (isExpired && !isEssential) {
        return {
            success: false,
            error: 'SUBSCRIPTION_EXPIRED',
            message: 'Subscription has expired. Essential operations only.',
            action: 'payment_required',
            mode: 'restricted'
        };
    }
    
    // 3. Check plan limits (server-side enforcement)
    const limitConfig = LIMITED_ACTIONS[action.type];
    if (limitConfig && planConfig) {
        const limit = planConfig[limitConfig.limitKey];
        if (limit) {
            const currentCount = tenantDb.prepare(`
                SELECT COUNT(*) as count FROM ${limitConfig.entity}s WHERE deleted_at IS NULL
            `).get();
            
            if (currentCount.count >= limit) {
                return {
                    success: false,
                    error: 'PLAN_LIMIT_EXCEEDED',
                    message: `Maximum ${limit} ${limitConfig.entity}s reached on current plan`,
                    current: currentCount.count,
                    limit: limit,
                    upgrade_url: '/billing/upgrade',
                    mode: 'blocked'
                };
            }
        }
    }
    
    // 4. Execute the actual write
    try {
        const result = await handler(req);
        
        // 5. Log audit record ONLY on success
        const auditId = nanoid();
        const now = new Date().toISOString();
        
        try {
            tenantDb.prepare(`
                INSERT INTO audit_logs (id, user_id, action, entity_type, entity_id, ip_address, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
            `).run(
                auditId,
                req.user.userId,
                action.type,
                action.entityType || null,
                action.entityId || null,
                req.ip || null,
                now
            );
        } catch (auditErr) {
            console.error('Audit log failed:', auditErr);
        }

        return {
            success: true,
            data: result,
            mode: isExpired ? 'restricted' : 'normal',
            warning: isExpired ? 'Subscription expired - renewal required' : null
        };
    } catch (err) {
        console.error(`Write contract failed for ${action.type}:`, err);
        return {
            success: false,
            error: 'WRITE_FAILED',
            // FIX: Do not expose raw err.message to callers - it may contain
            // internal table names, file paths, or constraint details.  Log the
            // full error above and return a generic message to the client.
            message: 'Write operation failed',
            code: err.code || 'UNKNOWN_ERROR',
            mode: 'error'
        };
    }
}

/**
 * Check if subscription is expired (real-time)
 */
function isSubscriptionExpired(subscription) {
    if (subscription.status === 'canceled') return true;
    if (subscription.status === 'past_due') return true;
    if (subscription.status === 'suspended') return true;
    
    if (subscription.status === 'trialing' && subscription.trial_end) {
        return new Date(subscription.trial_end).getTime() < Date.now();
    }
    
    if (subscription.status === 'active' && subscription.current_period_end) {
        return new Date(subscription.current_period_end).getTime() < Date.now();
    }
    
    return false;
}

/**
 * Sync reconciliation policy for suspended/expired tenants
 * 
 * This defines what happens when offline sync resumes for a suspended tenant.
 * 
 * Policy (chosen for POS market):
 * - SALES: Always accept (business must continue)
 * - PRODUCT/INVENTORY: Reject if limit exceeded
 * - CONFIG CHANGES: Reject if subscription expired
 */
function reconcileSyncAction(tenantStatus, actionType, entityCount, planLimit) {
    // FIX: Use explicit Set membership check instead of `actionType.includes('sale')`
    // or `actionType.includes('payment')`.  The substring check is too broad:
    // 'wholesale', 'resale', and 'presale' all matched `includes('sale')`, causing
    // non-essential operations to bypass billing restrictions.
    const normalizedAction = actionType.toLowerCase();
    const isEssential = normalizedAction === 'sale' ||
                        normalizedAction === 'payment' ||
                        normalizedAction === 'create_sale' ||
                        normalizedAction === 'update_sale' ||
                        normalizedAction === 'create_payment';

    if (isEssential) {
        return { 
            allowed: true, 
            mode: tenantStatus === 'suspended' ? 'restricted' : 'normal',
            note: tenantStatus === 'suspended' ? 'Sales accepted in restricted mode' : null
        };
    }
    
    // If suspended, block non-essential mutations
    if (tenantStatus === 'suspended') {
        return {
            allowed: false,
            mode: 'blocked',
            error: 'ACCOUNT_SUSPENDED',
            action: 'contact_support'
        };
    }
    
    // If expired, only allow sales
    if (tenantStatus === 'expired') {
        return {
            allowed: false,
            mode: 'restricted',
            error: 'SUBSCRIPTION_EXPIRED',
            action: 'payment_required'
        };
    }
    
    // Check limits for creation actions
    const isCreate = normalizedAction === 'create' ||
                     normalizedAction === 'insert' ||
                     normalizedAction.startsWith('create_');
    if (isCreate) {
        if (entityCount >= planLimit) {
            return {
                allowed: false,
                mode: 'blocked',
                error: 'PLAN_LIMIT_EXCEEDED',
                current: entityCount,
                limit: planLimit,
                action: 'upgrade_required'
            };
        }
    }
    
    return { allowed: true, mode: 'normal' };
}

/**
 * Middleware version for Express routes
 * Wraps route handler with write contract
 */
function withWriteContract(actionType) {
    return (handler) => {
        return async (req, res, next) => {
            const result = await executeWrite({
                req,
                action: { type: actionType },
                handler: async (req) => {
                    // We don't call the actual handler here with the real 'res'
                    // instead we let executeWrite handle the logic.
                    // But 'handler' is an Express route handler (req, res, next).
                    // To keep it compatible, we provide a mock response that captures data.
                    let capturedData = null;
                    let capturedStatus = 200;

                    const mockRes = {
                        status: (code) => {
                            capturedStatus = code;
                            return mockRes;
                        },
                        json: (data) => {
                            capturedData = data;
                            return mockRes;
                        },
                        send: (data) => {
                            capturedData = data;
                            return mockRes;
                        },
                        headersSent: false
                    };

                    await Promise.resolve(handler(req, mockRes, next));
                    
                    return { data: capturedData, status: capturedStatus };
                }
            });
            
            if (!result.success) {
                const statusCode = result.error === 'PLAN_LIMIT_EXCEEDED' ? 403 :
                                  result.error === 'SUBSCRIPTION_EXPIRED' ? 402 :
                                  result.error === 'ACCOUNT_SUSPENDED' ? 403 : 500;
                
                return res.status(statusCode).json({
                    error: result.error,
                    message: result.message,
                    mode: result.mode,
                    ...(result.upgrade_url && { upgrade_url: result.upgrade_url })
                });
            }
            
            // Success - send the captured data with the captured status
            const { data, status } = result.data;
            res.status(status).json(data || { success: true });
        };
    };
}

module.exports = {
    executeWrite,
    withWriteContract,
    reconcileSyncAction,
    isSubscriptionExpired,
    ESSENTIAL_ACTIONS,
    LIMITED_ACTIONS
};
