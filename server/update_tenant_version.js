const Database = require('better-sqlite3');
const path = require('path');

const dbPath = path.join(__dirname, 'data/tenants/geoffrey_5JxAapIBJr04OYAxNP-As/pos.db');
const db = new Database(dbPath);

try {
    // Update to latest version to trigger all migrations
    db.pragma('user_version = 16');
    console.log('✅ Tenant database version updated to 16');
    console.log('All migrations will run automatically on next server restart');
} catch (err) {
    console.error('❌ Error:', err);
} finally {
    db.close();
}
