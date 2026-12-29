import { useAuth } from './useAuth';

/**
 * useTenant - Access tenant information including location
 * 
 * Returns tenant details from the authenticated user context.
 * The location field is synced from the server during login/signup
 * and persisted in localStorage.
 * 
 * @returns {Object} Tenant info: { tenantId, businessName, location, currency, role }
 * 
 * @example
 * function ShopHeader() {
 *   const { businessName, location } = useTenant();
 *   return (
 *     <header>
 *       <h1>{businessName}</h1>
 *       <p>{location || 'No location set'}</p>
 *     </header>
 *   );
 * }
 */
export function useTenant() {
    const { user } = useAuth();

    return {
        tenantId: user?.tenantId || null,
        businessName: user?.businessName || 'Your Business',
        location: user?.location || null,
        currency: user?.currency || '$',
        role: user?.role || 'cashier',
        isOwner: user?.role === 'owner',
        isManager: user?.role === 'manager' || user?.role === 'owner',
        isAuthenticated: !!user
    };
}
