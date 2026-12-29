// Skip waiting and activate new service worker immediately
self.addEventListener('message', (event) => {
    if (event.data && event.data.type === 'SKIP_WAITING') {
        self.skipWaiting();
    }
    if (event.data && event.data.type === 'CLEAR_CACHE') {
        event.waitUntil(
            caches.keys().then((keyList) => {
                return Promise.all(keyList.map((key) => {
                    console.log('🗑️ [Service Worker] Clearing cache', key);
                    return caches.delete(key);
                }));
            }).then(() => {
                console.log('✅ [Service Worker] All caches cleared');
            })
        );
    }
});

const CACHE_NAME = 'pos-pro-v4';
const ASSETS_TO_CACHE = [
  '/',
  '/index.html',
  '/manifest.json',
  '/favicon.png'
];

// Runtime cache for assets (JS, CSS, images)
const ASSET_CACHE_NAME = 'pos-pro-assets-v1';
const STATIC_EXTENSIONS = /\.(js|css|png|jpg|jpeg|svg|gif|webp|ico|woff|woff2|ttf|otf)$/;

// Install event: cache initial assets
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      console.log('📦 [Service Worker] Caching app shell');
      // Use addAll with individual fallbacks so one 404 doesn't break the install
      return Promise.allSettled(
        ASSETS_TO_CACHE.map(url =>
          cache.add(url).catch(err => {
            console.warn(`⚠️ [Service Worker] Failed to cache ${url}:`, err.message);
          })
        )
      );
    })
  );
  // self.skipWaiting(); // Disabled to prevent constant refreshing during development
});

// Activate event: cleanup old caches
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keyList) => {
      return Promise.all(keyList.map((key) => {
        if (key !== CACHE_NAME) {
          console.log('🗑️ [Service Worker] Removing old cache', key);
          return caches.delete(key);
        }
      }));
    })
  );
   self.clients.claim(); // Disabled to prevent constant refreshing during development
});

// Fetch event: handle requests
self.addEventListener('fetch', (event) => {
  // Skip non-GET requests (POST /pull, POST /sync, etc.)
  if (event.request.method !== 'GET') return;

  const url = new URL(event.request.url);

  // Skip cross-origin requests (CDNs, analytics, etc.)
  if (url.origin !== self.location.origin) return;

  // API calls: Network-First, falling back to Cache (if offline)
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/sync/') || url.pathname.startsWith('/sales/') || url.pathname.startsWith('/products/') || url.pathname.startsWith('/auth/') || url.pathname.startsWith('/analytics/') || url.pathname.startsWith('/super-admin-api/')) {
    event.respondWith(
      fetch(event.request)
        .then((response) => {
          // Clone and cache successful API responses
          if (response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => {
              cache.put(event.request, copy);
            });
          }
          return response;
        })
        .catch(() => {
          // If network fails, try cache
          return caches.match(event.request).then(cached => {
            // Return cached response or a proper offline JSON error
            return cached || new Response(
              JSON.stringify({ error: 'Offline', code: 'OFFLINE' }),
              { status: 503, headers: { 'Content-Type': 'application/json' } }
            );
          });
        })
    );
    return;
  }

  // Static assets (JS, CSS, images): Network-First with Cache fallback
  event.respondWith(
    fetch(event.request)
      .then((networkResponse) => {
        // Cache successful asset responses for offline use
        if (networkResponse.ok) {
          const copy = networkResponse.clone();
          caches.open(ASSET_CACHE_NAME).then((cache) => {
            cache.put(event.request, copy);
          });
        }
        return networkResponse;
      })
      .catch(() => {
        // Network failed - try cache
        return caches.match(event.request).then((cachedResponse) => {
          if (cachedResponse) return cachedResponse;

          // For navigation requests, serve cached index.html
          if (event.request.mode === 'navigate') {
            return caches.match('/index.html');
          }

          return new Response('Offline', { status: 503 });
        });
      })
  );
});
