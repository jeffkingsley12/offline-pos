# Offline-First Sync Engine Architecture

## Overview

The POS system now supports **offline-first** operation with automatic background synchronization. Sales can be made without internet connectivity, and data syncs when connectivity returns.

## Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│                         BROWSER                                │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────────┐  │
│  │   React UI   │◀ │  IndexedDB   │◀ │   Sync Engine   │  │
│  │              │  │              │  │                  │  │
│  │  • POS View  │  │  • Products  │  │  • Push/Pull     │  │
│  │  • Products  │  │  • Sales     │  │  • Conflict Res  │  │
│  │  • Sales     │  │  • Changes   │  │  • Background    │  │
│  └──────────────┘  └──────────────┘  └──────────────────┘  │
│         ▲                                     │               │
│         │         OFFLINE CAPABLE             │               │
│         │         (works without network)     ▼               │
│         │                            ┌──────────────────┐   │
│         └────────────────────────────│  Service Worker  │   │
│                                      │  (future: SW)    │   │
│                                      └──────────────────┘   │
└─────────────────────────────────────────────────────────────────┘
                              │
                              ▼ (when online)
┌─────────────────────────────────────────────────────────────────┐
│                         SERVER                                 │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────────┐  │
│  │  /sync/push  │  │ Changes Feed │  │   /sync/pull     │  │
│  │              │  │  (_changes)  │  │                  │  │
│  │ Apply client │  │              │  │ Send server      │  │
│  │ changes      │  │ Log every    │  │ changes since    │  │
│  │              │  │ operation    │  │ timestamp        │  │
│  └──────────────┘  └──────────────┘  └──────────────────┘  │
│                                                              │
└─────────────────────────────────────────────────────────────────┘
```

## Key Components

### 1. Client-Side IndexedDB (`utils/idb.js`)

**Stores:**
- `products` - Local product cache with sync status
- `sales` - Local sales records with sync status  
- `pending_changes` - Queue of changes to push to server
- `sync_state` - Last sync timestamp, vector clock
- `meta` - Client ID for conflict resolution

**API:**
```javascript
import { productStore, saleStore } from './utils/idb';

// All operations work offline
await productStore.save(product);  // Auto-marked as 'pending'
await saleStore.save(sale);
const products = await productStore.getAll();
```

### 2. Sync Engine (`utils/syncEngine.js`)

**Features:**
- **Push**: Sends `pending_changes` queue to server
- **Pull**: Fetches server changes since last sync
- **Conflict Resolution**: Last-write-wins with vector clocks
- **Background Sync**: Auto-sync every 30s when online
- **Online/Offline Detection**: Listens to browser events

**API:**
```javascript
import { createSale, saveProduct, initSync, onStatusChange } from './utils/syncEngine';

// Operations work offline, sync in background
await createSale(saleData);  // Returns immediately, syncs later
await saveProduct(productData);

// Listen to sync status
onStatusChange((status, details) => {
    console.log('Sync:', status); // 'idle' | 'syncing' | 'offline' | 'error'
});
```

### 3. Server Sync Routes (`routes/sync.js`)

**Endpoints:**
- `POST /sync/push` - Apply client changes, return server vector clock
- `POST /sync/pull` - Get changes since `since` timestamp
- `GET /sync/status` - Server sync statistics

**Changes Feed Table:**
```sql
_changes_feed: id, entity_type, entity_id, operation, data, 
               client_id, server_timestamp, vector_clock
```

Every mutation is logged to the changes feed for sync.

## Conflict Resolution

**Strategy**: Last-Write-Wins with Vector Clocks

1. Each client has a unique `client_id`
2. Every change includes `timestamp` and `vector_clock`
3. On conflict, compare timestamps
4. If server has newer timestamp, overwrite local
5. If local has newer timestamp, keep local (will push on next sync)

```javascript
// Example conflict resolution
const localChange = { timestamp: 1000 };
const serverChange = { timestamp: 1200 };
// Server wins - its change is newer
```

## Flow Examples

### 1. Making a Sale Offline

```
User clicks "Complete Sale"
   ↓
Save sale to IndexedDB (marked 'pending')
   ↓
Add to pending_changes queue
   ↓
Update local product stock
   ↓
Return success to user (immediate)
   ↓
[Background] When online → sync engine pushes to server
   ↓
Server applies changes, logs to _changes_feed
   ↓
Sale synced to all devices
```

### 2. Sync Cycle (Every 30s or when online)

```
Client                          Server
   |                               |
   |--- POST /sync/push ----------->|
   |    [pending changes]            |
   |                               |
   |<-- {synced: 5, failed: 0} ----|
   |                               |
   |--- POST /sync/pull ----------->|
   |    since=1234567890           |
   |                               |
   |<-- [server changes] -----------|
   |                               |
Apply server changes to IndexedDB
Clear pending queue
```

### 3. First Load (Full Sync)

```
User logs in
   ↓
High-priority sync triggered
   ↓
Fetch all products (GET /products?limit=1000)
   ↓
Fetch recent sales (GET /sales?dateFrom=30days)
   ↓
Store in IndexedDB (marked 'synced')
   ↓
App renders with local data
```

## UI Components

### SyncStatus Component

Shows real-time sync state in header:
- 🟢 **Synced** - All changes synced
- 🟡 **N pending** - Changes waiting to sync
- 🔵 **Syncing** - Active sync in progress
- 🔴 **Offline** - Browser offline
- 🟠 **Error** - Sync failed (will retry)

Click for detailed stats (pending count, last sync time, local data count).

## Testing Offline Mode

### Chrome DevTools:
1. Open DevTools → Network tab
2. Set "Throttling" to "Offline"
3. Make a sale - should complete instantly
4. Check "Pending changes" in sync status
5. Set throttling back to "No throttling"
6. Watch sync complete automatically

### Verification:
```javascript
// In console
await getDBStats();  // Check local data
await getSyncStats(); // Check sync status
```

## Benefits for Your Region

This architecture is specifically designed for markets with **unstable internet**:

1. **No Sales Lost**: Sales complete offline, sync when possible
2. **Fast UI**: All reads from local IndexedDB (no network latency)
3. **Resilient**: Network failures don't crash the app
4. **Multi-device**: Changes sync across all user's devices
5. **Data Recovery**: If device fails, data is on server

## Next Steps

1. **Service Worker**: Enable offline app loading (not just data)
2. **Optimistic UI**: Show changes immediately, roll back on error
3. **Delta Sync**: Only sync changed fields, not full records
4. **Conflict UI**: Manual resolution for edge cases
5. **Background Sync API**: Use browser's native sync scheduling

## Files Added

- `@/home/jeff/Projects/pos/client/src/utils/idb.js` - IndexedDB layer
- `@/home/jeff/Projects/pos/client/src/utils/syncEngine.js` - Sync protocol
- `@/home/jeff/Projects/pos/client/src/components/SyncStatus.js` - UI indicator
- `@/home/jeff/Projects/pos/server/routes/sync.js` - Server endpoints

## Modified Files

- `@/home/jeff/Projects/pos/client/src/pages/Dashboard.js` - Uses offline layer
- `@/home/jeff/Projects/pos/client/src/index.js` - Initializes IndexedDB
- `@/home/jeff/Projects/pos/server/server.js` - Registers sync routes
