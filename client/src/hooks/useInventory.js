import { useState, useCallback, useEffect, useRef } from 'react';
import { inventoryApi } from '../utils/api';
import { useToast } from '../components/Toast';

/**
 * useInventory - Manage inventory transactions and multi-unit stock.
 *
 * Features:
 * - Record stock additions (purchases)
 * - Record stock removals (adjustments, damage)
 * - View transaction history per product
 * - Get low stock alerts
 * - Inventory valuation reports
 *
 * LOADING STATE
 * -------------
 * Previously a single shared `loading` boolean was used for all operations.
 * If two operations overlapped, `setLoading(false)` from whichever finished
 * first would clear the spinner while the other was still in-flight.
 *
 * Each operation now tracks its own loading state via a ref-counted semaphore:
 * `loading` is true when any operation is in flight, false when all are idle.
 */
export function useInventory() {
    const { showToast } = useToast();

    // Ref-counted semaphore — increment on start, decrement on finish.
    // `loading` is true when the counter > 0.
    const activeOpsRef = useRef(0);
    const [loading, setLoading] = useState(false);

    const beginOp = useCallback(() => {
        activeOpsRef.current += 1;
        setLoading(true);
    }, []);

    const endOp = useCallback(() => {
        activeOpsRef.current = Math.max(0, activeOpsRef.current - 1);
        if (activeOpsRef.current === 0) setLoading(false);
    }, []);

    const [transactions, setTransactions] = useState([]);
    const [lowStock, setLowStock]         = useState([]);
    const [valuation, setValuation]       = useState(null);

    /**
     * Fetch transaction history for a product.
     */
    const getTransactions = useCallback(async (productId, options = {}) => {
        beginOp();
        try {
            const data = await inventoryApi.getTransactions(productId, options);
            setTransactions(data.transactions || []);
            return data;
        } catch (err) {
            showToast(`Failed to fetch transactions: ${err.message}`, 'error');
            throw err;
        } finally {
            endOp();
        }
    }, [showToast, beginOp, endOp]);

    /**
     * Add stock (purchase or receiving inventory).
     *
     * @param {Object} params
     * @param {string} params.productId
     * @param {number} params.quantity   - quantity to add
     * @param {string} params.unitType   - 'selling' or 'base'
     * @param {number} [params.unitPrice] - price per unit
     * @param {string} [params.notes]    - transaction notes
     */
    const addStock = useCallback(async ({ productId, quantity, unitType = 'selling', unitPrice, notes }) => {
        beginOp();
        try {
            const result = await inventoryApi.addStock({ productId, quantity, unitType, unitPrice, notes });
            showToast(`Added ${quantity} units. New stock: ${result.displayStock} ${result.unit}`, 'success');
            return result;
        } catch (err) {
            showToast(`Failed to add stock: ${err.message}`, 'error');
            throw err;
        } finally {
            endOp();
        }
    }, [showToast, beginOp, endOp]);

    /**
     * Remove stock (adjustment, damage, etc.).
     *
     * @param {Object} params
     * @param {string} params.productId
     * @param {number} params.quantity  - quantity to remove
     * @param {string} params.unitType  - 'selling' or 'base'
     * @param {string} [params.reason] - reason for removal
     * @param {string} [params.notes]  - additional notes
     */
    const removeStock = useCallback(async ({ productId, quantity, unitType = 'selling', reason, notes }) => {
        beginOp();
        try {
            const result = await inventoryApi.removeStock({ productId, quantity, unitType, reason, notes });
            showToast(`Removed ${quantity} units. New stock: ${result.displayStock} ${result.unit}`, 'success');
            return result;
        } catch (err) {
            if (err.message?.includes('Insufficient stock')) {
                showToast(`Cannot remove: ${err.message}`, 'warning');
            } else {
                showToast(`Failed to remove stock: ${err.message}`, 'error');
            }
            throw err;
        } finally {
            endOp();
        }
    }, [showToast, beginOp, endOp]);

    /**
     * Fetch low stock alerts.
     * Does NOT set the shared `loading` flag — this is a background fetch and
     * should not block UI interactions.
     */
    const fetchLowStock = useCallback(async () => {
        try {
            const data = await inventoryApi.getLowStock();
            setLowStock(data);
            return data;
        } catch (err) {
            console.error('Low stock fetch error:', err);
            return [];
        }
    }, []);

    /**
     * Fetch inventory valuation report.
     */
    const fetchValuation = useCallback(async () => {
        beginOp();
        try {
            const data = await inventoryApi.getValuation();
            setValuation(data);
            return data;
        } catch (err) {
            showToast(`Failed to fetch valuation: ${err.message}`, 'error');
            throw err;
        } finally {
            endOp();
        }
    }, [showToast, beginOp, endOp]);

    // Auto-fetch low stock on mount.
    useEffect(() => {
        fetchLowStock();
    }, [fetchLowStock]);

    return {
        loading,
        transactions,
        lowStock,
        valuation,
        getTransactions,
        addStock,
        removeStock,
        fetchLowStock,
        fetchValuation
    };
}

/**
 * useUnitConversion - Helper for multi-unit price/quantity calculations.
 */
export function useUnitConversion(product) {
    const baseUnit    = product?.base_unit       || 'pcs';
    const sellingUnit = product?.selling_unit    || 'pcs';
    const conversion  = product?.unit_conversion || 1;

    const toBase    = useCallback((sellingQty) => Math.round(sellingQty * conversion), [conversion]);
    const toSelling = useCallback((baseQty)    => baseQty / conversion,                [conversion]);

    const format = useCallback((quantity, unit = 'selling') => {
        const display   = unit === 'selling' ? toSelling(quantity) : quantity;
        const unitLabel = unit === 'selling' ? sellingUnit : baseUnit;
        const decimals  = conversion === 1 ? 0 : 2;
        return `${display.toFixed(decimals)} ${unitLabel}`;
    }, [toSelling, conversion, sellingUnit, baseUnit]);

    const pricePerBase = useCallback((sellingPrice) => Math.round(sellingPrice / conversion), [conversion]);

    return { baseUnit, sellingUnit, conversion, toBase, toSelling, format, pricePerBase };
}
