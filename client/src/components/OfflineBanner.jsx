/**
 * OfflineBanner - Shows when admin loses connectivity
 * Disappears when connection restored
 */
export function OfflineBanner() {
    return (
        <div style={styles.banner}>
            <span style={styles.icon}>⚠️</span>
            <span style={styles.text}>
                You are currently offline. Administrative changes are disabled until connection is restored.
            </span>
        </div>
    );
}

const styles = {
    banner: {
        position: 'fixed',
        top: 0,
        left: 0,
        right: 0,
        background: '#f59e0b',
        color: '#1f2937',
        padding: '12px 16px',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: '8px',
        fontSize: '14px',
        fontWeight: '500',
        zIndex: 10000,
        boxShadow: '0 2px 8px rgba(0,0,0,0.15)'
    },
    icon: {
        fontSize: '16px'
    },
    text: {
        flex: 1,
        textAlign: 'center'
    }
};

export default OfflineBanner;
