const { nanoid } = require('nanoid');
const AppError = require('../lib/error/AppError');

/**
 * Marketplace Service - Handles cross-tenant B2B operations
 * These functions are shared between the REST API and the Sync Protocol
 */

async function executeDispatch(masterDb, order, now, payload) {
    const { dispatch_notes, dispatched_items } = payload;

    // Actually deduct stock from supplier's marketplace listing inventory
    // The stock was reserved during order creation, but now it's actually leaving the warehouse
    const items = masterDb.prepare(`
        SELECT * FROM marketplace_order_items WHERE order_id = ?
    `).all(order.id);

    masterDb.transaction(() => {
        for (const item of items) {
            const dispatchQty = dispatched_items?.find(di => di.item_id === item.id)?.quantity_dispatched
                || item.quantity_ordered;

            // Deduct from actual stock and release the reservation
            // stock_total -= qty (stock actually leaves warehouse)
            // stock_reserved -= qty (release the reservation)
            // stock_available stays same (both decreased equally)
            const updateResult = masterDb.prepare(`
                UPDATE marketplace_listings
                SET stock_total = stock_total - ?,
                    stock_reserved = MAX(0, stock_reserved - ?),
                    updated_at = ?
                WHERE id = ? AND stock_total >= ?
            `).run(dispatchQty, dispatchQty, now, item.listing_id, dispatchQty);

            if (updateResult.changes === 0) {
                throw new AppError(
                    `Insufficient stock for ${item.product_name}. Stock may have been adjusted.`,
                    400,
                    'INSUFFICIENT_STOCK'
                );
            }
        }

        // Update order items with dispatched quantities
        for (const item of dispatched_items || []) {
            masterDb.prepare(`
                UPDATE marketplace_order_items
                SET quantity_dispatched = ?, status = 'dispatched', updated_at = ?
                WHERE id = ? AND order_id = ?
            `).run(item.quantity_dispatched, now, item.item_id, order.id);
        }

        // Update order
        masterDb.prepare(`
            UPDATE marketplace_orders 
            SET status = 'dispatched', 
                dispatch_notes = ?,
                updated_at = ?
            WHERE id = ?
        `).run(dispatch_notes || null, now, order.id);
    })();
    
    // Emit sync event to retailer (creates inbound delivery)
    const eventId = nanoid();
    const updatedItems = masterDb.prepare(`
        SELECT * FROM marketplace_order_items WHERE order_id = ?
    `).all(order.id);
    
    masterDb.prepare(`
        INSERT INTO marketplace_sync_events (
            id, event_type, target_tenant_id, source_order_id, payload, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
        eventId,
        'ORDER_DISPATCHED',
        order.retailer_tenant_id,
        order.id,
        JSON.stringify({
            order_id: order.id,
            dispatch_notes: dispatch_notes,
            items: updatedItems.map(i => ({
                product_id: i.product_id,
                product_name: i.product_name,
                unit_price: i.unit_price,
                quantity_dispatched: i.quantity_dispatched
            })),
            total_amount: order.total_amount
        }),
        'pending',
        now
    );
    
    // Update supplier stats (time to dispatch)
    const hoursToDispatch = (new Date(now) - new Date(order.created_at)) / (1000 * 60 * 60);
    masterDb.prepare(`
        UPDATE marketplace_suppliers
        SET avg_dispatch_hours = COALESCE(
            (avg_dispatch_hours * total_orders + ?) / (total_orders + 1), 
            ?
        ),
        total_orders = total_orders + 1,
        updated_at = ?
        WHERE id = ?
    `).run(hoursToDispatch, hoursToDispatch, now, order.supplier_id);
    
    return {
        message: 'Order dispatched. Retailer notified to expect delivery.',
        sync_event_id: eventId
    };
}

async function executeReceive(masterDb, order, now, payload) {
    const { rating, review } = payload;
    
    // Update all items as received
    masterDb.prepare(`
        UPDATE marketplace_order_items
        SET quantity_received = quantity_dispatched,
            status = 'received',
            updated_at = ?
        WHERE order_id = ?
    `).run(now, order.id);
    
    // Update order
    masterDb.prepare(`
        UPDATE marketplace_orders 
        SET status = 'fulfilled',
            actual_delivery_date = ?,
            retailer_rating = ?,
            retailer_review = ?,
            updated_at = ?
        WHERE id = ?
    `).run(now, rating || null, review || null, now, order.id);
    
    // Update supplier success stats
    masterDb.prepare(`
        UPDATE marketplace_suppliers
        SET successful_orders = successful_orders + 1,
            rating = COALESCE(
                (rating * (successful_orders) + ?) / (successful_orders + 1),
                rating
            ),
            updated_at = ?
        WHERE id = ?
    `).run(rating || 5, now, order.supplier_id);
    
    // Emit fulfillment event
    const eventId = nanoid();
    masterDb.prepare(`
        INSERT INTO marketplace_sync_events (
            id, event_type, target_tenant_id, source_order_id, payload, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
        eventId,
        'ORDER_FULFILLED',
        order.supplier_tenant_id, // notify supplier
        order.id,
        JSON.stringify({
            order_id: order.id,
            rating: rating,
            review: review
        }),
        'pending',
        now
    );
    
    return {
        message: 'Order fulfilled. Stock can now be received into inventory.',
        sync_event_id: eventId
    };
}

module.exports = {
    executeDispatch,
    executeReceive
};
