/**
 * ESC/POS Thermal Receipt Printer Protocol Utility
 * Supports direct thermal receipt generation, 58mm / 80mm column formatting,
 * paper cut, and cash drawer kick pulse.
 */

// Common ESC/POS Command Byte Sequences
export const COMMANDS = {
    INIT: new Uint8Array([0x1B, 0x40]),               // ESC @ (Initialize printer)
    ALIGN_LEFT: new Uint8Array([0x1B, 0x61, 0x00]),    // ESC a 0 (Align left)
    ALIGN_CENTER: new Uint8Array([0x1B, 0x61, 0x01]),  // ESC a 1 (Align center)
    ALIGN_RIGHT: new Uint8Array([0x1B, 0x61, 0x02]),   // ESC a 2 (Align right)
    BOLD_ON: new Uint8Array([0x1B, 0x45, 0x01]),       // ESC E 1 (Turn emphasized mode on)
    BOLD_OFF: new Uint8Array([0x1B, 0x45, 0x00]),      // ESC E 0 (Turn emphasized mode off)
    DOUBLE_SIZE: new Uint8Array([0x1D, 0x21, 0x11]),   // GS ! 17 (Double width & height)
    NORMAL_SIZE: new Uint8Array([0x1D, 0x21, 0x00]),   // GS ! 0 (Normal size)
    LINE_FEED: new Uint8Array([0x0A]),                 // LF (Line feed)
    PAPER_CUT: new Uint8Array([0x1D, 0x56, 0x42, 0x00]),// GS V 66 0 (Cut paper, feed and cut)
    DRAWER_KICK: new Uint8Array([0x1B, 0x70, 0x00, 0x19, 0xFA]) // ESC p 0 25 250 (Cash drawer pin 2 pulse)
};

const encoder = new TextEncoder();

/**
 * Formats a key-value row with space padding to fit printer column width.
 * @param {string} left - Left column text
 * @param {string} right - Right column text
 * @param {number} width - Line character width (32 for 58mm, 48 for 80mm)
 */
export function formatRow(left = '', right = '', width = 32) {
    const lStr = String(left);
    const rStr = String(right);
    const spacesNeeded = width - lStr.length - rStr.length;
    if (spacesNeeded <= 0) {
        return lStr.substring(0, width - rStr.length - 1) + ' ' + rStr;
    }
    return lStr + ' '.repeat(spacesNeeded) + rStr;
}

/**
 * Creates a divider line
 */
export function formatDivider(char = '-', width = 32) {
    return char.repeat(width);
}

/**
 * Generates an ESC/POS binary buffer for a sale receipt
 * @param {Object} options
 * @param {Object} options.sale - Sale record with items, total_amount, payment_method
 * @param {string} options.businessName - Shop/Business Name
 * @param {string} options.currency - Currency symbol ($ or UGX)
 * @param {number} options.width - 32 for 58mm, 48 for 80mm
 * @param {boolean} options.kickDrawer - Whether to trigger cash drawer kick
 * @param {boolean} options.cut - Whether to feed and cut paper
 */
export function generateEscPosBuffer({
    sale,
    businessName = 'POS PRO',
    currency = '$',
    width = 32,
    kickDrawer = false,
    cut = true
}) {
    const parts = [];

    const append = (bytes) => parts.push(bytes);
    const appendText = (text) => parts.push(encoder.encode(text + '\n'));

    // 1. Initialize
    append(COMMANDS.INIT);

    // 2. Optional Cash Drawer Kick
    if (kickDrawer) {
        append(COMMANDS.DRAWER_KICK);
    }

    // 3. Header
    append(COMMANDS.ALIGN_CENTER);
    append(COMMANDS.BOLD_ON);
    append(COMMANDS.DOUBLE_SIZE);
    appendText(businessName);
    append(COMMANDS.NORMAL_SIZE);
    append(COMMANDS.BOLD_OFF);

    appendText('OFFICIAL RECEIPT');
    appendText(`Receipt: #${(sale.id || '00000000').slice(-8).toUpperCase()}`);
    appendText(new Date(sale.created_at || Date.now()).toLocaleString());
    appendText(formatDivider('=', width));

    // 4. Line Items
    append(COMMANDS.ALIGN_LEFT);
    const items = sale.items || [];
    for (const item of items) {
        const name = item.name || item.product_name || 'Item';
        const qty = item.quantity || 1;
        const price = Number(item.price || item.unit_price || 0);
        const itemTotal = Number(item.total_price || (price * qty));

        // Item title
        appendText(name);
        // " 2 x $1,000                   $2,000"
        const qtyPrice = `  ${qty} x ${currency}${price.toFixed(0)}`;
        const totalStr = `${currency}${itemTotal.toFixed(0)}`;
        appendText(formatRow(qtyPrice, totalStr, width));
    }

    // 5. Summary
    appendText(formatDivider('-', width));
    append(COMMANDS.BOLD_ON);
    const grandTotal = Number(sale.total_amount || 0);
    appendText(formatRow('GRAND TOTAL:', `${currency}${grandTotal.toFixed(0)}`, width));
    append(COMMANDS.BOLD_OFF);

    appendText(formatRow('Payment Method:', (sale.payment_method || 'CASH').toUpperCase(), width));
    appendText(formatDivider('=', width));

    // 6. Footer
    append(COMMANDS.ALIGN_CENTER);
    appendText('Thank you for your business!');
    appendText('Powered by POS PRO');
    append(COMMANDS.LINE_FEED);
    append(COMMANDS.LINE_FEED);

    // 7. Paper Cut
    if (cut) {
        append(COMMANDS.PAPER_CUT);
    }

    // Concatenate all Uint8Arrays
    const totalLength = parts.reduce((sum, p) => sum + p.length, 0);
    const result = new Uint8Array(totalLength);
    let offset = 0;
    for (const part of parts) {
        result.set(part, offset);
        offset += part.length;
    }

    return result;
}

/**
 * Triggers cash drawer kick pulse via Web Serial / USB
 */
export async function kickCashDrawer() {
    if ('serial' in navigator) {
        try {
            const port = await navigator.serial.requestPort();
            await port.open({ baudRate: 9600 });
            const writer = port.writable.getWriter();
            await writer.write(COMMANDS.DRAWER_KICK);
            writer.releaseLock();
            await port.close();
            return { success: true, message: 'Cash drawer opened' };
        } catch (err) {
            console.warn('Serial drawer kick cancelled or failed:', err.message);
        }
    }
    return { success: false, message: 'Web Serial not supported or connection cancelled' };
}

/**
 * Direct print to a Web Serial Thermal Printer
 */
export async function directSerialPrint(escPosBuffer) {
    if (!('serial' in navigator)) {
        throw new Error('Web Serial API is not supported in this browser. Please use Chrome/Edge.');
    }
    const port = await navigator.serial.requestPort();
    await port.open({ baudRate: 9600 });
    const writer = port.writable.getWriter();
    await writer.write(escPosBuffer);
    writer.releaseLock();
    await port.close();
    return true;
}
