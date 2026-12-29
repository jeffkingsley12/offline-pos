const { nanoid } = require('nanoid');
const { recordTransaction, ACCOUNTS } = require('../services/ledgerService');
const { logAction } = require('../services/auditService');
const { getMasterDb } = require('../lib/masterDb');
const { PNCounter } = require('../lib/crdt');
const { serverHLC, HLC } = require('../lib/hlc');

/**
 * Executes an atomic sale: validates stock, decrements inventory, 
 * saves the order, and records ledger entries in a single transaction.
 */
function createAtomicSale(db, { saleData, saleItems, saleId = null, userId = null, tenantId = null, skipTransaction = false, hlc: providedHlc = null }) {
    const processedItems = [];
    const finalSaleId = saleId || nanoid();
    
    // Resolve the authoritative HLC and Node ID for this transaction.
    // If providedHlc is present (synced sale), we use the client's node ID for the decrement
    // so that it merges idempotently with the client's local state.
    const hlc = providedHlc ? serverHLC.update(providedHlc) : serverHLC.now();
    const eventNodeId = providedHlc ? HLC.parse(providedHlc).node : 'server';
    
    let totalCost = 0;

    const execute = (items) => {

        for (const item of items) {
            // 1. Authoritative Stock Check (Inside Transaction)
            // FIX: Added `id`, `selling_unit`, and `unit_conversion` to the SELECT so
            // that (a) product_id in processedItems is correctly set from the authoritative
            // DB row instead of being `undefined`, and (b) the redundant second query
            // below (previously fetching the same fields again) is eliminated entirely,
            // removing an N+1 pattern inside the transaction.
            const product = db.prepare(
                'SELECT id, stock, name, price, wholesale_price, moq, cost_price, selling_unit, unit_conversion, stock_crdt, updated_hlc FROM products WHERE id = ?'
            ).get(item.product_id);

            if (!product) {
                const err = new Error(`Product not found: ${item.product_id}`);
                err.code = 'NOT_FOUND';
                throw err;
            }

            // Reject placeholder products created during incomplete sync
            if (!product.name || product.name === 'Unknown Product') {
                const err = new Error(`Invalid product (ID: ${item.product_id}). Please check product data.`);
                err.code = 'INVALID_PRODUCT';
                throw err;
            }

            if (product.stock < item.quantity) {
                const err = new Error(`Insufficient stock for ${product.name}`);
                err.code = 'INSUFFICIENT_STOCK';
                throw err;
            }

            // 2. Decrement Inventory
            // FIX: Use the server's current time for `updated_at` instead of
            // `saleData.created_at`.  For offline/synced sales, `saleData.created_at`
            // is a past client timestamp, which caused the products table's `updated_at`
            // column to move backwards in time, breaking time-based change detection.
            const serverNow = new Date().toISOString();
            console.log(`🔍 [DEBUG createAtomicSale] DEDUCTING: product=${item.product_id}, name=${product.name}, oldStock=${product.stock}, qty=${item.quantity}`);
            
            // CRITICAL: Update stock_crdt so the deduction is persistent across causal syncs
            let crdt;
            if (product.stock_crdt) {
                try {
                    crdt = PNCounter.fromJSON(JSON.parse(product.stock_crdt));
                } catch (e) {
                    crdt = new PNCounter();
                    crdt.increment('initial', product.stock, product.updated_hlc || HLC.ZERO);
                }
            } else {
                crdt = new PNCounter();
                crdt.increment('initial', product.stock, product.updated_hlc || HLC.ZERO);
            }
            
            crdt.decrement(eventNodeId, item.quantity, hlc);
            
            db.prepare('UPDATE products SET stock = stock - ?, stock_crdt = ?, updated_at = ?, updated_hlc = ? WHERE id = ?')
              .run(item.quantity, JSON.stringify(crdt.toJSON()), serverNow, hlc, item.product_id);

            const itemCost = (product.cost_price || 0) * item.quantity;
            totalCost += itemCost;

            const effectivePrice = (saleData.sale_mode === 'wholesale' && product.wholesale_price > 0)
                ? product.wholesale_price
                : product.price;

            processedItems.push({
                ...item,
                // FIX: was `product.id` but `id` was not in the original SELECT, making
                // this `undefined`. Now `id` is explicitly selected above so this is correct.
                product_id: product.id,
                product_name: product.name,  // Explicitly include product name
                unit_price: effectivePrice,
                price: effectivePrice, // For frontend Receipt backwards-compatibility
                unit_cost: product.cost_price || 0,
                total_cost: itemCost,
                total_price: effectivePrice * item.quantity,
                // Carry forward unit metadata for the inventory transaction below
                _selling_unit: product.selling_unit,
                _unit_conversion: product.unit_conversion
            });
        }

        // 3. Insert Sale Header
        // Authoritatively compute cash and balance to ensure double-entry integrity
        let amountPaid = saleData.amount_paid || 0;
        let changeGiven = saleData.change_given || 0;
        let netCashReceived = amountPaid - changeGiven;
        
        // Prevent negative balances (overpayments not recorded as change)
        if (netCashReceived > saleData.total_amount) {
            changeGiven = amountPaid - saleData.total_amount;
            netCashReceived = saleData.total_amount;
        }
        
        const authoritativeBalance = saleData.total_amount - netCashReceived;

        db.prepare(`
            INSERT INTO sales (id, tenant_id, total_amount, paid_amount, change_amount, amount_paid, change_given, balance, payment_method, sale_mode, cashier_id, customer_id, created_at, updated_hlc) 
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            finalSaleId, 
            tenantId || saleData.tenant_id || 'unknown',
            saleData.total_amount, 
            amountPaid,
            changeGiven,
            amountPaid,
            changeGiven,
            authoritativeBalance,
            saleData.payment_method || 'cash',
            saleData.sale_mode || 'retail',
            saleData.cashier_id || null,
            saleData.customer_id || null,
            saleData.created_at,
            hlc
        );

        // 4. Insert Sale Items with Multi-Unit Support
        const itemStmt = db.prepare(`
            INSERT INTO sale_items (id, sale_id, product_id, quantity, quantity_base, unit_type, 
                                    unit_price, price_per_unit, unit_cost, total_price, total_cost)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);

        const invTxStmt = db.prepare(`
            INSERT INTO inventory_transactions
            (id, product_id, type, quantity, quantity_change, quantity_display, unit_price, total_value,
             reference_id, reference_type, created_by, created_at, updated_hlc)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);

        for (const item of processedItems) {
            const itemId = nanoid();
            const unitType = item.unit_type || 'selling';
            const quantityBase = item.quantity_base || item.quantity;
            const pricePerUnit = item.price_per_unit || item.unit_price;
            
            itemStmt.run(
                itemId, finalSaleId, item.product_id, 
                item.quantity, quantityBase, unitType,
                item.unit_price, pricePerUnit, item.unit_cost, 
                item.total_price, item.total_cost
            );

            // FIX: Use the unit fields fetched in the initial product query instead of
            // issuing a second per-item SELECT.  The previous code re-queried
            // `selling_unit` and `unit_conversion` inside this loop, causing an N+1
            // pattern (one extra DB round-trip per sale item inside a transaction).
            const sellingUnit = item._selling_unit;
            const unitConversion = item._unit_conversion || 1;
            const displayQty = unitType === 'selling' 
                ? item.quantity 
                : item.quantity / unitConversion;
            
            invTxStmt.run(
                nanoid(), item.product_id, 'SALE', -quantityBase, -quantityBase, -displayQty,
                pricePerUnit, item.total_price,
                finalSaleId, 'sale', userId, saleData.created_at,
                hlc
            );
        }

        // 5. 🏦 LEDGER ACCOUNTING (Double Entry)
        const entries = [
            {
                accountId: ACCOUNTS.SALES,
                type: 'CREDIT',
                amount: saleData.total_amount,
                description: `Sale ${finalSaleId}`
            }
        ];

        // Cash component (net of change given)
        if (netCashReceived > 0) {
            entries.push({
                accountId: ACCOUNTS.CASH,
                type: 'DEBIT',
                amount: netCashReceived,
                description: `Cash received for Sale ${finalSaleId}`
            });
        }

        // Accounts Receivable component (Credit)
        if (authoritativeBalance > 0) {
            entries.push({
                accountId: ACCOUNTS.AR,
                type: 'DEBIT',
                amount: authoritativeBalance,
                description: `Credit balance for Sale ${finalSaleId}`
            });
        }

        // Entries for Inventory and COGS
        entries.push(
            {
                accountId: ACCOUNTS.INVENTORY,
                type: 'CREDIT',
                amount: totalCost,
                description: `Inventory reduction for Sale ${finalSaleId}`
            },
            {
                accountId: ACCOUNTS.COGS,
                type: 'DEBIT',
                amount: totalCost,
                description: `Cost of goods sold for Sale ${finalSaleId}`
            }
        );

        recordTransaction(db, {
            referenceType: 'SALE',
            referenceId: finalSaleId,
            entries,
            hlc
        });

        // 6. Outbox Event for Analytics (Transactional)
        // Only create outbox event if we have items for analytics
        // If items are missing (e.g., from sync with unresolved products), skip analytics ingestion
        if (processedItems.length > 0) {
            const eventId = nanoid();
            // Strip internal metadata fields (_selling_unit, _unit_conversion) from the outbox payload
            const outboxItems = processedItems.map(({ _selling_unit, _unit_conversion, ...rest }) => rest);
            const payload = JSON.stringify({
                sale: { id: finalSaleId, total_amount: saleData.total_amount, cashier_id: saleData.cashier_id, created_at: saleData.created_at },
                items: outboxItems
            });

            db.prepare(`
                INSERT INTO outbox_events (id, type, payload, created_at)
                VALUES (?, 'sale.created', ?, ?)
            `).run(eventId, payload, saleData.created_at);
        } else {
            console.warn(`⚠️ Sale ${finalSaleId} has no valid items for analytics outbox event`);
        }
        
        // 7. Audit Log
        logAction(db, {
            tenantId,
            userId,
            action: 'CREATE_SALE',
            entityType: 'sale',
            entityId: finalSaleId,
            payload: { total_amount: saleData.total_amount, items_count: processedItems.length }
        });

        // Strip internal metadata before returning to callers
        const publicItems = processedItems.map(({ _selling_unit, _unit_conversion, ...rest }) => rest);
        return { id: finalSaleId, ...saleData, items: publicItems };
    };

    // Conditionally wrap in transaction
    if (skipTransaction) {
        return execute(saleItems);
    } else {
        return db.transaction(execute)(saleItems);
    }
}

module.exports = { createAtomicSale };
