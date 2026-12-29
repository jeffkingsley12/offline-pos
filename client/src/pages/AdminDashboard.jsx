import { useState, useEffect, useCallback, useRef } from 'react';
const DEBUG = import.meta.env.MODE !== 'production';
import { useToast } from '../components/Toast';
import { useAdminAuth } from '../hooks/useAdminAuth';
import { useDashboardData } from '../hooks/useDashboardData';
import { OfflineBanner } from '../components/OfflineBanner';
import { clearAdminCache } from '../hooks/useAdminCache';
import { Overview } from '../modules/Overview';
import { Tenants } from '../modules/Tenants';
import { Admins } from '../modules/Admins';
import { System } from '../modules/System';
import { Billing } from '../modules/Billing';

// FIX: Define TABS at module scope, above the component.
// Previously defined after the component which, while technically valid due to
// module-level hoisting, is a readability anti-pattern that implies the array
// depends on the component — it doesn't.
const TABS = [
    { id: 'overview', label: 'Overview', icon: '📊' },
    { id: 'tenants', label: 'Tenants', icon: '🏢' },
    { id: 'admins', label: 'Admins', icon: '👤' },
    { id: 'billing', label: 'Billing', icon: '💳' },
    { id: 'system', label: 'System', icon: '⚙️' }
];

/**
 * AdminDashboard - Main orchestrator component
 * Manages tab state and delegates rendering to feature modules
 */
export default function AdminDashboard() {
    const { showToast } = useToast();
    const { adminId } = useAdminAuth();
    const isAuthenticated = !!adminId;

    // FIX: Reading navigator.onLine synchronously in useState throws in SSR
    // environments (Next.js, test runners that mock the DOM, etc.) because
    // `navigator` is not available server-side. Use a lazy initializer with a
    // typeof guard so the initial value is always safe.
    const [isOnline, setIsOnline] = useState(
        () => typeof navigator !== 'undefined' ? navigator.onLine : true
    );

    // FIX: Stabilise the showToast reference with a ref so the online/offline
    // effect does not need `showToast` in its dependency array. If showToast is
    // not memoised inside useToast (a common oversight), listing it as a dep
    // would cause the effect to run on every render, repeatedly adding and
    // removing the event listeners.
    const showToastRef = useRef(showToast);
    useEffect(() => { showToastRef.current = showToast; }, [showToast]);

    // Monitor connectivity for disabling destructive actions
    useEffect(() => {
        const handleOnline = () => {
            setIsOnline(true);
            showToastRef.current('Connection restored', 'success');
        };
        const handleOffline = () => setIsOnline(false);

        window.addEventListener('online', handleOnline);
        window.addEventListener('offline', handleOffline);

        return () => {
            window.removeEventListener('online', handleOnline);
            window.removeEventListener('offline', handleOffline);
        };
    }, []); // stable — no deps needed now that showToast is accessed via ref

    const {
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
    } = useDashboardData(showToast, isAuthenticated);

    const [timeRange, setTimeRange] = useState(30);
    const [activeTab, setActiveTab] = useState('overview');

    useEffect(() => {
        // FIX: Guard against fetching while unauthenticated. Previously fetchData
        // was always called regardless of auth state, potentially making
        // unauthorised API requests on first render before the auth hook resolves.
        if (!isAuthenticated) return;
        fetchData(timeRange);
    }, [timeRange, fetchData, isAuthenticated]);

    // FIX: Extract the logout handler from inline JSX into a stable useCallback.
    // The original inline async arrow was re-created on every render and, more
    // critically, had no error handling: if clearAdminCache() rejects, the
    // token removal and redirect are skipped and the user stays logged in with
    // stale cached data visible.
    const handleLogout = useCallback(async () => {
        try {
            await clearAdminCache(); // Clear cached sensitive data
        } catch (err) {
            // Non-fatal — cache clear failure must not block the logout flow.
            // Log the error but proceed with token removal and redirect.
            console.error('Failed to clear admin cache on logout:', err);
        } finally {
            localStorage.removeItem('adminToken');
            window.location.href = '/admin/login';
        }
    }, []);

    const renderTabContent = () => {
        if (DEBUG) console.log('🎨 [AdminDashboard] rendering content for tab:', activeTab, 'loading:', loading, 'isAuthenticated:', isAuthenticated);
        // Loading state
        if (loading) {
            return (
                <div style={styles.loading}>
                    {/*
                      * FIX: The spinner style uses `animation: 'spin 1s linear infinite'`
                      * but @keyframes spin is never defined anywhere in this file. Inline
                      * styles cannot declare keyframe animations — only a <style> tag or
                      * an external stylesheet can. Without the keyframe definition the
                      * spinner div renders as a static arc, not a spinning indicator.
                      * Inject the keyframe rule once via a <style> tag so the animation
                      * actually plays without requiring a global CSS file.
                      */}
                    <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
                    <div style={styles.spinner}></div>
                    <p>Loading Dashboard...</p>
                </div>
            );
        }

        // Error state
        if (error) {
            return (
                <div style={styles.errorBox}>
                    <h3 style={{ color: '#fb7185', marginBottom: '12px' }}>
                        Error Loading Dashboard
                    </h3>
                    <p style={{ color: 'rgba(255,255,255,0.7)', marginBottom: '20px' }}>
                        {/*
                          * FIX: Rendering `error` directly crashes with "Objects are not
                          * valid as a React child" when the hook surfaces an Error instance
                          * or a plain object instead of a string. Normalise to a string
                          * before rendering.
                          */}
                        {typeof error === 'string' ? error : (error?.message ?? 'An unexpected error occurred')}
                    </p>
                    <button
                        onClick={() => fetchData(timeRange)}
                        style={styles.retryBtn}
                    >
                        Retry
                    </button>
                </div>
            );
        }

        // Tab Content - RENDER ALL TABS PERSISTENTLY (no remounting)
        // Use CSS to show/hide instead of conditional rendering
        return (
            <>
                <div style={{ display: activeTab === 'overview' ? 'block' : 'none' }}>
                    <Overview
                        overview={overview}
                        stats={stats}
                        timeseries={timeseries}
                        topTenants={topTenants}
                        timeRange={timeRange}
                        setTimeRange={setTimeRange}
                    />
                </div>
                <div style={{ display: activeTab === 'tenants' ? 'block' : 'none' }}>
                    <Tenants tenants={tenants} />
                </div>
                <div style={{ display: activeTab === 'admins' ? 'block' : 'none' }}>
                    <Admins
                        admins={admins}
                        currentAdminId={adminId}
                        onDataChange={fetchData}
                        isOnline={isOnline}
                    />
                </div>
                <div style={{ display: activeTab === 'billing' ? 'block' : 'none' }}>
                    <Billing
                        subscriptions={billing.subscriptions}
                        payments={billing.payments}
                        stats={billing.stats}
                    />
                </div>
                <div style={{ display: activeTab === 'system' ? 'block' : 'none' }}>
                    <System stats={stats} />
                </div>
            </>
        );
    };

    return (
        <div style={styles.container}>
            {/* Offline Warning Banner */}
            {!isOnline && <OfflineBanner />}

            {/* Header */}
            <header style={{...styles.header, marginTop: !isOnline ? '44px' : 0}}>
                <div style={styles.headerLeft}>
                    <h1 style={styles.title}>System Administration</h1>
                    <p style={styles.subtitle}>Global analytics and tenant management</p>
                </div>
                <div style={styles.headerActions}>
                    <button
                        onClick={handleLogout}
                        style={styles.logoutBtn}
                    >
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                            <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
                            <polyline points="16 17 21 12 16 7" />
                            <line x1="21" y1="12" x2="9" y2="12" />
                        </svg>
                        Logout
                    </button>
                </div>
            </header>

            {/*
              * Navigation Tabs - Always visible
              * FIX: Added proper ARIA attributes for accessibility.
              * Previously the nav rendered plain <button>s with no role, no
              * aria-selected, and no aria-controls, failing WCAG 2.1 SC 4.1.2
              * (name, role, value) for tab widgets.
              */}
            <nav style={styles.tabs} role="tablist" aria-label="Dashboard sections">
                {TABS.map(tab => (
                    <button
                        key={tab.id}
                        role="tab"
                        aria-selected={activeTab === tab.id}
                        aria-controls={`tabpanel-${tab.id}`}
                        onClick={() => setActiveTab(tab.id)}
                        style={{
                            ...styles.tab,
                            ...(activeTab === tab.id ? styles.tabActive : {})
                        }}
                    >
                        <span aria-hidden="true">{tab.icon}</span> {tab.label}
                    </button>
                ))}
            </nav>

            {/* Tab Content Area */}
            <div
                role="tabpanel"
                id={`tabpanel-${activeTab}`}
                aria-labelledby={activeTab}
            >
                {renderTabContent()}
            </div>
        </div>
    );
}

const styles = {
    container: {
        minHeight: '100vh',
        padding: '32px',
        background: '#0f172a',
        fontFamily: 'Inter, system-ui, sans-serif',
        color: '#f8fafc'
    },
    header: {
        display: 'flex',
        justifyContent: 'space-between',
        alignItems: 'center',
        marginBottom: '24px'
    },
    headerLeft: {
        display: 'flex',
        flexDirection: 'column',
        gap: '4px'
    },
    title: {
        fontSize: '28px',
        fontWeight: '800',
        color: '#f8fafc',
        margin: 0
    },
    subtitle: {
        fontSize: '14px',
        color: 'rgba(255,255,255,0.5)'
    },
    headerActions: {
        display: 'flex',
        gap: '12px'
    },
    logoutBtn: {
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        padding: '10px 16px',
        background: 'rgba(255,255,255,0.05)',
        border: '1px solid rgba(255,255,255,0.1)',
        borderRadius: '8px',
        cursor: 'pointer',
        fontSize: '14px',
        color: '#f8fafc',
        transition: 'all 0.2s'
    },
    tabs: {
        display: 'flex',
        gap: '8px',
        marginBottom: '32px',
        padding: '4px',
        background: 'rgba(255,255,255,0.03)',
        borderRadius: '12px',
        border: '1px solid rgba(255,255,255,0.05)',
        width: 'fit-content'
    },
    tab: {
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        padding: '10px 16px',
        borderRadius: '8px',
        border: 'none',
        background: 'transparent',
        cursor: 'pointer',
        fontSize: '14px',
        color: 'rgba(255,255,255,0.6)',
        transition: 'all 0.2s'
    },
    tabActive: {
        background: 'rgba(129, 140, 248, 0.15)',
        color: '#818cf8',
        fontWeight: '600'
    },
    loading: {
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        height: '100vh',
        fontSize: '16px',
        color: 'rgba(255,255,255,0.6)',
        gap: '16px',
        background: '#0f172a'
    },
    spinner: {
        width: '40px',
        height: '40px',
        border: '3px solid rgba(255,255,255,0.1)',
        borderTop: '3px solid #818cf8',
        borderRadius: '50%',
        animation: 'spin 1s linear infinite'
    },
    errorBox: {
        background: 'rgba(251, 113, 133, 0.05)',
        border: '1px solid rgba(251, 113, 133, 0.2)',
        borderRadius: '12px',
        padding: '32px',
        textAlign: 'center'
    },
    retryBtn: {
        padding: '10px 24px',
        background: 'rgba(251, 113, 133, 0.2)',
        border: '1px solid rgba(251, 113, 133, 0.3)',
        borderRadius: '8px',
        cursor: 'pointer',
        fontSize: '14px',
        color: '#fb7185',
        fontWeight: '600'
    }
};
