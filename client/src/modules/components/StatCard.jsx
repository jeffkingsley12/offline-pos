/**
 * StatCard - Reusable component for displaying statistics
 */
export function StatCard({ label, value, icon, color }) {
    return (
        <div style={styles.statCard}>
            <div style={{
                ...styles.statIcon,
                backgroundColor: `${color}20`,
                color
            }}>
                {icon}
            </div>
            <div style={styles.statContent}>
                <div style={styles.statLabel}>{label}</div>
                <div style={{...styles.statValue, color}}>{value}</div>
            </div>
        </div>
    );
}

const styles = {
    statCard: {
        background: 'rgba(255,255,255,0.03)',
        borderRadius: '12px',
        border: '1px solid rgba(255,255,255,0.05)',
        padding: '20px',
        display: 'flex',
        alignItems: 'center',
        gap: '16px',
        transition: 'all 0.2s'
    },
    statIcon: {
        width: '48px',
        height: '48px',
        borderRadius: '12px',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        fontSize: '24px'
    },
    statContent: {
        flex: 1
    },
    statLabel: {
        fontSize: '13px',
        color: 'rgba(255,255,255,0.5)',
        marginBottom: '4px',
        fontWeight: '500',
        textTransform: 'uppercase',
        letterSpacing: '0.5px'
    },
    statValue: {
        fontSize: '24px',
        fontWeight: '800',
        color: '#f8fafc'
    }
};
