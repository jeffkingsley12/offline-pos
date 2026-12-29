import React, { useState } from 'react';
import './Receipt.css';
import { generateEscPosBuffer, directSerialPrint, kickCashDrawer } from '../utils/escpos';

const Receipt = ({ sale, businessName, currency, onClose, isModal = false }) => {
    const [paperWidth, setPaperWidth] = useState(() => localStorage.getItem('receipt_roll_width') || '80mm');
    const [printStatus, setPrintStatus] = useState(null);
    const [isPrinting, setIsPrinting] = useState(false);

    if (!sale) return null;

    const totalItems = sale.items?.reduce((sum, item) => sum + (item.quantity || 1), 0) || 0;

    const handleWidthChange = (width) => {
        setPaperWidth(width);
        localStorage.setItem('receipt_roll_width', width);
    };

    const handleDirectPrint = async () => {
        setIsPrinting(true);
        setPrintStatus(null);
        try {
            const cols = paperWidth === '58mm' ? 32 : 48;
            const buffer = generateEscPosBuffer({
                sale,
                businessName: businessName || 'POS PRO',
                currency: currency || '$',
                width: cols,
                kickDrawer: false,
                cut: true
            });
            await directSerialPrint(buffer);
            setPrintStatus({ type: 'success', text: 'Receipt printed successfully!' });
        } catch (err) {
            console.error('ESC/POS direct print failed:', err);
            setPrintStatus({ 
                type: 'error', 
                text: err.message || 'Direct print failed. You can use standard browser print.' 
            });
        } finally {
            setIsPrinting(false);
        }
    };

    const handleKickDrawer = async () => {
        try {
            const res = await kickCashDrawer();
            if (res.success) {
                setPrintStatus({ type: 'success', text: 'Cash drawer opened' });
            } else {
                setPrintStatus({ type: 'error', text: res.message });
            }
        } catch (err) {
            setPrintStatus({ type: 'error', text: 'Could not open drawer: ' + err.message });
        }
    };

    const receiptContent = (
        <div className={`receipt-container receipt-${paperWidth}`}>
            <div className="receipt-header">
                <h1 className="business-name">{businessName || 'POS PRO'}</h1>
                <p className="receipt-info">Official Receipt</p>
                <p className="receipt-id">#{(sale.id || '00000000').slice(-8).toUpperCase()}</p>
                <p className="receipt-date">{new Date(sale.created_at || Date.now()).toLocaleString()}</p>
            </div>

            <div className="receipt-divider"></div>

            <table className="receipt-table">
                <thead>
                    <tr>
                        <th align="left">Item</th>
                        <th align="center">Qty</th>
                        <th align="right">Price</th>
                        <th align="right">Total</th>
                    </tr>
                </thead>
                <tbody>
                    {sale.items?.map((item, index) => (
                        <tr key={index}>
                            <td style={{ wordBreak: 'break-word' }}>{item?.name || item?.product_name || 'Item'}</td>
                            <td align="center">{item?.quantity || 1}</td>
                            <td align="right">{currency}{(item?.price || item?.unit_price || 0).toFixed(0)}</td>
                            <td align="right">{currency}{((item?.price || item?.unit_price || 0) * (item?.quantity || 1)).toFixed(0)}</td>
                        </tr>
                    ))}
                </tbody>
            </table>

            <div className="receipt-divider"></div>

            <div className="receipt-summary">
                <div className="summary-row">
                    <span>Total Items:</span>
                    <span>{totalItems}</span>
                </div>
                <div className="summary-row total">
                    <span>GRAND TOTAL:</span>
                    <span>{currency}{(sale?.total_amount || 0).toFixed(0)}</span>
                </div>
                <div className="summary-row">
                    <span>Payment Method:</span>
                    <span style={{ textTransform: 'capitalize' }}>{sale.payment_method || 'Cash'}</span>
                </div>
                {sale.amount_paid !== undefined && (
                    <div className="summary-row">
                        <span>Paid:</span>
                        <span>{currency}{Number(sale.amount_paid).toFixed(0)}</span>
                    </div>
                )}
                {sale.change_given !== undefined && Number(sale.change_given) > 0 && (
                    <div className="summary-row">
                        <span>Change:</span>
                        <span>{currency}{Number(sale.change_given).toFixed(0)}</span>
                    </div>
                )}
            </div>

            <div className="receipt-footer">
                <p>Thank you for your business!</p>
                <p>Powered by POS PRO</p>
            </div>
        </div>
    );

    if (isModal) {
        return (
            <div className="receipt-modal-backdrop">
                <div className="receipt-modal-card">
                    <div className="receipt-modal-header">
                        <h3>Receipt Preview</h3>
                        <div className="receipt-width-selector">
                            <button
                                type="button"
                                className={`btn-width ${paperWidth === '58mm' ? 'active' : ''}`}
                                onClick={() => handleWidthChange('58mm')}
                            >
                                58mm
                            </button>
                            <button
                                type="button"
                                className={`btn-width ${paperWidth === '80mm' ? 'active' : ''}`}
                                onClick={() => handleWidthChange('80mm')}
                            >
                                80mm
                            </button>
                        </div>
                        {onClose && (
                            <button className="receipt-close-btn" onClick={onClose}>✕</button>
                        )}
                    </div>

                    <div className="receipt-modal-scroll">
                        {receiptContent}
                    </div>

                    {printStatus && (
                        <div className={`receipt-status-banner ${printStatus.type}`}>
                            {printStatus.text}
                        </div>
                    )}

                    <div className="receipt-modal-actions">
                        <button
                            type="button"
                            className="btn-escpos-print"
                            onClick={handleDirectPrint}
                            disabled={isPrinting}
                        >
                            🖨️ {isPrinting ? 'Printing...' : 'Direct ESC/POS Print'}
                        </button>
                        <button
                            type="button"
                            className="btn-browser-print"
                            onClick={() => window.print()}
                        >
                            📄 Browser Print
                        </button>
                        <button
                            type="button"
                            className="btn-drawer-kick"
                            onClick={handleKickDrawer}
                            title="Pulse cash drawer kick pin via serial printer"
                        >
                            💵 Open Drawer
                        </button>
                    </div>
                </div>

                {/* Print container for window.print() */}
                <div className="print-only">
                    {receiptContent}
                </div>
            </div>
        );
    }

    // Default inline/hidden print mode
    return (
        <div className="print-only">
            {receiptContent}
        </div>
    );
};

export default Receipt;
