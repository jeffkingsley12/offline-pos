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
    Cell
} from 'recharts';
import { StatCard } from './components/StatCard';
import { formatCurrency, formatNumber, formatDuration, formatDate } from '../utils/formatters';

// Frozen color palette for charts
export const COLORS = Object.freeze(['#818cf8', '#10b981', '#f59e0b', '#ec4899', '#8b5cf6', '#06b6d4']);

/**
 * Overview Module - Dashboard home tab
 * Displays key metrics, revenue chart, and top tenants
 */
export function Overview({
    overview,
    stats,
    timeseries,
    topTenants,
    timeRange,
    setTimeRange
}) {
    return (
        <>
            {/* Stats Grid */}
            <div style={styles.statsGrid}>
                <StatCard
                    label="Total Revenue"
                    value={formatCurrency(overview?.totalRevenue)}
                    icon="💰"
                    color="#818cf8"
                />
                <StatCard
                    label="Total Orders"
                    value={formatNumber(overview?.totalOrders)}
                    icon="📦"
                    color="#10b981"
                />
                <StatCard
                    label="Active Tenants"
                    value={formatNumber(overview?.activeTenants)}
                    icon="🏢"
                    color="#f59e0b"
                />
                <StatCard
                    label="System Uptime"
                    value={formatDuration(stats?.uptime || 0)}
                    icon="⏱️"
                    color="#ec4899"
                />
            </div>

            {/* Charts Row */}
            <div style={styles.chartsGrid}>
                {/* Revenue Chart */}
                <div style={styles.chartCard}>
                    <div style={styles.chartHeader}>
                        <h3 style={styles.chartTitle}>Revenue Over Time</h3>
                        <div style={styles.timeRangeSelector}>
                            {[7, 30, 90, 365].map(days => (
                                <button
                                    key={days}
                                    onClick={() => setTimeRange(days)}
                                    style={{
                                        ...styles.timeBtn,
                                        ...(timeRange === days ? styles.timeBtnActive : {})
                                    }}
                                >
                                    {days === 365 ? '1Y' : `${days}D`}
                                </button>
                            ))}
                        </div>
                    </div>
                    <div style={{ height: 300 }}>
                        {timeseries && timeseries.length > 0 ? (
                        <ResponsiveContainer width="100%" height="100%">
                            <LineChart data={timeseries}>
                                <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.05)" />
                                <XAxis
                                    dataKey="date"
                                    stroke="rgba(255,255,255,0.3)"
                                    fontSize={11}
                                    tickFormatter={(d) => formatDate(d)}
                                />
                                <YAxis stroke="rgba(255,255,255,0.3)" fontSize={11} />
                                <Tooltip
                                    contentStyle={{
                                        background: '#1e293b',
                                        border: '1px solid rgba(255,255,255,0.1)',
                                        borderRadius: '8px'
                                    }}
                                    formatter={(value) => formatCurrency(value)}
                                />
                                <Line
                                    type="monotone"
                                    dataKey="revenue"
                                    stroke="#818cf8"
                                    strokeWidth={3}
                                    dot={false}
                                />
                            </LineChart>
                        </ResponsiveContainer>
                        ) : (
                            <div style={styles.chartPlaceholder}>Loading chart...</div>
                        )}
                    </div>
                </div>

                {/* Top Tenants Chart */}
                <div style={styles.chartCard}>
                    <h3 style={styles.chartTitle}>Top Tenants by Revenue</h3>
                    <div style={{ height: 300 }}>
                        {topTenants && topTenants.length > 0 ? (
                        <ResponsiveContainer width="100%" height="100%">
                            <BarChart data={topTenants.slice(0, 6)}>
                                <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.05)" />
                                <XAxis
                                    dataKey="id"
                                    stroke="rgba(255,255,255,0.3)"
                                    fontSize={11}
                                    interval={0}
                                />
                                <YAxis stroke="rgba(255,255,255,0.3)" fontSize={11} />
                                <Tooltip
                                    contentStyle={{
                                        background: '#1e293b',
                                        border: '1px solid rgba(255,255,255,0.1)',
                                        borderRadius: '8px'
                                    }}
                                    formatter={(value) => formatCurrency(value)}
                                />
                                <Bar dataKey="revenue" radius={[4, 4, 0, 0]}>
                                    {topTenants.slice(0, 6).map((entry, index) => (
                                        <Cell
                                            key={entry.id || `cell-${index}`}
                                            fill={COLORS[index % COLORS.length]}
                                        />
                                    ))}
                                </Bar>
                            </BarChart>
                        </ResponsiveContainer>
                        ) : (
                            <div style={styles.chartPlaceholder}>Loading chart...</div>
                        )}
                    </div>
                </div>
            </div>
        </>
    );
}

const styles = {
    statsGrid: {
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))',
        gap: '24px',
        marginBottom: '32px'
    },
    chartsGrid: {
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(450px, 1fr))',
        gap: '24px'
    },
    chartCard: {
        background: 'rgba(255,255,255,0.03)',
        padding: '24px',
        borderRadius: '12px',
        border: '1px solid rgba(255,255,255,0.05)',
        minHeight: '350px'
    },
    chartHeader: {
        display: 'flex',
        justifyContent: 'space-between',
        alignItems: 'center',
        marginBottom: '20px'
    },
    chartTitle: {
        fontSize: '16px',
        fontWeight: '700',
        color: '#f8fafc',
        margin: 0
    },
    timeRangeSelector: {
        display: 'flex',
        gap: '4px',
        padding: '4px',
        background: 'rgba(255,255,255,0.03)',
        borderRadius: '8px'
    },
    timeBtn: {
        padding: '6px 12px',
        borderRadius: '6px',
        border: 'none',
        background: 'transparent',
        cursor: 'pointer',
        fontSize: '12px',
        color: 'rgba(255,255,255,0.5)',
        transition: 'all 0.2s',
        fontWeight: '600'
    },
    timeBtnActive: {
        background: 'rgba(129, 140, 248, 0.2)',
        color: '#818cf8'
    },
    chartPlaceholder: {
        height: '300px',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        color: 'rgba(255,255,255,0.5)',
        fontSize: '14px'
    }
};
