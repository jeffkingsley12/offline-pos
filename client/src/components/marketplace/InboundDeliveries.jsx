/**
 * InboundDeliveries Component - Retailer Receiving Interface
 * 
 * Mobile-optimized UI for retailers to:
 * - View incoming deliveries from suppliers
 * - Verify physical receipt of goods
 * - Auto-onboard new products to POS catalog
 * - Record partial fulfillments and disputes
 * 
 * Designed for fast physical verification at point of receipt.
 */

import React, { useState, useEffect, useCallback } from 'react';
import { 
  getPendingDeliveries, 
  getDeliveryStats,
  receiveStock,
  inboundDeliveriesStore,
  ledgerStore
} from '../../utils/syncEngine';

// Status configurations
const STATUS_CONFIG = {
  'pending_delivery': { label: 'ORDERED', color: '#F59E0B', bg: '#FEF3C7' },
  'in_transit': { label: 'IN TRANSIT', color: '#3B82F6', bg: '#DBEAFE' },
  'awaiting_receipt': { label: 'ARRIVED', color: '#10B981', bg: '#D1FAE5' },
  'awaiting_receipt_partial': { label: 'PARTIAL', color: '#F59E0B', bg: '#FEF3C7' },
  'received': { label: 'RECEIVED', color: '#059669', bg: '#D1FAE5' },
  'expired': { label: 'EXPIRED', color: '#6B7280', bg: '#F3F4F6' },
  'rejected': { label: 'REJECTED', color: '#DC2626', bg: '#FEE2E2' },
  'canceled': { label: 'CANCELED', color: '#6B7280', bg: '#F3F4F6' }
};

export default function InboundDeliveries() {
  const [deliveries, setDeliveries] = useState([]);
  const [stats, setStats] = useState(null);
  const [activeTab, setActiveTab] = useState('active');
  const [selectedDelivery, setSelectedDelivery] = useState(null);
  const [receiveModalOpen, setReceiveModalOpen] = useState(false);
  const [receivedQuantities, setReceivedQuantities] = useState({});
  const [rating, setRating] = useState(0);
  const [review, setReview] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [showNewProductModal, setShowNewProductModal] = useState(false);
  const [newProducts, setNewProducts] = useState([]);

  const loadData = useCallback(async () => {
    try {
      setLoading(true);
      const [pendingData, statsData, allData] = await Promise.all([
        getPendingDeliveries(),
        getDeliveryStats(),
        inboundDeliveriesStore.getAll()
      ]);
      
      setDeliveries(allData);
      setStats(statsData);
      setError(null);
    } catch (err) {
      console.error('Failed to load deliveries:', err);
      setError('Failed to load deliveries');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadData();
    const interval = setInterval(loadData, 30000);
    return () => clearInterval(interval);
  }, [loadData]);

  // Filter deliveries by tab
  const filteredDeliveries = deliveries.filter(d => {
    if (activeTab === 'active') {
      return ['pending_delivery', 'in_transit', 'awaiting_receipt', 'awaiting_receipt_partial'].includes(d.status);
    }
    if (activeTab === 'received') {
      return d.status === 'received';
    }
    if (activeTab === 'issues') {
      return ['expired', 'rejected', 'canceled'].includes(d.status);
    }
    return true;
  });

  // Sort by arrival status first, then date
  const sortedDeliveries = filteredDeliveries.sort((a, b) => {
    const statusPriority = { 
      'awaiting_receipt': 0, 
      'awaiting_receipt_partial': 0,
      'in_transit': 1, 
      'pending_delivery': 2 
    };
    if (statusPriority[a.status] !== statusPriority[b.status]) {
      return statusPriority[a.status] - statusPriority[b.status];
    }
    return new Date(b.created_at) - new Date(a.created_at);
  });

  // Open receive modal
  const openReceiveModal = (delivery) => {
    setSelectedDelivery(delivery);
    
    // Initialize quantities with ordered amounts
    const initialQuantities = {};
    (delivery.items || []).forEach((item, idx) => {
      initialQuantities[idx] = item.quantity || item.quantity_ordered || 0;
    });
    setReceivedQuantities(initialQuantities);
    
    setRating(0);
    setReview('');
    setReceiveModalOpen(true);
  };

  // Handle receive stock
  const handleReceive = async () => {
    if (!selectedDelivery) return;

    try {
      // Build actual received items
      const actualItems = selectedDelivery.items.map((item, idx) => ({
        ...item,
        quantity_received: receivedQuantities[idx] || 0
      }));

      const result = await receiveStock(selectedDelivery.id, {
        actualItems,
        rating,
        review
      });

      // Check for auto-created products
      if (result.auto_created > 0) {
        const created = actualItems.filter((item, idx) => {
          // This is simplified - in reality we'd track which were new
          return receivedQuantities[idx] > 0;
        });
        setNewProducts(created);
        setShowNewProductModal(true);
      }

      setReceiveModalOpen(false);
      setSelectedDelivery(null);
      await loadData();
    } catch (err) {
      console.error('Receive failed:', err);
      alert('Failed to record receipt. Please try again.');
    }
  };

  // Calculate if this is a partial receipt
  const isPartialReceipt = () => {
    if (!selectedDelivery) return false;
    return selectedDelivery.items.some((item, idx) => {
      const received = receivedQuantities[idx] || 0;
      const ordered = item.quantity || item.quantity_ordered || 0;
      return received < ordered;
    });
  };

  // Render stats
  const renderStats = () => {
    if (!stats) return null;
    
    return (
      <div style={styles.statsBar}>
        <div style={styles.statItem}>
          <span style={styles.statNumber}>{stats.in_transit}</span>
          <span style={styles.statLabel}>In Transit</span>
        </div>
        <div style={styles.statItem}>
          <span style={{ ...styles.statNumber, color: '#10B981' }}>{stats.pending_receipt}</span>
          <span style={styles.statLabel}>Arrived</span>
        </div>
        <div style={styles.statItem}>
          <span style={styles.statNumber}>{stats.received}</span>
          <span style={styles.statLabel}>Received</span>
        </div>
        <div style={styles.statItem}>
          <span style={{ ...styles.statNumber, color: '#DC2626' }}>{stats.failed}</span>
          <span style={styles.statLabel}>Issues</span>
        </div>
      </div>
    );
  };

  if (loading && deliveries.length === 0) {
    return <div style={styles.container}><div style={styles.loading}>Loading deliveries...</div></div>;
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
        <h2 style={styles.title}>📥 Incoming Deliveries</h2>
      </div>

      {/* Stats */}
      {renderStats()}

      {/* Tabs */}
      <div style={styles.tabs}>
        {[
          { key: 'active', label: 'Active', count: stats?.pending_receipt + stats?.in_transit },
          { key: 'received', label: 'History', count: stats?.received },
          { key: 'issues', label: 'Issues', count: stats?.failed }
        ].map(tab => (
          <button
            key={tab.key}
            onClick={() => setActiveTab(tab.key)}
            style={{
              ...styles.tab,
              ...(activeTab === tab.key ? styles.tabActive : {})
            }}
          >
            {tab.label}
            {tab.count > 0 && <span style={styles.badge}>{tab.count}</span>}
          </button>
        ))}
      </div>

      {/* Delivery List */}
      <div style={styles.deliveryList}>
        {sortedDeliveries.length === 0 ? (
          <div style={styles.empty}>
            <div style={styles.emptyIcon}>📦</div>
            <div>No deliveries found</div>
            <div style={styles.emptySub}>New orders will appear here when suppliers dispatch</div>
          </div>
        ) : (
          sortedDeliveries.map(delivery => {
            const status = STATUS_CONFIG[delivery.status] || STATUS_CONFIG['pending_delivery'];
            const isArrived = ['awaiting_receipt', 'awaiting_receipt_partial'].includes(delivery.status);
            
            return (
              <div key={delivery.id} style={{
                ...styles.deliveryCard,
                ...(isArrived ? styles.cardHighlight : {})
              }}>
                {/* Status Badge */}
                <div style={{
                  ...styles.statusBadge,
                  backgroundColor: status.bg,
                  color: status.color
                }}>
                  {status.label}
                </div>

                {/* Supplier Info */}
                <div style={styles.supplierInfo}>
                  <div style={styles.supplierName}>{delivery.supplier_name || 'Supplier'}</div>
                  <div style={styles.orderId}>Order: {delivery.order_id}</div>
                </div>

                {/* Items Summary */}
                <div style={styles.itemsSummary}>
                  {delivery.items?.length || 0} items • UGX {(delivery.total_amount || 0).toLocaleString()}
                </div>

                {/* Expected Date */}
                {delivery.expected_delivery_date && (
                  <div style={styles.expectedDate}>
                    Expected: {new Date(delivery.expected_delivery_date).toLocaleDateString()}
                  </div>
                )}

                {/* Dispatch Notes */}
                {delivery.dispatch_notes && (
                  <div style={styles.dispatchNotes}>
                    🚚 {delivery.dispatch_notes}
                  </div>
                )}

                {/* Actions */}
                {isArrived && (
                  <button
                    style={styles.receiveButton}
                    onClick={() => openReceiveModal(delivery)}
                  >
                    ✓ Verify & Receive
                  </button>
                )}

                {delivery.status === 'received' && delivery.rating && (
                  <div style={styles.ratingDisplay}>
                    {'★'.repeat(delivery.rating)}{'☆'.repeat(5 - delivery.rating)}
                  </div>
                )}

                {delivery.fill_rate !== undefined && delivery.fill_rate < 1 && (
                  <div style={styles.partialWarning}>
                    ⚠️ Partial delivery: {Math.round(delivery.fill_rate * 100)}% received
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* Receive Modal */}
      {receiveModalOpen && selectedDelivery && (
        <div style={styles.modalOverlay}>
          <div style={styles.modal}>
            <h3 style={styles.modalTitle}>Verify Receipt</h3>
            <p style={styles.modalSubtitle}>
              from {selectedDelivery.supplier_name}
            </p>

            {/* Items Verification */}
            <div style={styles.itemsSection}>
              <div style={styles.sectionLabel}>Verify Quantities Received</div>
              {selectedDelivery.items?.map((item, idx) => (
                <div key={idx} style={styles.verifyItem}>
                  <div style={styles.itemInfo}>
                    <div style={styles.itemName}>{item.product_name || item.name}</div>
                    <div style={styles.itemOrdered}>Ordered: {item.quantity || item.quantity_ordered}</div>
                  </div>
                  <input
                    type="number"
                    min="0"
                    max={item.quantity || item.quantity_ordered}
                    value={receivedQuantities[idx] || 0}
                    onChange={(e) => setReceivedQuantities({
                      ...receivedQuantities,
                      [idx]: parseInt(e.target.value) || 0
                    })}
                    style={styles.quantityInput}
                  />
                </div>
              ))}
            </div>

            {/* Partial Warning */}
            {isPartialReceipt() && (
              <div style={styles.partialBanner}>
                ⚠️ You are recording a partial receipt. The supplier will be notified.
              </div>
            )}

            {/* Rating */}
            <div style={styles.ratingSection}>
              <div style={styles.sectionLabel}>Rate Supplier (Optional)</div>
              <div style={styles.starRow}>
                {[1, 2, 3, 4, 5].map(star => (
                  <button
                    key={star}
                    onClick={() => setRating(star)}
                    style={styles.starButton}
                  >
                    {star <= rating ? '★' : '☆'}
                  </button>
                ))}
              </div>
            </div>

            {/* Review */}
            <div style={styles.reviewSection}>
              <textarea
                placeholder="Add a review (optional)..."
                value={review}
                onChange={(e) => setReview(e.target.value)}
                style={styles.reviewInput}
                rows={2}
              />
            </div>

            {/* Actions */}
            <div style={styles.modalActions}>
              <button
                style={styles.cancelButton}
                onClick={() => setReceiveModalOpen(false)}
              >
                Cancel
              </button>
              <button
                style={styles.confirmButton}
                onClick={handleReceive}
              >
                ✓ Confirm Receipt
              </button>
            </div>
          </div>
        </div>
      )}

      {/* New Products Modal (Auto-onboarding) */}
      {showNewProductModal && newProducts.length > 0 && (
        <div style={styles.modalOverlay}>
          <div style={styles.modal}>
            <h3 style={styles.modalTitle}>🎉 New Products Added!</h3>
            <p style={styles.modalSubtitle}>
              These products have been auto-added to your catalog with suggested pricing.
            </p>

            <div style={styles.newProductsList}>
              {newProducts.map((item, idx) => (
                <div key={idx} style={styles.newProductItem}>
                  <div style={styles.newProductName}>{item.product_name || item.name}</div>
                  <div style={styles.newProductPrice}>
                    Suggested Price: UGX {Math.round((item.unit_price || 0) * 1.2).toLocaleString()}
                  </div>
                </div>
              ))}
            </div>

            <button
              style={styles.gotItButton}
              onClick={() => setShowNewProductModal(false)}
            >
              Got it! I'll review in Products
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

const styles = {
  container: {
    maxWidth: '600px',
    margin: '0 auto',
    padding: '16px',
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif'
  },
  header: {
    marginBottom: '16px'
  },
  title: {
    margin: 0,
    fontSize: '22px',
    fontWeight: '600'
  },
  statsBar: {
    display: 'flex',
    gap: '16px',
    marginBottom: '16px',
    padding: '12px',
    backgroundColor: '#F9FAFB',
    borderRadius: '8px'
  },
  statItem: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    flex: 1
  },
  statNumber: {
    fontSize: '20px',
    fontWeight: '700',
    color: '#111827'
  },
  statLabel: {
    fontSize: '11px',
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
    backgroundColor: '#E5E7EB',
    color: '#374151',
    fontSize: '11px',
    padding: '2px 6px',
    borderRadius: '10px',
    fontWeight: '600'
  },
  deliveryList: {
    display: 'flex',
    flexDirection: 'column',
    gap: '12px'
  },
  deliveryCard: {
    backgroundColor: 'white',
    border: '1px solid #E5E7EB',
    borderRadius: '12px',
    padding: '16px',
    boxShadow: '0 1px 3px rgba(0,0,0,0.1)'
  },
  cardHighlight: {
    border: '2px solid #10B981',
    boxShadow: '0 4px 12px rgba(16,185,129,0.15)'
  },
  statusBadge: {
    display: 'inline-block',
    padding: '4px 10px',
    borderRadius: '6px',
    fontSize: '11px',
    fontWeight: '700',
    marginBottom: '12px'
  },
  supplierInfo: {
    marginBottom: '8px'
  },
  supplierName: {
    fontSize: '16px',
    fontWeight: '600',
    color: '#111827'
  },
  orderId: {
    fontSize: '12px',
    color: '#6B7280'
  },
  itemsSummary: {
    fontSize: '14px',
    color: '#374151',
    marginBottom: '8px'
  },
  expectedDate: {
    fontSize: '12px',
    color: '#6B7280',
    marginBottom: '8px'
  },
  dispatchNotes: {
    fontSize: '13px',
    color: '#3B82F6',
    marginBottom: '12px',
    padding: '8px',
    backgroundColor: '#EFF6FF',
    borderRadius: '6px'
  },
  receiveButton: {
    width: '100%',
    padding: '12px',
    backgroundColor: '#10B981',
    color: 'white',
    border: 'none',
    borderRadius: '8px',
    fontSize: '14px',
    fontWeight: '600',
    cursor: 'pointer'
  },
  ratingDisplay: {
    fontSize: '16px',
    color: '#F59E0B'
  },
  partialWarning: {
    marginTop: '8px',
    padding: '8px',
    backgroundColor: '#FEF3C7',
    color: '#92400E',
    fontSize: '12px',
    borderRadius: '6px'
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
  emptyIcon: {
    fontSize: '48px',
    marginBottom: '12px'
  },
  emptySub: {
    fontSize: '14px',
    marginTop: '8px'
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
    zIndex: 1000,
    padding: '16px'
  },
  modal: {
    backgroundColor: 'white',
    padding: '24px',
    borderRadius: '12px',
    width: '100%',
    maxWidth: '450px',
    maxHeight: '90vh',
    overflow: 'auto'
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
  itemsSection: {
    marginBottom: '20px'
  },
  sectionLabel: {
    fontSize: '13px',
    fontWeight: '600',
    color: '#374151',
    marginBottom: '12px',
    textTransform: 'uppercase'
  },
  verifyItem: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    padding: '12px 0',
    borderBottom: '1px solid #F3F4F6'
  },
  itemInfo: {
    flex: 1
  },
  itemName: {
    fontSize: '14px',
    fontWeight: '500'
  },
  itemOrdered: {
    fontSize: '12px',
    color: '#6B7280'
  },
  quantityInput: {
    width: '70px',
    padding: '8px',
    border: '1px solid #E5E7EB',
    borderRadius: '6px',
    textAlign: 'center',
    fontSize: '16px',
    fontWeight: '600'
  },
  partialBanner: {
    backgroundColor: '#FEF3C7',
    color: '#92400E',
    padding: '12px',
    borderRadius: '6px',
    fontSize: '13px',
    marginBottom: '20px'
  },
  ratingSection: {
    marginBottom: '20px'
  },
  starRow: {
    display: 'flex',
    gap: '8px'
  },
  starButton: {
    fontSize: '28px',
    background: 'none',
    border: 'none',
    cursor: 'pointer',
    color: '#F59E0B',
    padding: '0'
  },
  reviewSection: {
    marginBottom: '20px'
  },
  reviewInput: {
    width: '100%',
    padding: '10px',
    border: '1px solid #E5E7EB',
    borderRadius: '6px',
    fontSize: '14px',
    boxSizing: 'border-box',
    resize: 'vertical'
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
    backgroundColor: '#10B981',
    color: 'white',
    border: 'none',
    borderRadius: '6px',
    cursor: 'pointer',
    fontSize: '14px',
    fontWeight: '600'
  },
  newProductsList: {
    marginBottom: '20px'
  },
  newProductItem: {
    padding: '12px',
    backgroundColor: '#F0FDF4',
    borderRadius: '6px',
    marginBottom: '8px'
  },
  newProductName: {
    fontSize: '14px',
    fontWeight: '600',
    color: '#065F46'
  },
  newProductPrice: {
    fontSize: '13px',
    color: '#059669',
    marginTop: '4px'
  },
  gotItButton: {
    width: '100%',
    padding: '12px',
    backgroundColor: '#3B82F6',
    color: 'white',
    border: 'none',
    borderRadius: '8px',
    fontSize: '14px',
    fontWeight: '600',
    cursor: 'pointer'
  }
};
