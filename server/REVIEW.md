# POS Backend — Comprehensive Code Review

## Severity Legend
- 🔴 **Critical** — crashes in production or silent data corruption
- 🟠 **High** — functional bugs with real-world impact
- 🟡 **Medium** — performance, security, or correctness issues under load
- 🔵 **Low** — maintainability, style, or minor risks

---

## `sales.js`

### 🔴 `ingestSale()` called with `.catch()` on a synchronous function
**Lines:** `ingestSale(req.user.tenantId, sale, saleItems, productNames).catch(...)`

`ingestSale` in `analyticsDb.js` is a plain synchronous function (better-sqlite3 is entirely synchronous). It returns `undefined`. Calling `.catch()` on `undefined` throws a **TypeError** synchronously, *inside* the try/catch of the POST handler. By that point `res.status(201).json(...)` has already been sent, so the catch block then tries to send a 500 response, which Express logs as "Cannot set headers after they are sent." Analytics ingestion silently fails for every single sale.

**Fix:** Replace `.catch()` with a standard `try/catch` around the synchronous call, executed after `res` is already sent.

```js
// After res.status(201).json(...)
try {
    ingestSale(req.user.tenantId, sale, saleItems, productNames);
} catch (analyticsErr) {
    console.error('Analytics ingestion failed:', analyticsErr);
}
```

---

### 🔴 Stock check outside the transaction — TOCTOU race condition
The stock availability check runs *before* the `db.transaction()` begins. Under concurrent load, two requests for the same product can both pass the check and together decrement stock below zero.

**Example:** Product has stock = 1. Two simultaneous requests each read stock = 1, both pass `product.stock < quantity`, both proceed into their transactions, and stock becomes -1.

**Fix:** Move the authoritative stock verification *inside* the transaction and throw a typed error that the outer handler catches:

```js
const createSale = req.db.transaction(() => {
    for (const item of saleItems) {
        const current = req.db.prepare('SELECT stock, name FROM products WHERE id = ?').get(item.product_id);
        if (!current || current.stock < item.quantity) {
            const err = new Error(`Insufficient stock for ${current?.name ?? item.product_id}`);
            err.code = 'INSUFFICIENT_STOCK';
            throw err;
        }
        // ... insert, decrement stock
    }
});
try { createSale(); }
catch (txErr) {
    if (txErr.code === 'INSUFFICIENT_STOCK') return res.status(400).json({ error: txErr.message });
    throw txErr;
}
```

---

### 🟠 `unit_cost` missing from `saleItems` passed to analytics
When building `saleItems`, `unit_cost` is not included. `ingestSale` receives these items and falls back to `item.unit_cost || 0`, recording **zero cost for every item** in analytics. Profit and margin figures are therefore always wrong.

**Fix:** Populate `unit_cost` and `total_cost` when building `saleItems`:
```js
const unitCost = product.cost_price || 0;
saleItems.push({ ..., unit_cost: unitCost, total_cost: unitCost * quantity });
```

---

### 🟡 N+1 query in `GET /sales`
For a page of 50 sales, the handler issues 51 database queries: one for the sales list and one per sale for its items. Under load this degrades linearly.

**Fix:** Batch-fetch all items for the page in a single query using `IN (?)`, then group in JS:
```js
const saleIds = sales.map(s => s.id);
const placeholders = saleIds.map(() => '?').join(',');
const allItems = req.db.prepare(`SELECT ... WHERE si.sale_id IN (${placeholders})`).all(...saleIds);
const itemsBySaleId = {};
for (const item of allItems) { ... }
```

---

### 🟡 SQL built by string interpolation in `GET /sales/stats/summary`
`dateFilter` is assembled with template literals and then spliced into the SQL string. While the values are server-generated and therefore not user-injectable, the pattern is non-idiomatic and fragile — a future refactor that introduces user input into these strings creates an injection risk.

**Fix:** Use parameterized queries with `WHERE` clause and bound `?` parameters.

---

## `analyticsDb.js`

### 🟠 `require('nanoid')` inside a hot transaction
`ingestSale` calls `require('nanoid').nanoid()` for every item inside a database transaction. `require()` is Node's module loader; although it caches after the first call, invoking it inside a hot path is wasteful and semantically misleading.

**Fix:** `const { nanoid } = require('nanoid');` at the top of the module.

---

### 🟡 `sale.created_at` not validated before `.split('T')`
If `created_at` is `null`, `undefined`, or a non-string value, this throws inside the transaction, which rolls back silently.

**Fix:** Validate before entering the transaction:
```js
if (!sale.created_at || typeof sale.created_at !== 'string') {
    throw new Error(`ingestSale: invalid created_at for sale ${sale.id}`);
}
```

---

## `dbPool.js`

### 🟠 `initTenantSchema` runs on every authenticated request
`getOrCreateTenantDb` always calls `initTenantSchema(db)`, even when the connection is already cached. This means every API request (products, sales, sync, etc.) triggers dozens of `CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`, and `ALTER TABLE` statements. These are cheap in SQLite but add measurable latency under concurrent load and show up as unnecessary lock contention.

**Fix:** Track a `schemaInitialized` boolean in the cache entry:
```js
cache.set(tenantId, { db, lastUsed: Date.now(), schemaInitialized: false });
// ...
function getOrCreateTenantDb(tenantId) {
    const db = getDb(tenantId);
    const entry = cache.get(tenantId);
    if (entry && !entry.schemaInitialized) {
        initTenantSchema(db);
        entry.schemaInitialized = true;
    }
    return db;
}
```

---

### 🟠 Directory name collision for tenants with identical sanitized names
Two tenants named "My Shop" and "my-shop" both sanitize to `my_shop`, sharing the same database directory and therefore the same `pos.db` file — silently overwriting each other's data.

**Fix:** Suffix the directory with the tenantId:
```js
const storeDir = path.join(tenantDir, `${sanitizedName}_${tenantId}`);
```

---

## `masterDb.js`

### 🔵 Redundant unique index on `users.email`
The `users` table declares `email TEXT NOT NULL UNIQUE`, which SQLite automatically backs with a unique index. The subsequent `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(email)` creates a **second** unique index on the same column, doubling the write overhead and storage cost for every user INSERT/UPDATE.

**Fix:** Remove the explicit index; keep only `idx_users_tenant_id`.

---

## `server.js`

### 🔴 `/admin/stats` endpoint is completely unprotected
```js
app.get('/admin/stats', (req, res) => { res.json({ dbPool: stats, memory: process.memoryUsage() }); });
```
Any anonymous caller can retrieve the full database connection pool (including tenant IDs and timestamps) and Node.js heap/RSS figures. This leaks internal topology and can be used to enumerate tenants.

**Fix:** Move this endpoint into `admin.js` under `adminOnly` middleware (done in the fixed version).

---

### 🟡 Force-shutdown timer leaks on clean exit
The `setTimeout(() => process.exit(1), 10000)` timer is created but never cancelled. If all connections close gracefully in under 10 seconds, the process exits normally, but the timer keeps the event loop alive needlessly, masking the actual exit. In some environments (e.g. inside a `server.close` callback that calls `process.exit(0)`), the behavior is correct but coincidental.

**Fix:** Capture the timer and `clearTimeout` it inside `server.close`'s callback. Use `timer.unref()` to prevent the timer itself from keeping the process alive.

---

### 🟡 CORS wildcard in production
`app.use(cors())` with no configuration allows every origin. Any browser tab on any domain can make credentialed cross-origin requests to the API.

**Fix:** Configure allowed origins from an environment variable:
```js
const ALLOWED_ORIGINS = process.env.CORS_ORIGIN?.split(',') ?? ['http://localhost:3000'];
app.use(cors({ origin: ALLOWED_ORIGINS, credentials: true }));
```

---

## `admin.js`

### 🟠 No input validation on `POST /admin/login`
If `email` or `password` are missing or not strings, the SQL query receives `undefined`, which can produce unexpected matches or unhelpful errors. The missing-field case should be rejected before hitting the database.

**Fix:** Validate presence and type of `email` and `password` before the DB query.

---

### 🟡 `authHeader.split(' ')[1]` does not validate the scheme
Any Authorization header value (e.g. `Basic dXNlcjpwYXNz`) is split on space and its second part is treated as a JWT. A `Basic` token will fail `jwt.verify()` with a misleading error.

**Fix:**
```js
if (!authHeader.startsWith('Bearer ')) return res.status(401).json({ error: 'Bearer token required' });
const token = authHeader.slice(7);
```

---

### 🟡 `GET /metrics/timeseries` returns wrong data
`LIMIT 30` with no `WHERE date >= ?` filter returns the **30 oldest rows**, not the most recent 30 days. The dashboard chart would show data from system creation time rather than the current period.

**Fix:** Add a date filter: `WHERE date >= date('now', '-30 days')` (or parameterize the range).

---

## `products.js`

### 🟠 `PUT /products/:id` cannot clear optional fields
`COALESCE(?, existing_value)` returns `existing_value` when `?` is `null`. A client sending `{ "category": null }` to remove a product's category gets the old value silently returned instead.

**Fix:** Dynamically build the SET clause only for fields present in `req.body`, then use their supplied values directly (which may be `null`):
```js
for (const field of allowedFields) {
    if (Object.prototype.hasOwnProperty.call(req.body, field)) {
        updates.push(`${field} = ?`);
        params.push(req.body[field]);
    }
}
```

---

### 🟡 Numeric fields not type-validated on create/update
`price`, `cost_price`, and `stock` are accepted without verifying they are numbers. SQLite's type affinity accepts strings silently, storing them as text in a column declared INTEGER — corrupting downstream arithmetic.

**Fix:**
```js
if (typeof price !== 'number' || isNaN(price)) return res.status(400).json({ error: 'Price must be a number' });
```

---

### 🟡 `parseInt(limit)` and `parseInt(offset)` not validated
`parseInt('abc')` returns `NaN`; negative values or extremely large limits are not guarded. This can result in SQLite receiving `LIMIT NaN` (treated as 0) or an unbounded scan.

**Fix:** Clamp to a safe range:
```js
const parsedLimit  = Math.min(Math.max(parseInt(req.query.limit)  || 50, 1), 500);
const parsedOffset = Math.max(parseInt(req.query.offset) || 0, 0);
```

---

## `socket.js`

### 🟡 Magic number `1` instead of `WebSocket.OPEN`
`client.readyState === 1` relies on knowledge of the WebSocket readyState spec. The named constant is self-documenting and immune to future library changes.

**Fix:** Import `WebSocket` from `'ws'` and use `WebSocket.OPEN`.

---

### 🟡 `client.send()` not wrapped in try/catch
Between the `readyState` check and `send()`, the underlying socket can close (TOCTOU). `send()` then throws synchronously, aborting the broadcast loop for all remaining clients in the tenant group — they never receive the message.

**Fix:**
```js
try { client.send(payload); count++; }
catch (err) { console.warn(`Failed to send to client ${client.clientId}:`, err.message); }
```

---

## `analytics.js` (routes)

### 🟡 No upper bound on `days` and `limit` query parameters
`days=99999` causes `getTimeSeries` to scan the entire `daily_sales` table (no LIMIT there). `limit=100000` on top-products queries a huge result set into memory.

**Fix:** Clamp all incoming parameters:
```js
const days  = Math.min(Math.max(parseInt(req.query.days)  || 30, 1), 365);
const limit = Math.min(Math.max(parseInt(req.query.limit) || 5,  1), 100);
```

---

### 🔵 EOD report uses raw `tenantId` as the tenant name
`tenantName: \`Tenant: ${tenantId}\`` appears verbatim on the generated PDF. This is a placeholder that shipped to production.

**Fix:** Look up the actual business name from the master DB before generating the report.

---

## `cleanup.js`

### 🔴 Orphan scanner only checks root-level `.db` files — broken after migration
After `dbPool.js` moved databases to `tenants/${sanitizedName}_${tenantId}/pos.db`, the cleanup function scans for `*.db` at the root of `tenantDir` and finds nothing. Orphaned tenant directories accumulate indefinitely, leaking disk space.

**Fix:** Scan both root-level `*.db` files (legacy) and subdirectories (current layout), extracting the tenantId from the directory name suffix and using `fs.rmSync({ recursive: true })` for directories.

---

## `provisionTenant.js`

### 🔴 `tenantExists()` always returns `false` after migration
The function checks for `data/tenants/${tenantId}.db`, a path that no longer exists after the subdirectory migration. Every caller gets `false` regardless of whether the tenant actually has a database.

**Fix:** Use the master database as the authoritative source of truth:
```js
function tenantExists(tenantId) {
    const tenant = getMasterDb().prepare('SELECT id FROM tenants WHERE id = ?').get(tenantId);
    return !!tenant;
}
```

---

### 🔴 `deleteTenant()` deletes the wrong path after migration
The legacy path `data/tenants/${tenantId}.db` no longer exists; the actual database is in `data/tenants/${sanitizedName}_${tenantId}/pos.db`. Calling `deleteTenant` silently does nothing — the tenant directory stays on disk.

**Fix:** Look up the tenant name, construct the correct subdirectory path, and use `fs.rmSync({ recursive: true })`. Also retain the legacy path attempt for unmigrated databases.

---

## `signupFlow.js`

### 🔵 `bcrypt` vs `bcryptjs` inconsistency
This file imports `'bcrypt'` (native binding requiring build tools). `admin.js` imports `'bcryptjs'` (pure JS). Both produce compatible hashes, but the project carries two bcrypt implementations with different build requirements. On platforms without build tools (e.g. some CI/CD environments, Alpine Linux), `'bcrypt'` fails to install.

**Fix:** Standardize on `'bcryptjs'` throughout.

---

### 🔵 Manual `iat` in JWT payload
```js
jwt.sign({ userId, tenantId, email, iat: Math.floor(Date.now() / 1000) }, ...)
```
`jsonwebtoken` automatically adds `iat` to every token. Providing it manually in the payload overrides the library's own value — with the exact same value — producing redundant code that will confuse future readers about whether `iat` is intentionally customized.

**Fix:** Remove the manual `iat` field from both `signupFlow` and `login`.

---

## `analyticsService.js`

### 🟡 Unnecessary `SELECT changes()` query after INSERT
```js
db.prepare(`INSERT OR IGNORE ...`).run(...);
const info = db.prepare('SELECT changes() as changed').get();
if (info.changed > 0) { ... }
```
`better-sqlite3`'s `run()` returns `{ changes, lastInsertRowid }` synchronously. The `SELECT changes()` is a second unnecessary round-trip inside the transaction.

**Fix:**
```js
const result = db.prepare(`INSERT OR IGNORE ...`).run(...);
if (result.changes > 0) { ... }
```

---

### 🟡 Missing null check on `event.createdAt`
`event.createdAt.split('T')[0]` throws if `event.createdAt` is absent. Unlike `ingestSale`, this function swallows errors silently (`catch (err) { console.error(...) }`), so the crash is never surfaced to the caller.

**Fix:** Validate `event.createdAt` before entering the transaction.

---

## `reportService.js`

### 🟡 `.toFixed(2)` called on potentially null/undefined values
`data.overview.todayRevenue.toFixed(2)` throws a TypeError if `todayRevenue` is `null` or `undefined` (possible when no sales exist for the day). This rejects the PDF Promise and returns a 500 to a legitimate request.

**Fix:** Default all numeric fields before use:
```js
const todayRevenue = data.overview?.todayRevenue ?? 0;
const todayOrders  = data.overview?.todayOrders  ?? 0;
```

---

## Cross-Cutting Issues

### Duplicate analytics ingestion paths
`analyticsDb.js::ingestSale` and `analyticsService.js::ingestOrder` are two parallel implementations of the same logic with slightly different field names (`sale` vs `event`, `total_amount` vs `total`, etc.). `sales.js` uses `ingestSale`; it is unclear whether any caller uses `ingestOrder`. Having two ingestion paths risks inconsistent rollup data if both are ever called for the same sale, or divergent behavior as they evolve independently. Consolidate to one canonical path.

### JWT secrets differ between admin and tenant auth
`admin.js` defaults to `'super-secret-admin-key'`; `signupFlow.js` defaults to `'dev-secret-do-not-use-in-production'`. In a production deployment without `JWT_SECRET` set, admin tokens and user tokens are signed with different secrets. While functionally intended (they are separate auth systems), this is fragile — if `JWT_SECRET` is set for one module and not the other (e.g. env var loaded in one context), cross-system token verification would silently fail. Use distinct, explicitly named env vars (`ADMIN_JWT_SECRET`, `USER_JWT_SECRET`) to make the separation explicit.

### Missing `deleted_at` filter in sales queries
The `sales` table has a `deleted_at` column for soft deletes, but `GET /sales` and `GET /sales/:id` do not filter on `deleted_at IS NULL`. Soft-deleted sales appear in all listing and lookup endpoints.
