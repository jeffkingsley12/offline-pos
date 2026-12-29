const { nanoid } = require('nanoid');
const { getOrCreateTenantDb, closeDb } = require('../lib/dbPool');
const { getMasterDb } = require('../lib/masterDb');

/**
 * Provision a new tenant database
 * @param {string} tenantId - The predefined tenant ID
 * @param {string} businessName - The name of the business
 * @returns {Object} - { tenantId, db }
 */
async function provisionTenant(tenantId, businessName) {
    // Create tenant database with schema
    const db = await getOrCreateTenantDb(tenantId);
    
    // Persist db_path to master DB for cleanup and management
    const masterDb = getMasterDb();
    const dbPath = db.name; // better-sqlite3 exposes the file path on db.name
    masterDb.prepare('UPDATE tenants SET db_path = ? WHERE id = ?').run(dbPath, tenantId);
    
    console.log(`✅ Tenant provisioned: ${tenantId} (${businessName})`);
    
    return { tenantId, db };
}

/**
 * Check if a tenant exists in the master database.
 *
 * @param {string} tenantId
 * @returns {boolean}
 */
function tenantExists(tenantId) {
    const masterDb = getMasterDb();
    const tenant = masterDb.prepare('SELECT id FROM tenants WHERE id = ?').get(tenantId);
    return !!tenant;
}

/**
 * Delete a tenant (removes DB files, closes cached connection, removes master
 * DB records if present).
 *
 * @param {string} tenantId
 * @returns {boolean}
 */
function deleteTenant(tenantId) {
    const fs = require('fs');
    const path = require('path');
    // Close connection if cached
    closeDb(tenantId);

    let deleted = false;
    const masterDb = getMasterDb();
    const tenant = masterDb.prepare('SELECT name, db_path FROM tenants WHERE id = ?').get(tenantId);
    
    if (tenant) {
        // Remove tenant database files FIRST, before removing master DB record
        // This ensures we don't lose track of files to delete if process crashes
        if (tenant.db_path) {
            try {
                const storeDir = path.dirname(tenant.db_path);
                if (fs.existsSync(storeDir)) {
                    fs.rmSync(storeDir, { recursive: true, force: true });
                    console.log(`🗑️  Deleted tenant directory: ${storeDir}`);
                    deleted = true;
                }
            } catch (err) {
                console.error(`❌ Failed to delete subdirectory for tenant ${tenantId}:`, err);
                // Abort deletion - don't remove master record if files couldn't be deleted
                throw err;
            }
        }
        
        // Legacy flat-file path (pre-migration databases)
        const tenantDir = path.join(__dirname, '../data/tenants');
        const legacyPath = path.join(tenantDir, `${tenantId}.db`);
        try {
            if (fs.existsSync(legacyPath)) {
                fs.unlinkSync(legacyPath);
                if (fs.existsSync(legacyPath + '-wal')) fs.unlinkSync(legacyPath + '-wal');
                if (fs.existsSync(legacyPath + '-shm')) fs.unlinkSync(legacyPath + '-shm');
                console.log(`🗑️  Deleted legacy tenant file: ${legacyPath}`);
                deleted = true;
            }
        } catch (err) {
            console.error(`❌ Failed to delete legacy file for tenant ${tenantId}:`, err);
            throw err;
        }
        
        // Only after successful file deletion, remove master DB record
        masterDb.prepare('DELETE FROM tenants WHERE id = ?').run(tenantId);
    }

    console.log(`🗑️  Tenant deleted: ${tenantId}`);
    return deleted;
}

module.exports = {
    provisionTenant,
    tenantExists,
    deleteTenant
};
