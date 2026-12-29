/**
 * Convert an array of objects to CSV string
 * @param {Array<Object>} data 
 * @param {Array<string>} headers 
 * @returns {string}
 */
export function convertToCSV(data, headers) {
    if (!data || !data.length) return '';

    const escapeValue = (val) => {
        if (val === undefined || val === null) return '';

        // Handle arrays (like items in a sale)
        if (Array.isArray(val)) {
            val = val.map(v => v.name || v.product_name || '').join('; ');
        }

        const stringVal = String(val).replace(/"/g, '""');

        // SECURITY: Sanitize formula-triggering prefixes to prevent CSV injection
        // Excel and Google Sheets interpret =, +, -, @ as formula operators
        const dangerous = /^[=+\-@\t\r]/.test(stringVal);
        const safe = dangerous ? `\t${stringVal}` : stringVal;

        // Escape quotes and wrap in quotes if contains comma, newline, or quote
        return safe.includes(',') || safe.includes('\n') || safe.includes('"') ? `"${safe}"` : safe;
    };

    // SECURITY: Escape headers too (they could contain commas or quotes)
    const headerRow = headers.map(h => escapeValue(h)).join(',');

    const rows = data.map(obj => {
        return headers.map(header => escapeValue(obj[header])).join(',');
    });

    // NOTE: The BOM (\uFEFF) is added by the *caller* (downloadCSV) when it
    // creates the Blob so that Excel on Windows interprets the file as UTF-8.
    // Adding it here too would produce a double-BOM (\uFEFF\uFEFF) which
    // Excel renders as a garbage character at the start of the first cell.
    return [headerRow, ...rows].join('\n');
}

/**
 * Trigger a browser download of a CSV file
 * @param {string} csvContent 
 * @param {string} fileName 
 */
export function downloadCSV(csvContent, fileName) {
    // SECURITY: UTF-8 BOM ensures Excel on Windows interprets the file as UTF-8
    const blob = new Blob(['\uFEFF' + csvContent], { type: 'text/csv;charset=utf-8;' });
    const link = document.createElement('a');
    // FIX (L-5): Sanitize filename to strip path separators and special characters
    const safeFileName = fileName.replace(/[/\\:*?"<>|]/g, '_');
    if (link.download !== undefined) {
        const url = URL.createObjectURL(blob);
        link.setAttribute('href', url);
        link.setAttribute('download', safeFileName);
        link.style.visibility = 'hidden';
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        // MEMORY: Revoke object URL to prevent memory leak in long-running sessions
        URL.revokeObjectURL(url);
    }
}
