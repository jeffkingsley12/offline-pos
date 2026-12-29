import { useCallback } from 'react';
import { adminApi } from '../utils/api';
import { useToast } from '../components/Toast';
import { convertToCSV, downloadCSV } from '../utils/exportUtils';
import { formatCurrency, formatNumber, formatDate } from '../utils/formatters';

/**
 * Tenants Module - Manage all tenant accounts
 * Includes table display, export, and delete functionality
 */
export function Tenants({
    tenants,
}) {
    const { showToast } = useToast();

    const handleExportTenants = useCallback(() => {
        try {
            const data = tenants.map(t => ({
                id: t.id,
                name: t.name,
                location: t.location || '',
                created_at: t.created_at,
                user_count: t.user_count,
                totalRevenue: t.totalRevenue,
                totalOrders: t.totalOrders
            }));
            const csv = convertToCSV(data);
            downloadCSV(csv, `tenants_export_${new Date().toISOString().split('T')[0]}.csv`);
        } catch (err) {
            showToast(`Failed to export tenants: ${err.message}`, 'error');
        }
    }, [tenants, showToast]);

    const handleDeleteTenant = useCallback(async (tenantId, tenantName) => {
        if (!window.confirm(`Are you sure you want to delete tenant "${tenantName}"? This action cannot be undone.`)) {
            return;
        }

        try {
            await adminApi.deleteTenant(tenantId);
            showToast('Tenant deleted successfully', 'success');
            // Note: parent component handles refetch via callback prop
        } catch (err) {
            showToast(`Failed to delete tenant: ${err.message}`, 'error');
        }
    }, [showToast]);

    return (
        <div style={styles.section}>
            <div style={styles.sectionHeader}>
                <h3 style={styles.sectionTitle}>All Tenants</h3>
                <button
                    onClick={handleExportTenants}
                    disabled={tenants.length === 0}
                    style={{
                        ...styles.exportBtn,
                        ...(tenants.length === 0 ? styles.btnDisabled : {})
                    }}
                >
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                        <polyline points="7 10 12 15 17 10" />
                        <line x1="12" y1="15" x2="12" y2="3" />
                    </svg>
                    Export CSV
                </button>
            </div>

            <div style={styles.tableCard}>
                <table style={styles.table}>
                    <thead>
                        <tr style={styles.tableHeader}>
                            <th style={styles.th}>Tenant Name</th>
                            <th style={styles.th}>Location</th>
                            <th style={styles.th}>Users</th>
                            <th style={styles.th}>Orders</th>
                            <th style={styles.th}>Revenue</th>
                            <th style={styles.th}>Created</th>
                            <th style={styles.th}>Actions</th>
                        </tr>
                    </thead>
                    <tbody>
                        {tenants.map(tenant => (
                            <tr key={tenant.id} style={styles.tableRow}>
                                <td style={styles.td}>
                                    <div style={styles.tenantName}>{tenant.name}</div>
                                    <div style={styles.tenantId}>{tenant.id}</div>
                                </td>
                                <td style={styles.td}>{tenant.location || '-'}</td>
                                <td style={styles.td}>{formatNumber(tenant.user_count)}</td>
                                <td style={styles.td}>{formatNumber(tenant.totalOrders)}</td>
                                <td style={styles.td}>{formatCurrency(tenant.totalRevenue)}</td>
                                <td style={styles.td}>{formatDate(tenant.created_at)}</td>
                                <td style={styles.td}>
                                    <button
                                        onClick={() => handleDeleteTenant(tenant.id, tenant.name)}
                                        style={styles.deleteBtn}
                                    >
                                        🗑️
                                    </button>
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
        </div>
    );
}

const styles = {
    section: {
        marginBottom: '32px'
    },
    sectionHeader: {
        display: 'flex',
        justifyContent: 'space-between',
        alignItems: 'center',
        marginBottom: '20px'
    },
    sectionTitle: {
        fontSize: '18px',
        fontWeight: '700',
        color: '#f8fafc',
        margin: 0
    },
    exportBtn: {
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        padding: '8px 16px',
        background: 'rgba(16, 185, 129, 0.1)',
        border: '1px solid rgba(16, 185, 129, 0.2)',
        borderRadius: '8px',
        cursor: 'pointer',
        fontSize: '13px',
        color: '#10b981',
        fontWeight: '600'
    },
    btnDisabled: {
        opacity: 0.5,
        cursor: 'not-allowed'
    },
    tableCard: {
        background: 'rgba(255,255,255,0.03)',
        borderRadius: '12px',
        border: '1px solid rgba(255,255,255,0.05)',
        overflow: 'hidden'
    },
    table: {
        width: '100%',
        borderCollapse: 'collapse'
    },
    tableHeader: {
        background: 'rgba(255,255,255,0.02)'
    },
    th: {
        padding: '16px 20px',
        textAlign: 'left',
        fontSize: '11px',
        fontWeight: '700',
        color: 'rgba(255,255,255,0.4)',
        textTransform: 'uppercase',
        letterSpacing: '0.5px'
    },
    tableRow: {
        borderBottom: '1px solid rgba(255,255,255,0.03)'
    },
    td: {
        padding: '16px 20px',
        fontSize: '14px',
        color: 'rgba(255,255,255,0.8)'
    },
    tenantName: {
        fontWeight: '600',
        color: '#f8fafc'
    },
    tenantId: {
        fontSize: '12px',
        color: 'rgba(255,255,255,0.4)',
        marginTop: '2px'
    },
    deleteBtn: {
        padding: '6px 12px',
        background: 'rgba(251, 113, 133, 0.1)',
        border: '1px solid rgba(251, 113, 133, 0.2)',
        borderRadius: '6px',
        cursor: 'pointer',
        fontSize: '12px',
        color: '#fb7185',
        fontWeight: '600'
    }
};
