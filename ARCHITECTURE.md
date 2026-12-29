# Technical Architecture - Multi-Tenant POS

This document provides a deep dive into the technical decisions and patterns used in the POS system.

## 1. Data Model & Multi-Tenancy

### Database-per-Tenant Pattern
We chose the **Isolated Database** pattern over the Shared Schema approach for several reasons:
- **Zero Cross-Talk**: It is physically impossible for a query from Tenant A to return data from Tenant B.
- **Easy Maintenance**: We can back up, restore, or migrate individual shop databases without touching others.
- **Performance**: Each SQLite file is small and focused, reducing index overhead and locking contention.

### Schema Management
The `dbPool.js` utility acts as the gatekeeper. It ensures that whenever a database is opened, the schema is automatically migrated to the latest version. This "Lazy Migration" ensures we don't have to migrate 1,000 databases at once during a deployment.

## 2. The Synchronization Engine

The sync engine uses a **Delta-Feed** pattern combined with **Vector Clocks**.

### The Feed (`_changes_feed`)
Every write operation (Insert/Update/Delete) logs a record in the `_changes_feed` table.
- `server_timestamp`: A monotonically increasing counter.
- `vector_clock`: Tracks the "knowledge" of other clients at the time of the change.

### The Flow
1. **Pull**: The client asks for all changes where `server_timestamp > last_sync_time`.
2. **Push**: The client sends its local offline changes. The server applies them and logs them to the feed so *other* devices in the same shop can see them.
3. **Conflict Resolution**: If two devices edit the same product, the system uses "Last Write Wins" based on the vector clock, but preserves the history in the feed for potential manual resolution.

## 3. Real-Time Layer (WebSockets)

We use WebSockets NOT for primary data transfer, but as a **Signaling Layer**.
- When a `sync/push` is successful, the server broadcasts a `sync-required` message to all other connected devices for that `tenantId`.
- Upon receiving this signal, clients immediately trigger a `sync/pull` to stay up to date.
- This creates a "Real-Time" feel while keeping the robust offline-first sync logic as the source of truth.

## 4. Analytics & Reporting

To keep the POS fast, we separated the **Analytical (OLAP)** data from the **Transactional (OLTP)** data.

### Ingestion Service
The `analyticsService.js` processes orders as they arrive.
1. It writes the raw order to the central `analytics.db`.
2. It immediately updates the **Daily Rollup** table (`daily_sales`).
3. It updates the **Product Sales Cache** (`product_sales`).

This "Write-Time Aggregation" means that when a manager opens the dashboard, the query is a simple `SELECT * FROM daily_sales` rather than a complex `SUM(total) FROM millions_of_rows`.

## 5. Security Model

- **JWT Claims**: The `tenantId` is baked into the JWT and signed. The client never tells the server which tenant it belongs to; the server *tells the client* based on the token.
- **Middleware-Level Injection**: Every request passes through a middleware that attaches the correct database connection (`req.db`) based on the JWT `tenantId`.
- **Admin Role**: Super-admins have a distinct `role: 'admin'` claim that grants access to the `/admin` routes and the centralized `analytics.db`.
