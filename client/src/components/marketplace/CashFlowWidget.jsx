/**
 * Cash Flow Widget - Financial Overview Component
 * 
 * Displays real-time Accounts Payable and Accounts Receivable summary
 * derived from the marketplace ledger integration.
 * 
 * Shows:
 * - Total money owed to suppliers (AP)
 * - Total money expected from customers (AR)
 * - Net cash flow position
 * - Upcoming payments due within 7 days
 */

import React, { useState, useEffect } from 'react';
import { ledgerStore } from '../../utils/syncEngine';

export default function CashFlowWidget() {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [expanded, setExpanded] = useState(false);

  const loadData = async () => {
    try {
      setLoading(true);
      const forecast = await ledgerStore.getCashFlowForecast();
      setData(forecast);
    } catch (err) {
      console.error('Failed to load cash flow:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
    // Refresh every 5 minutes
    const interval = setInterval(loadData, 5 * 60 * 1000);
    return () => clearInterval(interval);
  }, []);

  if (loading) {
    return (
      <div style={styles.container}>
        <div style={styles.loading}>Loading...</div>
      </div>
    );
  }

  if (!data) {
    return (
      <div style={styles.container}>
        <div style={styles.error}>Unable to load financial data</div>
      </div>
    );
  }

  const formatCurrency = (amount) => {
    if (amount === 0) return 'UGX 0';
    if (Math.abs(amount) >= 1000000) {
      return `UGX ${(amount / 1000000).toFixed(1)}M`;
    }
    if (Math.abs(amount) >= 1000) {
      return `UGX ${(amount / 1000).toFixed(0)}K`;
    }
    return `UGX ${amount.toLocaleString()}`;
  };

  const netPositive = data.net_position >= 0;

  return (
    <div style={styles.container}>
      <div style={styles.header}>
        <h3 style={styles.title}>💰 Cash Flow</h3>
        <button 
          style={styles.expandButton}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? '▼' : '▶'}
        </button>
      </div>

      {/* Main Metrics */}
      <div style={styles.metricsRow}>
        <div style={styles.metricBox}>
          <div style={{ ...styles.metricValue, color: '#DC2626' }}>
            {formatCurrency(data.total_payable)}
          </div>
          <div style={styles.metricLabel}>To Pay (AP)</div>
        </div>

        <div style={styles.netBox}>
          <div style={{
            ...styles.netValue,
            color: netPositive ? '#059669' : '#DC2626'
          }}>
            {netPositive ? '+' : ''}{formatCurrency(data.net_position)}
          </div>
          <div style={styles.netLabel}>Net Position</div>
        </div>

        <div style={styles.metricBox}>
          <div style={{ ...styles.metricValue, color: '#059669' }}>
            {formatCurrency(data.total_receivable)}
          </div>
          <div style={styles.metricLabel}>To Collect (AR)</div>
        </div>
      </div>

      {/* Expandable Details */}
      {expanded && (
        <div style={styles.details}>
          {/* Upcoming Payments */}
          {data.upcoming_payments?.length > 0 && (
            <div style={styles.section}>
              <div style={styles.sectionTitle}>🔔 Due Soon (Payables)</div>
              {data.upcoming_payments.slice(0, 3).map((entry, idx) => (
                <div key={idx} style={styles.entryRow}>
                  <span style={styles.entryName}>{entry.entity_name}</span>
                  <span style={{ ...styles.entryAmount, color: '#DC2626' }}>
                    -{formatCurrency(entry.amount)}
                  </span>
                </div>
              ))}
              {data.upcoming_payments.length > 3 && (
                <div style={styles.moreEntries}>
                  +{data.upcoming_payments.length - 3} more
                </div>
              )}
            </div>
          )}

          {/* Upcoming Collections */}
          {data.upcoming_collections?.length > 0 && (
            <div style={styles.section}>
              <div style={styles.sectionTitle}>💵 Coming In (Receivables)</div>
              {data.upcoming_collections.slice(0, 3).map((entry, idx) => (
                <div key={idx} style={styles.entryRow}>
                  <span style={styles.entryName}>{entry.entity_name}</span>
                  <span style={{ ...styles.entryAmount, color: '#059669' }}>
                    +{formatCurrency(entry.amount)}
                  </span>
                </div>
              ))}
              {data.upcoming_collections.length > 3 && (
                <div style={styles.moreEntries}>
                  +{data.upcoming_collections.length - 3} more
                </div>
              )}
            </div>
          )}

          {/* Marketplace Summary */}
          <div style={styles.section}>
            <div style={styles.sectionTitle}>📦 Marketplace Summary</div>
            <div style={styles.summaryRow}>
              <span>Active Orders (Owed):</span>
              <span>{data.upcoming_payments?.length || 0}</span>
            </div>
            <div style={styles.summaryRow}>
              <span>Active Orders (To Collect):</span>
              <span>{data.upcoming_collections?.length || 0}</span>
            </div>
          </div>
        </div>
      )}

      {/* Footer */}
      <div style={styles.footer}>
        <span style={styles.footerText}>
          Based on {data.upcoming_payments?.length + data.upcoming_collections?.length || 0} active orders
        </span>
        <button style={styles.refreshButton} onClick={loadData}>
          🔄
        </button>
      </div>
    </div>
  );
}

const styles = {
  container: {
    backgroundColor: 'white',
    border: '1px solid #E5E7EB',
    borderRadius: '12px',
    padding: '16px',
    boxShadow: '0 1px 3px rgba(0,0,0,0.1)',
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif'
  },
  header: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: '16px'
  },
  title: {
    margin: 0,
    fontSize: '16px',
    fontWeight: '600',
    color: '#111827'
  },
  expandButton: {
    background: 'none',
    border: 'none',
    fontSize: '14px',
    cursor: 'pointer',
    color: '#6B7280',
    padding: '4px'
  },
  metricsRow: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: '12px',
    marginBottom: expanded => expanded ? '16px' : '0'
  },
  metricBox: {
    flex: 1,
    textAlign: 'center',
    padding: '12px',
    backgroundColor: '#F9FAFB',
    borderRadius: '8px'
  },
  metricValue: {
    fontSize: '18px',
    fontWeight: '700'
  },
  metricLabel: {
    fontSize: '11px',
    color: '#6B7280',
    textTransform: 'uppercase',
    marginTop: '4px'
  },
  netBox: {
    flex: 1.2,
    textAlign: 'center',
    padding: '16px',
    backgroundColor: '#F0FDF4',
    borderRadius: '8px',
    border: '2px solid #10B981'
  },
  netValue: {
    fontSize: '22px',
    fontWeight: '700'
  },
  netLabel: {
    fontSize: '11px',
    color: '#059669',
    textTransform: 'uppercase',
    marginTop: '4px'
  },
  details: {
    borderTop: '1px solid #E5E7EB',
    paddingTop: '16px',
    marginTop: '16px'
  },
  section: {
    marginBottom: '16px'
  },
  sectionTitle: {
    fontSize: '12px',
    fontWeight: '600',
    color: '#374151',
    marginBottom: '8px',
    textTransform: 'uppercase'
  },
  entryRow: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    padding: '8px 0',
    borderBottom: '1px solid #F3F4F6',
    fontSize: '13px'
  },
  entryName: {
    color: '#374151',
    maxWidth: '70%',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap'
  },
  entryAmount: {
    fontWeight: '600',
    fontFamily: 'monospace'
  },
  moreEntries: {
    fontSize: '12px',
    color: '#6B7280',
    textAlign: 'center',
    padding: '8px 0',
    fontStyle: 'italic'
  },
  summaryRow: {
    display: 'flex',
    justifyContent: 'space-between',
    padding: '6px 0',
    fontSize: '13px',
    color: '#374151'
  },
  footer: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginTop: '12px',
    paddingTop: '12px',
    borderTop: '1px solid #F3F4F6'
  },
  footerText: {
    fontSize: '11px',
    color: '#9CA3AF'
  },
  refreshButton: {
    background: 'none',
    border: 'none',
    cursor: 'pointer',
    fontSize: '14px',
    padding: '4px'
  },
  loading: {
    textAlign: 'center',
    padding: '20px',
    color: '#6B7280'
  },
  error: {
    textAlign: 'center',
    padding: '20px',
    color: '#DC2626',
    fontSize: '13px'
  }
};
