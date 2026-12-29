const Database = require('better-sqlite3');
const path = require('path');

const dbPath = path.join(__dirname, 'data/tenants/geoffrey_5JxAapIBJr04OYAxNP-As/pos.db');
const db = new Database(dbPath);

try {
    db.exec(`
        CREATE TABLE IF NOT EXISTS payments (
            id TEXT PRIMARY KEY,
            customer_id TEXT,
            amount INTEGER NOT NULL,
            payment_method TEXT,
            created_at TEXT NOT NULL
        )
    `);
    console.log('✅ Payments table created successfully');
} catch (err) {
    console.error('❌ Error:', err);
} finally {
    db.close();
}
