#!/usr/bin/env node

/**
 * Standalone script to initialize the master database
 * Run with: npm run init-db
 */

const { getMasterDb, closeMasterDb } = require('../lib/masterDb');

console.log('🔧 Initializing master database...');

try {
    const db = getMasterDb();
    
    // Verify tables exist
    const tables = db.prepare(`
        SELECT name FROM sqlite_master 
        WHERE type='table' AND name IN ('tenants', 'users')
    `).all();
    
    console.log('✅ Tables created:', tables.map(t => t.name).join(', '));
    console.log('✅ Master database ready');
    
} catch (err) {
    console.error('❌ Failed to initialize master database:', err);
    process.exit(1);
} finally {
    closeMasterDb();
}
