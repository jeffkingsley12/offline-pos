const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
const { getMasterDb, MASTER_DB_PATH } = require('./masterDb');
const { getAnalyticsDb } = require('./analyticsDb');

// BATCH_SIZE for concurrent tenant backup processing
const BATCH_SIZE = 10;
const BACKUP_DIR = path.join(__dirname, '../data/backups');

let backupTimer = null;

/**
 * Ensures backup directory exists
 */
function ensureBackupDir() {
    if (!fs.existsSync(BACKUP_DIR)) {
        fs.mkdirSync(BACKUP_DIR, { recursive: true });
    }
    return BACKUP_DIR;
}

/**
 * Backup a specific database to a file
 */
async function backupDb(db, label) {
    ensureBackupDir();

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupPath = path.join(BACKUP_DIR, `${label}_${timestamp}.db`);

    console.log(`💾 Starting backup for ${label}...`);
    
    try {
        await db.backup(backupPath);
        console.log(`✅ Backup complete: ${backupPath}`);
        return backupPath;
    } catch (err) {
        console.error(`❌ Backup failed for ${label}:`, err);
        throw err;
    }
}

/**
 * Backup a tenant DB by path (bypasses cache to avoid evicting active connections)
 */
async function backupTenantByPath(dbPath, label) {
    const db = new Database(dbPath, { readonly: true });
    try {
        const result = await backupDb(db, label);
        return result;
    } finally {
        db.close();
    }
}

/**
 * Remove backup files older than maxAgeDays
 */
function cleanOldBackups(maxAgeDays = 7) {
    if (!fs.existsSync(BACKUP_DIR)) return;
    const now = Date.now();
    const maxAgeMs = maxAgeDays * 24 * 60 * 60 * 1000;

    try {
        const files = fs.readdirSync(BACKUP_DIR);
        for (const file of files) {
            if (!file.endsWith('.db')) continue;
            const filePath = path.join(BACKUP_DIR, file);
            try {
                const stat = fs.statSync(filePath);
                if (now - stat.mtimeMs > maxAgeMs) {
                    fs.unlinkSync(filePath);
                    console.log(`🧹 Purged old backup: ${file}`);
                }
            } catch (err) {
                console.warn(`Could not check/delete backup file ${file}:`, err.message);
            }
        }
    } catch (err) {
        console.error('Failed to clean old backups:', err);
    }
}

/**
 * Backup all critical databases
 * Uses direct connections for tenants to avoid cache thrashing
 */
async function backupAll() {
    console.log('🏁 Starting full system backup...');
    ensureBackupDir();
    const backedUpFiles = [];

    const masterFile = await backupDb(getMasterDb(), 'master');
    backedUpFiles.push(masterFile);

    try {
        const analyticsFile = await backupDb(getAnalyticsDb(), 'analytics');
        backedUpFiles.push(analyticsFile);
    } catch (err) {
        console.warn('Analytics DB backup skipped or failed:', err.message);
    }

    const masterDb = getMasterDb();
    const tenants = masterDb.prepare('SELECT id, name, db_path FROM tenants WHERE status = ?').all('active');

    // Batch processing to maximize I/O throughput without exhausting memory
    for (let i = 0; i < tenants.length; i += BATCH_SIZE) {
        const batch = tenants.slice(i, i + BATCH_SIZE);

        await Promise.all(batch.map(async (tenant) => {
            if (!tenant.db_path || !fs.existsSync(tenant.db_path)) return;

            // Bypass the LRU pool completely
            const directDb = new Database(tenant.db_path, { readonly: true });
            const label = `tenant_${tenant.name.replace(/[^a-z0-9]/gi, '_')}_${tenant.id}`;

            try {
                const f = await backupDb(directDb, label);
                backedUpFiles.push(f);
            } finally {
                directDb.close(); // Clean up immediately to free file descriptors
            }
        }));
    }

    // Clean up backups older than 7 days
    cleanOldBackups(7);

    console.log(`🎉 Full system backup completed (${backedUpFiles.length} files)`);
    return backedUpFiles;
}

/**
 * Start recurring background backup scheduler
 */
function startBackupScheduler(intervalMs = 6 * 60 * 60 * 1000) {
    if (backupTimer) return;
    console.log(`⏰ SQLite backup scheduler initialized (interval: ${intervalMs / (60 * 60 * 1000)} hours)`);

    // Run initial backup 2 minutes after startup
    const initialTimeout = setTimeout(() => {
        backupAll().catch(err => console.error('Initial scheduled backup error:', err));
    }, 2 * 60 * 1000);
    initialTimeout.unref();

    backupTimer = setInterval(() => {
        backupAll().catch(err => console.error('Scheduled backup error:', err));
    }, intervalMs);
    backupTimer.unref();
}

/**
 * Stop background backup scheduler
 */
function stopBackupScheduler() {
    if (backupTimer) {
        clearInterval(backupTimer);
        backupTimer = null;
        console.log('🛑 Backup scheduler stopped');
    }
}

/**
 * List available backups
 */
function listBackups() {
    ensureBackupDir();
    try {
        const files = fs.readdirSync(BACKUP_DIR);
        return files
            .filter(f => f.endsWith('.db'))
            .map(file => {
                const stat = fs.statSync(path.join(BACKUP_DIR, file));
                return {
                    file,
                    sizeBytes: stat.size,
                    createdAt: stat.mtime
                };
            })
            .sort((a, b) => b.createdAt - a.createdAt);
    } catch (err) {
        return [];
    }
}

module.exports = {
    backupDb,
    backupTenantByPath,
    backupAll,
    cleanOldBackups,
    startBackupScheduler,
    stopBackupScheduler,
    listBackups,
    BACKUP_DIR
};
