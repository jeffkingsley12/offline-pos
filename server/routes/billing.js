const express = require('express');
const router = express.Router();
const { nanoid } = require('nanoid');
const { getMasterDb } = require('../lib/masterDb');
const { getOrCreateTenantDb } = require('../lib/dbPool');
const { authMiddleware } = require('../middleware/auth');
const { checkTenantAccess, PLAN_CONFIG } = require('../middleware/billing');
const notificationService = require('../services/notificationService');
const paymentService = require('../services/paymentService');
const AppError = require('../lib/error/AppError');
const asyncHandler = require('../middleware/asyncHandler');

// Apply auth and billing middleware to all billing routes
router.use(authMiddleware);
router.use(checkTenantAccess);

/**
 * GET /billing/current
 * Get current subscription and plan details
 */
router.get('/current', asyncHandler(async (req, res) => {
    const subscription = req.subscription;
    const planConfig = req.planConfig;
    
    const today = new Date().toISOString().split('T')[0];
    const masterDb = getMasterDb();
    
    // Get today's usage
    const usage = masterDb.prepare(`
        SELECT api_calls, storage_mb FROM usage_metrics 
        WHERE tenant_id = ? AND date = ?
    `).get(req.user.tenantId, today);
    
    res.json({
        subscription: {
            id: subscription.id,
            plan: subscription.plan,
            status: subscription.status,
            trial_end: subscription.trial_end,
            current_period_start: subscription.current_period_start,
            current_period_end: subscription.current_period_end
        },
        plan_config: planConfig,
        usage: {
            api_calls_today: usage?.api_calls || 0,
            storage_mb: usage?.storage_mb || 0,
            api_calls_remaining: planConfig.api_calls_per_day - (usage?.api_calls || 0)
        },
        available_plans: Object.keys(PLAN_CONFIG).map(plan => ({
            name: plan,
            ...PLAN_CONFIG[plan],
            price: getPlanPrice(plan), // Mock pricing
            is_current: plan === subscription.plan
        }))
    });
}));

/**
 * Check idempotency key for billing actions
 * Prevents duplicate operations on network retries
 */
function checkIdempotency(req, res, next) {
    const idempotencyKey = req.headers['idempotency-key'];
    if (!idempotencyKey) {
        return next(); // Allow non-idempotent requests (backward compat)
    }
    
    const masterDb = getMasterDb();
    const tenantId = req.user.tenantId;
    const endpoint = req.originalUrl || req.url;
    
    // Check if this key was already processed
    const existing = masterDb.prepare(`
        SELECT response_body FROM idempotency_keys
        WHERE key = ? AND tenant_id = ? AND endpoint = ?
    `).get(idempotencyKey, tenantId, endpoint);
    
    if (existing) {
        // Return cached response
        return res.status(200).json(JSON.parse(existing.response_body));
    }
    
    // Store key for later response caching
    req.idempotencyKey = idempotencyKey;
    next();
}

/**
 * Cache successful response for idempotency with retry logic
 * Prevents double-charge on SQLITE_BUSY errors
 */
function cacheIdempotencyResponse(req, res, responseBody) {
    if (!req.idempotencyKey) return;
    
    const masterDb = getMasterDb();
    let retries = 3;
    
    while (retries > 0) {
        try {
            masterDb.prepare(`
                INSERT INTO idempotency_keys (key, tenant_id, endpoint, response_body, created_at)
                VALUES (?, ?, ?, ?, ?)
            `).run(
                req.idempotencyKey,
                req.user.tenantId,
                req.originalUrl || req.url,
                JSON.stringify(responseBody),
                new Date().toISOString()
            );
            break; // Success, exit loop
        } catch (err) {
            if (err.code === 'SQLITE_BUSY' && retries > 1) {
                retries--;
                continue; // Retry on DB lock
            }
            // Log as critical; idempotency contract is broken
            console.error('CRITICAL: Failed to cache idempotency response. Future retries will not be idempotent.', err);
            break;
        }
    }
}

/**
 * POST /billing/upgrade
 * Upgrade/downgrade subscription plan
 */
router.post('/upgrade', checkIdempotency, asyncHandler(async (req, res) => {
    const { plan } = req.body;
    
    if (!plan || !PLAN_CONFIG[plan]) {
        throw new AppError('Invalid plan specified', 400, 'VALIDATION_ERROR');
    }
    
    const currentSub = req.subscription;
    const masterDb = getMasterDb();
    
    // Don't allow downgrades if it would violate limits
    if (shouldCheckLimits(plan, currentSub.plan)) {
        const currentUsage = await getCurrentUsage(req.user.tenantId);
        const newConfig = PLAN_CONFIG[plan];
        
        if (currentUsage.product_count > newConfig.max_products) {
            throw new AppError(
                'Cannot downgrade - too many products. Reduce products first.',
                400,
                'VALIDATION_ERROR'
            );
        }
        
        if (currentUsage.user_count > newConfig.max_users) {
            throw new AppError(
                'Cannot downgrade - too many users. Remove users first.',
                400,
                'VALIDATION_ERROR'
            );
        }
    }
    
    // Atomic transaction: cancel old + create new to prevent orphaned subscriptions
    const newSubId = nanoid();
    const now = new Date().toISOString();
    const periodEnd = new Date();
    periodEnd.setMonth(periodEnd.getMonth() + 1);
    
    const processUpgrade = masterDb.transaction((currentId, tenantId, planName, timeNow, timeEnd) => {
        // Cancel current subscription (soft delete)
        masterDb.prepare(`
            UPDATE subscriptions 
            SET status = 'canceled', updated_at = ?
            WHERE id = ?
        `).run(timeNow, currentId);
        
        // Create new subscription
        masterDb.prepare(`
            INSERT INTO subscriptions (id, tenant_id, plan, status, current_period_start, current_period_end, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(newSubId, tenantId, planName, 'active', timeNow, timeEnd, timeNow, timeNow);
    });
    
    processUpgrade(currentSub.id, req.user.tenantId, plan, now, periodEnd.toISOString());
    
    const response = {
        success: true,
        message: `Upgraded to ${plan} plan`,
        subscription: {
            id: newSubId,
            plan: plan,
            status: 'active',
            current_period_end: periodEnd.toISOString()
        },
        payment_required: {
            amount: getPlanPrice(plan),
            currency: 'UGX', // Uganda market
            due_date: periodEnd.toISOString(),
            payment_methods: ['mtn_mobile_money', 'airtel_money'] // Mock for now
        }
    };
    
    // Cache response for idempotency (so retries return same result)
    cacheIdempotencyResponse(req, res, response);
    
    res.json(response);
}));

/**
 * POST /billing/payment-method
 * Store/update payment method with actual provider integration
 */
router.post('/payment-method', asyncHandler(async (req, res) => {
    const { provider, phone_number, amount } = req.body;
    
    const validProviders = ['mtn_mobile_money', 'airtel_money'];
    if (!validProviders.includes(provider)) {
        throw new AppError('Invalid payment provider', 400, 'VALIDATION_ERROR');
    }

    if (!phone_number || typeof phone_number !== 'string') {
        throw new AppError('Valid phone number is required', 400, 'VALIDATION_ERROR');
    }

    // Validate amount if provided
    const paymentAmount = amount ? parseFloat(amount) : null;
    if (paymentAmount !== null && (isNaN(paymentAmount) || paymentAmount <= 0)) {
        throw new AppError('Valid payment amount is required', 400, 'VALIDATION_ERROR');
    }

    // Generate unique reference for this payment attempt
    const referenceId = `pos_${req.user.tenantId}_${Date.now()}`;
    
    let paymentResult;
    
    if (provider === 'mtn_mobile_money') {
        paymentResult = await paymentService.initiateMtnPayment(
            req.user.tenantId,
            paymentAmount || 0,
            phone_number,
            referenceId
        );
    } else if (provider === 'airtel_money') {
        paymentResult = await paymentService.initiateAirtelPayment(
            req.user.tenantId,
            paymentAmount || 0,
            phone_number,
            referenceId
        );
    }

    if (!paymentResult.success) {
        throw new AppError(
            paymentResult.error || 'Payment initiation failed',
            400,
            'PAYMENT_ERROR'
        );
    } else {

        // Store payment method reference (actual implementation would store provider credentials/token)
        // For now, we store that we've initiated a payment and have a reference
        res.json({
            success: true,
            payment_method: {
                provider,
                phone_number: maskPhoneNumber(phone_number),
                verified: false, // Will be verified after payment completion
                reference_id: referenceId,
                transaction_id: paymentResult.transactionId,
                checkout_url: paymentResult.checkoutUrl, // For Airtel redirect
                status: paymentResult.status
            },
            next_steps: provider === 'airtel_money' 
                ? 'Redirect user to checkout_url to complete payment'
                : 'User will receive SMS prompt to complete payment'
        });
    }
}));

/**
 * POST /billing/webhook/mtn
 * Handle MTN Mobile Money payment callbacks
 */
router.post('/webhook/mtn', express.json(), asyncHandler(async (req, res) => {
    try {
        const { transactionId, status, amount, currency, externalId, payer } = req.body;
        
        // Verify the transaction with MTN API
        const verification = await paymentService.verifyMtnPayment(transactionId);
        
        if (!verification.success) {
            console.error('MTN webhook verification failed:', verification.error);
            throw new AppError('Verification failed', 400, 'VALIDATION_ERROR');
        }
        
        // Find tenant by externalId (should contain tenant ID)
        const tenantId = externalId ? externalId.split('_')[1] : null;
        if (!tenantId) {
            console.error('Invalid externalId in MTN webhook:', externalId);
            throw new AppError('Invalid request', 400, 'VALIDATION_ERROR');
        }
        
        // Get master db to find subscription
        const masterDb = getMasterDb();
        const subscription = masterDb.prepare(`
            SELECT id FROM subscriptions 
            WHERE tenant_id = ? AND status IN ('active', 'trialing', 'past_due')
            ORDER BY updated_at DESC LIMIT 1
        `).get(tenantId);
        
        if (!subscription) {
            console.error('No active subscription found for tenant:', tenantId);
            throw new AppError('Subscription not found', 404, 'NOT_FOUND');
        }
        
        // Update payment status
        const paymentStatus = verification.status === 'success' ? 'success' : 'failed';
        await paymentService.storePaymentRecord({
            tenantId,
            subscriptionId: subscription.id,
            amount: parseInt(amount) || 0,
            currency: currency || 'UGX',
            status: paymentStatus,
            provider: 'mtn_mobile_money',
            providerReference: transactionId,
            metadata: { rawCallback: req.body }
        });
        
        if (paymentStatus === 'success') {
            // Update subscription status if needed
            const currentSub = masterDb.prepare(`
                SELECT * FROM subscriptions 
                WHERE tenant_id = ? AND status = 'past_due'
                ORDER BY updated_at DESC LIMIT 1
            `).get(tenantId);
            
            if (currentSub) {
                // Reactivate from past_due
                masterDb.prepare(`
                    UPDATE subscriptions 
                    SET status = 'active', updated_at = ?
                    WHERE id = ?
                `).run(new Date().toISOString(), currentSub.id);
                
                // Send payment success notification
                try {
                    await notificationService.sendPaymentSuccessNotification(
                        tenantId, 
                        parseInt(amount) || 0, 
                        transactionId
                    );
                } catch (notificationError) {
                    console.warn('Failed to send payment success notification:', notificationError);
                }
            }
        } else {
            // Payment failed
            try {
                await notificationService.sendPaymentFailedNotification(
                    tenantId, 
                    parseInt(amount) || 0, 
                    'Payment failed by provider'
                );
            } catch (notificationError) {
                console.warn('Failed to send payment failed notification:', notificationError);
            }
        }
        
        // Respond to MTN
        res.json({ 
            status: paymentStatus === 'success' ? 'successful' : 'failed',
            reason: paymentStatus === 'success' ? 'Payment completed' : 'Payment failed'
        });
    } catch (error) {
        console.error('MTN webhook error:', error);
        res.status(500).json({ error: 'Webhook processing failed' });
    }
}));

/**
 * POST /billing/webhook/airtel
 * Handle Airtel Money payment callbacks with server-to-server verification
 */
router.post('/webhook/airtel', express.json(), asyncHandler(async (req, res) => {
    try {
        const { transactionId, status, amount, currency, externalId } = req.body;
        
        // CRITICAL: Verify payment with Airtel server-to-server before trusting
        const verification = await paymentService.verifyAirtelPayment(transactionId);
        
        if (!verification.success) {
            console.error('Airtel webhook signature/verification failed:', verification.error);
            throw new AppError('Verification failed', 400, 'VALIDATION_ERROR');
        }
        
        // Use VERIFIED status from provider, not request body
        const paymentStatus = verification.status === 'success' ? 'success' : 'failed';
        
        // Find tenant by externalId
        const tenantId = externalId ? externalId.split('_')[1] : null;
        if (!tenantId) {
            console.error('Invalid externalId in Airtel webhook:', externalId);
            throw new AppError('Invalid request', 400, 'VALIDATION_ERROR');
        }
        
        // Get master db to find subscription
        const masterDb = getMasterDb();
        const subscription = masterDb.prepare(`
            SELECT id FROM subscriptions 
            WHERE tenant_id = ? AND status IN ('active', 'trialing', 'past_due')
            ORDER BY updated_at DESC LIMIT 1
        `).get(tenantId);
        
        if (!subscription) {
            console.error('No active subscription found for tenant:', tenantId);
            throw new AppError('Subscription not found', 404, 'NOT_FOUND');
        }
        
        await paymentService.storePaymentRecord({
            tenantId,
            subscriptionId: subscription.id,
            amount: parseInt(amount) || 0,
            currency: currency || 'UGX',
            status: paymentStatus,
            provider: 'airtel_money',
            providerReference: transactionId,
            metadata: { rawCallback: req.body }
        });
        
        if (paymentStatus === 'success') {
            // Update subscription status if needed
            const currentSub = masterDb.prepare(`
                SELECT * FROM subscriptions 
                WHERE tenant_id = ? AND status = 'past_due'
                ORDER BY updated_at DESC LIMIT 1
            `).get(tenantId);
            
            if (currentSub) {
                // Reactivate from past_due
                masterDb.prepare(`
                    UPDATE subscriptions 
                    SET status = 'active', updated_at = ?
                    WHERE id = ?
                `).run(new Date().toISOString(), currentSub.id);
                
                // Send payment success notification
                try {
                    await notificationService.sendPaymentSuccessNotification(
                        tenantId, 
                        parseInt(amount) || 0, 
                        transactionId
                    );
                } catch (notificationError) {
                    console.warn('Failed to send payment success notification:', notificationError);
                }
            }
        } else {
            // Payment failed
            try {
                await notificationService.sendPaymentFailedNotification(
                    tenantId, 
                    parseInt(amount) || 0, 
                    'Payment failed by provider'
                );
            } catch (notificationError) {
                console.warn('Failed to send payment failed notification:', notificationError);
            }
        }
        
        // Respond to Airtel
        res.json({ 
            status: paymentStatus,
            message: paymentStatus === 'success' ? 'Payment processed successfully' : 'Payment failed'
        });
    } catch (error) {
        console.error('Airtel webhook error:', error);
        res.status(500).json({ error: 'Webhook processing failed' });
    }
}));

/**
 * POST /billing/cancel
 * Cancel subscription at period end
 */
router.post('/cancel', asyncHandler(async (req, res) => {
    const subscription = req.subscription;
    const masterDb = getMasterDb();
    
    masterDb.prepare(`
        UPDATE subscriptions 
        SET status = 'canceled', updated_at = ?
        WHERE id = ?
    `).run(new Date().toISOString(), subscription.id);
    
    const response = {
        success: true,
        message: 'Subscription canceled. Access continues until period end.',
        access_until: subscription.current_period_end
    };
    
    // Send subscription cancellation notification (fire and forget, don't block response)
    try {
        await notificationService.sendSubscriptionCanceledNotification(req.user.tenantId, subscription.plan);
    } catch (notificationError) {
        console.warn('Failed to send subscription cancellation notification:', notificationError);
    }
    
    res.json(response);
}));

// Helper functions
function getPlanPrice(plan) {
    const prices = {
        basic: 25000,      // 25k UGX ~ $7/month
        pro: 75000,        // 75k UGX ~ $20/month
        enterprise: 250000 // 250k UGX ~ $67/month
    };
    return prices[plan] || 0;
}

function shouldCheckLimits(newPlan, currentPlan) {
    // Only check limits when downgrading
    const tiers = { basic: 1, pro: 2, enterprise: 3 };
    return tiers[newPlan] < tiers[currentPlan];
}

async function getCurrentUsage(tenantId) {
    const masterDb = getMasterDb();
    
    const userCount = masterDb.prepare(`
        SELECT COUNT(*) as count FROM users WHERE tenant_id = ?
    `).get(tenantId);
    
    // Query tenant database for actual product count
    let productCount = 0;
    try {
        const tenantDb = await getOrCreateTenantDb(tenantId);
        const productResult = tenantDb.prepare(`
            SELECT COUNT(*) as count FROM products WHERE deleted_at IS NULL
        `).get();
        productCount = productResult?.count || 0;
    } catch (error) {
        console.error(`Failed to query tenant DB for limits check [Tenant: ${tenantId}]:`, error);
        // Fail closed: Assign Infinity so downgrade is blocked if DB unreachable
        productCount = Infinity;
    }
    
    return {
        user_count: userCount?.count || 0,
        product_count: productCount
    };
}

function maskPhoneNumber(phone) {
    if (!phone) return null;
    return phone.slice(0, 4) + '****' + phone.slice(-3);
}

module.exports = router;
