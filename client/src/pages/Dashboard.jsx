import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { List } from 'react-window';
import { useAuth } from '../hooks/useAuth';
import { productStore, saleStore, customerStore, paymentStore, settingsStore } from '../utils/idb';
import { getSyncEngine, createSale, saveProduct, deleteProduct, initSync, stopSync, saveCustomer, savePayment, saveSettings, forceResyncSales } from '../utils/syncEngine.jsx';
import SyncStatus from '../components/SyncStatus';
import BarcodeScanner from '../components/BarcodeScanner';
import Analytics from '../components/Analytics.jsx';
import InventoryManagement from '../components/InventoryManagement.jsx';
import AdvancedFeatures from '../components/AdvancedFeatures.jsx';
import { analyticsApi, authApi, mobileMoneyApi } from '../utils/api';
import { useToast } from '../components/Toast';
import Receipt from '../components/Receipt';
import CashShiftModal from '../components/CashShiftModal';
import useBarcodeScanner from '../hooks/useBarcodeScanner';
import { convertToCSV, downloadCSV } from '../utils/exportUtils';
import './Dashboard.css';

export default function Dashboard() {
    const { user, logout, isAuthenticated } = useAuth();
    const { showToast } = useToast();
    const [activeTab, setActiveTab] = useState('pos');
    const [lowStockCount, setLowStockCount] = useState(0);
    const [lastSale, setLastSale] = useState(null);
    const [showShiftModal, setShowShiftModal] = useState(false);
    const [showReceiptModal, setShowReceiptModal] = useState(false);
    const resyncDone = useRef(true);

    const [currency, setCurrency] = useState(user?.currency || '$');

    const loadSettings = useCallback(async () => {
        try {
            const symbol = await settingsStore.getByKey('currency_symbol');
            if (symbol) {
                setCurrency(symbol.value);
            }
        } catch (err) {
            console.error('Failed to load settings:', err);
        }
    }, []);

    const checkLowStock = useCallback(async () => {
        try {
            const alerts = await analyticsApi.lowStock();
            setLowStockCount(alerts.length);
        } catch (err) {
            console.error('Failed to check low stock:', err);
        }
    }, []);

    useEffect(() => {
        // Initialize dashboard state - but only if authenticated
        // This prevents race conditions where sync or API calls start before token is in localStorage
        if (isAuthenticated && user) {
            const startDashboard = async () => {
                try {
                    // Ensure database is initialized before sync
                    await (await import('../utils/idb')).initOfflineDB();

                    // Use singleton pattern - only initialize once
                    const engine = getSyncEngine();
                    await engine.init();

                    // FIX: Don't call forceResyncSales on mount - it causes duplicate sales on refresh
                    // The sync engine handles pending changes automatically during normal sync cycles
                    // forceResyncSales should only be called manually when needed (e.g., after data recovery)

                    await loadSettings();
                    // Note: Analytics component handles low stock checks, no need to duplicate here
                } catch (err) {
                    console.error('Dashboard Init Error:', err);
                }
            };

            startDashboard();
        }

        // Service Worker Update Listener
        const handleSWUpdate = (e) => {
            const registration = e.detail;
            showToast('New version available!', 'info', {
                label: 'Update',
                onClick: () => {
                    if (registration.waiting) {
                        registration.waiting.postMessage({ type: 'SKIP_WAITING' });
                    }
                }
            });
        };
        window.addEventListener('swUpdated', handleSWUpdate);

        // Inventory Discrepancy Listener
        const handleInventoryAlert = (e) => {
            if (e.detail.type === 'negative') {
                showToast(`Negative stock detected for ${e.detail.items.length} items. Please reconcile inventory.`, 'error');
            }
        };
        window.addEventListener('inventoryAlert', handleInventoryAlert);

        // Sync Rejection Listener (e.g., insufficient stock)
        const handleSyncRejected = (e) => {
            const { type, message } = e.detail;
            showToast(message, 'error', {
                label: 'Sync Inventory',
                onClick: () => {
                    // Trigger a sync to reconcile inventory
                    const engine = getSyncEngine();
                    engine.sync({ priority: 'high' });
                }
            });
        };
        window.addEventListener('syncRejected', handleSyncRejected);

        return () => {
            // Cleanup on unmount
            if (isAuthenticated && user) {
                stopSync();
            }
            window.removeEventListener('swUpdated', handleSWUpdate);
            window.removeEventListener('inventoryAlert', handleInventoryAlert);
            window.removeEventListener('syncRejected', handleSyncRejected);
        };
    }, [showToast, isAuthenticated, user, logout, loadSettings]);

    return (
        <div className="dashboard-container">
            <aside className="sidebar">
                <div className="sidebar-logo">
                    <span>⚡</span> POS PRO
                </div>

                <nav className="nav-links">
                    <div
                        className={`nav-item ${activeTab === 'pos' ? 'active' : ''}`}
                        onClick={() => setActiveTab('pos')}
                    >
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="9" cy="21" r="1" /><circle cx="20" cy="21" r="1" /><path d="M1 1h4l2.68 13.39a2 2 0 0 0 2 1.61h9.72a2 2 0 0 0 2-1.61L23 6H6" /></svg>
                        Terminal
                    </div>
                    <div
                        className={`nav-item ${activeTab === 'products' ? 'active' : ''}`}
                        onClick={() => setActiveTab('products')}
                        style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}
                    >
                        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z" /><path d="m3.3 7 8.7 5 8.7-5" /><path d="M12 22V12" /></svg>
                            Inventory
                        </div>
                        {lowStockCount > 0 && (
                            <span style={{
                                background: '#fb7185',
                                color: 'white',
                                fontSize: '10px',
                                fontWeight: '800',
                                padding: '2px 6px',
                                borderRadius: '10px',
                                boxShadow: '0 2px 10px rgba(251, 113, 133, 0.4)'
                            }}>
                                {lowStockCount}
                            </span>
                        )}
                    </div>
                    <div
                        className={`nav-item ${activeTab === 'sales' ? 'active' : ''}`}
                        onClick={() => setActiveTab('sales')}
                    >
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z" /><polyline points="14 2 14 8 20 8" /><line x1="16" y1="13" x2="8" y2="13" /><line x1="16" y1="17" x2="8" y2="17" /><line x1="10" y1="9" x2="8" y2="9" /></svg>
                        Transactions
                    </div>
                    <div
                        className={`nav-item ${activeTab === 'customers' ? 'active' : ''}`}
                        onClick={() => setActiveTab('customers')}
                    >
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /><path d="M23 21v-2a4 4 0 0 0-3-3.87" /><path d="M16 3.13a4 4 0 0 1 0 7.75" /></svg>
                        Customers
                    </div>
                    {(user?.role === 'owner' || user?.role === 'manager') && (
                        <>
                            <div
                                className={`nav-item ${activeTab === 'analytics' ? 'active' : ''}`}
                                onClick={() => setActiveTab('analytics')}
                            >
                                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><line x1="18" y1="20" x2="18" y2="10" /><line x1="12" y1="20" x2="12" y2="4" /><line x1="6" y1="20" x2="6" y2="14" /></svg>
                                Analytics
                            </div>
                            <div
                                className={`nav-item ${activeTab === 'inventory' ? 'active' : ''}`}
                                onClick={() => setActiveTab('inventory')}
                            >
                                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z" /><polyline points="3.27 6.96 12 12.01 20.73 6.96" /><line x1="12" y1="22.08" x2="12" y2="12" /></svg>
                                Inventory
                            </div>
                            <div
                                className={`nav-item ${activeTab === 'features' ? 'active' : ''}`}
                                onClick={() => setActiveTab('features')}
                            >
                                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" /></svg>
                                Features
                            </div>
                            <div
                                className={`nav-item ${activeTab === 'staff' ? 'active' : ''}`}
                                onClick={() => setActiveTab('staff')}
                            >
                                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /><path d="M23 21v-2a4 4 0 0 0-3-3.87" /><path d="M16 3.13a4 4 0 0 1 0 7.75" /></svg>
                                Staff Management
                            </div>
                            <div
                                className={`nav-item ${activeTab === 'settings' ? 'active' : ''}`}
                                onClick={() => setActiveTab('settings')}
                            >
                                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1 -2.83 0l-.06-.06a1.65 1.65 0 0 0 -1.82-.33 1.65 1.65 0 0 0 -1 1.51V21a2 2 0 0 1 -2 2 2 2 0 0 1 -2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0 -1.82.33l-.06.06a2 2 0 0 1 -2.83 0 2 2 0 0 1 0 -2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0 -1.51-1H3a2 2 0 0 1 -2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0 -.33-1.82l-.06-.06a2 2 0 0 1 0 -2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0 -.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1 -2 2h-.09a1.65 1.65 0 0 0 -1.51 1z" /></svg>
                                Settings
                            </div>
                        </>
                    )}
                </nav>

                <div style={{ marginTop: 'auto', paddingTop: '20px', borderTop: '1px solid rgba(255,255,255,0.05)' }}>
                    <button onClick={logout} className="nav-item" style={{ width: '100%', border: 'none', background: 'transparent' }}>
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" /><polyline points="16 17 21 12 16 7" /><line x1="21" y1="12" x2="9" y2="12" /></svg>
                        Logout
                    </button>
                </div>
            </aside>

            <main className="main-content">
                <header className="top-bar">
                    <div>
                        <h2 style={{ fontSize: '24px', fontWeight: '800' }}>{user?.businessName || 'Your Business'}</h2>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', color: 'var(--text-secondary)', fontSize: '14px' }}>
                            <div style={{ width: '8px', height: '8px', borderRadius: '50%', background: '#10b981' }}></div>
                            Terminal Active
                            {user?.location && (
                                <>
                                    <span style={{ margin: '0 4px' }}>•</span>
                                    <span title="Shop Location">📍 {user.location}</span>
                                </>
                            )}
                        </div>
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: '16px' }}>
                        <button
                            type="button"
                            onClick={() => setShowShiftModal(true)}
                            className="btn-secondary"
                            style={{ padding: '8px 14px', display: 'flex', alignItems: 'center', gap: '6px', fontSize: '13px', borderRadius: '10px' }}
                            title="Register Shifts & Cash Drawer"
                        >
                            <span>💵</span> Register Shift
                        </button>
                        <SyncStatus />
                        <div className="user-profile">
                            <div className="avatar">
                                {user?.email?.charAt(0).toUpperCase() || 'U'}
                            </div>
                            <div style={{ textAlign: 'left' }}>
                                <div style={{ fontSize: '14px', fontWeight: '700' }}>{user?.email?.split('@')[0]}</div>
                                <div style={{ fontSize: '12px', color: 'var(--text-secondary)', textTransform: 'capitalize' }}>{user?.role || 'Operator'}</div>
                            </div>
                        </div>
                    </div>
                </header>
                {activeTab === 'pos' && <POSView currency={currency} user={user} setLastSale={setLastSale} setShowReceiptModal={setShowReceiptModal} />}
                {activeTab === 'products' && <ProductsView currency={currency} user={user} />}
                {activeTab === 'sales' && <SalesView currency={currency} user={user} />}
                {activeTab === 'customers' && <CustomersView currency={currency} user={user} />}
                {activeTab === 'analytics' && <Analytics currency={currency} user={user} />}
                {activeTab === 'inventory' && <InventoryManagement />}
                {activeTab === 'features' && <AdvancedFeatures />}
                {activeTab === 'staff' && <StaffView user={user} />}
                {activeTab === 'settings' && <SettingsView currency={currency} setCurrency={setCurrency} user={user} />}
                
                {/* Cash Shift Management Modal */}
                <CashShiftModal
                    isOpen={showShiftModal}
                    onClose={() => setShowShiftModal(false)}
                    currency={currency}
                />

                {/* Receipt Component (Supports ESC/POS Direct Print, Drawer Kick & Browser Print) */}
                {lastSale && (
                    <Receipt 
                        sale={lastSale} 
                        businessName={user?.businessName || 'POS PRO'} 
                        currency={currency}
                        isModal={showReceiptModal}
                        onClose={() => {
                            setShowReceiptModal(false);
                            setLastSale(null);
                        }}
                    />
                )}
            </main>
        </div>
    );
}

// POS View Component
function POSView({ currency, user, setLastSale, setShowReceiptModal }) {
    const [products, setProducts] = useState([]);
    const [cart, setCart] = useState([]);
    const [loading, setLoading] = useState(true);
    const [search, setSearch] = useState('');
    const [processing, setProcessing] = useState(false);
    const [showScanner, setShowScanner] = useState(false);
    const [paymentMethod, setPaymentMethod] = useState('cash');
    const [amountPaid, setAmountPaid] = useState('');
    const [momoPhone, setMomoPhone] = useState('');
    const [momoLoading, setMomoLoading] = useState(false);
    const [momoStatus, setMomoStatus] = useState(null);
    const [customers, setCustomers] = useState([]);
    const [selectedCustomerId, setSelectedCustomerId] = useState('');
    const [showAddCustomer, setShowAddCustomer] = useState(false);
    const [newCustomer, setNewCustomer] = useState({ name: '', phone: '' });
    const [change, setChange] = useState(0);
    const [lastAddedId, setLastAddedId] = useState(null);
    const [recentProducts, setRecentProducts] = useState([]);
    const [saleMode, setSaleMode] = useState('retail');
    const { showToast } = useToast();

    // Get the effective price for a cart item based on sale mode
    const getEffectivePrice = useCallback((item) => {
        if (saleMode === 'wholesale' && item.wholesale_price > 0) {
            return item.wholesale_price;
        }
        return item.price;
    }, [saleMode]);

    // MOQ validation for wholesale mode
    const getMoqViolations = useCallback(() => {
        if (saleMode !== 'wholesale') return [];
        return cart.filter(item => item.moq > 1 && item.quantity < item.moq);
    }, [saleMode, cart]);

    const isCartValid = useCallback(() => {
        return getMoqViolations().length === 0;
    }, [getMoqViolations]);

    // Calculate total amount using effective prices
    const totalAmount = cart.reduce((sum, item) => sum + getEffectivePrice(item) * item.quantity, 0);

    // Quick cash amounts for fast checkout
    const quickCashAmounts = [5000, 10000, 20000, 50000];

    // Calculate change for cash payments
    const calculateChange = useCallback(() => {
        const paid = parseInt(amountPaid) || 0;
        return Math.max(0, paid - totalAmount);
    }, [amountPaid, totalAmount]);

    // Calculate remaining balance for credit payments
    const calculateBalance = () => {
        const paid = parseInt(amountPaid) || 0;
        return Math.max(0, totalAmount - paid);
    };

    // Validate payment amount
    const isPaymentValid = () => {
        if (paymentMethod === 'credit') return true; // Credit sales can have partial payment
        const paid = parseInt(amountPaid) || 0;
        return paid >= totalAmount;
    };

    // Add quick cash amount to payment
    const addQuickCash = (amount) => {
        setAmountPaid(prev => (parseInt(prev || 0) + amount).toString());
    };

    // Handle Mobile Money USSD / STK Push prompt to customer
    const handleMomoPrompt = async () => {
        if (!momoPhone) {
            showToast('Please enter customer mobile money phone number', 'error');
            return;
        }
        setMomoLoading(true);
        setMomoStatus(null);
        try {
            const res = await mobileMoneyApi.collect({
                phone_number: momoPhone,
                amount: totalAmount,
                provider: 'auto'
            });
            setMomoStatus({ type: 'success', text: res.message });
            setAmountPaid(totalAmount.toString());
            showToast('USSD Prompt sent to customer handset', 'success');
        } catch (err) {
            setMomoStatus({ type: 'error', text: err.message || 'Failed to send USSD push prompt' });
            showToast(err.message || 'Mobile money push failed', 'error');
        } finally {
            setMomoLoading(false);
        }
    };


    const loadRecentProducts = async () => {
        try {
            const sales = await saleStore.getAll();
            const recentIds = new Set();
            const items = [];

            // Get last 10 unique products sold
            sales.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
            for (const sale of sales) {
                for (const item of sale.items || []) {
                    if (!recentIds.has(item.product_id)) {
                        recentIds.add(item.product_id);
                        const p = await productStore.getById(item.product_id);
                        if (p && p.sync_status !== 'deleting') items.push(p);
                    }
                    if (items.length >= 8) break;
                }
                if (items.length >= 8) break;
            }
            const enhancedItems = [];
            for (const item of items) {
                enhancedItems.push({
                    ...item,
                    base_unit: item.base_unit || 'pcs',
                    selling_unit: item.selling_unit || 'pcs',
                    unit_conversion: item.unit_conversion || 1,
                    display_stock: (item.stock || 0) / (item.unit_conversion || 1)
                });
            }
            setRecentProducts(enhancedItems);
        } catch (err) {
            console.error('Recent products failed:', err);
        }
    };

    const loadCustomers = async () => {
        try {
            const data = await customerStore.getAll();
            setCustomers(data);
        } catch (err) {
            console.error('Failed to load customers:', err);
        }
    };

    const loadProducts = async () => {
        try {
            const allProducts = await productStore.getActive();
            const enhanced = allProducts.map(p => ({
                ...p,
                base_unit: p.base_unit || 'pcs',
                selling_unit: p.selling_unit || 'pcs',
                unit_conversion: p.unit_conversion || 1,
                display_stock: (p.stock || 0) / (p.unit_conversion || 1)
            }));
            setProducts(enhanced);

            // Build barcode cache for O(1) lookups
            await productStore.buildCaches();
        } catch (err) {
            console.error('Failed to load products:', err);
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        loadProducts();
        loadCustomers();
        loadRecentProducts();
    }, []);

    const filteredProducts = useMemo(() => {
        return products.filter(p =>
            (p.name && p.name.toLowerCase().includes(search.toLowerCase()) ||
            (p.sku && p.sku.toLowerCase().includes(search.toLowerCase()))) &&
            p.sync_status !== 'deleting'
        );
    }, [products, search]);

    const addToCart = (product) => {
        const existing = cart.find(item => item.product_id === product.id);

        // Trigger pulse animation
        setLastAddedId(product.id);
        setTimeout(() => setLastAddedId(null), 300);

        const availableStock = product.display_stock !== undefined ? product.display_stock : product.stock;

        if (existing) {
            if (existing.quantity >= availableStock) {
                showToast(`Insufficient stock for ${product.name}`, 'error');
                return;
            }
            setCart(prevCart =>
                prevCart.map(item =>
                    item.product_id === product.id
                        ? { ...item, quantity: item.quantity + 1 }
                        : item
                )
            );
        } else {
            if (availableStock <= 0) {
                showToast(`${product.name} is out of stock`, 'error');
                return;
            }
            setCart(prevCart => [...prevCart, {
                product_id: product.id,
                name: product.name,
                price: product.price,
                wholesale_price: product.wholesale_price || 0,
                moq: product.moq || 1,
                cost_price: product.cost_price || 0,
                quantity: 1,
                stock: availableStock
            }]);
        }

        showToast(`${product.name} added to cart`, 'success');
    };

    const updateQuantity = (productId, delta) => {
        setCart(prevCart =>
            prevCart.map(item => {
                if (item.product_id === productId) {
                    const newQty = item.quantity + delta;
                    if (newQty <= 0) return null;
                    if (newQty > item.stock) {
                        showToast('Insufficient stock', 'error');
                        return item;
                    }
                    return { ...item, quantity: newQty };
                }
                return item;
            }).filter(Boolean)
        );
    };


    const handleBarcodeScan = async (code) => {
        try {
            // Use cached lookup for O(1) performance
            let product = await productStore.findByBarcodeCached(code);
            if (!product) {
                product = products.find(p => p.sku === code || p.barcode === code);
            }
            if (product) {
                addToCart(product);
                showToast(`⚡ Scanned: ${product.name}`, 'success');
                setShowScanner(false);
            } else {
                showToast(`Product with barcode "${code}" not found`, 'error');
            }
        } catch (err) {
            console.error('Barcode lookup failed:', err);
        }
    };

    // Global listener for physical USB & Bluetooth barcode scanner guns
    useBarcodeScanner((code) => {
        handleBarcodeScan(code);
    });

    // Handle manual barcode input for hardware scanners
    const handleBarcodeInput = async (e) => {
        if (e.key === 'Enter') {
            const code = e.target.value.trim();
            if (code) {
                await handleBarcodeScan(code);
                e.target.value = '';
            }
        }
    };
    // Update change in real-time
    useEffect(() => {
        setChange(calculateChange());
    }, [calculateChange]);


    const completeSale = async () => {
        if (cart.length === 0) return;
        
        const totalAmount = cart.reduce((sum, i) => sum + getEffectivePrice(i) * i.quantity, 0);
        const paidNum = parseInt(amountPaid) || 0;

        if (!isPaymentValid()) {
            showToast('Insufficient payment amount', 'error');
            return;
        }

        if (!isCartValid()) {
            showToast('Some items do not meet the minimum wholesale quantity', 'error');
            return;
        }

        if (paymentMethod === 'credit' && !selectedCustomerId) {
            showToast('Please select a customer for credit sales', 'error');
            return;
        }

        setProcessing(true);
        try {
            const items = cart.map(item => {
                const effectivePrice = getEffectivePrice(item);
                return {
                    product_id: item.product_id,
                    name: item.name,
                    quantity: item.quantity,
                    unit_price: effectivePrice,
                    total_price: effectivePrice * item.quantity,
                    unit_cost: item.cost_price,
                    total_cost: item.cost_price * item.quantity
                };
            });

            const changeDue = calculateChange();
            const balanceDue = calculateBalance();

            // Create sale locally - works offline, syncs in background
            const savedSale = await createSale({
                items,
                total_amount: totalAmount,
                amount_paid: paidNum,
                change_given: changeDue,
                payment_method: paymentMethod,
                sale_mode: saleMode,
                cashier_id: user.id,
                customer_id: selectedCustomerId || null,
                balance: balanceDue
            });
            
            // If it's a credit sale or partial payment, update customer debt/payments
            if (paymentMethod === 'credit' && selectedCustomerId) {
                const customer = await customerStore.getById(selectedCustomerId);
                if (customer) {
                    await saveCustomer({
                        ...customer,
                        total_debt: (customer.total_debt || 0) + balanceDue
                    });
                    
                    // If partial payment was made during credit checkout
                    if (paidNum > 0) {
                        await savePayment({
                            sale_id: null, // Tied to the balance, not specifically the sale ID here for simplicity, though we could
                            customer_id: selectedCustomerId,
                            amount: paidNum,
                            payment_method: 'cash'
                        });
                    }
                }
            }

            showToast(`Sale completed${changeDue > 0 ? ` - Change: ${currency}${changeDue.toLocaleString()}` : ''}`, 'success');
            
            // Set last sale and trigger receipt modal (ESC/POS direct print & drawer kick)
            setLastSale(savedSale);
            if (setShowReceiptModal) {
                setShowReceiptModal(true);
            } else {
                setTimeout(() => {
                    window.print();
                }, 500);
            }

            setCart([]);
            setAmountPaid('');
            setSelectedCustomerId('');
            loadProducts(); // Refresh stock display
            loadCustomers(); // Refresh debt
            loadRecentProducts(); // Update recent list
        } catch (err) {
            showToast(err.message || 'Failed to complete sale', 'error');
        } finally {
            setProcessing(false);
        }
    };

    const handleAddCustomer = async (e) => {
        e.preventDefault();
        if (!newCustomer.name) return;

        try {
            const saved = await saveCustomer(newCustomer);
            await loadCustomers();
            setSelectedCustomerId(saved.id);
            setShowAddCustomer(false);
            setNewCustomer({ name: '', phone: '' });
        } catch (err) {
            alert('Failed to add customer');
        }
    };

    if (loading) return <div style={{ padding: '40px', textAlign: 'center', color: 'var(--text-secondary)' }}>Loading...</div>;

    return (
        <div className="pos-grid animate-fade-in">
            <div className="products-panel">
                {/* Sale Mode Toggle */}
                <div style={{ display: 'flex', gap: '4px', marginBottom: '24px', padding: '4px', background: 'rgba(255,255,255,0.03)', borderRadius: '14px', border: '1px solid rgba(255,255,255,0.06)' }}>
                    <button
                        onClick={() => setSaleMode('retail')}
                        style={{
                            flex: 1, padding: '12px', borderRadius: '10px', border: 'none',
                            background: saleMode === 'retail' ? 'rgba(99, 102, 241, 0.15)' : 'transparent',
                            color: saleMode === 'retail' ? '#818cf8' : 'var(--text-secondary)',
                            fontSize: '13px', fontWeight: '800', cursor: 'pointer', transition: 'all 0.2s',
                            textTransform: 'uppercase', letterSpacing: '0.5px'
                        }}
                    >
                        🏪 Retail
                    </button>
                    <button
                        onClick={() => setSaleMode('wholesale')}
                        style={{
                            flex: 1, padding: '12px', borderRadius: '10px', border: 'none',
                            background: saleMode === 'wholesale' ? 'rgba(59, 130, 246, 0.15)' : 'transparent',
                            color: saleMode === 'wholesale' ? '#60a5fa' : 'var(--text-secondary)',
                            fontSize: '13px', fontWeight: '800', cursor: 'pointer', transition: 'all 0.2s',
                            textTransform: 'uppercase', letterSpacing: '0.5px'
                        }}
                    >
                        📦 Wholesale
                    </button>
                </div>

                {recentProducts.length > 0 && (
                    <div style={{ marginBottom: '24px' }}>
                        <div style={{ fontSize: '11px', fontWeight: '800', color: 'var(--text-secondary)', textTransform: 'uppercase', marginBottom: '12px', letterSpacing: '0.5px' }}>Quick Select (Recent)</div>
                        <div style={{ display: 'flex', gap: '12px', overflowX: 'auto', paddingBottom: '8px' }}>
                            {recentProducts.map(p => (
                                <button
                                    key={`recent-${p.id}`}
                                    onClick={() => addToCart(p)}
                                    style={{
                                        flexShrink: 0,
                                        padding: '10px 16px',
                                        background: 'rgba(99, 102, 241, 0.1)',
                                        border: '1px solid rgba(99, 102, 241, 0.2)',
                                        borderRadius: '12px',
                                        color: '#818cf8',
                                        fontSize: '13px',
                                        fontWeight: '700',
                                        cursor: 'pointer',
                                        whiteSpace: 'nowrap',
                                        transition: 'all 0.2s'
                                    }}
                                    onMouseEnter={e => e.target.style.background = 'rgba(99, 102, 241, 0.2)'}
                                    onMouseLeave={e => e.target.style.background = 'rgba(99, 102, 241, 0.1)'}
                                >
                                    + {p.name}
                                </button>
                            ))}
                        </div>
                    </div>
                )}

                <div style={{ display: 'flex', gap: '16px', marginBottom: '32px' }}>
                    <div style={{ position: 'relative', flexGrow: 1 }}>
                        <span style={{ position: 'absolute', left: '16px', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-secondary)' }}>🔍</span>
                        <input
                            id="product-search"
                            name="product-search"
                            type="text"
                            placeholder="Search products by name or SKU..."
                            value={search}
                            onChange={(e) => setSearch(e.target.value)}
                            className="input-field"
                            autoComplete="off"
                            style={{ width: '100%', paddingLeft: '48px', height: '56px', fontSize: '16px' }}
                        />
                    </div>
                    <div style={{ position: 'relative', width: '200px' }}>
                        <span style={{ position: 'absolute', left: '16px', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-secondary)' }}>🏷️</span>
                        <input
                            id="barcode-scan"
                            name="barcode-scan"
                            type="text"
                            placeholder="Scan..."
                            onKeyPress={handleBarcodeInput}
                            className="input-field"
                            autoComplete="off"
                            style={{ width: '100%', paddingLeft: '48px', height: '56px' }}
                            autoFocus
                        />
                    </div>
                    <button
                        onClick={() => setShowScanner(true)}
                        className="btn-primary"
                        style={{ padding: '0 24px', height: '56px', display: 'flex', alignItems: 'center', gap: '8px' }}
                    >
                        <span>📷</span> Scan
                    </button>
                </div>

                {showScanner && (
                    <div className="glass-card" style={{ padding: '20px', marginBottom: '32px' }}>
                        <BarcodeScanner
                            onScan={handleBarcodeScan}
                            onClose={() => setShowScanner(false)}
                        />
                    </div>
                )}

                {products.length === 0 ? (
                    <div className="glass-card" style={{ padding: '80px 40px', textAlign: 'center' }}>
                        <div style={{ fontSize: '48px', marginBottom: '24px' }}>📦</div>
                        <h3 style={{ fontSize: '24px', fontWeight: '800', marginBottom: '12px' }}>No products yet</h3>
                        <p style={{ color: 'var(--text-secondary)' }}>Add products in the Inventory tab to start selling.</p>
                    </div>
                ) : (
                    <div className="product-grid">
                        {filteredProducts.map(product => {
                            const availableStock = product.display_stock !== undefined ? product.display_stock : product.stock;
                            return (
                                <div
                                    key={product.id}
                                    onClick={() => addToCart(product)}
                                    className={`product-card ${availableStock <= 0 ? 'out-of-stock' : ''} ${lastAddedId === product.id ? 'animate-pulse-add' : ''}`}
                                >
                                    <div style={{
                                        height: '80px',
                                        background: product.image ? `url(${product.image}) center/cover` : 'rgba(255,255,255,0.03)',
                                        borderRadius: '12px',
                                        display: 'flex',
                                        alignItems: 'center',
                                        justifyContent: 'center',
                                        fontSize: '24px',
                                        fontWeight: '800',
                                        color: 'rgba(255,255,255,0.1)'
                                    }}>
                                        {!product.image && product.name && product.name[0]}
                                    </div>
                                    <div>
                                        <div style={{ fontSize: '13px', fontWeight: '700', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                            {product.name}
                                        </div>
                                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '4px' }}>
                                            <div style={{ fontSize: '15px', fontWeight: '800', color: saleMode === 'wholesale' ? '#60a5fa' : '#818cf8' }}>
                                                {currency}{saleMode === 'wholesale' && product.wholesale_price > 0 ? (product.wholesale_price || 0).toFixed(0) : (product.price || 0).toFixed(0)}
                                                {saleMode === 'wholesale' && product.wholesale_price > 0 && (
                                                    <span style={{ fontSize: '10px', fontWeight: '600', color: 'var(--text-secondary)', textDecoration: 'line-through', marginLeft: '4px' }}>{(product.price || 0).toFixed(0)}</span>
                                                )}
                                            </div>
                                            <div style={{
                                                fontSize: '10px',
                                                fontWeight: '800',
                                                color: availableStock <= 5 ? '#fb7185' : '#10b981',
                                                background: availableStock <= 5 ? 'rgba(251, 113, 133, 0.1)' : 'rgba(16, 185, 129, 0.1)',
                                                padding: '2px 6px',
                                                borderRadius: '6px'
                                            }}>
                                                {availableStock.toFixed(product.unit_conversion === 1 ? 0 : 1)} {product.selling_unit || 'pcs'}
                                            </div>
                                        </div>
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                )}
            </div>

            <div className="cart-panel">
                <div className="glass-card" style={{ padding: '24px', height: '100%', display: 'flex', flexDirection: 'column', border: saleMode === 'wholesale' ? '1px solid rgba(59, 130, 246, 0.25)' : undefined, transition: 'border-color 0.3s' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '24px' }}>
                        <h3 style={{ fontSize: '20px', fontWeight: '800' }}>
                            {saleMode === 'wholesale' ? '📦 Wholesale Sale' : 'Current Sale'}
                        </h3>
                        <div className="badge" style={{ background: saleMode === 'wholesale' ? 'rgba(59, 130, 246, 0.1)' : 'rgba(255,255,255,0.05)', color: saleMode === 'wholesale' ? '#60a5fa' : 'var(--text-secondary)' }}>
                            {cart.length} items
                        </div>
                    </div>

                    <div style={{ flexGrow: 1, overflowY: 'auto', marginBottom: '24px', paddingRight: '4px' }}>
                        {cart.length === 0 ? (
                            <div style={{ height: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', opacity: 0.3 }}>
                                <div style={{ fontSize: '48px', marginBottom: '16px' }}>🛒</div>
                                <p style={{ fontWeight: '600' }}>Cart is empty</p>
                                <p style={{ fontSize: '12px', marginTop: '4px' }}>Scan or tap items to begin</p>
                            </div>
                        ) : (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                                {cart.map(item => {
                                    const effectivePrice = getEffectivePrice(item);
                                    const moqViolation = saleMode === 'wholesale' && item.moq > 1 && item.quantity < item.moq;
                                    return (
                                        <div key={item.product_id} className="cart-item" style={{ borderLeft: moqViolation ? '3px solid #fb7185' : undefined }}>
                                            <div style={{ flexGrow: 1, minWidth: 0 }}>
                                                <div style={{ fontSize: '13px', fontWeight: '700', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{item.name}</div>
                                                <div style={{ fontSize: '11px', color: 'var(--text-secondary)' }}>
                                                    {currency}{effectivePrice.toLocaleString()} ea
                                                    {saleMode === 'wholesale' && item.wholesale_price > 0 && (
                                                        <span style={{ textDecoration: 'line-through', marginLeft: '4px', opacity: 0.5 }}>{currency}{item.price.toLocaleString()}</span>
                                                    )}
                                                </div>
                                                {moqViolation && (
                                                    <div style={{ fontSize: '10px', color: '#fb7185', fontWeight: '700', marginTop: '2px' }}>
                                                        ⚠️ Min {item.moq} units required
                                                    </div>
                                                )}
                                            </div>
                                            <div className="qty-control">
                                                <button
                                                    className="qty-btn"
                                                    onClick={() => updateQuantity(item.product_id, -1)}>-</button>
                                                <span style={{ width: '24px', textAlign: 'center', fontSize: '13px', fontWeight: '800' }}>{item.quantity}</span>
                                                <button
                                                    className="qty-btn"
                                                    onClick={() => updateQuantity(item.product_id, 1)}>+</button>
                                            </div>
                                            <div style={{ minWidth: '60px', textAlign: 'right', fontSize: '14px', fontWeight: '800', color: saleMode === 'wholesale' ? '#60a5fa' : '#818cf8' }}>
                                                {(effectivePrice * item.quantity).toLocaleString()}
                                            </div>
                                        </div>
                                    );
                                })}
                            </div>
                        )}
                    </div>
                    {cart.length > 0 && (
                        <div className="animate-fade-in" style={{ borderTop: '1px solid rgba(255,255,255,0.05)', paddingTop: '24px' }}>
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '16px', marginBottom: '24px' }}>
                                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                                    <label style={{ fontSize: '12px', fontWeight: '700', color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.5px' }}>Payment Method</label>
                                    <div style={{ display: 'flex', gap: '8px' }}>
                                        {['cash', 'mobile', 'card', 'credit'].map(method => (
                                            <button
                                                key={method}
                                                onClick={() => setPaymentMethod(method)}
                                                style={{
                                                    flex: 1,
                                                    height: '48px',
                                                    borderRadius: '12px',
                                                    border: '1px solid',
                                                    borderColor: paymentMethod === method ? 'rgba(99, 102, 241, 0.4)' : 'rgba(255,255,255,0.05)',
                                                    background: paymentMethod === method ? 'rgba(99, 102, 241, 0.1)' : 'transparent',
                                                    color: paymentMethod === method ? '#818cf8' : 'var(--text-secondary)',
                                                    fontSize: '11px',
                                                    fontWeight: '800',
                                                    textTransform: 'uppercase',
                                                    cursor: 'pointer',
                                                    transition: 'all 0.2s'
                                                }}
                                            >
                                                {method}
                                            </button>
                                        ))}
                                    </div>
                                </div>

                                {paymentMethod === 'mobile' && (
                                    <div className="animate-fade-in" style={{ display: 'flex', flexDirection: 'column', gap: '10px', padding: '16px', background: 'rgba(99, 102, 241, 0.06)', borderRadius: '16px', border: '1px solid rgba(99, 102, 241, 0.2)' }}>
                                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                                            <label style={{ fontSize: '11px', fontWeight: '800', color: '#818cf8', textTransform: 'uppercase' }}>
                                                Customer Mobile Money Phone
                                            </label>
                                            {momoPhone && (
                                                <span style={{ fontSize: '11px', fontWeight: '700', padding: '2px 8px', borderRadius: '6px', background: /^(?:256|0)?(77|78|76)/.test(momoPhone.replace(/\D/g, '')) ? 'rgba(234, 179, 8, 0.2)' : 'rgba(239, 68, 68, 0.2)', color: /^(?:256|0)?(77|78|76)/.test(momoPhone.replace(/\D/g, '')) ? '#facc15' : '#f87171' }}>
                                                    {/^(?:256|0)?(77|78|76)/.test(momoPhone.replace(/\D/g, '')) ? '🟡 MTN MoMo' : '🔴 Airtel Money'}
                                                </span>
                                            )}
                                        </div>
                                        <div style={{ display: 'flex', gap: '8px' }}>
                                            <input
                                                type="tel"
                                                value={momoPhone}
                                                onChange={e => setMomoPhone(e.target.value)}
                                                placeholder="e.g. 0771234567 or 0751234567"
                                                className="input-field"
                                                style={{ flex: 1, height: '44px' }}
                                            />
                                            <button
                                                type="button"
                                                onClick={handleMomoPrompt}
                                                disabled={momoLoading || !momoPhone || totalAmount <= 0}
                                                className="btn-primary"
                                                style={{ padding: '0 16px', height: '44px', whiteSpace: 'nowrap', fontSize: '12px', fontWeight: '700' }}
                                            >
                                                {momoLoading ? 'Prompting...' : '📲 Push STK'}
                                            </button>
                                        </div>
                                        {momoStatus && (
                                            <div style={{ fontSize: '12px', padding: '8px 12px', borderRadius: '8px', background: momoStatus.type === 'success' ? 'rgba(16, 185, 129, 0.15)' : 'rgba(239, 68, 68, 0.15)', color: momoStatus.type === 'success' ? '#34d399' : '#f87171' }}>
                                                {momoStatus.text}
                                            </div>
                                        )}
                                    </div>
                                )}

                                {paymentMethod === 'credit' && (
                                    <div className="animate-fade-in" style={{ display: 'flex', flexDirection: 'column', gap: '8px', padding: '16px', background: 'rgba(251, 113, 133, 0.05)', borderRadius: '16px', border: '1px solid rgba(251, 113, 133, 0.1)' }}>
                                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                                            <label htmlFor="customer-select" style={{ fontSize: '11px', fontWeight: '800', color: '#fb7185', textTransform: 'uppercase' }}>Select Customer</label>
                                            <button onClick={() => setShowAddCustomer(true)} style={{ background: 'transparent', border: 'none', color: '#818cf8', fontSize: '11px', fontWeight: '800', cursor: 'pointer' }}>+ NEW CUSTOMER</button>
                                        </div>
                                        <select
                                            id="customer-select"
                                            name="customer-select"
                                            value={selectedCustomerId}
                                            onChange={(e) => setSelectedCustomerId(e.target.value)}
                                            className="input-field"
                                            style={{ width: '100%', height: '48px', background: 'rgba(15, 23, 42, 0.8)' }}
                                        >
                                            <option value="">Choose...</option>
                                            {customers.map(c => (
                                                <option key={c.id} value={c.id}>{c.name} (Debt: {currency}{c.total_debt?.toLocaleString() || 0})</option>
                                            ))}
                                        </select>
                                    </div>
                                )}
                            </div>
                            
                            {/* Cash Handling UI */}
                            <div className="animate-fade-in" style={{ display: 'flex', flexDirection: 'column', gap: '12px', marginBottom: '24px', padding: '16px', background: 'rgba(255,255,255,0.03)', borderRadius: '16px', border: '1px solid rgba(255,255,255,0.05)' }}>
                                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                                    <label style={{ fontSize: '11px', fontWeight: '800', color: 'var(--text-secondary)', textTransform: 'uppercase' }}>Amount Given</label>
                                    <div style={{ display: 'flex', gap: '6px' }}>
                                        {quickCashAmounts.map(amt => (
                                            <button
                                                key={amt}
                                                onClick={() => addQuickCash(amt)}
                                                style={{
                                                    padding: '6px 10px',
                                                    background: 'rgba(99, 102, 241, 0.1)',
                                                    border: '1px solid rgba(99, 102, 241, 0.2)',
                                                    borderRadius: '8px',
                                                    color: '#818cf8',
                                                    fontSize: '11px',
                                                    fontWeight: '700',
                                                    cursor: 'pointer',
                                                    transition: 'all 0.2s'
                                                }}
                                                onMouseEnter={e => e.target.style.background = 'rgba(99, 102, 241, 0.2)'}
                                                onMouseLeave={e => e.target.style.background = 'rgba(99, 102, 241, 0.1)'}
                                            >
                                                {amt / 1000}k
                                            </button>
                                        ))}
                                    </div>
                                </div>
                                <div style={{ position: 'relative' }}>
                                    <span style={{ position: 'absolute', left: '16px', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-secondary)', fontWeight: '700' }}>{currency}</span>
                                    <input
                                        type="number"
                                        value={amountPaid}
                                        onChange={(e) => setAmountPaid(e.target.value)}
                                        placeholder="0"
                                        className="input-field"
                                        style={{ width: '100%', height: '56px', paddingLeft: '48px', fontSize: '20px', fontWeight: '800', fontFamily: 'monospace' }}
                                    />
                                </div>
                                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '4px' }}>
                                    <span style={{ fontSize: '13px', fontWeight: '700', color: 'var(--text-secondary)' }}>
                                        {paymentMethod === 'credit' ? 'Remaining Debt' : 'Change Due'}
                                    </span>
                                    {paymentMethod !== 'credit' && parseInt(amountPaid || 0) > 0 && parseInt(amountPaid || 0) < totalAmount ? (
                                        <span style={{ fontSize: '18px', fontWeight: '800', color: '#fb7185' }}>
                                            ❌ Short by {currency}{(totalAmount - parseInt(amountPaid || 0)).toLocaleString()}
                                        </span>
                                    ) : (
                                        <span style={{ fontSize: '20px', fontWeight: '800', color: paymentMethod === 'credit' || change > 0 ? '#10b981' : 'var(--text-secondary)' }}>
                                            {currency}{paymentMethod === 'credit' ? calculateBalance().toLocaleString() : change.toLocaleString()}
                                        </span>
                                    )}
                                </div>
                            </div>

                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', marginBottom: '24px' }}>
                                <div>
                                    <div style={{ color: 'var(--text-secondary)', fontSize: '12px', fontWeight: '700', textTransform: 'uppercase' }}>Total {currency}</div>
                                    <div style={{ fontSize: '36px', fontWeight: '900', color: '#f8fafc', letterSpacing: '-1px' }}>
                                        {cart.reduce((sum, i) => sum + getEffectivePrice(i) * i.quantity, 0).toLocaleString()}
                                    </div>
                                </div>
                                <div style={{ textAlign: 'right' }}>
                                    <div style={{ color: 'var(--text-secondary)', fontSize: '12px', fontWeight: '700' }}>{cart.length} ITEMS</div>
                                </div>
                            </div>

                            <button
                                onClick={completeSale}
                                disabled={processing || !isCartValid()}
                                className="btn-primary"
                                style={{
                                    width: '100%', height: '72px', fontSize: '20px', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '12px', borderRadius: '18px',
                                    opacity: !isCartValid() ? 0.5 : 1,
                                    cursor: !isCartValid() ? 'not-allowed' : undefined
                                }}
                            >
                                {processing ? 'Completing...' : !isCartValid() ? (
                                    <span>⚠️ FIX MOQ TO CHECKOUT</span>
                                ) : (
                                    <>
                                        <span>CHECKOUT</span>
                                        <span style={{ fontSize: '24px' }}>→</span>
                                    </>
                                )}
                            </button>
                        </div>
                    )}
                </div>
            </div>

            {showAddCustomer && (
                <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.8)', backdropFilter: 'blur(10px)', zIndex: 100, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '20px' }}>
                    <div className="glass-card animate-fade-in" style={{ padding: '40px', width: '100%', maxWidth: '400px' }}>
                        <h3 style={{ fontSize: '24px', fontWeight: '800', marginBottom: '24px' }}>Add New Customer</h3>
                        <form onSubmit={handleAddCustomer} style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                                <label htmlFor="customer-name" style={{ fontSize: '14px', fontWeight: '600' }}>Customer Name</label>
                                <input
                                    id="customer-name"
                                    name="customer-name"
                                    type="text"
                                    value={newCustomer.name}
                                    onChange={(e) => setNewCustomer({ ...newCustomer, name: e.target.value })}
                                    className="input-field"
                                    placeholder="Full Name"
                                    autoComplete="name"
                                    autoFocus
                                />
                            </div>
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                                <label htmlFor="customer-phone" style={{ fontSize: '14px', fontWeight: '600' }}>Phone Number</label>
                                <input
                                    id="customer-phone"
                                    name="customer-phone"
                                    type="tel"
                                    value={newCustomer.phone}
                                    onChange={(e) => setNewCustomer({ ...newCustomer, phone: e.target.value })}
                                    className="input-field"
                                    placeholder="07..."
                                    autoComplete="tel"
                                />
                            </div>
                            <div style={{ display: 'flex', gap: '12px', marginTop: '12px' }}>
                                <button type="button" onClick={() => setShowAddCustomer(false)} style={{ flex: 1, padding: '14px', borderRadius: '12px', border: '1px solid var(--border-card)', background: 'transparent', color: 'white', fontWeight: '700', cursor: 'pointer' }}>Cancel</button>
                                <button type="submit" className="btn-primary" style={{ flex: 1, padding: '14px' }}>Save Customer</button>
                            </div>
                        </form>
                    </div>
                </div>
            )}
        </div>
    );
}

// Product Row Component for Virtualization (v2 API)
const ProductRow = ({ index, style, products, currency, openEditForm, handleDelete, userRole }) => {
    const product = products[index];
    
    if (!product) return null;

    return (
        <div style={style} className="virtual-table-row">
            <div className="virtual-table-cell" style={{ flex: 3, gap: '16px' }}>
                <div style={{
                    width: '40px',
                    height: '40px',
                    borderRadius: '8px',
                    background: product.image ? `url(${product.image}) center/cover` : 'rgba(255,255,255,0.03)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    fontSize: '14px',
                    fontWeight: '800',
                    color: 'rgba(255,255,255,0.1)',
                    flexShrink: 0
                }}>
                    {!product.image && product.name && product.name[0]}
                </div>
                <div style={{ overflow: 'hidden' }}>
                    <div style={{ fontWeight: '700', fontSize: '14px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{product.name}</div>
                    <div style={{ fontSize: '11px', color: 'var(--text-secondary)' }}>SKU: {product.barcode || product.sku || 'N/A'}</div>
                </div>
            </div>
            <div className="virtual-table-cell" style={{ flex: 1.5 }}>
                <span className="badge" style={{ background: 'rgba(255,255,255,0.03)', color: 'var(--text-secondary)' }}>
                    {product.category || 'Uncategorized'}
                </span>
            </div>
            <div className="virtual-table-cell" style={{ flex: 1, fontWeight: '800', fontSize: '14px' }}>
                {currency}{(product.price || 0).toFixed(0)}
                {product.wholesale_price > 0 && (
                    <div style={{ fontSize: '10px', fontWeight: '600', color: '#60a5fa' }}>
                        W: {currency}{(product.wholesale_price || 0).toFixed(0)} (MOQ:{product.moq || 1})
                    </div>
                )}
            </div>
            <div className="virtual-table-cell" style={{ flex: 1.2 }}>
                <div className={`badge ${(product.display_stock || product.stock) <= 5 ? 'badge-danger' : 'badge-success'}`}>
                    {(product.display_stock !== undefined ? product.display_stock : product.stock).toFixed(product.unit_conversion === 1 ? 0 : 2)} {product.selling_unit || 'pcs'}
                </div>
            </div>
            <div className="virtual-table-cell" style={{ flex: 1.5, justifyContent: 'flex-end' }}>
                {userRole === 'owner' && (
                    <div style={{ display: 'flex', gap: '8px' }}>
                        <button onClick={() => openEditForm(product)} className="action-btn-small edit">Edit</button>
                        <button onClick={() => handleDelete(product.id)} className="action-btn-small delete">Delete</button>
                    </div>
                )}
            </div>
        </div>
    );
};

// Sale Row Component for Virtualization (v2 API)
const SaleRow = ({ index, style, sales, currency }) => {
    const sale = sales[index];
    
    if (!sale) return null;

    return (
        <div style={style} className="virtual-table-row">
            <div className="virtual-table-cell" style={{ flex: 1.5 }}>
                <div>
                    <div style={{ fontWeight: '700', fontSize: '14px' }}>#{sale.id.slice(-6).toUpperCase()}</div>
                    <div style={{ fontSize: '11px', color: 'var(--text-secondary)' }}>{new Date(sale.created_at).toLocaleTimeString()}</div>
                </div>
            </div>
            <div className="virtual-table-cell" style={{ flex: 3 }}>
                <div style={{ fontSize: '13px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {sale.items?.slice(0, 2).map((item, i) => (
                        <span key={i}>{item.name || item.product_name}{i < Math.min(sale.items.length, 2) - 1 ? ', ' : ''}</span>
                    ))}
                    {sale.items?.length > 2 && <span style={{ color: 'var(--text-secondary)' }}> +{sale.items.length - 2} more</span>}
                </div>
            </div>
            <div className="virtual-table-cell" style={{ flex: 1.5 }}>
                <span className={`badge ${sale.payment_method === 'credit' ? 'badge-danger' : 'badge-success'}`}>
                    {sale.payment_method}
                </span>
            </div>
            <div className="virtual-table-cell" style={{ flex: 1, justifyContent: 'flex-end', fontWeight: '900', fontSize: '16px', color: '#818cf8' }}>
                {currency}{(sale?.total_amount || 0).toFixed(0)}
            </div>
        </div>
    );
};

// Products View Component
function ProductsView({ currency, user }) {
    const [products, setProducts] = useState([]);
    const [showForm, setShowForm] = useState(false);
    const [editing, setEditing] = useState(null);
    const [search, setSearch] = useState('');
    const [productImage, setProductImage] = useState(null);
    const [priceInput, setPriceInput] = useState('');
    const [wholesalePriceInput, setWholesalePriceInput] = useState('');
    const [moqInput, setMoqInput] = useState('');
    const [totalStockCost, setTotalStockCost] = useState('');
    const [stockQuantity, setStockQuantity] = useState('');
    const [calculatedCostPerItem, setCalculatedCostPerItem] = useState('');
    const [baseUnit, setBaseUnit] = useState('pcs');
    const [sellingUnit, setSellingUnit] = useState('pcs');
    const [unitConversion, setUnitConversion] = useState(1);

    // Auto-calculate cost per item from total stock cost
    const calculateCostPerItem = (total, qty) => {
        const totalNum = parseFloat(total);
        const qtyNum = parseInt(qty);
        if (totalNum > 0 && qtyNum > 0) {
            return (totalNum / qtyNum).toFixed(2);
        }
        return '';
    };

    const handleTotalCostChange = (e) => {
        const total = e.target.value;
        setTotalStockCost(total);
        if (!editing) {
            setCalculatedCostPerItem(calculateCostPerItem(total, stockQuantity));
        }
    };

    const handleQuantityChange = (e) => {
        const qty = e.target.value;
        setStockQuantity(qty);
        if (!editing) {
            setCalculatedCostPerItem(calculateCostPerItem(totalStockCost, qty));
        }
    };

    const handlePriceChange = (e) => {
        setPriceInput(e.target.value);
    };

    // Calculate profit margin
    const calculateProfit = () => {
        const price = parseFloat(priceInput);
        const cost = parseFloat(calculatedCostPerItem);
        if (price > 0 && cost > 0) {
            const profit = price - cost;
            const margin = ((profit / price) * 100).toFixed(1);
            return { profit: profit.toFixed(2), margin };
        }
        return null;
    };

    const openAddForm = () => {
        setEditing(null);
        setProductImage(null);
        setPriceInput('');
        setWholesalePriceInput('');
        setMoqInput('');
        setTotalStockCost('');
        setStockQuantity('');
        setCalculatedCostPerItem('');
        setBaseUnit('pcs');
        setSellingUnit('pcs');
        setUnitConversion(1);
        setShowForm(true);
    };

    const openEditForm = (product) => {
        setEditing(product);
        setProductImage(product.image || null);
        setPriceInput(product.price || '');
        setWholesalePriceInput(product.wholesale_price || '');
        setMoqInput(product.moq || '');
        setTotalStockCost('');
        const displayStock = product.stock !== undefined ? product.stock / (product.unit_conversion || 1) : '';
        setStockQuantity(displayStock);
        setCalculatedCostPerItem(product.cost_price || '');
        setBaseUnit(product.base_unit || 'pcs');
        setSellingUnit(product.selling_unit || 'pcs');
        setUnitConversion(product.unit_conversion || 1);
        setShowForm(true);
    };

    const loadProducts = useCallback(async () => {
        try {
            const allProducts = await productStore.getActive();
            // Enhance products with display_stock and unit defaults
            const enhanced = allProducts.map(p => ({
                ...p,
                base_unit: p.base_unit || 'pcs',
                selling_unit: p.selling_unit || 'pcs',
                unit_conversion: p.unit_conversion || 1,
                display_stock: (p.stock || 0) / (p.unit_conversion || 1)
            }));
            const filtered = search.trim()
                ? enhanced.filter(p =>
                    p.name?.toLowerCase().includes(search.toLowerCase()) ||
                    p.sku?.toLowerCase().includes(search.toLowerCase()) ||
                    p.barcode === search
                  )
                : enhanced;
            setProducts(filtered);
        } catch (err) {
            console.error('Failed to load products:', err);
        }
    }, [search]);

    useEffect(() => {
        loadProducts();
    }, [loadProducts]);

     const handleSubmit = async (e) => {
         e.preventDefault();
         const formData = new FormData(e.target);
         
         // Validate numeric inputs to prevent NaN propagation
         const price = parseFloat(priceInput);
         const wholesalePrice = parseFloat(wholesalePriceInput) || 0;
         const moq = parseInt(moqInput) || 1;
         const costPrice = parseFloat(calculatedCostPerItem);
         const stock = parseFloat(stockQuantity);
         
         if (isNaN(price) || price < 0) {
             alert('Please enter a valid retail price');
             return;
         }
         if (isNaN(costPrice) || costPrice < 0) {
             alert('Please enter a valid cost price');
             return;
         }
         if (isNaN(stock) || stock < 0) {
             alert('Please enter a valid stock quantity');
             return;
         }
         if (wholesalePrice > 0 && moq < 1) {
             alert('Please set a valid MOQ for wholesale pricing');
             return;
         }
         
          const data = {
              name: formData.get('name'),
              price: price,
              wholesale_price: wholesalePrice,
              moq: moq,
              cost_price: costPrice,
              stock: stock * (unitConversion || 1),
              category: formData.get('category'),
              sku: formData.get('sku'),
              barcode: formData.get('barcode'),
              image: productImage,
              base_unit: baseUnit,
              selling_unit: sellingUnit,
              unit_conversion: unitConversion
          };

        try {
            // Save locally - works offline, syncs in background
            if (editing) {
                await saveProduct({ ...editing, ...data });
            } else {
                await saveProduct(data);
            }

            setShowForm(false);
            setEditing(null);
            setProductImage(null);
            setPriceInput('');
            setWholesalePriceInput('');
            setMoqInput('');
            setTotalStockCost('');
            setStockQuantity('');
            setCalculatedCostPerItem('');
            setBaseUnit('pcs');
            setSellingUnit('pcs');
            setUnitConversion(1);
            loadProducts();
        } catch (err) {
            alert(err.message || 'Failed to save product');
        }
    };

    const handleImageUpload = (e) => {
        const file = e.target.files[0];
        if (!file) return;

        const reader = new FileReader();
        reader.onload = (event) => {
            const img = new Image();
            img.onload = () => {
                const canvas = document.createElement('canvas');
                const MAX_SIZE = 200;
                let width = img.width;
                let height = img.height;

                if (width > height) {
                    if (width > MAX_SIZE) {
                        height *= MAX_SIZE / width;
                        width = MAX_SIZE;
                    }
                } else {
                    if (height > MAX_SIZE) {
                        width *= MAX_SIZE / height;
                        height = MAX_SIZE;
                    }
                }

                canvas.width = width;
                canvas.height = height;
                const ctx = canvas.getContext('2d');
                ctx.drawImage(img, 0, 0, width, height);
                const dataUrl = canvas.toDataURL('image/jpeg', 0.8);
                setProductImage(dataUrl);
            };
            img.src = event.target.result;
        };
        reader.readAsDataURL(file);
    };

    const handleDelete = async (id) => {
        if (!window.confirm('Delete this product?')) return;

        try {
            await deleteProduct(id);
            loadProducts();
        } catch (err) {
            alert(err.message || 'Failed to delete product');
        }
    };
    return (
        <div className="animate-fade-in">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '32px' }}>
                <div>
                    <h2 style={{ fontSize: '28px', fontWeight: '800', marginBottom: '4px' }}>Inventory</h2>
                    <p style={{ color: 'var(--text-secondary)' }}>Manage your products and stock levels</p>
                </div>
                <div style={{ display: 'flex', gap: '12px' }}>
                    <button
                        onClick={() => {
                            const csv = convertToCSV(products, ['name', 'barcode', 'category', 'price', 'stock', 'cost_price']);
                            downloadCSV(csv, `inventory_${new Date().toISOString().split('T')[0]}.csv`);
                        }}
                        className="btn-secondary"
                        style={{ padding: '12px 24px', display: 'flex', alignItems: 'center', gap: '8px' }}
                    >
                        <span>📥</span> Export CSV
                    </button>
                    <div style={{ position: 'relative', flex: 1, maxWidth: '300px' }}>
                        <span style={{ position: 'absolute', left: '12px', top: '50%', transform: 'translateY(-50%)', opacity: 0.5 }}>🔍</span>
                        <input
                            type="text"
                            placeholder="Search inventory..."
                            value={search}
                            onChange={(e) => setSearch(e.target.value)}
                            className="input-field"
                            style={{ paddingLeft: '40px' }}
                        />
                    </div>
                    {user?.role === 'owner' && (
                        <button
                            onClick={openAddForm}
                            className="btn-primary"
                            style={{ padding: '12px 24px', display: 'flex', alignItems: 'center', gap: '8px' }}
                        >
                            <span style={{ fontSize: '20px' }}>+</span> Add New Product
                        </button>
                    )}
                </div>
            </div>

            {showForm && (
                <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.8)', backdropFilter: 'blur(10px)', zIndex: 100, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '20px' }}>
                    <div className="glass-card animate-fade-in" style={{ padding: '40px', width: '100%', maxWidth: '700px' }}>
                        <h3 style={{ fontSize: '24px', fontWeight: '800', marginBottom: '32px' }}>{editing ? 'Edit Product' : 'Add New Product'}</h3>
                        <form onSubmit={handleSubmit} style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '24px' }}>
                            <div style={{ gridColumn: '1 / -1', display: 'flex', gap: '24px' }}>
                                <div style={{
                                    width: '160px',
                                    height: '160px',
                                    borderRadius: '20px',
                                    border: '2px dashed var(--border-card)',
                                    display: 'flex',
                                    flexDirection: 'column',
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                    position: 'relative',
                                    overflow: 'hidden',
                                    background: 'rgba(255,255,255,0.02)'
                                }}>
                                    {productImage ? (
                                        <>
                                            <img src={productImage} alt="Preview" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                                            <button type="button" onClick={() => setProductImage(null)} style={{ position: 'absolute', top: '8px', right: '8px', width: '24px', height: '24px', borderRadius: '50%', background: 'rgba(0,0,0,0.5)', color: 'white', border: 'none', cursor: 'pointer' }}>×</button>
                                        </>
                                    ) : (
                                        <label htmlFor="product-image" style={{ cursor: 'pointer', textAlign: 'center', padding: '20px' }}>
                                            <div style={{ fontSize: '32px', marginBottom: '8px' }}>📷</div>
                                            <div style={{ fontSize: '12px', fontWeight: '700', color: 'var(--text-secondary)' }}>ADD PHOTO</div>
                                            <input id="product-image" name="product-image" type="file" accept="image/*" onChange={handleImageUpload} style={{ display: 'none' }} />
                                        </label>
                                    )}
                                </div>
                                <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: '16px' }}>
                                    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                                        <label htmlFor="product-name" style={{ fontSize: '14px', fontWeight: '600' }}>Product Name</label>
                                        <input id="product-name" name="name" type="text" className="input-field" placeholder="e.g. Coca Cola 500ml" defaultValue={editing?.name} autoComplete="off" required />
                                    </div>
                                    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                                        <label htmlFor="product-category" style={{ fontSize: '14px', fontWeight: '600' }}>Category</label>
                                        <input id="product-category" name="category" type="text" className="input-field" placeholder="e.g. Beverages" defaultValue={editing?.category} autoComplete="off" />
                                    </div>
                                </div>
                            </div>

                            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                                <label htmlFor="product-price" style={{ fontSize: '14px', fontWeight: '600' }}>Retail Price ({currency})</label>
                                <input id="product-price" name="price" type="number" step="0.01" value={priceInput} onChange={handlePriceChange} className="input-field" autoComplete="off" required />
                            </div>

                            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                                <label htmlFor="product-wholesale-price" style={{ fontSize: '14px', fontWeight: '600', color: '#60a5fa' }}>Wholesale Price ({currency})</label>
                                <input id="product-wholesale-price" name="wholesale_price" type="number" step="0.01" value={wholesalePriceInput} onChange={(e) => setWholesalePriceInput(e.target.value)} className="input-field" autoComplete="off" placeholder="Leave blank for retail only" />
                            </div>

                            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                                <label htmlFor="product-moq" style={{ fontSize: '14px', fontWeight: '600', color: '#60a5fa' }}>Wholesale MOQ</label>
                                <input id="product-moq" name="moq" type="number" min="1" value={moqInput} onChange={(e) => setMoqInput(e.target.value)} className="input-field" autoComplete="off" placeholder="Min. order qty for wholesale" />
                            </div>

                            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                                <label htmlFor="product-stock" style={{ fontSize: '14px', fontWeight: '600' }}>Stock Quantity ({sellingUnit || 'pcs'})</label>
                                <input
                                    id="product-stock"
                                    name="stock"
                                    type="number"
                                    value={stockQuantity}
                                    onChange={handleQuantityChange}
                                    className="input-field"
                                    autoComplete="off"
                                    required
                                />
                            </div>

                            {/* Unit Configuration */}
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                                <label htmlFor="product-base-unit" style={{ fontSize: '14px', fontWeight: '600' }}>Base Unit</label>
                                <select
                                    id="product-base-unit"
                                    name="base_unit"
                                    value={baseUnit}
                                    onChange={(e) => setBaseUnit(e.target.value)}
                                    className="input-field"
                                    style={{ padding: '12px', background: 'rgba(255,255,255,0.05)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '8px', color: '#f8fafc', fontSize: '14px' }}
                                >
                                    <option value="pcs">Pieces (pcs)</option>
                                    <option value="g">Grams (g)</option>
                                    <option value="kg">Kilograms (kg)</option>
                                    <option value="ml">Milliliters (ml)</option>
                                    <option value="l">Liters (l)</option>
                                    <option value="box">Box</option>
                                    <option value="pack">Pack</option>
                                    <option value="bottle">Bottle</option>
                                    <option value="bar">Bar</option>
                                </select>
                            </div>

                            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                                <label htmlFor="product-selling-unit" style={{ fontSize: '14px', fontWeight: '600' }}>Selling Unit</label>
                                <select
                                    id="product-selling-unit"
                                    name="selling_unit"
                                    value={sellingUnit}
                                    onChange={(e) => setSellingUnit(e.target.value)}
                                    className="input-field"
                                    style={{ padding: '12px', background: 'rgba(255,255,255,0.05)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '8px', color: '#f8fafc', fontSize: '14px' }}
                                >
                                    <option value="pcs">Pieces (pcs)</option>
                                    <option value="g">Grams (g)</option>
                                    <option value="kg">Kilograms (kg)</option>
                                    <option value="ml">Milliliters (ml)</option>
                                    <option value="l">Liters (l)</option>
                                    <option value="box">Box</option>
                                    <option value="pack">Pack</option>
                                    <option value="bottle">Bottle</option>
                                    <option value="bar">Bar</option>
                                </select>
                            </div>

                            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                                <label htmlFor="unit-conversion" style={{ fontSize: '14px', fontWeight: '600' }}>Unit Conversion</label>
                                <input
                                    id="unit-conversion"
                                    name="unit_conversion"
                                    type="number"
                                    step="any"
                                    min="0.01"
                                    value={unitConversion}
                                    onChange={(e) => setUnitConversion(parseFloat(e.target.value) || 1)}
                                    className="input-field"
                                    autoComplete="off"
                                    required
                                />
                                <div style={{ fontSize: '11px', color: 'var(--text-secondary)' }}>
                                    1 {sellingUnit} = {unitConversion} {baseUnit}
                                </div>
                            </div>

                            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                                <label htmlFor="product-cost" style={{ fontSize: '14px', fontWeight: '600' }}>Cost per Item ({currency})</label>
                                <input id="product-cost" name="cost_price" type="number" step="0.01" value={calculatedCostPerItem} onChange={(e) => setCalculatedCostPerItem(e.target.value)} className="input-field" autoComplete="off" required />
                                {!editing && (
                                    <div style={{ fontSize: '11px', color: 'var(--text-secondary)', marginTop: '4px' }}>
                                        Or enter total batch cost:
                                        <input id="total-batch-cost" name="total-batch-cost" type="number" placeholder="Total Cost" value={totalStockCost} onChange={handleTotalCostChange} style={{ background: 'transparent', border: 'none', borderBottom: '1px solid var(--border-card)', color: '#818cf8', width: '60px', marginLeft: '8px', outline: 'none', fontSize: '11px' }} autoComplete="off" />
                                    </div>
                                )}
                            </div>

                            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                                <label htmlFor="product-barcode" style={{ fontSize: '14px', fontWeight: '600' }}>Barcode / SKU</label>
                                <input id="product-barcode" name="barcode" type="text" className="input-field" placeholder="Scan or enter SKU" defaultValue={editing?.barcode || editing?.sku} autoComplete="off" />
                            </div>

                            {calculateProfit() && (
                                <div style={{
                                    gridColumn: '1 / -1',
                                    background: 'rgba(16, 185, 129, 0.05)',
                                    padding: '16px',
                                    borderRadius: '12px',
                                    border: '1px solid rgba(16, 185, 129, 0.1)',
                                    display: 'flex',
                                    justifyContent: 'space-between',
                                    alignItems: 'center'
                                }}>
                                    <div style={{ fontSize: '14px', fontWeight: '600', color: '#10b981' }}>Est. Profit per Item</div>
                                    <div style={{ fontSize: '20px', fontWeight: '800', color: '#10b981' }}>
                                        {currency}{calculateProfit().profit}
                                        <span style={{ fontSize: '12px', opacity: 0.8, marginLeft: '8px' }}>
                                            ({calculateProfit().margin}%)
                                        </span>
                                    </div>
                                </div>
                            )}

                            <div style={{ gridColumn: '1 / -1', display: 'flex', gap: '16px', marginTop: '12px' }}>
                                <button type="button" onClick={() => setShowForm(false)} style={{ flex: 1, padding: '16px', borderRadius: '14px', border: '1px solid var(--border-card)', background: 'transparent', color: 'white', fontWeight: '700', cursor: 'pointer' }}>Cancel</button>
                                <button type="submit" className="btn-primary" style={{ flex: 2, padding: '16px' }}>{editing ? 'Update Product' : 'Save Product'}</button>
                            </div>
                        </form>
                    </div>
                </div>
            )}

            <div className="glass-card" style={{ overflow: 'hidden' }}>
                <div className="virtual-table-header">
                    <div style={{ flex: 3 }}>Product</div>
                    <div style={{ flex: 1.5 }}>Category</div>
                    <div style={{ flex: 1 }}>Price</div>
                    <div style={{ flex: 1.2 }}>Stock</div>
                    <div style={{ flex: 1.5, textAlign: 'right' }}>Actions</div>
                </div>
                
                <div style={{ height: '600px' }}>
                    {products.length === 0 ? (
                        <div style={{ padding: '80px', textAlign: 'center', color: 'var(--text-secondary)' }}>
                            No products found. Start by adding one!
                        </div>
                    ) : (
                        <List
                            style={{ height: 600, width: '100%' }}
                            rowCount={products.length}
                            rowHeight={72}
                            rowComponent={ProductRow}
                            rowProps={{ products, currency, openEditForm, handleDelete, userRole: user?.role }}
                        />
                    )}
                </div>
            </div>
        </div>
    );
}

// Sales View Component
function SalesView({ currency, user }) {
    const [sales, setSales] = useState([]);
    const [stats, setStats] = useState(null);

    const loadData = useCallback(async () => {
        try {
            const sales = await saleStore.getAll();
            const stats = await saleStore.getStats('today');

            // FIX: Filter out ghost sales with no items before rendering
            const validSales = sales.filter(s => Array.isArray(s.items) && s.items.length > 0);

            // Sort by date descending
            validSales.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));

            setSales(validSales.slice(0, 50));
            setStats(stats);
        } catch (err) {
            console.error('Failed to load sales:', err);
        }
    }, []);

    useEffect(() => {
        loadData();
    }, [loadData]);

    return (
        <div className="animate-fade-in">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '40px' }}>
                <div>
                    <h2 style={{ fontSize: '28px', fontWeight: '800', marginBottom: '4px' }}>Transaction History</h2>
                    <p style={{ color: 'var(--text-secondary)' }}>View and track your business sales</p>
                </div>
                <button
                    onClick={() => {
                        const csv = convertToCSV(sales, ['id', 'created_at', 'total_amount', 'payment_method', 'items']);
                        downloadCSV(csv, `sales_${new Date().toISOString().split('T')[0]}.csv`);
                    }}
                    className="btn-secondary"
                    style={{ padding: '12px 24px', display: 'flex', alignItems: 'center', gap: '8px' }}
                >
                    <span>📥</span> Export CSV
                </button>
            </div>

            {stats && (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '24px', marginBottom: '40px' }}>
                    <div className="stats-card">
                        <div style={{ fontSize: '14px', fontWeight: '700', color: 'var(--text-secondary)', marginBottom: '8px', textTransform: 'uppercase' }}>Daily Revenue</div>
                        <div style={{ fontSize: '32px', fontWeight: '900', color: '#818cf8' }}>{currency}{stats.total_revenue?.toLocaleString(undefined, { minimumFractionDigits: 2 }) || '0.00'}</div>
                        <div style={{ fontSize: '12px', color: '#10b981', marginTop: '4px', fontWeight: '700' }}>↑ 12% vs yesterday</div>
                    </div>
                    <div className="stats-card">
                        <div style={{ fontSize: '14px', fontWeight: '700', color: 'var(--text-secondary)', marginBottom: '8px', textTransform: 'uppercase' }}>Total Transactions</div>
                        <div style={{ fontSize: '32px', fontWeight: '900', color: '#f8fafc' }}>{stats.total_sales || 0}</div>
                        <div style={{ fontSize: '12px', color: 'var(--text-secondary)', marginTop: '4px' }}>Orders processed today</div>
                    </div>
                    <div className="stats-card">
                        <div style={{ fontSize: '14px', fontWeight: '700', color: 'var(--text-secondary)', marginBottom: '8px', textTransform: 'uppercase' }}>Average Order</div>
                        <div style={{ fontSize: '32px', fontWeight: '900', color: '#10b981' }}>{currency}{stats.avg_sale_amount?.toLocaleString(undefined, { minimumFractionDigits: 2 }) || '0.00'}</div>
                        <div style={{ fontSize: '12px', color: 'var(--text-secondary)', marginTop: '4px' }}>Revenue per customer</div>
                    </div>
                </div>
            )}

            <div className="glass-card" style={{ overflow: 'hidden' }}>
                <div className="virtual-table-header">
                    <div style={{ flex: 1.5 }}>ID / Date</div>
                    <div style={{ flex: 3 }}>Items</div>
                    <div style={{ flex: 1.5 }}>Payment</div>
                    <div style={{ flex: 1, textAlign: 'right' }}>Total</div>
                </div>
                
                <div style={{ height: '600px' }}>
                    {sales.length === 0 ? (
                        <div style={{ padding: '80px', textAlign: 'center', color: 'var(--text-secondary)' }}>
                            No transactions yet today.
                        </div>
                    ) : (
                        <List
                            style={{ height: 600, width: '100%' }}
                            rowCount={sales.length}
                            rowHeight={72}
                            rowComponent={SaleRow}
                            rowProps={{ sales, currency }}
                        />
                    )}
                </div>
            </div>
        </div>
    );
}

// Customers View Component (Debt Management)
function CustomersView({ currency, user }) {
    const [customers, setCustomers] = useState([]);
    const [selectedCustomer, setSelectedCustomer] = useState(null);
    const [customerSales, setCustomerSales] = useState([]);
    const [customerPayments, setCustomerPayments] = useState([]);
    const [paymentAmount, setPaymentAmount] = useState('');
    const [paymentMethod, setPaymentMethod] = useState('cash');
    const [search, setSearch] = useState('');
    const [loading, setLoading] = useState(true);

    useEffect(() => {
        loadData();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [search]); // Reload when search changes

    const loadData = async () => {
        try {
            const all = await customerStore.getAll();
            setCustomers(all.filter(c => c.name && c.name.toLowerCase().includes(search.toLowerCase())));
        } catch (err) {
            console.error('Failed to load customers:', err);
        } finally {
            setLoading(false);
        }
    };

    const handleSelectCustomer = async (customer) => {
        setSelectedCustomer(customer);
        try {
            const allSales = await saleStore.getAll();
            setCustomerSales(allSales.filter(s => s.customer_id === customer.id));
            const allPayments = await paymentStore.getAll();
            setCustomerPayments(allPayments.filter(p => p.customer_id === customer.id));
        } catch (err) {
            console.error('Failed to load customer details:', err);
        }
    };

    const handleRecordPayment = async (e) => {
        e.preventDefault();
        const amount = parseFloat(paymentAmount);
        if (!amount || amount <= 0 || !selectedCustomer) return;

        try {
            await savePayment({
                customer_id: selectedCustomer.id,
                amount: amount,
                payment_method: paymentMethod
            });

            const updatedCustomer = {
                ...selectedCustomer,
                total_debt: Math.max(0, (selectedCustomer.total_debt || 0) - amount)
            };
            await saveCustomer(updatedCustomer);

            setPaymentAmount('');
            setSelectedCustomer(updatedCustomer);
            loadData();

            const allPayments = await paymentStore.getAll();
            setCustomerPayments(allPayments.filter(p => p.customer_id === selectedCustomer.id));

            alert('Payment recorded successfully!');
        } catch (err) {
            alert('Failed to record payment');
        }
    };

    return (
        <div className="animate-fade-in">
            <div style={{ marginBottom: '40px' }}>
                <h2 style={{ fontSize: '28px', fontWeight: '800', marginBottom: '4px' }}>Customers</h2>
                <p style={{ color: 'var(--text-secondary)' }}>Manage accounts and store credit</p>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 450px', gap: '32px' }}>
                <div className="glass-card" style={{ padding: '24px' }}>
                    <div style={{ position: 'relative', marginBottom: '24px' }}>
                        <span style={{ position: 'absolute', left: '16px', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-secondary)' }}>🔍</span>
                        <input
                            type="text"
                            placeholder="Search customers..."
                            value={search}
                            onChange={(e) => setSearch(e.target.value)}
                            className="input-field"
                            style={{ paddingLeft: '44px', width: '100%' }}
                        />
                        {loading && (
                            <div style={{ position: 'absolute', right: '16px', top: '50%', transform: 'translateY(-50%)', fontSize: '12px', color: 'var(--text-secondary)' }}>
                                Loading...
                            </div>
                        )}
                    </div>

                    <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                        {customers.map(customer => (
                            <div
                                key={customer.id}
                                onClick={() => handleSelectCustomer(customer)}
                                className={`product-card ${selectedCustomer?.id === customer.id ? 'active' : ''}`}
                                style={{
                                    display: 'flex',
                                    justifyContent: 'space-between',
                                    alignItems: 'center',
                                    padding: '16px 24px',
                                    border: selectedCustomer?.id === customer.id ? '1px solid #818cf8' : '1px solid var(--border-card)',
                                    background: selectedCustomer?.id === customer.id ? 'rgba(129, 140, 248, 0.05)' : 'var(--bg-card)'
                                }}
                            >
                                <div>
                                    <div style={{ fontWeight: '800', fontSize: '16px' }}>{customer.name}</div>
                                    <div style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>{customer.phone || 'No phone'}</div>
                                </div>
                                <div style={{ textAlign: 'right' }}>
                                    <div style={{ fontSize: '18px', fontWeight: '900', color: customer.total_debt > 0 ? '#fb7185' : '#10b981' }}>
                                        {currency}{customer.total_debt?.toFixed(0) || 0}
                                    </div>
                                    <div style={{ fontSize: '10px', fontWeight: '700', textTransform: 'uppercase', color: 'var(--text-secondary)' }}>Balance</div>
                                </div>
                            </div>
                        ))}
                    </div>
                </div>

                <div className="glass-card" style={{ padding: '32px', position: 'sticky', top: '40px' }}>
                    {selectedCustomer ? (
                        <div className="animate-fade-in">
                            <h3 style={{ fontSize: '24px', fontWeight: '800', marginBottom: '8px' }}>{selectedCustomer.name}</h3>
                            <p style={{ color: 'var(--text-secondary)', marginBottom: '32px' }}>{selectedCustomer.phone}</p>

                            <div style={{ background: 'rgba(255,255,255,0.02)', borderRadius: '20px', padding: '24px', marginBottom: '32px', border: '1px solid var(--border-card)' }}>
                                <div style={{ color: 'var(--text-secondary)', fontSize: '13px', fontWeight: '700', textTransform: 'uppercase', marginBottom: '8px' }}>Outstanding Debt</div>
                                <div style={{ fontSize: '40px', fontWeight: '900', color: selectedCustomer.total_debt > 0 ? '#fb7185' : '#10b981' }}>{currency}{selectedCustomer.total_debt?.toFixed(2) || '0.00'}</div>
                            </div>

                            <form onSubmit={handleRecordPayment} style={{ marginBottom: '40px' }}>
                                <h4 style={{ fontSize: '14px', fontWeight: '800', textTransform: 'uppercase', marginBottom: '16px', color: 'var(--text-secondary)' }}>Record Payment</h4>
                                <div style={{ display: 'flex', gap: '12px' }}>
                                    <input
                                        type="number"
                                        placeholder="Amount"
                                        value={paymentAmount}
                                        onChange={(e) => setPaymentAmount(e.target.value)}
                                        className="input-field"
                                        style={{ flex: 1 }}
                                    />
                                    <select
                                        value={paymentMethod}
                                        onChange={(e) => setPaymentMethod(e.target.value)}
                                        className="input-field"
                                        style={{ width: '140px' }}
                                    >
                                        <option value="cash">Cash</option>
                                        <option value="debit">Debit Card</option>
                                        <option value="credit">Credit Card</option>
                                        <option value="mobile">Mobile Money</option>
                                        <option value="transfer">Bank Transfer</option>
                                    </select>
                                    <button type="submit" className="btn-primary" style={{ padding: '0 24px' }}>Pay</button>
                                </div>
                            </form>

                            <div style={{ borderTop: '1px solid rgba(255,255,255,0.05)', paddingTop: '32px' }}>
                                <h4 style={{ fontSize: '14px', fontWeight: '800', textTransform: 'uppercase', marginBottom: '20px' }}>Recent Activity</h4>
                                <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
                                    {customerSales.slice(0, 5).map(sale => (
                                        <div key={sale.id} style={{ display: 'flex', justifyContent: 'space-between', fontSize: '13px' }}>
                                            <div>
                                                <div style={{ fontWeight: '700' }}>Credit Sale #{sale.id.slice(-4).toUpperCase()}</div>
                                                <div style={{ color: 'var(--text-secondary)', fontSize: '11px' }}>{new Date(sale.created_at).toLocaleDateString()}</div>
                                            </div>
                                            <div style={{ fontWeight: '800', color: '#fb7185' }}>+{currency}{(sale?.total_amount || 0).toFixed(0)}</div>
                                        </div>
                                    ))}
                                    {customerPayments.slice(0, 5).map(payment => (
                                        <div key={payment.id} style={{ display: 'flex', justifyContent: 'space-between', fontSize: '13px' }}>
                                            <div>
                                                <div style={{ fontWeight: '700' }}>Payment Received</div>
                                                <div style={{ color: 'var(--text-secondary)', fontSize: '11px' }}>{new Date(payment.created_at).toLocaleDateString()}</div>
                                            </div>
                                            <div style={{ fontWeight: '800', color: '#10b981' }}>-{currency}{(payment?.amount || 0).toFixed(0)}</div>
                                        </div>
                                    ))}
                                </div>
                            </div>
                        </div>
                    ) : (
                        <div style={{ height: '400px', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', opacity: 0.3 }}>
                            <div style={{ fontSize: '64px', marginBottom: '24px' }}>👤</div>
                            <p style={{ fontWeight: '700' }}>Select a customer to view details</p>
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
}

// Settings View Component
function SettingsView({ currency, setCurrency, user }) {
    const [symbol, setSymbol] = useState(currency);
    const [saving, setSaving] = useState(false);

    const handleSave = async (e) => {
        e.preventDefault();
        setSaving(true);
        try {
            await saveSettings('currency_symbol', symbol);
            setCurrency(symbol);
            alert('Settings saved successfully!');
        } catch (err) {
            console.error('Failed to save settings:', err);
            alert('Failed to save settings');
        } finally {
            setSaving(false);
        }
    };

    return (
        <div className="animate-fade-in" style={{ maxWidth: '600px' }}>
            <div style={{ marginBottom: '40px' }}>
                <h2 style={{ fontSize: '28px', fontWeight: '800', marginBottom: '4px' }}>Settings</h2>
                <p style={{ color: 'var(--text-secondary)' }}>Customize your POS experience</p>
            </div>

            <div className="glass-card" style={{ padding: '40px' }}>
                <form onSubmit={handleSave}>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '24px' }}>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                            <label style={{ fontSize: '14px', fontWeight: '700', color: 'var(--text-secondary)', textTransform: 'uppercase' }}>Currency Symbol</label>
                            <p style={{ fontSize: '13px', color: 'var(--text-secondary)', marginBottom: '8px' }}>Used for all price displays across the system.</p>
                            <input
                                type="text"
                                value={symbol}
                                onChange={(e) => setSymbol(e.target.value)}
                                className="input-field"
                                placeholder="e.g. $, UGX, KES"
                                maxLength={5}
                                required
                                style={{ fontSize: '18px', fontWeight: '700' }}
                            />
                        </div>

                        <div style={{ background: 'rgba(99, 102, 241, 0.05)', padding: '16px', borderRadius: '12px', border: '1px solid rgba(99, 102, 241, 0.1)' }}>
                            <p style={{ fontSize: '13px', color: '#818cf8', margin: 0 }}>
                                <strong>Tip:</strong> These settings are automatically synced to the cloud and available on all your devices.
                            </p>
                        </div>

                        <button
                            type="submit"
                            disabled={saving}
                            className="btn-primary"
                            style={{ height: '56px', fontSize: '16px' }}
                        >
                            {saving ? 'Saving...' : 'Save Settings'}
                        </button>
                    </div>
                </form>
            </div>
        </div>
    );
}

// Staff Management View Component
function StaffView({ user }) {
    const [staff, setStaff] = useState([]);
    const [loading, setLoading] = useState(true);
    const [showAddForm, setShowAddForm] = useState(false);
    const [newStaff, setNewStaff] = useState({ email: '', phone: '', password: '', role: 'cashier' });
    const { showToast } = useToast();
    
    const [workerStats, setWorkerStats] = useState({});
    const [selectedWorker, setSelectedWorker] = useState(null);
    const [workerDetail, setWorkerDetail] = useState(null);
    const [loadingDetail, setLoadingDetail] = useState(false);

    const loadStaff = useCallback(async () => {
        try {
            const [staffData, statsData] = await Promise.all([
                authApi.listStaff(),
                analyticsApi.workers(1) // Get today's stats
            ]);

            setStaff(staffData || []);

            // Map stats by cashier_id for easy lookup
            const statsMap = statsData.reduce((acc, s) => {
                acc[s.cashier_id] = s;
                return acc;
            }, {});
            setWorkerStats(statsMap);
        } catch (err) {
            console.error('Failed to load staff:', err);
            showToast('Failed to load staff metrics', 'error');
        } finally {
            setLoading(false);
        }
    }, [showToast]);

    useEffect(() => {
        loadStaff();
    }, [loadStaff]);

     const handleWorkerClick = async (member) => {
         try {
             const stats = workerStats[member.id] || { orders_processed: 0, revenue_generated: 0, avg_order_value: 0 };
             setSelectedWorker({ ...member, ...stats, cashier_id: member.id });
             setLoadingDetail(true);
             const details = await analyticsApi.workerDetails(member.id, 1);
             setWorkerDetail(details);
         } catch (err) {
             console.error('Failed to load worker details:', err);
             showToast('Failed to load detailed worker data', 'error');
             setWorkerDetail(null);
         } finally {
             setLoadingDetail(false);
         }
     };

    const closeWorkerModal = () => {
        setSelectedWorker(null);
        setWorkerDetail(null);
    };

    const handleAddStaff = async (e) => {
        e.preventDefault();
        try {
            await authApi.registerStaff(newStaff);
            showToast('Staff member added successfully!', 'success');
            setShowAddForm(false);
            setNewStaff({ email: '', phone: '', password: '', role: 'cashier' });
            loadStaff();
        } catch (err) {
            showToast(err.message || 'Failed to add staff member', 'error');
        }
    };

    if (loading) return <div style={{ padding: '40px', textAlign: 'center', color: 'var(--text-secondary)' }}>Loading staff management...</div>;

    const formatCurrency = (val) => {
        return (user?.currency || '$') + new Intl.NumberFormat().format(val || 0);
    };

    return (
        <div className="animate-fade-in">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '40px' }}>
                <div>
                    <h2 style={{ fontSize: '28px', fontWeight: '800', marginBottom: '4px' }}>Staff & Performance</h2>
                    <p style={{ color: 'var(--text-secondary)' }}>Manage your team and track their daily contributions</p>
                </div>
                <button 
                    onClick={() => setShowAddForm(true)} 
                    className="btn-primary"
                    style={{ padding: '12px 24px', display: 'flex', alignItems: 'center', gap: '8px' }}
                >
                    <span>➕</span> Add Staff Member
                </button>
            </div>

            {showAddForm && (
                <div className="modal-overlay" style={{ zIndex: 1100 }}>
                    <div className="glass-card animate-slide-up" style={{ padding: '40px', width: '100%', maxWidth: '440px' }}>
                        <h3 style={{ fontSize: '24px', fontWeight: '800', marginBottom: '24px' }}>Add Staff Member</h3>
                        <form onSubmit={handleAddStaff} style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                                <label style={{ fontSize: '14px', fontWeight: '600', color: 'var(--text-secondary)' }}>Email Address</label>
                                <input
                                    type="email"
                                    required
                                    value={newStaff.email}
                                    onChange={e => setNewStaff({...newStaff, email: e.target.value})}
                                    placeholder="staff@example.com"
                                    className="input-field"
                                />
                            </div>
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                                <label style={{ fontSize: '14px', fontWeight: '600', color: 'var(--text-secondary)' }}>Phone Number <span style={{ fontWeight: '400', opacity: 0.6 }}>(Optional)</span></label>
                                <input
                                    type="tel"
                                    value={newStaff.phone}
                                    onChange={e => setNewStaff({...newStaff, phone: e.target.value})}
                                    placeholder="+1 555-123-4567"
                                    className="input-field"
                                />
                            </div>
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                                <label style={{ fontSize: '14px', fontWeight: '600', color: 'var(--text-secondary)' }}>Initial Password</label>
                                <input
                                    type="password"
                                    required
                                    value={newStaff.password}
                                    onChange={e => setNewStaff({...newStaff, password: e.target.value})}
                                    placeholder="Min. 6 characters"
                                    className="input-field"
                                />
                            </div>
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                                <label style={{ fontSize: '14px', fontWeight: '600', color: 'var(--text-secondary)' }}>Role</label>
                                <select 
                                    className="input-field"
                                    value={newStaff.role}
                                    onChange={e => setNewStaff({...newStaff, role: e.target.value})}
                                >
                                    <option value="cashier">Cashier</option>
                                    <option value="owner">Co-Owner (Full Access)</option>
                                </select>
                            </div>
                            <div style={{ display: 'flex', gap: '12px', marginTop: '12px' }}>
                                <button type="button" onClick={() => setShowAddForm(false)} style={{ flex: 1, padding: '14px', borderRadius: '12px', border: '1px solid var(--border-card)', background: 'transparent', color: 'white', fontWeight: '700', cursor: 'pointer' }}>Cancel</button>
                                <button type="submit" className="btn-primary" style={{ flex: 2, padding: '14px' }}>Create Account</button>
                            </div>
                        </form>
                    </div>
                </div>
            )}

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(320px, 1fr))', gap: '24px' }}>
                {staff.map(member => {
                    const stats = workerStats[member.id] || { orders_processed: 0, revenue_generated: 0 };
                    return (
                        <div key={member.id} className="glass-card" style={{ padding: '24px', transition: 'all 0.3s' }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '20px' }}>
                                <div style={{ display: 'flex', gap: '16px', alignItems: 'center' }}>
                                    <div style={{ width: '48px', height: '48px', borderRadius: '14px', background: member.role === 'owner' ? 'var(--accent-gradient)' : 'rgba(16, 185, 129, 0.1)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: '800', color: member.role === 'owner' ? 'white' : '#10b981', fontSize: '18px' }}>
                                        {member.email[0].toUpperCase()}
                                    </div>
                                    <div>
                                        <div style={{ fontWeight: '800', fontSize: '16px' }}>{member.email.split('@')[0]}</div>
                                        <span style={{ 
                                            padding: '2px 8px', 
                                            borderRadius: '6px', 
                                            fontSize: '10px', 
                                            fontWeight: '800',
                                            textTransform: 'uppercase',
                                            background: member.role === 'owner' ? 'rgba(129, 140, 248, 0.15)' : 'rgba(16, 185, 129, 0.1)',
                                            color: member.role === 'owner' ? '#818cf8' : '#10b981'
                                        }}>
                                            {member.role}
                                        </span>
                                        {member.phone && (
                                            <div style={{ fontSize: '12px', color: 'var(--text-secondary)', marginTop: '4px' }}>
                                                📞 {member.phone}
                                            </div>
                                        )}
                                    </div>
                                </div>
                                <div style={{ textAlign: 'right' }}>
                                    <div style={{ fontSize: '10px', color: 'var(--text-secondary)', fontWeight: '700', textTransform: 'uppercase' }}>Status</div>
                                    <div style={{ fontSize: '12px', color: '#10b981', fontWeight: '700' }}>● Active</div>
                                </div>
                            </div>

                            <div style={{ background: 'rgba(255,255,255,0.02)', borderRadius: '12px', padding: '16px', marginBottom: '20px', display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                                <div>
                                    <div style={{ fontSize: '10px', color: 'var(--text-secondary)', fontWeight: '700', textTransform: 'uppercase' }}>Today's Sales</div>
                                    <div style={{ fontSize: '18px', fontWeight: '900' }}>{stats.orders_processed}</div>
                                </div>
                                <div>
                                    <div style={{ fontSize: '10px', color: 'var(--text-secondary)', fontWeight: '700', textTransform: 'uppercase' }}>Today's Revenue</div>
                                    <div style={{ fontSize: '18px', fontWeight: '900', color: '#818cf8' }}>{formatCurrency(stats.revenue_generated)}</div>
                                </div>
                            </div>

                            <button 
                                onClick={() => handleWorkerClick(member)}
                                className="btn-secondary"
                                style={{ width: '100%', padding: '10px', borderRadius: '10px', fontSize: '13px', fontWeight: '700' }}
                            >
                                View Detailed Report
                            </button>
                        </div>
                    );
                })}
                {staff.length === 0 && (
                    <div style={{ gridColumn: '1 / -1', padding: '80px', textAlign: 'center', color: 'var(--text-secondary)' }}>
                        <div style={{ fontSize: '48px', marginBottom: '16px' }}>👥</div>
                        <h3 style={{ fontSize: '20px', fontWeight: '800', color: 'white' }}>No team members yet</h3>
                        <p>Invite your cashiers to start tracking their performance.</p>
                    </div>
                )}
            </div>

            {/* Worker Detail Modal (Replicated from Analytics for consistency) */}
            {selectedWorker && (
                <div className="modal-overlay" style={{ zIndex: 1200 }} onClick={closeWorkerModal}>
                    <div 
                        className="glass-card animate-fade-in" 
                        style={{ 
                            width: '100%', maxWidth: '600px', padding: '40px', background: '#0f172a',
                            border: '1px solid rgba(129, 140, 248, 0.2)', boxShadow: '0 25px 50px -12px rgba(0,0,0,0.5)'
                        }}
                        onClick={e => e.stopPropagation()}
                    >
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '32px' }}>
                            <div>
                                <h3 style={{ fontSize: '24px', fontWeight: '800', marginBottom: '4px' }}>Worker Shift Report</h3>
                                <p style={{ color: 'var(--text-secondary)' }}>Detailed performance for {selectedWorker.email}</p>
                            </div>
                            <button onClick={closeWorkerModal} style={{ background: 'none', border: 'none', color: 'var(--text-secondary)', cursor: 'pointer', fontSize: '24px' }}>&times;</button>
                        </div>

                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '20px', marginBottom: '40px' }}>
                            <div className="stats-card" style={{ padding: '16px' }}>
                                <div style={{ fontSize: '10px', color: 'var(--text-secondary)', textTransform: 'uppercase', marginBottom: '4px' }}>Orders</div>
                                <div style={{ fontSize: '20px', fontWeight: '800' }}>{selectedWorker.orders_processed}</div>
                            </div>
                            <div className="stats-card" style={{ padding: '16px' }}>
                                <div style={{ fontSize: '10px', color: 'var(--text-secondary)', textTransform: 'uppercase', marginBottom: '4px' }}>Avg Value</div>
                                <div style={{ fontSize: '20px', fontWeight: '800', color: '#10b981' }}>{formatCurrency(selectedWorker.avg_order_value || 0)}</div>
                            </div>
                            <div className="stats-card" style={{ padding: '16px' }}>
                                <div style={{ fontSize: '10px', color: 'var(--text-secondary)', textTransform: 'uppercase', marginBottom: '4px' }}>Total Revenue</div>
                                <div style={{ fontSize: '20px', fontWeight: '800', color: '#818cf8' }}>{formatCurrency(selectedWorker.revenue_generated)}</div>
                            </div>
                        </div>

                        <div style={{ marginBottom: '32px' }}>
                            <h4 style={{ fontSize: '14px', fontWeight: '700', marginBottom: '16px', textTransform: 'uppercase', color: 'var(--text-secondary)' }}>Top Products Sold Today</h4>
                            {loadingDetail ? (
                                <div style={{ padding: '20px', textAlign: 'center', color: 'var(--text-secondary)' }}>Loading details...</div>
                            ) : workerDetail?.topProducts?.length > 0 ? (
                                <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                                    {workerDetail.topProducts.map((p, idx) => (
                                        <div key={idx} style={{ display: 'flex', justifyContent: 'space-between', padding: '12px', background: 'rgba(255,255,255,0.02)', borderRadius: '8px' }}>
                                            <span style={{ fontWeight: '600' }}>{p.product_name}</span>
                                            <div style={{ display: 'flex', gap: '16px' }}>
                                                <span style={{ color: 'var(--text-secondary)' }}>x{p.count}</span>
                                                <span style={{ fontWeight: '700', color: '#10b981' }}>{formatCurrency(p.revenue)}</span>
                                            </div>
                                        </div>
                                    ))}
                                </div>
                            ) : (
                                <div style={{ padding: '20px', textAlign: 'center', color: 'var(--text-secondary)', fontSize: '14px' }}>No product data found for today.</div>
                            )}
                        </div>

                        <div style={{ display: 'flex', gap: '16px' }}>
                            <button 
                                className="btn-primary" 
                                style={{ flex: 1, padding: '12px', borderRadius: '12px' }}
                                onClick={() => window.print()}
                            >
                                Print Shift Summary
                            </button>
                            <button 
                                className="btn-secondary" 
                                style={{ flex: 1, padding: '12px', borderRadius: '12px' }}
                                onClick={closeWorkerModal}
                            >
                                Close Report
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}
