import { useState, useEffect, useMemo, useRef } from 'react';
import { analyticsApi } from '../utils/api';
import { customerStore } from '../utils/idb';
import ChartCard from './ChartCard';
import {
    LineChart,
    Line,
    XAxis,
    YAxis,
    CartesianGrid,
    Tooltip,
    ResponsiveContainer,
    BarChart,
    Bar,
    PieChart,
    Pie,
    Cell,
    Legend
} from 'recharts';

// Simple debounce hook to prevent excessive re-renders
function useDebounce(value, delay) {
    const [debouncedValue, setDebouncedValue] = useState(value);
    useEffect(() => {
        const handler = setTimeout(() => setDebouncedValue(value), delay);
        return () => clearTimeout(handler);
    }, [value, delay]);
    return debouncedValue;
}

/**
 * Global data sanitization for chart safety
 * Ensures all numeric values are finite numbers, never undefined/null/NaN
 */
function sanitizeChartData(data, numericFields = []) {
    if (!data || !Array.isArray(data)) return [];

    return data.map(item => {
        const sanitized = { ...item };

        // Sanitize explicitly specified numeric fields
        for (const field of numericFields) {
            if (sanitized[field] !== undefined) {
                sanitized[field] = Number(sanitized[field]) || 0;
            }
        }

        // Sanitize common numeric field names
        const commonNumericFields = [
            'value', 'count', 'amount', 'total', 'revenue', 'profit',
            'orders', 'sold', 'quantity', 'price', 'cost', 'percentage'
        ];

        for (const field of commonNumericFields) {
            if (sanitized[field] !== undefined) {
                sanitized[field] = Number(sanitized[field]) || 0;
            }
        }

        return sanitized;
    });
}

/**
 * Request deduplication layer
 * Prevents duplicate API calls during rapid re-renders/HMR
 */
const inflightRequests = new Map();

function dedupedFetch(key, fetchFn) {
    if (inflightRequests.has(key)) {
        return inflightRequests.get(key);
    }

    const promise = fetchFn().finally(() => {
        inflightRequests.delete(key);
    });

    inflightRequests.set(key, promise);
    return promise;
}

export default function Analytics({ currency }) {
    const [data, setData] = useState(null);
    const [lowStock, setLowStock] = useState([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState(null);
    const [period, setPeriod] = useState(30); // days
    const [downloading, setDownloading] = useState(false);
    const [customers, setCustomers] = useState([]);
    const [workerStats, setWorkerStats] = useState([]);
    const [selectedWorker, setSelectedWorker] = useState(null);
    const [workerDetail, setWorkerDetail] = useState(null);
    const [loadingDetail, setLoadingDetail] = useState(false);
    const [layoutReady, setLayoutReady] = useState(false);
    const isMountedRef = useRef(false);

    // Debounce period to prevent chart reflow during rapid changes
    const debouncedPeriod = useDebounce(period, 150);

    // Delay chart rendering until layout is stable (prevents forced reflow)
    useEffect(() => {
        const rafId = requestAnimationFrame(() => {
            setLayoutReady(true);
        });
        return () => cancelAnimationFrame(rafId);
    }, []);

    const loadAnalytics = async (signal) => {
        if (!isMountedRef.current) return;

        setLoading(true);
        try {
            const results = await Promise.allSettled([
                dedupedFetch(`dashboard-${period}`, () => analyticsApi.dashboard(period)),
                dedupedFetch(`lowstock`, () => analyticsApi.lowStock()),
                dedupedFetch(`customers`, () => customerStore.getAll()),
                dedupedFetch(`workers-${period}`, () => analyticsApi.workers(period))
            ]);

            // Check if still mounted and not aborted before processing results
            if (signal?.aborted || !isMountedRef.current) return;

            const dashboard = results[0].status === 'fulfilled' ? results[0].value : null;
            const alerts = results[1].status === 'fulfilled' ? results[1].value : [];
            const customers = results[2].status === 'fulfilled' ? results[2].value : [];
            const workers = results[3].status === 'fulfilled' ? results[3].value : [];

            // Apply global sanitization to all chart data
            const sanitizedDashboard = {
                ...dashboard,
                timeseries: sanitizeChartData(dashboard?.timeseries || [], ['revenue', 'profit', 'orders']),
                topProducts: sanitizeChartData(dashboard?.topProducts || [], ['total_sold', 'total_revenue', 'total_profit']),
                paymentMethods: sanitizeChartData(dashboard?.paymentMethods || [], ['count', 'amount']),
                overview: dashboard?.today ? {
                    totalRevenue: Number(dashboard.today.total_sales) || 0,
                    totalProfit: Number(dashboard.today.total_profit) || 0,
                    totalOrders: Number(dashboard.today.order_count) || 0,
                    productCount: 0,
                    customerCount: 0
                } : {
                    totalRevenue: 0,
                    totalProfit: 0,
                    totalOrders: 0,
                    productCount: 0,
                    customerCount: 0
                }
            };

            // Sanitize worker stats
            const sanitizedWorkers = sanitizeChartData(workers || [], ['total_sales', 'order_count', 'avg_order_value']);

            if (!isMountedRef.current) return;
            setData(sanitizedDashboard);
            setLowStock(alerts);
            setCustomers(customers);
            setWorkerStats(sanitizedWorkers);

        } catch (err) {
            if (!isMountedRef.current) return;
            console.error(err);
            setError(err.message);
        } finally {
            if (!isMountedRef.current) return;
            setLoading(false);
        }
    };

    // Memoize date formatter to prevent expensive re-renders
    const formatDate = useMemo(() => {
        return (d) => new Date(d).toLocaleDateString(undefined, {
            month: 'short',
            day: 'numeric'
        });
    }, []);

    // Memoize debt calculation to prevent performance issues with large customer arrays
    const totalDebt = useMemo(() => {
        return customers.reduce((sum, c) => sum + (c.total_debt || 0), 0);
    }, [customers]);

    useEffect(() => {
        isMountedRef.current = true;
        const controller = new AbortController();
        loadAnalytics(controller.signal);
        return () => {
            isMountedRef.current = false;
            controller.abort();
        };
    }, [debouncedPeriod]);

    // ESC key handler for worker modal
    useEffect(() => {
        const handleEscape = (e) => {
            if (e.key === 'Escape') closeWorkerModal();
        };
        window.addEventListener('keydown', handleEscape);
        return () => window.removeEventListener('keydown', handleEscape);
    }, []);

    const handleWorkerClick = async (worker) => {
        try {
            setSelectedWorker(worker);
            setLoadingDetail(true);
            const details = await analyticsApi.workerDetails(worker.cashier_id, period);
            setWorkerDetail(details);
        } catch (err) {
            console.error('Failed to load worker details:', err);
        } finally {
            setLoadingDetail(false);
        }
    };

    const closeWorkerModal = () => {
        setSelectedWorker(null);
        setWorkerDetail(null);
    };

    // Extract data with defaults - MUST be before early returns
    const { overview = {}, timeseries = [], topProducts = [] } = data || {};
    // Hide payment methods chart until backend is implemented
    const paymentMethods = []; // data?.paymentMethods || []

    // Prepare chart data - MUST be before early returns
    const chartData = useMemo(() => {
        if (!timeseries || !Array.isArray(timeseries)) return [];
        return timeseries.map(item => ({
            date: item.date || '',
            revenue: Number(item.revenue) || 0,
            profit: Number(item.profit) || 0,
            orders: Number(item.orders) || 0
        })).filter(item => item.date && (Number(item.revenue) > 0 || Number(item.profit) > 0));
    }, [timeseries]);

    const topProductsData = useMemo(() => {
        if (!topProducts || !Array.isArray(topProducts)) return [];
        return topProducts.map(item => ({
            product_name: item.product_name || 'Unknown',
            total_sold: Number(item.total_sold) || 0,
            total_revenue: Number(item.total_revenue) || 0,
            total_profit: Number(item.total_profit) || 0
        })).filter(item => item.product_name);
    }, [topProducts]);

    const paymentMethodsData = useMemo(() => {
        if (!paymentMethods || !Array.isArray(paymentMethods)) return [];
        return paymentMethods.map(item => ({
            method: item.method || 'other',
            count: Number(item.count) || 0,
            amount: Number(item.amount) || 0
        })).filter(item => item.method && Number(item.count) > 0);
    }, [paymentMethods]);

    if (loading) {
        return <div style={{ padding: '40px', textAlign: 'center', color: 'var(--text-secondary)' }}>Loading analytics...</div>;
    }

    if (error) {
        return (
            <div style={{ padding: '40px', textAlign: 'center', color: '#fb7185', display: 'flex', flexDirection: 'column', gap: '16px', alignItems: 'center' }}>
                <p>Failed to load analytics</p>
                <button onClick={loadAnalytics} className="btn-secondary" style={{ padding: '8px 16px', borderRadius: '8px' }}>Retry</button>
            </div>
        );
    }

    if (!data) {
        return (
            <div style={{ padding: '40px', textAlign: 'center', color: 'var(--text-secondary)', display: 'flex', flexDirection: 'column', gap: '16px', alignItems: 'center' }}>
                <p>No analytics data available</p>
                <button onClick={loadAnalytics} className="btn-secondary" style={{ padding: '8px 16px', borderRadius: '8px' }}>Refresh</button>
            </div>
        );
    }

    // Custom colors for payment methods
    const PAYMENT_COLORS = {
        cash: '#10b981',      // Green
        card: '#818cf8',      // Indigo
        mobile: '#f59e0b',    // Amber
        transfer: '#a855f7',  // Purple
        other: '#94a3b8'      // Slate
    };
    const DEFAULT_COLORS = ['#818cf8', '#10b981', '#f59e0b', '#a855f7', '#ec4899'];

    // Format currency
    const formatCurrency = (value) => {
        const numValue = Number(value) || 0;
        return currency + new Intl.NumberFormat('en-US', {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2
        }).format(numValue);
    };

    const handleDownloadReport = async () => {
        try {
            setDownloading(true);
            const blob = await analyticsApi.downloadEODReport();
            const url = window.URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `EOD_Report_${new Date().toISOString().split('T')[0]}.pdf`;
            document.body.appendChild(a);
            a.click();
            window.URL.revokeObjectURL(url);
        } catch (err) {
            alert('Failed to download report: ' + err.message);
        } finally {
            setDownloading(false);
        }
    };

    return (
        <div className="animate-fade-in">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '40px' }}>
                <div>
                    <h2 style={{ fontSize: '28px', fontWeight: '800', marginBottom: '4px' }}>Business Intelligence</h2>
                    <p style={{ color: 'var(--text-secondary)' }}>Insights and performance metrics</p>
                </div>
                <div style={{ display: 'flex', gap: '12px', background: 'rgba(255,255,255,0.03)', padding: '6px', borderRadius: '16px', border: '1px solid var(--border-card)' }}>
                    {[1, 7, 30, 90].map(p => (
                        <button
                            key={p}
                            onClick={() => setPeriod(p)}
                            className={`nav-item ${period === p ? 'active' : ''}`}
                            style={{ padding: '8px 16px', borderRadius: '12px', fontSize: '13px' }}
                        >
                            {p === 1 ? 'Today' : `${p} Days`}
                        </button>
                    ))}
                    <button
                        onClick={handleDownloadReport}
                        disabled={downloading}
                        className="btn-primary"
                        style={{ padding: '8px 20px', borderRadius: '12px', fontSize: '13px' }}
                    >
                        {downloading ? '...' : 'Export EOD PDF'}
                    </button>
                </div>
            </div>

            {/* Daily Worker Spotlight (Only shown for 'Today') */}
            {period === 1 && workerStats.length > 0 && (
                <div style={{ marginBottom: '40px' }}>
                    <div style={{ marginBottom: '20px' }}>
                        <h3 style={{ fontSize: '18px', fontWeight: '800', display: 'flex', alignItems: 'center', gap: '8px' }}>
                            <span style={{ color: '#818cf8' }}>⚡</span> Daily Worker Spotlight
                        </h3>
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))', gap: '24px' }}>
                        {workerStats.map((stat, i) => (
                            <div 
                                key={i} 
                                className="glass-card animate-slide-up" 
                                onClick={() => handleWorkerClick(stat)}
                                style={{ 
                                    padding: '24px', 
                                    position: 'relative', 
                                    overflow: 'hidden', 
                                    animationDelay: `${i * 0.1}s`,
                                    cursor: 'pointer',
                                    transition: 'transform 0.2s ease, border-color 0.2s ease'
                                }}
                                onMouseEnter={(e) => { e.currentTarget.style.transform = 'translateY(-4px)'; e.currentTarget.style.borderColor = 'rgba(129, 140, 248, 0.4)'; }}
                                onMouseLeave={(e) => { e.currentTarget.style.transform = 'translateY(0)'; e.currentTarget.style.borderColor = 'var(--border-card)'; }}
                            >
                                {/* Decorative background gradient for top performer */}
                                {i === 0 && (
                                    <div style={{ 
                                        position: 'absolute', top: '-20px', right: '-20px', width: '100px', height: '100px', 
                                        background: 'radial-gradient(circle, rgba(129, 140, 248, 0.2) 0%, transparent 70%)',
                                        borderRadius: '50%'
                                    }} />
                                )}
                                
                                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '16px' }}>
                                    <div style={{ width: '48px', height: '48px', borderRadius: '14px', background: 'var(--accent-gradient)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: '800', color: 'white', fontSize: '18px' }}>
                                        {stat.email?.[0]?.toUpperCase() || '?'}
                                    </div>
                                    {i === 0 && (
                                        <span style={{ background: 'rgba(245, 158, 11, 0.1)', color: '#f59e0b', fontSize: '10px', fontWeight: '900', padding: '4px 8px', borderRadius: '6px', textTransform: 'uppercase' }}>
                                            ⭐ Top of Day
                                        </span>
                                    )}
                                </div>
                                
                                <div style={{ marginBottom: '16px' }}>
                                    <div style={{ fontWeight: '800', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{stat.email || 'Unknown'}</div>
                                    <div style={{ fontSize: '12px', color: 'var(--text-secondary)', textTransform: 'capitalize' }}>{stat.role}</div>
                                </div>

                                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '16px', paddingTop: '16px', borderTop: '1px solid rgba(255,255,255,0.05)' }}>
                                    <div>
                                        <div style={{ fontSize: '10px', color: 'var(--text-secondary)', textTransform: 'uppercase', fontWeight: '700' }}>Sales</div>
                                        <div style={{ fontWeight: '800', color: '#818cf8' }}>{stat.orders_processed}</div>
                                    </div>
                                    <div>
                                        <div style={{ fontSize: '10px', color: 'var(--text-secondary)', textTransform: 'uppercase', fontWeight: '700' }}>Revenue</div>
                                        <div style={{ fontWeight: '800', color: '#10b981' }}>{formatCurrency(stat.revenue_generated)}</div>
                                    </div>
                                </div>
                            </div>
                        ))}
                    </div>
                </div>
            )}

            {/* Low Stock Alerts */}
            {lowStock.length > 0 && (
                <div className="glass-card" style={{ padding: '20px', marginBottom: '32px', borderLeft: '4px solid #fb7185', background: 'rgba(244, 63, 94, 0.05)' }}>
                    <div style={{ display: 'flex', gap: '16px', alignItems: 'center' }}>
                        <span style={{ fontSize: '24px' }}>⚠️</span>
                        <div>
                            <div style={{ fontWeight: '800', color: '#fb7185' }}>Inventory Alert</div>
                            <p style={{ fontSize: '14px', color: 'var(--text-secondary)', margin: 0 }}>
                                {lowStock.length} items are running low. Top items: {lowStock.slice(0, 3).map(i => i.name).join(', ')}
                            </p>
                        </div>
                    </div>
                </div>
            )}

            {/* Overview Grid */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: '24px', marginBottom: '40px' }}>
                <div className="stats-card" style={{ background: 'var(--accent-gradient)', border: 'none' }}>
                    <div style={{ color: 'rgba(255,255,255,0.7)', fontSize: '12px', fontWeight: '700', textTransform: 'uppercase', marginBottom: '8px' }}>Total Revenue</div>
                    <div style={{ fontSize: '28px', fontWeight: '900', color: 'white' }}>{formatCurrency(overview.totalRevenue)}</div>
                    <div style={{ fontSize: '11px', color: 'rgba(255,255,255,0.5)', marginTop: '4px' }}>Across all time</div>
                </div>
                <div className="stats-card">
                    <div style={{ color: 'var(--text-secondary)', fontSize: '12px', fontWeight: '700', textTransform: 'uppercase', marginBottom: '8px' }}>Net Profit</div>
                    <div style={{ fontSize: '28px', fontWeight: '900', color: '#10b981' }}>{formatCurrency(overview.totalProfit || 0)}</div>
                    <div style={{ fontSize: '11px', color: 'var(--text-secondary)', marginTop: '4px' }}>{overview.totalRevenue > 0 ? ((overview.totalProfit / overview.totalRevenue) * 100).toFixed(1) : 0}% Margin</div>
                </div>
                <div className="stats-card">
                    <div style={{ color: 'var(--text-secondary)', fontSize: '12px', fontWeight: '700', textTransform: 'uppercase', marginBottom: '8px' }}>Total Orders</div>
                    <div style={{ fontSize: '28px', fontWeight: '900', color: '#f8fafc' }}>{overview.totalOrders.toLocaleString()}</div>
                    <div style={{ fontSize: '11px', color: 'var(--text-secondary)', marginTop: '4px' }}>Processed successfully</div>
                </div>
                <div className="stats-card">
                    <div style={{ color: 'var(--text-secondary)', fontSize: '12px', fontWeight: '700', textTransform: 'uppercase', marginBottom: '8px' }}>Customer Debt</div>
                    <div style={{ fontSize: '28px', fontWeight: '900', color: '#fb7185' }}>{formatCurrency(totalDebt)}</div>
                    <div style={{ fontSize: '11px', color: 'var(--text-secondary)', marginTop: '4px' }}>Awaiting collection</div>
                </div>
            </div>

            {/* Charts Row */}
            <div style={{ display: 'grid', gridTemplateColumns: '1.5fr 1fr', gap: '32px', marginBottom: '40px', alignItems: 'stretch' }}>
                <ChartCard title="Revenue vs Profit" height={350} minWidth={300}>
                    {layoutReady && (
                        <ResponsiveContainer width="100%" height={280}>
                            <LineChart data={chartData}>
                                <CartesianGrid strokeDasharray="3 3" stroke="rgba(255, 255, 255, 0.05)" vertical={false} />
                                <XAxis
                                    dataKey="date"
                                    stroke="rgba(255,255,255,0.3)"
                                    fontSize={11}
                                    tickFormatter={(value) => new Date(value).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}
                                />
                                <YAxis stroke="rgba(255,255,255,0.3)" fontSize={11} tickFormatter={(value) => currency + value.toLocaleString()} />
                                <Tooltip
                                    contentStyle={{ background: '#1e293b', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '12px' }}
                                    allowEscapeViewBox={{ x: true, y: true }}
                                    wrapperStyle={{ zIndex: 1000 }}
                                />
                                <Line type="monotone" dataKey="revenue" stroke="#818cf8" strokeWidth={4} dot={false} />
                                <Line type="monotone" dataKey="profit" stroke="#10b981" strokeWidth={4} dot={false} />
                            </LineChart>
                        </ResponsiveContainer>
                    )}
                </ChartCard>

                <ChartCard title="Top Selling Products" height={350} minWidth={200}>
                    {layoutReady && topProductsData.length > 0 && (
                        <ResponsiveContainer width="100%" height={280}>
                            <BarChart data={topProductsData.slice(0, 5)} layout="vertical">
                                <XAxis type="number" hide />
                                <YAxis dataKey="product_name" type="category" stroke="rgba(255,255,255,0.5)" fontSize={11} width={100} />
                                <Tooltip contentStyle={{ background: '#1e293b', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '12px' }} allowEscapeViewBox={{ x: true, y: true }} wrapperStyle={{ zIndex: 1000 }} />
                                <Bar dataKey="total_sold" fill="#818cf8" radius={[0, 4, 4, 0]} />
                            </BarChart>
                        </ResponsiveContainer>
                    )}
                    {layoutReady && topProductsData.length === 0 && (
                        <div style={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--text-secondary)' }}>
                            No product data available
                        </div>
                    )}
                </ChartCard>
            </div>

            {/* Second Charts Row */}
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1.5fr', gap: '32px', marginBottom: '40px', alignItems: 'stretch' }}>
                <ChartCard title="Debt Repayment Methods" height={350} minWidth={200}>
                    {layoutReady && paymentMethodsData.length > 0 ? (
                        <ResponsiveContainer width="100%" height={280}>
                            <PieChart>
                                <Pie
                                    data={paymentMethodsData}
                                    cx="50%"
                                    cy="50%"
                                    innerRadius={60}
                                    outerRadius={100}
                                    paddingAngle={2}
                                    dataKey="count"
                                >
                                    {paymentMethodsData.map((entry, index) => (
                                        <Cell key={`cell-${index}`} fill={PAYMENT_COLORS[entry.method] || DEFAULT_COLORS[index % DEFAULT_COLORS.length]} />
                                    ))}
                                </Pie>
                                <Tooltip contentStyle={{ background: '#1e293b', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '12px' }} allowEscapeViewBox={{ x: true, y: true }} wrapperStyle={{ zIndex: 1000 }} />
                                <Legend
                                    verticalAlign="bottom"
                                    height={36}
                                    formatter={(value) => <span style={{ color: 'var(--text-secondary)', textTransform: 'capitalize' }}>{value}</span>}
                                />
                            </PieChart>
                        </ResponsiveContainer>
                    ) : (
                        <div style={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--text-secondary)' }}>
                            No debt payments recorded yet
                        </div>
                    )}
                </ChartCard>

                {/* Product Performance Table */}
                <div className="glass-card" style={{ display: 'flex', flexDirection: 'column', minWidth: '300px' }}>
                    <div style={{ padding: '32px', borderBottom: '1px solid rgba(255,255,255,0.05)' }}>
                        <h3 style={{ fontSize: '18px', fontWeight: '800', margin: 0 }}>Product Performance Detail</h3>
                    </div>
                    <div style={{ overflowX: 'auto' }}>
                        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                            <thead>
                                <tr style={{ background: 'rgba(255,255,255,0.02)' }}>
                                    <th style={{ textAlign: 'left', padding: '16px 32px', fontSize: '12px', color: 'var(--text-secondary)', textTransform: 'uppercase' }}>Product Name</th>
                                    <th style={{ textAlign: 'right', padding: '16px 32px', fontSize: '12px', color: 'var(--text-secondary)', textTransform: 'uppercase' }}>Units Sold</th>
                                    <th style={{ textAlign: 'right', padding: '16px 32px', fontSize: '12px', color: 'var(--text-secondary)', textTransform: 'uppercase' }}>Revenue</th>
                                    <th style={{ textAlign: 'right', padding: '16px 32px', fontSize: '12px', color: 'var(--text-secondary)', textTransform: 'uppercase' }}>Profit</th>
                                </tr>
                            </thead>
                            <tbody>
                                {topProducts.slice(0, 8).map(p => (
                                    <tr key={p.product_id} style={{ borderBottom: '1px solid rgba(255,255,255,0.02)' }}>
                                        <td style={{ padding: '16px 32px', fontWeight: '700' }}>{p.product_name}</td>
                                        <td style={{ padding: '16px 32px', textAlign: 'right' }}>{p.total_sold}</td>
                                        <td style={{ padding: '16px 32px', textAlign: 'right', color: '#818cf8', fontWeight: '700' }}>{formatCurrency(p.total_revenue)}</td>
                                        <td style={{ padding: '16px 32px', textAlign: 'right', color: '#10b981', fontWeight: '700' }}>{formatCurrency(p.total_profit || 0)}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                </div>
            </div>

            {/* Third Row: Staff Performance */}
            <div style={{ marginBottom: '40px' }}>
                <div className="glass-card" style={{ display: 'flex', flexDirection: 'column', minWidth: '300px', overflow: 'hidden' }}>
                    <div style={{ padding: '32px', borderBottom: '1px solid rgba(255,255,255,0.05)' }}>
                        <h3 style={{ fontSize: '18px', fontWeight: '800', margin: 0 }}>Staff Performance History</h3>
                    </div>
                    <div style={{ overflowX: 'auto' }}>
                        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                            <thead>
                                <tr style={{ background: 'rgba(255,255,255,0.02)' }}>
                                    <th style={{ textAlign: 'left', padding: '16px 32px', fontSize: '12px', color: 'var(--text-secondary)', textTransform: 'uppercase' }}>Worker (Email)</th>
                                    <th style={{ textAlign: 'left', padding: '16px 32px', fontSize: '12px', color: 'var(--text-secondary)', textTransform: 'uppercase' }}>Role</th>
                                    <th style={{ textAlign: 'right', padding: '16px 32px', fontSize: '12px', color: 'var(--text-secondary)', textTransform: 'uppercase' }}>Orders Processed</th>
                                    <th style={{ textAlign: 'right', padding: '16px 32px', fontSize: '12px', color: 'var(--text-secondary)', textTransform: 'uppercase' }}>Revenue Generated</th>
                                </tr>
                            </thead>
                            <tbody>
                                {workerStats.length === 0 ? (
                                    <tr>
                                        <td colSpan="4" style={{ padding: '32px', textAlign: 'center', color: 'var(--text-secondary)' }}>No staff performance data available</td>
                                    </tr>
                                ) : (
                                    workerStats.map((stat, index) => (
                                        <tr key={index} style={{ borderBottom: '1px solid rgba(255,255,255,0.02)' }}>
                                            <td style={{ padding: '16px 32px', fontWeight: '700' }}>{stat.email}</td>
                                            <td style={{ padding: '16px 32px' }}>
                                                <span style={{ 
                                                    padding: '4px 8px', 
                                                    borderRadius: '4px', 
                                                    fontSize: '11px', 
                                                    textTransform: 'uppercase', 
                                                    fontWeight: '700',
                                                    background: stat.role === 'manager' || stat.role === 'owner' ? 'rgba(168, 85, 247, 0.2)' : 'rgba(16, 185, 129, 0.2)',
                                                    color: stat.role === 'manager' || stat.role === 'owner' ? '#a855f7' : '#10b981'
                                                }}>
                                                    {stat.role}
                                                </span>
                                            </td>
                                            <td style={{ padding: '16px 32px', textAlign: 'right' }}>{stat.orders_processed.toLocaleString()}</td>
                                            <td style={{ padding: '16px 32px', textAlign: 'right', color: '#818cf8', fontWeight: '700' }}>{formatCurrency(stat.revenue_generated)}</td>
                                        </tr>
                                    ))
                                )}
                            </tbody>
                        </table>
                    </div>
                </div>
            </div>

            {/* Worker Detail Modal */}
            {selectedWorker && (
                <div style={{
                    position: 'fixed', top: 0, left: 0, right: 0, bottom: 0,
                    background: 'rgba(0,0,0,0.8)', backdropFilter: 'blur(8px)',
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                    zIndex: 1000, padding: '20px'
                }} onClick={closeWorkerModal}>
                    <div 
                        className="glass-card animate-fade-in" 
                        style={{ 
                            width: '100%', maxWidth: '600px', maxHeight: '85vh', overflowY: 'auto', 
                            padding: '40px', background: '#0f172a',
                            border: '1px solid rgba(129, 140, 248, 0.2)', boxShadow: '0 25px 50px -12px rgba(0,0,0,0.5)'
                        }}
                        onClick={e => e.stopPropagation()}
                    >
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '32px' }}>
                            <div>
                                <h3 style={{ fontSize: '24px', fontWeight: '800', marginBottom: '4px' }}>Worker Shift Report</h3>
                                <p style={{ color: 'var(--text-secondary)' }}>Detailed performance for {selectedWorker.email || 'Unknown'}</p>
                            </div>
                            <button onClick={closeWorkerModal} style={{ background: 'none', border: 'none', color: 'var(--text-secondary)', cursor: 'pointer', fontSize: '24px' }}>&times;</button>
                        </div>

                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '20px', marginBottom: '40px' }}>
                            <div className="stats-card" style={{ padding: '16px' }}>
                                <div style={{ fontSize: '10px', color: 'var(--text-secondary)', textTransform: 'uppercase', marginBottom: '4px' }}>Orders</div>
                                <div style={{ fontSize: '20px', fontWeight: '800' }}>{selectedWorker.orders_processed}</div>
                            </div>
                            <div className="stats-card" style={{ padding: '16px' }}>
                                <div style={{ fontSize: '10px', color: 'var(--text-secondary)', textTransform: 'uppercase', marginBottom: '4px' }}>Avg Value</div>
                                <div style={{ fontSize: '20px', fontWeight: '800', color: '#10b981' }}>{formatCurrency(selectedWorker.avg_order_value || 0)}</div>
                            </div>
                            <div className="stats-card" style={{ padding: '16px' }}>
                                <div style={{ fontSize: '10px', color: 'var(--text-secondary)', textTransform: 'uppercase', marginBottom: '4px' }}>Total Revenue</div>
                                <div style={{ fontSize: '20px', fontWeight: '800', color: '#818cf8' }}>{formatCurrency(selectedWorker.revenue_generated)}</div>
                            </div>
                        </div>

                        <div style={{ marginBottom: '32px' }}>
                            <h4 style={{ fontSize: '14px', fontWeight: '700', marginBottom: '16px', textTransform: 'uppercase', color: 'var(--text-secondary)' }}>Top Products Sold ({period === 1 ? 'Today' : `${period} Days`})</h4>
                            {loadingDetail ? (
                                <div style={{ padding: '20px', textAlign: 'center', color: 'var(--text-secondary)' }}>Loading details...</div>
                            ) : workerDetail?.topProducts?.length > 0 ? (
                                <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                                    {workerDetail.topProducts.map((p, idx) => (
                                        <div key={idx} style={{ display: 'flex', justifyContent: 'space-between', padding: '12px', background: 'rgba(255,255,255,0.02)', borderRadius: '8px' }}>
                                            <span style={{ fontWeight: '600' }}>{p.product_name}</span>
                                            <div style={{ display: 'flex', gap: '16px' }}>
                                                <span style={{ color: 'var(--text-secondary)' }}>x{p.count}</span>
                                                <span style={{ fontWeight: '700', color: '#10b981' }}>{formatCurrency(p.revenue)}</span>
                                            </div>
                                        </div>
                                    ))}
                                </div>
                            ) : (
                                <div style={{ padding: '20px', textAlign: 'center', color: 'var(--text-secondary)', fontSize: '14px' }}>No product data found for this period.</div>
                            )}
                        </div>

                        <div style={{ display: 'flex', gap: '16px' }}>
                            <button 
                                className="btn-primary" 
                                style={{ flex: 1, padding: '12px', borderRadius: '12px' }}
                                onClick={() => window.print()}
                            >
                                Print Shift Summary
                            </button>
                            <button 
                                className="btn-secondary" 
                                style={{ flex: 1, padding: '12px', borderRadius: '12px' }}
                                onClick={closeWorkerModal}
                            >
                                Close Report
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
};
