/**
 * IndexedDB Layer for Offline-First POS
 * Stores products, sales, and pending changes for sync
 */

const DB_VERSION = 9; // Incremented for DAG operations/dependencies stores

// Get tenant-scoped DB name to ensure isolation between tenants on same browser
function getTenantDBName() {
    // Get tenantId from localStorage (set during login)
    const userStr = typeof localStorage !== 'undefined' ? localStorage.getItem('user') : null;
    if (userStr) {
        try {
            const user = JSON.parse(userStr);
            if (user.tenantId) {
                return `pos_offline_${user.tenantId}`;
            }
        } catch (e) {
            console.error('Failed to parse user for tenant DB name:', e);
        }
    }
    // Fallback for users not logged in yet (should be rare)
    return 'pos_offline_no_tenant';
}

const STORES = {
    PRODUCTS: 'products',
    SALES: 'sales',
    PENDING_CHANGES: 'pending_changes',
    SYNC_STATE: 'sync_state',
    META: 'meta',
    CUSTOMERS: 'customers',
    PAYMENTS: 'payments',
    SETTINGS: 'settings',
    LEDGER: 'ledger',
    AUDIT_LOGS: 'audit_logs',
    INBOUND_DELIVERIES: 'inbound_deliveries', // B2B marketplace deliveries (retailer view)
    OUTBOUND_DELIVERIES: 'outbound_deliveries', // B2B marketplace deliveries (supplier view)
    ID_MAPPING: 'id_mapping', // Local ID → Server ID mapping for causal sync
    DAG_OPERATIONS: 'dag_operations', // DAG operation nodes
    DAG_DEPENDENCIES: 'dag_dependencies' // DAG dependency edges
};

let dbPromise = null;
let currentDBName = null;

export function getDB() {
    const dbName = getTenantDBName();
    
    // If tenant changed, reset and open new database
    if (currentDBName && currentDBName !== dbName) {
        console.log(`🔄 Tenant changed: ${currentDBName} -> ${dbName}`);
        // FIX (H-2): Close the old DB connection before nulling the promise.
        // An orphaned connection holds a lock on the old tenant database,
        // blocking any subsequent upgrade or delete attempt indefinitely.
        if (dbPromise) {
            dbPromise.then(db => { try { db.close(); } catch {} }).catch(() => {});
        }
        dbPromise = null;
        // Clear in-memory caches for old tenant
        barcodeCache.clear();
        idCache.clear();
        cacheBuildPromise = null;
    }
    currentDBName = dbName;
    
    if (dbPromise) return dbPromise;
    
    dbPromise = openDatabaseWithRetry();
    return dbPromise;
}

async function openDatabaseWithRetry() {
    const dbName = getTenantDBName();
    
    try {
        return await openDatabase();
    } catch (error) {
        // Handle VersionError: cached JS bundle trying to open older DB version
        // or a manual version mismatch during development.
        if (error?.name === 'VersionError' || error?.message?.includes('version')) {
            console.warn(`🔄 IndexedDB version mismatch detected: ${error.message}.`);
            console.warn('⚠️ Safely preserving local offline data before database recreation.');
            
            // Attempt to salvage any pending changes from the existing DB prior to deletion
            try {
                const oldDbReq = indexedDB.open(dbName);
                await new Promise((resolve) => {
                    oldDbReq.onsuccess = () => {
                        const oldDb = oldDbReq.result;
                        if (oldDb.objectStoreNames.contains(STORES.PENDING_CHANGES)) {
                            const tx = oldDb.transaction(STORES.PENDING_CHANGES, 'readonly');
                            const req = tx.objectStore(STORES.PENDING_CHANGES).getAll();
                            req.onsuccess = () => {
                                const pendingBackup = req.result;
                                if (pendingBackup && pendingBackup.length > 0 && typeof localStorage !== 'undefined') {
                                    localStorage.setItem(`pos_backup_pending_${dbName}`, JSON.stringify(pendingBackup));
                                    console.log(`💾 Backed up ${pendingBackup.length} pending changes to localStorage`);
                                }
                                oldDb.close();
                                resolve();
                            };
                            req.onerror = () => { oldDb.close(); resolve(); };
                        } else {
                            oldDb.close();
                            resolve();
                        }
                    };
                    oldDb.onerror = () => resolve();
                });
            } catch (backupErr) {
                console.warn('Could not read existing DB prior to reset:', backupErr.message);
            }

            try {
                // Wrap deleteDatabase in a promise to ensure it completes before retrying
                await new Promise((resolve, reject) => {
                    const deleteRequest = indexedDB.deleteDatabase(dbName);
                    
                    deleteRequest.onsuccess = () => {
                        console.log('🗑️ Old database deleted successfully');
                        resolve();
                    };
                    
                    deleteRequest.onerror = () => {
                        console.error('❌ Failed to delete old database');
                        reject(deleteRequest.error);
                    };
                    
                    deleteRequest.onblocked = () => {
                        console.warn('🛑 Database deletion BLOCKED. Please close all other tabs of this application.');
                        // Notify user if possible
                        if (typeof window !== 'undefined') {
                            alert('Application update required. Please close all other tabs of this POS to continue.');
                        }
                        // We can't proceed while blocked, so we reject to the top-level handler
                        reject(new Error('DATABASE_DELETION_BLOCKED'));
                    };
                });

                // Wait a bit for the filesystem to settle
                await new Promise(r => setTimeout(r, 250));
                
                console.log('✨ Recreating database at current version...');
                const newDb = await openDatabase();

                // Restore salvaged pending changes if any were backed up
                try {
                    const saved = typeof localStorage !== 'undefined' ? localStorage.getItem(`pos_backup_pending_${dbName}`) : null;
                    if (saved) {
                        const restoredOps = JSON.parse(saved);
                        if (Array.isArray(restoredOps) && restoredOps.length > 0) {
                            const tx = newDb.transaction(STORES.PENDING_CHANGES, 'readwrite');
                            const store = tx.objectStore(STORES.PENDING_CHANGES);
                            for (const op of restoredOps) {
                                delete op.local_id; // allow autoIncrement
                                store.add(op);
                            }
                            await new Promise((res, rej) => {
                                tx.oncomplete = res;
                                tx.onerror = rej;
                            });
                            console.log(`✅ Restored ${restoredOps.length} pending offline operations after database reset!`);
                            localStorage.removeItem(`pos_backup_pending_${dbName}`);
                        }
                    }
                } catch (restoreErr) {
                    console.error('Failed to restore backed up pending changes:', restoreErr);
                }

                return newDb;
            } catch (recoveryError) {
                console.error('❌ Recovery failed:', recoveryError);
                throw recoveryError;
            }
        }
        throw error;
    }
}

function openDatabase() {
    const dbName = getTenantDBName();
    
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(dbName, DB_VERSION);
        
        request.onerror = () => {
            // Clear the cached promise so the next caller can retry opening the
            // database rather than permanently receiving the same rejection.
            dbPromise = null;
            reject(request.error);
        };
        request.onsuccess = () => resolve(request.result);

        request.onblocked = () => {
            console.warn('IndexedDB upgrade blocked - closing other connections');
        };
        
        request.onupgradeneeded = (event) => {
            const db = event.target.result;
            
            // Products store
            if (!db.objectStoreNames.contains(STORES.PRODUCTS)) {
                const productStore = db.createObjectStore(STORES.PRODUCTS, { keyPath: 'id' });
                productStore.createIndex('sync_status', 'sync_status', { unique: false });
                productStore.createIndex('updated_at', 'updated_at', { unique: false });
                productStore.createIndex('barcode', 'barcode', { unique: false });
            }
            
            // Sales store
            if (!db.objectStoreNames.contains(STORES.SALES)) {
                const salesStore = db.createObjectStore(STORES.SALES, { keyPath: 'id' });
                salesStore.createIndex('sync_status', 'sync_status', { unique: false });
                salesStore.createIndex('created_at', 'created_at', { unique: false });
            }
            
            // Pending changes queue (for reliable sync)
            if (!db.objectStoreNames.contains(STORES.PENDING_CHANGES)) {
                const changeStore = db.createObjectStore(STORES.PENDING_CHANGES, { 
                    keyPath: 'local_id',
                    autoIncrement: true 
                });
                changeStore.createIndex('entity_type', 'entity_type', { unique: false });
                changeStore.createIndex('entity_id', 'entity_id', { unique: false });
                changeStore.createIndex('timestamp', 'timestamp', { unique: false });
            }
            
            // Sync state tracking
            if (!db.objectStoreNames.contains(STORES.SYNC_STATE)) {
                db.createObjectStore(STORES.SYNC_STATE, { keyPath: 'key' });
            }
            
            // Meta store
            if (!db.objectStoreNames.contains(STORES.META)) {
                db.createObjectStore(STORES.META, { keyPath: 'key' });
            }

            // Customers store
            if (!db.objectStoreNames.contains(STORES.CUSTOMERS)) {
                const customerStore = db.createObjectStore(STORES.CUSTOMERS, { keyPath: 'id' });
                customerStore.createIndex('sync_status', 'sync_status', { unique: false });
                customerStore.createIndex('phone', 'phone', { unique: false });
            }

            // Payments store
            if (!db.objectStoreNames.contains(STORES.PAYMENTS)) {
                const paymentStore = db.createObjectStore(STORES.PAYMENTS, { keyPath: 'id' });
                paymentStore.createIndex('sync_status', 'sync_status', { unique: false });
                paymentStore.createIndex('customer_id', 'customer_id', { unique: false });
                paymentStore.createIndex('created_at', 'created_at', { unique: false });
            }

            // Settings store
            if (!db.objectStoreNames.contains(STORES.SETTINGS)) {
                const settingsStore = db.createObjectStore(STORES.SETTINGS, { keyPath: 'key' });
                settingsStore.createIndex('sync_status', 'sync_status', { unique: false });
            }

            // Ledger store
            if (!db.objectStoreNames.contains(STORES.LEDGER)) {
                const ledgerStore = db.createObjectStore(STORES.LEDGER, { keyPath: 'id' });
                ledgerStore.createIndex('sync_status', 'sync_status', { unique: false });
                ledgerStore.createIndex('type', 'type', { unique: false });
                ledgerStore.createIndex('created_at', 'created_at', { unique: false });
                ledgerStore.createIndex('reference_id', 'reference_id', { unique: false });
            }

            // Inbound deliveries store (B2B marketplace)
            if (!db.objectStoreNames.contains(STORES.INBOUND_DELIVERIES)) {
                const deliveryStore = db.createObjectStore(STORES.INBOUND_DELIVERIES, { keyPath: 'id' });
                deliveryStore.createIndex('status', 'status', { unique: false });
                deliveryStore.createIndex('supplier_id', 'supplier_id', { unique: false });
                deliveryStore.createIndex('created_at', 'created_at', { unique: false });
                deliveryStore.createIndex('order_id', 'order_id', { unique: false });
            }

            // Outbound deliveries store (B2B supplier fulfillment)
            if (!db.objectStoreNames.contains(STORES.OUTBOUND_DELIVERIES)) {
                const outboundStore = db.createObjectStore(STORES.OUTBOUND_DELIVERIES, { keyPath: 'id' });
                outboundStore.createIndex('status', 'status', { unique: false });
                outboundStore.createIndex('retailer_id', 'retailer_id', { unique: false });
                outboundStore.createIndex('created_at', 'created_at', { unique: false });
                outboundStore.createIndex('order_id', 'order_id', { unique: false });
                outboundStore.createIndex('priority', 'priority', { unique: false });
            }

            // ID mapping store for causal sync (local_id → server_id)
            if (!db.objectStoreNames.contains(STORES.ID_MAPPING)) {
                const mappingStore = db.createObjectStore(STORES.ID_MAPPING, { keyPath: 'local_id' });
                mappingStore.createIndex('entity_type', 'entity_type', { unique: false });
                mappingStore.createIndex('server_id', 'server_id', { unique: false });
            }

            // Audit Logs store
            if (!db.objectStoreNames.contains(STORES.AUDIT_LOGS)) {
                const auditStore = db.createObjectStore(STORES.AUDIT_LOGS, { keyPath: 'id' });
                auditStore.createIndex('sync_status', 'sync_status', { unique: false });
                auditStore.createIndex('created_at', 'created_at', { unique: false });
            }

            // DAG Operations store (for distributed state replication)
            if (!db.objectStoreNames.contains(STORES.DAG_OPERATIONS)) {
                const opStore = db.createObjectStore(STORES.DAG_OPERATIONS, { keyPath: 'id' });
                opStore.createIndex('entity', 'entity', { unique: false });
                opStore.createIndex('entity_id', 'entity_id', { unique: false });
                opStore.createIndex('type', 'type', { unique: false });
                opStore.createIndex('status', 'status', { unique: false });
                opStore.createIndex('ts', 'ts', { unique: false });
                opStore.createIndex('partition', 'partition', { unique: false }); // Per-entity DAG partition
            }

            // DAG Dependencies store (edges between operations)
            if (!db.objectStoreNames.contains(STORES.DAG_DEPENDENCIES)) {
                const depStore = db.createObjectStore(STORES.DAG_DEPENDENCIES, { keyPath: 'id', autoIncrement: true });
                depStore.createIndex('op_id', 'op_id', { unique: false });
                depStore.createIndex('depends_on', 'depends_on', { unique: false });
            }
        };
    });
}


// Generic operations
async function getAll(storeName, indexName = null) {
    const db = await getDB();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const store = tx.objectStore(storeName);
        const request = indexName ? store.index(indexName).getAll() : store.getAll();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
        tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
    });
}

async function getById(storeName, id) {
    const db = await getDB();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const request = tx.objectStore(storeName).get(id);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
        tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
    });
}

async function put(storeName, data) {
    const db = await getDB();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        const request = tx.objectStore(storeName).put(data);
        // Capture the generated/provided key from the write request but resolve
        // only when the transaction commits.  Resolving on request.onsuccess
        // would return before the write is durable — if the browser crashes
        // between onsuccess and the transaction commit, the record is lost.
        let key;
        request.onsuccess = () => { key = request.result; };
        request.onerror = () => reject(request.error);
        tx.oncomplete = () => resolve(key);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
    });
}

async function deleteItem(storeName, id) {
    const db = await getDB();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        const request = tx.objectStore(storeName).delete(id);
        request.onerror = () => reject(request.error);
        // Resolve on tx.oncomplete for the same durability reason as put().
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
    });
}

async function clear(storeName) {
    const db = await getDB();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        const request = tx.objectStore(storeName).clear();
        request.onerror = () => reject(request.error);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
    });
}

async function getByIndex(storeName, indexName, value) {
    const db = await getDB();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const index = tx.objectStore(storeName).index(indexName);
        const request = index.getAll(value);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
        tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
    });
}

// In-memory caches for fast lookups
let barcodeCache = new Map(); // barcode -> product
let idCache = new Map(); // id -> product
// Holds the in-flight build promise to prevent concurrent re-builds when
// multiple callers hit an uninitialised cache simultaneously.
let cacheBuildPromise = null;

// Products API
export const productStore = {
    async getAll() {
        return getAll(STORES.PRODUCTS);
    },
    
    // Build in-memory caches for O(1) lookups
    async buildCaches() {
        // If a build is already in progress, wait for it rather than starting
        // a second concurrent build that would produce duplicate IDB reads and
        // leave the caches in an inconsistent state.
        if (cacheBuildPromise) return cacheBuildPromise;
        
        cacheBuildPromise = (async () => {
            const products = await this.getAll();
            barcodeCache.clear();
            idCache.clear();
            
            products.forEach(product => {
                if (product.sync_status !== 'deleting') {
                    idCache.set(product.id, product);
                    if (product.barcode) {
                        barcodeCache.set(product.barcode, product);
                    }
                }
            });
            
            console.log(`📦 Cache built: ${barcodeCache.size} barcodes, ${idCache.size} products`);
        })();

        try {
            await cacheBuildPromise;
        } finally {
            // Clear the promise reference after completion (success or failure)
            // so a future invalidation + rebuild works correctly.
            cacheBuildPromise = null;
        }
    },
    
    // Fast O(1) barcode lookup from memory
    async findByBarcodeCached(barcode) {
        if (!idCache.size && !cacheBuildPromise) {
            await this.buildCaches();
        } else if (cacheBuildPromise) {
            await cacheBuildPromise;
        }
        return barcodeCache.get(barcode) || null;
    },
    
    // Fast O(1) id lookup from memory
    async getByIdCached(id) {
        if (!idCache.size && !cacheBuildPromise) {
            await this.buildCaches();
        } else if (cacheBuildPromise) {
            await cacheBuildPromise;
        }
        return idCache.get(id) || null;
    },
    
    // Invalidate caches when data changes
    invalidateCaches() {
        cacheBuildPromise = null;
        barcodeCache.clear();
        idCache.clear();
    },
    
    async getById(id) {
        return getById(STORES.PRODUCTS, id);
    },
    
    async save(product, isLocalChange = true, options = {}) {
        const { baseline: providedBaseline = null } = options;
        const now = new Date().toISOString();
        // Generate HLC for causal ordering if this is a local change
        let updated_hlc = product.updated_hlc;
        if (isLocalChange && typeof window !== 'undefined' && window.__hlc) {
            try {
                updated_hlc = window.__hlc.now();
            } catch (e) {
                // HLC not initialized, fall back to undefined
            }
        }
        const record = {
            ...product,
            sync_status: isLocalChange ? 'pending' : 'synced',
            local_updated_at: now,
            // For local changes stamp with current wall-clock so the UI reflects the
            // edit time immediately.  For server-received changes, keep the server's
            // authoritative updated_at; overwriting it with now would corrupt
            // updated_at-based ordering, display ("last modified"), and any secondary
            // conflict tiebreakers that fall back from HLC to updated_at.
            updated_at: isLocalChange ? now : (product.updated_at || now),
            updated_hlc
        };

        // Capture baseline state BEFORE saving the new record
        // FIX: Use provided baseline if available (from saveProduct), otherwise fetch from DB
        const baseline = providedBaseline || await this.getById(product.id);
        
        await put(STORES.PRODUCTS, record);
        
        // Update cache immediately
        if (idCache.size || barcodeCache.size) {
            idCache.set(product.id, record);
            if (product.barcode) {
                barcodeCache.set(product.barcode, record);
            }
        }
        
        if (isLocalChange) {
            console.log(`🔍 [DEBUG idb] Adding pending change for product ${product.id}: stock=${record.stock} (baseline stock=${baseline?.stock || 0}, isInventoryAdjustment=${options.isInventoryAdjustment})`);
            // FIX (H-3): Route through the public pendingChangesStore.addPendingChange()
            // so all records have a consistent schema (both 'type' and 'operation' fields).
            await pendingChangesStore.addPendingChange('product', product.id, 'upsert', record, { 
                baseline,
                isInventoryAdjustment: options.isInventoryAdjustment 
            });
        }
        
        return record;
    },
    
    async delete(id) {
        const product = await this.getById(id);
        if (product) {
            // Remove from cache
            if (idCache.size || barcodeCache.size) {
                idCache.delete(id);
                if (product.barcode) {
                    barcodeCache.delete(product.barcode);
                }
            }
            
            // Generate HLC for delete operation
            let updated_hlc = product.updated_hlc;
            if (typeof window !== 'undefined' && window.__hlc) {
                try {
                    updated_hlc = window.__hlc.now();
                } catch (e) {
                    // HLC not initialized
                }
            }
            
            const record = {
                ...product,
                sync_status: 'deleting',
                local_updated_at: new Date().toISOString(),
                updated_hlc
            };
            await put(STORES.PRODUCTS, record);
            // FIX (H-3): Route through public pendingChangesStore for consistent schema
            await pendingChangesStore.addPendingChange('product', id, 'delete', { id, updated_hlc });
        }
    },
    
    async confirmDelete(id) {
        await deleteItem(STORES.PRODUCTS, id);
    },
    
    async markSynced(id, serverData) {
        const product = await this.getById(id);
        if (product) {
            const updated = {
                ...product,
                ...serverData,
                sync_status: 'synced'
            };
            await put(STORES.PRODUCTS, updated);
            // FIX: Update cache with the synced record to prevent stale reads
            idCache.set(id, updated);
            if (updated.barcode) {
                barcodeCache.set(updated.barcode, updated);
            }
        }
    },
    
    async getPending() {
        return getByIndex(STORES.PRODUCTS, 'sync_status', 'pending');
    },
    
    async search(query) {
        const db = await getDB();
        const lowerQuery = query.toLowerCase();
        
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORES.PRODUCTS, 'readonly');
            const store = tx.objectStore(STORES.PRODUCTS);
            const results = [];
            
            const request = store.openCursor();
            
            request.onsuccess = (event) => {
                const cursor = event.target.result;
                if (cursor) {
                    const product = cursor.value;
                    // Guard against records with a missing or null name field —
                    // calling .toLowerCase() on null/undefined throws a TypeError.
                    const nameMatch = product.name
                        ? product.name.toLowerCase().includes(lowerQuery)
                        : false;
                    if (product.sync_status !== 'deleting' && (
                        nameMatch ||
                        (product.sku && product.sku.toLowerCase().includes(lowerQuery)) ||
                        (product.barcode && product.barcode === query)
                    )) {
                        results.push(product);
                    }
                    cursor.continue();
                } else {
                    resolve(results);
                }
            };
            request.onerror = () => reject(request.error);
        });
    },
    
    async findByBarcode(barcode) {
        const db = await getDB();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORES.PRODUCTS, 'readonly');
            const store = tx.objectStore(STORES.PRODUCTS);
            const index = store.index('barcode');
            const request = index.get(barcode);
            
            request.onsuccess = () => {
                const product = request.result;
                if (product && product.sync_status !== 'deleting') {
                    resolve(product);
                } else {
                    resolve(null);
                }
            };
            request.onerror = () => reject(request.error);
        });
    },
    
    async getActive() {
        const all = await this.getAll();
        return all.filter(p => p.sync_status !== 'deleting');
    }
};

// Sales API
export const saleStore = {
    async getAll() {
        return getAll(STORES.SALES);
    },
    
    async getById(id) {
        return getById(STORES.SALES, id);
    },
    
    async save(sale, isLocalChange = true) {
        const now = new Date().toISOString();
        // Generate HLC for causal ordering if this is a local change
        let updated_hlc = sale.updated_hlc;
        if (isLocalChange && typeof window !== 'undefined' && window.__hlc) {
            try {
                updated_hlc = window.__hlc.now();
            } catch (e) {
                // HLC not initialized
            }
        }

        // FIX: If server data omits items but we have an existing local record,
        // preserve the items array to prevent ghost transactions.
        let resolvedItems = sale.items;
        if (!isLocalChange && !sale.items) {
            const existing = await this.getById(sale.id);
            if (existing?.items?.length > 0) {
                resolvedItems = existing.items;
                console.log(`🔄 Preserved existing items for sale ${sale.id} during server sync`);
            }
        }

        if (sale.items && isLocalChange) {
            resolvedItems = await Promise.all(sale.items.map(async (item) => {
                const productId = item.product_id;
                if (productId && (productId.startsWith('local_prod_') || productId.startsWith('local_'))) {
                    const mapping = await getById(STORES.ID_MAPPING, productId);
                    if (mapping) {
                        console.log(`🔄 Resolved product ID in sale: ${productId} → ${mapping.server_id}`);
                        return { ...item, product_id: mapping.server_id };
                    }
                }
                return item;
            }));
        }

        const record = {
            ...sale,
            items: resolvedItems,
            sync_status: isLocalChange ? 'pending' : 'synced',
            local_created_at: now,
            created_at: sale.created_at || now,
            updated_hlc
        };
        
        await put(STORES.SALES, record);
        
        if (isLocalChange) {
            // FIX (H-3): Route through public pendingChangesStore for consistent schema
            await pendingChangesStore.addPendingChange('sale', sale.id, 'upsert', record);
        }
        
        return record;
    },
    
    async markSynced(id, serverData) {
        const sale = await this.getById(id);
        if (sale) {
            const merged = {
                ...sale,
                ...serverData,
                sync_status: 'synced'
            };
            // FIX: Preserve items and total_amount if server response omits them
            if (!serverData.items && sale.items) merged.items = sale.items;
            if (serverData.total_amount === undefined && sale.total_amount !== undefined) {
                merged.total_amount = sale.total_amount;
            }
            await put(STORES.SALES, merged);
        }
    },
    
    async getPending() {
        return getByIndex(STORES.SALES, 'sync_status', 'pending');
    },
    
    async getStats(period = 'today') {
        const db = await getDB();
        const now = new Date();
        const today = now.toISOString().split('T')[0];
        const weekAgo = new Date(now - 7 * 24 * 60 * 60 * 1000);
        const monthAgo = new Date(now - 30 * 24 * 60 * 60 * 1000);

        return new Promise((resolve, reject) => {
            // Determine date range
            let lowerBound = today;
            if (period === 'week') lowerBound = weekAgo.toISOString();
            if (period === 'month') lowerBound = monthAgo.toISOString();

            // Sales revenue only.  Payments are a separate accounting concept
            // (debt repayment) and must NOT be added to sales revenue — doing so
            // double-counts every sale that was partially or fully paid via a
            // separate payment record, inflating the reported total.
            const salesTx = db.transaction(STORES.SALES, 'readonly');
            const salesStore = salesTx.objectStore(STORES.SALES);
            const salesIndex = salesStore.index('created_at');

            let totalRevenue = 0;
            let totalSales = 0;

            const salesRequest = salesIndex.openCursor(IDBKeyRange.lowerBound(lowerBound));

            salesRequest.onsuccess = (event) => {
                const cursor = event.target.result;
                if (cursor) {
                    const sale = cursor.value;
                    // FIX: Skip ghost sales with no items
                    if (sale.sync_status !== 'deleting' && Array.isArray(sale.items) && sale.items.length > 0) {
                        totalRevenue += (sale.total_amount || 0);
                        totalSales++;
                    }
                    cursor.continue();
                } else {
                    resolve({
                        total_sales: totalSales,
                        total_revenue: totalRevenue,
                        avg_sale_amount: totalSales > 0 ? totalRevenue / totalSales : 0
                    });
                }
            };

            salesRequest.onerror = () => reject(salesRequest.error);
        });
    }
};

// Monotonic counter to prevent local_id collisions within the same millisecond
let _pendingSeq = 0;

export const pendingChangesStore = {
    async getAll() {
        const changes = await getAll(STORES.PENDING_CHANGES);
        return changes.sort((a, b) => a.timestamp - b.timestamp);
    },
    
    async getPending() {
        return this.getAll();
    },
    
    // FIX: Fast O(1) lookup by entity_id index instead of full scan
    async getByEntity(entity_type, entityId) {
        const byEntityId = await getByIndex(STORES.PENDING_CHANGES, 'entity_id', entityId);
        return byEntityId.find(c => c.entity_type === entity_type);
    },
    
    // FIX: Get pending change by its local_id (for active recovery)
    async getById(localId) {
        return getById(STORES.PENDING_CHANGES, localId);
    },
    
    /**
     * @param {string}  entity_type
     * @param {string}  entityId
     * @param {string}  type        - Desired operation: 'create' | 'update' | 'upsert' | 'delete'
     * @param {Object}  data
     * @param {Object}  [options]
     * @param {boolean} [options.forceOperation=false]
     *   When true the caller explicitly overrides the persisted operation (e.g.
     *   recovery path switching INSERT_FAILED → UPDATE).  Without this flag a
     *   'create' operation is sticky: normal deduplication must never downgrade a
     *   create to an update, because that would drop the ID-mapping step for local
     *   entities.  When false the original sticky-create behaviour is preserved.
     */
    async addPendingChange(entity_type, entityId, type, data, options = {}) {
        const { forceOperation = false, baseline = null, isInventoryAdjustment = false } = options;

        // DEDUPLICATION: Check if a pending change for this entity already exists
        // FIX: Use entity_id index instead of full table scan (O(1) vs O(N))
        // This prevents 2383ms setTimeout violations with large pending queues
        const byEntityId = await getByIndex(STORES.PENDING_CHANGES, 'entity_id', entityId);
        const existingChange = byEntityId.find(c => c.entity_type === entity_type);
        
        if (existingChange) {
            // Update existing change instead of creating a duplicate
            console.log(`🔄 Updating existing pending change: ${entity_type}_${entityId} (isInventoryAdjustment=${isInventoryAdjustment})`);

            // FIX (DOUBLE-DEDUCTION): If this change is a side-effect of a sale,
            // we must adjust the baseline so the delta isn't double-counted during sync.
            // We move the baseline's stock to match the new stock, effectively hiding
            // this specific delta from the causal reconciliation engine.
            let finalBaseline = existingChange.baseline;
            if (isInventoryAdjustment && finalBaseline && data.stock !== undefined) {
                console.log(`🔨 Adjusting baseline stock for ${entityId} to ${data.stock} to avoid double-deduction`);
                finalBaseline = { ...finalBaseline, stock: data.stock };
            }

            // FIX: When forceOperation=true (recovery path) honour the caller's
            // requested type unconditionally.  When forceOperation=false (normal
            // deduplication) preserve 'create' so local entities always go through
            // the ID-mapping flow.  Previously 'create' was sticky regardless of
            // intent, making the INSERT_FAILED → UPDATE recovery a silent no-op.
            const operation = forceOperation
                ? type
                : (existingChange.operation === 'create' || type === 'create') ? 'create' : type;

            const updated = {
                ...existingChange,
                type,
                operation,
                data: { ...existingChange.data, ...data },  // Merge data to prevent ghost overrides
                timestamp: Date.now(),
                // FIX: On forced-recovery updates preserve and increment retry_count so
                // the dead-letter threshold is eventually reachable.  Normal
                // deduplication resets to 0 (no change in intent → not a retry).
                retry_count: forceOperation
                    ? (existingChange.retry_count || 0) + 1
                    : 0,
                // CRITICAL: We preserve the original baseline from the first change in the sequence,
                // EXCEPT for inventory adjustments which explicitly move the baseline.
                baseline: finalBaseline || baseline
            };
            await put(STORES.PENDING_CHANGES, updated);
            return updated;
        }
        
        if (isInventoryAdjustment) {
            console.log(`🔨 Initializing baseline stock for ${entityId} to ${data.stock} to avoid double-deduction`);
        }
        
        const change = {
            local_id: `${entity_type}_${entityId}_${Date.now()}_${++_pendingSeq}`,
            entity_type,
            entity_id: entityId,
            type,
            operation: type,
            data,
            // FIX (DOUBLE-DEDUCTION): For new changes that are side-effects of sales,
            // initialize the baseline to match the current data so the delta is 0.
            baseline: isInventoryAdjustment ? { ...data } : baseline,
            timestamp: Date.now(),
            retry_count: 0
        };
        await put(STORES.PENDING_CHANGES, change);
        return change;
    },
    
    async remove(localId) {
        // The PENDING_CHANGES store uses keyPath: 'local_id', so every record's
        // IDB key IS its local_id string.  A direct store.delete(localId) is
        // sufficient.  The previous implementation followed the delete with a
        // full-table cursor scan to handle "autoIncrement key mismatch from
        // older records" — but since keyPath is set, IDB never auto-generates a
        // numeric key when local_id is provided, making the cursor scan both
        // unnecessary and expensive.
        await deleteItem(STORES.PENDING_CHANGES, localId);
    },
    
    async clear() {
        await clear(STORES.PENDING_CHANGES);
    },
    
    async count() {
        const db = await getDB();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORES.PENDING_CHANGES, 'readonly');
            const request = tx.objectStore(STORES.PENDING_CHANGES).count();
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
    },
    
    async update(localId, updates) {
        const existing = await getById(STORES.PENDING_CHANGES, localId);
        if (existing) {
            await put(STORES.PENDING_CHANGES, { ...existing, ...updates });
        }
    }
};

// Sync State
export const syncStateStore = {
    async getLastSyncTime() {
        const state = await getById(STORES.SYNC_STATE, 'last_sync');
        return state?.value || 0;
    },
    
    async setLastSyncTime(timestamp) {
        await put(STORES.SYNC_STATE, { key: 'last_sync', value: timestamp });
    },
    
    async getVectorClock() {
        const state = await getById(STORES.SYNC_STATE, 'vector_clock');
        return state?.value || {};
    },
    
    async setVectorClock(clock) {
        await put(STORES.SYNC_STATE, { key: 'vector_clock', value: clock });
    }
};

// Meta store (for client instance ID, etc.)
export const metaStore = {
    async get(key) {
        const record = await getById(STORES.META, key);
        return record ? record.value : null;
    },
    async set(key, value) {
        if (value === null || value === undefined) {
            await deleteItem(STORES.META, key);
            return null;
        }
        await put(STORES.META, { key, value });
        return value;
    },
    async getClientId() {
        let clientId = await getById(STORES.META, 'client_id');
        if (!clientId) {
            // Use the Web Crypto API for a UUID that is cryptographically random.
            // Math.random() has only ~52 bits of entropy and produces IDs that
            // can collide under adversarial conditions or with many simultaneous
            // client instances.
            const id = typeof crypto !== 'undefined' && crypto.randomUUID
                ? crypto.randomUUID()
                : 'c_' + Array.from(crypto.getRandomValues(new Uint8Array(12)))
                    .map(b => b.toString(16).padStart(2, '0')).join('');
            clientId = { key: 'client_id', value: id };
            await put(STORES.META, clientId);
        }
        return clientId.value;
    }
};

// Customers API
export const customerStore = {
    async getAll() {
        return getAll(STORES.CUSTOMERS);
    },
    async getById(id) {
        return getById(STORES.CUSTOMERS, id);
    },
    async save(customer, isLocalChange = true) {
        const now = new Date().toISOString();
        // Generate HLC for causal ordering if this is a local change
        let updated_hlc = customer.updated_hlc;
        if (isLocalChange && typeof window !== 'undefined' && window.__hlc) {
            try {
                updated_hlc = window.__hlc.now();
            } catch (e) {
                // HLC not initialized
            }
        }
        const record = {
            ...customer,
            sync_status: isLocalChange ? 'pending' : 'synced',
            updated_at: now,
            created_at: customer.created_at || now,
            updated_hlc
        };
        await put(STORES.CUSTOMERS, record);
        if (isLocalChange) {
            // FIX (H-3): Route through public pendingChangesStore for consistent schema
            await pendingChangesStore.addPendingChange('customer', customer.id, 'upsert', record);
        }
        return record;
    },
    async getDebtors() {
        const all = await this.getAll();
        return all.filter(c => (c.total_debt || 0) > 0);
    },

    async markSynced(id, serverData) {
        const customer = await this.getById(id);
        if (customer) {
            const updated = {
                ...customer,
                ...serverData,
                sync_status: 'synced'
            };
            await put(STORES.CUSTOMERS, updated);
        }
    }
};

// Payments API
export const paymentStore = {
    async getAll() {
        return getAll(STORES.PAYMENTS);
    },
    async getByCustomer(customerId) {
        return getByIndex(STORES.PAYMENTS, 'customer_id', customerId);
    },
    async save(payment, isLocalChange = true) {
        const now = new Date().toISOString();
        // Generate HLC for causal ordering if this is a local change
        let updated_hlc = payment.updated_hlc;
        if (isLocalChange && typeof window !== 'undefined' && window.__hlc) {
            try {
                updated_hlc = window.__hlc.now();
            } catch (e) {
                // HLC not initialized
            }
        }
        const record = {
            ...payment,
            sync_status: isLocalChange ? 'pending' : 'synced',
            created_at: payment.created_at || now,
            updated_hlc
        };
        await put(STORES.PAYMENTS, record);
        if (isLocalChange) {
            // FIX (H-3): Route through public pendingChangesStore for consistent schema
            await pendingChangesStore.addPendingChange('payment', payment.id, 'upsert', record);
        }
        return record;
    }
};

// Ledger API
export const ledgerStore = {
    async getAll() {
        return getAll(STORES.LEDGER);
    },
    async getByCustomer(customerId) {
        return getByIndex(STORES.LEDGER, 'customer_id', customerId);
    },
    async getByType(type) {
        return getByIndex(STORES.LEDGER, 'type', type);
    },
    async getByReference(referenceId) {
        const all = await getAll(STORES.LEDGER);
        return all.filter(e => e.reference_id === referenceId);
    },
    async save(entry, isLocalChange = true) {
        const now = new Date().toISOString();
        const record = {
            ...entry,
            sync_status: isLocalChange ? 'pending' : 'synced',
            created_at: entry.created_at || now
        };
        await put(STORES.LEDGER, record);
        if (isLocalChange) {
            // FIX (H-3): Route through public pendingChangesStore for consistent schema
            await pendingChangesStore.addPendingChange('ledger', entry.id, 'upsert', record);
        }
        return record;
    },
    async getAccountsPayable() {
        const all = await getAll(STORES.LEDGER);
        return all.filter(e => e.type === 'ACCOUNTS_PAYABLE' && e.status !== 'paid');
    },
    async getAccountsReceivable() {
        const all = await getAll(STORES.LEDGER);
        return all.filter(e => e.type === 'ACCOUNTS_RECEIVABLE' && e.status !== 'collected');
    },
    async getCashFlowForecast() {
        const all = await getAll(STORES.LEDGER);
        const ap = all.filter(e => e.type === 'ACCOUNTS_PAYABLE' && e.status !== 'paid');
        const ar = all.filter(e => e.type === 'ACCOUNTS_RECEIVABLE' && e.status !== 'collected');
        return {
            total_payable: ap.reduce((sum, e) => sum + (e.amount || 0), 0),
            total_receivable: ar.reduce((sum, e) => sum + (e.amount || 0), 0),
            net_position: ar.reduce((sum, e) => sum + (e.amount || 0), 0) - 
                         ap.reduce((sum, e) => sum + (e.amount || 0), 0),
            upcoming_payments: ap.filter(e => e.due_date && new Date(e.due_date) <= new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)),
            upcoming_collections: ar.filter(e => e.due_date && new Date(e.due_date) <= new Date(Date.now() + 7 * 24 * 60 * 60 * 1000))
        };
    }
};

export const settingsStore = {
    getAll: () => getAll(STORES.SETTINGS),
    getByKey: (key) => getById(STORES.SETTINGS, key),
    save: async (key, value, isLocalChange = false) => {
        const record = { key, value, updated_at: new Date().toISOString() };
        await put(STORES.SETTINGS, record);
        if (isLocalChange) {
            // FIX (H-3): Route through public pendingChangesStore for consistent schema
            await pendingChangesStore.addPendingChange('settings', key, 'upsert', record);
        }
        return record;
    },
    delete: async (key) => {
        await deleteItem(STORES.SETTINGS, key);
        // FIX (H-3): Route through public pendingChangesStore for consistent schema
        await pendingChangesStore.addPendingChange('settings', key, 'delete', {});
    }
};

// Audit Logs API
export const auditStore = {
    async getAll() {
        return getAll(STORES.AUDIT_LOGS);
    },
    async save(log, isLocalChange = true) {
        const now = new Date().toISOString();
        const record = {
            id: log.id || 'log_' + Date.now() + '_' + Math.random().toString(36).substring(2, 11),
            ...log,
            sync_status: isLocalChange ? 'pending' : 'synced',
            created_at: log.created_at || now
        };
        await put(STORES.AUDIT_LOGS, record);
        if (isLocalChange) {
            // FIX (H-3): Route through public pendingChangesStore for consistent schema
            await pendingChangesStore.addPendingChange('audit_log', record.id, 'upsert', record);
        }
        return record;
    }
};

// ID Mapping API for causal sync (local_id → server_id)
export const idMappingStore = {
    async getAll() {
        return getAll(STORES.ID_MAPPING);
    },
    async get(localId) {
        return getById(STORES.ID_MAPPING, localId);
    },
    async set(localId, serverId, entityType) {
        const record = {
            local_id: localId,
            server_id: serverId,
            entity_type: entityType,
            mapped_at: new Date().toISOString()
        };
        await put(STORES.ID_MAPPING, record);
    },
    async resolve(localId) {
        const mapping = await this.get(localId);
        return mapping ? mapping.server_id : localId;
    },
    // FIX: Look up local_id by server_id (reverse lookup for zombie mapping detection)
    // Uses server_id index for O(1) lookup instead of O(N) full scan
    async getByServerId(serverId) {
        const mappings = await getByIndex(STORES.ID_MAPPING, 'server_id', serverId);
        return mappings[0]; // Return first match (should be unique)
    },
    async remove(localId) {
        const db = await getDB();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORES.ID_MAPPING, 'readwrite');
            const request = tx.objectStore(STORES.ID_MAPPING).delete(localId);
            request.onsuccess = () => resolve();
            request.onerror = () => reject(request.error);
        });
    },
    async clear() {
        const db = await getDB();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORES.ID_MAPPING, 'readwrite');
            const request = tx.objectStore(STORES.ID_MAPPING).clear();
            request.onerror = () => reject(request.error);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
        });
    }
};

// Inbound Deliveries API (B2B Marketplace)
export const inboundDeliveriesStore = {
    async getAll() {
        return getAll(STORES.INBOUND_DELIVERIES);
    },
    async getById(id) {
        return getById(STORES.INBOUND_DELIVERIES, id);
    },
    async getByStatus(status) {
        return getByIndex(STORES.INBOUND_DELIVERIES, 'status', status);
    },
    async save(delivery) {
        const now = new Date().toISOString();
        const record = {
            ...delivery,
            updated_at: now,
            created_at: delivery.created_at || now
        };
        await put(STORES.INBOUND_DELIVERIES, record);
        return record;
    },
    async updateStatus(id, status, updates = {}) {
        const delivery = await this.getById(id);
        if (!delivery) return null;
        const record = {
            ...delivery,
            status,
            ...updates,
            updated_at: new Date().toISOString()
        };
        await put(STORES.INBOUND_DELIVERIES, record);
        return record;
    }
};

// Outbound Deliveries API (B2B Supplier Fulfillment)
export const outboundDeliveriesStore = {
    async getAll() {
        return getAll(STORES.OUTBOUND_DELIVERIES);
    },
    async getById(id) {
        return getById(STORES.OUTBOUND_DELIVERIES, id);
    },
    async getByStatus(status) {
        return getByIndex(STORES.OUTBOUND_DELIVERIES, 'status', status);
    },
    async getByPriority(priority) {
        return getByIndex(STORES.OUTBOUND_DELIVERIES, 'priority', priority);
    },
    async getPickList() {
        // Get all orders ready to pack, sorted by priority and date
        const all = await getAll(STORES.OUTBOUND_DELIVERIES);
        return all
            .filter(d => d.status === 'to_pack')
            .sort((a, b) => {
                // High priority first, then by due date
                if (a.priority !== b.priority) {
                    const priorityOrder = { high: 0, medium: 1, low: 2 };
                    return priorityOrder[a.priority] - priorityOrder[b.priority];
                }
                return new Date(a.due_date) - new Date(b.due_date);
            });
    },
    async save(delivery) {
        const now = new Date().toISOString();
        const record = {
            ...delivery,
            updated_at: now,
            created_at: delivery.created_at || now
        };
        await put(STORES.OUTBOUND_DELIVERIES, record);
        return record;
    },
    async updateStatus(id, status, updates = {}) {
        const delivery = await this.getById(id);
        if (!delivery) return null;
        const record = {
            ...delivery,
            status,
            ...updates,
            updated_at: new Date().toISOString()
        };
        await put(STORES.OUTBOUND_DELIVERIES, record);
        return record;
    },
    async getFulfillmentStats() {
        const all = await getAll(STORES.OUTBOUND_DELIVERIES);
        return {
            total: all.length,
            to_pack: all.filter(d => d.status === 'to_pack').length,
            to_dispatch: all.filter(d => d.status === 'to_dispatch').length,
            in_transit: all.filter(d => d.status === 'in_transit').length,
            delivered: all.filter(d => d.status === 'delivered').length,
            high_priority: all.filter(d => d.priority === 'high' && d.status !== 'delivered').length
        };
    }
};

// DAG Operations Store
export const dagOperationsStore = {
    async getAll() { return getAll(STORES.DAG_OPERATIONS); },
    async getById(id) { return getById(STORES.DAG_OPERATIONS, id); },
    async getByStatus(status) { return getByIndex(STORES.DAG_OPERATIONS, 'status', status); },
    async save(op) {
        await put(STORES.DAG_OPERATIONS, { ...op, ts: op.ts || Date.now(), status: op.status || 'pending' });
    },
    async updateStatus(id, status) {
        const op = await this.getById(id);
        if (op) await put(STORES.DAG_OPERATIONS, { ...op, status });
    },
    async delete(id) {
        // FIX (C-3): Added error/abort handlers so the promise always settles.
        // Previously only onsuccess was attached — if the IDB request or transaction
        // aborted (quota exceeded, corrupt store, version change), the promise
        // never settled, hanging the sync engine indefinitely.
        const db = await getDB();
        await new Promise((resolve, reject) => {
            const tx = db.transaction(STORES.DAG_OPERATIONS, 'readwrite');
            tx.objectStore(STORES.DAG_OPERATIONS).delete(id);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
        });
    }
};

// DAG Dependencies Store
export const dagDependenciesStore = {
    async getAll() { return getAll(STORES.DAG_DEPENDENCIES); },
    async getByOpId(opId) { return getByIndex(STORES.DAG_DEPENDENCIES, 'op_id', opId); },
    async getByDependsOn(dependsOn) { return getByIndex(STORES.DAG_DEPENDENCIES, 'depends_on', dependsOn); },
    async addDependency(opId, dependsOn) {
        // FIX (C-3): Added error/abort handlers so the promise always settles.
        const db = await getDB();
        await new Promise((resolve, reject) => {
            const tx = db.transaction(STORES.DAG_DEPENDENCIES, 'readwrite');
            tx.objectStore(STORES.DAG_DEPENDENCIES).add({ op_id: opId, depends_on: dependsOn });
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
        });
    },
    async deleteByOpId(opId) {
        const deps = await this.getByOpId(opId);
        const db = await getDB();
        for (const dep of deps) {
            await new Promise((resolve, reject) => {
                const tx = db.transaction(STORES.DAG_DEPENDENCIES, 'readwrite');
                tx.objectStore(STORES.DAG_DEPENDENCIES).delete(dep.id);
                tx.oncomplete = () => resolve();
                tx.onerror = () => reject(tx.error);
                tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
            });
        }
    }
};

export async function getDBStats() {
    return {
        products: (await productStore.getAll()).length,
        sales: (await saleStore.getAll()).length,
        pending: await pendingChangesStore.count(),
        inboundDeliveries: (await inboundDeliveriesStore.getAll()).length,
        outboundDeliveries: (await outboundDeliveriesStore.getAll()).length,
        lastSync: await syncStateStore.getLastSyncTime()
    };
}

// Initialize
export async function initOfflineDB() {
    await getDB();
    // FIX (L-1): Removed duplicate log line from prior refactor
    console.log('✅ IndexedDB initialized');
}

/**
 * Switch to a different tenant's database
 * Called during logout/login to ensure clean tenant isolation
 */
export async function switchTenantDatabase() {
    const newDBName = getTenantDBName();
    
    if (currentDBName && currentDBName !== newDBName) {
        console.log(`🔄 Switching tenant database: ${currentDBName} -> ${newDBName}`);
        
        // FIX (H-2): Close old DB connection before switching to prevent lock leaks
        if (dbPromise) {
            try { const oldDb = await dbPromise; oldDb.close(); } catch {}
        }
        // Reset database promise to force new connection
        dbPromise = null;
        currentDBName = null;
        
        // Clear all in-memory caches
        barcodeCache.clear();
        idCache.clear();
        cacheBuildPromise = null;
        
        // Initialize new tenant's database
        await initOfflineDB();
        console.log(`✅ Switched to tenant database: ${newDBName}`);
    }
}
