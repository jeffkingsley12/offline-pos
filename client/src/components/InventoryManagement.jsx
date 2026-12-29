/**
 * Inventory Management Component v2.0
 * 
 * Features:
 * - Purchase Orders
 * - Stock Transfers  
 * - Inventory Audits
 * - Product Variants
 * - Product Bundles
 * - Expiry Tracking
 */
import React, { useState, useEffect, useCallback } from 'react';
import { apiRequest } from '../utils/api';
import './InventoryManagement.css';

const InventoryManagement = () => {
    const [activeTab, setActiveTab] = useState('dashboard');
    const [loading, setLoading] = useState(false);
    const [dashboard, setDashboard] = useState(null);
    const [locations, setLocations] = useState([]);
    const [purchaseOrders, setPurchaseOrders] = useState([]);
    const [transfers, setTransfers] = useState([]);
    const [audits, setAudits] = useState([]);
    const [batches, setBatches] = useState([]);
    const [expiryAlerts, setExpiryAlerts] = useState(null);
    const [error, setError] = useState(null);

    // Form states
    const [showCreatePO, setShowCreatePO] = useState(false);
    const [showCreateTransfer, setShowCreateTransfer] = useState(false);
    const [showCreateAudit, setShowCreateAudit] = useState(false);
    const [selectedPO, setSelectedPO] = useState(null);
    const [selectedTransfer, setSelectedTransfer] = useState(null);
    const [selectedAudit, setSelectedAudit] = useState(null);

    const fetchDashboard = useCallback(async () => {
        try {
            const data = await apiRequest('/api/inventory/v2/dashboard');
            setDashboard(data);
        } catch (err) {
            console.error('Failed to fetch dashboard:', err);
        }
    }, []);

    const fetchLocations = useCallback(async () => {
        try {
            const data = await apiRequest('/api/inventory/v2/locations');
            setLocations(data);
        } catch (err) {
            console.error('Failed to fetch locations:', err);
        }
    }, []);

    const fetchPurchaseOrders = useCallback(async () => {
        try {
            const data = await apiRequest('/api/inventory/v2/purchase-orders');
            setPurchaseOrders(data);
        } catch (err) {
            console.error('Failed to fetch POs:', err);
        }
    }, []);

    const fetchTransfers = useCallback(async () => {
        try {
            const data = await apiRequest('/api/inventory/v2/stock-transfers');
            setTransfers(data);
        } catch (err) {
            console.error('Failed to fetch transfers:', err);
        }
    }, []);

    const fetchAudits = useCallback(async () => {
        try {
            const data = await apiRequest('/api/inventory/v2/audits');
            setAudits(data);
        } catch (err) {
            console.error('Failed to fetch audits:', err);
        }
    }, []);

    const fetchBatches = useCallback(async () => {
        try {
            const data = await apiRequest('/api/inventory/v2/batches');
            setBatches(data);
        } catch (err) {
            console.error('Failed to fetch batches:', err);
        }
    }, []);

    const fetchExpiryAlerts = useCallback(async () => {
        try {
            const data = await apiRequest('/api/inventory/v2/expiry-alerts');
            setExpiryAlerts(data);
        } catch (err) {
            console.error('Failed to fetch expiry alerts:', err);
        }
    }, []);

    useEffect(() => {
        fetchDashboard();
        fetchLocations();
    }, [fetchDashboard, fetchLocations]);

    useEffect(() => {
        if (activeTab === 'purchase-orders') fetchPurchaseOrders();
        if (activeTab === 'transfers') fetchTransfers();
        if (activeTab === 'audits') fetchAudits();
        if (activeTab === 'expiry') {
            fetchBatches();
            fetchExpiryAlerts();
        }
    }, [activeTab, fetchPurchaseOrders, fetchTransfers, fetchAudits, fetchBatches, fetchExpiryAlerts]);

    const handleCreateLocation = async (e) => {
        e.preventDefault();
        const formData = new FormData(e.target);
        try {
            await apiRequest('/api/inventory/v2/locations', {
                method: 'POST',
                body: JSON.stringify({
                    name: formData.get('name'),
                    type: formData.get('type'),
                    address: formData.get('address'),
                    phone: formData.get('phone')
                })
            });
            fetchLocations();
            e.target.reset();
        } catch (err) {
            setError(err.message);
        }
    };

    const handleCreatePO = async (e) => {
        e.preventDefault();
        const formData = new FormData(e.target);
        const items = JSON.parse(formData.get('items') || '[]');
        try {
            await apiRequest('/api/inventory/v2/purchase-orders', {
                method: 'POST',
                body: JSON.stringify({
                    supplier_name: formData.get('supplier_name'),
                    location_id: formData.get('location_id'),
                    notes: formData.get('notes'),
                    expected_date: formData.get('expected_date'),
                    items
                })
            });
            fetchPurchaseOrders();
            setShowCreatePO(false);
        } catch (err) {
            setError(err.message);
        }
    };

    const handleCreateTransfer = async (e) => {
        e.preventDefault();
        const formData = new FormData(e.target);
        const items = JSON.parse(formData.get('items') || '[]');
        try {
            await apiRequest('/api/inventory/v2/stock-transfers', {
                method: 'POST',
                body: JSON.stringify({
                    from_location_id: formData.get('from_location_id'),
                    to_location_id: formData.get('to_location_id'),
                    notes: formData.get('notes'),
                    items
                })
            });
            fetchTransfers();
            setShowCreateTransfer(false);
        } catch (err) {
            setError(err.message);
        }
    };

    const handleCreateAudit = async (e) => {
        e.preventDefault();
        const formData = new FormData(e.target);
        try {
            await apiRequest('/api/inventory/v2/audits', {
                method: 'POST',
                body: JSON.stringify({
                    location_id: formData.get('location_id'),
                    audit_type: formData.get('audit_type')
                })
            });
            fetchAudits();
            setShowCreateAudit(false);
        } catch (err) {
            setError(err.message);
        }
    };

    const handleSendTransfer = async (transferId) => {
        try {
            await apiRequest(`/api/inventory/v2/stock-transfers/${transferId}/send`, { method: 'POST' });
            fetchTransfers();
        } catch (err) {
            setError(err.message);
        }
    };

    const handleReceiveTransfer = async (transferId, items) => {
        try {
            await apiRequest(`/api/inventory/v2/stock-transfers/${transferId}/receive`, {
                method: 'POST',
                body: JSON.stringify({ received_items: items })
            });
            fetchTransfers();
        } catch (err) {
            setError(err.message);
        }
    };

    const getStatusBadge = (status) => {
        const classes = {
            draft: 'badge-gray',
            pending: 'badge-yellow',
            sent: 'badge-blue',
            received: 'badge-green',
            completed: 'badge-green',
            partial: 'badge-orange',
            in_progress: 'badge-blue',
            expired: 'badge-red'
        };
        return <span className={`badge ${classes[status] || 'badge-gray'}`}>{status}</span>;
    };

    return (
        <div className="inventory-management">
            <h2>📦 Inventory Management</h2>
            
            {error && (
                <div className="alert alert-error">
                    <button onClick={() => setError(null)}>×</button>
                    {error}
                </div>
            )}

            <div className="tabs">
                <button className={activeTab === 'dashboard' ? 'active' : ''} onClick={() => setActiveTab('dashboard')}>
                    📊 Dashboard
                </button>
                <button className={activeTab === 'locations' ? 'active' : ''} onClick={() => setActiveTab('locations')}>
                    📍 Locations
                </button>
                <button className={activeTab === 'purchase-orders' ? 'active' : ''} onClick={() => setActiveTab('purchase-orders')}>
                    📋 Purchase Orders
                </button>
                <button className={activeTab === 'transfers' ? 'active' : ''} onClick={() => setActiveTab('transfers')}>
                    🚚 Stock Transfers
                </button>
                <button className={activeTab === 'audits' ? 'active' : ''} onClick={() => setActiveTab('audits')}>
                    🔍 Audits
                </button>
                <button className={activeTab === 'expiry' ? 'active' : ''} onClick={() => setActiveTab('expiry')}>
                    ⏰ Expiry Alerts
                </button>
            </div>

            {/* Dashboard Tab */}
            {activeTab === 'dashboard' && dashboard && (
                <div className="dashboard-grid">
                    <div className="card card-warning">
                        <h3>⚠️ Low Stock</h3>
                        <div className="stat">{dashboard.low_stock.count}</div>
                        <p>Products below threshold</p>
                        {dashboard.low_stock.products.slice(0, 5).map(p => (
                            <div key={p.id} className="mini-item">
                                {p.name}: {p.stock} {p.selling_unit}
                            </div>
                        ))}
                    </div>
                    
                    <div className="card card-info">
                        <h3>📋 Pending POs</h3>
                        <div className="stat">{dashboard.pending_purchase_orders.count}</div>
                        <p>Value: ${dashboard.pending_purchase_orders.value?.toFixed(2) || '0.00'}</p>
                    </div>
                    
                    <div className="card card-info">
                        <h3>🚚 Pending Transfers</h3>
                        <div className="stat">{dashboard.pending_transfers.count}</div>
                    </div>
                    
                    <div className="card card-warning">
                        <h3>⏰ Expiring Soon</h3>
                        <div className="stat">{dashboard.expiry_alerts.count}</div>
                        <p>{dashboard.expiry_alerts.quantity} units</p>
                    </div>
                    
                    <div className="card card-success">
                        <h3>💰 Inventory Value</h3>
                        <div className="stat">${dashboard.valuation.total_retail_value?.toFixed(0) || '0'}</div>
                        <p>Cost: ${dashboard.valuation.total_cost?.toFixed(0) || '0'}</p>
                    </div>
                    
                    <div className="card">
                        <h3>🔍 Active Audits</h3>
                        <div className="stat">{dashboard.active_audits.count}</div>
                    </div>
                </div>
            )}

            {/* Locations Tab */}
            {activeTab === 'locations' && (
                <div className="locations-section">
                    <h3>Locations</h3>
                    <form onSubmit={handleCreateLocation} className="form-inline">
                        <input name="name" placeholder="Location name" required />
                        <select name="type">
                            <option value="store">Store</option>
                            <option value="warehouse">Warehouse</option>
                            <option value="storage">Storage</option>
                        </select>
                        <input name="address" placeholder="Address" />
                        <input name="phone" placeholder="Phone" />
                        <button type="submit" className="btn btn-primary">Add Location</button>
                    </form>
                    
                    <table className="data-table">
                        <thead>
                            <tr><th>Name</th><th>Type</th><th>Address</th><th>Status</th></tr>
                        </thead>
                        <tbody>
                            {locations.map(loc => (
                                <tr key={loc.id}>
                                    <td>{loc.name} {loc.is_default && '(Default)'}</td>
                                    <td>{loc.type}</td>
                                    <td>{loc.address || '-'}</td>
                                    <td>{loc.is_active ? 'Active' : 'Inactive'}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            )}

            {/* Purchase Orders Tab */}
            {activeTab === 'purchase-orders' && (
                <div className="po-section">
                    <div className="section-header">
                        <h3>Purchase Orders</h3>
                        <button className="btn btn-primary" onClick={() => setShowCreatePO(true)}>
                            + Create PO
                        </button>
                    </div>
                    
                    {showCreatePO && (
                        <form onSubmit={handleCreatePO} className="form-card">
                            <h4>Create Purchase Order</h4>
                            <input name="supplier_name" placeholder="Supplier name" required />
                            <select name="location_id" required>
                                <option value="">Select location...</option>
                                {locations.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}
                            </select>
                            <input name="expected_date" type="date" />
                            <textarea name="notes" placeholder="Notes" />
                            <textarea name="items" placeholder='Items JSON: [{"product_id":"...","quantity_ordered":10,"unit_price":5}]' required />
                            <div className="form-actions">
                                <button type="submit" className="btn btn-primary">Create</button>
                                <button type="button" className="btn" onClick={() => setShowCreatePO(false)}>Cancel</button>
                            </div>
                        </form>
                    )}
                    
                    <table className="data-table">
                        <thead>
                            <tr><th>ID</th><th>Supplier</th><th>Location</th><th>Status</th><th>Items</th><th>Total</th><th>Created</th></tr>
                        </thead>
                        <tbody>
                            {purchaseOrders.map(po => (
                                <tr key={po.id} onClick={() => setSelectedPO(po)} className="clickable">
                                    <td>{po.id.slice(0, 8)}...</td>
                                    <td>{po.supplier_name || '-'}</td>
                                    <td>{po.location_name || '-'}</td>
                                    <td>{getStatusBadge(po.status)}</td>
                                    <td>{po.total_items}</td>
                                    <td>${po.total_amount?.toFixed(2) || '0.00'}</td>
                                    <td>{new Date(po.created_at).toLocaleDateString()}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            )}

            {/* Transfers Tab */}
            {activeTab === 'transfers' && (
                <div className="transfers-section">
                    <div className="section-header">
                        <h3>Stock Transfers</h3>
                        <button className="btn btn-primary" onClick={() => setShowCreateTransfer(true)}>
                            + New Transfer
                        </button>
                    </div>
                    
                    {showCreateTransfer && (
                        <form onSubmit={handleCreateTransfer} className="form-card">
                            <h4>Create Stock Transfer</h4>
                            <select name="from_location_id" required>
                                <option value="">From location...</option>
                                {locations.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}
                            </select>
                            <select name="to_location_id" required>
                                <option value="">To location...</option>
                                {locations.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}
                            </select>
                            <textarea name="notes" placeholder="Notes" />
                            <textarea name="items" placeholder='Items: [{"product_id":"...","quantity":10}]' required />
                            <div className="form-actions">
                                <button type="submit" className="btn btn-primary">Create</button>
                                <button type="button" className="btn" onClick={() => setShowCreateTransfer(false)}>Cancel</button>
                            </div>
                        </form>
                    )}
                    
                    <table className="data-table">
                        <thead>
                            <tr><th>ID</th><th>From</th><th>To</th><th>Status</th><th>Items</th><th>Actions</th></tr>
                        </thead>
                        <tbody>
                            {transfers.map(t => (
                                <tr key={t.id}>
                                    <td>{t.id.slice(0, 8)}...</td>
                                    <td>{t.from_location_name}</td>
                                    <td>{t.to_location_name}</td>
                                    <td>{getStatusBadge(t.status)}</td>
                                    <td>{t.total_items} ({t.total_quantity})</td>
                                    <td>
                                        {t.status === 'pending' && (
                                            <button className="btn btn-sm btn-primary" onClick={() => handleSendTransfer(t.id)}>
                                                Send
                                            </button>
                                        )}
                                        {t.status === 'sent' && (
                                            <button className="btn btn-sm btn-success" onClick={() => handleReceiveTransfer(t.id, t.items?.map(i => ({ item_id: i.id, quantity_received: i.quantity_sent })))}>
                                                Receive
                                            </button>
                                        )}
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            )}

            {/* Audits Tab */}
            {activeTab === 'audits' && (
                <div className="audits-section">
                    <div className="section-header">
                        <h3>Inventory Audits</h3>
                        <button className="btn btn-primary" onClick={() => setShowCreateAudit(true)}>
                            + Start Audit
                        </button>
                    </div>
                    
                    {showCreateAudit && (
                        <form onSubmit={handleCreateAudit} className="form-card">
                            <h4>Start Inventory Audit</h4>
                            <select name="audit_type" required>
                                <option value="full">Full Audit</option>
                                <option value="partial">Partial Audit</option>
                            </select>
                            <select name="location_id">
                                <option value="">All locations</option>
                                {locations.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}
                            </select>
                            <div className="form-actions">
                                <button type="submit" className="btn btn-primary">Start</button>
                                <button type="button" className="btn" onClick={() => setShowCreateAudit(false)}>Cancel</button>
                            </div>
                        </form>
                    )}
                    
                    <table className="data-table">
                        <thead>
                            <tr><th>ID</th><th>Type</th><th>Location</th><th>Status</th><th>Progress</th><th>Variance</th><th>Started</th></tr>
                        </thead>
                        <tbody>
                            {audits.map(a => (
                                <tr key={a.id} onClick={() => setSelectedAudit(a)} className="clickable">
                                    <td>{a.id.slice(0, 8)}...</td>
                                    <td>{a.audit_type}</td>
                                    <td>{a.location_name || 'All'}</td>
                                    <td>{getStatusBadge(a.status)}</td>
                                    <td>{a.counted_products}/{a.total_products}</td>
                                    <td className={a.variance_value > 0 ? 'text-red' : a.variance_value < 0 ? 'text-green' : ''}>
                                        ${a.variance_value?.toFixed(2) || '0.00'}
                                    </td>
                                    <td>{new Date(a.started_at).toLocaleDateString()}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            )}

            {/* Expiry Tab */}
            {activeTab === 'expiry' && (
                <div className="expiry-section">
                    <h3>⏰ Expiry Alerts</h3>
                    {expiryAlerts && (
                        <div className="alert-summary">
                            <div className="stat-card">
                                <div className="stat-value">{expiryAlerts.alert_count}</div>
                                <div className="stat-label">Batches Expiring Soon</div>
                            </div>
                            <div className="stat-card">
                                <div className="stat-value">{expiryAlerts.products_affected}</div>
                                <div className="stat-label">Products Affected</div>
                            </div>
                        </div>
                    )}
                    
                    <h4>Batch Inventory</h4>
                    <table className="data-table">
                        <thead>
                            <tr><th>Product</th><th>Batch</th><th>Location</th><th>Remaining</th><th>Expiry Date</th><th>Status</th></tr>
                        </thead>
                        <tbody>
                            {batches.map(batch => {
                                const daysUntil = batch.expiry_date ? 
                                    Math.ceil((new Date(batch.expiry_date) - new Date()) / (1000 * 60 * 60 * 24)) : null;
                                let statusClass = '';
                                let statusText = 'OK';
                                if (daysUntil !== null) {
                                    if (daysUntil < 0) { statusClass = 'text-red'; statusText = 'Expired'; }
                                    else if (daysUntil <= 7) { statusClass = 'text-red'; statusText = `${daysUntil} days`; }
                                    else if (daysUntil <= 30) { statusClass = 'text-orange'; statusText = `${daysUntil} days`; }
                                }
                                return (
                                    <tr key={batch.id}>
                                        <td>{batch.product_name}</td>
                                        <td>{batch.batch_number || '-'}</td>
                                        <td>{batch.location_name || '-'}</td>
                                        <td>{batch.quantity_remaining}</td>
                                        <td>{batch.expiry_date ? new Date(batch.expiry_date).toLocaleDateString() : '-'}</td>
                                        <td className={statusClass}>{statusText}</td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                </div>
            )}
        </div>
    );
};

export default InventoryManagement;
