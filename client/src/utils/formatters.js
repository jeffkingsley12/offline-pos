/**
 * Formatting utilities for dashboard display.
 *
 * PERFORMANCE NOTE
 * ----------------
 * `Intl.NumberFormat` and `Intl.DateTimeFormat` construction is non-trivial.
 * Calling `new Intl.NumberFormat(…)` inside a render function that runs 1,000
 * times (e.g., a large data table) creates 1,000 formatter objects.
 * All formatters are cached at module scope so construction happens once.
 */

const _currencyFmt = new Intl.NumberFormat('en-US', {
    style:                 'currency',
    currency:              'USD',
    minimumFractionDigits: 2
});

const _numberFmt = new Intl.NumberFormat('en-US');

/**
 * Safely format a value as USD currency.
 */
export function formatCurrency(value) {
    const num = Number(value);
    return _currencyFmt.format(isFinite(num) ? num : 0);
}

/**
 * Safely format a number with thousands separators.
 */
export function formatNumber(value) {
    // Use Number() conversion so NaN, false, and '' all map to 0 explicitly,
    // rather than relying on the `|| 0` short-circuit which has the same effect
    // but is less readable about the intent.
    const num = Number(value);
    return _numberFmt.format(isFinite(num) ? num : 0);
}

/**
 * Safely format bytes into human-readable sizes (Bytes, KB, MB, GB, TB).
 */
export function formatBytes(bytes) {
    if (!bytes || bytes <= 0 || !isFinite(bytes)) return '0 Bytes';
    const k     = 1024;
    const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
    const i     = Math.min(Math.floor(Math.log(bytes) / Math.log(k)), sizes.length - 1);
    return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`;
}

/**
 * Safely format seconds into a duration string (e.g., "5h 30m").
 */
export function formatDuration(seconds) {
    const s       = Number(seconds) || 0;
    const hours   = Math.floor(s / 3600);
    const minutes = Math.floor((s % 3600) / 60);
    return `${hours}h ${minutes}m`;
}

/**
 * Safely format a date string to locale date format.
 */
export function formatDate(dateStr) {
    if (!dateStr) return '-';
    const d = new Date(dateStr);
    return isNaN(d.getTime()) ? '-' : d.toLocaleDateString();
}
