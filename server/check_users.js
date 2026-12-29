const { getMasterDb } = require('./lib/masterDb');
const db = getMasterDb();
const users = db.prepare('SELECT email, role FROM users').all();
console.log(JSON.stringify(users, null, 2));
// Note: masterDb module might not have a closeMasterDb exported directly or it might handle it.
// I'll just let it finish.
