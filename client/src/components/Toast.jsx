import { useState, createContext, useContext, useCallback } from 'react';

const ToastContext = createContext();

export function ToastProvider({ children }) {
    const [toasts, setToasts] = useState([]);

    const showToast = useCallback((message, type = 'info', action = null) => {
        const id = window.crypto.randomUUID();
        setToasts(prev => [...prev, { id, message, type, action }]);
        
        // Don't auto-dismiss if there's an action (wait for user)
        if (!action) {
            setTimeout(() => {
                setToasts(prev => prev.filter(t => t.id !== id));
            }, 3000);
        }
    }, []);

    return (
        <ToastContext.Provider value={{ showToast }}>
            {children}
            <div style={{
                position: 'fixed',
                bottom: '24px',
                right: '24px',
                display: 'flex',
                flexDirection: 'column',
                gap: '8px',
                zIndex: 9999
            }}>
                {toasts.map(toast => (
                    <div
                        key={toast.id}
                        style={{
                            padding: '12px 20px',
                            borderRadius: '12px',
                            background: toast.type === 'error' ? '#fb7185' : toast.type === 'success' ? '#10b981' : '#1e293b',
                            color: 'white',
                            fontSize: '14px',
                            fontWeight: '700',
                            boxShadow: '0 10px 15px -3px rgba(0, 0, 0, 0.3)',
                            border: '1px solid rgba(255,255,255,0.1)',
                            animation: 'slideIn 0.3s ease-out',
                            display: 'flex',
                            alignItems: 'center',
                            gap: '12px'
                        }}
                    >
                        <div style={{ flex: 1 }}>
                            {toast.type === 'success' && '✅ '}
                            {toast.type === 'error' && '❌ '}
                            {toast.message}
                        </div>
                        {toast.action && (
                            <button
                                onClick={() => {
                                    toast.action.onClick();
                                    setToasts(prev => prev.filter(t => t.id !== toast.id));
                                }}
                                style={{
                                    background: 'rgba(255,255,255,0.2)',
                                    border: 'none',
                                    padding: '4px 10px',
                                    borderRadius: '6px',
                                    color: 'white',
                                    fontSize: '12px',
                                    cursor: 'pointer',
                                    fontWeight: '800'
                                }}
                            >
                                {toast.action.label}
                            </button>
                        )}
                    </div>
                ))}
            </div>
            <style>{`
                @keyframes slideIn {
                    from { opacity: 0; transform: translateX(20px); }
                    to { opacity: 1; transform: translateX(0); }
                }
            `}</style>
        </ToastContext.Provider>
    );
}

export const useToast = () => {
    const ctx = useContext(ToastContext);
    if (!ctx) throw new Error('useToast must be used within ToastProvider');
    return ctx;
};
