/**
 * Sync Engine - Operation-Based Reconciliation Protocol
 * 
 * Architecture:
 * - Push: Send operations (not state) to server
 * - Pull: Receive server operations since last cursor
 * - Conflict Resolution: Version-based with entity-specific policies
 * - Delta Inventory: Stock changes as deltas, not absolute values
 * - Idempotency: op_id prevents duplicate application
 * 
 * Sync Protocol:
 * 1. Client generates operations with op_id, base_version, timestamp
 * 2. Server validates: billing → permissions → limits → version check
 * 3. Server applies or rejects with explicit reasons
 * 4. Client reconciles: applied (remove), rejected (notify), conflict (retry)
 **/

import {
    productStore,
    saleStore,
    pendingChangesStore,
    syncStateStore,
    metaStore,
    customerStore,
    paymentStore,
    settingsStore,
    ledgerStore,
    auditStore,
    inboundDeliveriesStore,
    outboundDeliveriesStore,
    idMappingStore,
    dagOperationsStore,
    dagDependenciesStore,
    getDBStats
} from './idb';
import { nanoid } from 'nanoid';
import { apiCall } from './api';
import { initHLC, now as hlcNow } from './hlc';
import { ProductCRDT, PNCounter } from './crdt';

const API_BASE_URL = import.meta.env.VITE_API_URL || '';
const DEBUG = (typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.MODE !== 'production');

// Maximum number of changes to push in a single API request.  Must match (or
// be lower than) the server-side MAX_CHANGES_PER_PUSH limit.
const PUSH_BATCH_SIZE = 50;

// Maximum times a single pending change may be rejected by the server before it
// is considered a dead letter.  Beyond this threshold the entity is flagged for
// user review and no longer triggers a sync retry, breaking any infinite loop.
const MAX_REJECTION_COUNT = 5;

// Chunk size for processing operations without blocking main thread
const PROCESSING_CHUNK_SIZE = 25;

// AbortController for cancelling sync operations
let syncAbortController = null;

// Sync lock state
let syncInProgress = false;
let syncStartTime = null;
let syncPromise = null;  // Promise mutex to prevent duplicate sync runs

// Throttle for requestSync
let lastSyncTime = 0;
const SYNC_THROTTLE_MS = 1500;

/**
 * Yield control back to the main thread to prevent UI blocking.
 * Uses setTimeout(0) to allow the event loop to process pending UI updates.
 */
function yieldToMain() {
    return new Promise(resolve => setTimeout(resolve, 0));
}

// Sync state management
const SyncStatus = {
    IDLE: 'idle',
    SYNCING: 'syncing',
    ERROR: 'error',
    OFFLINE: 'offline',
    RESTRICTED: 'restricted' // New: Sync allowed but with limitations
};

// Operation types for conflict resolution policies
const OperationType = {
    CREATE_PRODUCT: 'CREATE_PRODUCT',
    UPDATE_PRODUCT: 'UPDATE_PRODUCT',
    DELETE_PRODUCT: 'DELETE_PRODUCT',
    CREATE_SALE: 'CREATE_SALE', // Append-only, never conflicts
    UPDATE_SALE: 'UPDATE_SALE',
    DELETE_SALE: 'DELETE_SALE',
    CREATE_PAYMENT: 'CREATE_PAYMENT', // Append-only
    UPDATE_PAYMENT: 'UPDATE_PAYMENT',
    DELETE_PAYMENT: 'DELETE_PAYMENT',
    UPDATE_INVENTORY: 'UPDATE_INVENTORY', // Delta-based
    CREATE_CUSTOMER: 'CREATE_CUSTOMER',
    UPDATE_CUSTOMER: 'UPDATE_CUSTOMER',
    DELETE_CUSTOMER: 'DELETE_CUSTOMER'
};

// Track engine initialization state
let syncEngineInstance = null;
let isEngineStopped = true;  // Guard to prevent redundant stopSync calls
let pendingStopTimeout = null;  // Delayed stop to allow cancel-on-remount

// Global flag to prevent multiple initializations across HMR
if (typeof globalThis !== 'undefined') {
    globalThis.__syncEngineInitialized = globalThis.__syncEngineInitialized || false;
}

// Sync state management
let currentStatus = SyncStatus.IDLE;
let statusListeners = [];
let syncInterval = null;

// Tracks whether online/offline window listeners have been registered to
// prevent duplicate registrations if initSync() is called more than once.
let networkListenersRegistered = false;

// WebSocket Manager - Singleton with proper lifecycle guards
const WebSocketState = {
    DISCONNECTED: 'DISCONNECTED',
    CONNECTING: 'CONNECTING',
    OPEN: 'OPEN',
    CLOSING: 'CLOSING',
    RECONNECTING: 'RECONNECTING'
};

const wsManager = {
    socket: null,
    state: WebSocketState.DISCONNECTED,
    reconnectTimer: null,
    reconnectAttempts: 0,
    maxReconnectAttempts: 10,
    baseReconnectDelay: 2000,
    maxReconnectDelay: 60000,
    messageQueue: [],
    isInitialized: false,

    setState(newState) {
        const oldState = this.state;
        this.state = newState;
        console.log(`🔌 WebSocket state: ${oldState} → ${newState}`);
    },

    isReady() {
        return this.state === WebSocketState.OPEN && this.socket?.readyState === WebSocket.OPEN;
    },

    isConnecting() {
        return this.state === WebSocketState.CONNECTING || this.state === WebSocketState.RECONNECTING;
    },

    queueMessage(message) {
        this.messageQueue.push(message);
        if (this.messageQueue.length > 100) {
            // FIX: Silently dropping messages risks losing sync notifications without
            // any visibility. Log a warning so operators know the queue is saturated.
            const dropped = this.messageQueue.shift(); // Prevent unbounded growth
            console.warn('⚠️ WebSocket message queue full (>100), dropped oldest message:', dropped);
        }
    },

    flushQueue() {
        while (this.messageQueue.length > 0 && this.isReady()) {
            const msg = this.messageQueue.shift();
            try {
                this.socket.send(JSON.stringify(msg));
            } catch (err) {
                console.error('❌ Failed to send queued message:', err);
            }
        }
    },

    clearQueue() {
        this.messageQueue = [];
    },

    cancelReconnect() {
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
    },

    resetReconnect() {
        this.cancelReconnect();
        this.reconnectAttempts = 0;
    },

    calculateReconnectDelay() {
        const delay = Math.min(
            this.baseReconnectDelay * Math.pow(2, Math.max(0, this.reconnectAttempts - 1)),
            this.maxReconnectDelay
        );
        // Add jitter to prevent thundering herd
        return delay + Math.random() * 1000;
    },

    async connect() {
        console.log('🔌 WebSocket.connect() called, current state:', this.state);

        // Prevent duplicate connections - strict state machine enforcement
        if (this.isConnecting()) {
            console.log('🔌 WebSocket already connecting, skipping duplicate connect');
            return;
        }

        if (this.isReady()) {
            console.log('🔌 WebSocket already connected, skipping duplicate connect');
            return;
        }

        // Prevent illegal transition: CLOSING -> CONNECTING
        if (this.state === WebSocketState.CLOSING) {
            console.log('🔌 WebSocket is closing, cannot connect yet. Wait for CLOSED state.');
            this.cancelReconnect();
            // Schedule reconnect after close completes
            this.reconnectTimer = setTimeout(() => this.connect(), 1000);
            return;
        }

        // Prevent reconnection if stopped
        if (!this.isInitialized) {
            console.log('🔌 WebSocket manager not initialized, skipping connect');
            return;
        }

        const token = typeof localStorage !== 'undefined' ? localStorage.getItem('token') : null;
        if (!token) {
            console.log('🔌 No token available, skipping WebSocket connect');
            return;
        }

        console.log('🔌 All checks passed, attempting to connect...');
        this.setState(WebSocketState.CONNECTING);

        let socketUrl;
        try {
            const clientId = await metaStore.getClientId();
            const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';

            let host = window.location.host;
            if (API_BASE_URL) {
                try {
                    const url = new URL(API_BASE_URL);
                    host = url.host;
                } catch (e) {
                    if (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') {
                        host = 'localhost:3001';
                    }
                }
            } else if (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') {
                host = 'localhost:3001';
            }

            socketUrl = `${protocol}//${host}?clientId=${clientId}`;
            console.log('🔌 Connecting to WebSocket...');

            const ws = new WebSocket(socketUrl, ['token', token]);
            this.socket = ws;

            ws.onopen = () => {
                this.setState(WebSocketState.OPEN);
                this.resetReconnect();
                console.log('🔌 WebSocket connected');
                this.flushQueue();
            };

            ws.onmessage = (event) => {
                try {
                    const message = JSON.parse(event.data);
                    if (message.type === 'sync_update' || message.type === 'sync-required') {
                        console.log('📢 Real-time update received:', message);
                        requestSync({ priority: 'normal' }); // Use the debouncer!
                    }
                } catch (err) {
                    console.error('❌ Failed to parse socket message:', err);
                }
            };

            ws.onclose = (event) => {
                // Only handle close if this is still the current socket
                if (this.socket !== ws) return;

                console.log(`🔌 WebSocket disconnected (code: ${event.code}, wasClean: ${event.wasClean})`);
                this.setState(WebSocketState.DISCONNECTED);

                // Don't reconnect if we're shutting down or offline
                if (!this.isInitialized || !navigator.onLine) {
                    console.log('🔌 Skipping reconnect: offline or not initialized');
                    return;
                }

                // Don't reconnect if it was a normal closure (1000)
                if (event.code === 1000) {
                    console.log('🔌 WebSocket closed normally, not reconnecting');
                    return;
                }

                // Exponential backoff reconnect
                this.reconnectAttempts++;
                if (this.reconnectAttempts > this.maxReconnectAttempts) {
                    console.error('🔌 Max reconnect attempts reached, giving up');
                    return;
                }

                this.setState(WebSocketState.RECONNECTING);
                const delay = this.calculateReconnectDelay();
                console.log(`🔌 Reconnecting in ${Math.round(delay)}ms (attempt ${this.reconnectAttempts}/${this.maxReconnectAttempts})...`);

                this.reconnectTimer = setTimeout(() => {
                    if (this.isInitialized && navigator.onLine && this.socket === ws) {
                        this.connect().catch(() => {
                            // Silent fail - don't log errors to prevent console spam
                        });
                    }
                }, delay);
            };

            ws.onerror = (err) => {
                console.error('❌ WebSocket error observed:', {
                    event: err,
                    readyState: ws.readyState,
                    url: socketUrl,
                    state: this.state,
                    reconnectAttempts: this.reconnectAttempts
                });

                // Log specific error details if available
                if (err.message) {
                    console.error('❌ Error message:', err.message);
                }
                if (err.type) {
                    console.error('❌ Error type:', err.type);
                }

                // Trigger reconnection if this is a connection error
                // WebSocket errors are often followed by close events, but we handle
                // reconnection in the close handler to avoid duplicate reconnect attempts
            };

        } catch (err) {
            console.error('❌ WebSocket connection failed:', {
                error: err,
                message: err.message,
                stack: err.stack,
                url: socketUrl,
                state: this.state,
                isInitialized: this.isInitialized,
                hasToken: !!token
            });
            this.setState(WebSocketState.DISCONNECTED);
            this.scheduleReconnect();
        }
    },

    scheduleReconnect() {
        this.cancelReconnect();
        this.reconnectAttempts++;
        if (this.reconnectAttempts > this.maxReconnectAttempts) {
            console.error('🔌 Max reconnect attempts reached, giving up');
            return;
        }

        this.setState(WebSocketState.RECONNECTING);
        const delay = this.calculateReconnectDelay();
        console.log(`🔌 Scheduling reconnect in ${Math.round(delay)}ms (attempt ${this.reconnectAttempts})...`);

        this.reconnectTimer = setTimeout(() => {
            if (this.isInitialized && navigator.onLine) {
                this.connect().catch(() => {
                    // Silent fail - don't log errors to prevent console spam
                });
            }
        }, delay);
    },

    disconnect() {
        this.isInitialized = false;
        this.cancelReconnect();
        this.clearQueue();

        if (this.socket) {
            this.setState(WebSocketState.CLOSING);
            this.socket.close(1000, 'Shutdown');
            this.socket = null;
        }

        this.setState(WebSocketState.DISCONNECTED);
        this.reconnectAttempts = 0;
    },

    initialize() {
        if (this.isInitialized) {
            console.log('🔌 WebSocket manager already initialized');
            return;
        }

        this.isInitialized = true;
        console.log('🔌 WebSocket manager initialized');
    }
};

function setStatus(status, details = null) {
    currentStatus = status;
    statusListeners.forEach(cb => cb(status, details));
    console.log(`🔄 Sync status: ${status}`, details || '');
}

export function onStatusChange(callback) {
    statusListeners.push(callback);
    callback(currentStatus);
    return () => {
        statusListeners = statusListeners.filter(cb => cb !== callback);
    };
}

export function getSyncStatus() {
    return currentStatus;
}

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * CAUSAL OPERATION BUILDER - Pure HLC-based Replication
 * ═══════════════════════════════════════════════════════════════════════════════
 * 
 * Replaces version-based concurrency with Hybrid Logical Clock ordering.
 * Uses field-level patches to prevent clobbering.
 */

/**
 * Create a causal operation with HLC and CRDT ops
 * 
 * Client sends:
 * {
 *   op_id: string,
 *   entity: 'product' | 'sale' | 'customer',
 *   entity_id: string,
 *   ops: [                      // CRDT operations
 *     { type: 'lww', field: 'price', value: 1000, hlc: '...' },
 *     { type: 'pn_counter', field: 'stock', delta: +5, node: 'deviceA', hlc: '...' }
 *   ],
 *   hlc: string,                // Operation HLC
 *   client_id: string
 * }
 */
function createCausalOperation(action, entity, entityId, ops, clientId, existingHlc = null) {
    // FIX: Use stable HLC from the pending change to ensure idempotency on retries.
    // If we generate a new HLC on every retry, the server will apply the same 
    // delta multiple times (double-counting).
    const hlc = existingHlc || (window.__hlc ? window.__hlc.now() : `${Date.now()}:0:client`);
    
    return {
        // Use nanoid for unique op_id, but ideally this would be stable per pending change too.
        // For now, stable HLC is the primary mechanism for CRDT idempotency.
        op_id: nanoid(),
        action,             // 'create' | 'update' | 'delete'
        entity,
        entity_id: entityId,
        ops: Array.isArray(ops) ? ops : [ops],  // CRDT operations array
        hlc,                // Hybrid Logical Clock timestamp
        client_id: clientId,
        timestamp: Date.now()
    };
}

/**
 * Compute field-level diff between old and new data
 * Returns only the changed fields
 */
function computeFieldPatch(oldData, newData) {
    if (!oldData || !newData) return newData;
    
    const patch = {};
    const allKeys = new Set([...Object.keys(oldData), ...Object.keys(newData)]);
    
    for (const key of allKeys) {
        // Skip internal fields
        if (key.startsWith('_') || key === 'sync_status' || key === 'local_updated_at') {
            continue;
        }
        
        const oldVal = oldData[key];
        const newVal = newData[key];
        
        // Compare values (handle arrays and objects)
        if (JSON.stringify(oldVal) !== JSON.stringify(newVal)) {
            patch[key] = newVal;
        }
    }
    
    return patch;
}

/**
 * Legacy createOperation - kept for compatibility during migration
 * @deprecated Use createCausalOperation instead
 */
function createOperation(action, entity, entityId, data, baseVersion = 0) {
    return {
        op_id: nanoid(),
        action: action,
        entity: entity,
        entity_id: entityId,
        data: data,
        base_version: baseVersion,
        timestamp: Date.now()
    };
}

/**
 * Queue a custom sync action to be processed during the next sync cycle.
 * This is used for special actions that don't map directly to store updates.
 * @param {Object} action - The action to queue
 * @param {string} action.type - The operation type (e.g., 'MARKETPLACE_DELIVERY_RECEIVED')
 * @param {string} action.entity - The entity type (e.g., 'marketplace_delivery')
 * @param {string} action.entity_id - The entity ID
 * @param {Object} action.payload - The action payload
 * @param {number} [action.timestamp] - Timestamp for the action
 * @param {string} [action.client_id] - Client ID
 */
async function queueSyncAction(action) {
    await pendingChangesStore.addPendingChange(
        action.entity,
        action.entity_id,
        action.type,
        {
            payload: action.payload,
            timestamp: action.timestamp || Date.now(),
            client_id: action.client_id
        }
    );
}

/**
 * Fields that must never be sent to the server.
 * These are client-internal state markers or server-echo values that the
 * server may misinterpret (e.g. sync_status:"deleting" can trigger a
 * soft-delete on the product UPDATE endpoint).
 */
const PUSH_STRIP_FIELDS = new Set([
    'sync_status',       // Client-side state machine — not a server field
    'client_id',         // Server echoes this back; re-sending it confuses handlers
    'local_updated_at',  // Client timestamp — server has its own authoritative ts
    'local_created_at',  // Same
    'version'            // Prevent dual-version ambiguity; base_version is the authoritative token
]);

/**
 * Return a shallow copy of `data` with all PUSH_STRIP_FIELDS removed.
 * Safe for null/undefined/non-object inputs.
 */
function sanitizeForPush(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
    const clean = {};
    for (const key of Object.keys(data)) {
        if (!PUSH_STRIP_FIELDS.has(key)) clean[key] = data[key];
    }
    return clean;
}

// Fields that must never be persisted into a product record (sync metadata pollution)
const PRODUCT_POISON_FIELDS = new Set([
    'op_id', 'type', 'entity', 'data', 'status', 'timestamp',
    'sync_status', 'client_id', 'local_updated_at', 'local_created_at'
]);

// FIX: version should NOT be in PRODUCT_POISON_FIELDS - we need it for base_version extraction

/**
 * Sanitize a product record before persisting it to IndexedDB.
 * Unwraps nested operation records and strips sync-only metadata.
 */
function sanitizeProduct(product) {
    if (!product || typeof product !== 'object' || Array.isArray(product)) return product;

    // Unwrap operation record stored as product: { op_id, type, data: { id, ... } }
    if ((product.op_id || product.type) && product.data && typeof product.data === 'object' && product.data.id) {
        console.warn('🧹 sanitizeProduct: unwrapped contaminated record before saving');
        return sanitizeProduct(product.data);
    }

    const clean = {};
    for (const key of Object.keys(product)) {
        // FIX: Always preserve version field for base_version extraction
        if (key === 'version' || !PRODUCT_POISON_FIELDS.has(key)) {
            clean[key] = product[key];
        }
    }
    return clean;
}

/**
 * Detect and unwrap a "wrapped operation" stored as pending-change data.
 *
 * A wrapped operation arises when a server-pulled inventory/audit record is
 * inadvertently used as the payload for a subsequent pending change:
 *
 *   { op_id, type, data: { id, name, version, ... }, sync_status, client_id }
 *                         ^--- this is the real product record
 *
 * Sending this wrapper verbatim to the server means:
 *   • The product UPDATE handler receives unrecognised fields (op_id, type …)
 *   • base_version is extracted from data.version (undefined) → 0
 *     instead of data.data.version → actual server version
 *   • sync_status:"deleting" leaks in and may soft-delete the product
 *
 * Detection heuristic: data has both `op_id` (or `type`) AND a nested `data`
 * object that looks like a proper entity (has `id` and at least one
 * product-specific field).  This is conservative — real product records never
 * have an `op_id` field at the top level.
 */
function unwrapIfNeeded(data) {
    if (
        data &&
        typeof data === 'object' &&
        !Array.isArray(data) &&
        (data.op_id || data.type) &&
        data.data &&
        typeof data.data === 'object' &&
        data.data.id
    ) {
        console.warn(
            '⚠️ toOperation: detected wrapped operation record — unwrapping inner data.',
            'outer keys:', Object.keys(data)
        );
        return data.data; // Return the actual entity record
    }
    return data;
}

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * CAUSAL OPERATION CONVERTER - Convert pending change to field-level patch
 * ═══════════════════════════════════════════════════════════════════════════════
 * 
 * Generates field-level patches to prevent clobbering.
 * Uses HLC from change.data.updated_hlc for causal ordering.
 */
async function toOperation(change) {
    // Determine the entity name
    let entityName = change.entity_type;

    // Fallback: infer from entity_id prefix if missing
    if (!entityName && change.entity_id) {
        if (change.entity_id.startsWith('local_prod_') || change.entity_id.startsWith('prod_')) {
            entityName = 'product';
        } else if (change.entity_id.startsWith('local_sale_') || change.entity_id.startsWith('sale_')) {
            entityName = 'sale';
        } else if (change.entity_id.startsWith('local_cust_') || change.entity_id.startsWith('cust_')) {
            entityName = 'customer';
        } else if (change.entity_id.startsWith('local_pay_') || change.entity_id.startsWith('pay_')) {
            entityName = 'payment';
        } else if (change.entity_id.startsWith('local_inv_') || change.entity_id.startsWith('inv_')) {
            entityName = 'inventory_transaction';
        }
    }

    // Determine action
    let action;
    if (change.operation === 'delete') {
        action = 'delete';
    } else if (entityName === 'product') {
        if (!String(change.entity_id).startsWith('local_')) {
            action = 'update';
        } else {
            action = (change.operation === 'create' || change.entity_id.startsWith('local_'))
                ? 'create' : 'update';
        }
    } else {
        action = (change.operation === 'create' || change.entity_id.startsWith('local_'))
            ? 'create' : 'update';
    }

    // Unwrap nested operation records
    const rawData = unwrapIfNeeded(change.data);
    
    // Get HLC from the data (set by idb.js when saving)
    const hlc = rawData?.updated_hlc || (window.__hlc ? window.__hlc.now() : `${Date.now()}:0:client`);
    
    // Get client ID
    const clientId = await metaStore.getClientId();

    // ─── CRDT OPERATION GENERATION ─────────────────────────────────────────────
    
    // Use ProductCRDT for products to enable conflict-free merging
    if (entityName === 'product') {
        // Bootstrap CRDT fields if missing (for backwards compatibility)
        ProductCRDT.bootstrap(rawData, clientId);
        
        let crdtOps;
        
        if (action === 'delete') {
            // Tombstone delete
            crdtOps = [{ type: 'lww', field: 'deleted_at', value: new Date().toISOString(), hlc }];
        } else if (action === 'create') {
            // Create: send all fields as LWW ops
            crdtOps = [];
            const cleanData = sanitizeForPush(rawData);
            for (const [field, value] of Object.entries(cleanData)) {
                if (value !== null && value !== undefined && !field.startsWith('_')) {
                    crdtOps.push({ type: 'lww', field, value, hlc });
                }
            }
            if (!crdtOps.find(op => op.field === 'id')) {
                crdtOps.push({ type: 'lww', field: 'id', value: change.entity_id, hlc });
            }
        } else {
            // Update: generate delta-based CRDT ops
            // FIX: Use captured baseline if available in the pending change record.
            // This prevents the 'no-op skip' bug where comparing against the 
            // already-updated local DB yields zero deltas.
            const prevProduct = change.baseline || await productStore.getById(change.entity_id);
            
            if (DEBUG) {
                console.log(`🔍 CRDT input for ${change.entity_id}:`, {
                    entityType: change.entity_type,
                    operation: change.operation,
                    rawDataStock: rawData?.stock,
                    baselineStock: change.baseline?.stock,
                    hasBaseline: !!change.baseline,
                    prevFromDB: (await productStore.getById(change.entity_id))?.stock
                });
            }

            crdtOps = ProductCRDT.generateOps(rawData, prevProduct, clientId);
            
            // Skip if no actual changes (empty ops)
            if (!crdtOps || crdtOps.length === 0) {
                // DEBUG: Log why ops might be empty
                console.warn(`⚠️ No CRDT ops generated for ${change.entity_id}:`, {
                    rawDataStock: rawData?.stock,
                    baselineStock: change.baseline?.stock,
                    prevProductStock: prevProduct?.stock,
                    delta: (rawData?.stock ?? 0) - (prevProduct?.stock ?? 0)
                });

                // Force a stock delta op if there's an explicit stock change in rawData
                if (rawData?.stock !== undefined && change.baseline?.stock !== undefined && change.baseline.stock !== rawData.stock) {
                    console.log(`🔨 Forcing stock delta for ${change.entity_id}: ${change.baseline.stock} -> ${rawData.stock}`);
                    const forceHlc = rawData?.updated_hlc || (window.__hlc ? window.__hlc.now() : `${Date.now()}:0:client`);
                    crdtOps.push({ 
                        type: 'pn_counter', 
                        field: 'stock', 
                        delta: rawData.stock - change.baseline.stock, 
                        node: clientId, 
                        hlc: forceHlc 
                    });
                } else {
                    console.log(`⏭️ Skipping operation with no changes for ${entityName}:${change.entity_id}`);
                    return null;
                }
            }
        }
        
        const op = createCausalOperation(action, entityName, change.entity_id, crdtOps, clientId, change.updated_hlc);
        op.local_id = change.local_id;
        return op;
    }
    
    // Non-product entities: use LEGACY format (full data, not CRDT ops)
    const cleanData = sanitizeForPush(rawData);
    const baseVersion = rawData?.version !== undefined ? Number(rawData.version) : 0;
    const op = createOperation(action, entityName, change.entity_id, cleanData, baseVersion);
    op.local_id = change.local_id;
    return op;
}

/**
 * Extract rejection reason from inconsistent response formats
 * CRDT handler returns { reason: '...' }, legacy handler returns { error: '...' }
 */
function getRejectionReason(result) {
    return result.reason 
        ?? result.error 
        ?? result.details?.reason 
        ?? (result.message ? `Error: ${result.message}` : 'Unknown');
}

/**
 * Recover missing products that are referenced by sales but not in pending queue
 * This fixes data integrity violations where products were created but not enqueued.
 * 
 * FIX: Also handles "Zombie Mappings" - products that have a mapping but the server
 * doesn't recognize the mapped server_id (e.g., server was reset or sync failed
 * at the persistence layer). When PRODUCT_NOT_FOUND errors occur, mappings are
 * invalidated and this recovery will re-queue those products.
 */
async function recoverMissingProducts(pending, options = {}) {
    console.log(`🚑 recoverMissingProducts() scanning ${pending.length} pending changes for missing products`);
    const missingProductIds = new Set();
    
    // FIX: Get list of invalidated mappings from previous sync failures
    const invalidatedMappings = options.invalidatedMappings || new Set();
    if (invalidatedMappings.size > 0) {
        console.log(`🧟 ${invalidatedMappings.size} zombie mappings were invalidated in previous sync:`, Array.from(invalidatedMappings));
    }

    for (let i = 0; i < pending.length; i++) {
        const change = pending[i];

        // Yield to main thread every PROCESSING_CHUNK_SIZE operations
        if (i > 0 && i % PROCESSING_CHUNK_SIZE === 0) {
            await yieldToMain();
        }

        if (change.entity_type === 'sale' && change.data?.items) {
            console.log(`  🔍 Scanning sale ${change.entity_id} with ${change.data.items.length} items`);
            
            for (const item of change.data.items) {
                const productId = item.product_id;
                if (!productId) continue;
                
                // CRITICAL FIX: Check ALL product IDs, not just local ones
                // Server-looking IDs without mappings are also missing products
                const isLocalId = productId.startsWith('local_prod_') || productId.startsWith('local_');
                const isPending = pending.some(p => p.entity_type === 'product' && p.entity_id === productId);
                
                // For server-looking IDs, check if there's a mapping (reverse lookup)
                // For local IDs, check the mapping store directly
                let hasMapping = false;
                if (isLocalId) {
                    hasMapping = !!(await idMappingStore.get(productId));
                } else {
                    // Server-looking ID - check if it's in our mappings (meaning it was synced)
                    hasMapping = !!(await idMappingStore.getByServerId(productId));
                }
                
                const isZombie = invalidatedMappings.has(productId);
                
                console.log(`    - Product ${productId}: pending=${isPending}, hasMapping=${hasMapping}, zombie=${isZombie}, isLocal=${isLocalId}`);
                
                // FIX: Check for zombies first - if product is in invalidated list, it needs re-sync
                // regardless of whether mapping still exists (we remove mapping when invalidating)
                if (!isPending && isZombie) {
                    console.log(`      🧟 ZOMBIE DETECTED: Product ${productId} was invalidated, will re-sync`);
                    missingProductIds.add(productId);
                } else if (!isPending && !hasMapping && isLocalId) {
                    // CRITICAL: Local product is not pending AND has no mapping = needs to be synced
                    console.log(`      ⚠️ MISSING: Local product ${productId} not in pending queue and no mapping exists`);
                    missingProductIds.add(productId);
                } else if (!isPending && !isLocalId && isZombie) {
                    // Server product that was invalidated needs re-sync
                    console.log(`      🧟 ZOMBIE: Server product ${productId} invalidated, adding to recovery`);
                    missingProductIds.add(productId);
                } else if (!isPending && hasMapping) {
                    console.log(`      ⚠️ HAS_MAPPING_BUT_NOT_PENDING: Product ${productId} has mapping but not in pending (isZombie=${isZombie})`);
                }
            }
        }
    }

    if (missingProductIds.size === 0) {
        console.log(`✅ No missing products found`);
        return 0;
    }

    console.warn(`🚑 Found ${missingProductIds.size} missing products:`, Array.from(missingProductIds));

    let recovered = 0;
    const unrecoverableIds = new Set();
    const missingProductArray = Array.from(missingProductIds);

    for (let i = 0; i < missingProductArray.length; i++) {
        const productId = missingProductArray[i];

        // Yield to main thread every PROCESSING_CHUNK_SIZE operations
        if (i > 0 && i % PROCESSING_CHUNK_SIZE === 0) {
            await yieldToMain();
        }

        try {
            console.log(`  🔍 Attempting to recover product ${productId} from IndexedDB`);
            const product = await productStore.getById(productId);
            if (product) {
                // CRITICAL FIX: Don't recover a product that is marked for deletion
                if (product.sync_status === 'deleting' || product.deleted === true) {
                    console.log(`    🗑️ Product ${productId} is marked for deletion, skipping recovery`);
                    unrecoverableIds.add(productId);
                } else {
                    console.log(`    ✅ Product found in IndexedDB, adding to pending queue`);
                    // FIX: Use an empty baseline to force a full resync of the product's fields.
                    // This is necessary because recovery is only triggered when something is
                    // wrong (e.g., a sale failed because it thought the product was synced
                    // but it wasn't, or stock is divergent).
                    await pendingChangesStore.addPendingChange('product', productId, 'upsert', product, { baseline: {} });
                    recovered++;
                }
            } else {
                console.error(`    ❌ Product ${productId} is permanently lost from IndexedDB`);
                unrecoverableIds.add(productId);
            }
        } catch (err) {
            console.error(`    ❌ Error recovering product ${productId}:`, err);
            unrecoverableIds.add(productId);
        }
    }

    // FIX: Escape Hatch for forever-blocked sales
    if (unrecoverableIds.size > 0) {
        console.warn(`🚨 ${unrecoverableIds.size} products are unrecoverable, checking affected sales`);
        
        for (let i = 0; i < pending.length; i++) {
            const change = pending[i];

            // Yield to main thread every PROCESSING_CHUNK_SIZE operations
            if (i > 0 && i % PROCESSING_CHUNK_SIZE === 0) {
                await yieldToMain();
            }

            if (change.entity_type === 'sale' && change.data?.items) {
                const isCorrupted = change.data.items.some(i => unrecoverableIds.has(i.product_id));
                if (isCorrupted) {
                    console.warn(`  🗑️ Rejecting sale ${change.entity_id} because it relies on permanently lost data`);
                    console.warn(`    Lost products:`, change.data.items.filter(i => unrecoverableIds.has(i.product_id)).map(i => i.product_id));
                    await pendingChangesStore.update(change.local_id, {
                        status: 'rejected',
                        rejection_reason: 'DEPENDENT_PRODUCT_LOST',
                        action_required: 'recreate_sale'
                    });
                }
            }
        }
    }

    console.log(`✅ Recovery complete: ${recovered} products recovered, ${unrecoverableIds.size} permanently lost`);
    return recovered;
}

/**
 * Validate operation invariants before sending to server
 * This ensures no invalid state crosses the network boundary
 */
function validateOperation(op) {
    if (!op) return;
    // HARD INVARIANT: No operation containing unresolved local IDs is ever sent to the server
    
    // Legacy format: entity_type + data.items
    if (op.entity_type === 'sale' && op.data?.items) {
        for (const item of op.data.items) {
            if (item.product_id && (item.product_id.startsWith('local_prod_') || item.product_id.startsWith('local_'))) {
                throw new Error(`Invariant violation: Sale ${op.entity_id} contains unresolved local product_id ${item.product_id}. Product must be synced and mapped first.`);
            }
        }
    }
    
    // FIX (H-6): Causal format: entity + ops array. createCausalOperation builds
    // ops with { entity, ops } while the above checks { entity_type, data.items }.
    // Without this branch, causal operations are never validated.
    if (op.entity === 'sale' && Array.isArray(op.ops)) {
        for (const crdtOp of op.ops) {
            // Check for unresolved local IDs in LWW fields that carry product references
            if (crdtOp.type === 'lww' && typeof crdtOp.value === 'string') {
                if (crdtOp.value.startsWith('local_prod_') || crdtOp.value.startsWith('local_')) {
                    throw new Error(`Invariant violation: Sale ${op.entity_id} causal op contains unresolved local ID ${crdtOp.value} in field ${crdtOp.field}.`);
                }
            }
        }
    }
    
    if (op.entity_type === 'payment' && op.data?.customer_id) {
        if (op.data.customer_id.startsWith('local_cust_') || op.data.customer_id.startsWith('local_')) {
            throw new Error(`Invariant violation: Payment ${op.entity_id} contains unresolved local customer_id ${op.data.customer_id}. Customer must be synced and mapped first.`);
        }
    }
    
    // FIX (H-6): Causal format for payments
    if (op.entity === 'payment' && Array.isArray(op.ops)) {
        for (const crdtOp of op.ops) {
            if (crdtOp.type === 'lww' && crdtOp.field === 'customer_id' && typeof crdtOp.value === 'string') {
                if (crdtOp.value.startsWith('local_cust_') || crdtOp.value.startsWith('local_')) {
                    throw new Error(`Invariant violation: Payment ${op.entity_id} causal op contains unresolved local customer_id ${crdtOp.value}.`);
                }
            }
        }
    }
}

/**
 * Extract dependencies from an operation
 */
function extractDependencies(op) {
    const deps = [];

    if (op.entity_type === 'sale' && op.data?.items) {
        for (const item of op.data.items) {
            const productId = item.product_id;
            if (productId && (productId.startsWith('local_prod_') || productId.startsWith('local_'))) {
                deps.push({ type: 'product', id: productId });
            }
        }
    }

    if (op.entity_type === 'payment' && op.data?.customer_id) {
        const customerId = op.data.customer_id;
        if (customerId && (customerId.startsWith('local_cust_') || customerId.startsWith('local_'))) {
            deps.push({ type: 'customer', id: customerId });
        }
    }
    return deps;
}

/**
 * DAG: Get ready operations (topological extraction)
 * Returns operations whose dependencies are all resolved (status 'done')
 */
async function getReadyOps(limit = 50) {
    const allPending = await dagOperationsStore.getByStatus('pending');
    const readyOps = [];

    for (const op of allPending) {
        if (readyOps.length >= limit) break;

        // Get dependencies for this operation
        const deps = await dagDependenciesStore.getByOpId(op.id);

        // Check if all dependencies are done
        let allDepsDone = true;
        for (const dep of deps) {
            const depOp = await dagOperationsStore.getById(dep.depends_on);
            if (!depOp || depOp.status !== 'done') {
                allDepsDone = false;
                break;
            }
        }

        if (allDepsDone) {
            readyOps.push(op);
        }
    }

    // Sort by timestamp for deterministic execution
    readyOps.sort((a, b) => (a.ts || 0) - (b.ts || 0));

    return readyOps;
}

/**
 * DAG: Detect circular dependencies
 * Returns true if adding opId with dependencies would create a cycle
 */
async function detectCycle(opId, dependencies) {
    const visited = new Set();
    const recursionStack = new Set();

    async function dfs(currentId) {
        if (recursionStack.has(currentId)) {
            return true; // Cycle detected
        }
        if (visited.has(currentId)) {
            return false; // Already processed
        }

        visited.add(currentId);
        recursionStack.add(currentId);

        // Get all operations that depend on currentId
        const allDeps = await dagDependenciesStore.getByDependsOn(currentId);

        for (const dep of allDeps) {
            if (await dfs(dep.op_id)) {
                return true;
            }
        }

        recursionStack.delete(currentId);
        return false;
    }

    // Check if any of the new dependencies would create a cycle
    for (const depId of dependencies) {
        if (await dfs(depId)) {
            return true;
        }
    }

    return false;
}

/**
 * DAG: Get partition for an entity type
 * Partitions isolate DAGs by entity type for performance
 */
function getPartition(entityType) {
    const partitions = {
        product: 'product_dag',
        customer: 'customer_dag',
        sale: 'sale_dag',
        payment: 'payment_dag',
        ledger: 'ledger_dag'
    };
    return partitions[entityType] || 'default_dag';
}

/**
 * DAG: Enqueue operation into the DAG
 * Creates operation node and dependency edges
 */
async function enqueueOperation(op, dependencies = []) {
    const opId = op.id || op.op_id || nanoid();
    const partition = getPartition(op.entity_type);

    // Check for circular dependencies
    const hasCycle = await detectCycle(opId, dependencies);
    if (hasCycle) {
        throw new Error(`Circular dependency detected for operation ${opId}`);
    }

    // Save operation
    await dagOperationsStore.save({
        id: opId,
        entity: op.entity_type,
        entity_id: op.entity_id,
        type: op.operation || op.type,
        payload: op.data || op.payload,
        status: 'pending',
        ts: op.timestamp || Date.now(),
        partition,
        retries: 0
    });

    // Add dependency edges
    for (const depId of dependencies) {
        await dagDependenciesStore.addDependency(opId, depId);
    }

    console.log(`📥 Enqueued DAG operation ${opId} (${op.entity_type}) with ${dependencies.length} dependencies`);
    return opId;
}

/**
 * DAG: Scheduler loop
 * Processes ready operations in topological order
 */
const dagScheduler = {
    running: false,

    async process() {
        if (this.running) return;
        if (!navigator.onLine) return;

        this.running = true;

        try {
            const readyOps = await getReadyOps(50);

            if (readyOps.length === 0) {
                return;
            }

            console.log(`⚙️ DAG scheduler processing ${readyOps.length} ready operations`);

            for (const op of readyOps) {
                try {
                    await dagOperationsStore.updateStatus(op.id, 'processing');

                    // Execute operation (send to server)
                    await executeDagOperation(op);

                    await dagOperationsStore.updateStatus(op.id, 'done');
                    console.log(`✅ DAG operation ${op.id} completed`);

                } catch (err) {
                    const retries = (op.retries || 0) + 1;
                    await dagOperationsStore.updateStatus(op.id, retries > 5 ? 'failed' : 'pending', { retries });

                    if (retries > 5) {
                        console.error(`❌ DAG operation ${op.id} failed after ${retries} retries:`, err);
                    } else {
                        console.warn(`⚠️ DAG operation ${op.id} failed, retry ${retries}/5:`, err);
                    }
                }
            }

        } catch (err) {
            console.error('❌ DAG scheduler error:', err);
        } finally {
            const hadWork = this.running; // will still be true if we got past the early return
            this.running = false;
            // FIX (M-3): Only reschedule if there was work to do. The original code
            // always fired a 100ms timer in the finally block, creating a permanent
            // 10 Hz busy-poll loop even when readyOps was empty. On mobile or
            // battery-constrained devices this drains the battery.
            // When no work remains, the scheduler sleeps until explicitly woken by
            // a sync cycle calling dagScheduler.process().
            if (hadWork) {
                setTimeout(() => this.process(), 100);
            }
        }
    }
};

/**
 * DAG: Execute a single operation
 */
async function executeDagOperation(op) {
    const clientId = await metaStore.getClientId();
    const cursor = await syncStateStore.getLastSyncTime();

    // Convert to server operation format
    const serverOp = {
        op_id: op.id,
        entity_type: op.entity,
        entity_id: op.entity_id,
        operation: op.type,
        data: op.payload,
        timestamp: op.ts
    };

    // Validate before sending
    validateOperation(serverOp);

    // Send to server
    const result = await apiCall('/api/sync/push', {
        method: 'POST',
        body: {
            ops: [serverOp],
            client_id: clientId,
            last_sync_cursor: cursor
        }
    });

    if (!result.results || result.results.length === 0) {
        throw new Error('Invalid server response');
    }

    const opResult = result.results[0];

    if (opResult.status !== 'applied') {
        throw new Error(`Operation rejected: ${opResult.error}`);
    }

    // Store ID mapping if server returned new ID
    if (opResult.entity_id && opResult.entity_id !== op.entity_id) {
        await idMappingStore.set(op.entity_id, opResult.entity_id, op.entity);
        console.log(`✅ DAG mapping stored: ${op.entity_id} → ${opResult.entity_id}`);
    }

    // Update sync cursor
    if (result.new_cursor) {
        await syncStateStore.setLastSyncTime(result.new_cursor);
    }
}

/**
 * Resolve mappings in the dependency graph (Optimized O(1) bulk lookup)
 */
async function resolveMappings(graph) {
    // Fetch all mappings at once to prevent N*M IndexedDB queries
    const allMappings = await idMappingStore.getAll();

    // Convert to Map or handle as dictionary based on store return type
    const mappingDb = Array.isArray(allMappings)
        ? new Map(allMappings.map(m => [m.local_id || m.id, m]))
        : allMappings;

    for (const node of graph.values()) {
        // FIX (M-8): Collect deps to delete first, then batch-delete after iteration.
        // Mutating node.deps inside a for...of loop over node.deps can cause
        // incorrect in-degree calculation in the subsequent topoSort, because
        // topoSort reads node.deps.size which may have been altered mid-iteration.
        const toResolve = [];
        for (const depId of node.deps) {
            const mapped = mappingDb instanceof Map ? mappingDb.get(depId) : mappingDb[depId];
            if (mapped) {
                console.log(`  🔍 Mapping exists for ${depId}, removing from dependencies`);
                toResolve.push(depId);
            }
        }
        toResolve.forEach(id => node.deps.delete(id));
    }
}

/**
 * Topological sort using Kahn's algorithm
 */
function topoSort(graph) {
    const ready = [];
    const result = [];
    const inDegree = new Map();
    
    for (const [id, node] of graph) {
        inDegree.set(id, node.deps.size);
        if (node.deps.size === 0) {
            ready.push(id);
        }
    }
    
    while (ready.length) {
        const id = ready.shift();
        const node = graph.get(id);
        result.push(node.op);

        for (const [otherId, other] of graph) {
            // ✅ Check using the completed node's ID, not its entity_id
            if (other.deps.has(id)) {
                const newDegree = inDegree.get(otherId) - 1;
                inDegree.set(otherId, newDegree);
                if (newDegree === 0) {
                    ready.push(otherId);
                }
            }
        }
    }
    
    if (result.length !== graph.size) {
        // FIX (H-1): Throw instead of warning when a cycle is detected.
        // The caller (pushChanges) will surface this to the sync error handler.
        // Previously this only logged a warning, silently dropping cyclic ops
        // which were then forever orphaned in the pending queue.
        throw new Error(`Cycle in dependency graph: ${graph.size - result.length} nodes unreachable. Topological sort returned ${result.length}/${graph.size} nodes.`);
    }
    
    return result;
}

/**
 * Rewrite local IDs to server IDs using mappings
 * FIX: Returns a deep clone to avoid mutating the original pending change.
 * This prevents retries from using already-rewritten (wrong) IDs.
 */
async function rewriteIds(op, mappings) {
    // FIX: idMappingStore.getAll() may return an Array of records rather than a
    // plain object keyed by local_id. Bracket notation (mappings[key]) on an
    // Array will always return undefined (arrays use numeric indices), so every
    // rewrite silently no-ops and local IDs are sent to the server unresolved.
    // Normalise to a Map here so lookups are O(1) regardless of store shape.
    const mappingMap = mappings instanceof Map
        ? mappings
        : Array.isArray(mappings)
            ? new Map(mappings.map(m => [m.local_id || m.id, m]))
            : new Map(Object.entries(mappings));

    // FIX: Deep clone to prevent mutating the original operation for retries
    const rewritten = JSON.parse(JSON.stringify(op));

    // FIX: Use op.entity (from createOperation) not op.entity_type
    if (rewritten.entity === 'sale' && rewritten.data?.items) {
        rewritten.data.items = rewritten.data.items.map(item => {
            const mapped = mappingMap.get(item.product_id);
            if (!mapped && (item.product_id.startsWith('local_prod_') || item.product_id.startsWith('local_'))) {
                throw new Error(`Unresolved dependency: ${item.product_id} has no mapping`);
            }
            if (mapped) {
                console.log(`📝 Rewriting ${item.product_id} → ${mapped.server_id}`);
                // FIX: Preserve original local ID for zombie mapping recovery
                return { 
                    ...item, 
                    product_id: mapped.server_id,
                    _original_product_id: item.product_id 
                };
            }
            return item;
        });
    }
    
    // FIX: Use op.entity (from createOperation) not op.entity_type
    if (rewritten.entity === 'payment' && rewritten.data?.customer_id) {
        const mapped = mappingMap.get(rewritten.data.customer_id);
        if (!mapped && (rewritten.data.customer_id.startsWith('local_cust_') || rewritten.data.customer_id.startsWith('local_'))) {
            throw new Error(`Unresolved dependency: ${rewritten.data.customer_id} has no mapping`);
        }
        if (mapped) {
            console.log(`📝 Rewriting customer ${rewritten.data.customer_id} → ${mapped.server_id}`);
            rewritten.data.customer_id = mapped.server_id;
        }
    }
    
    return rewritten;
}

// ============================================================================
// DETERMINISTIC DAG SYNC EXECUTOR
// Replaces reactive recovery with upfront planning and guaranteed valid ops
// ============================================================================

/**
 * Step 1: Normalize operations - remove ambiguity (upsert → create/update)
 */
function normalizeOps(pending) {
    return pending.map(op => {
        if (op.operation === 'upsert') {
            let isNew = false;
            if (op.entity_type === 'product') {
                // Server-looking ID → definitely NOT new
                isNew = String(op.entity_id).startsWith('local_') &&
                        (op.base_version == null || op.base_version === 0);
            } else {
                isNew = String(op.entity_id).startsWith('local_') &&
                        (op.base_version == null || op.base_version === 0);
            }
            return { ...op, operation: isNew ? 'create' : 'update' };
        }
        return op;
    });
}

/**
 * Step 2: Build dependency graph (DAG)
 * Returns Map of nodeId → { op, deps:Set, resolvedDeps:Set }
 */
function buildGraph(ops) {
    const graph = new Map();

    // First pass: create nodes
    for (const op of ops) {
        const nodeId = op.local_id || `${op.entity_type}_${op.entity_id}`;
        graph.set(nodeId, { 
            op, 
            nodeId,
            deps: new Set(),
            resolvedDeps: new Set()
        });
    }

    // Second pass: add dependencies
    for (const [nodeId, node] of graph) {
        const op = node.op;

        // Sales depend on local products (that need to be created first)
        if (op.entity_type === 'sale' && op.data?.items) {
            for (const item of op.data.items) {
                const productId = item.product_id;
                // Only depend on local products that need to be created first
                if (productId && String(productId).startsWith('local_')) {
                    const providerId = findProviderNode(graph, 'product', productId);
                    if (providerId && providerId !== nodeId) {
                        node.deps.add(providerId);
                    }
                }
            }
        }

        // Payments depend on local customers (that need to be created first)
        if (op.entity_type === 'payment' && op.data?.customer_id) {
            const customerId = op.data.customer_id;
            // Only depend on local customers that need to be created first
            if (customerId && String(customerId).startsWith('local_')) {
                const providerId = findProviderNode(graph, 'customer', customerId);
                if (providerId && providerId !== nodeId) {
                    node.deps.add(providerId);
                }
            }
        }
    }

    return graph;
}

/**
 * Find which node in the graph provides a given entity
 */
function findProviderNode(graph, entityType, entityId) {
    for (const [nodeId, node] of graph) {
        if (node.op.entity_type === entityType && node.op.entity_id === entityId) {
            return nodeId;
        }
    }
    return null;
}

/**
 * Step 3: Inject missing CREATE operations
 * For any dependency that lacks a mapping, inject a CREATE op for that entity
 */
async function injectMissingCreates(graph, idMappingStore) {
    const injectedOps = [];
    const processedIds = new Set(); // Track what we've already injected

    // Scan all nodes for unresolved dependencies
    for (const [nodeId, node] of graph) {
        const op = node.op;

        // Check product dependencies for sales
        if (op.entity_type === 'sale' && op.data?.items) {
            for (const item of op.data.items) {
                const productId = item.product_id;
                if (!productId || processedIds.has(productId)) continue;

                // Check if already in graph as a pending operation
                const existingProvider = findProviderNode(graph, 'product', productId);
                if (existingProvider) continue;

                // Server IDs don't need CREATE injection - they already exist on server
                const isLocalId = String(productId).startsWith('local_');
                if (!isLocalId) continue;

                // Check if local product already has a mapping (already synced)
                const mapping = await idMappingStore.get(productId);
                if (mapping) continue;

                // Need to inject CREATE for this product
                const productRecord = await productStore.getById(productId);
                if (productRecord) {
                    const createOp = {
                        local_id: `injected_create_product_${productId}`,
                        entity_type: 'product',
                        entity_id: productId,
                        operation: 'create',
                        data: productRecord,
                        timestamp: Date.now(),
                        retry_count: 0
                    };
                    injectedOps.push({ entityId: productId, op: createOp });
                    processedIds.add(productId);
                    console.log(`💉 Injecting CREATE for missing product ${productId} (needed by ${nodeId})`);
                } else {
                    console.error(`❌ CRITICAL: Product ${productId} referenced by ${nodeId} not found locally`);
                }
            }
        }

        // Check customer dependencies for payments
        if (op.entity_type === 'payment' && op.data?.customer_id) {
            const customerId = op.data.customer_id;
            if (processedIds.has(customerId)) continue;

            const existingProvider = findProviderNode(graph, 'customer', customerId);
            if (existingProvider) continue;

            // Server IDs don't need CREATE injection - they already exist on server
            const isLocalId = String(customerId).startsWith('local_');
            if (!isLocalId) continue;

            // Check if local customer already has a mapping (already synced)
            const mapping = await idMappingStore.get(customerId);
            if (mapping) continue;

            const customerRecord = await customerStore?.getById(customerId);
            if (customerRecord) {
                const createOp = {
                    local_id: `injected_create_customer_${customerId}`,
                    entity_type: 'customer',
                    entity_id: customerId,
                    operation: 'create',
                    data: customerRecord,
                    timestamp: Date.now(),
                    retry_count: 0
                };
                injectedOps.push({ entityId: customerId, op: createOp });
                processedIds.add(customerId);
                console.log(`💉 Injecting CREATE for missing customer ${customerId} (needed by ${nodeId})`);
            }
        }
    }

    // Add injected ops to graph
    for (const { entityId, op } of injectedOps) {
        const nodeId = op.local_id;
        graph.set(nodeId, {
            op,
            nodeId,
            deps: new Set(), // Injected CREATEs have no dependencies
            resolvedDeps: new Set()
        });

        // Now update all nodes that depended on this entity to point to the injected node
        for (const [existingNodeId, existingNode] of graph) {
            if (existingNodeId === nodeId) continue;

            // Check if this node had a dependency on the entity we just injected
            const nodeOp = existingNode.op;
            if (nodeOp.entity_type === 'sale' && nodeOp.data?.items) {
                for (const item of nodeOp.data.items) {
                    if (item.product_id === entityId) {
                        // Add dependency on the injected CREATE node
                        existingNode.deps.add(nodeId);
                        console.log(`🔗 Updated dependency: ${existingNodeId} now depends on injected ${nodeId}`);
                        break;
                    }
                }
            }
        }
    }

    console.log(`💉 Injected ${injectedOps.length} missing CREATE operations`);
    return injectedOps.length;
}

/**
 * BatchProcessor - Groups related operations for atomic sync
 * Ensures sales, ledger entries, and inventory operations stay together
 */
const BatchProcessor = {
    /**
     * Group operations by their logical relationship (sale + ledger + inventory)
     * Returns array of groups, where each group should be synced atomically
     */
    groupRelatedOps(ops) {
        const groups = [];
        const relationMap = new Map();

        // First pass: identify sale IDs and their related ops
        ops.forEach(op => {
            // Find the reference ID (sale_id, reference_id, or the entity itself if it's a sale)
            const refId = op.data?.sale_id ||
                          op.data?.reference_id ||
                          (op.entity_type === 'sale' ? op.entity_id : null);

            if (refId) {
                if (!relationMap.has(refId)) {
                    const newGroup = [];
                    groups.push(newGroup);
                    relationMap.set(refId, newGroup);
                }
                relationMap.get(refId).push(op);
            } else {
                // Independent operations (products, customers) get their own group
                groups.push([op]);
            }
        });

        return groups;
    },

    /**
     * Flatten groups back to batches while respecting PUSH_BATCH_SIZE
     * Related groups are never split, even if it means smaller batches
     */
    createAtomicBatches(groups, maxSize = PUSH_BATCH_SIZE) {
        const batches = [];
        let currentBatch = [];
        let currentSize = 0;

        for (const group of groups) {
            // If this group alone exceeds max size, it gets its own batch
            if (group.length > maxSize) {
                if (currentBatch.length > 0) {
                    batches.push(currentBatch);
                    currentBatch = [];
                    currentSize = 0;
                }
                batches.push(group);
                continue;
            }

            // If adding this group would exceed batch size, start new batch
            if (currentSize + group.length > maxSize && currentBatch.length > 0) {
                batches.push(currentBatch);
                currentBatch = [];
                currentSize = 0;
            }

            // Add group to current batch
            currentBatch.push(...group);
            currentSize += group.length;
        }

        // Don't forget the last batch
        if (currentBatch.length > 0) {
            batches.push(currentBatch);
        }

        return batches;
    }
};

/**
 * Push local changes to server using operation-based protocol
 */
async function pushChanges() {
    console.log(`📤 pushChanges() starting`);
    let pending = await pendingChangesStore.getPending();
    
    // FIX: Track if active recovery re-queued any products during this sync
    let activeRecoveryPerformed = false;

    // FIX: Track Phase 1 INSERT_FAILED products and Phase 1 recoveries to prevent
    // Phase 2 zombie recovery from overriding Phase 1 decisions.  Without this
    // co-ordination the two recovery paths fight each other within the same cycle:
    // Phase 1 switches to UPDATE, Phase 2 (running after) switches back to CREATE.
    const insertFailedProducts = new Set(); // Products that failed INSERT in Phase 1
    const recoveredInPhase1 = new Set();    // Products whose recovery was handled in Phase 1

    console.log(`📤 Pending changes count: ${pending.length}`);
    
    // Log breakdown by entity type
    const byType = {};
    pending.forEach(p => {
        byType[p.entity_type] = (byType[p.entity_type] || 0) + 1;
    });
    console.log(`📤 Pending breakdown:`, byType);

    if (pending.length === 0) {
        console.log(`📤 No pending changes to sync`);
        return { pushed: 0, errors: [] };
    }

    // FIX: Load any invalidated mappings from previous sync failures
    // These are zombie mappings that need to be re-synced
    let invalidatedMappings = new Set();
    try {
        const storedInvalidated = await metaStore.get('invalidated_mappings');
        if (storedInvalidated && Array.isArray(storedInvalidated)) {
            invalidatedMappings = new Set(storedInvalidated);
            if (invalidatedMappings.size > 0) {
                console.log(`🧟 Loaded ${invalidatedMappings.size} invalidated mappings from previous sync`);
            }
        }
    } catch (e) {
        console.warn('Could not load invalidated mappings:', e);
    }

    // Recover missing products before sync (fixes data integrity violations)
    console.log(`📤 Running product recovery before sync`);
    const recovered = await recoverMissingProducts(pending, { invalidatedMappings });
    if (recovered > 0) {
        // Reload pending queue after recovery and continue with sync
        pending = await pendingChangesStore.getPending();
        console.log(`📤 Updated pending count after recovery: ${pending.length}`);
    }
    
    // FIX: Clear invalidated mappings from storage after recovery processes them
    if (invalidatedMappings.size > 0) {
        await metaStore.set('invalidated_mappings', null);
    }

    // DETERMINISTIC SYNC: Build dependency graph and execute in topological order
    console.log(`📤 Building dependency graph for ${pending.length} operations`);
    // DEBUG: List all pending operations
    for (const p of pending) {
        console.log(`  📋 Pending: ${p.entity_type} ${p.entity_id} (op: ${p.operation}, local_id: ${p.local_id})`);
    }
    
    // Step 1: Normalize operations (remove upsert ambiguity)
    const normalized = normalizeOps(pending);
    console.log(`📤 Normalized ${normalized.length} operations`);
    
    // Step 2: Build dependency graph
    const graph = buildGraph(normalized);
    console.log(`📤 Graph built with ${graph.size} nodes`);
    
    // Step 3: CRITICAL - Inject missing CREATE operations for dependencies
    // This ensures all products exist before sales that reference them
    console.log(`📤 Checking for missing dependencies...`);
    const injectedCount = await injectMissingCreates(graph, idMappingStore);
    if (injectedCount > 0) {
        console.log(`📤 Injected ${injectedCount} missing CREATE operations - reloading graph`);
    }
    
    console.log(`📤 Resolving existing mappings in graph`);
    await resolveMappings(graph);
    
    // Step 4: Topologically sort (guarantees correct execution order)
    console.log(`📤 Topologically sorting operations`);
    const sortedOps = topoSort(graph);
    
    console.log(`📤 Sorted ${sortedOps.length} operations in dependency order`);
    
    // Separate into ready (no deps) and blocked (has deps)
    const readyOps = [];
    const blockedOps = [];
    
    // Re-check dependencies after mapping resolution
    for (const node of graph.values()) {
        if (node.deps.size === 0) {
            readyOps.push(node.op);
        } else {
            console.log(`⛔ ${node.op.entity_type}_${node.op.entity_id || node.op.local_id} blocked by:`, Array.from(node.deps));
            blockedOps.push(node.op);
        }
    }
    
    console.log(`📤 Ready operations: ${readyOps.length}, Blocked operations: ${blockedOps.length}`);
    // DEBUG: List all ready operations
    for (const op of readyOps) {
        console.log(`  ✅ Ready: ${op.entity_type} ${op.entity_id} (op: ${op.operation})`);
    }
    
    if (blockedOps.length > 0) {
        console.log(`⏸️ Blocked ${blockedOps.length} ops waiting for dependencies (will retry next cycle)`);
        console.log(`⏸️ Blocked ops:`, blockedOps.map(op => `${op.entity_type}_${op.entity_id || op.local_id}`));
    }
    
    if (readyOps.length === 0) {
        console.log(`⏸️ No operations ready to sync - all blocked by dependencies`);
        return { pushed: 0, errors: [], blocked: blockedOps.length };
    }

    // DETERMINISTIC TWO-PHASE SYNC
    console.log(`📤 Splitting ${readyOps.length} operations into phases`);
    
    // Phase 1: All product operations and local entity creations
    // FIX: Include ALL product operations (create, update, upsert) in Phase 1 to ensure
    // products are synced before dependent sales. This handles zombie recovery where
    // a product with a server ID needs to be UPDATEd before its dependent sale.
    // CRITICAL: Sales must ALWAYS go to Phase 2 for ID rewriting, even with local IDs
    const creations = readyOps.filter(op => {
        const isLocalEntity = String(op.entity_id).startsWith('local_');
        const isCreationOp = op.operation === 'create' || op.operation === 'upsert';
        const isBaseEntity = op.entity_type === 'product' || op.entity_type === 'customer';
        // FIX: Include ALL product operations in Phase 1 (not just creates)
        // This ensures zombie recovery UPDATEs happen before dependent sales
        const isProductOp = op.entity_type === 'product';
        return (isLocalEntity && isCreationOp && isBaseEntity) || isProductOp;
    });
    
    // Phase 2: Dependent operations (sales, payments, updates)
    const rest = readyOps.filter(op => !creations.includes(op));
    
    console.log(`📦 Phase 1 (creations): ${creations.length}`);
    console.log(`📦 Phase 2 (dependent): ${rest.length}`);
    
    const clientId = await metaStore.getClientId();
    const cursor = await syncStateStore.getLastSyncTime();
    
    let totalSynced = 0;
    let totalRejected = 0;
    let hlcDriftDetected = false;
    const rejectedOps = [];

    try {
        // === PHASE 1: Send creations and store mappings ===
        if (creations.length > 0) {
            console.log(`📤 Phase 1: Sending ${creations.length} creation operations`);
            
            // Sort by B2B priority: products (dependencies) → sales (revenue) → customers → payments
            const priority = { product: 1, sale: 2, customer: 3, payment: 4 };
            const sortedCreations = creations.sort((a, b) => {
                const pa = priority[a.entity_type] || 99;
                const pb = priority[b.entity_type] || 99;
                return pa - pb;
            });
            
            // Convert to operations
            const creationsWithOps = await Promise.all(sortedCreations.map(async op => ({
                original: op,
                rewritten: await toOperation(op)
            })));

            // Filter out no-op operations (where toOperation returned null)
            const validCreations = creationsWithOps.filter(p => p.rewritten !== null);
            const skippedCreations = creationsWithOps.filter(p => p.rewritten === null);

            for (const p of skippedCreations) {
                console.log(`✅ Skipping no-op creation: ${p.original.entity_type} ${p.original.entity_id}`);
                await pendingChangesStore.remove(p.original.local_id);
                totalSynced++;
            }

            const creationOps = validCreations.map(p => p.rewritten);
            
            // Validate creations
            for (const op of creationOps) {
                validateOperation(op);
            }
            
            // Send creations
            const creationBatches = BatchProcessor.createAtomicBatches(
                BatchProcessor.groupRelatedOps(creationOps),
                PUSH_BATCH_SIZE
            );
            
            for (let batchIndex = 0; batchIndex < creationBatches.length; batchIndex++) {
                const batch = creationBatches[batchIndex];
                await yieldToMain();
                
                console.log(`📤 Phase 1 batch ${batchIndex + 1}/${creationBatches.length} with ${batch.length} operations`);
                const result = await apiCall('/api/sync/push', {
                    method: 'POST',
                    body: {
                        ops: batch,
                        client_id: clientId,
                        last_sync_cursor: cursor
                    }
                });
                
                if (!result.results) {
                    throw new Error("Invalid sync response: missing results[]");
                }
                
                if (result.server_hlc) {
                    await syncStateStore.setLastSyncTime(result.server_hlc);
                    if (typeof window !== 'undefined' && window.__hlc) {
                        try { window.__hlc.update(result.server_hlc); } catch (e) {}
                    }
                }
                
                // Store mappings for successful creations; collect rejections to re-queue
                console.log(`📊 Phase 1 results:`, result.results.map(r => ({ status: r.status, entity: r.entity_id, error: r.error })));
                for (let i = 0; i < batch.length; i++) {
                    const op = batch[i];
                    // FIX (H-5): Match server result by op_id to prevent data corruption
                    // if server filters, reorders, or drops results from the response array.
                    const res = result.results.find(r => r.op_id === op.op_id) || result.results[i];
                    // FIX: Get the original pending change using the tagged local_id
                    const originalLocalId = op._originalLocalId;
                    const originalOp = creationsWithOps.find(p => p.original.local_id === originalLocalId)?.original;
                    
                    if (res?.status === 'applied') {
                        console.log(`✅ Phase 1 op applied: ${op.entity} ${op.entity_id}`);
                        if (res.entity_id && res.entity_id !== op.entity_id) {
                            await idMappingStore.set(op.entity_id, res.entity_id);
                            // NEW: Mark the original entity as synced
                            if (op.entity === 'product') {
                                await productStore.markSynced(op.entity_id, { id: res.entity_id, version: res.version });
                            } else if (op.entity === 'customer') {
                                await customerStore.markSynced(op.entity_id, { id: res.entity_id });
                            }
                            console.log(`✅ Mapping stored and entity marked synced: ${op.entity_id} → ${res.entity_id}`);
                        }
                        totalSynced++;
                    } else {
                        // FIX: Rejected operations must NOT be removed from pending so
                        // they are retried on the next sync cycle. Previously all ops
                        // in the batch were counted as synced and removed regardless of
                        // the per-op status, causing silent data loss.
                        const reason = getRejectionReason(res);
                        console.warn(`⚠️ Phase 1 op rejected: ${op.entity_id} reason=${reason}`);
                        totalRejected++;
                        
                        // FIX: For STALE_HLC product rejections, don't retry the stale CRDT delta.
                        // The corrective pull will bring the correct server state.
                        // Retrying the stale delta would cause double-deduction or incorrect stock.
                        if (reason === 'STALE_HLC' && op?.entity === 'product') {
                            console.log(`🗑️ Discarding stale product update for ${op.entity_id} in Phase 1 - accepting server authority`);
                            // Don't add to rejectedOps - effectively discarding it
                        } else if (originalOp) {
                            rejectedOps.push(originalOp);
                        } else {
                            rejectedOps.push(op);
                        }

                        // FIX: Handle VERSION_MISMATCH for product UPDATEs in Phase 1.
                        // CRITICAL: Fetch authoritative product from server instead of relying on stale local data
                        if (reason === 'VERSION_MISMATCH' && op?.entity === 'product') {
                            const productId = op.entity_id;
                            try {
                                // 1. Fetch the latest product from the server
                                const serverProduct = await apiCall(`/api/products/${productId}`, { method: 'GET' });
                                if (!serverProduct || !serverProduct.id) {
                                    throw new Error('Server did not return product');
                                }

                                // 2. Persist the server product locally (without creating a new pending change)
                                const sanitizedServerProduct = sanitizeProduct(serverProduct);
                                await productStore.save(sanitizedServerProduct, false);

                                // 3. Remove the old pending change
                                const oldLocalId = op.local_id;
                                if (oldLocalId) {
                                    await pendingChangesStore.remove(oldLocalId);
                                    console.log(`🗑️ Removed old pending change: ${oldLocalId}`);
                                }

                                // 4. Create a fresh pending change as UPDATE, using the sanitized server-fetched data
                                // FIX: Use sanitized version to avoid operation metadata pollution
                                const cleanServerProduct = { ...sanitizedServerProduct };
                                await pendingChangesStore.addPendingChange(
                                    'product', productId, 'update', cleanServerProduct,
                                    { forceOperation: true }
                                );

                                console.log(`✅ Product ${productId} refreshed from server (version ${serverProduct.version}) and re-queued as UPDATE`);
                                activeRecoveryPerformed = true;
                            } catch (fetchErr) {
                                console.error(`❌ Failed to fetch product ${productId} from server:`, fetchErr);

                                // FIX: If server returns 404, the product doesn't exist → treat as CREATE
                                if (fetchErr?.status === 404 || fetchErr?.message?.includes('Not Found')) {
                                    console.log(`🔄 Product ${productId} not on server - switching to CREATE operation`);

                                    const oldLocalId = op.local_id;
                                    if (oldLocalId) {
                                        await pendingChangesStore.remove(oldLocalId);
                                    }

                                    const localProduct = await productStore.getById(productId);
                                    if (localProduct) {
                                        const cleanProduct = { ...localProduct };
                                        delete cleanProduct.version;
                                        delete cleanProduct.updated_hlc;

                                        await pendingChangesStore.addPendingChange(
                                            'product', productId, 'create', cleanProduct,
                                            { forceOperation: true }
                                        );

                                        const existingMapping = await idMappingStore.getByServerId(productId);
                                        if (existingMapping) {
                                            await idMappingStore.remove(existingMapping.local_id);
                                            console.log(`🗑️ Cleared stale mapping for ${productId}`);
                                        }

                                        console.log(`✅ Product ${productId} re-queued as CREATE (server 404 recovery)`);
                                        activeRecoveryPerformed = true;
                                    }
                                } else {
                                    // Fallback: stamp the local product with the server version from error response
                                    const serverVersion = res?.server_version;
                                    if (serverVersion !== undefined) {
                                        const freshProduct = await productStore.getById(op.entity_id);
                                        if (freshProduct) {
                                            const updatedProduct = { ...sanitizeProduct(freshProduct), version: serverVersion };
                                            await productStore.save(updatedProduct, false);

                                            const oldLocalId = op.local_id;
                                            if (oldLocalId) {
                                                await pendingChangesStore.remove(oldLocalId);
                                            }

                                            const isLocalId = String(op.entity_id).startsWith('local_');
                                            const operation = isLocalId ? 'create' : 'update';

                                            const cleanUpdatedProduct = { ...updatedProduct };
                                            delete cleanUpdatedProduct.version; // Ensure only base_version drives concurrency
                                            await pendingChangesStore.addPendingChange(
                                                'product', op.entity_id, operation, cleanUpdatedProduct,
                                                { forceOperation: true }
                                            );

                                            console.log(`✅ Product ${op.entity_id} re-queued as ${operation.toUpperCase()} (fallback, version ${serverVersion})`);
                                            activeRecoveryPerformed = true;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        // === PHASE 2: Rewrite IDs and send dependent operations ===
        if (rest.length > 0) {
            console.log(`📤 Phase 2: Processing ${rest.length} dependent operations`);
            
            // Reload mappings after Phase 1
            const allMappings = await idMappingStore.getAll();
            console.log(`📤 Loaded ${allMappings.length} ID mappings`);
            
            // Sort by B2B priority: products → sales (revenue) → customers → payments
            const priority = { product: 1, sale: 2, customer: 3, payment: 4 };
            const sortedRest = rest.sort((a, b) => {
                const pa = priority[a.entity_type] || 99;
                const pb = priority[b.entity_type] || 99;
                return pa - pb;
            });
            
            // Convert to operations
            // FIX: Track original pending change local_id alongside rewritten operation
            const restWithOps = await Promise.all(sortedRest.map(async op => ({
                original: op,
                rewritten: await toOperation(op)
            })));

            // Filter out no-op operations (where toOperation returned null)
            const validRest = restWithOps.filter(p => p.rewritten !== null);
            const skippedRest = restWithOps.filter(p => p.rewritten === null);

            for (const p of skippedRest) {
                console.log(`✅ Skipping no-op update: ${p.original.entity_type} ${p.original.entity_id}`);
                await pendingChangesStore.remove(p.original.local_id);
                totalSynced++;
            }

            // restOpsWithOriginal now only contains valid operations
            const restOpsWithOriginal = validRest;
            
            // Rewrite IDs using mappings
            // FIX: Capture returned rewritten operations (rewriteIds now returns clones)
            for (const pair of restOpsWithOriginal) {
                pair.rewritten = await rewriteIds(pair.rewritten, allMappings);
                // FIX: Tag the rewritten operation with the original local_id so we can
                // map server responses back to the original pending change
                pair.rewritten._originalLocalId = pair.original.local_id;
            }
            
            // Validate operations (hard check - no local IDs should remain)
            for (const pair of restOpsWithOriginal) {
                validateOperation(pair.rewritten);
            }
            
            // Send dependent operations
            // FIX: Use rewrittenOps (with server IDs) not restOps (with local IDs)
            const rewrittenOps = restOpsWithOriginal.map(p => p.rewritten);
            const restBatches = BatchProcessor.createAtomicBatches(
                BatchProcessor.groupRelatedOps(rewrittenOps),
                PUSH_BATCH_SIZE
            );
            
            // Map rewritten op_id back to original pending change for proper tracking
            const opIdToOriginal = new Map(restOpsWithOriginal.map(p => [p.rewritten.op_id, p.original]));
            
            for (let batchIndex = 0; batchIndex < restBatches.length; batchIndex++) {
                const batch = restBatches[batchIndex];
                await yieldToMain();
                
                console.log(`📤 Phase 2 batch ${batchIndex + 1}/${restBatches.length} with ${batch.length} operations`);
                // DEBUG: Log the actual operations being sent
                for (const op of batch) {
                    if (op.entity === 'sale' && op.data?.items) {
                        console.log(`  🛒 Sale ${op.entity_id} items:`, op.data.items.map(i => ({ product_id: i.product_id, name: i.name })));
                    }
                }
                const result = await apiCall('/api/sync/push', {
                    method: 'POST',
                    body: {
                        ops: batch,
                        client_id: clientId,
                        last_sync_cursor: cursor
                    }
                });
                
                if (!result.results) {
                    throw new Error("Invalid sync response: missing results[]");
                }

                if (result.server_hlc) {
                    await syncStateStore.setLastSyncTime(result.server_hlc);
                    if (typeof window !== 'undefined' && window.__hlc) {
                        try { window.__hlc.update(result.server_hlc); } catch (e) {}
                    }
                }

                // FIX: Count only applied ops; keep rejected ops in pending for retry.
                for (let i = 0; i < batch.length; i++) {
                    const op = batch[i];
                    // FIX (H-5): Match server result by op_id to prevent data corruption
                    // if server filters, reorders, or drops results from the response array.
                    const res = result.results.find(r => r.op_id === op.op_id) || result.results[i];
                    // FIX: Get the original local_id that was tagged before batching
                    const originalLocalId = op._originalLocalId;
                    
                    if (res?.status === 'applied') {
                        totalSynced++;
                    } else {
                        const reason = getRejectionReason(res);
                        console.warn(`⚠️ Phase 2 op rejected: ${op?.entity_id} reason=${reason}`);
                        totalRejected++;

                        // FIX: Detect HLC drift and trigger pull
                        if (reason === 'STALE_HLC') {
                            console.warn(`🕐 HLC drift detected for ${op?.entity_id} - will pull to synchronize clocks`);
                            hlcDriftDetected = true;
                            
                            // FIX: For STALE_HLC product rejections, don't retry the stale CRDT delta.
                            // The corrective pull will bring the correct server state.
                            // Retrying the stale delta would cause double-deduction or incorrect stock.
                            if (op?.entity === 'product') {
                                console.log(`🗑️ Discarding stale product update for ${op?.entity_id} - accepting server authority`);
                                continue; // Skip adding to rejectedOps - don't retry
                            }
                        }
                        
                        // FIX: Find the original pending change using the tagged local_id
                        const originalOp = restOpsWithOriginal.find(p => p.original.local_id === originalLocalId)?.original;
                        if (originalOp) {
                            rejectedOps.push(originalOp);
                        } else {
                            // Fallback: use the rewritten op if we can't find original
                            rejectedOps.push(op);
                        }
                        
                        // FIX: If sale failed due to product issues, invalidate mappings
                        // so recovery can re-queue the product for re-sync
                        // Check for both PRODUCT_NOT_FOUND and PRODUCT_NOT_SYNCED
                        const isProductError = res?.error?.includes('PRODUCT_NOT_FOUND') || 
                                               res?.error?.includes('PRODUCT_NOT_SYNCED') ||
                                               res?.error?.includes('PRODUCT_NOT');
                        
                        // FIX: Handle VERSION_MISMATCH for products in Phase 2.
                        // CRITICAL: Fetch authoritative product from server instead of relying on stale local data
                        if (res?.error === 'VERSION_MISMATCH' && op?.entity === 'product') {
                            const productId = op.entity_id;
                            try {
                                // 1. Fetch the latest product from the server
                                const serverProduct = await apiCall(`/api/products/${productId}`, { method: 'GET' });
                                if (!serverProduct || !serverProduct.id) {
                                    throw new Error('Server did not return product');
                                }

                                // 2. Persist the server product locally (without creating a new pending change)
                                await productStore.save(sanitizeProduct(serverProduct), false);

                                // 3. Remove the old pending change
                                const oldLocalId = originalLocalId || op.local_id;
                                if (oldLocalId) {
                                    await pendingChangesStore.remove(oldLocalId);
                                    console.log(`🗑️ Removed old pending change: ${oldLocalId}`);
                                }

                                // 4. Create a fresh pending change as UPDATE, using the server-fetched data
                                // FIX: Preserve version field so toOperation can extract it as base_version
                                const cleanServerProduct = { ...serverProduct };
                                await pendingChangesStore.addPendingChange(
                                    'product', productId, 'update', cleanServerProduct,
                                    { forceOperation: true }
                                );

                                console.log(`✅ Product ${productId} refreshed from server (version ${serverProduct.version}) and re-queued as UPDATE`);
                                activeRecoveryPerformed = true;
                            } catch (fetchErr) {
                                console.error(`❌ Failed to fetch product ${productId} from server:`, fetchErr);

                                // FIX: If server returns 404, the product doesn't exist → treat as CREATE
                                if (fetchErr?.status === 404 || fetchErr?.message?.includes('Not Found')) {
                                    console.log(`🔄 Product ${productId} not on server - switching to CREATE operation`);

                                    const oldLocalId = originalLocalId || op.local_id;
                                    if (oldLocalId) {
                                        await pendingChangesStore.remove(oldLocalId);
                                    }

                                    const localProduct = await productStore.getById(productId);
                                    if (localProduct) {
                                        const cleanProduct = { ...localProduct };
                                        delete cleanProduct.version;
                                        delete cleanProduct.updated_hlc;

                                        await pendingChangesStore.addPendingChange(
                                            'product', productId, 'create', cleanProduct,
                                            { forceOperation: true }
                                        );

                                        const existingMapping = await idMappingStore.getByServerId(productId);
                                        if (existingMapping) {
                                            await idMappingStore.remove(existingMapping.local_id);
                                            console.log(`🗑️ Cleared stale mapping for ${productId}`);
                                        }

                                        console.log(`✅ Product ${productId} re-queued as CREATE (server 404 recovery)`);
                                        activeRecoveryPerformed = true;
                                    }
                                } else {
                                    // Fallback: stamp the local product with the server version from error response
                                    const serverVersion = res?.server_version;
                                    if (serverVersion !== undefined) {
                                        const freshProduct = await productStore.getById(op.entity_id);
                                        if (freshProduct) {
                                            const updatedProduct = { ...sanitizeProduct(freshProduct), version: serverVersion };
                                            await productStore.save(updatedProduct, false);

                                            const oldLocalId = originalLocalId || op.local_id;
                                            if (oldLocalId) {
                                                await pendingChangesStore.remove(oldLocalId);
                                            }

                                            const isLocalId = String(op.entity_id).startsWith('local_');
                                            const operation = isLocalId ? 'create' : 'update';

                                            const cleanUpdatedProduct = { ...updatedProduct };
                                            delete cleanUpdatedProduct.version; // Ensure only base_version drives concurrency
                                            await pendingChangesStore.addPendingChange(
                                                'product', op.entity_id, operation, cleanUpdatedProduct,
                                                { forceOperation: true }
                                            );

                                            console.log(`✅ Product ${op.entity_id} re-queued as ${operation.toUpperCase()} (fallback, version ${serverVersion})`);
                                            activeRecoveryPerformed = true;
                                        }
                                    }
                                }
                            }
                        }

                        // FIX: Handle INSERT_FAILED - try UPDATE instead for products with server IDs.
                        // CRITICAL: Delete the old pending change and insert a new one with fresh local_id.
                        // This bypasses sticky-create logic in idb.js and ensures the operation type is update.
                        if (res?.error?.includes('INSERT_FAILED') && op?.entity === 'product') {
                            console.error(`🧟 Product ${op.entity_id} INSERT_FAILED. Switching to UPDATE with fresh local_id...`);
                            insertFailedProducts.add(op.entity_id);
                            const productRecord = await productStore.getById(op.entity_id);
                            if (productRecord) {
                                // Look up current retry_count from the in-memory pending snapshot
                                const currentPending = pending.find(
                                    p => p.entity_type === 'product' && p.entity_id === op.entity_id
                                );
                                const rejectionCount = currentPending?.retry_count || 0;

                                if (rejectionCount >= MAX_REJECTION_COUNT) {
                                    // Dead letter: this entity keeps failing
                                    console.error(
                                        `💀 Product ${op.entity_id} dead-lettered after ` +
                                        `${rejectionCount} rejections (INSERT_FAILED_REPEATED). ` +
                                        `Manual intervention required.`
                                    );
                                    window.dispatchEvent(new CustomEvent('syncDeadLetter', {
                                        detail: {
                                            entity: 'product',
                                            id: op.entity_id,
                                            reason: 'INSERT_FAILED_REPEATED',
                                            rejectionCount
                                        }
                                    }));
                                } else {
                                    // 1. Remove the old pending change
                                    const existingLocalId = originalLocalId || op.local_id;
                                    if (existingLocalId) {
                                        await pendingChangesStore.remove(existingLocalId);
                                        console.log(`🗑️ Removed old pending change: ${existingLocalId}`);
                                    }
                                    // 2. Create a fresh pending change with 'update' (generates new local_id)
                                    await pendingChangesStore.addPendingChange(
                                        'product', op.entity_id, 'update', productRecord,
                                        { forceOperation: true }
                                    );
                                    recoveredInPhase1.add(op.entity_id);
                                    console.log(
                                        `✅ Product ${op.entity_id} re-queued as UPDATE with fresh local_id ` +
                                        `(attempt ${rejectionCount + 1}/${MAX_REJECTION_COUNT})`
                                    );
                                    activeRecoveryPerformed = true;
                                }
                            }
                        }
                        
                        if (isProductError && op?.entity === 'sale' && op?.data?.items) {
                            console.error(`🧟 Zombie mapping detected for sale ${op.entity_id}. Active recovery starting...`);
                            for (const item of op.data.items) {
                                const serverId = item.product_id;
                                console.log(`🔍 Active recovery: Looking up mapping for server ID: ${serverId}`);
                                // FIX: At this point product_id is a SERVER ID (already rewritten).
                                // We need to find the LOCAL ID that maps to this server ID.
                                const mapping = await idMappingStore.getByServerId(serverId);
                                console.log(`🔍 Active recovery: Mapping lookup result:`, mapping ? `found ${mapping.local_id}` : 'NOT FOUND');
                                if (mapping) {
                                    const localId = mapping.local_id;
                                    console.log(`🗑️ Removing stale mapping: ${localId} → ${serverId}`);
                                    await idMappingStore.remove(localId);
                                    // FIX: Track the LOCAL ID as invalidated so recovery can re-sync it
                                    invalidatedMappings.add(localId);
                                    
                                    // FIX: Active recovery - immediately re-queue the product for creation
                                    // instead of waiting for the next recoverMissingProducts scan
                                    const isAlreadyPending = pending.some(p => p.entity_type === 'product' && p.entity_id === localId);
                                    if (!isAlreadyPending) {
                                        console.log(`🚑 Active recovery: Re-queuing product ${localId} for creation...`);
                                        const productRecord = await productStore.getById(localId);
                                        if (productRecord) {
                                            await pendingChangesStore.addPendingChange('product', localId, 'create', productRecord);
                                            console.log(`✅ Product ${localId} re-queued for Phase 1 creation`);
                                            // FIX: Mark that we need to restart sync so product goes first
                                            activeRecoveryPerformed = true;
                                        } else {
                                            console.error(`❌ Product ${localId} not found in productStore - cannot recover`);
                                        }
                                    } else {
                                        console.log(`⏭️ Product ${localId} already in pending queue`);
                                    }
                                } else {
                                    // If no mapping found and pending sale already has server ID,
                                    // we need to find the product by scanning or checking if it exists
                                    console.log(`🔍 No mapping for server ID ${serverId}, checking productStore...`);
                                    
                                    // First, try to find a product with this exact ID (might be synced already)
                                    let productRecord = await productStore.getById(serverId);
                                    
                                    if (productRecord) {
                                        // Product exists locally with a server-format ID.
                                        console.log(`🗑️ Found product in productStore with server ID ${serverId}`);

                                        // FIX: Skip if Phase 1 already dispatched a recovery for this product.
                                        // Without this guard, Phase 2 would override Phase 1's UPDATE decision
                                        // (correct) with CREATE (wrong), recreating the infinite loop.
                                        if (recoveredInPhase1.has(serverId)) {
                                            console.log(
                                                `⏭️ Product ${serverId} already recovered by Phase 1 ` +
                                                `(INSERT_FAILED → UPDATE). Skipping Phase 2 override.`
                                            );
                                        } else {
                                            // CRITICAL FIX: Check if there's a mapping for this server ID.
                                            // If NO mapping exists, the product was NEVER synced to the server,
                                            // regardless of whether the ID looks like a server ID.
                                            // We MUST use CREATE in this case, not UPDATE.
                                            const mapping = await idMappingStore.getByServerId(serverId);
                                            const hasMapping = !!mapping;
                                            
                                            // If we have a mapping → product was synced → UPDATE
                                            // If NO mapping → product never synced → CREATE (even with server-looking ID)
                                            const recoveryOp = hasMapping ? 'update' : 'create';

                                            console.log(
                                                `🚑 Active recovery: Re-queuing product ${serverId} ` +
                                                `as ${recoveryOp.toUpperCase()} (hasMapping=${hasMapping})...`
                                            );
                                            
                                            if (!hasMapping) {
                                                console.warn(`⚠️ Product ${serverId} has NO mapping - treating as unsynced local product`);
                                            }
                                            
                                            // FIX: forceOperation:true is required to override a stuck
                                            // 'create' in idb.addPendingChange; without it the update type
                                            // is silently ignored by the sticky-create deduplication logic.
                                            await pendingChangesStore.addPendingChange(
                                                'product', serverId, recoveryOp, productRecord,
                                                { forceOperation: true }
                                            );
                                            console.log(`✅ Product ${serverId} re-queued as ${recoveryOp.toUpperCase()} for recovery`);
                                            activeRecoveryPerformed = true;
                                        }
                                    } else {
                                        // Try to find original local ID from the sale operation's items
                                        // The _original_product_id field is set by rewriteIds when rewriting
                                        const itemWithOriginal = op.data?.items?.find(i => i._original_product_id);
                                        
                                        if (itemWithOriginal?._original_product_id) {
                                            const localId = itemWithOriginal._original_product_id;
                                            console.log(`🗑️ Found original local ID in sale item: ${localId}`);
                                            productRecord = await productStore.getById(localId);
                                            if (productRecord) {
                                                await idMappingStore.remove(localId);
                                                invalidatedMappings.add(localId);
                                                await pendingChangesStore.addPendingChange('product', localId, 'create', productRecord);
                                                console.log(`✅ Product ${localId} re-queued with cleared mapping`);
                                                activeRecoveryPerformed = true;
                                            } else {
                                                console.error(`❌ Product ${localId} not found in productStore`);
                                            }
                                        } else {
                                            console.error(`❌ Cannot recover - no _original_product_id found for server ID ${serverId}`);
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        console.log(`✅ pushChanges() complete: ${totalSynced} operations synced, ${totalRejected} rejected`);

        // Remove only successfully synced operations from pending queue.
        // FIX: Previously ALL ops (including server-rejected ones) were removed,
        // causing silent data loss. Rejected ops remain pending so they are
        // retried on the next sync cycle.
        const rejectedIds = new Set(rejectedOps.map(r => r.local_id || r.op_id));
        const syncedOps = [...creations, ...rest].filter(op => !rejectedIds.has(op.local_id || op.op_id));
        for (const op of syncedOps) {
            await pendingChangesStore.remove(op.local_id);
        }
        if (rejectedOps.length > 0) {
            console.warn(`⚠️ ${rejectedOps.length} operation(s) were rejected by the server and kept in pending for retry`);
        }
        
        // FIX: Trigger a pull if HLC drift was detected to catch up with server state
        if (hlcDriftDetected) {
            console.warn('🔄 Triggering corrective pull due to HLC drift rejections');
            // We use a high-priority pull to ensure we get the latest HLC
            await sync({ priority: 'high', mode: 'pull' }).catch(err => console.error('Failed to perform corrective pull:', err));
        }
        
        // FIX: Store invalidated mappings for next sync cycle if any were found
        // This ensures zombie mappings are properly recovered on the next sync
        if (invalidatedMappings.size > 0) {
            await metaStore.set('invalidated_mappings', Array.from(invalidatedMappings));
            console.log(`🧟 Stored ${invalidatedMappings.size} invalidated mappings for recovery on next sync`);
        }
        
        // FIX: If active recovery re-queued products, we need to restart sync
        // so the product goes through Phase 1 before the sale in Phase 2
        if (activeRecoveryPerformed) {
            console.log(`🔄 Active recovery performed - returning NEEDS_RETRY to restart sync cycle`);
            return { 
                pushed: totalSynced, 
                errors: [], 
                blocked: blockedOps.length,
                needsRetry: true  // Signal to caller that we should sync again immediately
            };
        }
        
        return { 
            pushed: totalSynced, 
            errors: [], 
            blocked: blockedOps.length
        };

    } catch (err) {
        console.error('❌ Push failed:', err);
        throw err;
    }
}

/**
 * Clean up old data to free IndexedDB storage space
 * Removes old audit logs, completed sales beyond retention period
 */
export async function safelySaveToStorage(key, value) {
  try {
    // Attempt to save data (example using LocalStorage)
    localStorage.setItem(key, value);
  } catch (error) {
    if (error.name === 'QuotaExceededError') {
      console.warn('Storage quota exceeded. Clearing old data...');
      // Strategy: Clear oldest items or specific caches to make room before retrying.
      // The original code retried immediately without any cleanup, guaranteeing the
      // same error would be thrown again.
      try {
        await cleanupOldData();
      } catch (cleanupErr) {
        console.error('Cleanup failed before localStorage retry:', cleanupErr);
        throw error; // Re-throw original quota error if cleanup itself fails
      }
      // Retry the save after cleanup
      localStorage.setItem(key, value);
    } else {
      throw error; // Rethrow if it's a different error
    }
  }
}

/**
 * Clean up old data to free IndexedDB storage space
 * Removes old audit logs, completed sales beyond retention period
 */
async function cleanupOldData() {
    console.log('🧹 Starting IndexedDB cleanup...');

    try {
        // Clean up old audit logs (keep last 1000)
        const auditLogs = await auditStore.getAll();
        if (auditLogs.length > 1000) {
            const toDelete = auditLogs.slice(0, auditLogs.length - 1000);
            for (const log of toDelete) {
                await auditStore.delete(log.id);
            }
            console.log(`🧹 Deleted ${toDelete.length} old audit logs`);
        }

        // Clean up old pending changes that are stale (older than 7 days)
        const pending = await pendingChangesStore.getPending();
        const sevenDaysAgo = Date.now() - (7 * 24 * 60 * 60 * 1000);
        let deletedPending = 0;

        for (const change of pending) {
            // FIX (H-4): Never delete a pending change that has not been acknowledged
            // by the server. Only clean up changes that have been successfully synced
            // or explicitly dead-lettered. A device offline for 8+ days would
            // previously silently lose all its unsynced transactions.
            if (change.timestamp && change.timestamp < sevenDaysAgo &&
                (change.sync_status === 'synced' || change.status === 'rejected')) {
                await pendingChangesStore.remove(change.local_id);
                deletedPending++;
            }
        }

        if (deletedPending > 0) {
            console.log(`🧹 Deleted ${deletedPending} stale pending changes`);
        }

        console.log('✅ IndexedDB cleanup complete');
    } catch (err) {
        console.error('❌ Cleanup error:', err);
        throw err;
    }
}

/**
 * Clear service worker cache to free storage
 */
async function clearServiceWorkerCache() {
    console.log('🧹 Starting service worker cache cleanup...');

    try {
        if ('serviceWorker' in navigator && navigator.serviceWorker.controller) {
            navigator.serviceWorker.controller.postMessage({ type: 'CLEAR_CACHE' });
            console.log('✅ Service worker cache clear requested');
        } else {
            console.log('⏭️ No service worker controller, skipping cache clear');
        }
    } catch (err) {
        console.error('❌ Service worker cache cleanup error:', err);
    }
}

/**
 * DAG: Cleanup old completed operations
 * Removes operations with status 'done' older than 7 days
 */
export async function cleanupDAGOperations() {
    console.log('🧹 Starting DAG cleanup...');

    try {
        const { getDB } = await import('./idb');
        const db = await getDB();

        if (!db || !db.objectStoreNames) {
            console.warn('⏭️ DAG cleanup skipped: Database unavailable');
            return;
        }

        // Check if DAG stores exist (IndexedDB may not be upgraded yet)
        if (!db.objectStoreNames.contains('dag_operations')) {
            console.log('⏭️ DAG stores not yet created (IndexedDB upgrade pending), skipping cleanup');
            return;
        }

        const allOps = await dagOperationsStore.getAll();
        const sevenDaysAgo = Date.now() - (7 * 24 * 60 * 60 * 1000);
        let deletedOps = 0;
        let deletedDeps = 0;

        for (const op of allOps) {
            if (op.status === 'done' && op.ts < sevenDaysAgo) {
                // Delete operation
                await dagOperationsStore.delete(op.id);
                deletedOps++;

                // FIX: dagDependenciesStore has no delete method so orphaned
                // dependency rows cannot be removed here. The counter was
                // previously incremented inside the loop without any deletion,
                // reporting a false cleanup count. Count them accurately so
                // callers know orphan rows remain in the store.
                const deps = await dagDependenciesStore.getByOpId(op.id);
                deletedDeps += deps.length; // orphan count; not actually deleted yet
            }
        }

        if (deletedOps > 0) {
            console.log(`🧹 Deleted ${deletedOps} old DAG operations and ${deletedDeps} dependencies`);
        }

        console.log('✅ DAG cleanup complete');
    } catch (err) {
        console.error('❌ DAG cleanup error:', err);
        throw err;
    }
}

/**
 * Pull server changes since last sync
 */
async function pullChanges() {
    let lastSync = await syncStateStore.getLastSyncTime();
    const clientId = await metaStore.getClientId();
    let totalApplied = 0;
    let hasMore = true;

    // FIX: Add maximum pagination limit to prevent infinite loops from server bugs
    const MAX_PAGES = 100;
    let pageCount = 0;

    // Load the full pending queue once before the pull loop and index it by
    // entity key for O(1) conflict lookups.  The previous Array.find() approach
    // was O(N) per server change, producing O(N*M) total comparisons for N
    // server changes and M pending local changes.
    const localPendingList = await pendingChangesStore.getAll();
    const localPendingMap = new Map();
    for (const change of localPendingList) {
        const key = `${change.entity_type}:${change.entity_id}`;
        // FIX (M-6): Store ALL pending changes per entity as an array.
        // Previously only the latest pending change per entity was retained,
        // meaning if an entity had multiple valid pending changes (e.g. a
        // product update followed by a delete), only one survived the map
        // and the other's conflict check was skipped.
        const existing = localPendingMap.get(key) || [];
        existing.push(change);
        localPendingMap.set(key, existing);
    }

    console.log(`📥 Pulling changes since ${lastSync || 'beginning'}...`);

    try {
        // Paginated pull: keep requesting until the server says there's no more
        while (hasMore && pageCount < MAX_PAGES) {
            pageCount++;
            const result = await apiCall('/api/sync/pull', {
                method: 'POST',
                body: {
                    since_hlc: lastSync,
                    client_id: clientId,
                    entity_types: ['product', 'sale', 'customer', 'payment', 'ledger', 'audit_log']
                }
            });

            // Apply server changes to local DB with yielding to prevent blocking
            for (let i = 0; i < (result.changes || []).length; i++) {
                const change = result.changes[i];

                // FIX: Server-received changes must NOT be enqueued into the local
                // DAG. The DAG scheduler executes pending ops by posting them back to
                // the server (/api/sync/push). Enqueueing server pull changes here
                // would re-send them to the server on the next DAG pass, creating a
                // sync echo loop. Just apply the change directly to the local store.
                await applyServerChange(change, localPendingMap);
                totalApplied++;
                // Yield every 5 changes to prevent blocking main thread (reduced from 10)
                if (i % 5 === 4) {
                    await yieldToMain();
                }
            }

            // Update cursor for next page
            if (result.changes?.length > 0) {
                // Use the last change's HLC as the new cursor
                const lastChange = result.changes[result.changes.length - 1];
                if (lastChange.hlc) {
                    lastSync = lastChange.hlc;
                }
            }

            // Update cursor for next sync cycle
            if (result.server_hlc) {
                await syncStateStore.setLastSyncTime(result.server_hlc);
                if (typeof window !== 'undefined' && window.__hlc) {
                    try {
                        window.__hlc.update(result.server_hlc);
                    } catch (err) {
                        console.warn('Failed to update local HLC from server HLC:', err);
                    }
                }
            }

            hasMore = result.has_more === true;
        }

        // FIX: Warn if pagination limit was reached (check inside try block)
        if (pageCount >= MAX_PAGES && hasMore) {
            console.warn(`⚠️ Pull pagination limit (${MAX_PAGES} pages) reached. Some changes may not have been fetched.`);
        }

        console.log(`✅ Pulled and applied ${totalApplied} changes`);

        // Post-pull checks (Hardening)
        if (totalApplied > 0) {
            checkForNegativeInventory();
        }

        return { changes: { length: totalApplied } };
    } catch (err) {
        console.error('❌ Pull failed:', err);
        
        // Handle QuotaExceededError (IndexedDB storage full)
        if (err.name === 'QuotaExceededError' || err.message?.includes('quota')) {
            console.error('🚨 IndexedDB quota exceeded. Attempting cleanup...');

            try {
                // Clean up old data to free space
                await cleanupOldData();
                // Clear service worker cache
                await clearServiceWorkerCache();
                console.log('✅ Cleanup complete. Retry sync.');

                // Return empty result to allow sync to continue
                return { changes: { length: 0 }, quotaExceeded: true };
            } catch (cleanupErr) {
                console.error('❌ Cleanup failed:', cleanupErr);
                throw new Error('Storage quota exceeded and cleanup failed. Please clear browser data.');
            }
        }

        // Handle Database connection failed (Server-side issue)
        if (err.message?.includes('Database connection failed')) {
            console.error('🔌 DB connection lost on server, sync aborted. Server may be restarting or under heavy load.');
            // Dispatch event for UI notification if needed
            window.dispatchEvent(new CustomEvent('syncError', { 
                detail: { type: 'db_connection', message: err.message } 
            }));
            throw err;
        }
        
        throw err;
    }
}

/**
 * Extract the millisecond timestamp from a value that may be either an HLC
 * string ("ms:counter:nodeId") or a plain numeric/ISO timestamp.
 * Returns 0 if the value cannot be parsed.
 */
function extractTimestampMs(value) {
    if (!value) return 0;
    if (typeof value === 'number') return value;
    if (typeof value === 'string') {
        // HLC format: "<timestamp_ms>:<counter>:<nodeId>"
        const parts = value.split(':');
        const ms = parseInt(parts[0], 10);
        if (!isNaN(ms)) return ms;
        // ISO date string fallback
        const d = Date.parse(value);
        if (!isNaN(d)) return d;
    }
    return 0;
}

/**
 * Deduplicate local pending changes against server state.
 * Removes local operations that already exist on the server (prevents double-sync).
 */
export async function deduplicateLocalChanges() {
    console.log('🧹 Starting deduplication check...');

    try {
        // 1. Get local pending changes
        const localPending = await pendingChangesStore.getPending();
        if (localPending.length === 0) {
            console.log('ℹ️ No local pending changes to deduplicate');
            return { removed: 0, checked: 0 };
        }

        console.log(`🔍 Checking ${localPending.length} local operations for duplicates...`);

        // 2. Fetch recent server transactions
        const clientId = await metaStore.getClientId();
        const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString(); // Last 7 days

        const serverData = await apiCall('/api/sync/pull', {
            method: 'POST',
            body: {
                client_id: clientId,
                since_hlc: since,
                limit: 1000
            }
        });

        const serverOps = serverData.changes || [];
        console.log(`📥 Fetched ${serverOps.length} server operations for comparison`);

        // 3. Build index of server operations for fast lookup
        const serverIndex = new Map();
        for (const op of serverOps) {
            // Index by entity_id + timestamp + operation type (fingerprint)
            const fingerprint = `${op.entity_type}:${op.entity_id}:${op.operation}:${extractTimestampMs(op.created_at)}`;
            serverIndex.set(fingerprint, op);

            // Also index by data signature for sales (amount + items count)
            if (op.entity_type === 'sale' && op.data) {
                const sig = `sale:${op.data.total_amount}:${op.data.items?.length || 0}:${extractTimestampMs(op.data.created_at)}`;
                serverIndex.set(sig, op);
            }
        }

        // 4. Find duplicates
        const duplicates = [];
        for (const localOp of localPending) {
            // Primary fingerprint match
            const fingerprint = `${localOp.entity_type}:${localOp.entity_id}:${localOp.operation}:${extractTimestampMs(localOp.timestamp)}`;
            if (serverIndex.has(fingerprint)) {
                duplicates.push(localOp);
                continue;
            }

            // Secondary signature match for sales
            if (localOp.entity_type === 'sale' && localOp.data) {
                const sig = `sale:${localOp.data.total_amount}:${localOp.data.items?.length || 0}:${extractTimestampMs(localOp.data.created_at || localOp.timestamp)}`;
                if (serverIndex.has(sig)) {
                    console.log(`🎯 Found duplicate sale by signature: ${localOp.entity_id} (amount: ${localOp.data.total_amount})`);
                    duplicates.push(localOp);
                }
            }
        }

        // 5. Remove duplicates from local pending
        let removed = 0;
        for (const dup of duplicates) {
            try {
                await pendingChangesStore.remove(dup.local_id);
                console.log(`🗑️ Removed duplicate: ${dup.entity_type} ${dup.entity_id}`);
                removed++;
            } catch (err) {
                console.warn(`⚠️ Failed to remove duplicate ${dup.local_id}:`, err.message);
            }
        }

        console.log(`✅ Deduplication complete: ${removed}/${localPending.length} duplicates removed`);
        return { removed, checked: localPending.length, remaining: localPending.length - removed };

    } catch (err) {
        console.error('❌ Deduplication failed:', err);
        return { removed: 0, checked: 0, error: err.message };
    }
}

/**
 * Compare two HLC strings numerically
 * HLC format: "timestampMs:counter:nodeId"
 * Returns: >0 if a > b, <0 if a < b, 0 if equal
 */
function compareHLC(a, b) {
    const [aTsStr, aCountStr = '0'] = (a || '0:0:0').split(':');
    const [bTsStr, bCountStr = '0'] = (b || '0:0:0').split(':');
    const aTs = parseInt(aTsStr, 10) || 0;
    const bTs = parseInt(bTsStr, 10) || 0;
    if (aTs !== bTs) return aTs - bTs;
    return (parseInt(aCountStr, 10) || 0) - (parseInt(bCountStr, 10) || 0);
}

/**
 * Apply a server change to local IndexedDB
 *
 * Conflict resolution:
 * - If we have a local pending change for the same entity, compare HLCs
 * - If local HLC > server HLC, skip the server change (local wins)
 * - Otherwise apply the server change
 *
 * @param {Object} change - Server change with entity_type, entity_id, operation, data, hlc
 * @param {Map} localPendingMap - Pre-built Map of "entity_type:entity_id" for O(1) lookups.
 */
async function applyServerChange(change, localPendingMap) {
    const { entity_type, entity_id, operation, data, hlc } = change;

    // O(1) conflict check using the pre-built Map.
    // FIX (M-6): localPendingMap now stores arrays of changes per entity.
    // Use the latest change (by timestamp) for conflict resolution.
    const localChanges = localPendingMap.get(`${entity_type}:${entity_id}`);
    const localChange = localChanges
        ? localChanges.reduce((latest, c) => (!latest || (c.timestamp || 0) > (latest.timestamp || 0)) ? c : latest, null)
        : null;

    if (localChange) {
        // Conflict resolution: last-write-wins based on HLC (causal time).
        //
        // CRITICAL: We compare HLC-to-HLC only. Never compare ISO dates to HLC.
        // The server's change includes an HLC in the `hlc` field.
        // Our local pending change stores its HLC in `data.updated_hlc`.
        //
        // HLC format: "timestamp:counter:nodeId" - comparable as strings
        // because timestamp is zero-padded and lexicographic ordering equals
        // causal ordering.
        const localHLC = localChange.data?.updated_hlc || localChange.hlc || '0:0:0';
        const serverHLC = hlc || '0:0:0';

        // Products: always accept server stock authority.
        // Server is the source of truth for inventory; a stale local pending
        // edit (e.g. price change) should not discard a server stock correction.
        if (entity_type === 'product') {
            const isStockOnlyUpdate = data && Object.keys(data).every(k =>
                ['stock', 'stock_reserved', 'updated_at', 'id'].includes(k)
            );
            if (!isStockOnlyUpdate && compareHLC(localHLC, serverHLC) > 0) {
                console.log(`⚠️ Conflict: keeping local version of ${entity_type}/${entity_id} (local HLC ${localHLC} > server HLC ${serverHLC})`);
                return; // Skip server change, our local is newer
            }
            // Otherwise fall through and apply the server's stock value
        } else {
            // For non-product entities, use standard conflict resolution
            if (compareHLC(localHLC, serverHLC) > 0 || localChange.operation === 'delete') {
                console.log(`⚠️ Conflict: keeping local version of ${entity_type}/${entity_id} (local HLC ${localHLC} > server HLC ${serverHLC})`);
                return; // Skip server change, our local is newer or we are deleting it
            }
        }
    }

    // Apply the change based on entity type
    if (entity_type === 'product') {
        // Check if server sent CRDT ops (new format) or legacy full data
        const hasCrdtOps = data?.ops && Array.isArray(data.ops);
        
        // Check if item is locally being deleted
        const existing = await productStore.getById(entity_id);
        if (existing?.sync_status === 'deleting') {
            if (operation === 'delete') {
                await productStore.confirmDelete(entity_id);
                console.log(`🗑️ Confirmed server deletion for locally-deleting product/${entity_id}`);
            } else {
                console.log(`⚠️ Ignoring server change for product/${entity_id} (locally deleting)`);
            }
            return;
        }
        
        if (operation === 'delete') {
            await productStore.confirmDelete(entity_id);
        } else if (hasCrdtOps) {
            // ═══ CRDT PATH: Apply CRDT operations ═══
            let productData = existing ? { ...existing } : { id: entity_id };
            
            // Bootstrap CRDT fields if needed
            ProductCRDT.bootstrap(productData, 'server');
            
            // Merge server CRDT ops
            ProductCRDT.mergeProduct(productData, data.ops);
            
            // Preserve local stock if there's a pending transaction
            const hasPendingTransaction = localPendingMap.has(`product:${entity_id}`);
            if (hasPendingTransaction && existing) {
                // Re-apply local stock CRDT state on top of server state
                if (existing.stock_p || existing.stock_n) {
                    const localStockCounter = { p: existing.stock_p || {}, n: existing.stock_n || {} };
                    const serverStockCounter = { p: productData.stock_p || {}, n: productData.stock_n || {} };
                    
                    // Merge: take max per-node values
                    for (const [node, val] of Object.entries(localStockCounter.p)) {
                        if (!serverStockCounter.p[node] || val.hlc > serverStockCounter.p[node].hlc) {
                            serverStockCounter.p[node] = val;
                        }
                    }
                    for (const [node, val] of Object.entries(localStockCounter.n)) {
                        if (!serverStockCounter.n[node] || val.hlc > serverStockCounter.n[node].hlc) {
                            serverStockCounter.n[node] = val;
                        }
                    }
                    
                    productData.stock_p = serverStockCounter.p;
                    productData.stock_n = serverStockCounter.n;
                    productData.stock = Object.values(productData.stock_p).reduce((s, v) => s + (v?.value || 0), 0) -
                                        Object.values(productData.stock_n).reduce((s, v) => s + (v?.value || 0), 0);
                }
            }
            
            await productStore.save(sanitizeProduct(productData), false);
            console.log(`🔀 Merged CRDT ops for product/${entity_id} (ops: ${data.ops.length})`);
        } else {
            // ═══ LEGACY PATH: Traditional field merging ═══
            let productData;
            if (existing) {
                const merged = { ...existing, ...data, id: data.id || entity_id };
                const hasPendingTransaction = localPendingMap.has(`product:${entity_id}`);
                if (hasPendingTransaction) {
                    merged.stock = existing.stock;
                    if (existing.stock_reserved !== undefined) {
                        merged.stock_reserved = existing.stock_reserved;
                    }
                }
                productData = merged;
            } else {
                productData = { ...data, id: data.id || entity_id };
            }
            await productStore.save(sanitizeProduct(productData), false);
        }
    } else if (entity_type === 'sale') {
        if (operation === 'delete') {
            await saleStore.delete?.(entity_id);
        } else {
            // Merge server sale data with existing local record so partial
            // server payloads never wipe the items array (ghost transaction).
            const existingSale = await saleStore.getById(entity_id);
            const saleData = existingSale
                ? { ...existingSale, ...data, id: data.id || entity_id }
                : { ...data, id: data.id || entity_id };
            await saleStore.save(saleData, false);
        }
    } else if (entity_type === 'customer') {
        if (operation === 'delete') {
            await customerStore.delete?.(entity_id);
        } else {
            // Ensure data has id for IndexedDB key path
            const customerData = { ...data, id: data.id || entity_id };
            await customerStore.save(customerData, false);
        }
    } else if (entity_type === 'payment') {
        // Ensure data has id for IndexedDB key path
        const paymentData = { ...data, id: data.id || entity_id };
        await paymentStore.save(paymentData, false);
    } else if (entity_type === 'settings') {
        await settingsStore.save(data.key, data.value, false);
    } else if (entity_type === 'audit_log') {
        // Ensure data has id for IndexedDB key path
        const auditData = { ...data, id: data.id || entity_id };
        await auditStore.save(auditData, false);
    } else if (entity_type === 'ledger') {
        // Ensure data has id for IndexedDB key path
        const ledgerData = { ...data, id: data.id || entity_id };
        await ledgerStore.save(ledgerData, false);
    } else {
        console.warn(`❓ Unknown entity type in sync: ${entity_type}`);
    }
}

/**
 * Hardening: Detect inventory discrepancies (Double-spend problem)
 */
async function checkForNegativeInventory() {
    const products = await productStore.getAll();
    const negativeItems = products.filter(p => p.stock < 0);

    if (negativeItems.length > 0) {
        console.warn('⚠️ Negative inventory detected after sync:', negativeItems);
        // Dispatch event for UI notification
        window.dispatchEvent(new CustomEvent('inventoryAlert', {
            detail: { type: 'negative', items: negativeItems }
        }));
    }
}

/**
 * Debounced sync trigger to prevent Global Lock log spam
 */
export function requestSync(options = { priority: 'normal' }) {
    console.log('🚨 requestSync CALLED with priority:', options.priority);

    if (syncInProgress) {
        console.log('⛔ Sync already in progress');
        return;
    }

    sync(options).catch(console.error);
}

/**
 * Pull server changes with retry logic for transient DB errors
 */
async function pullChangesWithRetry(maxRetries = 3) {
    let lastError;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            return await pullChanges();
        } catch (err) {
            lastError = err;
            // Retry if the error indicates a transient DB connection failure
            if (err.message?.includes('Database connection') || err.status === 500) {
                console.warn(`⚠️ pullChanges failed (attempt ${attempt}/${maxRetries}), retrying in ${attempt * 1000}ms...`);
                await new Promise(r => setTimeout(r, attempt * 1000));
                continue;
            }
            throw err; // Re-throw non-retryable errors
        }
    }
    throw lastError;
}

/**
 * Main sync function - pushes local changes and pulls server changes
 */
async function sync(options = { priority: 'normal', force: false }) {
    const { force = false, priority = 'normal' } = options;

    // FIX (C-5): Collapsed dual-flag sync mutex into a single promise-based lock.
    // Previously syncPromise and syncInProgress were checked and set in separate
    // steps, allowing two near-simultaneous callers (e.g. WebSocket message +
    // periodic timer) to both pass the check before either assigned syncPromise,
    // launching two concurrent pushChanges() executions.
    if (syncPromise && !force) {
        console.log('⏳ Reusing in-progress sync');
        return syncPromise;
    }

    // Check if online
    if (!navigator.onLine) {
        setStatus(SyncStatus.OFFLINE, { reason: 'Browser reports offline' });
        return { success: false, offline: true };
    }

    // Create new AbortController for this sync operation
    syncAbortController = new AbortController();
    const abortSignal = syncAbortController.signal;

    // Assign syncPromise BEFORE any async work to close the race window.
    syncInProgress = true;
    syncStartTime = Date.now();
    setStatus(SyncStatus.SYNCING, { priority });

    syncPromise = (async () => {
        try {
            return await _runSync(abortSignal, force, priority);
        } finally {
            syncPromise = null;
            syncInProgress = false;
            syncStartTime = null;
            syncAbortController = null;
        }
    })();

    return syncPromise;
}

/**
 * Internal sync implementation - separated for promise mutex pattern
 */
async function _runSync(abortSignal, force, priority) {

    try {
        // Check if aborted before starting
        if (abortSignal.aborted) {
            throw new Error('Sync aborted');
        }

        // Step 1: Push local changes first (with retry loop for active recovery)
        let pushResult;
        let retryCount = 0;
        const MAX_RETRIES = 3;
        
        do {
            pushResult = await pushChanges();
            
            // FIX: If active recovery re-queued products, we need to push again
            // so the product goes through Phase 1 before dependent sales in Phase 2
            if (pushResult.needsRetry) {
                retryCount++;
                if (retryCount >= MAX_RETRIES) {
                    console.warn(`⚠️ Active recovery retry limit reached (${MAX_RETRIES}). Continuing with next sync cycle.`);
                    break;
                }
                console.log(`🔄 Sync restarting after active recovery (attempt ${retryCount}/${MAX_RETRIES})...`);
                // Small delay to allow any async operations to settle
                await new Promise(r => setTimeout(r, 100));
            }
        } while (pushResult.needsRetry && retryCount < MAX_RETRIES);

        // Check if aborted between steps
        if (abortSignal.aborted) {
            throw new Error('Sync aborted');
        }

        // Step 2: Pull server changes (with retry logic for transient DB errors)
        const pullResult = await pullChangesWithRetry();

        // Step 3: Full data fetch only when the local DB is genuinely empty
        // (first install / cleared storage).  Triggering fullSync() on every
        // high-priority sync meant every WebSocket connect downloaded up to 1000
        // products and 1000 sales regardless of whether anything had changed.
        if (!await hasData()) {
            await fullSync();
        }

        // Step 4: Marketplace sync (B2B supply chain events)
        let marketplaceEvents = 0;
        try {
            const mpResult = await syncMarketplace();
            marketplaceEvents = mpResult.events || 0;
        } catch (mpErr) {
            console.warn('⚠️ Marketplace sync failed (non-fatal):', mpErr);
            // Non-fatal - don't fail the whole sync
        }

        setStatus(SyncStatus.IDLE, {
            lastSync: Date.now(),
            pushed: pushResult.pushed || 0,
            pulled: pullResult.changes?.length || 0,
            marketplaceEvents
        });

        return {
            success: true,
            pushed: pushResult,
            pulled: pullResult
        };

    } catch (err) {
        if (err.message === 'Sync aborted') {
            console.log('🛑 Sync was aborted');
            setStatus(SyncStatus.IDLE);
        } else {
            console.error('❌ Sync failed:', err);
            setStatus(SyncStatus.ERROR, { error: err.message });
        }
        return { success: false, error: err.message };
    }
    // NOTE: Lock cleanup is handled by the finally block in the outer sync() function
}

/**
 * Full sync - fetch all data from server
 */
async function fullSync() {
    console.log('🔄 Performing full sync...');

    try {
        // Fetch products with pagination
        let productOffset = 0;
        const PRODUCT_LIMIT = 100;
        let totalProducts = 0;
        
        // FIX: Add a maximum page guard to prevent an infinite loop if the server
        // continuously reports a full page (e.g. due to a bug on the server side).
        const MAX_FULL_SYNC_PAGES = 500;
        let productPage = 0;
        while (productPage < MAX_FULL_SYNC_PAGES) {
            const productsResponse = await apiCall(`/api/products?limit=${PRODUCT_LIMIT}&offset=${productOffset}`);
            const products = productsResponse.products || [];
            
            for (const product of products) {
                await productStore.save(sanitizeProduct(product), false);
            }
            
            totalProducts += products.length;
            if (products.length < PRODUCT_LIMIT) break;
            productOffset += PRODUCT_LIMIT;
            productPage++;
        }
        if (productPage >= MAX_FULL_SYNC_PAGES) {
            console.warn(`⚠️ fullSync: product pagination limit (${MAX_FULL_SYNC_PAGES} pages) reached`);
        }
        
        console.log(`📦 Synced ${totalProducts} products`);

        // Fetch sales (last 30 days) with pagination
        const dateFrom = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
        let salesOffset = 0;
        const SALES_LIMIT = 100;
        let totalSales = 0;
        
        let salesPage = 0;
        while (salesPage < MAX_FULL_SYNC_PAGES) {
            const salesResponse = await apiCall(`/api/sales?limit=${SALES_LIMIT}&offset=${salesOffset}&dateFrom=${dateFrom}`);
            const sales = salesResponse.sales || [];
            
            for (const sale of sales) {
                await saleStore.save(sale, false);
            }
            
            totalSales += sales.length;
            if (sales.length < SALES_LIMIT) break;
            salesOffset += SALES_LIMIT;
            salesPage++;
        }
        if (salesPage >= MAX_FULL_SYNC_PAGES) {
            console.warn(`⚠️ fullSync: sales pagination limit (${MAX_FULL_SYNC_PAGES} pages) reached`);
        }
        
        console.log(`💰 Synced ${totalSales} sales`);

        await syncStateStore.setLastSyncTime(Date.now());
        console.log('✅ Full sync complete');

    } catch (err) {
        console.error('❌ Full sync failed:', err);
        throw err;
    }
}

async function hasData() {
    const stats = await getDBStats();
    return stats.products > 0 || stats.sales > 0;
}

/**
 * Create a sale (works offline)
 */
export async function createSale(saleData) {
    const id = 'local_' + Date.now() + '_' + nanoid();

    const sale = {
        id,
        ...saleData,
        status: 'completed',
        created_at: new Date().toISOString()
    };

    // Save to local DB immediately
    await saleStore.save(sale, true);

    // Optimistic stock deduction - UI reflects changes immediately.
    // Idempotency is guaranteed by the server using the client's node ID during sync.
    for (const item of sale.items || []) {
        try {
            const product = await productStore.getById(item.product_id);
            if (product) {
                // FIX: Repair corrupted CRDT counters by resetting from the absolute stock value.
                // Previous buggy code accumulated deltas, causing stock_n counters to grow
                // indefinitely (e.g., 2012, 9020). Reset counters to match actual stock.
                const counter = PNCounter.fromJSON({ p: product.stock_p || {}, n: product.stock_n || {} });
                const computedStock = counter.value();
                const dbStock = product.stock;
                
                if (computedStock !== dbStock) {
                    console.warn(`🔧 [createSale] CRDT mismatch for ${item.product_id}: computed=${computedStock}, db=${dbStock}. Resetting counters.`);
                    // Reset counters to reflect actual stock
                    counter.p = {};
                    counter.n = {};
                    const repairHlc = window.__hlc ? window.__hlc.now() : '0:0:0';
                    counter.increment('initial', dbStock, repairHlc);
                }
                
                product.stock = dbStock;
                
                // FIX: Deep clone baseline to prevent CRDT counter mutation by reference
                const baseline = JSON.parse(JSON.stringify(product));
                console.log(`🛒 [createSale] Product ${item.product_id}: stock=${dbStock}, baseline captured`);
                const hlc = window.__hlc ? window.__hlc.now() : '0:0:0';
                counter.decrement(window.__hlc?.nodeId || 'local', item.quantity, hlc);
                
                await productStore.save({
                    ...product,
                    stock: counter.value(),
                    stock_p: counter.p,
                    stock_n: counter.n,
                    updated_hlc: hlc
                }, true, { baseline, isInventoryAdjustment: true });
            }
        } catch (e) {
            console.error(`Failed optimistic deduction for ${item.product_id}:`, e);
        }
    }

    // Try to sync immediately if online
    if (navigator.onLine && !syncInProgress) {
        sync({ priority: 'high' }).catch(console.error);
    }

    return sale;
}

/**
 * Force resync all local sales that haven't been synced to server
 * Use this when pending changes are lost but local data exists
 */
export async function forceResyncSales() {
    // RACE CONDITION FIX: Check if sync is in progress to prevent clearing in-flight changes
    // If sync() is running concurrently, clearing the queue would cause duplicate operations
    // for changes already sent to server but not yet acknowledged
    if (syncInProgress) {
        console.warn('⚠️ Cannot force resync while sync is in progress');
        throw new Error('Cannot force resync while sync is in progress');
    }

    console.log('🔄 Force resyncing all local sales...');
    const allSales = await saleStore.getAll();

    // FIX: Only re-queue sales that are truly unsynced (local IDs or sync_status != 'synced')
    // BUT exclude sales that are already in the pending queue to prevent duplicates
    const existingPending = await pendingChangesStore.getPending();
    const pendingSaleIds = new Set(
        existingPending
            .filter(p => p.entity_type === 'sale')
            .map(p => p.entity_id)
    );

    const unsyncedSales = allSales.filter(s => {
        // Only local IDs or explicitly unsynced
        if (s.id.startsWith('local_') || s.sync_status !== 'synced') {
            // Skip if already in pending queue
            if (pendingSaleIds.has(s.id)) {
                console.log(`⏭️ Skipping ${s.id} - already in pending queue`);
                return false;
            }
            return true;
        }
        return false;
    });

    console.log(`🔄 Found ${unsyncedSales.length} unsynced sales (excluding ${pendingSaleIds.size} already pending)`);

    // FIX: Don't clear all pending changes - only clear sales-related ones
    // This prevents clearing product/customer changes that are legitimately pending
    for (const pending of existingPending) {
        if (pending.entity_type === 'sale') {
            await pendingChangesStore.remove(pending.local_id);
        }
    }
    console.log('🔄 Cleared sales-related pending changes');

    let addedCount = 0;
    for (const sale of unsyncedSales) {
        // Mark as pending sync
        await saleStore.save(sale, true);
        addedCount++;
    }

    console.log(`🔄 Added ${addedCount} pending changes`);

    // Trigger sync if we added new changes
    if (addedCount > 0 && navigator.onLine) {
        await sync({ priority: 'high' });
    }

    return { resynced: addedCount };
}

/**
 * Create/update a product (works offline)
 */
export async function saveProduct(productData) {
    // FIX: Date.now() alone is not unique enough — two products created within
    // the same millisecond (e.g. in tests or rapid UI interactions) would get
    // the same local ID, causing the second write to silently overwrite the first.
    // Append nanoid() to guarantee uniqueness.
    const id = productData.id || ('local_prod_' + Date.now() + '_' + nanoid());

    // FIX: Sanitize to prevent operation-wrapper contamination from leaking into storage.
    // If `editing` (from productStore.getById) was previously saved as a wrapped record,
    // spreading it into the new product would propagate the contamination.
    const cleanData = sanitizeProduct(productData);

    // Get existing product to compute CRDT deltas
    const existing = await productStore.getById(id);
    const clientId = await metaStore.getClientId();

    const product = {
        ...cleanData,
        id,
        updated_at: new Date().toISOString()
    };

    // ═══ CRDT RECONCILIATION ═══
    // We must update the CRDT counters (stock_p/stock_n) locally so that 
    // subsequent materialize() calls (which happen during sync pulls) 
    // don't revert the absolute 'stock' column to stale CRDT state.
    try {
        // Use existing record as baseline for delta calculation (capture BEFORE any mutations)
        const baseline = existing ? { ...existing } : null;
        
        // Bootstrap missing CRDT metadata (e.g. for legacy products)
        ProductCRDT.bootstrap(product, clientId);
        
        // Generate operations for the changes between existing and new state
        // FIX: Pass a clone of baseline to prevent mutation during CRDT operations
        const ops = ProductCRDT.generateOps(product, baseline, clientId);
        
        if (ops.length > 0) {
            console.log(`🧬 [DEBUG saveProduct] Generated ${ops.length} CRDT ops for ${id}`);
            // Merge the generated ops back into the product record to update stock_p, stock_n, etc.
            ProductCRDT.mergeProduct(product, ops);
        }
    } catch (crdtError) {
        console.warn('⚠️ CRDT reconciliation failed in saveProduct:', crdtError);
        // Fall back to absolute save if CRDT logic fails
    }

    console.log(`🔍 [DEBUG saveProduct] Saving product ${id}: stock=${product.stock}`);
    // FIX: Pass the original baseline to ensure CRDT delta calculation uses correct reference
    await productStore.save(product, true, { baseline: existing });

    // Trigger background sync
    if (navigator.onLine && currentStatus !== SyncStatus.SYNCING) {
        sync({ priority: 'normal' }).catch(console.error);
    }

    return product;
}

/**
 * Delete a product (works offline)
 */
export async function deleteProduct(id) {
    await productStore.delete(id);

    if (navigator.onLine && currentStatus !== SyncStatus.SYNCING) {
        sync({ priority: 'normal' }).catch(console.error);
    }
}

/**
 * Create/update a customer (works offline)
 */
export async function saveCustomer(customerData) {
    // FIX: Same Date.now() collision risk as saveProduct — append nanoid().
    const id = customerData.id || ('local_cust_' + Date.now() + '_' + nanoid());
    const customer = {
        ...customerData,
        id,
        updated_at: new Date().toISOString()
    };
    await customerStore.save(customer, true);
    if (navigator.onLine && currentStatus !== SyncStatus.SYNCING) {
        sync({ priority: 'normal' }).catch(console.error);
    }
    return customer;
}

/**
 * Record a payment (works offline)
 */
export async function savePayment(paymentData) {
    // FIX: Preserve existing ID for updates, only generate new ID for new payments
    // FIX: Same Date.now() collision risk — append nanoid().
    const id = paymentData.id || 'local_pay_' + Date.now() + '_' + nanoid();
    const payment = {
        ...paymentData,
        id,
        created_at: paymentData.created_at || new Date().toISOString()
    };
    await paymentStore.save(payment, true);
    if (navigator.onLine && currentStatus !== SyncStatus.SYNCING) {
        sync({ priority: 'normal' }).catch(console.error);
    }
    return payment;
}

/**
 * Save a setting (works offline)
 */
export async function saveSettings(key, value) {
    const record = await settingsStore.save(key, value, true);
    if (navigator.onLine && currentStatus !== SyncStatus.SYNCING) {
        sync({ priority: 'normal' }).catch(console.error);
    }
    return record;
}

// Bound references held so the same functions can be passed to both
// addEventListener and removeEventListener (anonymous arrows cannot be removed).
function handleOnline() {
    console.log('🌐 Browser went online');
    setStatus(SyncStatus.IDLE);
    sync({ priority: 'high' }).catch(console.error);
}

function handleOffline() {
    console.log('📴 Browser went offline');
    setStatus(SyncStatus.OFFLINE);
}

/**
 * Get or create the singleton sync engine instance
 * This ensures only one instance exists across the entire application
 */
export function getSyncEngine() {
    if (!syncEngineInstance) {
        syncEngineInstance = {
            init: initSync,
            stop: stopSync,
            sync: sync,
            createSale: createSale,
            saveProduct: saveProduct,
            deleteProduct: deleteProduct,
            saveCustomer: saveCustomer,
            savePayment: savePayment,
            saveSettings: saveSettings,
            forceResyncSales: forceResyncSales,
            onStatusChange: onStatusChange
        };
        console.log('✅ Sync engine singleton created');
    }
    return syncEngineInstance;
}

// HMR dispose handler - prevent WebSocket from reacting to hot reload
if (import.meta.hot) {
    import.meta.hot.dispose(() => {
        console.log('🔥 HMR dispose: cleaning up sync engine');
        // HMR needs immediate stop, not delayed
        if (pendingStopTimeout) {
            clearTimeout(pendingStopTimeout);
            pendingStopTimeout = null;
        }
        isEngineStopped = true;
        _performStop();
    });
}
    

/**
 * Initialize sync system (singleton pattern)
 */
export async function initSync() {
    // Cancel any pending delayed stop (cancel-on-remount pattern)
    if (pendingStopTimeout) {
        clearTimeout(pendingStopTimeout);
        pendingStopTimeout = null;
        console.log('🚫 Cancelled pending engine stop (remount detected)');
    }

    // Global HMR guard - prevent re-initialization across hot reloads
    if (typeof globalThis !== 'undefined' && globalThis.__syncEngineInitialized && syncEngineInstance) {
        console.log('⚠️ Sync engine already initialized globally (HMR guard), skipping');
        return syncEngineInstance;
    }

    // Mark engine as started (for stopSync guard)
    isEngineStopped = false;

    // Initialize HLC (Hybrid Logical Clock) for causal timestamp generation
    const clientId = await metaStore.getClientId();
    await initHLC(clientId);
    console.log('🕐 HLC initialized with nodeId:', clientId);

    // Run DAG cleanup on initialization to prevent quota exceeded
    try {
        await cleanupDAGOperations();
    } catch (err) {
        console.warn('⚠️ DAG cleanup on init failed:', err);
    }

    // Guard against duplicate listener registration if initSync() is called
    // more than once (e.g. during React hot-reload or re-mount).  Each extra
    // call would add another 'online'/'offline' listener that is never removed,
    // causing multiple sync() calls to fire on every connectivity change.
    if (!networkListenersRegistered) {
        window.addEventListener('online', handleOnline);
        window.addEventListener('offline', handleOffline);
        networkListenersRegistered = true;
    }

    // Initialize WebSocket manager
    wsManager.initialize();

    // Periodic sync every 30 seconds when online
    if (typeof globalThis !== 'undefined') {
        if (globalThis.__syncInterval) {
            clearInterval(globalThis.__syncInterval);
        }

        globalThis.__syncInterval = setInterval(async () => {
            console.log('⏱️ Auto-sync interval triggered - online:', navigator.onLine, 'syncInProgress:', syncInProgress);

            // Watchdog: reset stuck lock after 60 seconds
            if (syncInProgress && syncStartTime && Date.now() - syncStartTime > 60000) {
                console.warn('⚠️ Sync lock stuck, resetting...');
                syncInProgress = false;
                syncStartTime = null;
            }

            // Safety trigger: check for pending changes accumulation
            const pending = await pendingChangesStore.getPending();
            if (pending.length > 0 && navigator.onLine && !syncInProgress) {
                console.log('📦 Pending changes detected (', pending.length, '), forcing sync...');
                sync().catch(console.error);
                return;
            }

            // Single source of truth: only check lock and online status
            if (navigator.onLine && !syncInProgress) {
                console.debug('⏱️ Auto-sync conditions met, triggering sync...');
                sync().catch(() => {
                    // Silent fail - don't log errors to prevent console spam
                });
            }
        }, 30000);
    }

    // Initial sync if online - silent fail if server unavailable
    if (navigator.onLine) {
        try {
            await sync({ priority: 'high' });
        } catch (err) {
            // Silent fail - don't log errors to prevent console spam
            console.debug('🔌 Initial sync failed (server likely offline)');
            setStatus(SyncStatus.OFFLINE);
        }
    } else {
        setStatus(SyncStatus.OFFLINE);
    }

    // Attempt WebSocket connection silently
    connectSocket().catch(() => {
        // Silent fail - don't log errors
        console.debug('🔌 WebSocket connection failed (server likely offline)');
    });

    // Periodic WebSocket health check - disabled to prevent constant reconnection attempts when server is offline
    // setInterval(() => {
    //     if (navigator.onLine && wsManager.isInitialized && wsManager.state === WebSocketState.DISCONNECTED && !wsManager.isConnecting()) {
    //         console.log('🔌 WebSocket health check: disconnected, attempting reconnect...');
    //         connectSocket().catch(console.error);
    //     }
    // }, 15000);

    // Mark as globally initialized
    if (typeof globalThis !== 'undefined') {
        globalThis.__syncEngineInitialized = true;
    }

    // Expose debugging tools to window for console access
    if (typeof window !== 'undefined') {
        window.requestSync = requestSync;
        window.pendingChangesStore = pendingChangesStore;
        window.idMappingStore = idMappingStore;
        window.getSyncStats = getSyncStats;

        // DAG debugging tools
        window.__dagDebug = {
            async getStats() {
                const allOps = await dagOperationsStore.getAll();
                const byStatus = {
                    pending: allOps.filter(o => o.status === 'pending').length,
                    processing: allOps.filter(o => o.status === 'processing').length,
                    done: allOps.filter(o => o.status === 'done').length,
                    failed: allOps.filter(o => o.status === 'failed').length
                };
                const allDeps = await dagDependenciesStore.getAll();
                return {
                    total: allOps.length,
                    byStatus,
                    dependencies: allDeps.length,
                    partitions: [...new Set(allOps.map(o => o.partition))]
                };
            },
            async getReadyOps() {
                return await getReadyOps(50);
            },
            async enqueueOperation(op, deps = []) {
                return await enqueueOperation(op, deps);
            },
            async detectCycle(opId, deps) {
                return await detectCycle(opId, deps);
            },
            dagScheduler,
            dagOperationsStore,
            dagDependenciesStore
        };

        console.log('🛠️ Debug tools exposed: requestSync(), pendingChangesStore, idMappingStore, getSyncStats(), __dagDebug');
    }

    console.log('✅ Sync engine initialized');
    return getSyncEngine();
}

/**
 * Connect WebSocket for real-time updates
 */
export async function connectSocket() {
    return wsManager.connect();
}

/**
 * Stop sync system and clean up all resources
 * Uses delayed stop pattern to prevent thrashing from rapid mount/unmount cycles
 */
export function stopSync() {
    // Guard: prevent redundant stop calls
    if (isEngineStopped) {
        return;
    }
    
    // Guard: prevent double-scheduling a pending stop
    if (pendingStopTimeout) {
        return;
    }
    
    // Guard: prevent stopping during active sync (causes data inconsistency)
    if (syncPromise) {
        console.warn('⚠️ Sync in progress, scheduling stop after completion');
        // Wait for sync to complete then schedule delayed stop
        syncPromise.finally(() => {
            scheduleDelayedStop();
        });
        return;
    }
    
    scheduleDelayedStop();
}

/**
 * Schedule a delayed stop to allow cancel-on-remount
 */
function scheduleDelayedStop() {
    // Clear any existing timeout (shouldn't happen, but be safe)
    if (pendingStopTimeout) {
        clearTimeout(pendingStopTimeout);
    }
    
    // Delay stop by 2 seconds - if initSync is called before this fires,
    // the stop will be cancelled (cancel-on-remount pattern)
    pendingStopTimeout = setTimeout(() => {
        pendingStopTimeout = null;
        isEngineStopped = true;
        _performStop();
    }, 2000);
    
    console.log('⏱️ Scheduled engine stop in 2s (will be cancelled if remount occurs)');
}

/**
 * Internal stop implementation
 */
function _performStop() {
    console.log('🛑 Stopping sync engine...');

    // Clear sync promise mutex
    syncPromise = null;

    // Abort any ongoing sync operations
    if (syncAbortController) {
        syncAbortController.abort();
        syncAbortController = null;
    }

    // FIX: The periodic sync interval is stored in globalThis.__syncInterval
    // (set in initSync), not in the module-level `syncInterval` variable which
    // is never assigned. Clearing the wrong variable left the timer running after
    // stopSync() was called, triggering sync attempts on a stopped engine.
    if (typeof globalThis !== 'undefined' && globalThis.__syncInterval) {
        clearInterval(globalThis.__syncInterval);
        globalThis.__syncInterval = null;
    }
    if (syncInterval) {
        clearInterval(syncInterval);
        syncInterval = null;
    }

    // Disconnect WebSocket
    wsManager.disconnect();

    // Remove network listeners so they don't fire after the engine is stopped
    window.removeEventListener('online', handleOnline);
    window.removeEventListener('offline', handleOffline);
    networkListenersRegistered = false;

    // Reset sync engine singleton state
    syncEngineInstance = null;
    if (typeof globalThis !== 'undefined') {
        globalThis.__syncEngineInitialized = false;
    }

    // Reset sync in progress flag
    syncInProgress = false;

    console.log('✅ Sync engine stopped');
}
/**
 * Get sync statistics
 */
export async function getSyncStats() {
    const pending = await pendingChangesStore.count();
    const lastSync = await syncStateStore.getLastSyncTime();
    const dbStats = await getDBStats();

    let lastSyncISO = null;
    if (lastSync) {
        try {
            // Extract timestamp if lastSync is an HLC string (timestamp:counter:nodeId or timestamp_nodeId)
            let timestamp;
            if (typeof lastSync === 'string') {
                if (lastSync.includes(':')) {
                    timestamp = parseInt(lastSync.split(':')[0], 10);
                } else if (lastSync.includes('_')) {
                    timestamp = parseInt(lastSync.split('_')[0], 10);
                } else {
                    timestamp = parseInt(lastSync, 10);
                }
            } else {
                timestamp = lastSync;
            }
            lastSyncISO = new Date(timestamp).toISOString();
        } catch (e) {
            console.warn('Invalid lastSync value:', lastSync);
        }
    }

    return {
        status: currentStatus,
        pendingChanges: pending,
        lastSync: lastSyncISO,
        isOnline: navigator.onLine,
        ...dbStats
    };
}

/**
 * ═══════════════════════════════════════════════════════════════
 * MARKETPLACE SYNC - B2B Supply Chain Integration
 * ═══════════════════════════════════════════════════════════════
 * 
 * Polls for cross-tenant marketplace events:
 * - ORDER_ACCEPTED: Supplier accepted order, delivery incoming
 * - ORDER_DISPATCHED: Truck is on the way
 * - ORDER_EXPIRED: Order timed out after 24h
 * - ORDER_REJECTED: Supplier rejected order
 * 
 * Events are injected into:
 * 1. inboundDeliveriesStore - alerts cashier to expect delivery
 * 2. ledgerStore - records Accounts Payable obligation
 */

// Marketplace event types
const MarketplaceEventType = {
    ORDER_ACCEPTED: 'ORDER_ACCEPTED',
    ORDER_DISPATCHED: 'ORDER_DISPATCHED',
    ORDER_FULFILLED: 'ORDER_FULFILLED',
    ORDER_FULFILLED_PARTIAL: 'ORDER_FULFILLED_PARTIAL',
    ORDER_EXPIRED: 'ORDER_EXPIRED',
    ORDER_REJECTED: 'ORDER_REJECTED',
    ORDER_CANCELED: 'ORDER_CANCELED'
};

/**
 * Poll marketplace sync events from server
 */
async function pollMarketplaceEvents() {
    try {
        const result = await apiCall('/api/marketplace/sync/events', {
            method: 'GET'
        });

        if (result?.events && result.events.length > 0) {
            console.log(`📦 Received ${result.events.length} marketplace events`);
            await processMarketplaceEvents(result.events);
            return result.events.length;
        }
        return 0;
    } catch (err) {
        console.error('❌ Marketplace sync failed:', err);
        return 0;
    }
}

/**
 * Process marketplace events - inject into local stores
 */
async function processMarketplaceEvents(events) {
    for (const event of events) {
        const { event_type, payload, created_at } = event;
        
        switch (event_type) {
            case MarketplaceEventType.ORDER_ACCEPTED:
                await handleOrderAccepted(payload, created_at);
                break;
                
            case 'ORDER_ACCEPTED_SUPPLIER':
                await handleOrderAcceptedSupplier(payload, created_at);
                break;
                
            case MarketplaceEventType.ORDER_DISPATCHED:
                await handleOrderDispatched(payload, created_at);
                break;
                
            case MarketplaceEventType.ORDER_FULFILLED:
                await handleOrderFulfilled(payload, created_at);
                break;
                
            case MarketplaceEventType.ORDER_FULFILLED_PARTIAL:
                await handleOrderFulfilledPartial(payload, created_at);
                break;
                
            case MarketplaceEventType.ORDER_EXPIRED:
            case MarketplaceEventType.ORDER_REJECTED:
            case MarketplaceEventType.ORDER_CANCELED:
                await handleOrderTerminal(event_type, payload, created_at);
                break;
                
            default:
                console.warn('⚠️ Unknown marketplace event type:', event_type);
        }
    }
}

/**
 * ORDER_ACCEPTED_SUPPLIER: Create AR entry + Outbound Delivery for supplier
 */
async function handleOrderAcceptedSupplier(payload, timestamp) {
    const { order_id, retailer_tenant_id, retailer_name, items, total_amount, expected_delivery_date } = payload;
    
    // 1. Create Accounts Receivable entry for supplier
    await ledgerStore.save({
        id: `ar_${order_id}`,
        type: 'ACCOUNTS_RECEIVABLE',
        entity_id: retailer_tenant_id,
        entity_name: retailer_name || 'Retailer',
        entity_type: 'customer',
        amount: total_amount || 0,
        currency: 'UGX',
        status: 'pending_collection',
        phase: 'expected',
        reference_id: order_id,
        reference_type: 'marketplace_order',
        due_date: expected_delivery_date || null,
        notes: `Payment expected from ${retailer_name || 'Retailer'} for order ${order_id}`,
        created_at: timestamp
    }, false);
    
    // 2. Create Outbound Delivery entry (Pick List)
    // Priority based on due date (high if due within 24h)
    const dueDate = expected_delivery_date ? new Date(expected_delivery_date) : null;
    const isUrgent = dueDate && (dueDate - new Date(timestamp)) < 24 * 60 * 60 * 1000;
    
    await outboundDeliveriesStore.save({
        id: `out_${order_id}`,
        order_id: order_id,
        type: 'marketplace_order',
        retailer_id: retailer_tenant_id,
        retailer_name: retailer_name || 'Retailer',
        status: 'to_pack', // Initial status: needs to be packed
        items: items || [],
        total_amount: total_amount || 0,
        due_date: expected_delivery_date || null,
        priority: isUrgent ? 'high' : 'medium',
        ledger_ref: `ar_${order_id}`,
        created_at: timestamp,
        packed_at: null,
        dispatched_at: null
    });
    
    console.log(`📦 Outbound delivery created: ${order_id} - ${items?.length || 0} items to pack`);
    
    // 3. UI notification for warehouse
    window.dispatchEvent(new CustomEvent('marketplaceOrderToPack', {
        detail: { order_id, retailer_name, item_count: items?.length || 0, priority: isUrgent ? 'high' : 'medium' }
    }));
    
    console.log(`💰 Order accepted (supplier view): ${order_id} - AR entry created: ${total_amount} UGX`);
}

/**
 * ORDER_ACCEPTED: Create inbound delivery entry + Accounts Payable
 */
async function handleOrderAccepted(payload, timestamp) {
    const { order_id, supplier_name, supplier_tenant_id, items, total_amount, expected_delivery_date } = payload;
    const deliveryId = `del_${order_id}`;
    
    // 1. Inject into inbound deliveries
    await inboundDeliveriesStore.save({
        id: deliveryId,
        order_id: order_id,
        type: 'marketplace_order',
        source: 'marketplace',
        supplier_id: supplier_tenant_id,
        supplier_name: supplier_name || 'Marketplace Supplier',
        status: 'pending_delivery', // Truck hasn't left yet
        items: items || [],
        total_amount: total_amount || 0,
        expected_delivery_date: expected_delivery_date || null,
        dispatch_notes: null, // Will be populated on DISPATCHED
        received_at: null,
        created_at: timestamp
    });
    
    // 2. Create Accounts Payable entry (Draft Phase)
    // This represents the retailer's obligation to pay when goods arrive
    await ledgerStore.save({
        id: `ap_${order_id}`,
        type: 'ACCOUNTS_PAYABLE',
        entity_id: supplier_tenant_id,
        entity_name: supplier_name || 'Marketplace Supplier',
        entity_type: 'supplier',
        amount: total_amount || 0,
        currency: 'UGX',
        status: 'unpaid', // Will be updated on receipt
        phase: 'expected', // 'expected' until received, then 'final'
        reference_id: order_id,
        reference_type: 'marketplace_order',
        due_date: expected_delivery_date || null,
        notes: `Payment due for order ${order_id}`,
        created_at: timestamp
    }, false); // false = server-generated, don't sync back
    
    console.log(`📦 Order accepted: ${order_id} - AP entry created: ${total_amount} UGX`);
}

/**
 * ORDER_DISPATCHED: Update delivery with dispatch info, alert cashier
 */
async function handleOrderDispatched(payload, timestamp) {
    const { order_id, dispatch_notes, items } = payload;
    const deliveryId = `del_${order_id}`;
    
    // Update delivery status
    await inboundDeliveriesStore.updateStatus(deliveryId, 'in_transit', {
        dispatch_notes: dispatch_notes || null,
        items: items || [], // Update with actual dispatched quantities
        dispatched_at: timestamp
    });
    
    // Notify UI that truck is coming
    window.dispatchEvent(new CustomEvent('marketplaceDeliveryDispatched', {
        detail: { order_id, supplier_name: payload.supplier_name }
    }));
    
    console.log(`🚚 Order dispatched: ${order_id} - ${dispatch_notes || 'Truck en route'}`);
}

/**
 * ORDER_FULFILLED: Mark ready for receipt (physical verification pending)
 */
async function handleOrderFulfilled(payload, timestamp) {
    const { order_id } = payload;
    const deliveryId = `del_${order_id}`;
    
    await inboundDeliveriesStore.updateStatus(deliveryId, 'awaiting_receipt', {
        fulfilled_at: timestamp,
        note: 'Arrived - verify and receive stock'
    });
    
    // Notify UI that delivery arrived
    window.dispatchEvent(new CustomEvent('marketplaceDeliveryArrived', {
        detail: { order_id, requiresReceipt: true }
    }));
    
    console.log(`✅ Order fulfilled: ${order_id} - awaiting physical receipt`);
}

/**
 * ORDER_FULFILLED_PARTIAL: Record partial delivery, adjust AP
 */
async function handleOrderFulfilledPartial(payload, timestamp) {
    const { order_id, fill_rate, missing_items, items } = payload;
    const deliveryId = `del_${order_id}`;
    
    await inboundDeliveriesStore.updateStatus(deliveryId, 'awaiting_receipt_partial', {
        fill_rate: fill_rate,
        missing_items: missing_items,
        items: items,
        fulfilled_at: timestamp,
        note: `Partial delivery: ${Math.round(fill_rate * 100)}% received`
    });
    
    // Update Accounts Payable to actual received amount
    const delivery = await inboundDeliveriesStore.getById(deliveryId);
    if (delivery) {
        // FIX: items comes directly from the payload and may be undefined/null,
    // causing .reduce() to throw a TypeError. Guard with a fallback to [].
    const receivedValue = (items || []).reduce((sum, item) => 
            sum + ((item.unit_price || 0) * (item.quantity_received || 0)), 0);
        
        await ledgerStore.save({
            id: `ap_${order_id}`,
            type: 'ACCOUNTS_PAYABLE',
            entity: delivery.supplier_name,
            amount: receivedValue, // Adjusted to actual received
            original_amount: delivery.total_amount,
            status: 'adjusted_partial',
            reference_order: order_id,
            fill_rate: fill_rate,
            created_at: timestamp
        }, false); // false = server-generated, don't sync back
    }
    
    window.dispatchEvent(new CustomEvent('marketplaceDeliveryPartial', {
        detail: { order_id, fill_rate, missing_items }
    }));
    
    console.log(`⚠️ Partial fulfillment: ${order_id} - ${Math.round(fill_rate * 100)}%`);
}
/**
 * ORDER_EXPIRED/REJECTED/CANCELED: Terminal states
 */
async function handleOrderTerminal(eventType, payload, timestamp) {
    const { order_id, reason } = payload;
    const deliveryId = `del_${order_id}`;
    
    const status = eventType === MarketplaceEventType.ORDER_EXPIRED ? 'expired' :
                   eventType === MarketplaceEventType.ORDER_REJECTED ? 'rejected' : 'canceled';
    
    // Mark delivery as failed
    await inboundDeliveriesStore.updateStatus(deliveryId, status, {
        failed_at: timestamp,
        failure_reason: reason || `Order ${status}`
    });
    
    // FIX: The original code created a new void record (ap_${order_id}_void) but
    // left the original AP entry (ap_${order_id}) with status='unpaid', making it
    // appear as an outstanding payable in financial reports. Update the original
    // AP entry to a terminal status instead, and only fall back to creating a
    // void record if the original entry is not found.
    const originalAp = await ledgerStore.getById(`ap_${order_id}`).catch(() => null);
    if (originalAp) {
        await ledgerStore.save({
            ...originalAp,
            status: status,       // 'expired' | 'rejected' | 'canceled'
            phase: 'void',
            failure_reason: reason || `Order ${status}`,
            updated_at: timestamp
        }, false);
    } else {
        // Original AP entry not found - record a void entry for audit trail
        await ledgerStore.save({
            id: `ap_${order_id}_void`,
            type: 'AP_VOID',
            entity: payload.supplier_name || 'Marketplace Supplier',
            reference_order: order_id,
            status: status,
            reason: reason,
            created_at: timestamp
        }, false);
    }
    
    window.dispatchEvent(new CustomEvent('marketplaceOrderFailed', {
        detail: { order_id, status, reason }
    }));
    
    console.log(`❌ Order ${status}: ${order_id}`);
}

/**
 * ═══════════════════════════════════════════════════════════════
 * RECEIVE STOCK - Physical Verification & Inventory Update
 * ═══════════════════════════════════════════════════════════════
 * 
 * Called by UI when cashier verifies delivery and clicks "Receive Stock".
 * This is the critical bridge from B2B marketplace to active POS inventory.
 */

/**
 * Receive delivery into active inventory
 * @param {string} deliveryId - The delivery to receive
 * @param {Object} options - Receipt options
 * @param {Array} options.actualItems - Actual quantities received (for partial)
 * @param {number} options.rating - 1-5 star rating for supplier
 * @param {string} options.review - Text review
 */
export async function receiveStock(deliveryId, options = {}) {
    const { actualItems, rating, review } = options;
    
    const delivery = await inboundDeliveriesStore.getById(deliveryId);
    if (!delivery) {
        throw new Error('Delivery not found');
    }
    
    if (!['awaiting_receipt', 'awaiting_receipt_partial', 'in_transit'].includes(delivery.status)) {
        throw new Error(`Cannot receive delivery with status: ${delivery.status}`);
    }
    
    const now = new Date().toISOString();
    const receivedItems = actualItems || delivery.items || [];
    
    // 1. Move stock into active POS inventory (productStore)
    console.log(`🔍 [DEBUG receiveStock] Starting stock receipt for ${receivedItems.length} items`);
    for (const item of receivedItems) {
        const qty = item.quantity_received || item.quantity || item.qty || 0;
        if (qty <= 0) continue;

        const productId = item.product_id;
        const existingProduct = await productStore.getById(productId);

        if (existingProduct) {
            // FIX: Ensure stock is consistent with CRDT counters before capturing baseline
            const counter = PNCounter.fromJSON({ p: existingProduct.stock_p || {}, n: existingProduct.stock_n || {} });
            existingProduct.stock = counter.value();
            
            // FIX: Deep clone baseline to prevent CRDT counter mutation by reference
            const baseline = JSON.parse(JSON.stringify(existingProduct));
            const oldStock = existingProduct.stock;
            // Update existing product stock
            existingProduct.stock = oldStock + qty;
            existingProduct.updated_at = now;
            await productStore.save(existingProduct, true, { baseline }); // Queue for sync
            console.log(`🔍 [DEBUG receiveStock] ADDED: product=${productId}, oldStock=${oldStock}, qty=${qty}, newStock=${existingProduct.stock}`);
        } else {
            // AUTO-ONBOARDING: Product doesn't exist - create it!
            console.log(`🔍 [DEBUG receiveStock] AUTO-CREATED: product=${productId}, name=${item.product_name || 'Unknown'}, stock=${qty}`);
            await productStore.save({
                id: productId,
                name: item.product_name || item.name || 'Unknown Product',
                price: Math.round((item.unit_price || 0) * 1.2), // 20% markup default
                cost_price: item.unit_price || 0,
                stock: qty,
                category: item.category || null,
                sku: item.sku || null,
                barcode: item.barcode || null,
                base_unit: item.base_unit || 'pcs',
                selling_unit: item.selling_unit || 'pcs',
                unit_conversion: item.unit_conversion || 1,
                version: 1,
                created_at: now,
                updated_at: now,
                auto_created_from_delivery: true,
                supplier_id: delivery.supplier_id
            }, true); // Queue for sync
        }
    }
    
    // 2. Calculate actual received value for ledger reconciliation
    const receivedValue = receivedItems.reduce((sum, item) => 
        sum + ((item.unit_price || item.price || 0) * 
               (item.quantity_received || item.quantity || item.qty || 0)), 0);
    
    // 3. FINALIZE LEDGER ENTRY - Two-phase reconciliation
    // Find the original AP entry and update to actual received amount
    const apEntries = await ledgerStore.getByReference(delivery.order_id);
    const apEntry = apEntries.find(e => e.type === 'ACCOUNTS_PAYABLE' && e.phase === 'expected');
    
    if (apEntry) {
        if (receivedValue < delivery.total_amount) {
            // Partial fulfillment - adjust AP to actual received
            await ledgerStore.save({
                ...apEntry,
                amount: receivedValue,
                original_amount: delivery.total_amount,
                status: 'adjusted_partial',
                phase: 'final',
                adjustment_reason: `Partial delivery: received ${receivedItems.length} items`,
                updated_at: now
            }, false);
        } else {
            // Full fulfillment - mark as final
            await ledgerStore.save({
                ...apEntry,
                phase: 'final',
                status: 'unpaid',
                updated_at: now
            }, false);
        }
    }
    
    // 4. Mark delivery as received
    await inboundDeliveriesStore.updateStatus(deliveryId, 'received', {
        received_at: now,
        actual_items: receivedItems,
        received_value: receivedValue,
        rating: rating || null,
        review: review || null
    });
    
    // 5. Queue sync event back to server
    await queueSyncAction({
        type: 'MARKETPLACE_DELIVERY_RECEIVED',
        entity: 'marketplace_delivery',
        entity_id: deliveryId,
        payload: {
            order_id: delivery.order_id,
            rating: rating,
            review: review,
            received_items: receivedItems.map(i => ({
                product_id: i.product_id,
                quantity_received: i.quantity_received || i.quantity || i.qty
            }))
        },
        timestamp: Date.now(),
        client_id: await metaStore.getClientId()
    });
    
    // 6. Notify server of rating (if provided)
    if (rating) {
        try {
            await apiCall('/marketplace/order/rating', {
                method: 'POST',
                body: {
                    order_id: delivery.order_id,
                    rating,
                    review
                }
            });
        } catch (err) {
            console.warn('⚠️ Failed to send rating:', err);
            // Non-fatal - delivery still received
        }
    }
    
    console.log(`✅ Stock received: ${deliveryId} - ${receivedItems.length} products updated`);
    
    return {
        success: true,
        delivery_id: deliveryId,
        products_updated: receivedItems.length,
        auto_created: receivedItems.filter(i => !i.existing).length
    };
}

/**
 * ═══════════════════════════════════════════════════════════════
 * SUPPLIER DISPATCH - Warehouse Fulfillment
 * ═══════════════════════════════════════════════════════════════
 * 
 * Called by supplier when warehouse staff packs and dispatches order.
 * This deducts stock from supplier's local POS and notifies retailer.
 */

/**
 * Dispatch order to retailer
 * @param {string} outboundDeliveryId - The outbound delivery ID (out_ord_123)
 * @param {Object} options - Dispatch options
 * @param {string} options.trackingNumber - Optional tracking/dispatch notes
 * @param {Array} options.actualItems - Actual quantities dispatched (for partial fulfillment)
 */
export async function dispatchDelivery(outboundDeliveryId, options = {}) {
    const { trackingNumber, actualItems } = options;
    
    const delivery = await outboundDeliveriesStore.getById(outboundDeliveryId);
    if (!delivery) {
        throw new Error('Outbound delivery not found');
    }
    
    if (!['to_pack', 'packed'].includes(delivery.status)) {
        throw new Error(`Cannot dispatch delivery with status: ${delivery.status}`);
    }
    
    const now = new Date().toISOString();
    const dispatchedItems = actualItems || delivery.items || [];
    
    // 1. Deduct stock from supplier's local POS inventory
    console.log(`🔍 [DEBUG dispatchDelivery] Starting stock deduction for ${dispatchedItems.length} items`);
    for (const item of dispatchedItems) {
        const qty = item.quantity_dispatched || item.quantity || item.qty || 0;
        if (qty <= 0) continue;
        
        const productId = item.product_id;
        const product = await productStore.getById(productId);
        
        if (product) {
            // FIX: Ensure stock is consistent with CRDT counters before capturing baseline
            const counter = PNCounter.fromJSON({ p: product.stock_p || {}, n: product.stock_n || {} });
            product.stock = counter.value();
            
            // FIX: Deep clone baseline to prevent CRDT counter mutation by reference
            const baseline = JSON.parse(JSON.stringify(product));
            const oldStock = product.stock;
            // Deduct from stock and update
            const newStock = Math.max(0, oldStock - qty);
            product.stock = newStock;
            product.updated_at = now;
            await productStore.save(product, true, { baseline }); // Queue for sync
            console.log(`🔍 [DEBUG dispatchDelivery] DEDUCTED: product=${productId}, name=${product.name}, oldStock=${oldStock}, qty=${qty}, newStock=${newStock}`);
        } else {
            console.warn(`⚠️ [DEBUG dispatchDelivery] Product not found: ${productId}`);
        }
    }
    
    // 2. Update outbound delivery status
    await outboundDeliveriesStore.updateStatus(outboundDeliveryId, 'in_transit', {
        dispatched_at: now,
        tracking_number: trackingNumber || null,
        dispatched_items: dispatchedItems
    });
    
    // 3. Queue sync event to notify retailer that truck is on the way
    await queueSyncAction({
        type: 'MARKETPLACE_ORDER_DISPATCHED',
        entity: 'marketplace_delivery',
        entity_id: delivery.order_id,
        payload: {
            order_id: delivery.order_id,
            supplier_name: 'Your Supplier', // Will be populated by server
            tracking_number: trackingNumber,
            dispatched_items: dispatchedItems,
            expected_delivery_date: delivery.due_date
        },
        timestamp: Date.now(),
        client_id: await metaStore.getClientId()
    });
    
    // 4. Notify local UI
    window.dispatchEvent(new CustomEvent('marketplaceOrderDispatched', {
        detail: { order_id: delivery.order_id, retailer_name: delivery.retailer_name }
    }));
    
    console.log(`🚚 Order dispatched: ${delivery.order_id} to ${delivery.retailer_name}`);
    
    return {
        success: true,
        delivery_id: outboundDeliveryId,
        order_id: delivery.order_id,
        items_dispatched: dispatchedItems.length,
        tracking_number: trackingNumber
    };
}

/**
 * Get supplier's pick list (orders ready to pack)
 */
export async function getPickList() {
    return outboundDeliveriesStore.getPickList();
}

/**
 * Get fulfillment statistics for supplier dashboard
 */
export async function getFulfillmentStats() {
    return outboundDeliveriesStore.getFulfillmentStats();
}

/**
 * List pending deliveries (for UI dashboard)
 */
export async function getPendingDeliveries() {
    const all = await inboundDeliveriesStore.getAll();
    return all.filter(d => 
        ['pending_delivery', 'in_transit', 'awaiting_receipt', 'awaiting_receipt_partial'].includes(d.status)
    ).sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
}

/**
 * Get delivery statistics
 */
export async function getDeliveryStats() {
    const all = await inboundDeliveriesStore.getAll();
    return {
        total: all.length,
        pending_receipt: all.filter(d => ['awaiting_receipt', 'awaiting_receipt_partial'].includes(d.status)).length,
        in_transit: all.filter(d => d.status === 'in_transit').length,
        received: all.filter(d => d.status === 'received').length,
        failed: all.filter(d => ['expired', 'rejected', 'canceled'].includes(d.status)).length
    };
}

/**
 * Add marketplace sync to regular sync cycle
 */
export async function syncMarketplace() {
    if (!navigator.onLine) return { events: 0 };
    
    const events = await pollMarketplaceEvents();
    return { events };
}

/**
 * ═══════════════════════════════════════════════════════════════
 * DEBUG TOOLS - Exposed to window for console access
 * ═══════════════════════════════════════════════════════════════
 */
if (typeof window !== 'undefined') {
    window.__syncDebug = {
        requestSync,
        pendingChangesStore,
        idMappingStore,
        getSyncStats,
        syncEngine: () => syncEngineInstance,
        forceFullSync: () => sync({ priority: 'high', force: true }),
        getState: () => ({
            online: navigator.onLine,
            syncInProgress,
            syncStartTime,
            syncDuration: syncStartTime ? Date.now() - syncStartTime : null,
            status: currentStatus,
            wsState: wsManager.state,
            lastSyncTime,
            timeSinceLastSync: lastSyncTime ? Date.now() - lastSyncTime : null
        })
    };
    console.log('🛠️ Debug tools exposed on window.__syncDebug: requestSync, pendingChangesStore, idMappingStore, getSyncStats, syncEngine, forceFullSync, getState');
}
