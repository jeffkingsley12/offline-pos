import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App.jsx';
import './index.css';
import { initOfflineDB } from './utils/idb';

const root = ReactDOM.createRoot(document.getElementById('root'));

function renderApp() {
  root.render(
    <React.StrictMode>
      <App />
    </React.StrictMode>
  );
}

// Initialize IndexedDB (best-effort)
initOfflineDB()
  .then(() => {
    console.log('✅ Offline database ready');
  })
  .catch(err => {
    console.error('⚠️ Failed to initialize offline database:', err);
    console.warn('App will continue without offline support. Data will sync from server on next successful connection.');
  })
  .finally(() => {
    renderApp();
  });

// Service Worker handling
if ('serviceWorker' in navigator) {
  if (import.meta.env.DEV) {
    // In development, unregister any active service worker so hot reload and updates work immediately
    navigator.serviceWorker.getRegistrations().then((registrations) => {
      for (const registration of registrations) {
        registration.unregister();
      }
    });
  } else {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/service-worker.js')
        .then(reg => {
          console.log('🚀 Service Worker registered', reg);

          reg.addEventListener('updatefound', () => {
            const newWorker = reg.installing;
            newWorker.addEventListener('statechange', () => {
              if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
                window.dispatchEvent(new CustomEvent('swUpdated', { detail: reg }));
              }
            });
          });
        })
        .catch(err => console.error('❌ Service Worker registration failed', err));
    });
  }
}
