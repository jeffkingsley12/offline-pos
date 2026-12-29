const API_BASE_URL = import.meta.env.VITE_API_URL || '';
export { API_BASE_URL };

// FIX: The previous default ('http://localhost:3001') caused all admin requests
// to bypass the dev proxy, going directly to the backend origin.  Setting the
// default to '' means requests use the same relative-URL path as regular
// requests, routing them through the Vite dev proxy defined in vite.config.js.
//
// In production, set VITE_ADMIN_API_URL to the absolute admin API URL when the
// admin service lives on a different host/port from the main API.
const ADMIN_API_BASE_URL = import.meta.env.VITE_ADMIN_API_URL || '';

const DEBUG = import.meta.env.MODE !== 'production';

// Default request timeout in milliseconds.
const REQUEST_TIMEOUT_MS = 30000;

// FIX: Moved from `apiRequest._redirecting` (property on the function object)
// to a module-level variable.  The function-property approach is cleared by
// Vite HMR on every save (the function is replaced), allowing multiple
// concurrent 401 responses to race to the redirect URL in development.
let _isRedirecting = false;

class ApiError extends Error {
    constructor(message, status, code, details = {}) {
        super(message);
        this.name       = 'ApiError';
        this.status     = status;
        this.code       = code;
        this.retryAfter = details.retryAfter;
    }
}

async function apiRequest(endpoint, options = {}) {
    const isAdminRequest = endpoint.startsWith('/api/super-admin-api');
    const url = isAdminRequest
        ? `${ADMIN_API_BASE_URL}${endpoint}`
        : `${API_BASE_URL}${endpoint}`;

    if (DEBUG && isAdminRequest) {
        console.log('[API] Admin request to:', url);
    }

    const headers = {
        'Content-Type': 'application/json',
        ...options.headers
    };

    const tokenKey = isAdminRequest ? 'adminToken' : 'token';
    const token    = typeof localStorage !== 'undefined' ? localStorage.getItem(tokenKey) : null;

    if (token) {
        headers['Authorization'] = `Bearer ${token}`;
    }

    // Add tenant ID header for context verification.
    const userJson = typeof localStorage !== 'undefined' ? localStorage.getItem('user') : null;
    if (userJson) {
        try {
            const user = JSON.parse(userJson);
            const tenantId = user?.tenantId || user?.tenant_id;
            if (tenantId) {
                headers['X-Tenant-Id'] = tenantId;
            }
        } catch {
            console.warn('⚠️ Failed to parse user from localStorage for tenant context');
        }
    }

    // FALLBACK: Extract tenant ID from JWT payload if not in localStorage.
    if (!headers['X-Tenant-Id'] && token && !isAdminRequest) {
        try {
            const tokenParts = token.split('.');
            if (tokenParts.length === 3) {
                // JWTs use URL-safe base64 (RFC 4648 §5) — normalise before atob().
                const b64    = tokenParts[1].replace(/-/g, '+').replace(/_/g, '/');
                const padded = b64 + '='.repeat((4 - b64.length % 4) % 4);
                const payload = JSON.parse(atob(padded));
                const tenantId = payload?.tenantId || payload?.tenant_id;
                if (tenantId) {
                    headers['X-Tenant-Id'] = tenantId;
                    if (DEBUG) console.log('🔑 Extracted tenantId from JWT payload');
                }
            }
        } catch {
            // Silent fail — token may not be a JWT or may be malformed.
        }
    }

    if (DEBUG) {
        // Only log non-sensitive fields to avoid exposing auth data to browser
        // extensions with console access.
        console.log('🔍 API Request:', {
            endpoint,
            method:     options.method || 'GET',
            hasTenantId: !!headers['X-Tenant-Id'],
            hasToken:   !!token
        });
    }

    const config = { ...options, headers };

    if (options.body && typeof options.body === 'object') {
        config.body = JSON.stringify(options.body);
    }

    const timeoutController = new AbortController();
    const timeoutId         = setTimeout(() => timeoutController.abort(), REQUEST_TIMEOUT_MS);

    config.signal = typeof AbortSignal !== 'undefined' && AbortSignal.any
        ? AbortSignal.any([timeoutController.signal, ...(options.signal ? [options.signal] : [])])
        : timeoutController.signal;

    if (options.signal && !AbortSignal.any) {
        options.signal.addEventListener('abort', () => timeoutController.abort(), { once: true });
    }

    try {
        const response    = await fetch(url, config);
        const contentType = response.headers.get('content-type');

        if (!contentType || !contentType.includes('application/json')) {
            const text = await response.text();
            throw new ApiError(
                `Server returned non-JSON response: ${text.substring(0, 100)}`,
                response.status,
                'NON_JSON_RESPONSE'
            );
        }

        const data = await response.json();

        if (DEBUG) {
            console.log(`📡 API [${config.method || 'GET'}] ${endpoint}:`, {
                status: response.status,
                ok:     response.ok,
                data
            });
        }

        if (!response.ok) {
            if (response.status === 401) {
                const isAuthEndpoint = endpoint.includes('/auth/login') ||
                                       endpoint.includes('/auth/signup') ||
                                       endpoint.includes('/admin/login');

                if (!isAuthEndpoint && typeof localStorage !== 'undefined' && !_isRedirecting) {
                    _isRedirecting = true;
                    console.warn(`🔑 Session expired (401) at ${endpoint}. Redirecting...`);
                    // Defer navigation so any concurrent 401 responses can still log
                    // before the page unloads, and to avoid aborting sibling requests.
                    if (isAdminRequest) {
                        localStorage.removeItem('adminToken');
                        setTimeout(() => { _isRedirecting = false; window.location.href = '/admin/login'; }, 0);
                    } else {
                        localStorage.removeItem('token');
                        localStorage.removeItem('user');
                        setTimeout(() => { _isRedirecting = false; window.location.href = '/login'; }, 0);
                    }
                }
            }

            if (response.status === 409) {
                console.warn(`⚠️ Version conflict (409) at ${endpoint}.`);
                throw new ApiError(
                    data?.error || 'Version conflict: Data was modified by another client',
                    response.status,
                    'VERSION_MISMATCH'
                );
            }

            if (response.status === 429) {
                const retryAfter = response.headers.get('Retry-After');
                const backoffMs  = retryAfter ? parseInt(retryAfter, 10) * 1000 : 5000;
                console.warn(`⏱️ Rate limited (429) at ${endpoint}. Backing off ${backoffMs}ms`);
                throw new ApiError(
                    data?.error || `Rate limit exceeded. Retry after ${backoffMs}ms`,
                    response.status,
                    'RATE_LIMIT',
                    { retryAfter: backoffMs }
                );
            }

            throw new ApiError(
                data?.error || `HTTP ${response.status}`,
                response.status,
                data?.code
            );
        }

        return data;

    } catch (err) {
        if (err instanceof ApiError) throw err;

        if (err.name === 'AbortError') {
            const isCallerCancelled = options.signal?.aborted && !timeoutController.signal.aborted;
            if (isCallerCancelled) {
                throw new ApiError('Request cancelled', 0, 'CANCELLED');
            }
            throw new ApiError(`Request timed out after ${REQUEST_TIMEOUT_MS}ms`, 0, 'TIMEOUT');
        }

        console.error(`❌ API Error [${endpoint}]:`, err);
        throw new ApiError(err.message || 'Network error', 0, 'NETWORK_ERROR');

    } finally {
        clearTimeout(timeoutId);
    }
}

export const apiCall = apiRequest;

// Auth API
export const authApi = {
    signup:           (data) => apiRequest('/api/auth/signup',           { method: 'POST', body: data }),
    unifiedSignup:    (data) => apiRequest('/api/auth/signup-unified',   { method: 'POST', body: data }),
    upgradeToSupplier:(data) => apiRequest('/api/auth/upgrade-to-supplier', { method: 'POST', body: data }),
    login:            (data) => apiRequest('/api/auth/login',            { method: 'POST', body: data }),
    me:               ()     => apiRequest('/api/auth/me'),
    listStaff:        ()     => apiRequest('/api/auth/staff'),
    registerStaff:    (data) => apiRequest('/api/auth/register-staff',   { method: 'POST', body: data })
};

// Products API
export const productsApi = {
    list: (params = {}) => {
        const cleanParams = Object.fromEntries(
            Object.entries(params).filter(([, v]) => v !== undefined && v !== null)
        );
        const query = new URLSearchParams(cleanParams).toString();
        return apiRequest(`/api/products${query ? `?${query}` : ''}`);
    },
    get:    (id)       => apiRequest(`/api/products/${id}`),
    create: (data)     => apiRequest('/api/products',    { method: 'POST',   body: data }),
    update: (id, data) => apiRequest(`/api/products/${id}`, { method: 'PUT', body: data }),
    delete: (id)       => apiRequest(`/api/products/${id}`, { method: 'DELETE' })
};

// Sales API
export const salesApi = {
    list: (params = {}) => {
        const cleanParams = Object.fromEntries(
            Object.entries(params).filter(([, v]) => v !== undefined && v !== null)
        );
        const query = new URLSearchParams(cleanParams).toString();
        return apiRequest(`/api/sales${query ? `?${query}` : ''}`);
    },
    get:    (id)       => apiRequest(`/api/sales/${id}`),
    create: (data)     => apiRequest('/api/sales',    { method: 'POST', body: data }),
    stats:  (period = 'today') => apiRequest(`/api/sales/stats/summary?period=${period}`)
};

// Analytics API
export const analyticsApi = {
    overview:      ()             => apiRequest('/api/analytics/overview'),
    timeseries:    (days = 30)    => apiRequest(`/api/analytics/timeseries?days=${days}`),
    topProducts:   (limit = 5)    => apiRequest(`/api/analytics/top-products?limit=${limit}`),
    hourly:        (days = 7)     => apiRequest(`/api/analytics/hourly?days=${days}`),
    dashboard:     (days = 30)    => apiRequest(`/api/analytics/dashboard?days=${days}`),
    workers:       (days = 30)    => apiRequest(`/api/analytics/workers?days=${days}`),
    workerDetails: (id, days = 1) => apiRequest(`/api/analytics/workers/${id}/details?days=${days}`),
    lowStock:      ()             => apiRequest('/api/products/low-stock'),

    downloadEODReport: async () => {
        const token = typeof localStorage !== 'undefined' ? localStorage.getItem('token') : null;

        const timeoutController = new AbortController();
        const timeoutId         = setTimeout(() => timeoutController.abort(), REQUEST_TIMEOUT_MS);

        try {
            const response = await fetch(`${API_BASE_URL}/api/analytics/report/eod`, {
                headers: token ? { 'Authorization': `Bearer ${token}` } : {},
                signal:  timeoutController.signal
            });

            if (!response.ok) {
                const errData = await response.json().catch(() => null);
                throw new ApiError(
                    errData?.error || `Failed to download report (HTTP ${response.status})`,
                    response.status,
                    errData?.code
                );
            }

            return response.blob();
        } catch (err) {
            if (err instanceof ApiError) throw err;
            if (err.name === 'AbortError') {
                throw new ApiError(`Report download timed out after ${REQUEST_TIMEOUT_MS}ms`, 0, 'TIMEOUT');
            }
            throw new ApiError(err.message || 'Network error', 0, 'NETWORK_ERROR');
        } finally {
            clearTimeout(timeoutId);
        }
    }
};

// Inventory API
export const inventoryApi = {
    // FIX: Filter undefined/null params before building the query string.
    // URLSearchParams stringifies undefined as the literal text "undefined",
    // which the server receives as a valid (but wrong) value.
    getTransactions: (productId, params = {}) => {
        const cleanParams = Object.fromEntries(
            Object.entries(params).filter(([, v]) => v !== undefined && v !== null)
        );
        const query = new URLSearchParams(cleanParams).toString();
        return apiRequest(`/api/inventory/transactions/${productId}${query ? `?${query}` : ''}`);
    },
    addStock:    (data) => apiRequest('/api/inventory/add-stock',    { method: 'POST', body: data }),
    removeStock: (data) => apiRequest('/api/inventory/remove-stock', { method: 'POST', body: data }),
    getLowStock: ()     => apiRequest('/api/inventory/low-stock'),
    getValuation:()     => apiRequest('/api/inventory/valuation')
};

// Super Admin API
export const adminApi = {
    login: (data) => apiRequest('/api/super-admin-api/login', {
        method: 'POST',
        body:   data,
        headers: { 'Cache-Control': 'no-cache', 'Pragma': 'no-cache' }
    }),

    overview:    ()          => apiRequest('/api/super-admin-api/metrics/overview'),
    topTenants:  ()          => apiRequest('/api/super-admin-api/metrics/top-tenants'),
    timeseries:  (days = 30) => apiRequest(`/api/super-admin-api/metrics/timeseries?days=${days}`),
    stats:       ()          => apiRequest('/api/super-admin-api/stats'),

    getTenants:  ()     => apiRequest('/api/super-admin-api/tenants'),
    deleteTenant:(id)   => apiRequest(`/api/super-admin-api/tenants/${id}`, {
        method:  'DELETE',
        headers: { 'X-Confirm-Delete': 'DELETE' }
    }),

    getAdmins:   ()          => apiRequest('/api/super-admin-api/admins'),
    createAdmin: (data)      => apiRequest('/api/super-admin-api/admins',    { method: 'POST',   body: data }),
    updateAdmin: (id, data)  => apiRequest(`/api/super-admin-api/admins/${id}`, { method: 'PUT', body: data }),
    deleteAdmin: (id)        => apiRequest(`/api/super-admin-api/admins/${id}`, { method: 'DELETE' }),

    getBilling:  ()          => apiRequest('/api/super-admin-api/billing')
};

// Cash Management & Shifts API
export const cashShiftsApi = {
    getRegisters: () => apiRequest('/api/v2/cash/registers'),
    createRegister: (data) => apiRequest('/api/v2/cash/registers', { method: 'POST', body: data }),
    getCurrentShift: () => apiRequest('/api/v2/cash/shifts/current'),
    openShift: (data) => apiRequest('/api/v2/cash/shifts/open', { method: 'POST', body: data }),
    closeShift: (id, data) => apiRequest(`/api/v2/cash/shifts/${id}/close`, { method: 'POST', body: data }),
    payIn: (id, data) => apiRequest(`/api/v2/cash/shifts/${id}/pay-in`, { method: 'POST', body: data }),
    payOut: (id, data) => apiRequest(`/api/v2/cash/shifts/${id}/pay-out`, { method: 'POST', body: data })
};

// Mobile Money Checkout API
export const mobileMoneyApi = {
    collect: (data) => apiRequest('/api/v2/payments/mobile-money/collect', { method: 'POST', body: data })
};

export { ApiError, apiRequest };
