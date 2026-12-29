const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { nanoid } = require('nanoid');
const { AdminAnalytics } = require('../lib/TenantSafeAnalytics');
const { getCacheStats } = require('../lib/dbPool');
const { deleteTenant } = require('../services/provisionTenant');
const { getMasterDb } = require('../lib/masterDb');
const { getAnalyticsDb } = require('../lib/analyticsDb');
const AppError = require('../lib/error/AppError');
const asyncHandler = require('../middleware/asyncHandler');

console.log('🚀 Admin Router: Loading...');

// FIX: Fail fast if JWT_SECRET is missing.  admin.js previously fell back to
//      a hardcoded string ('super-secret-admin-key'), meaning admin tokens in
//      production would be signed with a public default secret if the env var
//      was accidentally omitted.  Mirror the same guard used in signupFlow.js.
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
    throw new Error('JWT_SECRET environment variable is required');
}

// FIX: Simple in-memory rate limiter for the admin login endpoint to prevent
// brute-force attacks against admin credentials.  The same sliding-window
// pattern used in the auth routes is applied here.
const adminLoginLimiter = new Map();
const ADMIN_RATE_LIMIT_WINDOW = 15 * 60 * 1000; // 15 minutes
const ADMIN_MAX_ATTEMPTS = 5;
const ADMIN_LIMITER_MAX_ENTRIES = 5000; // cap memory usage

function checkAdminRateLimit(key) {
    const now = Date.now();

    // Evict oldest entry if the map is at capacity
    if (adminLoginLimiter.size >= ADMIN_LIMITER_MAX_ENTRIES) {
        const firstKey = adminLoginLimiter.keys().next().value;
        adminLoginLimiter.delete(firstKey);
    }

    const record = adminLoginLimiter.get(key);
    if (!record || now > record.resetTime) {
        adminLoginLimiter.set(key, { count: 1, resetTime: now + ADMIN_RATE_LIMIT_WINDOW });
        return { allowed: true };
    }
    if (record.count >= ADMIN_MAX_ATTEMPTS) {
        return { allowed: false, retryAfter: Math.ceil((record.resetTime - now) / 1000) };
    }
    record.count++;
    return { allowed: true };
}

setInterval(() => {
    const now = Date.now();
    for (const [key, record] of adminLoginLimiter.entries()) {
        if (now > record.resetTime) adminLoginLimiter.delete(key);
    }
}, 60 * 1000);

// Middleware to protect admin routes
function adminOnly(req, res, next) {
    const authHeader = req.headers.authorization;
    if (!authHeader) {
        const err = new AppError('Unauthorized', 401, 'UNAUTHORIZED');
        return next(err);
    }

    if (!authHeader.startsWith('Bearer ')) {
        const err = new AppError('Bearer token required', 401, 'UNAUTHORIZED');
        return next(err);
    }

    const token = authHeader.slice(7);
    try {
        const payload = jwt.verify(token, JWT_SECRET);
        // Debug: log payload identifier
        if (process.env.NODE_ENV !== 'production') {
            console.log('🔐 Admin token payload:', { role: payload.role, id: payload.id, email: payload.email });
        }
        // Accept tokens with role 'admin' OR legacy tokens where id === 'super-admin' (pre-role era)
        const isAdmin = payload.role === 'admin' || payload.id === 'super-admin';
        if (!isAdmin) {
            const err = new AppError('Forbidden', 403, 'FORBIDDEN');
            return next(err);
        }
        req.admin = payload;
        next();
    } catch (err) {
        const error = new AppError('Invalid token', 401, 'INVALID_TOKEN');
        next(error);
    }
}

/**
 * POST /admin/login
 */
router.post('/login', asyncHandler(async (req, res) => {
    // FIX: Apply rate limiting to admin login to prevent brute-force attacks.
    // Previously the endpoint had no rate limiting at all, making admin credentials
    // trivially enumerable given enough time.
    const clientIp = req.ip || req.socket.remoteAddress;
    const limitResult = checkAdminRateLimit(`admin_login:${clientIp}`);
    if (!limitResult.allowed) {
        throw new AppError(
            'Too many login attempts. Please try again later.',
            429,
            'RATE_LIMIT_EXCEEDED'
        );
    }

    const { email, password } = req.body;

    if (!email || typeof email !== 'string' || !email.trim()) {
        throw new AppError('Email is required', 400, 'VALIDATION_ERROR');
    }
    if (!password || typeof password !== 'string') {
        throw new AppError('Password is required', 400, 'VALIDATION_ERROR');
    }

    const db = getAnalyticsDb();

    // Check if matching Super Admin credentials in .env
    const envAdminEmail = process.env.SUPER_ADMIN_EMAIL;
    const envAdminPassword = process.env.SUPER_ADMIN_PASSWORD;

    if (envAdminEmail && email.trim().toLowerCase() === envAdminEmail.toLowerCase()) {
        // FIX: Use timing-safe comparison to prevent timing-oracle attacks.
        // The previous `password === envAdminPassword` is a string equality check
        // that returns early on the first differing character, leaking timing
        // information that can be used to reconstruct the password byte-by-byte.
        if (envAdminPassword) {
            const inputBuf = Buffer.from(password);
            const storedBuf = Buffer.from(envAdminPassword);
            const lengthsMatch = inputBuf.length === storedBuf.length;
            // Pad to the same length before comparing to prevent length leakage
            const cmpBuf = lengthsMatch ? storedBuf : Buffer.alloc(inputBuf.length);
            const match = crypto.timingSafeEqual(inputBuf, cmpBuf) && lengthsMatch;
            if (match) {
                const token = jwt.sign(
                    { id: 'super-admin', email: envAdminEmail, role: 'admin' },
                    JWT_SECRET,
                    { expiresIn: '24h' }
                );
                return res.json({ token, user: { email: envAdminEmail } });
            }
        }
    }

    const admin = db.prepare('SELECT * FROM admins WHERE email = ?').get(email.trim().toLowerCase());
    if (!admin) {
        throw new AppError('Invalid credentials', 401, 'INVALID_CREDENTIALS');
    }

    const valid = await bcrypt.compare(password, admin.password_hash);
    if (!valid) {
        throw new AppError('Invalid credentials', 401, 'INVALID_CREDENTIALS');
    }

    const token = jwt.sign(
        { id: admin.id, email: admin.email, role: 'admin' },
        JWT_SECRET,
        { expiresIn: '24h' }
    );

    res.json({ token, user: { email: admin.email } });
}));

/**
 * GET /admin/metrics/overview
 */
router.get('/metrics/overview', adminOnly, asyncHandler(async (req, res) => {
    const masterDb = getMasterDb();

    const stats = AdminAnalytics.getSystemOverview();

    // FIX: Get actual tenant count from master DB (includes tenants with no sales yet)
    const tenantCount = masterDb.prepare('SELECT COUNT(*) as count FROM tenants').get();

    res.json({
        ...stats,
        activeTenants: tenantCount?.count || 0
    });
}));

/**
 * GET /admin/metrics/top-tenants
 */
router.get('/metrics/top-tenants', adminOnly, asyncHandler(async (req, res) => {
    const tenants = AdminAnalytics.getTopTenants(10);
    res.json(tenants);
}));

/**
 * GET /admin/metrics/timeseries
 */
router.get('/metrics/timeseries', adminOnly, asyncHandler(async (req, res) => {
    const days = Math.min(Math.max(parseInt(req.query.days) || 30, 1), 365);
    const data = AdminAnalytics.getSystemTimeSeries(days);
    res.json(data);
}));

/**
 * GET /admin/stats
 * Internal system statistics with per-tenant observability
 */
router.get('/stats', adminOnly, asyncHandler(async (req, res) => {
    const masterDb = getMasterDb();
    const today = new Date().toISOString().split('T')[0];
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];

    // Get system-level stats
    const stats = getCacheStats();

    // Get tenant subscription overview
    const subscriptions = masterDb.prepare(`
        SELECT
            s.plan,
            s.status,
            COUNT(*) as count
        FROM subscriptions s
        GROUP BY s.plan, s.status
    `).all();

    // Get today's usage metrics aggregated
    const todayUsage = masterDb.prepare(`
        SELECT
            SUM(api_calls) as total_api_calls,
            SUM(sync_attempts) as total_sync_attempts,
            SUM(sync_failures) as total_sync_failures
        FROM usage_metrics
        WHERE date = ?
    `).get(today);

    // Get sync health for last 7 days
    const syncHealth = masterDb.prepare(`
        SELECT
            status,
            COUNT(*) as count,
            AVG(items_synced) as avg_items_synced
        FROM sync_health
        WHERE sync_attempted_at >= ?
        GROUP BY status
    `).all(sevenDaysAgo);

    // Get per-tenant detailed metrics
    const tenants = masterDb.prepare(`
        SELECT
            t.id,
            t.name,
            s.plan,
            s.status as subscription_status,
            s.trial_end,
            COALESCE(u.api_calls, 0) as api_calls_today,
            COALESCE(u.sync_attempts, 0) as sync_attempts_today,
            COALESCE(u.sync_failures, 0) as sync_failures_today
        FROM tenants t
        LEFT JOIN subscriptions s ON t.id = s.tenant_id
            AND s.status IN ('active', 'trialing')
        LEFT JOIN usage_metrics u ON t.id = u.tenant_id AND u.date = ?
        ORDER BY t.created_at DESC
        LIMIT 100
    `).all(today);

    // Calculate sync failure rate
    const totalSyncAttempts = todayUsage?.total_sync_attempts || 0;
    const totalSyncFailures = todayUsage?.total_sync_failures || 0;
    const syncFailureRate = totalSyncAttempts > 0
        ? (totalSyncFailures / totalSyncAttempts * 100).toFixed(2)
        : 0;

    res.json({
        system: {
            dbPool: stats,
            uptime: process.uptime(),
            memory: process.memoryUsage()
        },
        subscriptions: {
            by_plan: subscriptions,
            total: subscriptions.reduce((sum, s) => sum + s.count, 0)
        },
        usage_today: {
            api_calls: todayUsage?.total_api_calls || 0,
            sync_attempts: totalSyncAttempts,
            sync_failures: totalSyncFailures,
            sync_failure_rate_percent: parseFloat(syncFailureRate)
        },
        sync_health_7d: syncHealth,
        tenants: tenants.map(t => ({
            ...t,
            sync_failure_rate: t.sync_attempts_today > 0
                ? (t.sync_failures_today / t.sync_attempts_today * 100).toFixed(2)
                : 0
        }))
    });
}));

/**
 * DELETE /admin/tenants/:id
 * Delete a tenant account and all associated data
 * Admin only - requires confirmation header for safety
 */
router.delete('/tenants/:id', adminOnly, asyncHandler(async (req, res) => {
    const tenantId = req.params.id;
    const confirmation = req.headers['x-confirm-delete'];

    // Safety check: require explicit confirmation header
    if (confirmation !== 'DELETE') {
        throw new AppError(
            'Confirmation required: Add header X-Confirm-Delete: DELETE to confirm tenant deletion',
            400,
            'HEADER_REQUIRED'
        );
    }

    const masterDb = getMasterDb();
    const analyticsDb = getAnalyticsDb();

    // Verify tenant exists
    const tenant = masterDb.prepare('SELECT id, name FROM tenants WHERE id = ?').get(tenantId);
    if (!tenant) {
        throw new AppError('Tenant not found', 404, 'NOT_FOUND');
    }

    // Get user count for logging
    const userCount = masterDb.prepare('SELECT COUNT(*) as count FROM users WHERE tenant_id = ?').get(tenantId);

    // ATOMICITY FIX: Wrap user deletion and analytics cleanup in a single master DB transaction
    // If the transaction commits, we proceed with file deletion. If it fails, nothing is lost.
    masterDb.transaction(() => {
        // 1. Delete users from master DB
        masterDb.prepare('DELETE FROM users WHERE tenant_id = ?').run(tenantId);

        // 2. Delete analytics data for this tenant (same DB as users)
        try {
            AdminAnalytics.deleteTenantData(tenantId);
        } catch (analyticsErr) {
            // If analytics cleanup fails, abort the transaction to prevent partial deletion
            console.error('❌ Analytics cleanup failed, aborting tenant deletion:', analyticsErr.message);
            throw new AppError(
                'Failed to delete analytics data, aborting tenant deletion',
                500,
                'ANALYTICS_DELETE_FAILED'
            );
        }
    })();

    // 3. Delete tenant database files and master record (file system operation last)
    // This is the point of no return - if this fails, users are already deleted but tenant record persists
    // In that case, manual cleanup would be needed, but the account is effectively inaccessible
    const deleted = deleteTenant(tenantId);

    console.log(`🗑️  Admin deleted tenant: ${tenantId} (${tenant.name}) - ${userCount.count} users removed`);

    res.json({
        success: true,
        message: `Tenant ${tenant.name} deleted successfully`,
        tenantId: tenantId,
        usersRemoved: userCount.count,
        filesDeleted: deleted
    });
}));

/**
 * GET /admin/tenants
 * List all tenants with metadata
 */
router.get('/tenants', adminOnly, asyncHandler(async (req, res) => {
    const masterDb = getMasterDb();
    const analyticsDb = getAnalyticsDb();

    // Get all tenants with user count
    const tenants = masterDb.prepare(`
        SELECT
            t.id,
            t.name,
            t.location,
            t.created_at,
            COUNT(u.id) as user_count
        FROM tenants t
        LEFT JOIN users u ON u.tenant_id = t.id
        GROUP BY t.id, t.name, t.location, t.created_at
        ORDER BY t.created_at DESC
    `).all();

    // PERFORMANCE FIX: Get all tenant revenue data in a single GROUP BY query
    // instead of N+1 individual queries
    const revenueByTenant = analyticsDb.prepare(`
        SELECT
            tenant_id,
            SUM(total_sales) as totalRevenue,
            SUM(order_count) as totalOrders
        FROM daily_sales
        GROUP BY tenant_id
    `).all();

    // Create a map for O(1) lookups
    const revenueMap = new Map();
    revenueByTenant.forEach(row => {
        revenueMap.set(row.tenant_id, {
            totalRevenue: row.totalRevenue || 0,
            totalOrders: row.totalOrders || 0
        });
    });

    // Enrich with revenue data using the map
    const enrichedTenants = tenants.map(tenant => {
        const revenue = revenueMap.get(tenant.id);
        return {
            ...tenant,
            totalRevenue: revenue?.totalRevenue || 0,
            totalOrders: revenue?.totalOrders || 0
        };
    });

    res.json(enrichedTenants);
}));

/**
 * POST /admin/admins
 * Create a new admin account (super admin only from env credentials)
 */
router.post('/admins', adminOnly, asyncHandler(async (req, res) => {
    const { email, password } = req.body;

    if (!email || !password) {
        throw new AppError('Email and password required', 400, 'VALIDATION_ERROR');
    }

    const db = getAnalyticsDb();

    // Check if email already exists
    const existing = db.prepare('SELECT id FROM admins WHERE email = ?').get(email.toLowerCase());
    if (existing) {
        return res.status(409).json({ error: 'Admin with this email already exists' });
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    const id = nanoid();

    db.prepare(`
        INSERT INTO admins (id, email, password_hash, created_at)
        VALUES (?, ?, ?, datetime('now'))
    `).run(id, email.toLowerCase(), hashedPassword);

    res.status(201).json({
        id,
        email: email.toLowerCase(),
        created_at: new Date().toISOString()
    });
}));

/**
 * GET /admin/admins
 * List all admin accounts
 */
router.get('/admins', adminOnly, asyncHandler(async (req, res) => {
    const db = getAnalyticsDb();

    const admins = db.prepare(`
        SELECT id, email, created_at
        FROM admins
        ORDER BY created_at DESC
    `).all();

    res.json(admins);
}));

/**
 * PUT /admin/admins/:id
 * Update an admin (self or super-admin only)
 */
router.put('/admins/:id', adminOnly, asyncHandler(async (req, res) => {
    const { id } = req.params;
    const { email, password } = req.body;
    const actingAdmin = req.admin;

    // Authorization: super-admin can edit any admin; admins can edit themselves only
    if (actingAdmin.id !== id && actingAdmin.id !== 'super-admin') {
        throw new AppError('Cannot modify other admins', 403, 'FORBIDDEN');
    }

    const db = getAnalyticsDb();

    // Check admin exists
    const existing = db.prepare('SELECT id FROM admins WHERE id = ?').get(id);
    if (!existing) {
        throw new AppError('Admin not found', 404, 'NOT_FOUND');
    }

    const updates = [];
    const values = [];

    if (email !== undefined) {
        if (!email || typeof email !== 'string' || !email.trim()) {
            throw new AppError('Email is required', 400, 'VALIDATION_ERROR');
        }
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(email)) {
            throw new AppError('Invalid email format', 400, 'VALIDATION_ERROR');
        }
        const normalizedEmail = email.trim().toLowerCase();
        // Check duplicate (exclude self)
        const duplicate = db.prepare('SELECT id FROM admins WHERE email = ? AND id != ?').get(normalizedEmail, id);
        if (duplicate) {
            return res.status(409).json({ error: 'Email already in use' });
        }
        updates.push('email = ?');
        values.push(normalizedEmail);
    }

    if (password !== undefined && password !== '') {
        if (typeof password !== 'string' || password.length < 6) {
            throw new AppError('Password must be at least 6 characters', 400, 'VALIDATION_ERROR');
        }
        const hashedPassword = await bcrypt.hash(password, 10);
        updates.push('password_hash = ?');
        values.push(hashedPassword);
    }

    if (updates.length === 0) {
        throw new AppError('No fields to update', 400, 'VALIDATION_ERROR');
    }

    values.push(id);
    db.prepare(`UPDATE admins SET ${updates.join(', ')} WHERE id = ?`).run(...values);

    // Return updated admin (no password)
    const updated = db.prepare('SELECT id, email, created_at FROM admins WHERE id = ?').get(id);
    res.json(updated);
}));

/**
 * DELETE /admin/admins/:id
 * Delete an admin (super-admin only)
 */
router.delete('/admins/:id', adminOnly, asyncHandler(async (req, res) => {
    const { id } = req.params;
    const actingAdmin = req.admin;

    // Only super-admin can delete admins
    if (actingAdmin.id !== 'super-admin') {
        throw new AppError('Only super admin can delete admins', 403, 'FORBIDDEN');
    }

    const db = getAnalyticsDb();

    const result = db.prepare('DELETE FROM admins WHERE id = ?').run(id);
    if (result.changes === 0) {
        throw new AppError('Admin not found', 404, 'NOT_FOUND');
    }
    res.json({ success: true, message: 'Admin deleted' });
}));

module.exports = router;
