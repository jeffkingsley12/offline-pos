import { useState } from 'react';
import { useNavigate, Link } from 'react-router-dom';
import { authApi } from '../utils/api';
import { useAuth } from '../hooks/useAuth';

export default function Login() {
    const navigate = useNavigate();
    const { login } = useAuth();
    
    const [form, setForm] = useState({
        email: '',
        password: ''
    });
    
    const [errors, setErrors] = useState({});
    const [isLoading, setIsLoading] = useState(false);
    const [generalError, setGeneralError] = useState('');
    
    const validate = () => {
        const newErrors = {};
        
        if (!form.email.trim()) {
            newErrors.email = 'Email is required';
        }
        
        if (!form.password) {
            newErrors.password = 'Password is required';
        }
        
        setErrors(newErrors);
        return Object.keys(newErrors).length === 0;
    };
    
    const handleChange = (e) => {
        const { name, value } = e.target;
        setForm(prev => ({ ...prev, [name]: value }));
        if (errors[name]) {
            setErrors(prev => ({ ...prev, [name]: '' }));
        }
    };
    
    const handleSubmit = async (e) => {
        e.preventDefault();
        setGeneralError('');
        
        if (!validate()) return;
        
        setIsLoading(true);
        
        try {
            const response = await authApi.login(form);

            if (!response || !response.token) {
                throw new Error('Invalid response from server');
            }

            await login(response.token, response.user);
            navigate('/dashboard');
            
        } catch (err) {
            console.error('Login error:', err);
            
            if (err.code === 'INVALID_CREDENTIALS') {
                setGeneralError('Invalid email or password');
            } else {
                setGeneralError(err.message || 'Login failed. Please try again.');
            }
        } finally {
            setIsLoading(false);
        }
    };
    
    return (
        <div className="animate-fade-in" style={{ 
            minHeight: '100vh', 
            display: 'flex', 
            alignItems: 'center', 
            justifyContent: 'center', 
            background: 'var(--bg-main)',
            padding: '20px'
        }}>
            <div className="glass-card" style={{ 
                padding: '48px', 
                width: '100%', 
                maxWidth: '440px', 
                textAlign: 'center' 
            }}>
                <div style={{
                    width: '64px',
                    height: '64px',
                    background: 'var(--accent-gradient)',
                    borderRadius: '16px',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    margin: '0 auto 24px',
                    fontSize: '32px',
                    color: 'white',
                    boxShadow: '0 10px 20px -5px rgba(99, 102, 241, 0.5)'
                }}>⚡</div>
                
                <h1 style={{ fontSize: '32px', fontWeight: '800', marginBottom: '12px' }}>Welcome back</h1>
                <p style={{ color: 'var(--text-secondary)', marginBottom: '32px' }}>Please enter your details to sign in</p>
                
                {generalError && (
                    <div style={{ 
                        background: 'rgba(244, 63, 94, 0.1)', 
                        color: '#fb7185', 
                        padding: '14px', 
                        borderRadius: '12px', 
                        marginBottom: '24px', 
                        fontSize: '14px',
                        border: '1px solid rgba(244, 63, 94, 0.2)'
                    }}>{generalError}</div>
                )}
                
                <form onSubmit={handleSubmit} style={{ textAlign: 'left', display: 'flex', flexDirection: 'column', gap: '20px' }}>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                        <label style={{ fontSize: '14px', fontWeight: '600', color: 'var(--text-secondary)', marginLeft: '4px' }}>Email Address</label>
                        <input
                            type="email"
                            name="email"
                            value={form.email}
                            onChange={handleChange}
                            autoComplete="email"
                            placeholder="name@company.com"
                            className="input-field"
                            style={{ borderColor: errors.email ? '#fb7185' : 'var(--border-card)' }}
                        />
                        {errors.email && <span style={{ fontSize: '12px', color: '#fb7185', marginLeft: '4px' }}>{errors.email}</span>}
                    </div>
                    
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                        <label style={{ fontSize: '14px', fontWeight: '600', color: 'var(--text-secondary)', marginLeft: '4px' }}>Password</label>
                        <input
                            type="password"
                            name="password"
                            value={form.password}
                            onChange={handleChange}
                            autoComplete="current-password"
                            placeholder="••••••••"
                            className="input-field"
                            style={{ borderColor: errors.password ? '#fb7185' : 'var(--border-card)' }}
                        />
                        {errors.password && <span style={{ fontSize: '12px', color: '#fb7185', marginLeft: '4px' }}>{errors.password}</span>}
                    </div>
                    
                    <button
                        type="submit"
                        disabled={isLoading}
                        className="btn-primary"
                        style={{ padding: '16px', marginTop: '12px', fontSize: '16px' }}
                    >
                        {isLoading ? 'Signing in...' : 'Sign In'}
                    </button>
                </form>
                
                <p style={{ marginTop: '32px', fontSize: '14px', color: 'var(--text-secondary)' }}>
                    New here?{' '}
                    <Link to="/signup" style={{ color: '#818cf8', textDecoration: 'none', fontWeight: '700' }}>Join as Retailer, Supplier, or Both</Link>
                </p>
                
                <div style={{ marginTop: '32px', paddingTop: '24px', borderTop: '1px solid rgba(255,255,255,0.05)' }}>
                    <Link to="/admin/login" style={{ color: 'var(--text-secondary)', textDecoration: 'none', fontSize: '13px' }}>
                        Admin Portal
                    </Link>
                </div>
            </div>
        </div>
    );
}

