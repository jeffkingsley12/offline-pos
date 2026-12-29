const { verifyToken } = require('../services/signupFlow');
const { getOrCreateTenantDb } = require('../lib/dbPool');
const { getMasterDb } = require('../lib/masterDb');

function authMiddleware(req, res, next) {
    const authHeader = req.headers.authorization;

    console.log('🔑 [AUTH] Path:', req.path);
    console.log('🔑 [AUTH] Auth header:', authHeader ? 'Present' : 'Missing');

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        console.log('🔑 [AUTH] Missing or malformed header:', authHeader ? 'Present (not Bearer)' : 'Missing');
        return res.status(401).json({ error: 'Authorization token required' });
    }

    const token = authHeader.substring(7);

    let payload;
    try {
        payload = verifyToken(token);
    } catch (err) {
        console.log('🔑 [AUTH] Token verification threw error:', err.message);
        return res.status(401).json({ error: 'Invalid or expired token' });
    }

    if (!payload) {
        console.log('🔑 [AUTH] Token verification failed.');
        console.log('🔑 [AUTH] Token prefix:', token?.substring(0, 15) + '...');
        return res.status(401).json({ error: 'Invalid or expired token' });
    }

    req.user = {
        userId: payload.userId,
        tenantId: payload.tenantId,
        email: payload.email,
        role: payload.role
    };

    console.log('🔑 [AUTH] Auth successful for tenant:', payload.tenantId);
    return next();
}

async function tenantContext(req, res, next) {
    // SECURITY: Use authenticated user's tenantId. Only super_admin may override via X-Tenant-Id.
    let tenantId = req.user?.tenantId;
    const requestedTenantId = req.headers['x-tenant-id'];

    if (requestedTenantId) {
        if (req.user?.role === 'super_admin') {
            tenantId = requestedTenantId;
        } else if (tenantId && requestedTenantId !== tenantId) {
            console.warn(`🚨 [SECURITY] Tenant mismatch: User tenant ${tenantId} requested ${requestedTenantId}`);
            return res.status(403).json({ error: 'Access to requested tenant is forbidden' });
        } else if (!tenantId) {
            tenantId = requestedTenantId;
        }
    }

    if (!tenantId) {
        console.warn(`🔑 [AUTH] Tenant context missing for path: ${req.path}`);
        return res.status(401).json({ error: 'Tenant context required' });
    }

    // Verify tenant exists before opening any database files (prevents path traversal)
    try {
        const masterDb = getMasterDb();
        const tenant = masterDb.prepare('SELECT id FROM tenants WHERE id = ?').get(tenantId);
        
        if (!tenant) {
            console.warn(`🔑 [AUTH] Invalid tenantId: ${tenantId?.substring(0, 20)}... (Path: ${req.path})`);
            return res.status(403).json({ error: 'Invalid tenant context' });
        }
        
        console.log(`🔑 [AUTH] Tenant verified: ${tenantId} for ${req.path}`);
    } catch (err) {
        console.error('❌ Failed to verify tenant in master DB:', err);
        return res.status(500).json({ error: 'Tenant verification failed' });
    }

    try {
        req.db = await getOrCreateTenantDb(tenantId);
        
        if (req.db) {
            // Log successful DB attachment
            const dbName = req.db.name || 'unknown';
            console.log(`✅ [AUTH] Attached tenant DB for ${tenantId}: ${dbName}`);
        }
        
        return next();
    } catch (err) {
        console.error(`❌ [AUTH] Failed to get tenant DB for ${tenantId}:`, {
            error: err.message,
            stack: err.stack?.split('\n')[0]
        });
        
        if (err.code === 'TENANT_NOT_FOUND') {
            return res.status(404).json({ error: 'Tenant not found' });
        }
        return res.status(500).json({ error: 'Database connection failed' });
    }
}

function optionalAuth(req, res, next) {
    const authHeader = req.headers.authorization;
    
    if (authHeader && authHeader.startsWith('Bearer ')) {
        const token = authHeader.substring(7);
        try {
            const payload = verifyToken(token);
            if (payload) {
                req.user = {
                    userId: payload.userId,
                    tenantId: payload.tenantId,
                    email: payload.email,
                    role: payload.role
                };
            }
        } catch (err) {
            console.warn('🔑 [AUTH] Optional token verification failed:', err.message);
        }
    }
    
    return next();
}

function requireRole(allowedRoles) {
    return (req, res, next) => {
        if (!req.user || !req.user.role) {
            return res.status(403).json({ error: 'Role information missing' });
        }
        if (!allowedRoles.includes(req.user.role)) {
            return res.status(403).json({ error: 'Insufficient permissions' });
        }
        return next();
    };
}

module.exports = {
    authMiddleware,
    tenantContext,
    optionalAuth,
    requireRole,
    requireAuth: [authMiddleware, tenantContext]
};
