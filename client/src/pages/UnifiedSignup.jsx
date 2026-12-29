/**
 * Unified Signup Page
 *
 * Single registration flow for:
 * - Retailers (shop owners who want to buy inventory)
 * - Suppliers (wholesalers who want to sell to shops)
 * - Hybrid (businesses that do both)
 */

import React, { useState } from 'react';
import { useNavigate, Link } from 'react-router-dom';
import { API_BASE_URL as API_URL } from '../utils/api';
import { safelySaveToStorage } from '../utils/syncEngine';
import './UnifiedSignup.css';

const ROLE_TYPES = [
    {
        key: 'retailer',
        label: 'Retailer',
        icon: '🏪',
        description: 'I run a shop and want to buy inventory from suppliers'
    },
    {
        key: 'supplier',
        label: 'Supplier',
        icon: '🏭',
        description: 'I wholesale products and want to sell to retailers'
    },
    {
        key: 'hybrid',
        label: 'Both',
        icon: '🔄',
        description: 'I both buy from suppliers and sell to other retailers'
    }
];

export default function UnifiedSignup() {
    const navigate = useNavigate();
    const [step, setStep]       = useState(1);
    const [loading, setLoading] = useState(false);
    const [error, setError]     = useState('');

    const [formData, setFormData] = useState({
        email:               '',
        password:            '',
        confirmPassword:     '',
        businessName:        '',
        phone:               '',
        location:            '',
        roleType:            'retailer',
        // Supplier-specific
        supplierDescription: '',
        deliveryAreas:       '',
        minOrderAmount:      ''
    });

    // FIX: Use functional updater to avoid stale closure.
    // The previous pattern `setFormData({ ...formData, [name]: value })` captured
    // formData from the render closure.  When React batches two rapid change events
    // (e.g., browser autofill), the second event sees pre-update formData and
    // silently discards the first change.
    const handleChange = (e) => {
        const { name, value } = e.target;
        setFormData(prev => ({ ...prev, [name]: value }));
        setError('');
    };

    // FIX: Same stale-closure fix applied to handleRoleSelect.
    const handleRoleSelect = (roleType) => {
        setFormData(prev => ({ ...prev, roleType }));
        setStep(2);
    };

    const validateStep2 = () => {
        if (!formData.email || !formData.password || !formData.businessName) {
            setError('Please fill in all required fields');
            return false;
        }
        if (formData.password !== formData.confirmPassword) {
            setError('Passwords do not match');
            return false;
        }
        if (formData.password.length < 8) {
            setError('Password must be at least 8 characters');
            return false;
        }
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(formData.email)) {
            setError('Please enter a valid email');
            return false;
        }
        return true;
    };

    const handleSubmit = async (e) => {
        e.preventDefault();

        if (!validateStep2()) return;

        setLoading(true);
        setError('');

        try {
            let supplierProfile = null;
            if (formData.roleType === 'supplier' || formData.roleType === 'hybrid') {
                supplierProfile = {
                    businessName:  formData.businessName,
                    description:   formData.supplierDescription,
                    contactPhone:  formData.phone,
                    contactEmail:  formData.email,
                    location:      formData.location,
                    deliveryAreas: formData.deliveryAreas
                        ? formData.deliveryAreas.split(',').map(s => s.trim()).filter(Boolean)
                        : [],
                    // FIX: parseInt without a radix defaults to auto-detect, which
                    // treats leading-zero strings as octal in some engines.
                    // Always pass radix 10 for decimal parsing.
                    minOrderAmount: parseInt(formData.minOrderAmount, 10) || 0
                };
            }

            const response = await fetch(`${API_URL}/api/auth/signup-unified`, {
                method:  'POST',
                headers: { 'Content-Type': 'application/json' },
                body:    JSON.stringify({
                    email:           formData.email,
                    password:        formData.password,
                    businessName:    formData.businessName,
                    phone:           formData.phone,
                    location:        formData.location,
                    roleType:        formData.roleType,
                    supplierProfile
                })
            });

            const data = await response.json();

            if (!response.ok) {
                throw new Error(data.error || 'Signup failed');
            }

            await safelySaveToStorage('token',    data.token);
            await safelySaveToStorage('tenantId', data.tenantId);
            await safelySaveToStorage('roleType', data.roleType);
            await safelySaveToStorage('userId',   data.userId);
            if (data.supplierId) {
                await safelySaveToStorage('supplierId', data.supplierId);
            }

            // Redirect based on role
            const welcomeParam = data.roleType === 'supplier' ? 'supplier'
                               : data.roleType === 'retailer' ? 'retailer'
                               : 'hybrid';
            navigate(`/dashboard?welcome=${welcomeParam}`);

        } catch (err) {
            setError(err.message || 'An unexpected error occurred. Please try again.');
        } finally {
            setLoading(false);
        }
    };

    // Step 1: Choose Role
    if (step === 1) {
        return (
            <div className="signup-container">
                <div className="signup-card">
                    <div className="step-indicator">
                        <div className="step-dot active"></div>
                        <div className="step-dot"></div>
                    </div>
                    <h1>Join POS Marketplace</h1>
                    <p className="subtitle">Choose how you want to use the platform</p>

                    {error && <div className="error-message">{error}</div>}

                    <div className="role-selection">
                        {ROLE_TYPES.map(role => (
                            <button
                                key={role.key}
                                className={`role-card ${formData.roleType === role.key ? 'selected' : ''}`}
                                onClick={() => handleRoleSelect(role.key)}
                            >
                                <div className="role-icon">{role.icon}</div>
                                <div className="role-label">{role.label}</div>
                                <div className="role-description">{role.description}</div>
                            </button>
                        ))}
                    </div>

                    <p className="login-link">
                        Already have an account? <Link to="/login">Log in</Link>
                    </p>
                </div>
            </div>
        );
    }

    // Step 2: Fill Details
    return (
        <div className="signup-container">
            <div className="signup-card">
                <div className="step-indicator">
                    <div className="step-dot"></div>
                    <div className="step-dot active"></div>
                </div>
                <button className="back-button" onClick={() => setStep(1)}>
                    ← Back
                </button>

                <h1>
                    {formData.roleType === 'retailer' && '🏪 Register as Retailer'}
                    {formData.roleType === 'supplier' && '🏭 Register as Supplier'}
                    {formData.roleType === 'hybrid'   && '🔄 Register as Hybrid'}
                </h1>

                {error && <div className="error-message">{error}</div>}

                <form onSubmit={handleSubmit}>
                    <div className="form-group">
                        <label>Business Name *</label>
                        <input
                            type="text"
                            name="businessName"
                            value={formData.businessName}
                            onChange={handleChange}
                            placeholder="e.g., Jeff's Corner Shop"
                            required
                        />
                    </div>

                    <div className="form-group">
                        <label>Email *</label>
                        <input
                            type="email"
                            name="email"
                            value={formData.email}
                            onChange={handleChange}
                            placeholder="you@business.com"
                            autoComplete="email"
                            required
                        />
                    </div>

                    <div className="form-row">
                        <div className="form-group">
                            <label>Password *</label>
                            <input
                                type="password"
                                name="password"
                                value={formData.password}
                                onChange={handleChange}
                                placeholder="Min 8 characters"
                                autoComplete="new-password"
                                required
                            />
                        </div>
                        <div className="form-group">
                            <label>Confirm Password *</label>
                            <input
                                type="password"
                                name="confirmPassword"
                                value={formData.confirmPassword}
                                onChange={handleChange}
                                placeholder="Re-enter password"
                                autoComplete="new-password"
                                required
                            />
                        </div>
                    </div>

                    <div className="form-row">
                        <div className="form-group">
                            <label>Phone (optional)</label>
                            <input
                                type="tel"
                                name="phone"
                                value={formData.phone}
                                onChange={handleChange}
                                placeholder="+256 700 123456"
                                autoComplete="tel"
                            />
                        </div>
                        <div className="form-group">
                            <label>Location (optional)</label>
                            <input
                                type="text"
                                name="location"
                                value={formData.location}
                                onChange={handleChange}
                                placeholder="Kampala, Uganda"
                            />
                        </div>
                    </div>

                    {/* Supplier-specific fields */}
                    {(formData.roleType === 'supplier' || formData.roleType === 'hybrid') && (
                        <>
                            <div className="form-group">
                                <label>Business Description</label>
                                <textarea
                                    name="supplierDescription"
                                    value={formData.supplierDescription}
                                    onChange={handleChange}
                                    placeholder="What products do you sell? e.g., Wholesale groceries, electronics..."
                                    rows={3}
                                />
                            </div>

                            <div className="form-row">
                                <div className="form-group">
                                    <label>Delivery Areas</label>
                                    <input
                                        type="text"
                                        name="deliveryAreas"
                                        value={formData.deliveryAreas}
                                        onChange={handleChange}
                                        placeholder="Kampala, Entebbe, Jinja (comma separated)"
                                    />
                                </div>
                                <div className="form-group">
                                    <label>Min Order (UGX)</label>
                                    <input
                                        type="number"
                                        name="minOrderAmount"
                                        value={formData.minOrderAmount}
                                        onChange={handleChange}
                                        placeholder="50000"
                                        min="0"
                                    />
                                </div>
                            </div>
                        </>
                    )}

                    <button
                        type="submit"
                        className="submit-button"
                        disabled={loading}
                    >
                        {loading ? 'Creating account...' : `Create ${formData.roleType} Account`}
                    </button>
                </form>

                <p className="terms">
                    By signing up, you agree to our Terms of Service and Privacy Policy
                </p>
            </div>
        </div>
    );
}
