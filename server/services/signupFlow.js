const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { nanoid } = require('nanoid');
const { JWT_SECRET, BCRYPT_SALT_ROUNDS } = require('../lib/config');
const { getMasterDb } = require('../lib/masterDb');
const { provisionTenant, deleteTenant } = require('./provisionTenant');

const ALLOWED_ROLES = ['owner', 'cashier', 'manager'];

/**
 * Signup flow - Atomic tenant provisioning and user creation
 * @param {Object} params
 * @param {string} params.email
 * @param {string} params.password
 * @param {string} params.businessName
 * @param {string} [params.phone]
 * @param {string} [params.role]
 * @param {string} [params.location]
 * @returns {Promise<{tenantId: string, token: string, userId: string, role: string, location: string|null}>}
 * @throws {Error} If email already exists or provisioning fails
 */
async function signupFlow({ email, password, businessName, phone, role, location }) {
    const masterDb = getMasterDb();

    // Normalize email for consistent storage and lookup
    const normalizedEmail = email.toLowerCase().trim();

    // Check if email already exists (early validation)
    const existingUser = masterDb.prepare('SELECT id FROM users WHERE email = ?').get(normalizedEmail);
    if (existingUser) {
        const err = new Error('Email already registered');
        err.code = 'EMAIL_EXISTS';
        throw err;
    }

    // Hash password
    const passwordHash = await bcrypt.hash(password, BCRYPT_SALT_ROUNDS);
    const userId = nanoid();
    const now = new Date().toISOString();

    let tenantId = null;
    let cleanupNeeded = false;

    try {
        // 🔒 MASTER TRANSACTION - Atomic provisioning of master DB records
        const tx = masterDb.transaction(() => {
            tenantId = `t_${nanoid(12)}`;
            cleanupNeeded = true;

            // 1. Insert tenant record in master DB first (so dbPool can read it)
            masterDb.prepare(`
                INSERT INTO tenants (id, name, location, created_at)
                VALUES (?, ?, ?, ?)
            `).run(tenantId, businessName, location || null, now);

            // 2. Insert user record in master DB (using normalized email)
            masterDb.prepare(`
                INSERT INTO users (id, email, password_hash, tenant_id, role, phone, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
            `).run(userId, normalizedEmail, passwordHash, tenantId, role || 'owner', phone || null, now);

            // 3. Create subscription record (14-day trial)
            const subscriptionId = nanoid();
            const trialEnd = new Date();
            trialEnd.setDate(trialEnd.getDate() + 14);
            
            masterDb.prepare(`
                INSERT INTO subscriptions (id, tenant_id, plan, status, trial_end, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
            `).run(
                subscriptionId,
                tenantId,
                'basic', // Default plan
                'trialing',
                trialEnd.toISOString(),
                now,
                now
            );

            return tenantId;
        });

        // Execute master DB transaction
        tx();

        // 4. Provision tenant database (creates the file, runs schema, and sets db_path)
        await provisionTenant(tenantId, businessName);

        // Mark as successful (no cleanup needed)
        cleanupNeeded = false;

    } catch (err) {
        // 🧹 Rollback: Clean up provisioned tenant if something failed
        if (cleanupNeeded && tenantId) {
            console.log(`🧹 Rolling back tenant provision: ${tenantId}`);
            deleteTenant(tenantId);
        }

        // Re-throw with appropriate error code
        if (err.message && err.message.includes('UNIQUE constraint failed: users.email')) {
            const newErr = new Error('Email already registered');
            newErr.code = 'EMAIL_EXISTS';
            throw newErr;
        }

        throw err;
    }

    const safeRole = ALLOWED_ROLES.includes(role) ? role : 'owner';
    const token = jwt.sign(
        { userId, tenantId, email: normalizedEmail, role: safeRole },
        JWT_SECRET,
        { expiresIn: '7d' }
    );

    console.log(`✅ Signup complete: ${email} → ${tenantId}`);

    return { tenantId, token, userId, role: safeRole, location: location || null };
}

/**
 * Verify a JWT token
 * @param {string} token
 * @returns {Object|null} Decoded payload or null if invalid
 */
function verifyToken(token) {
    try {
        return jwt.verify(token, JWT_SECRET);
    } catch (err) {
        console.error('🔑 [JWT] Verification failed:', err.message);
        return null;
    }
}

/**
 * Login with email and password
 * @param {string} email
 * @param {string} password
 * @returns {Promise<{token: string, user: Object}>}
 * @throws {Error} If credentials are invalid
 */
async function login({ email, password }) {
    const masterDb = getMasterDb();

    // Find user by normalized email
    const normalizedEmail = email.toLowerCase().trim();
    const user = masterDb.prepare(`
        SELECT u.id, u.email, u.password_hash, u.tenant_id, u.role, u.phone, t.name as business_name, t.currency, t.location
        FROM users u
        JOIN tenants t ON u.tenant_id = t.id
        WHERE u.email = ?
    `).get(normalizedEmail);

    if (!user) {
        const err = new Error('Invalid credentials');
        err.code = 'INVALID_CREDENTIALS';
        throw err;
    }

    // Verify password
    const isValid = await bcrypt.compare(password, user.password_hash);
    if (!isValid) {
        const err = new Error('Invalid credentials');
        err.code = 'INVALID_CREDENTIALS';
        throw err;
    }

    const safeRole = ALLOWED_ROLES.includes(user.role) ? user.role : 'owner';
    const token = jwt.sign(
        {
            userId: user.id,
            tenantId: user.tenant_id,
            email: user.email,
            role: safeRole
        },
        JWT_SECRET,
        { expiresIn: '7d' }
    );

    console.log(`✅ Login: ${email} (Token prefix: ${token.substring(0, 15)}...)`);

    return {
        token,
        user: {
            id: user.id,
            email: user.email,
            phone: user.phone,
            tenantId: user.tenant_id,
            role: user.role,
            businessName: user.business_name,
            currency: user.currency || '$',
            location: user.location || null
        }
    };
}

/**
 * Register a new staff member for an existing tenant
 * @param {Object} params
 * @param {string} params.email
 * @param {string} params.password
 * @param {string} params.tenantId
 * @param {string} [params.phone]
 * @param {string} params.role
 * @returns {Promise<{userId: string}>}
 */
async function registerStaff({ email, password, tenantId, phone, role = 'cashier' }) {
    const masterDb = getMasterDb();
    const normalizedEmail = email.toLowerCase().trim();

    // Check if email already exists
    const existingUser = masterDb.prepare('SELECT id FROM users WHERE email = ?').get(normalizedEmail);
    if (existingUser) {
        const err = new Error('Email already registered');
        err.code = 'EMAIL_EXISTS';
        throw err;
    }

    const passwordHash = await bcrypt.hash(password, BCRYPT_SALT_ROUNDS);
    const userId = nanoid();
    const now = new Date().toISOString();

    masterDb.prepare(`
        INSERT INTO users (id, email, password_hash, tenant_id, role, phone, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(userId, normalizedEmail, passwordHash, tenantId, role, phone || null, now);

    return { userId };
}

/**
 * List all staff members for a tenant
 * @param {string} tenantId
 * @returns {Array<Object>}
 */
function listStaff(tenantId) {
    const masterDb = getMasterDb();
    return masterDb.prepare(`
        SELECT id, email, role, phone, created_at
        FROM users
        WHERE tenant_id = ?
    `).all(tenantId);
}

// FIX: JWT_SECRET is no longer exported.  Exporting a cryptographic secret
//      from a module makes it accessible to any other module that imports this
//      one, increases the attack surface for accidental logging of module
//      exports, and is unnecessary because all callers that need to sign or
//      verify tokens should go through signupFlow/login/verifyToken instead.
module.exports = {
    signupFlow,
    login,
    verifyToken,
    registerStaff,
    listStaff
};
