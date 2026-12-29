import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Link } from 'react-router-dom';
import { adminApi } from '../utils/api';
import { safelySaveToStorage } from '../utils/syncEngine';
import { colors, gradients, borderRadius, typography, spacing, createButtonStyle, createInputStyle, createCardStyle, layout } from '../utils/styles';

export default function AdminLogin() {
    const [email, setEmail] = useState('');
    const [password, setPassword] = useState('');
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState(null);
    const navigate = useNavigate();

    const handleSubmit = async (e) => {
        e.preventDefault();
        setLoading(true);
        setError(null);

        try {
            const data = await adminApi.login({ email, password });
            await safelySaveToStorage('adminToken', data.token);
            navigate('/admin/dashboard');
        } catch (err) {
            setError(err.message);
        } finally {
            setLoading(false);
        }
    };

    return (
        <div style={layout.container}>
            <div style={{
                ...createCardStyle(true),
                width: '100%',
                maxWidth: '400px'
            }}>
                <h1 style={{
                    fontSize: typography.sizes['2xl'],
                    fontWeight: typography.weights.black,
                    textAlign: 'center',
                    margin: 0,
                    marginBottom: spacing.sm,
                    background: gradients.accent,
                    WebkitBackgroundClip: 'text',
                    WebkitTextFillColor: 'transparent'
                }}>Super Admin</h1>
                <p style={{
                    fontSize: typography.sizes.base,
                    color: colors.text.secondary,
                    textAlign: 'center',
                    margin: 0,
                    marginBottom: spacing.xl
                }}>Global Control Plane</p>
                
                <form onSubmit={handleSubmit} style={{
                    ...layout.column,
                    gap: spacing.lg
                }}>
                    <div style={layout.column}>
                        <label style={{
                            fontSize: typography.sizes.sm,
                            fontWeight: typography.weights.semibold,
                            color: colors.text.secondary,
                            marginBottom: spacing.sm,
                            textTransform: 'uppercase',
                            letterSpacing: '0.5px'
                        }}>Admin Email</label>
                        <input 
                            type="email" 
                            value={email} 
                            onChange={(e) => setEmail(e.target.value)}
                            style={createInputStyle()}
                            placeholder="admin@pos.com"
                            autoComplete="email"
                            required
                        />
                    </div>
                    <div style={layout.column}>
                        <label style={{
                            fontSize: typography.sizes.sm,
                            fontWeight: typography.weights.semibold,
                            color: colors.text.secondary,
                            marginBottom: spacing.sm,
                            textTransform: 'uppercase',
                            letterSpacing: '0.5px'
                        }}>Password</label>
                        <input 
                            type="password" 
                            value={password} 
                            onChange={(e) => setPassword(e.target.value)}
                            style={createInputStyle()}
                            placeholder="••••••••"
                            autoComplete="current-password"
                            required
                        />
                    </div>
                    
                    {error && <div style={{
                        padding: spacing.md,
                        background: 'rgba(251, 113, 133, 0.1)',
                        border: `1px solid ${colors.danger}`,
                        borderRadius: borderRadius.md,
                        color: colors.danger,
                        fontSize: typography.sizes.sm,
                        fontWeight: typography.weights.medium
                    }}>{error}</div>}
                    
                    <button 
                        type="submit" 
                        disabled={loading} 
                        style={{
                            ...createButtonStyle('primary', 'lg'),
                            width: '100%',
                            height: '56px'
                        }}
                    >
                        {loading ? 'Authenticating...' : 'Enter Dashboard'}
                    </button>
                </form>
                
                <div style={{
                    textAlign: 'center',
                    marginTop: spacing.xl,
                    paddingTop: spacing.lg,
                    borderTop: `1px solid ${colors.border.light}`
                }}>
                    <Link to="/login" style={{
                        color: colors.text.secondary,
                        textDecoration: 'none',
                        fontSize: typography.sizes.sm,
                        fontWeight: typography.weights.medium
                    }}>
                        &larr; Back to POS Login
                    </Link>
                </div>
            </div>
        </div>
    );
}
