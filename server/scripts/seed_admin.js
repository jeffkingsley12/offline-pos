const { getAnalyticsDb } = require('../lib/analyticsDb');
const bcrypt = require('bcryptjs');
const { nanoid } = require('nanoid');

async function seedAdmin() {
    const db = getAnalyticsDb();
    
    console.log('🌱 Seeding Admin...');
    
    try {
        const password = 'admin-password'; // In a real app, use an env var
        const hash = await bcrypt.hash(password, 10);
        
        db.prepare(`
            INSERT OR REPLACE INTO admins (id, email, password_hash, created_at)
            VALUES (?, ?, ?, ?)
        `).run(nanoid(), 'admin@pos.com', hash, new Date().toISOString());
        
        console.log('✅ Admin user created: admin@pos.com / admin-password');
        
        // Optional: seed some sample daily sales data for visualization
        console.log('🌱 Seeding sample analytics data...');
        const tenants = ['t_abc', 't_xyz', 't_def'];
        const now = new Date();
        
        for (let i = 0; i < 7; i++) {
            const date = new Date(now);
            date.setDate(now.getDate() - i);
            const dateStr = date.toISOString().split('T')[0];
            
            for (const tenantId of tenants) {
                const total = Math.floor(Math.random() * 500) + 100;
                const count = Math.floor(Math.random() * 10) + 2;
                
                db.prepare(`
                    INSERT OR REPLACE INTO daily_sales (tenant_id, date, total_sales, order_count)
                    VALUES (?, ?, ?, ?)
                `).run(tenantId, dateStr, total, count);
            }
        }
        
        console.log('✅ Sample data seeded');
        
    } catch (err) {
        console.error('❌ Seeding failed:', err);
    } finally {
        process.exit(0);
    }
}

seedAdmin();
