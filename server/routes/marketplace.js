/**
 * Marketplace Routes - B2B Supply Chain State Machine
 * 
 * Implements strictly governed order transitions with side effects:
 * - Every status change triggers sync events
 * - Partial fulfillment supported
 * - Auto-expiry via cron (24h SLA)
 * - Supplier rating integration
 */

const express = require('express');
const router = express.Router();
const { nanoid } = require('nanoid');
const marketplaceService = require('../services/marketplaceService');
const { requireAuth } = require('../middleware/auth');
const AppError = require('../lib/error/AppError');
const asyncHandler = require('../middleware/asyncHandler');
const { getMasterDb } = require('../lib/masterDb');
const { checkTenantAccess } = require('../middleware/billing');

// Apply auth
router.use(requireAuth);

// ═══════════════════════════════════════════════════════════════
// STATE MACHINE CONFIGURATION
// ═══════════════════════════════════════════════════════════════

const VALID_TRANSITIONS = {
    'pending': ['accepted', 'rejected', 'expired', 'canceled'],
    'accepted': ['dispatched', 'canceled'],
    'dispatched': ['fulfilled', 'fulfilled_partial', 'disputed'],
    'fulfilled': [], // terminal
    'fulfilled_partial': [], // terminal
    'rejected': [], // terminal
    'expired': [], // terminal
    'canceled': [], // terminal
    'disputed': ['fulfilled', 'fulfilled_partial', 'canceled'] // resolution paths
};

const STATE_ACTIONS = {
    'ACCEPT': 'accepted',
    'REJECT': 'rejected',
    'DISPATCH': 'dispatched',
    'RECEIVE': 'fulfilled',
    'RECEIVE_PARTIAL': 'fulfilled_partial',
    'CANCEL': 'canceled',
    'EXPIRE': 'expired',
    'DISPUTE': 'disputed'
};

// ═══════════════════════════════════════════════════════════════
// SUPPLIER MANAGEMENT (Wholesaler Side)
// ═══════════════════════════════════════════════════════════════

/**
 * POST /marketplace/supplier/register
 * Register as a marketplace supplier (wholesaler)
 */
// FIX: Added the missing closing `)` for router.post(). Previously every
// asyncHandler-wrapped route in this file was terminated with `})` instead
// of `}))`, leaving `router.post(` open.  JavaScript's ASI then consumed the
// next router call as an extra argument rather than a separate statement,
// producing incorrect routing and impossible-to-debug argument-count mismatches.
router.post('/supplier/register', checkTenantAccess, asyncHandler(async (req, res) => {
    const masterDb = getMasterDb();
    const { name, description, contact_phone, contact_email, location,
            delivery_areas, min_order_amount } = req.body;

    // FIX: Validate required `name` field — previously the INSERT would fail
    // with a SQLite NOT NULL constraint violation and return a 500 instead of
    // a clear 400 validation error.
    if (!name || typeof name !== 'string' || !name.trim()) {
        throw new AppError('Supplier name is required', 400, 'VALIDATION_ERROR');
    }

    const id = nanoid();
    const now = new Date().toISOString();
    
    masterDb.prepare(`
        INSERT INTO marketplace_suppliers (
            id, tenant_id, name, description, contact_phone, contact_email,
            location, delivery_areas, min_order_amount, rating, is_active,
            total_orders, successful_orders, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
        id,
        req.user.tenantId,
        name.trim(),
        description || null,
        contact_phone || null,
        contact_email || null,
        location || null,
        JSON.stringify(delivery_areas || []),
        min_order_amount || 0,
        5.0, // initial rating
        1, // active
        0, 0,
        now, now
    );
    
    res.json({
        success: true,
        supplier_id: id,
        message: 'Supplier registered successfully'
    });
}));

/**
 * GET /marketplace/suppliers
 * List available suppliers (retailer view)
 */
router.get('/suppliers', checkTenantAccess, async (req, res) => {
    try {
        const masterDb = getMasterDb();
        const { location, min_rating } = req.query;
        
        let query = `
            SELECT s.*, t.name as tenant_name
            FROM marketplace_suppliers s
            JOIN tenants t ON s.tenant_id = t.id
            WHERE s.is_active = 1
        `;
        const params = [];
        
        if (location) {
            query += ` AND s.location LIKE ?`;
            params.push(`%${location}%`);
        }
        
        if (min_rating !== undefined) {
            // FIX: Validate min_rating before using it in a query.  The previous
            // code called `parseFloat(min_rating)` unconditionally and pushed the
            // result without checking for NaN.  A value like `min_rating=abc`
            // would evaluate to NaN and the WHERE clause `s.rating >= NaN` would
            // match no rows silently instead of returning a 400.
            const parsedRating = parseFloat(min_rating);
            if (isNaN(parsedRating) || parsedRating < 0 || parsedRating > 5) {
                return res.status(400).json({ error: 'min_rating must be a number between 0 and 5' });
            }
            query += ` AND s.rating >= ?`;
            params.push(parsedRating);
        }
        
        query += ` ORDER BY s.rating DESC, s.total_orders DESC`;
        
        const suppliers = masterDb.prepare(query).all(...params);
        
        res.json({
            suppliers: suppliers.map(s => ({
                ...s,
                delivery_areas: JSON.parse(s.delivery_areas || '[]')
            }))
        });
    } catch (err) {
        console.error('❌ Failed to list suppliers:', err);
        res.status(500).json({ error: 'Failed to fetch suppliers' });
    }
});

// ═══════════════════════════════════════════════════════════════
// LISTING MANAGEMENT (Supplier Products for Retailers)
// ═══════════════════════════════════════════════════════════════

/**
 * POST /marketplace/listings
 * Create a new listing (supplier only)
 */
router.post('/listings', checkTenantAccess, asyncHandler(async (req, res) => {
    const masterDb = getMasterDb();
    const { product_id, product_name, description, unit_price, stock_total } = req.body;

    // FIX: Validate required listing fields before hitting the DB.
    if (!product_name || typeof product_name !== 'string' || !product_name.trim()) {
        throw new AppError('product_name is required', 400, 'VALIDATION_ERROR');
    }
    if (typeof unit_price !== 'number' || isNaN(unit_price) || unit_price < 0) {
        throw new AppError('unit_price must be a non-negative number', 400, 'VALIDATION_ERROR');
    }
    
    // Verify this user is a registered supplier
    const supplier = masterDb.prepare(`
        SELECT * FROM marketplace_suppliers 
        WHERE tenant_id = ? AND is_active = 1
    `).get(req.user.tenantId);
    
    if (!supplier) {
        throw new AppError('You must register as a supplier first', 403);
    }
    
    const id = nanoid();
    const now = new Date().toISOString();
    
    masterDb.prepare(`
        INSERT INTO marketplace_listings (
            id, supplier_id, tenant_id, product_id, product_name,
            description, unit_price, stock_total, stock_reserved, stock_available,
            is_active, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
        id,
        supplier.id,
        req.user.tenantId,
        product_id,
        product_name.trim(),
        description || null,
        unit_price,
        stock_total || 0,
        0, // stock_reserved starts at 0
        stock_total || 0, // stock_available = total initially
        1,
        now, now
    );
    
    res.json({
        success: true,
        listing_id: id,
        message: 'Listing created successfully'
    });
}));

/**
 * GET /marketplace/listings
 * Browse available products (retailer view)
 */
router.get('/listings', checkTenantAccess, asyncHandler(async (req, res) => {
    const masterDb = getMasterDb();
    const { supplier_id, min_price, max_price } = req.query;
    
    let query = `
        SELECT l.*, s.name as supplier_name, s.rating as supplier_rating
        FROM marketplace_listings l
        JOIN marketplace_suppliers s ON l.supplier_id = s.id
        WHERE l.is_active = 1 AND l.stock_available > 0
    `;
    const params = [];
    
    if (supplier_id) {
        query += ` AND l.supplier_id = ?`;
        params.push(supplier_id);
    }
    
    if (min_price) {
        query += ` AND l.unit_price >= ?`;
        params.push(parseInt(min_price));
    }
    
    if (max_price) {
        query += ` AND l.unit_price <= ?`;
        params.push(parseInt(max_price));
    }
    
    query += ` ORDER BY l.unit_price ASC`;
    
    const listings = masterDb.prepare(query).all(...params);
    
    res.json({ listings });
}));

/**
 * PATCH /marketplace/listings/:id/stock
 * Update stock level (supplier only)
 */
router.patch('/listings/:id/stock', checkTenantAccess, asyncHandler(async (req, res) => {
    const masterDb = getMasterDb();
    const { id } = req.params;
    const { stock_total } = req.body;
    
    // Verify ownership
    const listing = masterDb.prepare(`
        SELECT * FROM marketplace_listings 
        WHERE id = ? AND tenant_id = ?
    `).get(id, req.user.tenantId);
    
    if (!listing) {
        throw new AppError('Listing not found', 404);
    }
    
    // Calculate new available stock
    const stockAvailable = stock_total - listing.stock_reserved;
    if (stockAvailable < 0) {
        throw new AppError(`Cannot reduce stock below reserved amount (${listing.stock_reserved} reserved)`, 400, 'STOCK_CONFLICT');
    }
    
    masterDb.prepare(`
        UPDATE marketplace_listings
        SET stock_total = ?, stock_available = ?, updated_at = ?
        WHERE id = ?
    `).run(stock_total, stockAvailable, new Date().toISOString(), id);
    
    res.json({
        success: true,
        listing_id: id,
        stock_total,
        stock_reserved: listing.stock_reserved,
        stock_available: stockAvailable
    });
}));

// ═══════════════════════════════════════════════════════════════
// ORDER MANAGEMENT (With Atomic Stock Reservation)
// ═══════════════════════════════════════════════════════════════

/**
 * POST /marketplace/order/create
 * Create a new B2B order with atomic stock reservation
 */
router.post('/order/create', checkTenantAccess, asyncHandler(async (req, res) => {
    const masterDb = getMasterDb();
    const { listing_ids, items, expected_delivery_date } = req.body;
    
    const orderId = nanoid();
    const now = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    
    // Validate and get all listings with their suppliers
    const listings = [];
    let totalAmount = 0;
    let supplierId = null;
    let supplierTenantId = null;

    if (!Array.isArray(items) || items.length === 0) {
        throw new AppError('items must be a non-empty array', 400, 'VALIDATION_ERROR');
    }
    
    for (const item of items) {
        const listing = masterDb.prepare(`
            SELECT l.*, s.id as supplier_id, s.tenant_id as supplier_tenant_id,
                   s.name as supplier_name, s.min_order_amount
            FROM marketplace_listings l
            JOIN marketplace_suppliers s ON l.supplier_id = s.id
            WHERE l.id = ? AND l.is_active = 1
        `).get(item.listing_id);
        
        if (!listing) {
            throw new AppError(`Listing ${item.listing_id} not found or inactive`, 404, 'NOT_FOUND');
        }
        
        // All items must be from same supplier
        if (supplierId && listing.supplier_id !== supplierId) {
            throw new AppError('All items must be from the same supplier', 400, 'MULTI_SUPPLIER_ORDER');
        }
        
        supplierId = listing.supplier_id;
        supplierTenantId = listing.supplier_tenant_id;
        listings.push({ listing, item });
        totalAmount += listing.unit_price * item.quantity;
    }
    
    // Check minimum order amount
    const firstListing = listings[0].listing;
    if (totalAmount < firstListing.min_order_amount) {
        throw new AppError('Minimum order amount not met', 400, 'MIN_ORDER_NOT_MET', {
            required: firstListing.min_order_amount,
            provided: totalAmount
        });
    }
    
    // ATOMIC STOCK RESERVATION
    // Use transaction to ensure no race conditions
    masterDb.transaction(() => {
        // Try to reserve stock for each item
        for (const { listing, item } of listings) {
            const qty = item.quantity;
            
            // Atomic update: only succeed if enough unreserved stock exists
            const updateResult = masterDb.prepare(`
                UPDATE marketplace_listings
                SET stock_reserved = stock_reserved + ?,
                    stock_available = stock_available - ?,
                    updated_at = ?
                WHERE id = ? AND (stock_available - ?) >= 0
            `).run(qty, qty, now, listing.id, qty);
            
            if (updateResult.changes === 0) {
                throw new AppError(`${listing.product_name} is out of stock`, 400, 'INSUFFICIENT_STOCK');
            }
        }
        
        // Create the order
        masterDb.prepare(`
            INSERT INTO marketplace_orders (
                id, retailer_tenant_id, supplier_tenant_id, supplier_id,
                status, total_amount, expires_at, expected_delivery_date,
                created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            orderId,
            req.user.tenantId,
            supplierTenantId,
            supplierId,
            'pending',
            totalAmount,
            expiresAt,
            expected_delivery_date || null,
            now, now
        );
        
        // Create order items — store listing_id for reliable stock release later
        for (const { listing, item } of listings) {
            masterDb.prepare(`
                INSERT INTO marketplace_order_items (
                    id, order_id, listing_id, product_id, product_name, unit_price,
                    quantity_ordered, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
                nanoid(),
                orderId,
                listing.id,       // FIX: store listing_id so stock release in reject/expire
                                   // can use a direct key lookup instead of an ambiguous
                                   // product_id JOIN that returns wrong rows when the same
                                   // product appears in multiple listings.
                listing.product_id,
                listing.product_name,
                listing.unit_price,
                item.quantity,
                now, now
            );
        }
    })();
    
    res.json({
        success: true,
        order_id: orderId,
        status: 'pending',
        expires_at: expiresAt,
        total_amount: totalAmount,
        stock_reserved: true,
        message: 'Order created with reserved stock. Supplier has 24 hours to respond.'
    });
}));

/**
 * POST /marketplace/order/:orderId/action
 * State machine transitions with side effects
 */
router.post('/order/:orderId/action', checkTenantAccess, asyncHandler(async (req, res) => {
    const masterDb = getMasterDb();
    const { orderId } = req.params;
    const { action, payload = {} } = req.body;
    
    // Validate action
    const targetStatus = STATE_ACTIONS[action];
    if (!targetStatus) {
        throw new AppError('Invalid action', 400, 'VALIDATION_ERROR', {
            valid_actions: Object.keys(STATE_ACTIONS)
        });
    }
    
    // Get current order
    const order = masterDb.prepare(`
        SELECT * FROM marketplace_orders WHERE id = ?
    `).get(orderId);
    
    if (!order) {
        throw new AppError('Order not found', 404);
    }
    
    // Authorization check
    const isRetailer = order.retailer_tenant_id === req.user.tenantId;
    const isSupplier = order.supplier_tenant_id === req.user.tenantId;
    
    // Action permissions
    const RETAILER_ACTIONS = ['CANCEL', 'RECEIVE', 'RECEIVE_PARTIAL'];
    const SUPPLIER_ACTIONS = ['ACCEPT', 'REJECT', 'DISPATCH'];
    const SYSTEM_ACTIONS = ['EXPIRE'];
    
    if (!SYSTEM_ACTIONS.includes(action)) {
        if (RETAILER_ACTIONS.includes(action) && !isRetailer) {
            throw new AppError('Only retailer can perform this action', 403);
        }
        if (SUPPLIER_ACTIONS.includes(action) && !isSupplier) {
            throw new AppError('Only supplier can perform this action', 403);
        }
    }
    
    // State transition validation
    const validNextStates = VALID_TRANSITIONS[order.status] || [];
    if (!validNextStates.includes(targetStatus)) {
        throw new AppError('Invalid state transition', 400, 'VALIDATION_ERROR', {
            current_status: order.status,
            requested_status: targetStatus,
            allowed_transitions: validNextStates
        });
    }
    
    // Check expiry for ACCEPT action
    if (action === 'ACCEPT' && new Date(order.expires_at) < new Date()) {
        throw new AppError('Order has expired and cannot be accepted', 400, 'ORDER_EXPIRED', {
            expired_at: order.expires_at
        });
    }
    
    const now = new Date().toISOString();
    let result = { status: targetStatus };
    
    // Execute state-specific logic
    switch (action) {
        case 'ACCEPT':
            result = await executeAccept(masterDb, order, now);
            break;
            
        case 'REJECT':
            result = await executeReject(masterDb, order, now, payload.reason);
            break;
            
        case 'DISPATCH':
            result = await executeDispatch(masterDb, order, now, payload);
            break;
            
        case 'RECEIVE':
            result = await executeReceive(masterDb, order, now, payload);
            break;
            
        case 'RECEIVE_PARTIAL':
            result = await executeReceivePartial(masterDb, order, now, payload);
            break;
            
        case 'CANCEL':
            result = await executeCancel(masterDb, order, now, payload.reason);
            break;
            
        case 'EXPIRE':
            result = await executeExpire(masterDb, order, now);
            break;
            
        default:
            throw new AppError('Unhandled action', 400, 'VALIDATION_ERROR');
    }
    
    res.json({
        success: true,
        order_id: orderId,
        previous_status: order.status,
        new_status: targetStatus,
        ...result
    });
}));

// ═══════════════════════════════════════════════════════════════
// STATE TRANSITION HANDLERS
// ═══════════════════════════════════════════════════════════════

async function executeAccept(masterDb, order, now) {
    // Fetch names for sync events
    const supplier = masterDb.prepare(`
        SELECT s.*, t.name as tenant_name FROM marketplace_suppliers s
        JOIN tenants t ON s.tenant_id = t.id
        WHERE s.id = ?
    `).get(order.supplier_id);
    
    const retailer = masterDb.prepare(`
        SELECT name FROM tenants WHERE id = ?
    `).get(order.retailer_tenant_id);
    
    // Update order status
    masterDb.prepare(`
        UPDATE marketplace_orders 
        SET status = 'accepted', updated_at = ?
        WHERE id = ?
    `).run(now, order.id);
    
    // Get order items for detailed sync
    const items = masterDb.prepare(`
        SELECT product_id, product_name, unit_price, quantity_ordered
        FROM marketplace_order_items WHERE order_id = ?
    `).all(order.id);
    
    // Emit sync event to RETAILER (for AP tracking)
    const retailerEventId = nanoid();
    masterDb.prepare(`
        INSERT INTO marketplace_sync_events (
            id, event_type, target_tenant_id, source_order_id, payload, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
        retailerEventId,
        'ORDER_ACCEPTED',
        order.retailer_tenant_id,
        order.id,
        JSON.stringify({
            order_id: order.id,
            supplier_tenant_id: order.supplier_tenant_id,
            supplier_name: supplier?.name || supplier?.tenant_name || 'Supplier',
            items: items,
            expected_delivery_date: order.expected_delivery_date,
            total_amount: order.total_amount
        }),
        'pending',
        now
    );
    
    // Emit sync event to SUPPLIER (for AR tracking)
    const supplierEventId = nanoid();
    masterDb.prepare(`
        INSERT INTO marketplace_sync_events (
            id, event_type, target_tenant_id, source_order_id, payload, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
        supplierEventId,
        'ORDER_ACCEPTED_SUPPLIER',
        order.supplier_tenant_id,
        order.id,
        JSON.stringify({
            order_id: order.id,
            retailer_tenant_id: order.retailer_tenant_id,
            retailer_name: retailer?.name || 'Retailer',
            items: items,
            expected_delivery_date: order.expected_delivery_date,
            total_amount: order.total_amount
        }),
        'pending',
        now
    );
    
    return {
        message: 'Order accepted. Both parties notified.',
        retailer_event_id: retailerEventId,
        supplier_event_id: supplierEventId
    };
}

async function executeReject(masterDb, order, now, reason) {
    // FIX: The previous stock release query joined marketplace_listings to
    // marketplace_order_items via product_id, which is ambiguous when the same
    // product appears in multiple listings.  Now order_items stores listing_id
    // (set during order creation above) and we use a direct primary-key lookup.
    masterDb.transaction(() => {
        // Update order status
        masterDb.prepare(`
            UPDATE marketplace_orders 
            SET status = 'rejected', updated_at = ?
            WHERE id = ?
        `).run(now, order.id);
        
        // RELEASE RESERVED STOCK - order rejected, make available again
        const items = masterDb.prepare(`
            SELECT listing_id, quantity_ordered FROM marketplace_order_items WHERE order_id = ?
        `).all(order.id);
        
        for (const item of items) {
            if (!item.listing_id) continue; // guard for legacy rows without listing_id
            masterDb.prepare(`
                UPDATE marketplace_listings
                SET stock_reserved = MAX(0, stock_reserved - ?),
                    stock_available = stock_available + ?,
                    updated_at = ?
                WHERE id = ?
            `).run(item.quantity_ordered, item.quantity_ordered, now, item.listing_id);
        }
    })();
    
    // Emit sync event to retailer
    const eventId = nanoid();
    masterDb.prepare(`
        INSERT INTO marketplace_sync_events (
            id, event_type, target_tenant_id, source_order_id, payload, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
        eventId,
        'ORDER_REJECTED',
        order.retailer_tenant_id,
        order.id,
        JSON.stringify({
            order_id: order.id,
            reason: reason || 'Order rejected by supplier'
        }),
        'pending',
        now
    );
    
    return {
        message: 'Order rejected. Retailer notified.',
        sync_event_id: eventId
    };
}

async function executeDispatch(masterDb, order, now, payload) {
    return marketplaceService.executeDispatch(masterDb, order, now, payload);
}

async function executeReceive(masterDb, order, now, payload) {
    return marketplaceService.executeReceive(masterDb, order, now, payload);
}

async function executeReceivePartial(masterDb, order, now, payload) {
    const { received_items, rating, review } = payload;
    let totalReceived = 0;
    let totalExpected = 0;
    
    // Update each item
    for (const item of received_items) {
        const itemRecord = masterDb.prepare(`
            SELECT * FROM marketplace_order_items WHERE id = ? AND order_id = ?
        `).get(item.item_id, order.id);
        
        if (itemRecord) {
            const received = item.quantity_received || 0;
            const dispatched = itemRecord.quantity_dispatched;
            const status = received === dispatched ? 'received' : 
                        received === 0 ? 'missing' : 'partial';
            
            masterDb.prepare(`
                UPDATE marketplace_order_items
                SET quantity_received = ?, status = ?, updated_at = ?
                WHERE id = ?
            `).run(received, status, now, item.item_id);
            
            totalReceived += received;
            totalExpected += dispatched;
        }
    }
    
    // Update order
    masterDb.prepare(`
        UPDATE marketplace_orders 
        SET status = 'fulfilled_partial',
            actual_delivery_date = ?,
            retailer_rating = ?,
            retailer_review = ?,
            fulfillment_status = ?,
            updated_at = ?
        WHERE id = ?
    `).run(
        now, 
        rating || null, 
        review || null,
        JSON.stringify({ received: totalReceived, expected: totalExpected }),
        now, 
        order.id
    );
    
    // Calculate fill rate for supplier rating
    const fillRate = totalExpected > 0 ? (totalReceived / totalExpected) : 0;
    const adjustedRating = (rating || 5) * fillRate;
    
    // Update supplier stats
    masterDb.prepare(`
        UPDATE marketplace_suppliers
        SET successful_orders = successful_orders + 1,
            rating = COALESCE(
                (rating * successful_orders + ?) / (successful_orders + 1),
                rating
            ),
            updated_at = ?
        WHERE id = ?
    `).run(adjustedRating, now, order.supplier_id);
    
    // Emit partial fulfillment event
    const eventId = nanoid();
    masterDb.prepare(`
        INSERT INTO marketplace_sync_events (
            id, event_type, target_tenant_id, source_order_id, payload, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
        eventId,
        'ORDER_FULFILLED_PARTIAL',
        order.supplier_tenant_id,
        order.id,
        JSON.stringify({
            order_id: order.id,
            fill_rate: fillRate,
            missing_items: totalExpected - totalReceived,
            rating: adjustedRating
        }),
        'pending',
        now
    );
    
    return {
        message: `Partial fulfillment recorded. ${totalReceived}/${totalExpected} items received.`,
        fill_rate: fillRate,
        sync_event_id: eventId
    };
}

async function executeCancel(masterDb, order, now, reason) {
    // Can only cancel if not yet dispatched
    if (order.status === 'dispatched') {
        // FIX: Use AppError for consistency with the rest of the error handling chain.
        // The previous `throw new Error(...)` bypassed asyncHandler's structured error
        // mapping and returned a plain 500 instead of a meaningful 409.
        throw new AppError('Cannot cancel order that has already been dispatched', 409, 'ORDER_DISPATCHED');
    }
    
    // FIX: Release reserved stock when an order is canceled, just like reject/expire.
    // The previous implementation updated the order status but left the stock reserved,
    // permanently reducing available stock without a corresponding fulfilled order.
    masterDb.transaction(() => {
        masterDb.prepare(`
            UPDATE marketplace_orders 
            SET status = 'canceled', updated_at = ?
            WHERE id = ?
        `).run(now, order.id);

        // Release stock for orders that were in pending or accepted state
        // (dispatched is guarded above; fulfilled/terminal states have no reservation)
        if (order.status === 'pending' || order.status === 'accepted') {
            const items = masterDb.prepare(`
                SELECT listing_id, quantity_ordered FROM marketplace_order_items WHERE order_id = ?
            `).all(order.id);

            for (const item of items) {
                if (!item.listing_id) continue;
                masterDb.prepare(`
                    UPDATE marketplace_listings
                    SET stock_reserved = MAX(0, stock_reserved - ?),
                        stock_available = stock_available + ?,
                        updated_at = ?
                    WHERE id = ?
                `).run(item.quantity_ordered, item.quantity_ordered, now, item.listing_id);
            }
        }
    })();
    
    // Notify other party
    const notifyTenantId = order.status === 'pending' ? order.supplier_tenant_id : order.retailer_tenant_id;
    const eventId = nanoid();
    
    masterDb.prepare(`
        INSERT INTO marketplace_sync_events (
            id, event_type, target_tenant_id, source_order_id, payload, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
        eventId,
        'ORDER_CANCELED',
        notifyTenantId,
        order.id,
        JSON.stringify({
            order_id: order.id,
            reason: reason || 'Order canceled',
            canceled_by: order.status === 'pending' ? 'retailer' : 'supplier'
        }),
        'pending',
        now
    );
    
    return {
        message: 'Order canceled. Other party notified.',
        sync_event_id: eventId
    };
}

async function executeExpire(masterDb, order, now) {
    // FIX: Same listing_id-based stock release as executeReject.
    masterDb.transaction(() => {
        masterDb.prepare(`
            UPDATE marketplace_orders 
            SET status = 'expired', updated_at = ?
            WHERE id = ?
        `).run(now, order.id);
        
        // RELEASE RESERVED STOCK - order expired, make available again
        const items = masterDb.prepare(`
            SELECT listing_id, quantity_ordered FROM marketplace_order_items WHERE order_id = ?
        `).all(order.id);
        
        for (const item of items) {
            if (!item.listing_id) continue;
            masterDb.prepare(`
                UPDATE marketplace_listings
                SET stock_reserved = MAX(0, stock_reserved - ?),
                    stock_available = stock_available + ?,
                    updated_at = ?
                WHERE id = ?
            `).run(item.quantity_ordered, item.quantity_ordered, now, item.listing_id);
        }
    })();
    
    // Notify retailer
    const eventId = nanoid();
    masterDb.prepare(`
        INSERT INTO marketplace_sync_events (
            id, event_type, target_tenant_id, source_order_id, payload, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
        eventId,
        'ORDER_EXPIRED',
        order.retailer_tenant_id,
        order.id,
        JSON.stringify({
            order_id: order.id,
            expired_at: now,
            message: 'Order expired after 24 hours without supplier response'
        }),
        'pending',
        now
    );
    
    return {
        message: 'Order expired. Retailer notified.',
        sync_event_id: eventId
    };
}

// ═══════════════════════════════════════════════════════════════
// ORDER LISTING
// ═══════════════════════════════════════════════════════════════

/**
 * GET /marketplace/orders/inbound
 * Get orders where I'm the retailer (buyer)
 */
router.get('/orders/inbound', checkTenantAccess, asyncHandler(async (req, res) => {
    const masterDb = getMasterDb();
    const { status } = req.query;
    
    let query = `
        SELECT o.*, s.name as supplier_name, s.contact_phone as supplier_phone
        FROM marketplace_orders o
        JOIN marketplace_suppliers s ON o.supplier_id = s.id
        WHERE o.retailer_tenant_id = ?
    `;
    const params = [req.user.tenantId];
    
    if (status) {
        query += ` AND o.status = ?`;
        params.push(status);
    }
    
    query += ` ORDER BY o.created_at DESC`;
    
    const orders = masterDb.prepare(query).all(...params);
    
    // Get items for each order
    for (const order of orders) {
        order.items = masterDb.prepare(`
            SELECT * FROM marketplace_order_items WHERE order_id = ?
        `).all(order.id);
    }
    
    res.json({ orders });
}));

/**
 * GET /marketplace/orders/outbound
 * Get orders where I'm the supplier (seller)
 */
router.get('/orders/outbound', checkTenantAccess, async (req, res) => {
    try {
        const masterDb = getMasterDb();
        const { status } = req.query;
        
        let query = `
            SELECT o.*, t.name as retailer_name
            FROM marketplace_orders o
            JOIN tenants t ON o.retailer_tenant_id = t.id
            WHERE o.supplier_tenant_id = ?
        `;
        const params = [req.user.tenantId];
        
        if (status) {
            query += ` AND o.status = ?`;
            params.push(status);
        }
        
        query += ` ORDER BY o.created_at DESC`;
        
        const orders = masterDb.prepare(query).all(...params);
        
        // Get items for each order
        for (const order of orders) {
            order.items = masterDb.prepare(`
                SELECT * FROM marketplace_order_items WHERE order_id = ?
            `).all(order.id);
        }
        
        res.json({ orders });
    } catch (err) {
        console.error('❌ Failed to list outbound orders:', err);
        res.status(500).json({ error: 'Failed to fetch orders' });
    }
});

// ═══════════════════════════════════════════════════════════════
// SYNC EVENTS (For Cross-Tenant Injection)
// ═══════════════════════════════════════════════════════════════

/**
 * GET /marketplace/sync/events
 * Poll for pending marketplace events (client pulls)
 */
router.get('/sync/events', checkTenantAccess, async (req, res) => {
    try {
        const masterDb = getMasterDb();
        const now = new Date().toISOString();
        const tenantId = req.user.tenantId;
        
        // FIX: Fetch and mark delivered atomically within a single transaction.
        // The previous code fetched events in one query and updated them in a
        // separate per-row loop.  Under concurrent requests from the same tenant
        // (e.g. a client polling from two tabs), both requests could fetch the
        // same pending events before either had marked them delivered, resulting
        // in duplicate event delivery.
        let events = [];
        masterDb.transaction(() => {
            events = masterDb.prepare(`
                SELECT * FROM marketplace_sync_events
                WHERE target_tenant_id = ? AND status = 'pending'
                ORDER BY created_at ASC
                LIMIT 100
            `).all(tenantId);

            if (events.length > 0) {
                const ids = events.map(() => '?').join(',');
                masterDb.prepare(`
                    UPDATE marketplace_sync_events
                    SET status = 'delivered', delivered_at = ?
                    WHERE id IN (${ids})
                `).run(now, ...events.map(e => e.id));
            }
        })();
        
        res.json({
            events: events.map(e => {
                let payload = {};
                try {
                    payload = JSON.parse(e.payload);
                } catch (parseErr) {
                    console.warn(`⚠️ Failed to parse sync event payload ${e.id}:`, parseErr.message);
                }
                return { ...e, payload };
            })
        });
    } catch (err) {
        console.error('❌ Failed to fetch sync events:', err);
        res.status(500).json({ error: 'Failed to fetch events' });
    }
});

module.exports = router;
