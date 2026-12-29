/**
 * PickList Component - Supplier Warehouse Interface
 * 
 * Tablet-optimized UI for warehouse staff to:
 * - View orders ready to pack (sorted by priority/due date)
 * - Check off items during packing
 * - Dispatch orders with driver tracking
 * 
 * Designed for speed and error-prevention on warehouse floor.
 */

import React, { useState, useEffect, useCallback } from 'react';
import { 
  getPickList, 
  getFulfillmentStats, 
  dispatchDelivery,
  outboundDeliveriesStore 
} from '../../utils/syncEngine';

// Status badge colors
const STATUS_COLORS = {
  'to_pack': { bg: '#FEF3C7', text: '#92400E', label: 'TO PACK' },
  'packed': { bg: '#DBEAFE', text: '#1E40AF', label: 'PACKED' },
  'in_transit': { bg: '#E0E7FF', text: '#3730A3', label: 'IN TRANSIT' },
  'delivered': { bg: '#D1FAE5', text: '#065F46', label: 'DELIVERED' }
};

// Priority indicators
const PRIORITY_CONFIG = {
  'high': { color: '#DC2626', label: 'HIGH', icon: '🔥' },
  'medium': { color: '#F59E0B', label: 'MED', icon: '⚡' },
  'low': { color: '#6B7280', label: 'LOW', icon: '•' }
};

export default function PickList() {
  const [orders, setOrders] = useState([]);
  const [stats, setStats] = useState(null);
  const [activeTab, setActiveTab] = useState('to_pack');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedOrder, setSelectedOrder] = useState(null);
  const [dispatchModalOpen, setDispatchModalOpen] = useState(false);
  const [driverInfo, setDriverInfo] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [isDispatching, setIsDispatching] = useState(false);

  // Load pick list data
  const loadData = useCallback(async () => {
    try {
      setLoading(true);
      const [pickListData, statsData] = await Promise.all([
        getPickList(),
        getFulfillmentStats()
      ]);
      
      // Get all outbound deliveries for filtering by tab
      const allDeliveries = await outboundDeliveriesStore.getAll();
      setOrders(allDeliveries);
      setStats(statsData);
      setError(null);
    } catch (err) {
      console.error('Failed to load pick list:', err);
      setError('Failed to load orders. Please retry.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadData();
    
    // Refresh every 30 seconds
    const interval = setInterval(loadData, 30000);
    return () => clearInterval(interval);
  }, [loadData]);

  // Filter orders by tab and search
  const filteredOrders = orders.filter(order => {
    const matchesTab = activeTab === 'all' || order.status === activeTab;
    const matchesSearch = 
      !searchQuery || 
      order.order_id?.toLowerCase().includes(searchQuery.toLowerCase()) ||
      order.retailer_name?.toLowerCase().includes(searchQuery.toLowerCase());
    return matchesTab && matchesSearch;
  });

  // Sort: High priority first, then by due date
  const sortedOrders = filteredOrders.sort((a, b) => {
    const priorityOrder = { high: 0, medium: 1, low: 2 };
    if (a.priority !== b.priority) {
      return priorityOrder[a.priority] - priorityOrder[b.priority];
    }
    return new Date(a.due_date || 0) - new Date(b.due_date || 0);
  });

  // Calculate SLA time remaining
  const getSLA = (dueDate) => {
    if (!dueDate) return null;
    const hours = Math.ceil((new Date(dueDate) - new Date()) / (1000 * 60 * 60));
    if (hours < 0) return { text: 'OVERDUE', urgent: true };
    if (hours < 4) return { text: `${hours}h left`, urgent: true };
    if (hours < 24) return { text: `${hours}h left`, urgent: false };
    return { text: `${Math.ceil(hours / 24)}d left`, urgent: false };
  };

  // Toggle item verification
  const toggleItemVerified = async (orderId, itemIndex) => {
    const order = orders.find(o => o.id === orderId);
    if (!order) return;

    const updatedItems = order.items.map((item, idx) => 
      idx === itemIndex ? { ...item, verified: !item.verified } : item
    );

    // Check if all items verified
    const allVerified = updatedItems.every(i => i.verified);
    const newStatus = allVerified ? 'packed' : 'to_pack';

    await outboundDeliveriesStore.save({
      ...order,
      items: updatedItems,
      status: newStatus
    });

    // Refresh local state
    setOrders(orders.map(o => o.id === orderId ? { ...o, items: updatedItems, status: newStatus } : o));
  };

  // Handle dispatch
  const handleDispatch = async () => {
    if (!selectedOrder || isDispatching) return;
    
    if (selectedOrder.status !== 'packed') {
      alert('Please verify all items before dispatching.');
      return;
    }

    setIsDispatching(true);
    try {
      await dispatchDelivery(selectedOrder.id, {
        trackingNumber: driverInfo || undefined,
        actualItems: selectedOrder.items
      });
      
      setDispatchModalOpen(false);
      setDriverInfo('');
      setSelectedOrder(null);
      await loadData(); // Refresh
    } catch (err) {
      console.error('Dispatch failed:', err);
      alert('Failed to dispatch. Please check your connection and retry.');
    } finally {
      setIsDispatching(false);
    }
  };

  // Render stats bar
  const renderStats = () => {
    if (!stats) return null;
    
    return (
      <div style={styles.statsBar}>
        <div style={styles.statItem}>
          <span style={styles.statNumber}>{stats.to_pack}</span>
          <span style={styles.statLabel}>To Pack</span>
        </div>
        <div style={styles.statItem}>
          <span style={styles.statNumber}>{stats.to_dispatch}</span>
          <span style={styles.statLabel}>Ready</span>
        </div>
        <div style={styles.statItem}>
          <span style={styles.statNumber}>{stats.in_transit}</span>
          <span style={styles.statLabel}>In Transit</span>
        </div>
        <div style={styles.statItem}>
          <span style={styles.statNumber}>{stats.high_priority}</span>
          <span style={{ ...styles.statLabel, color: '#DC2626' }}>🔥 High Priority</span>
        </div>
      </div>
    );
  };

  if (loading && orders.length === 0) {
    return <div style={styles.container}><div style={styles.loading}>Loading orders...</div></div>;
  }

  if (error) {
    return (
      <div style={styles.container}>
        <div style={styles.error}>{error}</div>
        <button style={styles.retryButton} onClick={loadData}>Retry</button>
      </div>
    );
  }

  return (
    <div style={styles.container}>
      {/* Header */}
      <div style={styles.header}>
        <h2 style={styles.title}>📦 Pick List</h2>
        <input
          type="text"
          placeholder="Search by Order ID or Retailer..."
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          style={styles.searchInput}
        />
      </div>

      {/* Stats */}
      {renderStats()}

      {/* Tabs */}
      <div style={styles.tabs}>
        {['to_pack', 'packed', 'in_transit', 'delivered'].map(tab => (
          <button
            key={tab}
            onClick={() => setActiveTab(tab)}
            style={{
              ...styles.tab,
              ...(activeTab === tab ? styles.tabActive : {})
            }}
          >
            {STATUS_COLORS[tab]?.label || tab.toUpperCase()}
            {tab === 'to_pack' && stats?.to_pack > 0 && (
              <span style={styles.badge}>{stats.to_pack}</span>
            )}
          </button>
        ))}
      </div>

      {/* Order List */}
      <div style={styles.orderList}>
        {sortedOrders.length === 0 ? (
          <div style={styles.empty}>No orders found</div>
        ) : (
          sortedOrders.map(order => {
            const sla = getSLA(order.due_date);
            const statusConfig = STATUS_COLORS[order.status];
            const priorityConfig = PRIORITY_CONFIG[order.priority] || PRIORITY_CONFIG.medium;
            
            return (
              <div key={order.id} style={styles.orderCard}>
                {/* Card Header */}
                <div style={styles.cardHeader}>
                  <div style={styles.headerLeft}>
                    <span style={{
                      ...styles.statusBadge,
                      backgroundColor: statusConfig.bg,
                      color: statusConfig.text
                    }}>
                      {statusConfig.label}
                    </span>
                    <span style={{ ...styles.priority, color: priorityConfig.color }}>
                      {priorityConfig.icon} {priorityConfig.label}
                    </span>
                  </div>
                  {sla && (
                    <span style={{
                      ...styles.sla,
                      color: sla.urgent ? '#DC2626' : '#6B7280'
                    }}>
                      {sla.urgent ? '🔥 ' : ''}{sla.text}
                    </span>
                  )}
                </div>

                {/* Retailer Info */}
                <div style={styles.retailerInfo}>
                  <div style={styles.retailerName}>{order.retailer_name || 'Unknown Retailer'}</div>
                  <div style={styles.orderId}>Order: {order.order_id}</div>
                </div>

                {/* Items Checklist */}
                <div style={styles.itemsList}>
                  {(order.items || []).map((item, idx) => (
                    <div key={idx} style={styles.itemRow}>
                      <label style={styles.itemLabel}>
                        <input
                          type="checkbox"
                          checked={item.verified || false}
                          onChange={() => toggleItemVerified(order.id, idx)}
                          disabled={order.status === 'in_transit' || order.status === 'delivered'}
                          style={styles.checkbox}
                        />
                        <span style={item.verified ? styles.itemVerified : {}}>
                          {item.quantity}x {item.product_name || item.name}
                        </span>
                      </label>
                      {/* Stock warning if local inventory low */}
                      {item.stock_at_acceptance !== undefined && item.stock_at_acceptance < item.quantity && (
                        <span style={styles.stockWarning}>⚠️ Low Stock</span>
                      )}
                    </div>
                  ))}
                </div>

                {/* Total */}
                <div style={styles.orderTotal}>
                  Total: UGX {(order.total_amount || 0).toLocaleString()}
                </div>

                {/* Actions */}
                {order.status === 'packed' && (
                  <button
                    style={styles.dispatchButton}
                    onClick={() => {
                      setSelectedOrder(order);
                      setDispatchModalOpen(true);
                    }}
                  >
                    🚚 Dispatch Truck
                  </button>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* Dispatch Modal */}
      {dispatchModalOpen && selectedOrder && (
        <div style={styles.modalOverlay}>
          <div style={styles.modal}>
            <h3 style={styles.modalTitle}>Confirm Dispatch</h3>
            <p style={styles.modalSubtitle}>
              Order {selectedOrder.order_id} to {selectedOrder.retailer_name}
            </p>
            
            <div style={styles.formGroup}>
              <label style={styles.label}>Driver / Vehicle Info (Optional)</label>
              <input
                type="text"
                placeholder="e.g., Sam - UBL 123X"
                value={driverInfo}
                onChange={(e) => setDriverInfo(e.target.value)}
                style={styles.input}
              />
            </div>

            <div style={styles.modalActions}>
              <button
                style={styles.cancelButton}
                onClick={() => {
                  setDispatchModalOpen(false);
                  setDriverInfo('');
                  setSelectedOrder(null);
                }}
              >
                Cancel
              </button>
              <button
                style={{
                  ...styles.confirmButton,
                  opacity: isDispatching ? 0.6 : 1,
                  cursor: isDispatching ? 'not-allowed' : 'pointer'
                }}
                onClick={handleDispatch}
                disabled={isDispatching}
              >
                {isDispatching ? 'Dispatching...' : 'Confirm Dispatch'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// Styles
const styles = {
  container: {
    maxWidth: '800px',
    margin: '0 auto',
    padding: '16px',
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif'
  },
  header: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: '16px',
    flexWrap: 'wrap',
    gap: '12px'
  },
  title: {
    margin: 0,
    fontSize: '24px',
    fontWeight: '600'
  },
  searchInput: {
    padding: '10px 14px',
    border: '1px solid #E5E7EB',
    borderRadius: '8px',
    fontSize: '14px',
    minWidth: '250px',
    outline: 'none'
  },
  statsBar: {
    display: 'flex',
    gap: '20px',
    marginBottom: '16px',
    padding: '12px 16px',
    backgroundColor: '#F9FAFB',
    borderRadius: '8px'
  },
  statItem: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center'
  },
  statNumber: {
    fontSize: '24px',
    fontWeight: '700',
    color: '#111827'
  },
  statLabel: {
    fontSize: '12px',
    color: '#6B7280',
    textTransform: 'uppercase'
  },
  tabs: {
    display: 'flex',
    gap: '8px',
    marginBottom: '16px',
    borderBottom: '2px solid #E5E7EB',
    paddingBottom: '8px'
  },
  tab: {
    padding: '8px 16px',
    border: 'none',
    backgroundColor: 'transparent',
    cursor: 'pointer',
    fontSize: '14px',
    fontWeight: '500',
    color: '#6B7280',
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    gap: '6px'
  },
  tabActive: {
    color: '#111827',
    borderBottom: '2px solid #3B82F6',
    marginBottom: '-10px'
  },
  badge: {
    backgroundColor: '#EF4444',
    color: 'white',
    fontSize: '11px',
    padding: '2px 6px',
    borderRadius: '10px',
    fontWeight: '600'
  },
  orderList: {
    display: 'flex',
    flexDirection: 'column',
    gap: '12px'
  },
  orderCard: {
    backgroundColor: 'white',
    border: '1px solid #E5E7EB',
    borderRadius: '12px',
    padding: '16px',
    boxShadow: '0 1px 3px rgba(0,0,0,0.1)'
  },
  cardHeader: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: '12px'
  },
  headerLeft: {
    display: 'flex',
    gap: '8px',
    alignItems: 'center'
  },
  statusBadge: {
    padding: '4px 10px',
    borderRadius: '6px',
    fontSize: '11px',
    fontWeight: '700',
    textTransform: 'uppercase'
  },
  priority: {
    fontSize: '12px',
    fontWeight: '600'
  },
  sla: {
    fontSize: '12px',
    fontWeight: '500'
  },
  retailerInfo: {
    marginBottom: '12px',
    paddingBottom: '12px',
    borderBottom: '1px solid #F3F4F6'
  },
  retailerName: {
    fontSize: '16px',
    fontWeight: '600',
    color: '#111827'
  },
  orderId: {
    fontSize: '12px',
    color: '#6B7280',
    marginTop: '2px'
  },
  itemsList: {
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
    marginBottom: '12px'
  },
  itemRow: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center'
  },
  itemLabel: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    cursor: 'pointer',
    fontSize: '14px'
  },
  checkbox: {
    width: '18px',
    height: '18px',
    cursor: 'pointer'
  },
  itemVerified: {
    textDecoration: 'line-through',
    color: '#9CA3AF'
  },
  stockWarning: {
    fontSize: '11px',
    color: '#DC2626',
    fontWeight: '500'
  },
  orderTotal: {
    fontSize: '14px',
    fontWeight: '600',
    color: '#111827',
    marginBottom: '12px'
  },
  dispatchButton: {
    width: '100%',
    padding: '12px',
    backgroundColor: '#3B82F6',
    color: 'white',
    border: 'none',
    borderRadius: '8px',
    fontSize: '14px',
    fontWeight: '600',
    cursor: 'pointer'
  },
  loading: {
    textAlign: 'center',
    padding: '40px',
    color: '#6B7280'
  },
  error: {
    textAlign: 'center',
    padding: '20px',
    color: '#DC2626'
  },
  retryButton: {
    marginTop: '12px',
    padding: '10px 20px',
    backgroundColor: '#3B82F6',
    color: 'white',
    border: 'none',
    borderRadius: '6px',
    cursor: 'pointer'
  },
  empty: {
    textAlign: 'center',
    padding: '40px',
    color: '#9CA3AF'
  },
  modalOverlay: {
    position: 'fixed',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: 'rgba(0,0,0,0.5)',
    display: 'flex',
    justifyContent: 'center',
    alignItems: 'center',
    zIndex: 1000
  },
  modal: {
    backgroundColor: 'white',
    padding: '24px',
    borderRadius: '12px',
    width: '90%',
    maxWidth: '400px'
  },
  modalTitle: {
    margin: '0 0 8px 0',
    fontSize: '18px',
    fontWeight: '600'
  },
  modalSubtitle: {
    margin: '0 0 20px 0',
    fontSize: '14px',
    color: '#6B7280'
  },
  formGroup: {
    marginBottom: '20px'
  },
  label: {
    display: 'block',
    fontSize: '14px',
    fontWeight: '500',
    marginBottom: '6px',
    color: '#374151'
  },
  input: {
    width: '100%',
    padding: '10px 12px',
    border: '1px solid #E5E7EB',
    borderRadius: '6px',
    fontSize: '14px',
    boxSizing: 'border-box'
  },
  modalActions: {
    display: 'flex',
    gap: '12px',
    justifyContent: 'flex-end'
  },
  cancelButton: {
    padding: '10px 20px',
    backgroundColor: '#F3F4F6',
    color: '#374151',
    border: 'none',
    borderRadius: '6px',
    cursor: 'pointer',
    fontSize: '14px'
  },
  confirmButton: {
    padding: '10px 20px',
    backgroundColor: '#3B82F6',
    color: 'white',
    border: 'none',
    borderRadius: '6px',
    cursor: 'pointer',
    fontSize: '14px',
    fontWeight: '600'
  }
};
