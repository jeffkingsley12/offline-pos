/**
 * Admin IndexedDB - Separate DB for superadmin caching
 * Uses native IndexedDB (no external dependencies)
 */

const DB_NAME    = 'superadmin_cache';
const DB_VERSION = 1;

let dbPromise        = null;
let clearInProgress  = false;

function openDB() {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, DB_VERSION);

        request.onerror = () => reject(request.error);

        request.onsuccess = () => {
            const db = request.result;

            // When another tab upgrades the DB to a newer version, the browser
            // fires `onversionchange` on every open connection and expects it to
            // close.  Without this handler the upgrading tab stalls indefinitely.
            db.onversionchange = () => {
                db.close();
                dbPromise = null;
            };

            resolve(db);
        };

        request.onupgradeneeded = (event) => {
            const db = event.target.result;
            if (!db.objectStoreNames.contains('tenants'))    db.createObjectStore('tenants');
            if (!db.objectStoreNames.contains('admins'))     db.createObjectStore('admins');
            if (!db.objectStoreNames.contains('system_logs')) db.createObjectStore('system_logs');
        };
    });
}

async function getDB() {
    if (clearInProgress) {
        throw new Error('Cannot access database while clear operation is in progress');
    }
    if (!dbPromise) {
        dbPromise = openDB();
    }
    return dbPromise;
}

export const adminIDB = {
    async get(store, key) {
        const db = await getDB();
        return new Promise((resolve, reject) => {
            const tx  = db.transaction(store, 'readonly');
            const req = tx.objectStore(store).get(key);
            req.onsuccess  = () => resolve(req.result);
            req.onerror    = () => reject(req.error);
            // Surface transaction-level abort errors (e.g., storage quota exceeded).
            tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
        });
    },

    async set(store, key, val) {
        const db = await getDB();
        return new Promise((resolve, reject) => {
            const tx  = db.transaction(store, 'readwrite');
            const req = tx.objectStore(store).put(val, key);

            // Resolve on tx.oncomplete, NOT req.onsuccess.
            // The IDB spec guarantees durability only after the transaction commits.
            // Resolving on onsuccess could return before the write is persisted to
            // disk — if the browser crashes between onsuccess and commit, the write
            // is lost.
            req.onerror   = () => reject(req.error);
            tx.oncomplete = () => resolve();
            tx.onerror    = () => reject(tx.error);
            tx.onabort    = () => reject(tx.error || new Error('Transaction aborted'));
        });
    },

    async clear() {
        if (clearInProgress) {
            throw new Error('Clear operation already in progress');
        }
        clearInProgress = true;
        try {
            // Always use openDB() directly to avoid getDB() throwing on
            // clearInProgress, and to get a fresh connection (the existing
            // dbPromise connection may be in an error state).
            const db     = await openDB();
            const stores = ['tenants', 'admins', 'system_logs'];

            for (const storeName of stores) {
                // Wait for tx.oncomplete, not req.onsuccess, to ensure each
                // store is fully cleared before moving to the next.
                await new Promise((resolve, reject) => {
                    const tx  = db.transaction(storeName, 'readwrite');
                    const req = tx.objectStore(storeName).clear();

                    req.onerror   = () => reject(req.error);
                    tx.oncomplete = () => resolve();
                    tx.onerror    = () => reject(tx.error);
                    tx.onabort    = () => reject(tx.error || new Error('Transaction aborted'));
                });
            }

            // Close the temporary connection and invalidate the cached promise so
            // the next getDB() call opens a fresh, healthy connection.
            db.close();
            dbPromise = null;
        } finally {
            clearInProgress = false;
        }
    }
};

export default adminIDB;
