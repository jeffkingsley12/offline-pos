import React from 'react';

/**
 * Production-grade ChartCard component with stable layout
 * Prevents overflow issues and ensures ResponsiveContainer works correctly
 */
export default function ChartCard({ title, children, height = 320, minWidth = 200 }) {
    return (
        <div
            className="chart-card"
            style={{
                height,
                minHeight: height,
                minWidth,
                display: 'flex',
                flexDirection: 'column',
                overflow: 'hidden'
            }}
        >
            {title && (
                <h3 style={{ fontSize: '18px', fontWeight: '800', marginBottom: '32px' }}>{title}</h3>
            )}
            <div style={{ flex: 1, minHeight: 0, position: 'relative' }}>
                {children}
            </div>
        </div>
    );
}
