const { getOrCreateTenantDb } = require('./lib/dbPool');
const { getMasterDb } = require('./lib/masterDb');

async function main() {
    // Check schema for all tenant databases
    const masterDb = getMasterDb();
    const tenants = masterDb.prepare('SELECT id, name FROM tenants').all();

    console.log(`Found ${tenants.length} tenants`);

    for (const tenant of tenants) {
        try {
            const db = await getOrCreateTenantDb(tenant.id);
            
            // Get outbox_events columns
            const columns = db.prepare(`PRAGMA table_info(outbox_events)`).all();
            console.log(`\nTenant ${tenant.name} (${tenant.id}):`);
            console.log('outbox_events columns:', columns.map(c => c.name).join(', '));
            
            // Check if tenant_id column exists
            const hasTenantId = columns.some(c => c.name === 'tenant_id');
            console.log('Has tenant_id column:', hasTenantId);
            
        } catch (err) {
            console.error(`Error checking tenant ${tenant.id}:`, err.message);
        }
    }
}

main().then(() => process.exit(0)).catch(err => {
    console.error(err);
    process.exit(1);
});
