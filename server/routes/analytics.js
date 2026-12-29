const express = require('express');
const router = express.Router();
const asyncHandler = require('../middleware/asyncHandler');
const { requireAuth, requireRole } = require('../middleware/auth');
const { requireFeature } = require('../middleware/billing');
const { TenantSafeAnalytics } = require('../lib/TenantSafeAnalytics');
// FIX: Moved require to module top-level.  Previously this was inside the route
// handler body which re-evaluates require() on every request.  Node caches the
// module after the first load so it is functionally equivalent, but keeping it
// at the top makes the dependency graph explicit and avoids the linter noise.
const { getPaymentMethods, getAnalyticsDb } = require('../lib/analyticsDb');
const { getMasterDb } = require('../lib/masterDb');
const { generateEODReport } = require('../services/reportService');

// All analytics routes require authentication
router.use(requireAuth);

/**
 * GET /analytics/workers
 * Get staff performance report
 * Query: days (optional, default 30)
 * 
 * SECURITY: Owner/Admin only. Cashiers must not see peers' performance.
 */
router.get('/workers', requireFeature('advanced_reports'), requireRole(['owner', 'admin', 'manager']), asyncHandler(async (req, res) => {
    console.log(`🔍 Analytics workers route hit for tenant ${req.user.tenantId}`);
    const tenantId = req.user.tenantId;
    const days = Math.min(Math.max(parseInt(req.query.days) || 30, 1), 365);
    
    const rawPerformance = TenantSafeAnalytics.getWorkerPerformance(tenantId, days);
    
    // Enrich with worker emails/names from masterDb
    const masterDb = getMasterDb();
    const users = masterDb.prepare('SELECT id, email, role FROM users WHERE tenant_id = ?').all(tenantId);
    const userMap = users.reduce((acc, user) => {
        acc[user.id] = { email: user.email, role: user.role };
        return acc;
    }, {});

    const performanceData = rawPerformance.map(perf => ({
        cashier_id: perf.cashier_id,
        email: userMap[perf.cashier_id]?.email || 'Unknown User',
        role: userMap[perf.cashier_id]?.role || 'unknown',
        orders_processed: perf.orders_processed,
        revenue_generated: perf.revenue_generated
    }));

    res.json(performanceData);
}));

/**
 * GET /analytics/workers/:id/details
 * Get deep-dive performance for a specific staff member
 * 
 * SECURITY: Owner/Admin only. Individual staff details are privileged.
 */
router.get('/workers/:id/details', requireFeature('advanced_reports'), requireRole(['owner', 'admin', 'manager']), asyncHandler(async (req, res) => {
    const tenantId = req.user.tenantId;
    const cashierId = req.params.id;
    const days = Math.min(Math.max(parseInt(req.query.days) || 1, 1), 30);
    
    const details = TenantSafeAnalytics.getWorkerDetail(tenantId, cashierId, days);
    res.json(details);
}));

/**
 * GET /analytics/overview
 * Get tenant analytics overview (total/today revenue and orders)
 */
router.get('/overview', requireRole(['owner', 'admin', 'manager']), asyncHandler(async (req, res) => {
    const tenantId = req.user.tenantId;
    const allTimeStats = TenantSafeAnalytics.getAllTimeStats(tenantId);
    const todayStats = TenantSafeAnalytics.getTodayStats(tenantId);
    res.json({
        totalRevenue: allTimeStats.totalRevenue,
        totalProfit: allTimeStats.totalProfit,
        totalOrders: allTimeStats.totalOrders,
        todayRevenue: todayStats?.todayRevenue || 0,
        todayProfit: todayStats?.todayProfit || 0,
        todayOrders: todayStats?.todayOrders || 0
    });
}));

/**
 * GET /analytics/timeseries
 * Get time series data for charts (default: last 30 days)
 * Query: days (optional, default 30)
 */
router.get('/timeseries', requireFeature('advanced_reports'), asyncHandler(async (req, res) => {
    const tenantId = req.user.tenantId;
    // FIX: Clamp days to a safe range. An unbounded value (e.g. days=99999)
    //      would scan the entire daily_sales table and block the event loop.
    const days = Math.min(Math.max(parseInt(req.query.days) || 30, 1), 365);
    const data = TenantSafeAnalytics.getTimeSeries(tenantId, days);
    res.json(data);
}));

/**
 * GET /analytics/top-products
 * Get top selling products (default: top 5)
 * Query: limit (optional)
 */
router.get('/top-products', asyncHandler(async (req, res) => {
    const tenantId = req.user.tenantId;
    // FIX: Clamp limit so a caller cannot request an arbitrarily large
    //      result set and cause memory pressure.
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 5, 1), 100);
    const data = TenantSafeAnalytics.getTopProducts(tenantId, limit);
    res.json(data);
}));

/**
 * GET /analytics/hourly
 * Get hourly distribution for peak hours analysis (default: last 7 days)
 * Query: days (optional, default 7)
 */
router.get('/hourly', asyncHandler(async (req, res) => {
    const tenantId = req.user.tenantId;
    const days = Math.min(Math.max(parseInt(req.query.days) || 7, 1), 90);
    const data = TenantSafeAnalytics.getHourlyDistribution(tenantId, days);
    res.json(data);
}));

/**
 * GET /analytics/dashboard
 * Get complete dashboard data (overview + timeseries + top products)
 */
router.get('/dashboard', asyncHandler(async (req, res) => {
    const tenantId = req.user.tenantId;
    const days = Math.min(Math.max(parseInt(req.query.days) || 30, 1), 365);

    // Fetch all in parallel (they are synchronous SQLite calls, so this is
    // sequential in practice, but kept as-is to preserve code structure)
    const [allTimeStats, timeseries, topProducts, paymentMethodsData, todayStats] = await Promise.all([
        TenantSafeAnalytics.getAllTimeStats(tenantId),
        TenantSafeAnalytics.getTimeSeries(tenantId, days),
        TenantSafeAnalytics.getTopProducts(tenantId, 5),
        getPaymentMethods(tenantId, days),
        TenantSafeAnalytics.getTodayStats(tenantId)
    ]);

    // Build overview from allTimeStats
    const overview = {
        totalRevenue: allTimeStats.totalRevenue,
        totalProfit: allTimeStats.totalProfit,
        totalOrders: allTimeStats.totalOrders,
        todayRevenue: 0, // Dashboard endpoint expects these
        todayProfit: 0,
        todayOrders: 0
    };

    res.json({
        overview,
        timeseries,
        topProducts,
        paymentMethods: paymentMethodsData,
        period: {
            days,
            from: timeseries[0]?.date,
            to: timeseries[timeseries.length - 1]?.date
        }
    });
}));

/**
 * GET /analytics/report/eod
 * Download End-of-Day PDF report
 * 
 * SECURITY: Owner/Admin only. EOD reports contain sensitive business data.
 */
router.get('/report/eod', requireRole(['owner', 'admin', 'manager']), asyncHandler(async (req, res) => {
    const tenantId = req.user.tenantId;
    const today = new Date().toISOString().split('T')[0];
    
    // FIX: Look up the tenant's actual business name instead of embedding
    //      the raw tenantId string.  The previous placeholder
    //      (`Tenant: ${tenantId}`) appeared verbatim on the generated PDF,
    //      making reports unreadable for the end customer.
    const masterDb = getMasterDb();
    const tenant = masterDb.prepare('SELECT name FROM tenants WHERE id = ?').get(tenantId);
    const tenantName = tenant ? tenant.name : tenantId;

    // Fetch current day metrics
    const allTimeStats = TenantSafeAnalytics.getAllTimeStats(tenantId);
    const todayStats = TenantSafeAnalytics.getTodayStats(tenantId);
    const overview = {
        totalRevenue: allTimeStats.totalRevenue,
        totalProfit: allTimeStats.totalProfit,
        totalOrders: allTimeStats.totalOrders,
        todayRevenue: todayStats?.todayRevenue || 0,
        todayProfit: todayStats?.todayProfit || 0,
        todayOrders: todayStats?.todayOrders || 0
    };
    const topProducts = TenantSafeAnalytics.getTopProducts(tenantId, 10);
    
    // Fetch today's worker performance (days=1 for current day only)
    const rawWorkerPerformance = TenantSafeAnalytics.getWorkerPerformance(tenantId, 1);
    
    // Enrich worker data with emails from masterDb
    const users = masterDb.prepare('SELECT id, email FROM users WHERE tenant_id = ?').all(tenantId);
    const userMap = users.reduce((acc, user) => {
        acc[user.id] = user.email;
        return acc;
    }, {});
    
    const workerPerformance = rawWorkerPerformance.map(w => ({
        cashier_id: w.cashier_id,
        email: userMap[w.cashier_id] || 'Unknown',
        orders_processed: w.orders_processed,
        revenue_generated: w.revenue_generated
    }));
    
    const pdfBuffer = await generateEODReport({
        tenantName,
        date: today,
        overview,
        topProducts,
        workerPerformance
    });
    
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename=EOD_Report_${today}.pdf`);
    res.send(pdfBuffer);
}));

/**
 * GET /analytics/debug/entity/:entityType/:id
 * Debug endpoint: trace all events for a specific entity (sale, payment, etc.)
 * Shows event lineage and projection impact for debugging drift.
 * 
 * SECURITY: Owner/Admin/Manager only. Exposes internal event data.
 */
router.get('/debug/entity/:entityType/:id', requireRole(['owner', 'admin', 'manager']), asyncHandler(async (req, res) => {
    const tenantId = req.user.tenantId;
    const { entityType, id } = req.params;
    // FIX: getAnalyticsDb is now imported at the top of the file instead of
    // being required here on every request invocation.
    const db = getAnalyticsDb();
    
    // 1. Get all events for this entity
    const events = db.prepare(`
        SELECT 
            event_id,
            event_type,
            occurred_at,
            processed_at,
            payload
        FROM analytics_event_log
        WHERE tenant_id = ? AND entity_id = ?
        ORDER BY sequence ASC
    `).all(tenantId, id);
    
    // 2. Calculate projection impact from events
    let totalImpact = {
        total_amount: 0,
        total_cost: 0,
        total_profit: 0,
        order_count: 0
    };
    
    const eventDetails = events.map(row => {
        // SECURITY: Wrap JSON.parse in try/catch to handle malformed JSON
        let payload;
        try {
            payload = JSON.parse(row.payload);
        } catch (parseErr) {
            console.warn(`⚠️ Failed to parse payload for event ${row.event_id}:`, parseErr.message);
            payload = {}; // Fallback to empty object
        }

        totalImpact.total_amount += payload.total_amount || 0;
        totalImpact.total_cost += payload.total_cost || 0;
        totalImpact.total_profit += (payload.total_amount || 0) - (payload.total_cost || 0);
        totalImpact.order_count += payload.order_count || 1;

        return {
            event_id: row.event_id,
            event_type: row.event_type,
            occurred_at: row.occurred_at,
            processed_at: row.processed_at,
            payload_summary: {
                total_amount: payload.total_amount,
                total_cost: payload.total_cost,
                item_count: payload.items?.length || 0
            }
        };
    });
    
    // 3. Get current projection state (if applicable)
    let projectionState = null;
    if (entityType === 'sale') {
        // Daily projection for the date of the first event
        if (events.length > 0) {
            // FIX: Wrap this JSON.parse in try/catch; the one above only covers the
            // eventDetails.map loop.  A malformed first-event payload previously
            // caused an unhandled exception that bypassed asyncHandler entirely.
            let firstEventPayload = {};
            try {
                firstEventPayload = JSON.parse(events[0].payload);
            } catch (parseErr) {
                console.warn(`⚠️ Failed to parse first event payload for entity ${id}:`, parseErr.message);
            }
            const date = firstEventPayload.occurred_at?.split('T')[0];
            if (date) {
                projectionState = db.prepare(`
                    SELECT * FROM daily_sales
                    WHERE tenant_id = ? AND date = ?
                `).get(tenantId, date);
            }
        }
    }
    
    res.json({
        entity_type: entityType,
        entity_id: id,
        tenant_id: tenantId,
        event_count: events.length,
        events: eventDetails,
        computed_impact: totalImpact,
        projection_state: projectionState,
        consistency_check: projectionState ? {
            projected_revenue: projectionState.total_sales,
            computed_revenue: totalImpact.total_amount,
            delta: projectionState.total_sales - totalImpact.total_amount,
            is_consistent: Math.abs(projectionState.total_sales - totalImpact.total_amount) < 0.01
        } : null
    });
}));

module.exports = router;
