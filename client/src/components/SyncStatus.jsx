import { useState, useEffect } from 'react';
import { onStatusChange, getSyncStats, requestSync as sync } from '../utils/syncEngine.jsx';

export default function SyncStatus() {
    const [status, setStatus] = useState('idle');
    const [stats, setStats] = useState(null);
    const [showDetails, setShowDetails] = useState(false);
    
    useEffect(() => {
        // Listen for sync status changes
        const unsubscribe = onStatusChange((newStatus, details) => {
            setStatus(newStatus);
            // Refresh stats when sync completes or errors occur
            if (newStatus === 'idle' || newStatus === 'error') {
                refreshStats();
            }
            // Update stats immediately if provided with status change
            if (details && details.stats) {
                setStats(details.stats);
            }
        });
        
        // Initial stats load
        refreshStats();
        
        // Reduced polling - only refresh stats every 30 seconds as fallback
        // Primary updates come from sync engine events
        const interval = setInterval(refreshStats, 30000);
        
        return () => {
            unsubscribe();
            clearInterval(interval);
        };
    }, []);
    
    const refreshStats = async () => {
        const newStats = await getSyncStats();
        setStats(newStats);
    };
    
    const handleManualSync = async () => {
        await sync({ priority: 'high', force: true });
    };
    
    const getStatusIcon = () => {
        switch (status) {
            case 'syncing':
                return '🔄';
            case 'offline':
                return '📴';
            case 'error':
                return '⚠️';
            default:
                return stats?.pendingChanges > 0 ? '⏳' : '✅';
        }
    };
    
    const getStatusText = () => {
        switch (status) {
            case 'syncing':
                return 'Syncing...';
            case 'offline':
                return 'Offline';
            case 'error':
                return 'Sync error';
            default:
                if (stats?.pendingChanges > 0) {
                    return `${stats.pendingChanges} pending`;
                }
                return 'Synced';
        }
    };
    
    const getStatusColor = () => {
        if (!stats?.isOnline) return '#fb7185'; // Red for offline
        switch (status) {
            case 'syncing':
                return '#f59e0b'; // Amber for syncing
            case 'error':
                return '#fb7185'; // Red for error
            default:
                return stats?.pendingChanges > 0 ? '#f59e0b' : '#10b981'; // Amber for pending, Green for synced
        }
    };
    
    return (
        <div style={styles.container}>
            <button
                onClick={() => setShowDetails(!showDetails)}
                style={{
                    ...styles.statusBadge,
                    background: getStatusColor()
                }}
            >
                <span>{getStatusIcon()}</span>
                <span>{getStatusText()}</span>
            </button>
            
            {showDetails && (
                <div style={styles.details}>
                    <div style={styles.detailRow}>
                        <span>Status:</span>
                        <span style={{ textTransform: 'capitalize' }}>{status}</span>
                    </div>
                    <div style={styles.detailRow}>
                        <span>Pending changes:</span>
                        <span>{stats?.pendingChanges || 0}</span>
                    </div>
                    <div style={styles.detailRow}>
                        <span>Local products:</span>
                        <span>{stats?.products || 0}</span>
                    </div>
                    <div style={styles.detailRow}>
                        <span>Local sales:</span>
                        <span>{stats?.sales || 0}</span>
                    </div>
                    <div style={styles.detailRow}>
                        <span>Last sync:</span>
                        <span>
                            {stats?.lastSync && !isNaN(new Date(stats.lastSync).getTime())
                                ? new Date(stats.lastSync).toLocaleTimeString()
                                : 'Never'
                            }
                        </span>
                    </div>
                    <div style={styles.detailRow}>
                        <span>Connection:</span>
                        <span>{stats?.isOnline ? 'Online' : 'Offline'}</span>
                    </div>
                    
                    <button
                        onClick={handleManualSync}
                        disabled={status === 'syncing' || !stats?.isOnline}
                        style={styles.syncBtn}
                    >
                        Sync now
                    </button>
                </div>
            )}
        </div>
    );
}

const styles = {
    container: {
        position: 'relative',
        contain: 'layout style paint'
    },
    statusBadge: {
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        padding: '8px 16px',
        border: '1px solid rgba(255,255,255,0.1)',
        borderRadius: '100px',
        color: 'white',
        fontSize: '11px',
        fontWeight: '800',
        textTransform: 'uppercase',
        letterSpacing: '0.5px',
        cursor: 'pointer',
        transition: 'all 0.2s cubic-bezier(0.4, 0, 0.2, 1)',
        boxShadow: '0 4px 12px rgba(0,0,0,0.2)'
    },
    details: {
        position: 'absolute',
        top: '100%',
        right: '0',
        marginTop: '12px',
        background: 'rgba(15, 23, 42, 0.95)',
        backdropFilter: 'blur(20px)',
        border: '1px solid rgba(255,255,255,0.1)',
        borderRadius: '16px',
        padding: '20px',
        minWidth: '240px',
        boxShadow: '0 20px 25px -5px rgba(0, 0, 0, 0.5)',
        zIndex: 1000,
        animation: 'fadeIn 0.2s ease-out',
        contain: 'layout style paint'
    },
    detailRow: {
        display: 'flex',
        justifyContent: 'space-between',
        padding: '8px 0',
        fontSize: '12px',
        color: '#94a3b8',
        borderBottom: '1px solid rgba(255,255,255,0.05)'
    },
    syncBtn: {
        width: '100%',
        marginTop: '16px',
        padding: '12px',
        background: 'var(--accent-gradient)',
        color: 'white',
        border: 'none',
        borderRadius: '12px',
        cursor: 'pointer',
        fontSize: '12px',
        fontWeight: '700',
        transition: 'transform 0.2s'
    }
};
