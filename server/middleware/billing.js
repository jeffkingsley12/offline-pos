const { getMasterDb } = require('../lib/masterDb');
// const { isSubscriptionExpired } = require('./writeContract'); // ❌ unused

const TENANT_CACHE = new Map();
const CACHE_TTL_MS = 60000;
// FIX: Cap the in-memory cache to prevent unbounded growth in deployments with
// many tenants.  When the cap is reached, the oldest entry (insertion order) is
// evicted before the new one is inserted, approximating an LRU policy without
// the overhead of a full LRU implementation.
const TENANT_CACHE_MAX_SIZE = 1000;

const PLAN_CONFIG = {
    basic: {
        max_branches: 1,
        max_users: 3,
        max_products: 500,
        advanced_reports: false,
        bulk_import: false,
        api_calls_per_day: 1000,
        storage_mb: 100
    },
    pro: {
        max_branches: 3,
        max_users: 10,
        max_products: 5000,
        advanced_reports: true,
        bulk_import: true,
        api_calls_per_day: 10000,
        storage_mb: 500
    },
    enterprise: {
        max_branches: 10,
        max_users: 50,
        max_products: 50000,
        advanced_reports: true,
        bulk_import: true,
        api_calls_per_day: 100000,
        storage_mb: 2000
    }
};

function getLatestSubscription(tenantId) {
    try {
        const masterDb = getMasterDb();
        return masterDb.prepare(`
            SELECT * FROM subscriptions
            WHERE tenant_id = ?
            ORDER BY created_at DESC
            LIMIT 1
        `).get(tenantId);
    } catch (err) {
        console.error('❌ Failed to fetch subscription:', err);
        return null;
    }
}

// Backward compatibility alias
function getActiveSubscription(tenantId) {
    const sub = getLatestSubscription(tenantId);
    return sub && ['active', 'trialing'].includes(sub.status) ? sub : null;
}

function checkTenantAccess(req, res, next) {
    const tenantId = req.user?.tenantId;

    console.log('💰 [BILLING] checkTenantAccess called, tenantId:', tenantId);

    if (!tenantId) {
        console.log('💰 [BILLING] No tenantId, returning 401');
        return res.status(401).json({ error: 'Tenant context required' });
    }
    
    const cached = TENANT_CACHE.get(tenantId);
    if (cached && (Date.now() - cached.timestamp < CACHE_TTL_MS)) {
        if (cached.error) {
            return res.status(cached.statusCode).json(cached.error);
        }
        req.subscription = cached.subscription;
        req.planConfig = cached.planConfig;
        return next();
    }
    
    let masterDb;
    try {
        masterDb = getMasterDb();
    } catch (err) {
        console.error('❌ DB init failed:', err);
        return res.status(500).json({ error: 'Database unavailable' });
    }
    
    try {
        const retentionRecord = masterDb.prepare(`
            SELECT deleted_at, data_retention_until FROM tenant_data_retention 
            WHERE tenant_id = ?
        `).get(tenantId);
        
        if (retentionRecord) {
            const errorResponse = {
                error: 'Account suspended',
                code: 'ACCOUNT_SUSPENDED',
                suspended_at: retentionRecord.deleted_at,
                data_retention_until: retentionRecord.data_retention_until,
                action: 'contact_support'
            };
            setCacheEntry(tenantId, { timestamp: Date.now(), statusCode: 403, error: errorResponse });
            return res.status(403).json(errorResponse);
        }

        const subscription = getLatestSubscription(tenantId);
        
        if (!subscription) {
            const errorResponse = { 
                error: 'No active subscription',
                code: 'NO_SUBSCRIPTION',
                action: 'subscribe_required'
            };
            setCacheEntry(tenantId, { timestamp: Date.now(), statusCode: 403, error: errorResponse });
            return res.status(403).json(errorResponse);
        }

        // Safe date parsing
        const now = Date.now();

        if (subscription.status === 'past_due') {
            const errorResponse = { 
                error: 'Subscription payment overdue',
                code: 'PAST_DUE',
                action: 'payment_required',
                subscription_id: subscription.id
            };
            setCacheEntry(tenantId, { timestamp: Date.now(), statusCode: 402, error: errorResponse });
            return res.status(402).json(errorResponse);
        }

        if (subscription.status === 'canceled') {
            const errorResponse = { 
                error: 'Subscription canceled',
                code: 'CANCELED',
                action: 'resubscribe_required',
                subscription_id: subscription.id
            };
            setCacheEntry(tenantId, { timestamp: Date.now(), statusCode: 402, error: errorResponse });
            return res.status(402).json(errorResponse);
        }

        if (subscription.status === 'trialing' && subscription.trial_end) {
            const trialEnd = new Date(subscription.trial_end).getTime();
            if (!isNaN(trialEnd) && trialEnd < now) {
                const errorResponse = { 
                    error: 'Trial period expired',
                    code: 'TRIAL_EXPIRED',
                    action: 'upgrade_required',
                    subscription_id: subscription.id
                };
                setCacheEntry(tenantId, { timestamp: Date.now(), statusCode: 402, error: errorResponse });
                return res.status(402).json(errorResponse);
            }
        }

        if (subscription.status === 'active' && subscription.current_period_end) {
            const end = new Date(subscription.current_period_end).getTime();
            if (!isNaN(end) && end < now) {
                const errorResponse = { 
                    error: 'Subscription period expired',
                    code: 'PERIOD_EXPIRED',
                    action: 'payment_required',
                    subscription_id: subscription.id
                };
                setCacheEntry(tenantId, { timestamp: Date.now(), statusCode: 402, error: errorResponse });
                return res.status(402).json(errorResponse);
            }
        }

        const planConfig = PLAN_CONFIG[subscription.plan] || PLAN_CONFIG.basic;

        setCacheEntry(tenantId, { 
            timestamp: Date.now(), 
            subscription, 
            planConfig 
        });

        req.subscription = subscription;
        req.planConfig = planConfig;

        return next();

    } catch (err) {
        console.error('❌ Billing check failed:', err);
        return res.status(500).json({ error: 'Billing check failed' });
    }
}

/**
 * Bounded cache setter: evicts the oldest entry when the map is full.
 */
function setCacheEntry(tenantId, value) {
    if (!TENANT_CACHE.has(tenantId) && TENANT_CACHE.size >= TENANT_CACHE_MAX_SIZE) {
        // Map preserves insertion order; delete the first (oldest) key
        const firstKey = TENANT_CACHE.keys().next().value;
        TENANT_CACHE.delete(firstKey);
    }
    TENANT_CACHE.set(tenantId, value);
}

function requireFeature(feature) {
    return (req, res, next) => {
        const planConfig = req.planConfig;
        
        if (!planConfig) {
            return res.status(500).json({ 
                error: 'Plan configuration not loaded',
                code: 'PLAN_CONFIG_MISSING'
            });
        }
        
        if (feature.startsWith('max_')) {
            const limit = planConfig[feature];
            if (limit === undefined) {
                return res.status(403).json({
                    error: `Feature limit not defined: ${feature}`,
                    code: 'FEATURE_NOT_DEFINED',
                    upgrade_url: '/billing/upgrade'
                });
            }
            req.featureLimit = limit;
            return next();
        }
        
        if (!planConfig[feature]) {
            return res.status(403).json({
                error: 'Feature not available on your plan',
                code: 'FEATURE_NOT_AVAILABLE',
                current_plan: req.subscription?.plan,
                required_feature: feature,
                upgrade_url: '/billing/upgrade'
            });
        }
        
        return next();
    };
}

function trackApiUsage(req, res, next) {
    const tenantId = req.user?.tenantId;
    
    if (!tenantId) return next();
    
    const today = new Date().toISOString().split('T')[0];
    
    try {
        const masterDb = getMasterDb();
        masterDb.prepare(`
            INSERT INTO usage_metrics (tenant_id, date, api_calls)
            VALUES (?, ?, 1)
            ON CONFLICT(tenant_id, date) 
            DO UPDATE SET api_calls = api_calls + 1
        `).run(tenantId, today);
    } catch (err) {
        console.error('Failed to track API usage:', err);
    }
    
    return next();
}

function checkRateLimit(req, res, next) {
    const tenantId = req.user?.tenantId;
    const planConfig = req.planConfig;
    
    if (!tenantId || !planConfig) return next();
    
    try {
        const today = new Date().toISOString().split('T')[0];
        const masterDb = getMasterDb();

        const usage = masterDb.prepare(`
            SELECT api_calls FROM usage_metrics 
            WHERE tenant_id = ? AND date = ?
        `).get(tenantId, today);

        const dailyCalls = usage?.api_calls || 0;
        const limit = planConfig.api_calls_per_day;

        if (dailyCalls >= limit) {
            return res.status(429).json({
                error: 'Daily API limit exceeded',
                code: 'RATE_LIMIT_EXCEEDED',
                limit,
                used: dailyCalls,
                upgrade_url: '/billing/upgrade'
            });
        }

        req.apiUsage = { used: dailyCalls, limit };
        return next();

    } catch (err) {
        console.error('Rate limit check failed:', err);
        return next(); // fail open (important for availability)
    }
}

module.exports = {
    checkTenantAccess,
    requireFeature,
    trackApiUsage,
    checkRateLimit,
    PLAN_CONFIG,
    getActiveSubscription
};
