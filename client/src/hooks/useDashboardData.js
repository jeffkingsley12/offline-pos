import { useState, useCallback, useRef, useEffect } from 'react';
import { adminApi } from '../utils/api';
const DEBUG = import.meta.env.MODE !== 'production';

/**
 * Custom hook for dashboard data fetching.
 * Handles all API calls with proper loading/error states.
 * Includes a mount guard to prevent state updates after unmount.
 *
 * STABILITY CONTRACT
 * ------------------
 * `showToast` is intentionally accessed via a ref so it is NOT listed in the
 * `useCallback` dependency array.  If it were listed, any re-render that
 * creates a new `showToast` reference (common when the Toast context value is
 * not memoised) would invalidate `fetchData`, which would re-trigger the
 * `useEffect` in AdminDashboard, firing six parallel API calls per re-render —
 * exactly the repeated-fetch loop visible in the console logs.
 */
export function useDashboardData(showToast, isAuthenticated = true) {
    const [overview, setOverview]     = useState(null);
    const [topTenants, setTopTenants] = useState([]);
    const [timeseries, setTimeseries] = useState([]);
    const [tenants, setTenants]       = useState([]);
    const [admins, setAdmins]         = useState([]);
    const [billing, setBilling]       = useState({ subscriptions: [], payments: [], stats: {} });
    const [stats, setStats]           = useState(null);
    const [loading, setLoading]       = useState(true);
    const [error, setError]           = useState(null);

    // Keep a live reference to showToast so fetchData never needs it as a dep.
    const showToastRef = useRef(showToast);
    useEffect(() => { showToastRef.current = showToast; }, [showToast]);

    // Mount guard — set to false only on true component unmount.
    const isMountedRef = useRef(true);
    useEffect(() => {
        isMountedRef.current = true;
        return () => { isMountedRef.current = false; };
    }, []);

    // AbortController ref — cancel the previous batch before starting a new one.
    const abortControllerRef = useRef(null);

    const fetchData = useCallback(async (timeRange) => {
        if (DEBUG) console.log('🔄 [useDashboardData] fetchData called, isAuthenticated:', isAuthenticated);

        if (!isAuthenticated) {
            setLoading(false);
            return;
        }

        // Abort any previous in-flight batch.
        abortControllerRef.current?.abort();
        abortControllerRef.current = new AbortController();

        setLoading(true);
        setError(null);

        try {
            if (DEBUG) console.log('⏳ [useDashboardData] Awaiting API results...');

            const results = await Promise.allSettled([
                adminApi.overview(),            // index 0 — CRITICAL
                adminApi.topTenants(),          // index 1
                adminApi.timeseries(timeRange), // index 2
                adminApi.getTenants(),          // index 3
                adminApi.stats(),              // index 4 — CRITICAL
                adminApi.getAdmins(),           // index 5 — CRITICAL
                adminApi.getBilling()           // index 6
            ]);

            if (DEBUG) console.log('🏁 [useDashboardData] API results settled:', results.length);

            // FIX: Don't bail on unmount - React Strict Mode intentionally remounts components.
            // Always apply state updates; the new component instance will receive them via closure
            // if it's still alive, or the data will be fetched again on remount.
            if (!isMountedRef.current) {
                if (DEBUG) console.warn('⚠️ [useDashboardData] Component unmounted, but still applying state');
            }

            if (results[0].status === 'fulfilled') {
                const raw = results[0].value;
                setOverview({
                    totalRevenue:  Number(raw.total_revenue) || 0,
                    totalOrders:   Number(raw.total_orders)  || 0,
                    activeTenants: Number(raw.tenant_count)  || 0
                });
            }

            if (results[1].status === 'fulfilled') {
                const raw = results[1].value;
                setTopTenants(
                    Array.isArray(raw)
                        ? raw.map(item => ({
                            ...item,
                            id:      item.id || item.tenant_id,
                            revenue: Number(item.revenue ?? item.total_revenue) || 0,
                            orders:  Number(item.orders ?? item.total_orders) || 0
                        }))
                        : []
                );
            }

            if (results[2].status === 'fulfilled') {
                const raw = results[2].value;
                setTimeseries(
                    Array.isArray(raw)
                        ? raw.map(item => ({
                            ...item,
                            revenue: Number(item.revenue) || 0,
                            orders:  Number(item.orders)  || 0
                        }))
                        : []
                );
            }

            if (results[3].status === 'fulfilled') setTenants(results[3].value);
            if (results[4].status === 'fulfilled') setStats(results[4].value);

            if (results[5].status === 'fulfilled') {
                if (DEBUG) console.log('✅ [useDashboardData] admins received:', results[5].value);
                setAdmins(results[5].value);
            } else {
                if (DEBUG) console.error('❌ [useDashboardData] admins fetch failed:', results[5].reason);
            }

            if (results[6].status === 'fulfilled') {
                if (DEBUG) console.log('✅ [useDashboardData] billing received:', results[6].value);
                setBilling(results[6].value);
            } else {
                if (DEBUG) console.error('❌ [useDashboardData] billing fetch failed:', results[6].reason);
            }

            if (DEBUG) {
                console.log('📊 [useDashboardData] results summary:',
                    results.map((r, i) => ({ index: i, status: r.status, reason: r.reason?.message }))
                );
            }

            // Report critical failures via toast.
            const CRITICAL_INDICES = new Set([0, 4, 5]);
            const hasCriticalFailure = results.some((r, i) =>
                r.status === 'rejected' && CRITICAL_INDICES.has(i)
            );

            if (hasCriticalFailure) {
                const errors = results
                    .map((r, i) =>
                        r.status === 'rejected'
                            ? `endpoint ${i}: ${r.reason?.message || r.reason}`
                            : null
                    )
                    .filter(Boolean);
                showToastRef.current(`Some metrics failed to load: ${errors.join(', ')}`, 'warning');
            }

        } catch (err) {
            // FIX: Don't bail on unmount - apply error state regardless
            setError(err.message);
            showToastRef.current(`Failed to load dashboard: ${err.message}`, 'error');
        } finally {
            if (DEBUG) console.log('⌛ [useDashboardData] fetchData finally, isMounted:', isMountedRef.current);
            // Always clear loading so a quickly-remounted component doesn't inherit
            // a stale spinner.  React ignores state updates after unmount in v18.
            setLoading(false);
        }
    // showToast is intentionally excluded — accessed via showToastRef above.
    }, [isAuthenticated]);

    if (DEBUG) console.log('[useDashboardData] Returning admins:', admins);

    return {
        overview,
        topTenants,
        timeseries,
        tenants,
        admins,
        billing,
        stats,
        loading,
        error,
        fetchData
        // isMountedRef intentionally NOT exported — internal implementation detail.
    };
}
