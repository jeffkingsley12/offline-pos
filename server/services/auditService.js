const crypto = require('crypto');
const { serverHLC } = require('../lib/hlc');

/**
 * Record an audit log entry in the tenant's database
 * @param {Object} db - The tenant's better-sqlite3 database instance
 * @param {Object} params - Audit parameters
 */
function logAction(db, { tenantId, userId, action, entityType, entityId, payload }) {
    try {
        const id = crypto.randomUUID();
        const createdAt = new Date().toISOString();

        const stmt = db.prepare(`
            INSERT INTO audit_logs (id, tenant_id, user_id, action, entity_type, entity_id, payload, created_at, updated_hlc)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);

        stmt.run(
            id,
            tenantId || 'unknown',
            userId || null,
            action,
            entityType || null,
            entityId || null,
            payload ? JSON.stringify(payload) : null,
            createdAt,
            serverHLC.now()
        );

        return id;
    } catch (err) {
        console.error('❌ Failed to record audit log:', err);
        // We don't throw here to avoid failing the main operation if logging fails
        return null;
    }
}

module.exports = {
    logAction
};
