/**
 * Create Super Admin CLI Tool
 * 
 * Usage:
 *   node scripts/createSuperAdmin.js <email> <password> [name]
 * 
 * Example:
 *   node scripts/createSuperAdmin.js admin@example.com mypassword "Admin User"
 */

const { getMasterDb, closeMasterDb } = require('../lib/masterDb');
const bcrypt = require('bcryptjs');
const { nanoid } = require('nanoid');

const BCRYPT_SALT_ROUNDS = 12;

async function createSuperAdmin() {
    const args = process.argv.slice(2);
    
    if (args.length < 2) {
        console.log('Usage: node createSuperAdmin.js <email> <password> [name]');
        console.log('Example: node createSuperAdmin.js admin@example.com mypassword "Admin User"');
        process.exit(1);
    }
    
    const [email, password, name] = args;
    
    if (!email.includes('@')) {
        console.error('❌ Invalid email format');
        process.exit(1);
    }
    
    if (password.length < 6) {
        console.error('❌ Password must be at least 6 characters');
        process.exit(1);
    }
    
    console.log('🔑 Creating super admin...');
    
    try {
        const masterDb = getMasterDb();
        const id = nanoid();
        const passwordHash = await bcrypt.hash(password, BCRYPT_SALT_ROUNDS);
        const now = new Date().toISOString();
        
        masterDb.prepare(
            'INSERT INTO super_admins (id, email, password_hash, name, created_at) VALUES (?, ?, ?, ?, ?)'
        ).run(id, email.toLowerCase().trim(), passwordHash, name || null, now);
        
        console.log('✅ Super admin created successfully!');
        console.log('');
        console.log('   ID:', id);
        console.log('   Email:', email.toLowerCase().trim());
        console.log('   Name:', name || '(none)');
        console.log('');
        console.log('You can now log in at POST /api/super-admin-api/login');
        console.log('   { "email": "' + email.toLowerCase().trim() + '", "password": "' + password + '" }');
        
    } catch (err) {
        if (err.message && err.message.includes('UNIQUE constraint failed')) {
            console.error('❌ A super admin with this email already exists');
        } else {
            console.error('❌ Failed to create super admin:', err.message);
        }
        process.exit(1);
    } finally {
        closeMasterDb();
    }
    
    process.exit(0);
}

createSuperAdmin();
