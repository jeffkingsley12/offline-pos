# Code Review — Admin Dashboard Codebase

> Scope: `api.js`, `adminIdb.js`, `exportUtils.js`, `formatters.js`, `styles.js`,
> `AdminDashboard.jsx`, `AdminLogin.jsx`, `Login.jsx`, `Signup.jsx`,
> `UnifiedSignup.jsx`, `useAdminAuth.jsx`, `useAdminCache.js`, `useAuth.jsx`,
> `useDashboardData.js`, `useInventory.js`, `useTenant.jsx`
>
> The console log attached to the submission was invaluable — it exposes a
> repeating "Component unmounted while fetching" loop and confirms that `admins`
> always stays `[]` despite a successful API response.

---

## Severity Legend

| Symbol | Meaning |
|--------|---------|
| 🔴 | Critical — data loss, security, crash in production |
| 🟠 | High — significant behavioral bug or silent failure |
| 🟡 | Medium — quality / maintainability debt |
| 🔵 | Low — minor / polish |

---

## Critical 🔴

### 1. `Signup.jsx` — Hardcoded debug text rendered in production UI

```jsx
<div style={{ marginTop: '16px' }}>location</div>
```

This literal string `"location"` renders between the location input and the
password field in the production signup form. It is a leftover debug artifact.
**Fix:** Delete the element entirely.

---

### 2. `useDashboardData.js` + `AdminDashboard.jsx` — Unstable `showToast` reference causes an infinite re-fetch loop (confirmed by logs)

`fetchData` is a `useCallback` that lists `showToast` as a dependency:

```js
const fetchData = useCallback(async (timeRange) => { … }, [showToast, isAuthenticated]);
```

`AdminDashboard` then puts `fetchData` in its effect dependency array:

```js
useEffect(() => {
    if (!isAuthenticated) return;
    fetchData(timeRange);
}, [timeRange, fetchData, isAuthenticated]);   // ← fetchData changes → effect re-runs
```

If `useToast()` returns a new `showToast` reference on every render (common
when the context value isn't memoized), `fetchData` gets a new identity on
every render, which re-triggers the effect, which fires six parallel API calls,
which update state, which re-renders, which creates a new `showToast`… The
console log shows exactly this: 5–6 sequential waves of all six admin endpoints.

**Fix (two-part):**
- In `useDashboardData`, stabilise the `showToast` reference via a ref so it
  is **not** in the `useCallback` dependency array.
- The `isMountedRef` check inside `fetchData` is correct for true unmounts, but
  it **must not** short-circuit the `finally { setLoading(false) }` block,
  otherwise the spinner never clears when the component remounts (visible in
  the logs: `loading: true isAuthenticated: true` persists across many renders).

**Fix applied in:** `useDashboardData.js`

---

### 3. `useDashboardData.js` — `isMountedRef` exported, breaking encapsulation and the abort guard

```js
return { …, isMountedRef };   // ← should be internal
```

Exporting the ref means callers can write to it, defeating the entire unmount
guard. It is also not consumed by any caller in the provided files. Remove it
from the return value.

---

### 4. `useAdminAuth.jsx` — JWT expiry not validated client-side

The hook decodes the JWT payload and extracts `id`, but never checks the `exp`
claim. A user whose token expired hours ago will stay "authenticated" in the
UI indefinitely (until the next API call returns 401 and the server-side check
in `api.js` redirects them). During that window the dashboard renders with stale
auth state, and any write operation will silently fail with 401.

```js
// Missing:
if (decoded.exp && decoded.exp * 1000 < Date.now()) throw new Error('Token expired');
```

**Fix applied in:** `useAdminAuth.jsx`

---

### 5. `useAdminAuth.jsx` — Malformed token not fully guarded

`token.split('.')[1]` is `undefined` if the stored value has fewer than three
dot-separated parts (e.g., a session ID accidentally written to `adminToken`).
`atob(undefined)` throws `InvalidCharacterError` with a confusing message that
obscures the real problem.

```js
// Missing guard:
const parts = token.split('.');
if (parts.length !== 3) throw new Error('Malformed JWT');
```

**Fix applied in:** `useAdminAuth.jsx`

---

### 6. `adminIdb.js` — `clear()` resolves each store's `Promise` on `req.onsuccess`, not `tx.oncomplete`

```js
await new Promise((resolve, reject) => {
    const req = tx.objectStore(storeName).clear();
    req.onsuccess = () => resolve();   // ← NOT durable yet
    req.onerror  = () => reject(req.error);
});
```

Per the IndexedDB spec, a write is only durable after the enclosing transaction
commits. `onsuccess` fires when the operation is *accepted* into the
transaction, not when it is written to disk. A crash between `onsuccess` and
commit leaves the store partially cleared. Use `tx.oncomplete` / `tx.onerror` /
`tx.onabort` — exactly as the `set()` method already does.

**Fix applied in:** `adminIdb.js`

---

### 7. `UnifiedSignup.jsx` — Stale closure in `handleChange`

```js
const handleChange = (e) => {
    setFormData({ ...formData, [e.target.name]: e.target.value });
    //            ^^^^^^^^^^^^ captured from outer scope — stale
};
```

When React batches two rapid change events (e.g., autofill), the second event
sees the formData from *before* the first update was applied, silently
overwriting the first change. Use the functional updater form:

```js
setFormData(prev => ({ ...prev, [e.target.name]: e.target.value }));
```

Same bug exists in `handleRoleSelect`. **Fix applied in:** `UnifiedSignup.jsx`

---

## High 🟠

### 8. `useDashboardData.js` — Production `console.log` calls leak response data

Only the very first debug log is guarded by `if (DEBUG)`. The rest —
`'⏳ Awaiting API results...'`, `'🏁 API results settled'`, the detailed
`results.map(…)` dump that includes `.value` (actual API response bodies) — all
fire in production builds. This pollutes the browser console for every user
and can expose tenant/admin data to anyone with DevTools open.

**Fix:** Wrap every `console.log` in `if (DEBUG)`. **Fix applied in:**
`useDashboardData.js`

---

### 9. `useAdminCache.js` — `loadInit` has no error handling; stale-while-revalidate flickers loading state

```js
useEffect(() => {
    const loadInit = async () => {
        const cached = await adminIDB.get(storeName, cacheKey);   // can throw
        if (cached) { setData(cached); setIsStale(true); }
        await refresh();   // sets loading: true *after* data is already shown
    };
    loadInit();
}, [storeName, cacheKey, refresh]);
```

Two problems:
1. If `adminIDB.get()` throws (e.g., during `clear()`), the error propagates to
   an unhandled promise rejection — nothing is caught, no error state is set.
2. The UX sequence is: show cached data → `refresh()` sets `loading: true` →
   show spinner over data that was already there. The loading flag should only
   transition to `true` when there is *no* cached data to show.

**Fix applied in:** `useAdminCache.js`

---

### 10. `useAdminCache.js` — Potential infinite re-fetch if `fetchFn` is not memoized by the caller

`refresh` depends on `fetchFn`. If the caller passes an inline arrow function,
`fetchFn` gets a new identity on every render → `refresh` changes → the
`useEffect` re-runs → fires a network request → state updates → re-render →
new `fetchFn`… infinite loop.

The hook should document this contract clearly (callers must pass a stable
reference) and defensively accept a ref of `fetchFn` to eliminate the
dependency entirely. **Fix applied in:** `useAdminCache.js`

---

### 11. `api.js` — `_redirecting` guard stored on the function object; cleared by HMR / hot-reload

```js
if (!apiRequest._redirecting) {
    apiRequest._redirecting = true;
    // …
}
```

During development, Vite's HMR replaces the `apiRequest` function on every
save, resetting `_redirecting` to `undefined`. Multiple concurrent 401 responses
can then race to redirect. Also, the flag is never cleared on a successful
navigation (the `setTimeout` clears it, but only if the page doesn't actually
reload — in browsers that do reload, the flag is gone anyway). Move it to a
module-level variable for clarity and correctness.

**Fix applied in:** `api.js`

---

### 12. `api.js` — `DEFAULT_ADMIN_API_URL` is dead code

```js
const DEFAULT_ADMIN_API_URL = '';   // defined but never referenced
```

`ADMIN_API_BASE_URL` is the variable actually used. Remove the unused constant.

---

### 13. `useAuth.jsx` — `logout` does not invalidate the server-side token

The logout callback only clears `localStorage` and resets React state. If
the JWT is short-lived this is acceptable, but if the backend supports a
revocation endpoint (blocklist / refresh-token invalidation), the client
should call it. At minimum add a comment documenting the intentional omission.

---

### 14. `useInventory.js` — Shared `loading` flag races between concurrent operations

`addStock`, `removeStock`, `getTransactions`, and `fetchValuation` all share
a single `loading` state. If two operations overlap, `setLoading(false)` from
whichever finishes first clears the spinner while the other is still in-flight.

**Fix:** Give each operation its own loading key (e.g., a `Map` or separate
boolean states), or use a ref-counted semaphore. **Fix applied in:**
`useInventory.js`

---

### 15. `adminIdb.js` — No `onversionchange` handler; multi-tab upgrades corrupt the connection

When another browser tab opens the same origin and upgrades the IndexedDB to a
higher version, the browser fires `onversionchange` on every existing connection
and expects them to close. Without a handler, the tab with the open connection
will block the upgrade, leaving the upgrading tab stalled. Browsers eventually
force-close the connection which puts `dbPromise` into a bad state.

```js
request.onsuccess = () => {
    const db = request.result;
    db.onversionchange = () => { db.close(); dbPromise = null; };
    resolve(db);
};
```

**Fix applied in:** `adminIdb.js`

---

### 16. `UnifiedSignup.jsx` — `parseInt` without radix

```js
minOrderAmount: parseInt(formData.minOrderAmount) || 0
```

`parseInt` without a radix falls back to implementation-defined behaviour for
strings starting with `0` (octal in older engines). Always pass `10`:
`parseInt(formData.minOrderAmount, 10)`.

---

## Medium 🟡

### 17. `useDashboardData.js` — No request deduplication or debouncing

Rapid `timeRange` changes fire six concurrent batches of API calls with no
cancellation of in-flight requests. The hook should use an `AbortController`
whose signal is passed to each `adminApi.*` call, and abort it at the start of
the next `fetchData` invocation. The API layer already supports `options.signal`.

---

### 18. `formatters.js` — `Intl.NumberFormat` / `Intl.DateTimeFormat` constructed on every call

```js
export function formatCurrency(value) {
    return new Intl.NumberFormat('en-US', { … }).format(…);
}
```

`Intl.NumberFormat` construction is expensive. In a table with 1,000 rows each
calling `formatCurrency`, this creates 1,000 formatter objects. Cache the
formatters at module scope:

```js
const currencyFormatter = new Intl.NumberFormat('en-US', { … });
export const formatCurrency = (value) => currencyFormatter.format(…);
```

**Fix applied in:** `formatters.js`

---

### 19. `styles.js` — Style factory functions create new object references on every call

`createButtonStyle()`, `createInputStyle()`, `createCardStyle()`, and
`createInputFocusHandlers()` return new objects/functions each time. When called
inside JSX render paths, this prevents `React.memo` and `shouldComponentUpdate`
from bailing out. Cache common variants or export pre-built style constants.

---

### 20. `Login.jsx` — Email format not validated (inconsistent with `Signup.jsx`)

`Signup.jsx` validates with `/^[^\s@]+@[^\s@]+\.[^\s@]+$/`. `Login.jsx`
only checks `!form.email.trim()`. The `type="email"` input does browser-level
validation on submit, but the `validate()` function exits early before that
check runs when the field is technically non-empty but malformed.

---

### 21. `api.js` — `inventoryApi.getTransactions` may stringify `undefined` values into the URL

```js
getTransactions: (productId, params = {}) =>
    apiRequest(`/api/inventory/transactions/${productId}?${new URLSearchParams(params)}`)
```

If `params` contains `undefined` values (e.g., `{ limit: undefined }`),
`URLSearchParams` stringifies them as the literal string `"undefined"`. Filter
them out the same way `productsApi.list()` does.

---

### 22. `useAuth.jsx` — `authApi.me()` called on every session hydration when `location` is absent

Any existing session that predates the `location` field being added triggers a
network round-trip before the app becomes interactive. This adds ~200–500ms to
every cold startup for those users. Consider a one-time migration flag or
deferring the fetch until the location is actually needed.

---

### 23. `Signup.jsx` — Minimum password length is 6 characters

Six characters is OWASP-below-recommended for 2024. Raise to 8 (NIST SP
800-63B minimum) or 12 for a production POS system that handles financial data.
Consistent with `UnifiedSignup.jsx` which also uses 6.

---

## Low 🔵

### 24. `exportUtils.js` — CSV injection mitigation uses `\t` prefix (non-standard)

Prepending a tab character is non-standard and will appear as visible whitespace
in some spreadsheet apps. The common defenses are: (a) prepend a single-quote
`'` so Excel shows the value as text, or (b) reject the upload server-side.
The current approach is better than nothing but worth noting.

---

### 25. `formatters.js` — `formatNumber` uses `value || 0` which coerces `false` and `NaN`

`value || 0` treats `false`, `''`, and `NaN` identically. Use
`Number(value) || 0` or `isFinite(Number(value)) ? Number(value) : 0` to be
explicit.

---

### 26. `useTenant.jsx` — No issues

Clean selector hook over `useAuth` context. No changes needed.

---

## Summary Table

| File | Issues | Severity |
|------|--------|----------|
| `useDashboardData.js` | Infinite re-fetch, production logs, exported internal ref, no abort | 🔴🟠🟠🟡 |
| `Signup.jsx` | Debug text in UI, weak password | 🔴🔵 |
| `useAdminAuth.jsx` | No expiry check, malformed token guard | 🔴🔴 |
| `adminIdb.js` | Wrong commit point in `clear()`, no `onversionchange` | 🔴🟠 |
| `UnifiedSignup.jsx` | Stale closure, `parseInt` no radix | 🔴🟡 |
| `useAdminCache.js` | No error handling, loading flicker, unstable deps | 🟠🟠 |
| `api.js` | `_redirecting` on function, dead code, URLSearchParams | 🟠🟡🟡 |
| `useAuth.jsx` | No server-side token revocation, extra startup fetch | 🟠🟡 |
| `useInventory.js` | Shared loading flag race | 🟠 |
| `formatters.js` | Formatter not cached, `||` coercion | 🟡🔵 |
| `Login.jsx` | Inconsistent email validation | 🟡 |
| `styles.js` | New objects on every call | 🟡 |
| `AdminDashboard.jsx` | See `useDashboardData` fix | — |
| `AdminLogin.jsx` | No issues | ✅ |
| `useTenant.jsx` | No issues | ✅ |
| `exportUtils.js` | Non-standard CSV injection prefix | 🔵 |
