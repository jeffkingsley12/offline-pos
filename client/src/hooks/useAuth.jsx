import { useState, useEffect, useCallback, createContext, useContext } from 'react';
import { authApi } from '../utils/api';
import { switchTenantDatabase } from '../utils/idb';
import { safelySaveToStorage } from '../utils/syncEngine.jsx';

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
    const [user, setUser] = useState(null);
    const [loading, setLoading] = useState(true);
    const [isAuthenticated, setIsAuthenticated] = useState(false);

    // Initialize auth state from localStorage
    useEffect(() => {
        const initAuth = async () => {
            const token = typeof localStorage !== 'undefined' ? localStorage.getItem('token') : null;
            const storedUser = typeof localStorage !== 'undefined' ? localStorage.getItem('user') : null;

            if (token && storedUser) {
                try {
                    const parsedUser = JSON.parse(storedUser);

                    // FIX: Fetch tenant location if missing (for existing sessions)
                    if (!parsedUser.location) {
                        try {
                            const userInfo = await authApi.me();
                            const updatedUser = { ...parsedUser, location: userInfo.location };
                            await safelySaveToStorage('user', JSON.stringify(updatedUser));
                            setUser(updatedUser);
                        } catch {
                            setUser(parsedUser);
                        }
                    } else {
                        setUser(parsedUser);
                    }
                    setIsAuthenticated(true);
                } catch {
                    if (typeof localStorage !== 'undefined') {
                        localStorage.removeItem('token');
                        localStorage.removeItem('user');
                    }
                }
            }

            setLoading(false);
        };

        initAuth();
    }, []);
    
    const login = useCallback(async (token, userData) => {
        await safelySaveToStorage('token', token);
        await safelySaveToStorage('user', JSON.stringify(userData));
        // Switch to new tenant's IndexedDB database
        await switchTenantDatabase();
        setUser(userData);
        setIsAuthenticated(true);
    }, []);
    
    const logout = useCallback(async () => {
        if (typeof localStorage !== 'undefined') {
            localStorage.removeItem('token');
            localStorage.removeItem('user');
        }
        // Switch to "no tenant" database (clears caches, resets connection)
        await switchTenantDatabase();
        setUser(null);
        setIsAuthenticated(false);
    }, []);
    
    const value = {
        user,
        isAuthenticated,
        loading,
        login,
        logout
    };
    
    return (
        <AuthContext.Provider value={value}>
            {children}
        </AuthContext.Provider>
    );
}

export function useAuth() {
    const context = useContext(AuthContext);
    if (!context) {
        throw new Error('useAuth must be used within AuthProvider');
    }
    return context;
}
