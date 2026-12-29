import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';

/**
 * Custom hook for admin authentication.
 * Validates the JWT token, checks expiry, and extracts the admin ID.
 * Redirects to the login page if the token is absent, malformed, or expired.
 *
 * NOTE: This decodes the JWT payload without verifying the signature.
 * The signature is verified server-side on every authenticated API request.
 * Client-side decoding is used only for UI state management (e.g., knowing
 * which admin is logged in) — not for security decisions.
 */
export function useAdminAuth() {
    const navigate = useNavigate();
    const [adminId, setAdminId] = useState(null);

    useEffect(() => {
        const token = localStorage.getItem('adminToken');

        if (!token) {
            navigate('/admin/login');
            return;
        }

        try {
            // Guard: a valid JWT has exactly three dot-separated segments.
            const parts = token.split('.');
            if (parts.length !== 3) {
                throw new Error('Malformed JWT: expected 3 segments');
            }

            // JWTs use URL-safe base64 (RFC 4648 §5) — normalise to standard
            // base64 before passing to atob(), then decode UTF-8 bytes properly.
            const b64url = parts[1];
            const b64    = b64url.replace(/-/g, '+').replace(/_/g, '/');
            const padded = b64 + '='.repeat((4 - b64.length % 4) % 4);

            const binaryString = atob(padded);
            const bytes        = Uint8Array.from(binaryString, c => c.charCodeAt(0));
            const decoded      = JSON.parse(new TextDecoder().decode(bytes));

            if (!decoded?.id) {
                throw new Error('Token payload missing id claim');
            }

            // Check token expiry client-side.  The server also validates `exp`
            // on every request, but catching it here avoids a flash of the
            // dashboard UI before the first API call returns a 401.
            if (decoded.exp && decoded.exp * 1000 < Date.now()) {
                throw new Error('Token has expired');
            }

            setAdminId(decoded.id);
        } catch {
            localStorage.removeItem('adminToken');
            navigate('/admin/login');
        }
    }, [navigate]);

    return { adminId };
}
