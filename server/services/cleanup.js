const { getMasterDb } = require('../lib/masterDb');
const { closeTenantDb } = require('../lib/dbPool');

const CLEANUP_INTERVAL = 60 * 60 * 1000; // 1 hour

/**
 * Cleanup orphaned tenant databases
 * (Tenants that exist in filesystem but not in master DB)
 */
function cleanupOrphanedTenants() {
    try {
        const fs = require('fs');
        const path = require('path');
        
        const tenantDir = path.join(__dirname, '../data/tenants');
        if (!fs.existsSync(tenantDir)) {
            return;
        }
        
        const masterDb = getMasterDb();
        
        // Get all registered tenant database directories from master DB
        const validTenants = masterDb.prepare('SELECT id, db_path FROM tenants WHERE db_path IS NOT NULL').all();
        
        // Safety guard: if no registered tenants exist, skip directory cleanup to avoid catastrophic deletion.
        // This prevents the worker from wiping the entire tenants directory if the master DB is empty or corrupted.
        if (validTenants.length === 0) {
            console.warn('⚠️  No registered tenants found in master DB; skipping directory cleanup to prevent data loss.');
            return;
        }
        
        const validDirs = new Set();
        validTenants.forEach(t => {
            validDirs.add(path.resolve(path.dirname(t.db_path)));
        });
        const validLegacyIds = new Set(validTenants.map(t => t.id));
        
        let cleanedCount = 0;

        // Scan root-level legacy *.db files (pre-migration layout)
        const rootEntries = fs.readdirSync(tenantDir, { withFileTypes: true });
        for (const entry of rootEntries) {
            if (entry.isFile() && entry.name.endsWith('.db')) {
                const tenantId = entry.name.replace('.db', '');
                if (!validLegacyIds.has(tenantId)) {
                    // Recheck master DB - tenant may have been created since the initial query
                    const stillExists = masterDb.prepare(
                        'SELECT 1 FROM tenants WHERE id = ? AND db_path IS NOT NULL'
                    ).get(tenantId);
                    if (stillExists) {
                        continue;
                    }
                    closeTenantDb(tenantId);
                    const dbPath = path.join(tenantDir, entry.name);
                    try {
                        if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
                        if (fs.existsSync(dbPath + '-wal')) fs.unlinkSync(dbPath + '-wal');
                        if (fs.existsSync(dbPath + '-shm')) fs.unlinkSync(dbPath + '-shm');
                        console.log(`🧹 Cleaned up legacy orphaned tenant: ${tenantId}`);
                        cleanedCount++;
                    } catch (err) {
                        console.error(`❌ Failed to clean up legacy file ${tenantId}:`, err);
                    }
                }
            }

            // Scan subdirectories (current layout)
            if (entry.isDirectory()) {
                const dirPath = path.join(tenantDir, entry.name);
                
                // If this directory is not mapped to any known tenant's db_path, it's an orphan
                if (!validDirs.has(path.resolve(dirPath))) {
                    // Recheck master DB to confirm this directory is still orphaned (protects against
                    // race condition where tenant was created between initial query and scan)
                    const tenantIdGuess = entry.name.match(/_t_(.+)$/)?.[1];
                    
                    let isOrphan = true;
                    if (tenantIdGuess) {
                        const stillExists = masterDb.prepare(
                            'SELECT 1 FROM tenants WHERE id = ? AND db_path IS NOT NULL'
                        ).get('t_' + tenantIdGuess);
                        if (stillExists) isOrphan = false;
                    }
                    const stillMapped = masterDb.prepare(
                        'SELECT 1 FROM tenants WHERE db_path LIKE ?'
                    ).get(dirPath + '%');
                    if (stillMapped) isOrphan = false;
                    
                    if (!isOrphan) continue;

                    // Try to guess tenantId just to close any cached connections
                    if (tenantIdGuess) {
                        closeTenantDb('t_' + tenantIdGuess);
                    }

                    try {
                        fs.rmSync(dirPath, { recursive: true, force: true });
                        console.log(`🧹 Cleaned up orphaned tenant directory: ${entry.name}`);
                        cleanedCount++;
                    } catch (err) {
                        console.error(`❌ Failed to clean up directory ${entry.name}:`, err);
                    }
                }
            }
        }
        
        if (cleanedCount > 0) {
            console.log(`🧹 Cleanup complete: ${cleanedCount} orphaned tenants removed`);
        }
        
    } catch (err) {
        console.error('❌ Cleanup error:', err);
    }
}

let cleanupTimeout = null;

function scheduleCleanup() {
    cleanupTimeout = setTimeout(() => {
        cleanupOrphanedTenants();
        scheduleCleanup();
    }, CLEANUP_INTERVAL);
}

/**
 * Start periodic cleanup worker
 */
function startIdleCleanup() {
    // Run once on startup
    cleanupOrphanedTenants();
    
    // Schedule periodic cleanup using recursive setTimeout to prevent overlapping runs
    scheduleCleanup();
    
    console.log(`🧹 Cleanup worker started (${CLEANUP_INTERVAL}ms interval)`);
}

/**
 * Stop periodic cleanup worker
 */
function stopIdleCleanup() {
    if (cleanupTimeout) {
        clearTimeout(cleanupTimeout);
        cleanupTimeout = null;
    }
}

module.exports = {
    cleanupOrphanedTenants,
    startIdleCleanup,
    stopIdleCleanup
};