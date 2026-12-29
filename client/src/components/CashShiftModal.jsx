import React, { useState, useEffect, useCallback } from 'react';
import { cashShiftsApi } from '../utils/api';
import { kickCashDrawer } from '../utils/escpos';

export default function CashShiftModal({ isOpen, onClose, currency = '$', onShiftUpdated }) {
    const [loading, setLoading] = useState(true);
    const [actionLoading, setActionLoading] = useState(false);
    const [currentShift, setCurrentShift] = useState(null);
    const [transactions, setTransactions] = useState([]);
    const [registers, setRegisters] = useState([]);
    const [selectedRegisterId, setSelectedRegisterId] = useState('');
    
    // View modes: 'view' | 'open' | 'pay_in' | 'pay_out' | 'close'
    const [mode, setMode] = useState('view');
    
    // Form fields
    const [openingBalance, setOpeningBalance] = useState('');
    const [txAmount, setTxAmount] = useState('');
    const [txDescription, setTxDescription] = useState('');
    const [actualClosingBalance, setActualClosingBalance] = useState('');
    const [discrepancyNote, setDiscrepancyNote] = useState('');
    const [error, setError] = useState(null);
    const [successMessage, setSuccessMessage] = useState(null);

    const loadShiftData = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
            const shiftRes = await cashShiftsApi.getCurrentShift();
            if (shiftRes && shiftRes.open_shift) {
                setCurrentShift(shiftRes.open_shift);
                setTransactions(shiftRes.transactions || []);
                setMode('view');
            } else {
                setCurrentShift(null);
                setTransactions([]);
                setMode('open');

                // Load registers
                const regRes = await cashShiftsApi.getRegisters();
                let regs = Array.isArray(regRes) ? regRes : [];
                if (regs.length === 0) {
                    // Automatically provision default register
                    try {
                        const created = await cashShiftsApi.createRegister({ name: 'Main Register' });
                        regs = [created];
                    } catch (e) {
                        console.warn('Failed to auto-create register:', e);
                    }
                }
                setRegisters(regs);
                if (regs.length > 0) {
                    setSelectedRegisterId(regs[0].id);
                }
            }
        } catch (err) {
            console.error('Failed to load cash shift data:', err);
            setError(err.message || 'Failed to load register status');
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        if (isOpen) {
            loadShiftData();
        }
    }, [isOpen, loadShiftData]);

    const handleOpenShift = async (e) => {
        e.preventDefault();
        const floatVal = parseFloat(openingBalance);
        if (isNaN(floatVal) || floatVal < 0) {
            setError('Please enter a valid opening float amount');
            return;
        }
        if (!selectedRegisterId) {
            setError('Please select a register');
            return;
        }

        setActionLoading(true);
        setError(null);
        try {
            await cashShiftsApi.openShift({
                register_id: selectedRegisterId,
                opening_balance: floatVal
            });
            setSuccessMessage('Register opened successfully!');
            setOpeningBalance('');
            await loadShiftData();
            if (onShiftUpdated) onShiftUpdated();
        } catch (err) {
            setError(err.message || 'Failed to open shift');
        } finally {
            setActionLoading(false);
        }
    };

    const handleCashTransaction = async (type) => {
        const amt = parseFloat(txAmount);
        if (!amt || amt <= 0) {
            setError('Please enter a valid positive amount');
            return;
        }

        setActionLoading(true);
        setError(null);
        try {
            if (type === 'pay_in') {
                await cashShiftsApi.payIn(currentShift.id, {
                    amount: amt,
                    description: txDescription || 'Cash Drop / Float Addition'
                });
                setSuccessMessage('Cash In recorded');
            } else {
                await cashShiftsApi.payOut(currentShift.id, {
                    amount: amt,
                    description: txDescription || 'Cash Out / Payout'
                });
                setSuccessMessage('Cash Out recorded');
            }
            setTxAmount('');
            setTxDescription('');
            setMode('view');
            await loadShiftData();
            if (onShiftUpdated) onShiftUpdated();
        } catch (err) {
            setError(err.message || `Failed to record ${type}`);
        } finally {
            setActionLoading(false);
        }
    };

    const handleCloseShift = async (e) => {
        e.preventDefault();
        const actualCount = parseFloat(actualClosingBalance);
        if (isNaN(actualCount) || actualCount < 0) {
            setError('Please enter the actual cash counted in the drawer');
            return;
        }

        setActionLoading(true);
        setError(null);
        try {
            const res = await cashShiftsApi.closeShift(currentShift.id, {
                actual_closing_balance: actualCount,
                discrepancy_note: discrepancyNote || null
            });
            const discrepancy = res.discrepancy || 0;
            const discText = discrepancy === 0 ? 'Balanced' : (discrepancy > 0 ? `+${currency}${discrepancy} Over` : `-${currency}${Math.abs(discrepancy)} Short`);
            setSuccessMessage(`Shift closed! Drawer was ${discText}.`);
            setActualClosingBalance('');
            setDiscrepancyNote('');
            await loadShiftData();
            if (onShiftUpdated) onShiftUpdated();
        } catch (err) {
            setError(err.message || 'Failed to close shift');
        } finally {
            setActionLoading(false);
        }
    };

    const handleDrawerKick = async () => {
        try {
            const res = await kickCashDrawer();
            if (res.success) {
                setSuccessMessage('Cash drawer kicked');
            } else {
                setError(res.message);
            }
        } catch (err) {
            setError(err.message);
        }
    };

    if (!isOpen) return null;

    const opening = currentShift?.opening_balance || 0;
    const cashIn = currentShift?.total_cash_in || 0;
    const cashOut = currentShift?.total_cash_out || 0;
    const cashSales = currentShift?.total_cash_sales || 0;
    const cashRefunds = currentShift?.total_cash_refunds || 0;
    const expectedDrawer = opening + cashSales - cashRefunds + cashIn - cashOut;

    return (
        <div className="modal-overlay" style={{ zIndex: 1100 }}>
            <div className="glass-card animate-slide-up" style={{ padding: '28px', width: '100%', maxWidth: '520px', maxHeight: '90vh', overflowY: 'auto' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '20px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                        <span style={{ fontSize: '24px' }}>💵</span>
                        <div>
                            <h3 style={{ margin: 0, fontSize: '20px', fontWeight: '800' }}>
                                Cash Register & Shift
                            </h3>
                            <p style={{ margin: 0, fontSize: '12px', color: 'var(--text-secondary)' }}>
                                {currentShift ? `Register: ${currentShift.register_name || 'Main Register'}` : 'Register Closed'}
                            </p>
                        </div>
                    </div>
                    <button 
                        onClick={onClose}
                        style={{ background: 'transparent', border: 'none', color: 'var(--text-secondary)', fontSize: '20px', cursor: 'pointer' }}
                    >
                        ✕
                    </button>
                </div>

                {error && (
                    <div style={{ padding: '10px 14px', borderRadius: '8px', background: 'rgba(239, 68, 68, 0.15)', color: '#f87171', fontSize: '13px', marginBottom: '16px' }}>
                        {error}
                    </div>
                )}
                {successMessage && (
                    <div style={{ padding: '10px 14px', borderRadius: '8px', background: 'rgba(16, 185, 129, 0.15)', color: '#34d399', fontSize: '13px', marginBottom: '16px' }}>
                        {successMessage}
                    </div>
                )}

                {loading ? (
                    <div style={{ padding: '30px', textAlign: 'center', color: 'var(--text-secondary)' }}>
                        Checking register status...
                    </div>
                ) : mode === 'open' && !currentShift ? (
                    /* Open Shift Form */
                    <form onSubmit={handleOpenShift} style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
                        <div style={{ padding: '12px', borderRadius: '10px', background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.08)' }}>
                            <p style={{ margin: '0 0 6px 0', fontSize: '13px', fontWeight: '600' }}>Starting a New Shift</p>
                            <p style={{ margin: 0, fontSize: '12px', color: 'var(--text-secondary)' }}>
                                Enter the opening cash float in the drawer to begin recording cash sales.
                            </p>
                        </div>

                        {registers.length > 1 && (
                            <div>
                                <label style={{ fontSize: '13px', fontWeight: '600', color: 'var(--text-secondary)' }}>Register</label>
                                <select 
                                    className="input-field" 
                                    style={{ marginTop: '6px' }}
                                    value={selectedRegisterId}
                                    onChange={e => setSelectedRegisterId(e.target.value)}
                                >
                                    {registers.map(r => (
                                        <option key={r.id} value={r.id}>{r.name}</option>
                                    ))}
                                </select>
                            </div>
                        )}

                        <div>
                            <label style={{ fontSize: '13px', fontWeight: '600', color: 'var(--text-secondary)' }}>
                                Opening Cash Float ({currency})
                            </label>
                            <input
                                type="number"
                                step="any"
                                min="0"
                                required
                                autoFocus
                                value={openingBalance}
                                onChange={e => setOpeningBalance(e.target.value)}
                                placeholder="e.g. 50000"
                                className="input-field"
                                style={{ marginTop: '6px', fontSize: '16px', fontWeight: 'bold' }}
                            />
                        </div>

                        <div style={{ display: 'flex', gap: '10px', marginTop: '8px' }}>
                            <button
                                type="button"
                                onClick={handleDrawerKick}
                                className="btn-secondary"
                                style={{ flex: 1, padding: '12px' }}
                            >
                                💵 Open Drawer
                            </button>
                            <button
                                type="submit"
                                disabled={actionLoading}
                                className="btn-primary"
                                style={{ flex: 2, padding: '12px', fontWeight: '700' }}
                            >
                                {actionLoading ? 'Opening...' : 'Start Shift'}
                            </button>
                        </div>
                    </form>
                ) : mode === 'pay_in' || mode === 'pay_out' ? (
                    /* Cash In / Out Form */
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
                        <h4 style={{ margin: 0, fontSize: '16px', fontWeight: '700', color: mode === 'pay_in' ? '#34d399' : '#f87171' }}>
                            {mode === 'pay_in' ? '➕ Cash In (Drawer Addition)' : '➖ Cash Out (Payout / Drop)'}
                        </h4>

                        <div>
                            <label style={{ fontSize: '13px', fontWeight: '600', color: 'var(--text-secondary)' }}>
                                Amount ({currency})
                            </label>
                            <input
                                type="number"
                                step="any"
                                min="0.01"
                                required
                                autoFocus
                                value={txAmount}
                                onChange={e => setTxAmount(e.target.value)}
                                placeholder="0.00"
                                className="input-field"
                                style={{ marginTop: '6px', fontSize: '16px', fontWeight: 'bold' }}
                            />
                        </div>

                        <div>
                            <label style={{ fontSize: '13px', fontWeight: '600', color: 'var(--text-secondary)' }}>
                                Reason / Description
                            </label>
                            <input
                                type="text"
                                value={txDescription}
                                onChange={e => setTxDescription(e.target.value)}
                                placeholder={mode === 'pay_in' ? 'e.g. Added 500 coin roll' : 'e.g. Supplier payment, lunch float'}
                                className="input-field"
                                style={{ marginTop: '6px' }}
                            />
                        </div>

                        <div style={{ display: 'flex', gap: '10px', marginTop: '8px' }}>
                            <button
                                type="button"
                                onClick={() => setMode('view')}
                                className="btn-secondary"
                                style={{ flex: 1, padding: '12px' }}
                            >
                                Cancel
                            </button>
                            <button
                                type="button"
                                disabled={actionLoading}
                                onClick={() => handleCashTransaction(mode)}
                                className={mode === 'pay_in' ? 'btn-primary' : 'btn-secondary'}
                                style={{
                                    flex: 2,
                                    padding: '12px',
                                    fontWeight: '700',
                                    background: mode === 'pay_out' ? '#ef4444' : undefined,
                                    borderColor: mode === 'pay_out' ? '#ef4444' : undefined
                                }}
                            >
                                {actionLoading ? 'Saving...' : (mode === 'pay_in' ? 'Confirm Cash In' : 'Confirm Cash Out')}
                            </button>
                        </div>
                    </div>
                ) : mode === 'close' ? (
                    /* Blind Close Shift Form */
                    <form onSubmit={handleCloseShift} style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
                        <div style={{ padding: '12px', borderRadius: '10px', background: 'rgba(239, 68, 68, 0.08)', border: '1px solid rgba(239, 68, 68, 0.2)' }}>
                            <p style={{ margin: '0 0 6px 0', fontSize: '13px', fontWeight: '700', color: '#f87171' }}>Closing Register Shift</p>
                            <p style={{ margin: 0, fontSize: '12px', color: 'var(--text-secondary)' }}>
                                Count all physical cash in your drawer and enter the total below. The system will verify against sales and receipts.
                            </p>
                        </div>

                        <div>
                            <label style={{ fontSize: '13px', fontWeight: '600', color: 'var(--text-secondary)' }}>
                                Actual Cash Counted ({currency})
                            </label>
                            <input
                                type="number"
                                step="any"
                                min="0"
                                required
                                autoFocus
                                value={actualClosingBalance}
                                onChange={e => setActualClosingBalance(e.target.value)}
                                placeholder="0.00"
                                className="input-field"
                                style={{ marginTop: '6px', fontSize: '18px', fontWeight: 'bold' }}
                            />
                        </div>

                        <div>
                            <label style={{ fontSize: '13px', fontWeight: '600', color: 'var(--text-secondary)' }}>
                                Discrepancy Note (Optional)
                            </label>
                            <textarea
                                value={discrepancyNote}
                                onChange={e => setDiscrepancyNote(e.target.value)}
                                placeholder="e.g. Register short by 500 due to change shortage"
                                className="input-field"
                                rows={2}
                                style={{ marginTop: '6px', resize: 'vertical' }}
                            />
                        </div>

                        <div style={{ display: 'flex', gap: '10px', marginTop: '8px' }}>
                            <button
                                type="button"
                                onClick={() => setMode('view')}
                                className="btn-secondary"
                                style={{ flex: 1, padding: '12px' }}
                            >
                                Back
                            </button>
                            <button
                                type="button"
                                onClick={handleDrawerKick}
                                className="btn-secondary"
                                style={{ flex: 1, padding: '12px' }}
                            >
                                💵 Open Drawer
                            </button>
                            <button
                                type="submit"
                                disabled={actionLoading}
                                className="btn-primary"
                                style={{ flex: 2, padding: '12px', fontWeight: '700', background: '#dc2626' }}
                            >
                                {actionLoading ? 'Closing...' : 'Close & Lock Shift'}
                            </button>
                        </div>
                    </form>
                ) : (
                    /* Active Shift Overview (mode === 'view') */
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
                        {/* Summary Grid */}
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
                            <div style={{ padding: '12px', background: 'rgba(255,255,255,0.03)', borderRadius: '10px', border: '1px solid rgba(255,255,255,0.06)' }}>
                                <div style={{ fontSize: '11px', color: 'var(--text-secondary)', textTransform: 'uppercase' }}>Opening Float</div>
                                <div style={{ fontSize: '18px', fontWeight: '800', marginTop: '4px' }}>
                                    {currency}{opening.toLocaleString()}
                                </div>
                            </div>
                            <div style={{ padding: '12px', background: 'rgba(255,255,255,0.03)', borderRadius: '10px', border: '1px solid rgba(255,255,255,0.06)' }}>
                                <div style={{ fontSize: '11px', color: 'var(--text-secondary)', textTransform: 'uppercase' }}>Cash Sales</div>
                                <div style={{ fontSize: '18px', fontWeight: '800', marginTop: '4px', color: '#34d399' }}>
                                    +{currency}{cashSales.toLocaleString()}
                                </div>
                            </div>
                            <div style={{ padding: '12px', background: 'rgba(255,255,255,0.03)', borderRadius: '10px', border: '1px solid rgba(255,255,255,0.06)' }}>
                                <div style={{ fontSize: '11px', color: 'var(--text-secondary)', textTransform: 'uppercase' }}>Cash In (Drops)</div>
                                <div style={{ fontSize: '18px', fontWeight: '800', marginTop: '4px', color: '#60a5fa' }}>
                                    +{currency}{cashIn.toLocaleString()}
                                </div>
                            </div>
                            <div style={{ padding: '12px', background: 'rgba(255,255,255,0.03)', borderRadius: '10px', border: '1px solid rgba(255,255,255,0.06)' }}>
                                <div style={{ fontSize: '11px', color: 'var(--text-secondary)', textTransform: 'uppercase' }}>Cash Out (Payouts)</div>
                                <div style={{ fontSize: '18px', fontWeight: '800', marginTop: '4px', color: '#f87171' }}>
                                    -{currency}{cashOut.toLocaleString()}
                                </div>
                            </div>
                        </div>

                        {/* Expected Balance Banner */}
                        <div style={{ padding: '14px', borderRadius: '10px', background: 'rgba(99, 102, 241, 0.1)', border: '1px solid rgba(99, 102, 241, 0.25)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                            <div>
                                <div style={{ fontSize: '12px', color: '#a5b4fc', fontWeight: '600' }}>EXPECTED IN DRAWER</div>
                                <div style={{ fontSize: '20px', fontWeight: '900', color: '#fff' }}>
                                    {currency}{expectedDrawer.toLocaleString()}
                                </div>
                            </div>
                            <button
                                type="button"
                                onClick={handleDrawerKick}
                                className="btn-secondary"
                                style={{ padding: '8px 14px', fontSize: '12px' }}
                            >
                                💵 Kick Drawer
                            </button>
                        </div>

                        {/* Quick Shift Actions */}
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
                            <button
                                type="button"
                                onClick={() => { setError(null); setSuccessMessage(null); setMode('pay_in'); }}
                                className="btn-secondary"
                                style={{ padding: '12px', fontWeight: '600', borderColor: 'rgba(52, 211, 153, 0.3)' }}
                            >
                                ➕ Cash In
                            </button>
                            <button
                                type="button"
                                onClick={() => { setError(null); setSuccessMessage(null); setMode('pay_out'); }}
                                className="btn-secondary"
                                style={{ padding: '12px', fontWeight: '600', borderColor: 'rgba(248, 113, 113, 0.3)' }}
                            >
                                ➖ Cash Out
                            </button>
                        </div>

                        {/* Recent Drawer Transactions */}
                        {transactions.length > 0 && (
                            <div style={{ marginTop: '6px' }}>
                                <div style={{ fontSize: '12px', fontWeight: '700', color: 'var(--text-secondary)', marginBottom: '8px' }}>
                                    Recent Drawer Movements
                                </div>
                                <div style={{ maxHeight: '140px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '6px' }}>
                                    {transactions.slice(0, 5).map(tx => (
                                        <div key={tx.id} style={{ display: 'flex', justifyContent: 'space-between', padding: '6px 10px', background: 'rgba(255,255,255,0.02)', borderRadius: '6px', fontSize: '12px' }}>
                                            <span style={{ color: 'var(--text-secondary)' }}>{tx.description}</span>
                                            <span style={{ fontWeight: '700', color: tx.amount > 0 ? '#34d399' : '#f87171' }}>
                                                {tx.amount > 0 ? '+' : ''}{currency}{Math.abs(tx.amount).toLocaleString()}
                                            </span>
                                        </div>
                                    ))}
                                </div>
                            </div>
                        )}

                        {/* End Shift Button */}
                        <button
                            type="button"
                            onClick={() => { setError(null); setSuccessMessage(null); setMode('close'); }}
                            className="btn-secondary"
                            style={{ padding: '12px', fontWeight: '700', color: '#f87171', borderColor: 'rgba(239, 68, 68, 0.3)', marginTop: '8px' }}
                        >
                            🛑 End Shift & Count Register
                        </button>
                    </div>
                )}
            </div>
        </div>
    );
}
