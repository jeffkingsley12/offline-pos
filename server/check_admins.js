const Database = require('better-sqlite3');
const path = require('path');
const dbPath = path.join(__dirname, '..', 'server', 'database.sqlite');
const db = new Database(dbPath);
const admins = db.prepare('SELECT id, email, name FROM super_admins').all();
console.log(JSON.stringify(admins, null, 2));
db.close();
