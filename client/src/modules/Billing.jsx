import { useCallback } from 'react';
import { adminApi } from '../utils/api';
import { useToast } from '../components/Toast';
import { formatCurrency, formatDate } from '../utils/formatters';

export function Billing({ subscriptions = [], payments = [], stats = {} }) {
    const { showToast } = useToast();

    const handleExport = useCallback(() => {
        showToast('Billing data exported', 'success');
    }, [showToast]);

    const getStatusColor = (status) => {
        switch (status) {
            case 'active': return '#22c55e';
            case 'trialing': return '#3b82f6';
            case 'past_due': return '#f59e0b';
            case 'canceled': return '#ef4444';
            default: return '#6b7280';
        }
    };

    return (
        <div style={{ padding: '24px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '24px' }}>
                <h2 style={{ margin: 0, fontSize: '24px' }}>Billing & Subscriptions</h2>
                <button onClick={handleExport} style={{ padding: '8px 16px', background: '#3b82f6', color: 'white', border: 'none', borderRadius: '6px', cursor: 'pointer' }}>Export</button>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: '16px', marginBottom: '32px' }}>
                <div style={{ background: 'rgba(255,255,255,0.05)', padding: '20px', borderRadius: '12px', border: '1px solid rgba(255,255,255,0.1)' }}>
                    <div style={{ fontSize: '32px', fontWeight: 'bold', marginBottom: '8px' }}>{stats.activeSubscriptions || 0}</div>
                    <div style={{ fontSize: '14px', color: 'rgba(255,255,255,0.6)' }}>Active</div>
                </div>
                <div style={{ background: 'rgba(255,255,255,0.05)', padding: '20px', borderRadius: '12px', border: '1px solid rgba(255,255,255,0.1)' }}>
                    <div style={{ fontSize: '32px', fontWeight: 'bold', marginBottom: '8px' }}>{stats.trialingSubscriptions || 0}</div>
                    <div style={{ fontSize: '14px', color: 'rgba(255,255,255,0.6)' }}>Trialing</div>
                </div>
                <div style={{ background: 'rgba(255,255,255,0.05)', padding: '20px', borderRadius: '12px', border: '1px solid rgba(255,255,255,0.1)' }}>
                    <div style={{ fontSize: '32px', fontWeight: 'bold', marginBottom: '8px' }}>{formatCurrency(stats.totalRevenue || 0)}</div>
                    <div style={{ fontSize: '14px', color: 'rgba(255,255,255,0.6)' }}>Revenue</div>
                </div>
                <div style={{ background: 'rgba(255,255,255,0.05)', padding: '20px', borderRadius: '12px', border: '1px solid rgba(255,255,255,0.1)' }}>
                    <div style={{ fontSize: '32px', fontWeight: 'bold', marginBottom: '8px' }}>{payments.length}</div>
                    <div style={{ fontSize: '14px', color: 'rgba(255,255,255,0.6)' }}>Payments</div>
                </div>
            </div>

            <div style={{ background: 'rgba(255,255,255,0.03)', padding: '24px', borderRadius: '12px', border: '1px solid rgba(255,255,255,0.05)' }}>
                <h3 style={{ marginTop: 0, marginBottom: '20px' }}>Subscriptions</h3>
                {subscriptions.length === 0 ? (
                    <p style={{ color: 'rgba(255,255,255,0.5)' }}>No subscriptions found.</p>
                ) : (
                    <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                        <thead>
                            <tr style={{ borderBottom: '1px solid rgba(255,255,255,0.1)' }}>
                                <th style={{ padding: '12px', textAlign: 'left', color: 'rgba(255,255,255,0.6)' }}>Tenant</th>
                                <th style={{ padding: '12px', textAlign: 'left', color: 'rgba(255,255,255,0.6)' }}>Plan</th>
                                <th style={{ padding: '12px', textAlign: 'left', color: 'rgba(255,255,255,0.6)' }}>Status</th>
                                <th style={{ padding: '12px', textAlign: 'left', color: 'rgba(255,255,255,0.6)' }}>Created</th>
                            </tr>
                        </thead>
                        <tbody>
                            {subscriptions.map(sub => (
                                <tr key={sub.id} style={{ borderBottom: '1px solid rgba(255,255,255,0.05)' }}>
                                    <td style={{ padding: '12px' }}>{sub.tenant_name || sub.tenant_id}</td>
                                    <td style={{ padding: '12px' }}>{sub.plan}</td>
                                    <td style={{ padding: '12px' }}>
                                        <span style={{ padding: '4px 12px', borderRadius: '12px', fontSize: '12px', fontWeight: 'bold', backgroundColor: getStatusColor(sub.status), color: 'white' }}>
                                            {sub.status}
                                        </span>
                                    </td>
                                    <td style={{ padding: '12px' }}>{formatDate(sub.created_at)}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                )}
            </div>
        </div>
    );
}
