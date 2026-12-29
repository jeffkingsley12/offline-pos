const Database = require('better-sqlite3');
const path = require('path');

const DATA_DIR = path.resolve(__dirname, 'data');
const MASTER_DB_PATH = path.join(DATA_DIR, 'master', 'master.db');

try {
    const masterDb = new Database(MASTER_DB_PATH);
    const tenants = masterDb.prepare('SELECT id, name, db_path FROM tenants').all();

    console.log(`🔍 Found ${tenants.length} tenants.`);

    for (const tenant of tenants) {
        let tenantDbPath = tenant.db_path;
        
        // If db_path is not absolute, resolve it relative to server root
        if (tenantDbPath && !path.isAbsolute(tenantDbPath)) {
            tenantDbPath = path.resolve(__dirname, tenantDbPath);
        }
        
        // Fallback if db_path is missing in master DB
        if (!tenantDbPath) {
             console.log(`⚠️ Tenant ${tenant.id} has no db_path in master DB. Skipping.`);
             continue;
        }

        try {
            const db = new Database(tenantDbPath);
            const rows = db.prepare("SELECT id, name, sku, stock, version FROM products WHERE sku = 'TST-001' OR name LIKE '%Test Product%'").all();
            
            console.log(`\n🏢 Tenant: ${tenant.id} (${tenant.name})`);
            if (rows.length > 0) {
                console.table(rows);
            } else {
                console.log('No matching products found.');
                // List some products to be sure we are in the right DB
                const sample = db.prepare("SELECT id, name, sku, stock FROM products LIMIT 5").all();
                console.log('Sample products:');
                console.table(sample);
            }
            db.close();
        } catch (e) {
             console.warn(`⚠️ Could not check tenant ${tenant.id} at ${tenantDbPath}: ${e.message}`);
        }
    }

    masterDb.close();
} catch (err) {
    console.error('❌ Failed to open master DB:', err.message);
}
