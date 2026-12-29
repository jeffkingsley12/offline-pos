const { getMasterDb } = require('./masterDb');
const db = getMasterDb();
console.log('Events columns:', db.prepare('PRAGMA table_info(events)').all().map(c => c.name));
