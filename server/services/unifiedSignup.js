/**
 * Unified Signup Flow
 * 
 * Handles registration for:
 * 1. Retailers (regular POS users)
 * 2. Suppliers (marketplace wholesalers)
 * 3. Hybrid (both roles)
 * 
 * Creates tenant + user in a single atomic transaction
 */

const { nanoid } = require('nanoid');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { JWT_SECRET, BCRYPT_SALT_ROUNDS: SALT_ROUNDS } = require('../lib/config');
const { getMasterDb } = require('../lib/masterDb');

/**
 * Unified signup - creates tenant, user, and optional supplier profile
 * @param {Object} params - Signup parameters
 * @param {string} params.email - User email
 * @param {string} params.password - Plain text password
 * @param {string} params.businessName - Business/tenant name
 * @param {string} params.phone - Optional phone
 * @param {string} params.location - Optional location
 * @param {string} params.roleType - 'retailer', 'supplier', or 'hybrid'
 * @param {Object} params.supplierProfile - Required if roleType is 'supplier' or 'hybrid'
 * @returns {Object} Created user, tenant, and optional supplier info
 */
async function unifiedSignup(params) {
    const {
        email,
        password,
        businessName,
        phone,
        location,
        roleType = 'retailer', // 'retailer', 'supplier', 'hybrid'
        supplierProfile = {}
    } = params;

    const masterDb = getMasterDb();
    const { provisionTenant } = require('./provisionTenant');
    const now = new Date().toISOString();

    // Check if email exists
    const existingUser = masterDb.prepare('SELECT id FROM users WHERE email = ?').get(email.toLowerCase().trim());
    if (existingUser) {
        const error = new Error('Email already registered');
        error.code = 'EMAIL_EXISTS';
        throw error;
    }

    // 🔒 Hash password OUTSIDE the transaction to keep the DB lock time minimal
    const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);
    
    // Define IDs early
    const tenantId = nanoid();
    const userId = nanoid();
    let supplierId = null;

    // Execute atomic transaction
    masterDb.transaction(() => {
        // 1. Create Tenant
        masterDb.prepare(`
            INSERT INTO tenants (id, name, phone, location, plan, status, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            tenantId,
            businessName,
            phone || null,
            location || null,
            'free',
            'active',
            now,
            now
        );

        // 2. Create User
        masterDb.prepare(`
            INSERT INTO users (id, email, password_hash, tenant_id, role, is_owner, 
                             created_at, last_login, email_verified)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            userId,
            email.toLowerCase().trim(),
            passwordHash,
            tenantId,
            'owner',
            1,
            now,
            now,
            0
        );

        // 4. Create Subscription (14-day trial)
        const subscriptionId = nanoid();
        const trialEnd = new Date();
        trialEnd.setDate(trialEnd.getDate() + 14);
        masterDb.prepare(`
            INSERT INTO subscriptions (id, tenant_id, plan, status, trial_end, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(
            subscriptionId,
            tenantId,
            'basic',
            'trialing',
            trialEnd.toISOString(),
            now,
            now
        );

        // 5. Create Supplier Profile (if supplier or hybrid)
        if (roleType === 'supplier' || roleType === 'hybrid') {
            supplierId = nanoid();
            
            const {
                description,
                contactPhone,
                contactEmail,
                deliveryAreas,
                minOrderAmount
            } = supplierProfile;

            masterDb.prepare(`
                INSERT INTO marketplace_suppliers (
                    id, tenant_id, name, description, contact_phone, contact_email,
                    location, delivery_areas, min_order_amount, rating, is_active,
                    total_orders, successful_orders, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
                supplierId,
                tenantId,
                businessName,
                description || null,
                contactPhone || phone || null,
                contactEmail || email || null,
                location || null,
                JSON.stringify(deliveryAreas || []),
                minOrderAmount || 0,
                5.0,
                1,
                0, 0,
                now,
                now
            );
        }
    })();

    // 🚀 Provision the tenant database (outside master transaction)
    try {
        await provisionTenant(tenantId, businessName);
    } catch (err) {
        console.error(`⚠️ Tenant provisioning failed for ${tenantId}:`, err);
        // We don't throw here to avoid failing the whole signup, 
        // as the user record is already in master. The first login will retry provisioning.
    }

    // Generate JWT
    const token = jwt.sign(
        { 
            userId, 
            tenantId, 
            email: email.toLowerCase().trim(),
            role: 'owner',
            roleType,
            supplierId
        },
        JWT_SECRET,
        { expiresIn: '7d' }
    );

    console.log(`✅ Unified signup: ${email} as ${roleType} (tenant: ${tenantId})`);

    return {
        token,
        tenantId,
        userId,
        email: email.toLowerCase().trim(),
        role: 'owner',
        roleType,
        supplierId,
        businessName
    };
}

/**
 * Convert existing retailer to supplier (upgrade)
 * @param {string} userId - Existing user ID
 * @param {Object} supplierProfile - Supplier profile details
 */
async function upgradeToSupplier(userId, supplierProfile) {
    const masterDb = getMasterDb();
    
    // Get user's tenant
    const user = masterDb.prepare('SELECT tenant_id FROM users WHERE id = ?').get(userId);
    if (!user) {
        throw new Error('User not found');
    }

    // Check if already a supplier
    const existing = masterDb.prepare('SELECT id FROM marketplace_suppliers WHERE tenant_id = ?').get(user.tenant_id);
    if (existing) {
        throw new Error('Already registered as supplier');
    }

    const now = new Date().toISOString();
    const supplierId = nanoid();

    masterDb.prepare(`
        INSERT INTO marketplace_suppliers (
            id, tenant_id, name, description, contact_phone, contact_email,
            location, delivery_areas, min_order_amount, rating, is_active,
            total_orders, successful_orders, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
        supplierId,
        user.tenant_id,
        supplierProfile.businessName || supplierProfile.name,
        supplierProfile.description || null,
        supplierProfile.contactPhone || null,
        supplierProfile.contactEmail || null,
        supplierProfile.location || null,
        JSON.stringify(supplierProfile.deliveryAreas || []),
        supplierProfile.minOrderAmount || 0,
        5.0,
        1,
        0, 0,
        now,
        now
    );

    return { supplierId };
}

module.exports = {
    unifiedSignup,
    upgradeToSupplier
};
