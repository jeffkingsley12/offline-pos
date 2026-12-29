#!/usr/bin/env node
/**
 * Complete Data Reset Script
 * WARNING: This deletes ALL data including tenants, users, sales, products, and analytics.
 * Creates a timestamped backup before deletion for safety.
 */

const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '../data');
const BACKUP_DIR = path.join(__dirname, '../backups');

function createTimestamp() {
    const now = new Date();
    return now.toISOString().replace(/[:.]/g, '-');
}

function ensureBackupDir() {
    if (!fs.existsSync(BACKUP_DIR)) {
        fs.mkdirSync(BACKUP_DIR, { recursive: true });
    }
}

function backupAndReset() {
    console.log('⚠️  DATA RESET INITIATED');
    console.log('==========================\n');

    // 1. Check if data exists
    if (!fs.existsSync(DATA_DIR)) {
        console.log('ℹ️  No data directory found. Nothing to reset.');
        return;
    }

    // 2. Create backup
    ensureBackupDir();
    const timestamp = createTimestamp();
    const backupPath = path.join(BACKUP_DIR, `backup-${timestamp}`);
    
    console.log(`📦 Creating backup at: ${backupPath}`);
    fs.mkdirSync(backupPath, { recursive: true });
    
    // Copy entire data directory recursively
    function copyRecursive(src, dest) {
        if (!fs.existsSync(src)) return;
        
        const stats = fs.statSync(src);
        if (stats.isDirectory()) {
            fs.mkdirSync(dest, { recursive: true });
            for (const entry of fs.readdirSync(src)) {
                copyRecursive(path.join(src, entry), path.join(dest, entry));
            }
        } else {
            fs.copyFileSync(src, dest);
        }
    }
    
    copyRecursive(DATA_DIR, backupPath);
    console.log(`✅ Backup created\n`);

    // 3. Delete data directories
    console.log('🗑️  Deleting data...');
    
    const subdirs = ['master', 'tenants'];
    for (const subdir of subdirs) {
        const fullPath = path.join(DATA_DIR, subdir);
        if (fs.existsSync(fullPath)) {
            fs.rmSync(fullPath, { recursive: true, force: true });
            console.log(`   Deleted: data/${subdir}/`);
        }
    }

    // Delete analytics.db if it exists at root of data
    const analyticsDb = path.join(DATA_DIR, 'analytics.db');
    if (fs.existsSync(analyticsDb)) {
        fs.unlinkSync(analyticsDb);
        console.log(`   Deleted: data/analytics.db`);
    }
    
    // Also check for WAL files
    for (const ext of ['-wal', '-shm']) {
        const walFile = analyticsDb + ext;
        if (fs.existsSync(walFile)) {
            fs.unlinkSync(walFile);
        }
    }

    console.log('\n✅ All data deleted');
    console.log(`📦 Backup preserved at: ${backupPath}`);
    console.log('\n🚀 Next steps:');
    console.log('   1. Restart the server to reinitialize fresh databases');
    console.log('   2. Create a new tenant via signup flow');
    console.log('   3. Or restore from backup if needed');
}

// Safety confirmation
if (process.argv.includes('--force') || process.argv.includes('-f')) {
    backupAndReset();
} else {
    console.log('⚠️  WARNING: This will DELETE ALL DATA');
    console.log('==========================');
    console.log('This script will:');
    console.log('  1. Create a timestamped backup');
    console.log('  2. Delete all tenant databases');
    console.log('  3. Delete master database (users, tenants)');
    console.log('  4. Delete analytics database');
    console.log('\nTo proceed, run with --force flag:');
    console.log('  node scripts/resetData.js --force');
    process.exit(0);
}
