const Database = require('better-sqlite3');
const path = require('path');

const dbPath = path.join(__dirname, 'data/tenants/geoffrey_5JxAapIBJr04OYAxNP-As/pos.db');
const db = new Database(dbPath);

try {
    db.exec(`
        CREATE TABLE IF NOT EXISTS customers (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            phone TEXT,
            email TEXT,
            credit_limit INTEGER DEFAULT 0,
            total_debt INTEGER DEFAULT 0,
            deleted_at TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        )
    `);
    console.log('✅ Customers table created successfully');
    
    // Update user_version to 8
    db.pragma('user_version = 8');
    console.log('✅ Database version updated to 8');
} catch (err) {
    console.error('❌ Error:', err);
} finally {
    db.close();
}
