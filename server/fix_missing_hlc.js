const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const tenantDir = path.join(__dirname, 'data/tenants');
const files = fs.readdirSync(tenantDir).filter(f => f.endsWith('.db'));

console.log(`Found ${files.length} tenant databases`);

for (const file of files) {
    const dbPath = path.join(tenantDir, file);
    console.log(`\nProcessing ${file}...`);
    
    try {
        const db = new Database(dbPath);
        const version = db.pragma('user_version', { simple: true });
        console.log(`  Version: ${version}`);
        
        // Check products table
        const columns = db.prepare('PRAGMA table_info(products)').all();
        const hasUpdatedHlc = columns.some(c => c.name === 'updated_hlc');
        console.log(`  Has updated_hlc on products: ${hasUpdatedHlc}`);
        
        if (!hasUpdatedHlc) {
            console.log('  Adding updated_hlc column to products...');
            try {
                db.exec("ALTER TABLE products ADD COLUMN updated_hlc TEXT DEFAULT '0:0:0'");
                console.log('  ✅ Added successfully');
            } catch (e) {
                console.error('  ❌ Error:', e.message);
            }
        }
        
        // Check sales table
        const salesColumns = db.prepare('PRAGMA table_info(sales)').all();
        const hasSalesHlc = salesColumns.some(c => c.name === 'updated_hlc');
        console.log(`  Has updated_hlc on sales: ${hasSalesHlc}`);
        
        if (!hasSalesHlc) {
            console.log('  Adding updated_hlc column to sales...');
            try {
                db.exec("ALTER TABLE sales ADD COLUMN updated_hlc TEXT DEFAULT '0:0:0'");
                console.log('  ✅ Added successfully');
            } catch (e) {
                console.error('  ❌ Error:', e.message);
            }
        }
        
        // Update user_version to 18
        db.pragma('user_version = 18');
        console.log('  Updated version to 18');
        
        db.close();
    } catch (err) {
        console.error(`  ❌ Failed to process ${file}:`, err.message);
    }
}

console.log('\nDone!');
