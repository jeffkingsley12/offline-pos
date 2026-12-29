import { useState, useEffect, useCallback, useRef } from 'react';
import { adminIDB } from '../utils/adminIdb';

/**
 * useAdminCache - Stale-While-Revalidate caching for admin dashboard.
 *
 * @param {string}   storeName - The IDB store to use (e.g., 'tenants')
 * @param {Function} fetchFn   - The API function to call for fresh data.
 *                               MUST be a stable reference (wrap in useCallback).
 *                               An unstable reference (new function every render)
 *                               causes an infinite re-fetch loop.
 * @param {string}   cacheKey  - Unique key for this dataset (e.g., 'all_tenants')
 */
export const useAdminCache = (storeName, fetchFn, cacheKey = 'default') => {
    const [data, setData]       = useState(null);
    const [loading, setLoading] = useState(true);
    const [error, setError]     = useState(null);
    const [isStale, setIsStale] = useState(false);

    // Keep a ref to fetchFn so `refresh` never needs it in its dependency array.
    // This breaks the potential infinite loop caused by an unstable fetchFn prop.
    const fetchFnRef = useRef(fetchFn);
    useEffect(() => { fetchFnRef.current = fetchFn; }, [fetchFn]);

    const refresh = useCallback(async () => {
        try {
            setLoading(true);
            const freshData = await fetchFnRef.current();
            setData(freshData);
            await adminIDB.set(storeName, cacheKey, freshData);
            setIsStale(false);
            setError(null);
        } catch (err) {
            console.error(`Admin Cache Refresh Failed [${storeName}]:`, err);
            setError(err);
        } finally {
            setLoading(false);
        }
    // fetchFn intentionally excluded — accessed via fetchFnRef.
    }, [storeName, cacheKey]);

    useEffect(() => {
        let cancelled = false;

        const loadInit = async () => {
            try {
                // 1. Try to load from local cache first.
                const cached = await adminIDB.get(storeName, cacheKey);
                if (cancelled) return;

                if (cached) {
                    setData(cached);
                    setIsStale(true);
                    // We have cached data — don't show a loading spinner while
                    // revalidating in the background.  Only set loading: true
                    // for the network call when there is nothing to show yet.
                    setLoading(false);
                    // 2. Revalidate from network without blocking the UI.
                    await refresh();
                } else {
                    // 2. No cache — fetch from network (shows loading spinner).
                    await refresh();
                }
            } catch (err) {
                // adminIDB.get() can throw if the DB is being cleared or the
                // store doesn't exist yet.  Fall through to a network fetch.
                if (cancelled) return;
                console.error(`Admin Cache Init Failed [${storeName}]:`, err);
                await refresh();
            }
        };

        loadInit();
        return () => { cancelled = true; };
    }, [storeName, cacheKey, refresh]);

    return { data, loading, error, isStale, refresh };
};

/**
 * Clear all admin cache — call on logout.
 */
export async function clearAdminCache() {
    await adminIDB.clear();
}

export default useAdminCache;
