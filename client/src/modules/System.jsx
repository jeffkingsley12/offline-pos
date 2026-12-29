import { StatCard } from './components/StatCard';
import { formatBytes, formatDuration } from '../utils/formatters';

/**
 * System Module - Display system health and resource metrics
 */
export function System({ stats }) {
    return (
        <div style={styles.section}>
            <h3 style={styles.sectionTitle}>System Statistics</h3>

            <div style={styles.statsGrid}>
                <StatCard
                    label="Uptime"
                    value={formatDuration(stats?.uptime || 0)}
                    icon="⏱️"
                    color="#818cf8"
                />
                <StatCard
                    label="Memory Used"
                    value={formatBytes(stats?.memory?.heapUsed || 0)}
                    icon="🧠"
                    color="#10b981"
                />
                <StatCard
                    label="Memory Total"
                    value={formatBytes(stats?.memory?.heapTotal || 0)}
                    icon="💾"
                    color="#f59e0b"
                />
                <StatCard
                    label="DB Connections"
                    value={stats?.dbPool?.size || 0}
                    icon="🗄️"
                    color="#ec4899"
                />
            </div>

            <div style={styles.systemInfo}>
                <h4 style={styles.systemTitle}>Raw System Data</h4>
                <pre style={styles.codeBlock}>{JSON.stringify(stats, null, 2)}</pre>
            </div>
        </div>
    );
}

const styles = {
    section: {
        marginBottom: '32px'
    },
    sectionTitle: {
        fontSize: '18px',
        fontWeight: '700',
        color: '#f8fafc',
        marginBottom: '24px'
    },
    statsGrid: {
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))',
        gap: '24px',
        marginBottom: '32px'
    },
    systemInfo: {
        background: 'rgba(255,255,255,0.03)',
        borderRadius: '12px',
        border: '1px solid rgba(255,255,255,0.05)',
        padding: '20px'
    },
    systemTitle: {
        fontSize: '14px',
        fontWeight: '600',
        color: 'rgba(255,255,255,0.6)',
        marginBottom: '12px'
    },
    codeBlock: {
        background: 'rgba(0,0,0,0.3)',
        borderRadius: '8px',
        padding: '16px',
        fontSize: '12px',
        fontFamily: 'monospace',
        color: 'rgba(255,255,255,0.7)',
        overflow: 'auto',
        maxHeight: '400px',
        margin: 0
    }
};
