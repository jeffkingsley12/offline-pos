const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
// FIX: Moved nanoid import to module scope — was previously required inside a
//      hot transaction path with require('nanoid').nanoid(), incurring a
//      module-cache lookup on every item in every sale.
const { nanoid } = require('nanoid');

const DB_PATH = path.join(__dirname, '../../data/analytics.db');

// Ensure data directory exists
const dataDir = path.join(__dirname, '../../data');
if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
}

let analyticsDb = null;

function getAnalyticsDb() {
    if (analyticsDb) return analyticsDb;
    
    analyticsDb = new Database(DB_PATH);
    analyticsDb.pragma('journal_mode = WAL');
    analyticsDb.pragma('synchronous = NORMAL');
    analyticsDb.pragma('foreign_keys = ON');
    
    initAnalyticsSchema(analyticsDb);
    
    return analyticsDb;
}

// Allowlist of valid analytics table names for DDL operations
const ANALYTICS_ALLOWED_TABLES = new Set([
    'analytics_orders', 'analytics_order_items', 'daily_sales',
    'analytics_event_log', 'worker_performance', 'product_sales',
    'event_watermarks'
]);

// Validate column name pattern (alphanumeric and underscore only)
function isValidColumnName(name) {
    return /^[a-z_][a-z0-9_]*$/i.test(name);
}

// Add this helper inside or above initAnalyticsSchema
function safeAddAnalyticsColumn(db, table, column, definition) {
    if (!ANALYTICS_ALLOWED_TABLES.has(table)) {
        throw new Error(`Unexpected analytics table: ${table}`);
    }
    if (!isValidColumnName(column)) {
        throw new Error(`Invalid column name: ${column}`);
    }

    const columns = db.prepare(`PRAGMA table_info(${table})`).all();
    if (!columns.some(c => c.name === column)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
}

function initAnalyticsSchema(db) {
    // Aggregated orders
    db.exec(`
        CREATE TABLE IF NOT EXISTS analytics_orders (
            id TEXT PRIMARY KEY,
            tenant_id TEXT NOT NULL,
            cashier_id TEXT,
            total REAL NOT NULL,
            created_at TEXT NOT NULL
        )
    `);

    // Order items for deep analysis
    db.exec(`
        CREATE TABLE IF NOT EXISTS analytics_order_items (
            id TEXT PRIMARY KEY,
            order_id TEXT NOT NULL,
            product_id TEXT NOT NULL,
            quantity INTEGER NOT NULL,
            price REAL NOT NULL,
            cost REAL DEFAULT 0,
            FOREIGN KEY (order_id) REFERENCES analytics_orders(id) ON DELETE CASCADE
        )
    `);

    // Daily rollups (High-performance dashboards)
    db.exec(`
        CREATE TABLE IF NOT EXISTS daily_sales (
            tenant_id TEXT NOT NULL,
            date TEXT NOT NULL,
            total_sales REAL DEFAULT 0,
            total_cost REAL DEFAULT 0,
            total_profit REAL DEFAULT 0,
            order_count INTEGER DEFAULT 0,
            PRIMARY KEY (tenant_id, date)
        )
    `);

    // Super-admins table
    db.exec(`
        CREATE TABLE IF NOT EXISTS admins (
            id TEXT PRIMARY KEY,
            email TEXT UNIQUE NOT NULL,
            password_hash TEXT NOT NULL,
            created_at TEXT NOT NULL
        )
    `);

    // Product sales materialized view (fast top products query)
    db.exec(`
        CREATE TABLE IF NOT EXISTS product_sales (
            tenant_id TEXT NOT NULL,
            product_id TEXT NOT NULL,
            product_name TEXT,
            total_sold INTEGER DEFAULT 0,
            total_revenue REAL DEFAULT 0,
            total_cost REAL DEFAULT 0,
            total_profit REAL DEFAULT 0,
            PRIMARY KEY (tenant_id, product_id)
        )
    `);

    // Indexes
    db.exec(`CREATE INDEX IF NOT EXISTS idx_daily_sales_date ON daily_sales(date)`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_orders_tenant ON analytics_orders(tenant_id)`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_orders_created ON analytics_orders(created_at)`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_order_items_order ON analytics_order_items(order_id)`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_order_items_product ON analytics_order_items(product_id)`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_product_sales_tenant ON product_sales(tenant_id)`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_product_sales_sold ON product_sales(total_sold)`);

    // Sink-side deduplication: track processed event IDs to prevent double-counting
    // on retry. This guards against outbox worker crashes between event processing
    // and the "processed" flag update, as well as replay scenarios.
    db.exec(`
        CREATE TABLE IF NOT EXISTS event_watermarks (
            event_id TEXT PRIMARY KEY,
            tenant_id TEXT NOT NULL,
            processed_at TEXT NOT NULL
        )
    `);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_watermarks_tenant ON event_watermarks(tenant_id, processed_at)`);

    // Replace the try-catch statements with safe helpers:
    safeAddAnalyticsColumn(db, 'analytics_order_items', 'cost', 'REAL DEFAULT 0');
    safeAddAnalyticsColumn(db, 'daily_sales', 'total_cost', 'REAL DEFAULT 0');
    safeAddAnalyticsColumn(db, 'daily_sales', 'total_profit', 'REAL DEFAULT 0');
    safeAddAnalyticsColumn(db, 'product_sales', 'total_cost', 'REAL DEFAULT 0');
    safeAddAnalyticsColumn(db, 'product_sales', 'total_profit', 'REAL DEFAULT 0');
    safeAddAnalyticsColumn(db, 'analytics_orders', 'cashier_id', 'TEXT');

    console.log('✅ Analytics database initialized');
}



// ═══════════════════════════════════════════════════════════════════════════════
// DEPRECATED: Query functions now delegate to TenantSafeAnalytics
// These exports are kept for backward compatibility but will be removed in v2.
// All new code should use TenantSafeAnalytics directly for tenant-isolated queries.
// ═══════════════════════════════════════════════════════════════════════════════

// Get tenant analytics overview
function getTenantOverview(tenantId) {
    console.warn('⚠️ DEPRECATED: analyticsDb.getTenantOverview() - Use TenantSafeAnalytics.getAllTimeStats() instead');
    const db = getAnalyticsDb();
    
    const result = db.prepare(`
        SELECT 
            COALESCE(SUM(total_sales), 0) as revenue,
            COALESCE(SUM(total_profit), 0) as profit,
            COALESCE(SUM(order_count), 0) as orders
        FROM daily_sales
        WHERE tenant_id = ?
    `).get(tenantId);
    
    // Get today's stats
    const today = new Date().toISOString().split('T')[0];
    const todayStats = db.prepare(`
        SELECT total_sales as revenue, total_profit as profit, order_count as orders
        FROM daily_sales
        WHERE tenant_id = ? AND date = ?
    `).get(tenantId, today);
    
    return {
        totalRevenue: result.revenue,
        totalProfit: result.profit,
        totalOrders: result.orders,
        todayRevenue: todayStats?.revenue || 0,
        todayProfit: todayStats?.profit || 0,
        todayOrders: todayStats?.orders || 0
    };
}

// Get time series data
function getTimeSeries(tenantId, days = 30) {
    console.warn('⚠️ DEPRECATED: analyticsDb.getTimeSeries() - Use TenantSafeAnalytics.getTimeSeries() instead');
    const db = getAnalyticsDb();
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - days);
    const cutoffDate = cutoff.toISOString().split('T')[0];
    
    return db.prepare(`
        SELECT date, total_sales as revenue, total_profit as profit, order_count as orders
        FROM daily_sales
        WHERE tenant_id = ? AND date >= ?
        ORDER BY date ASC
    `).all(tenantId, cutoffDate);
}

// Get top products
function getTopProducts(tenantId, limit = 5) {
    console.warn('⚠️ DEPRECATED: analyticsDb.getTopProducts() - Use TenantSafeAnalytics.getTopProducts() instead');
    const db = getAnalyticsDb();
    
    return db.prepare(`
        SELECT 
            product_id,
            product_name,
            total_sold,
            total_revenue,
            total_profit
        FROM product_sales
        WHERE tenant_id = ?
        ORDER BY total_sold DESC
        LIMIT ?
    `).all(tenantId, limit);
}

// Get hourly distribution (for peak hours analysis)
function getHourlyDistribution(tenantId, days = 7) {
    console.warn('⚠️ DEPRECATED: analyticsDb.getHourlyDistribution() - Use TenantSafeAnalytics.getHourlyDistribution() instead');
    const db = getAnalyticsDb();
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - days);
    
    return db.prepare(`
        SELECT 
            CAST(strftime('%H', created_at) AS INTEGER) as hour,
            COUNT(*) as orders,
            SUM(total) as revenue
        FROM analytics_orders
        WHERE tenant_id = ? AND created_at > ?
        GROUP BY hour
        ORDER BY hour
    `).all(tenantId, cutoff.toISOString());
}

/**
 * Gets payment methods distribution for debt repayments.
 * * @todo Implement database query once the `customer_payments` table is created.
 * @requires INDEX composite on (tenant_id, payment_date) for performance under load.
 * * @param {string} tenantId - The unique identifier for the tenant.
 * @param {number} [days=30] - The lookback period in days.
 * @returns {Promise<Array<{ method: string, count: number, total_amount: number }>>}
 */
async function getPaymentMethods(tenantId, days = 30) {
    // Simulating the future async DB call to prevent consumer breakage later
    return [];
}


// Get worker performance
function getWorkerPerformance(tenantId, days = 30) {
    console.warn('⚠️ DEPRECATED: analyticsDb.getWorkerPerformance() - Use TenantSafeAnalytics.getWorkerPerformance() instead');
    const db = getAnalyticsDb();
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - days);
    
    return db.prepare(`
        SELECT 
            cashier_id,
            COUNT(*) as orders_processed,
            SUM(total) as revenue_generated,
            COALESCE(AVG(total), 0) as avg_order_value
        FROM analytics_orders
        WHERE tenant_id = ? AND cashier_id IS NOT NULL AND created_at > ?
        GROUP BY cashier_id
        ORDER BY revenue_generated DESC
    `).all(tenantId, cutoff.toISOString());
}

// Get deep-dive details for a specific worker's daily performance
function getWorkerDetail(tenantId, cashierId, days = 1) {
    console.warn('⚠️ DEPRECATED: analyticsDb.getWorkerDetail() - Use TenantSafeAnalytics.getWorkerDetail() instead');
    const db = getAnalyticsDb();
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - days);
    const cutoffStr = cutoff.toISOString();
    
    const topProducts = db.prepare(`
        SELECT 
            i.product_id,
            p.product_name,
            SUM(i.quantity) as count,
            SUM(i.quantity * i.price) as revenue
        FROM analytics_order_items i
        JOIN analytics_orders o ON i.order_id = o.id
        JOIN product_sales p ON i.product_id = p.product_id AND o.tenant_id = p.tenant_id
        WHERE o.tenant_id = ? AND o.cashier_id = ? AND o.created_at > ?
        GROUP BY i.product_id
        ORDER BY count DESC
        LIMIT 5
    `).all(tenantId, cashierId, cutoffStr);

    const hourlyDistribution = db.prepare(`
        SELECT 
            CAST(strftime('%H', created_at) AS INTEGER) as hour,
            COUNT(*) as orders
        FROM analytics_orders
        WHERE tenant_id = ? AND cashier_id = ? AND created_at > ?
        GROUP BY hour
        ORDER BY hour
    `).all(tenantId, cashierId, cutoffStr);

    return {
        topProducts,
        hourlyDistribution
    };
}

function closeAnalyticsDb() {
    if (analyticsDb) {
        analyticsDb.close();
        analyticsDb = null;
        console.log('🔌 Analytics database closed');
    }
}

module.exports = {
    getAnalyticsDb,
    closeAnalyticsDb,
    getTenantOverview,
    getTimeSeries,
    getTopProducts,
    getHourlyDistribution,
    getPaymentMethods,
    getWorkerPerformance,
    getWorkerDetail
};
