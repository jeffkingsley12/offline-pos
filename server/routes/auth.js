const express = require('express');
const router = express.Router();
const AppError = require('../lib/error/AppError');
const asyncHandler = require('../middleware/asyncHandler');
const { signupFlow, login, registerStaff, listStaff } = require('../services/signupFlow');
const { unifiedSignup, upgradeToSupplier } = require('../services/unifiedSignup');
const { authMiddleware, requireRole } = require('../middleware/auth');
const { getMasterDb } = require('../lib/masterDb');

const VALID_STAFF_ROLES = ['cashier', 'manager', 'owner'];

// Simple in-memory rate limiter for auth endpoints
const rateLimiter = new Map();
const RATE_LIMIT_WINDOW = 15 * 60 * 1000; // 15 minutes
const MAX_REQUESTS = 5; // 5 attempts per window

function checkRateLimit(key) {
    const now = Date.now();
    const record = rateLimiter.get(key);

    if (!record) {
        rateLimiter.set(key, { count: 1, resetTime: now + RATE_LIMIT_WINDOW });
        return { allowed: true };
    }

    if (now > record.resetTime) {
        rateLimiter.set(key, { count: 1, resetTime: now + RATE_LIMIT_WINDOW });
        return { allowed: true };
    }

    if (record.count >= MAX_REQUESTS) {
        return { allowed: false, retryAfter: Math.ceil((record.resetTime - now) / 1000) };
    }

    record.count++;
    return { allowed: true };
}

// Cleanup old entries periodically
setInterval(() => {
    const now = Date.now();
    for (const [key, record] of rateLimiter.entries()) {
        if (now > record.resetTime) {
            rateLimiter.delete(key);
        }
    }
}, 60 * 1000); // Cleanup every minute

/**
 * POST /auth/signup
 * Create new account with automatic tenant provisioning
 */
router.post('/signup', asyncHandler(async (req, res) => {
    // FIX: req.connection is deprecated since Node 13.  req.socket is the
    //      correct replacement and works on all current Node LTS releases.
    const clientIp = req.ip || req.socket.remoteAddress;
    const limitKey = `signup:${clientIp}`;
    const limitResult = checkRateLimit(limitKey);

    if (!limitResult.allowed) {
        throw new AppError(
            'Too many signup attempts. Please try again later.',
            429,
            'RATE_LIMIT_EXCEEDED'
        );
    }

    const { email, password, businessName, phone, role, location } = req.body;

    // Validate required fields
    if (!email || !password || !businessName) {
        throw new AppError('Missing required fields', 400, 'MISSING_FIELDS');
    }

    // Validate email format
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
        throw new AppError('Invalid email format', 400, 'INVALID_EMAIL');
    }

    // Validate phone format (optional field)
    if (phone && !/^\+?[\d\s-()]{8,20}$/.test(phone)) {
        throw new AppError('Invalid phone format', 400, 'INVALID_PHONE');
    }

    // Validate password strength
    if (password.length < 6) {
        throw new AppError('Password must be at least 6 characters', 400, 'WEAK_PASSWORD');
    }

    // Validate role
    const VALID_ROLES = ['owner', 'cashier'];
    if (role && !VALID_ROLES.includes(role)) {
        throw new AppError('Invalid role', 400, 'INVALID_ROLE');
    }

    // Execute signup flow - may throw EMAIL_EXISTS
    const result = await signupFlow({ email, password, businessName, phone, role, location });

    res.status(201).json({
        success: true,
        token: result.token,
        tenantId: result.tenantId,
        userId: result.userId,
        role: result.role,
        location: result.location
    });
}));

/**
 * POST /auth/login
 * Authenticate existing user
 */
router.post('/login', asyncHandler(async (req, res) => {
    const clientIp = req.ip || req.socket.remoteAddress;
    const limitKey = `login:${clientIp}`;
    const limitResult = checkRateLimit(limitKey);

    if (!limitResult.allowed) {
        throw new AppError(
            'Too many login attempts. Please try again later.',
            429,
            'RATE_LIMIT_EXCEEDED'
        );
    }

    const { email, password } = req.body;

    // Validate required fields
    if (!email || !password) {
        throw new AppError('Email and password required', 400, 'MISSING_CREDENTIALS');
    }

    // Execute login - may throw INVALID_CREDENTIALS
    const result = await login({ email, password });

    res.json({
        success: true,
        token: result.token,
        user: result.user
    });
}));

/**
 * POST /auth/signup-unified
 * Unified signup for retailers, suppliers, or hybrid users
 */
router.post('/signup-unified', asyncHandler(async (req, res) => {
    const clientIp = req.ip || req.socket.remoteAddress;
    const limitKey = `signup:${clientIp}`;
    const limitResult = checkRateLimit(limitKey);

    if (!limitResult.allowed) {
        throw new AppError(
            'Too many signup attempts. Please try again later.',
            429,
            'RATE_LIMIT_EXCEEDED'
        );
    }

    const {
        email,
        password,
        businessName,
        phone,
        location,
        roleType = 'retailer',
        supplierProfile
    } = req.body;

    // Validate required fields
    if (!email || !password || !businessName) {
        throw new AppError('Missing required fields: email, password, businessName', 400, 'MISSING_FIELDS');
    }

    // Validate email format
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
        throw new AppError('Invalid email format', 400, 'INVALID_EMAIL');
    }

    // Validate password strength
    if (password.length < 6) {
        throw new AppError('Password must be at least 6 characters', 400, 'WEAK_PASSWORD');
    }

    // Validate roleType
    const VALID_ROLE_TYPES = ['retailer', 'supplier', 'hybrid'];
    if (!VALID_ROLE_TYPES.includes(roleType)) {
        throw new AppError(`Invalid roleType. Must be one of: ${VALID_ROLE_TYPES.join(', ')}`, 400, 'INVALID_ROLE_TYPE');
    }

    // Validate supplier profile if needed
    if ((roleType === 'supplier' || roleType === 'hybrid') && !supplierProfile) {
        throw new AppError('supplierProfile required for supplier or hybrid roleType', 400, 'MISSING_SUPPLIER_PROFILE');
    }

    // Execute unified signup - may throw EMAIL_EXISTS
    const result = await unifiedSignup({
        email,
        password,
        businessName,
        phone,
        location,
        roleType,
        supplierProfile
    });

    res.status(201).json({
        success: true,
        token: result.token,
        tenantId: result.tenantId,
        userId: result.userId,
        email: result.email,
        roleType: result.roleType,
        supplierId: result.supplierId,
        businessName: result.businessName,
        message: `Welcome to POS! You are registered as a ${roleType}.`
    });
}));

/**
 * POST /auth/upgrade-to-supplier
 * Convert existing retailer account to supplier (or hybrid)
 */
router.post('/upgrade-to-supplier', authMiddleware, asyncHandler(async (req, res) => {
    const { supplierProfile } = req.body;
    const userId = req.user.userId;

    if (!supplierProfile || !supplierProfile.businessName) {
        throw new AppError('supplierProfile with businessName required', 400, 'MISSING_PROFILE');
    }

    const result = await upgradeToSupplier(userId, supplierProfile);

    res.json({
        success: true,
        supplierId: result.supplierId,
        message: 'Successfully upgraded to supplier account!'
    });
}));

/**
 * GET /auth/staff
 * List all staff members for the current tenant
 * Restricted to owners
 */
router.get('/staff', authMiddleware, requireRole(['owner', 'manager']), asyncHandler(async (req, res) => {
    const staff = listStaff(req.user.tenantId);
    res.json({ staff });
}));

/**
 * POST /auth/register-staff
 * Register a new staff member for the current tenant
 * Restricted to owners
 */
router.post('/register-staff', authMiddleware, requireRole(['owner']), asyncHandler(async (req, res) => {
    const { email, password, phone, role } = req.body;

    if (!email || !password) {
        throw new AppError('Email and password required', 400, 'MISSING_CREDENTIALS');
    }

    // Validate phone format (optional field)
    if (phone && !/^\+?[\d\s-()]{8,20}$/.test(phone)) {
        throw new AppError('Invalid phone format', 400, 'INVALID_PHONE');
    }

    // Validate email format
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
        throw new AppError('Invalid email format', 400, 'INVALID_EMAIL');
    }

    // Enforce minimum password length
    if (password.length < 6) {
        throw new AppError('Password must be at least 6 characters', 400, 'WEAK_PASSWORD');
    }

    // Validate role against allowlist
    const resolvedRole = role || 'cashier';
    if (!VALID_STAFF_ROLES.includes(resolvedRole)) {
        throw new AppError(
            `Invalid role. Allowed values: ${VALID_STAFF_ROLES.join(', ')}`,
            400,
            'INVALID_ROLE'
        );
    }

    const result = await registerStaff({
        email,
        password,
        phone,
        tenantId: req.user.tenantId,
        role: resolvedRole
    });

    res.status(201).json({
        success: true,
        userId: result.userId
    });
}));

/**
 * GET /auth/me
 * Get current user info with tenant details (location sync)
 */
router.get('/me', authMiddleware, asyncHandler(async (req, res) => {
    const masterDb = getMasterDb();
    const user = masterDb.prepare(`
        SELECT u.id, u.email, u.phone, u.role, u.tenant_id,
               t.name as business_name, t.currency, t.location
        FROM users u
        JOIN tenants t ON u.tenant_id = t.id
        WHERE u.id = ?
    `).get(req.user.userId);

    if (!user) {
        throw new AppError('User not found', 404, 'USER_NOT_FOUND');
    }

    res.json({
        id: user.id,
        email: user.email,
        phone: user.phone,
        role: user.role,
        tenantId: user.tenant_id,
        businessName: user.business_name,
        currency: user.currency || '$',
        location: user.location || null
    });
}));

module.exports = router;
