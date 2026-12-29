import { useEffect, useRef } from 'react';
import { Html5QrcodeScanner } from 'html5-qrcode';

export default function BarcodeScanner({ onScan, onClose }) {
    const scannerRef = useRef(null);
    const onScanRef = useRef(onScan);

    // Keep the ref updated with the latest onScan callback
    useEffect(() => {
        onScanRef.current = onScan;
    }, [onScan]);

    useEffect(() => {
        const scanner = new Html5QrcodeScanner('reader', {
            fps: 10,
            qrbox: { width: 250, height: 150 },
            aspectRatio: 1.0
        }, false);

        scanner.render((decodedText) => {
            onScanRef.current(decodedText);
        }, (error) => {
            // console.warn(error);
        });

        scannerRef.current = scanner;

        return () => {
            if (scannerRef.current) {
                scannerRef.current.clear().catch(err => {
                    console.error('Failed to clear scanner:', err);
                });
            }
        };
    }, []); // No dependency on onScan - initializes exactly once
    
    return (
        <div style={styles.overlay}>
            <div style={styles.modal}>
                <div style={styles.header}>
                    <h3 style={styles.title}>Scan Barcode</h3>
                    <button onClick={onClose} style={styles.closeBtn}>×</button>
                </div>
                <div id="reader" style={styles.reader}></div>
                <div style={styles.footer}>
                    <p style={styles.hint}>Position the barcode within the box</p>
                </div>
            </div>
        </div>
    );
}

const styles = {
    overlay: {
        position: 'fixed',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        background: 'rgba(0,0,0,0.7)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 2000,
        padding: '20px'
    },
    modal: {
        background: 'white',
        borderRadius: '12px',
        width: '100%',
        maxWidth: '500px',
        overflow: 'hidden',
        boxShadow: '0 10px 25px rgba(0,0,0,0.2)'
    },
    header: {
        display: 'flex',
        justifyContent: 'space-between',
        alignItems: 'center',
        padding: '16px 20px',
        borderBottom: '1px solid #eee'
    },
    title: {
        margin: 0,
        fontSize: '18px',
        fontWeight: '600'
    },
    closeBtn: {
        background: 'none',
        border: 'none',
        fontSize: '24px',
        cursor: 'pointer',
        color: '#666'
    },
    reader: {
        width: '100%',
        minHeight: '300px'
    },
    footer: {
        padding: '12px',
        textAlign: 'center',
        background: '#f9f9f9'
    },
    hint: {
        margin: 0,
        fontSize: '13px',
        color: '#666'
    }
};
