import { useEffect, useRef } from 'react';

/**
 * useBarcodeScanner Hook
 * 
 * Hardware USB & Bluetooth barcode guns act as keyboard wedge devices.
 * They produce rapid keystroke bursts (<40-50ms between key events)
 * typically terminated by an 'Enter' key.
 * 
 * @param {Function} onScan - Callback invoked with the scanned barcode string
 * @param {Object} options
 * @param {number} options.minChars - Minimum barcode length (default 3)
 * @param {number} options.maxDelayMs - Max time between keystrokes to qualify as scanner (default 50ms)
 * @param {boolean} options.enabled - Whether listener is active (default true)
 * @param {boolean} options.preventInInputs - If true, ignores keystrokes when typing inside inputs/textareas unless high-speed burst detected
 */
export function useBarcodeScanner(onScan, {
    minChars = 3,
    maxDelayMs = 50,
    enabled = true,
    preventInInputs = false
} = {}) {
    const bufferRef = useRef([]);
    const lastKeyTimeRef = useRef(0);
    const onScanRef = useRef(onScan);

    useEffect(() => {
        onScanRef.current = onScan;
    }, [onScan]);

    useEffect(() => {
        if (!enabled) return;

        const handleKeyDown = (e) => {
            const now = Date.now();
            const target = e.target;
            const isInput = target && (
                target.tagName === 'INPUT' || 
                target.tagName === 'TEXTAREA' || 
                target.isContentEditable
            );

            // If user opted to completely prevent in inputs and this isn't a dedicated scan input
            if (preventInInputs && isInput) {
                return;
            }

            const timeDiff = now - lastKeyTimeRef.current;
            lastKeyTimeRef.current = now;

            // Barcode guns send Enter as the termination signal
            if (e.key === 'Enter') {
                const chars = bufferRef.current;
                const bufferStr = chars.map(c => c.char).join('').trim();
                
                // Check if we have enough characters and they were typed fast enough
                if (chars.length >= minChars) {
                    // Calculate average delay
                    let isBurst = true;
                    if (chars.length > 1) {
                        const totalTime = chars[chars.length - 1].time - chars[0].time;
                        const avgDelay = totalTime / (chars.length - 1);
                        if (avgDelay > maxDelayMs * 1.5) {
                            isBurst = false;
                        }
                    }

                    if (isBurst && bufferStr.length >= minChars) {
                        // Prevent the Enter key from submitting standard forms or triggering modals
                        e.preventDefault();
                        e.stopPropagation();

                        // If user was inside an input and scanner typed into it, clear or handle as appropriate
                        if (isInput && target.value && target.value.endsWith(bufferStr)) {
                            target.value = target.value.slice(0, -bufferStr.length);
                        }

                        if (onScanRef.current) {
                            onScanRef.current(bufferStr);
                        }
                    }
                }

                bufferRef.current = [];
                return;
            }

            // If too much time has passed between keystrokes, reset the buffer
            if (timeDiff > maxDelayMs && bufferRef.current.length > 0) {
                bufferRef.current = [];
            }

            // Only capture printable single-character keys
            if (e.key && e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) {
                bufferRef.current.push({
                    char: e.key,
                    time: now
                });
            }
        };

        window.addEventListener('keydown', handleKeyDown, true);
        return () => {
            window.removeEventListener('keydown', handleKeyDown, true);
        };
    }, [enabled, minChars, maxDelayMs, preventInInputs]);
}

export default useBarcodeScanner;
