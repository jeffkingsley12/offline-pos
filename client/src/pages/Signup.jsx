import { useState } from 'react';
import { useNavigate, Link } from 'react-router-dom';
import { authApi } from '../utils/api';
import { useAuth } from '../hooks/useAuth';

export default function Signup() {
    const navigate = useNavigate();
    const { login } = useAuth();

    const [form, setForm] = useState({
        businessName: '',
        email:        '',
        phone:        '',
        password:     '',
        role:         'owner',
        location:     ''
    });

    const [errors, setErrors]           = useState({});
    const [isLoading, setIsLoading]     = useState(false);
    const [generalError, setGeneralError] = useState('');

    const validate = () => {
        const newErrors = {};

        if (!form.businessName.trim()) {
            newErrors.businessName = 'Business name is required';
        }

        if (!form.email.trim()) {
            newErrors.email = 'Email is required';
        } else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email)) {
            newErrors.email = 'Invalid email format';
        }

        if (!form.password) {
            newErrors.password = 'Password is required';
        } else if (form.password.length < 8) {
            // Raised from 6 to 8 — NIST SP 800-63B minimum for production.
            newErrors.password = 'Password must be at least 8 characters';
        }

        // Phone validation (optional field) — require at least some digits.
        if (form.phone && !/^\+?[\d\s-()]{8,20}$/.test(form.phone)) {
            newErrors.phone = 'Invalid phone format';
        }

        setErrors(newErrors);
        return Object.keys(newErrors).length === 0;
    };

    const handleChange = (e) => {
        const { name, value } = e.target;
        // FIX: Functional updater prevents stale closure when React batches events.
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
            const response = await authApi.signup(form);

            await login(response.token, {
                id:           response.userId,
                email:        form.email,
                tenantId:     response.tenantId,
                businessName: form.businessName,
                role:         response.role || form.role,
                location:     response.location || form.location || null
            });

            navigate('/dashboard');

        } catch (err) {
            console.error('Signup error:', err);

            if (err.code === 'EMAIL_EXISTS') {
                setGeneralError('This email is already registered. Please login instead.');
            } else if (err.code === 'WEAK_PASSWORD') {
                setErrors(prev => ({ ...prev, password: 'Password is too weak' }));
            } else {
                setGeneralError(err.message || 'Signup failed. Please try again.');
            }
        } finally {
            setIsLoading(false);
        }
    };

    return (
        <div className="animate-fade-in" style={{
            minHeight:       '100vh',
            display:         'flex',
            alignItems:      'center',
            justifyContent:  'center',
            background:      'var(--bg-main)',
            padding:         '20px'
        }}>
            <div className="glass-card" style={{
                padding:    '48px',
                width:      '100%',
                maxWidth:   '440px',
                textAlign:  'center'
            }}>
                <div style={{
                    width:           '64px',
                    height:          '64px',
                    background:      'var(--accent-gradient)',
                    borderRadius:    '16px',
                    display:         'flex',
                    alignItems:      'center',
                    justifyContent:  'center',
                    margin:          '0 auto 24px',
                    fontSize:        '32px',
                    color:           'white',
                    boxShadow:       '0 10px 20px -5px rgba(99, 102, 241, 0.5)'
                }}>⚡</div>

                <h1 style={{ fontSize: '32px', fontWeight: '800', marginBottom: '12px' }}>Get Started</h1>
                <p style={{ color: 'var(--text-secondary)', marginBottom: '32px' }}>Create your POS account in seconds</p>

                {generalError && (
                    <div style={{
                        background:   'rgba(244, 63, 94, 0.1)',
                        color:        '#fb7185',
                        padding:      '14px',
                        borderRadius: '12px',
                        marginBottom: '24px',
                        fontSize:     '14px',
                        border:       '1px solid rgba(244, 63, 94, 0.2)'
                    }}>{generalError}</div>
                )}

                <form onSubmit={handleSubmit} style={{ textAlign: 'left', display: 'flex', flexDirection: 'column', gap: '20px' }}>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                        <label style={{ fontSize: '14px', fontWeight: '600', color: 'var(--text-secondary)', marginLeft: '4px' }}>Business Name</label>
                        <input
                            type="text"
                            name="businessName"
                            value={form.businessName}
                            onChange={handleChange}
                            placeholder="Your business name"
                            className="input-field"
                            style={{ borderColor: errors.businessName ? '#fb7185' : 'var(--border-card)' }}
                        />
                        {errors.businessName && <span style={{ fontSize: '12px', color: '#fb7185', marginLeft: '4px' }}>{errors.businessName}</span>}
                    </div>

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
                        <label style={{ fontSize: '14px', fontWeight: '600', color: 'var(--text-secondary)', marginLeft: '4px' }}>
                            Phone Number <span style={{ fontWeight: '400', opacity: 0.6 }}>(Optional)</span>
                        </label>
                        <input
                            type="tel"
                            name="phone"
                            value={form.phone}
                            onChange={handleChange}
                            autoComplete="tel"
                            placeholder="+1 555-123-4567"
                            className="input-field"
                            style={{ borderColor: errors.phone ? '#fb7185' : 'var(--border-card)' }}
                        />
                        {errors.phone && <span style={{ fontSize: '12px', color: '#fb7185', marginLeft: '4px' }}>{errors.phone}</span>}
                    </div>

                    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                        <label style={{ fontSize: '14px', fontWeight: '600', color: 'var(--text-secondary)', marginLeft: '4px' }}>
                            Shop Location <span style={{ fontWeight: '400', opacity: 0.6 }}>(Optional)</span>
                        </label>
                        <input
                            type="text"
                            name="location"
                            value={form.location}
                            onChange={handleChange}
                            placeholder="123 Main St, City, State ZIP"
                            className="input-field"
                            style={{ borderColor: errors.location ? '#fb7185' : 'var(--border-card)' }}
                        />
                        {errors.location && <span style={{ fontSize: '12px', color: '#fb7185', marginLeft: '4px' }}>{errors.location}</span>}
                    </div>
                    {/* FIX: Removed stray <div>location</div> debug artifact that was rendering
                        literal text between the location input and the password field. */}

                    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                        <label style={{ fontSize: '14px', fontWeight: '600', color: 'var(--text-secondary)', marginLeft: '4px' }}>Password</label>
                        <input
                            type="password"
                            name="password"
                            value={form.password}
                            onChange={handleChange}
                            autoComplete="new-password"
                            placeholder="Min. 8 characters"
                            className="input-field"
                            style={{ borderColor: errors.password ? '#fb7185' : 'var(--border-card)' }}
                        />
                        {errors.password && <span style={{ fontSize: '12px', color: '#fb7185', marginLeft: '4px' }}>{errors.password}</span>}
                    </div>

                    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                        <label style={{ fontSize: '14px', fontWeight: '600', color: 'var(--text-secondary)', marginLeft: '4px' }}>Account Role</label>
                        <select
                            name="role"
                            value={form.role}
                            onChange={handleChange}
                            className="input-field"
                            style={{ background: 'var(--bg-card)', cursor: 'pointer' }}
                        >
                            <option value="owner">Business Owner (Full Access)</option>
                            <option value="cashier">Cashier (Sales &amp; Inventory Only)</option>
                        </select>
                        <p style={{ fontSize: '12px', color: 'var(--text-secondary)', marginLeft: '4px', marginTop: '4px' }}>
                            {form.role === 'owner'
                                ? 'Owners can manage settings, view analytics, and handle all inventory.'
                                : 'Cashiers focus on the terminal and basic transaction history.'}
                        </p>
                    </div>

                    <button
                        type="submit"
                        disabled={isLoading}
                        className="btn-primary"
                        style={{ padding: '16px', marginTop: '12px', fontSize: '16px' }}
                    >
                        {isLoading ? 'Creating account...' : 'Create Account'}
                    </button>
                </form>

                <p style={{ marginTop: '32px', fontSize: '14px', color: 'var(--text-secondary)' }}>
                    Already have an account?{' '}
                    <Link to="/login" style={{ color: '#818cf8', textDecoration: 'none', fontWeight: '700' }}>Log in</Link>
                </p>
            </div>
        </div>
    );
}
