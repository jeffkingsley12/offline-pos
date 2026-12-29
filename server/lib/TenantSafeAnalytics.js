/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * TENANT-SAFE ANALYTICS QUERY WRAPPER
 * ═══════════════════════════════════════════════════════════════════════════════
 * 
 * PROBLEM: "Forgotten WHERE tenant_id = ?" causes silent cross-tenant data leaks
 * SOLUTION: Enforce tenant_id at the query layer - makes leaks runtime errors
 * 
 * ARCHITECTURE:
 * - TenantSafeAnalytics: ALWAYS requires tenant_id (for tenant routes)
 * - AdminAnalytics: NEVER allows tenant_id filtering (for admin routes)
 * - Dev assertions catch missing tenant_id during development
 * 
 * USAGE:
 *   // In tenant routes - automatically enforced
 *   const analytics = require('../lib/TenantSafeAnalytics');
 *   const data = analytics.getDailySales(tenantId, { days: 30 });
 * 
 *   // In admin routes - explicitly bypasses tenant isolation
 *   const { AdminAnalytics } = require('../lib/TenantSafeAnalytics');
 *   const allData = AdminAnalytics.getAllDailySales({ days: 30 });
 */

const { getAnalyticsDb } = require('./analyticsDb');

// ═══════════════════════════════════════════════════════════════════════════════
// DEV MODE ASSERTIONS - Catch missing tenant_id during development
// ═══════════════════════════════════════════════════════════════════════════════

const IS_DEV = process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test';

/**
 * Assert that a SQL query contains tenant_id filtering.
 * Throws in development/test if tenant_id is missing.
 */
function assertTenantFilter(sql, context) {
    if (!IS_DEV) return;
    
    // Allow specific admin-only queries to bypass (must be explicitly marked)
    if (sql.includes('-- admin-ok')) return;
    
    // Check for tenant_id in WHERE clause
    const hasTenantFilter = /WHERE.*tenant_id/i.test(sql) || /ON.*tenant_id/i.test(sql);
    
    if (!hasTenantFilter) {
        throw new Error(
            `🚫 TENANT ISOLATION VIOLATION in ${context}\n` +
            `SQL: ${sql.slice(0, 200)}...\n` +
            `Missing: tenant_id filter in WHERE or ON clause\n` +
            `Fix: Add "WHERE tenant_id = ?" or use AdminAnalytics for cross-tenant queries`
        );
    }
}

/**
 * Assert that a SQL query does NOT contain tenant_id (for admin queries).
 * Prevents accidentally filtering admin views.
 */
function assertNoTenantFilter(sql, context) {
    if (!IS_DEV) return;
    
    const hasTenantFilter = /WHERE.*tenant_id/i.test(sql) || /ON.*tenant_id/i.test(sql);
    
    if (hasTenantFilter) {
        throw new Error(
            `🚫 ADMIN QUERY CONFLICT in ${context}\n` +
            `SQL: ${sql.slice(0, 200)}...\n` +
            `Admin queries should NOT have tenant_id filters - they need cross-tenant aggregation.\n` +
            `If you meant to query a single tenant, use TenantSafeAnalytics instead.`
        );
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
// QUERY PARAMETER BINDING
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Bind tenant_id as the FIRST parameter, followed by additional params.
 * This enforces consistent parameter ordering: tenantId always comes first.
 */
function bindParams(tenantId, additionalParams = []) {
    if (!tenantId || typeof tenantId !== 'string') {
        throw new Error(`Invalid tenantId: ${tenantId}. Must be a non-empty string.`);
    }
    return [tenantId, ...additionalParams];
}

// ═══════════════════════════════════════════════════════════════════════════════
// TENANT-SAFE ANALYTICS (For Tenant Routes)
// ═══════════════════════════════════════════════════════════════════════════════

const TenantSafeAnalytics = {
    
    // ─────────────────────────────────────────────────────────────────────────────
    // Daily Sales Aggregations
    // ─────────────────────────────────────────────────────────────────────────────
    
    /**
     * Get daily sales for a specific date
     */
    getDailySales(tenantId, date) {
        const sql = `
            SELECT total_sales, total_profit, order_count
            FROM daily_sales 
            WHERE tenant_id = ? AND date = ?
        `;
        assertTenantFilter(sql, 'getDailySales');
        
        const db = getAnalyticsDb();
        return db.prepare(sql).get(...bindParams(tenantId, [date]));
    },
    
    /**
     * Get time series data for charting
     */
    getTimeSeries(tenantId, days = 30) {
        const cutoff = new Date();
        cutoff.setDate(cutoff.getDate() - days);
        const cutoffDate = cutoff.toISOString().split('T')[0];
        
        const sql = `
            SELECT date, total_sales as revenue, total_profit as profit, order_count as orders
            FROM daily_sales
            WHERE tenant_id = ? AND date >= ?
            ORDER BY date ASC
        `;
        assertTenantFilter(sql, 'getTimeSeries');
        
        const db = getAnalyticsDb();
        return db.prepare(sql).all(...bindParams(tenantId, [cutoffDate]));
    },
    
    /**
     * Get all-time aggregated stats for a tenant
     */
    getAllTimeStats(tenantId) {
        const sql = `
            SELECT 
                COALESCE(SUM(total_sales), 0) as totalRevenue,
                COALESCE(SUM(total_profit), 0) as totalProfit,
                COALESCE(SUM(order_count), 0) as totalOrders
            FROM daily_sales
            WHERE tenant_id = ?
        `;
        assertTenantFilter(sql, 'getAllTimeStats');
        
        const db = getAnalyticsDb();
        return db.prepare(sql).get(tenantId);
    },
    
    /**
     * Get today's stats for a tenant
     */
    getTodayStats(tenantId) {
        const today = new Date().toISOString().split('T')[0];
        const sql = `
            SELECT 
                COALESCE(total_sales, 0) as todayRevenue,
                COALESCE(total_profit, 0) as todayProfit,
                COALESCE(order_count, 0) as todayOrders
            FROM daily_sales 
            WHERE tenant_id = ? AND date = ?
        `;
        assertTenantFilter(sql, 'getTodayStats');
        
        const db = getAnalyticsDb();
        return db.prepare(sql).get(...bindParams(tenantId, [today]));
    },
    
    // ─────────────────────────────────────────────────────────────────────────────
    // Product Sales
    // ─────────────────────────────────────────────────────────────────────────────
    
    /**
     * Get top selling products for a tenant
     */
    getTopProducts(tenantId, limit = 10) {
        const sql = `
            SELECT 
                product_id, product_name,
                COALESCE(total_sold, 0) as total_sold,
                COALESCE(total_revenue, 0) as total_revenue,
                COALESCE(total_profit, 0) as total_profit
            FROM product_sales 
            WHERE tenant_id = ?
            ORDER BY total_revenue DESC 
            LIMIT ?
        `;
        assertTenantFilter(sql, 'getTopProducts');
        
        const db = getAnalyticsDb();
        return db.prepare(sql).all(...bindParams(tenantId, [limit]));
    },
    
    // ─────────────────────────────────────────────────────────────────────────────
    // Hourly Distribution
    // ─────────────────────────────────────────────────────────────────────────────
    
    /**
     * Get hourly sales distribution for peak hours analysis
     */
    getHourlyDistribution(tenantId, days = 7) {
        const cutoff = new Date();
        cutoff.setDate(cutoff.getDate() - days);
        
        const sql = `
            SELECT 
                CAST(strftime('%H', created_at) AS INTEGER) as hour,
                COUNT(*) as orders,
                SUM(total) as revenue
            FROM analytics_orders
            WHERE tenant_id = ? AND created_at > ?
            GROUP BY hour
            ORDER BY hour
        `;
        assertTenantFilter(sql, 'getHourlyDistribution');
        
        const db = getAnalyticsDb();
        return db.prepare(sql).all(...bindParams(tenantId, [cutoff.toISOString()]));
    },
    
    // ─────────────────────────────────────────────────────────────────────────────
    // Worker Performance
    // ─────────────────────────────────────────────────────────────────────────────
    
    /**
     * Get worker performance metrics
     */
    getWorkerPerformance(tenantId, days = 30) {
        const cutoff = new Date();
        cutoff.setDate(cutoff.getDate() - days);
        
        const sql = `
            SELECT 
                cashier_id,
                COUNT(*) as orders_processed,
                SUM(total) as revenue_generated,
                COALESCE(AVG(total), 0) as avg_order_value
            FROM analytics_orders
            WHERE tenant_id = ? AND cashier_id IS NOT NULL AND created_at > ?
            GROUP BY cashier_id
            ORDER BY revenue_generated DESC
        `;
        assertTenantFilter(sql, 'getWorkerPerformance');
        
        const db = getAnalyticsDb();
        return db.prepare(sql).all(...bindParams(tenantId, [cutoff.toISOString()]));
    },
    
    /**
     * Get detailed performance for a specific worker
     */
    getWorkerDetail(tenantId, cashierId, days = 1) {
        const cutoff = new Date();
        cutoff.setDate(cutoff.getDate() - days);
        const cutoffStr = cutoff.toISOString();
        
        const db = getAnalyticsDb();
        
        // Top products for this worker
        const topProductsSql = `
            SELECT 
                i.product_id,
                p.product_name,
                SUM(i.quantity) as count,
                SUM(i.quantity * i.price) as revenue
            FROM analytics_order_items i
            JOIN analytics_orders o ON i.order_id = o.id AND o.tenant_id = i.tenant_id
            JOIN product_sales p ON i.product_id = p.product_id AND o.tenant_id = p.tenant_id
            WHERE o.tenant_id = ? AND o.cashier_id = ? AND o.created_at > ?
            GROUP BY i.product_id
            ORDER BY count DESC
            LIMIT 5
        `;
        assertTenantFilter(topProductsSql, 'getWorkerDetail.topProducts');
        
        const topProducts = db.prepare(topProductsSql).all(...bindParams(tenantId, [cashierId, cutoffStr]));
        
        // Hourly distribution for this worker
        const hourlySql = `
            SELECT 
                CAST(strftime('%H', created_at) AS INTEGER) as hour,
                COUNT(*) as orders
            FROM analytics_orders
            WHERE tenant_id = ? AND cashier_id = ? AND created_at > ?
            GROUP BY hour
            ORDER BY hour
        `;
        assertTenantFilter(hourlySql, 'getWorkerDetail.hourly');
        
        const hourlyDistribution = db.prepare(hourlySql).all(...bindParams(tenantId, [cashierId, cutoffStr]));
        
        return { topProducts, hourlyDistribution };
    },
    
    // ─────────────────────────────────────────────────────────────────────────────
    // Event Log (Causal Analytics)
    // ─────────────────────────────────────────────────────────────────────────────
    
    /**
     * Get event log for a tenant (for replay/debugging)
     */
    getEventLog(tenantId, options = {}) {
        const { limit = 100, eventType = null, since = null } = options;
        
        let sql = `
            SELECT event_id, event_type, entity_id, occurred_at, payload
            FROM analytics_event_log
            WHERE tenant_id = ?
        `;
        const params = [tenantId];
        
        if (eventType) {
            sql += ' AND event_type = ?';
            params.push(eventType);
        }
        
        if (since) {
            sql += ' AND occurred_at > ?';
            params.push(since);
        }
        
        sql += ' ORDER BY sequence DESC LIMIT ?';
        params.push(limit);
        
        assertTenantFilter(sql, 'getEventLog');
        
        const db = getAnalyticsDb();
        return db.prepare(sql).all(...params);
    },
    
    /**
     * Get dirty window ranges for a tenant (for reconciliation)
     */
    getDirtyWindows(tenantId) {
        const sql = `
            SELECT date, detected_at
            FROM projection_dirty_ranges
            WHERE tenant_id = ?
            ORDER BY date DESC
        `;
        assertTenantFilter(sql, 'getDirtyWindows');
        
        const db = getAnalyticsDb();
        return db.prepare(sql).all(tenantId);
    },
    
    // ─────────────────────────────────────────────────────────────────────────────
    // Dashboard Overview
    // ─────────────────────────────────────────────────────────────────────────────
    
    /**
     * Get complete dashboard data for a tenant
     */
    getDashboard(tenantId, days = 30) {
        const from = new Date(Date.now() - days * 864e5).toISOString().split('T')[0];
        const today = new Date().toISOString().split('T')[0];
        
        const db = getAnalyticsDb();
        
        // Time series
        const timeseriesSql = `
            SELECT date, COALESCE(total_sales, 0) as revenue,
                   COALESCE(total_profit, 0) as profit, COALESCE(order_count, 0) as orders
            FROM daily_sales 
            WHERE tenant_id = ? AND date >= ? 
            ORDER BY date ASC
        `;
        assertTenantFilter(timeseriesSql, 'getDashboard.timeseries');
        const timeseries = db.prepare(timeseriesSql).all(tenantId, from);
        
        // Top products
        const topProductsSql = `
            SELECT product_id, product_name, total_sold, total_revenue, total_profit
            FROM product_sales 
            WHERE tenant_id = ?
            ORDER BY total_revenue DESC 
            LIMIT 10
        `;
        assertTenantFilter(topProductsSql, 'getDashboard.topProducts');
        const topProducts = db.prepare(topProductsSql).all(tenantId);
        
        // Today's stats
        const todaySql = `
            SELECT * FROM daily_sales 
            WHERE tenant_id = ? AND date = ?
        `;
        assertTenantFilter(todaySql, 'getDashboard.today');
        const todayStats = db.prepare(todaySql).get(tenantId, today);
        
        return {
            timeseries,
            topProducts,
            today: todayStats,
            summary: this.getAllTimeStats(tenantId)
        };
    }
};

// ═══════════════════════════════════════════════════════════════════════════════
// ADMIN ANALYTICS (For Admin Routes - Cross-Tenant Aggregation)
// ═══════════════════════════════════════════════════════════════════════════════

const AdminAnalytics = {
    
    /**
     * Get system-wide revenue overview
     * Intentionally aggregates across ALL tenants
     */
    getSystemOverview() {
        const sql = `
            -- admin-ok: System-wide aggregation intentional
            SELECT
                SUM(total_sales) as totalRevenue,
                SUM(order_count) as totalOrders,
                COUNT(DISTINCT tenant_id) as activeTenants
            FROM daily_sales
        `;
        assertNoTenantFilter(sql, 'AdminAnalytics.getSystemOverview');
        
        const db = getAnalyticsDb();
        return db.prepare(sql).get();
    },
    
    /**
     * Get top tenants by revenue
     */
    getTopTenants(limit = 10) {
        const sql = `
            -- admin-ok: Cross-tenant aggregation intentional
            SELECT 
                tenant_id as id, 
                SUM(total_sales) as revenue, 
                SUM(order_count) as orders
            FROM daily_sales
            GROUP BY tenant_id
            ORDER BY revenue DESC
            LIMIT ?
        `;
        assertNoTenantFilter(sql, 'AdminAnalytics.getTopTenants');
        
        const db = getAnalyticsDb();
        return db.prepare(sql).all(limit);
    },
    
    /**
     * Get system-wide time series (aggregated across tenants)
     */
    getSystemTimeSeries(days = 30) {
        const cutoff = new Date();
        cutoff.setDate(cutoff.getDate() - days);
        const cutoffDate = cutoff.toISOString().split('T')[0];
        
        const sql = `
            -- admin-ok: System-wide aggregation intentional
            SELECT 
                date, 
                SUM(total_sales) as revenue, 
                SUM(order_count) as orders
            FROM daily_sales
            WHERE date >= ?
            GROUP BY date
            ORDER BY date ASC
        `;
        assertNoTenantFilter(sql, 'AdminAnalytics.getSystemTimeSeries');
        
        const db = getAnalyticsDb();
        return db.prepare(sql).all(cutoffDate);
    },
    
    /**
     * Get revenue for a specific tenant (admin view)
     * Uses explicit tenant_id param - still safe because admin routes only
     */
    getTenantRevenue(tenantId) {
        const sql = `
            -- admin-ok: Admin querying specific tenant
            SELECT SUM(total_sales) as totalRevenue, SUM(order_count) as totalOrders
            FROM daily_sales
            WHERE tenant_id = ?
        `;
        // Note: This HAS tenant_id filter but is marked admin-ok
        assertTenantFilter(sql, 'AdminAnalytics.getTenantRevenue');
        
        const db = getAnalyticsDb();
        return db.prepare(sql).get(tenantId);
    },
    
    /**
     * Delete all analytics data for a tenant (used in tenant deletion)
     */
    deleteTenantData(tenantId) {
        const db = getAnalyticsDb();
        
        // These are safe - they explicitly target a tenant for deletion
        const tables = [
            'analytics_orders',
            'product_sales',
            'daily_sales',
            'hourly_distribution',
            'payment_methods',
            'analytics_event_log',
            'projection_dirty_ranges'
        ];
        
        const results = {};
        for (const table of tables) {
            try {
                const sql = `DELETE FROM ${table} WHERE tenant_id = ?`;
                const result = db.prepare(sql).run(tenantId);
                results[table] = result.changes;
            } catch (err) {
                results[table] = { error: err.message };
            }
        }
        
        return results;
    }
};

// ═══════════════════════════════════════════════════════════════════════════════
// EXPORTS
// ═══════════════════════════════════════════════════════════════════════════════

module.exports = {
    TenantSafeAnalytics,
    AdminAnalytics,
    // Export assertions for testing
    _assertions: IS_DEV ? { assertTenantFilter, assertNoTenantFilter } : undefined
};
