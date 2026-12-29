/**
 * Shared Styles Utility
 * Centralized design system for consistent styling across components
 */

export const colors = {
    // Primary palette
    primary: '#818cf8',
    secondary: '#10b981',
    accent: '#f59e0b',
    danger: '#fb7185',
    
    // Neutral palette
    background: {
        main: '#0f172a',
        card: 'rgba(15, 23, 42, 0.8)',
        overlay: 'rgba(0, 0, 0, 0.8)'
    },
    text: {
        primary: '#f8fafc',
        secondary: '#94a3b8',
        muted: '#64748b'
    },
    border: {
        card: 'rgba(255, 255, 255, 0.05)',
        light: 'rgba(255, 255, 255, 0.1)'
    }
};

export const gradients = {
    accent: 'linear-gradient(135deg, #667eea 0%, #764ba2 100%)',
    primary: 'linear-gradient(135deg, #818cf8 0%, #6366f1 100%)',
    success: 'linear-gradient(135deg, #10b981 0%, #059669 100%)'
};

export const shadows = {
    card: '0 4px 6px -1px rgba(0, 0, 0, 0.1), 0 2px 4px -1px rgba(0, 0, 0, 0.06)',
    elevated: '0 20px 25px -5px rgba(0, 0, 0, 0.5)',
    glow: '0 0 20px rgba(129, 140, 248, 0.3)'
};

export const spacing = {
    xs: '4px',
    sm: '8px',
    md: '12px',
    lg: '16px',
    xl: '24px',
    xxl: '32px',
    huge: '48px'
};

export const borderRadius = {
    sm: '6px',
    md: '8px',
    lg: '12px',
    xl: '16px',
    full: '100px'
};

export const typography = {
    fontFamily: 'Inter, system-ui, sans-serif',
    sizes: {
        xs: '11px',
        sm: '12px',
        base: '14px',
        lg: '16px',
        xl: '18px',
        '2xl': '24px',
        '3xl': '28px',
        '4xl': '36px'
    },
    weights: {
        normal: '400',
        medium: '500',
        semibold: '600',
        bold: '700',
        extrabold: '800',
        black: '900'
    }
};

// Component-specific style utilities
export const createButtonStyle = (variant = 'primary', size = 'md') => {
    const base = {
        border: 'none',
        borderRadius: borderRadius.lg,
        fontFamily: typography.fontFamily,
        fontWeight: typography.weights.bold,
        cursor: 'pointer',
        transition: 'all 0.2s cubic-bezier(0.4, 0, 0.2, 1)',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: spacing.sm
    };

    const sizes = {
        sm: { padding: `${spacing.sm} ${spacing.md}`, fontSize: typography.sizes.sm },
        md: { padding: `${spacing.md} ${spacing.lg}`, fontSize: typography.sizes.base },
        lg: { padding: `${spacing.lg} ${spacing.xl}`, fontSize: typography.sizes.lg }
    };

    const variants = {
        primary: {
            background: gradients.primary,
            color: 'white',
            boxShadow: shadows.glow
        },
        secondary: {
            background: 'transparent',
            color: colors.primary,
            border: `1px solid ${colors.primary}`
        },
        danger: {
            // FIX (L-3): gradients.danger was undefined, making this fallback
            // always trigger. Use colors.danger directly.
            background: colors.danger,
            color: 'white'
        },
        ghost: {
            background: 'rgba(255, 255, 255, 0.05)',
            color: colors.text.primary,
            border: `1px solid ${colors.border.card}`
        }
    };

    return {
        ...base,
        ...sizes[size],
        ...variants[variant]
    };
};

export const createInputStyle = (size = 'md') => {
    const base = {
        width: '100%',
        boxSizing: 'border-box',
        border: `1px solid ${colors.border.card}`,
        borderRadius: borderRadius.md,
        background: 'rgba(255, 255, 255, 0.02)',
        color: colors.text.primary,
        fontFamily: typography.fontFamily,
        fontSize: typography.sizes.base,
        transition: 'all 0.2s',
        outline: 'none'
    };

    const sizes = {
        sm: { padding: spacing.sm },
        md: { padding: `${spacing.md} ${spacing.lg}` },
        lg: { padding: `${spacing.lg} ${spacing.xl}`, fontSize: typography.sizes.lg }
    };

    return {
        ...base,
        ...sizes[size]
        // FIX (L-4): Removed '&:focus' key which is CSS-in-JS syntax
        // (styled-components/emotion). When applied as a React inline style,
        // the browser silently ignores the key, making the focus ring invisible.
        // Focus styles should be applied imperatively via onFocus/onBlur handlers
        // or in a CSS file. See createInputFocusHandlers() below.
    };
};

/**
 * Imperative focus/blur handlers for inputs (replaces the removed &:focus key).
 * Usage:  <input style={createInputStyle()} {...createInputFocusHandlers()} />
 */
export const createInputFocusHandlers = () => ({
    onFocus: (e) => {
        e.target.style.borderColor = colors.primary;
        e.target.style.boxShadow = '0 0 0 3px rgba(129, 140, 248, 0.1)';
    },
    onBlur: (e) => {
        e.target.style.borderColor = colors.border.card;
        e.target.style.boxShadow = 'none';
    }
});

export const createCardStyle = (elevated = false) => ({
    background: colors.background.card,
    backdropFilter: 'blur(20px)',
    border: `1px solid ${colors.border.card}`,
    borderRadius: borderRadius.xl,
    padding: spacing.xl,
    boxShadow: elevated ? shadows.elevated : shadows.card
});

// Layout utilities
export const layout = {
    container: {
        minHeight: '100vh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        background: colors.background.main,
        fontFamily: typography.fontFamily
    },
    center: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center'
    },
    between: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between'
    },
    column: {
        display: 'flex',
        flexDirection: 'column'
    },
    gap: (size) => ({ gap: spacing[size] || spacing.md })
};
