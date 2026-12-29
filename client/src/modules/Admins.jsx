import { useState, useCallback } from 'react';
import { adminApi } from '../utils/api';
import { useToast } from '../components/Toast';
import { formatDate } from '../utils/formatters';

/**
 * Admins Module - Manage admin accounts
 * Includes create, edit, delete, and list functionality
 */
export function Admins({
    admins,
    currentAdminId,
    onDataChange, // callback to trigger refetch in parent
    isOnline = true // disables destructive actions when offline
}) {
    const { showToast } = useToast();
    const [showCreateAdmin, setShowCreateAdmin] = useState(false);
    const [newAdminEmail, setNewAdminEmail] = useState('');
    const [newAdminPassword, setNewAdminPassword] = useState('');
    const [editingAdmin, setEditingAdmin] = useState(null);
    const [editForm, setEditForm] = useState({ email: '', password: '' });

    // DEBUG: Log admins data
    console.log('[Admins] admins prop:', admins, 'isArray:', Array.isArray(admins));

    // Defensive: ensure admins is an array
    const safeAdmins = Array.isArray(admins) ? admins : [];

    const isSuperAdmin = safeAdmins.some(
        admin => admin.id === currentAdminId && Boolean(admin.is_super_admin)
    );

    const handleCreateAdmin = useCallback(async (e) => {
        e.preventDefault();
        if (!isOnline) {
            showToast('Cannot create admin while offline', 'error');
            return;
        }
        try {
            await adminApi.createAdmin({
                email: newAdminEmail,
                password: newAdminPassword
            });
            showToast('Admin created successfully', 'success');
            setShowCreateAdmin(false);
            setNewAdminEmail('');
            setNewAdminPassword('');
            onDataChange?.();
        } catch (err) {
            showToast(`Failed to create admin: ${err.message}`, 'error');
        }
    }, [newAdminEmail, newAdminPassword, showToast, onDataChange]);

    const handleEditClick = useCallback((admin) => {
        setEditingAdmin(admin);
        setEditForm({ email: admin.email, password: '' });
    }, []);

    const handleUpdateAdmin = useCallback(async (e) => {
        e.preventDefault();
        if (!isOnline) {
            showToast('Cannot update admin while offline', 'error');
            return;
        }
        try {
            const updateData = { email: editForm.email };
            if (editForm.password) {
                updateData.password = editForm.password;
            }
            await adminApi.updateAdmin(editingAdmin.id, updateData);
            setEditingAdmin(null);
            onDataChange?.();
            showToast('Admin updated successfully', 'success');
        } catch (err) {
            showToast(`Failed to update admin: ${err.message}`, 'error');
        }
    }, [editingAdmin, editForm, showToast, onDataChange]);

    const handleDeleteAdmin = useCallback(async (adminId) => {
        if (!isOnline) {
            showToast('Cannot delete admin while offline', 'error');
            return;
        }
        if (adminId === currentAdminId) {
            showToast('You cannot delete your own admin account.', 'error');
            return;
        }
        if (!window.confirm('Are you sure you want to delete this admin?')) {
            return;
        }
        try {
            await adminApi.deleteAdmin(adminId);
            onDataChange?.();
            showToast('Admin deleted successfully', 'success');
        } catch (err) {
            showToast(`Failed to delete admin: ${err.message}`, 'error');
        }
    }, [currentAdminId, showToast, onDataChange]);

    return (
        <div style={styles.section}>
            <div style={styles.sectionHeader}>
                <h3 style={styles.sectionTitle}>Admin Accounts</h3>
                <button
                    onClick={() => setShowCreateAdmin(true)}
                    style={{
                        ...styles.createBtn,
                        opacity: isOnline ? 1 : 0.5,
                        cursor: isOnline ? 'pointer' : 'not-allowed'
                    }}
                    disabled={!isOnline}
                >
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <line x1="12" y1="5" x2="12" y2="19" />
                        <line x1="5" y1="12" x2="19" y2="12" />
                    </svg>
                    Create Admin
                </button>
            </div>

            {/* Create Admin Form */}
            {showCreateAdmin && (
                <div style={styles.createAdminForm}>
                    <form onSubmit={handleCreateAdmin} style={styles.form}>
                        <input
                            type="email"
                            placeholder="Admin email"
                            value={newAdminEmail}
                            onChange={(e) => setNewAdminEmail(e.target.value)}
                            style={styles.input}
                            required
                        />
                        <input
                            type="password"
                            placeholder="Password"
                            value={newAdminPassword}
                            onChange={(e) => setNewAdminPassword(e.target.value)}
                            style={styles.input}
                            required
                            minLength={8}
                        />
                        <div style={styles.formActions}>
                            <button type="submit" style={styles.submitBtn}>Create</button>
                            <button
                                type="button"
                                onClick={() => setShowCreateAdmin(false)}
                                style={styles.cancelBtn}
                            >
                                Cancel
                            </button>
                        </div>
                    </form>
                </div>
            )}

            {/* Admin List */}
            <div style={styles.adminList}>
                {safeAdmins.length === 0 ? (
                    <div style={styles.emptyState}>
                        <p style={styles.emptyText}>No admins found. Create one to get started.</p>
                    </div>
                ) : safeAdmins.map(admin => (
                    <div key={admin.id} style={styles.adminCard}>
                        <div style={styles.adminIcon}>👤</div>
                        <div style={styles.adminInfo}>
                            <div style={styles.adminEmail}>{admin.email}</div>
                            <div style={styles.adminMeta}>
                                Created {formatDate(admin.created_at)}
                                {admin.is_super_admin && ' • Super Admin'}
                            </div>
                        </div>
                        <div style={styles.adminActions}>
                            {(isSuperAdmin || admin.id === currentAdminId) && (
                                <button
                                    onClick={() => handleEditClick(admin)}
                                    style={styles.editBtn}
                                >
                                    Edit
                                </button>
                            )}
                            {isSuperAdmin && (
                                <button
                                    onClick={() => handleDeleteAdmin(admin.id)}
                                    style={styles.adminDeleteBtn}
                                >
                                    Delete
                                </button>
                            )}
                        </div>
                    </div>
                ))}
            </div>

            {/* Edit Admin Modal */}
            {editingAdmin && (
                <div style={styles.modalOverlay} onClick={() => setEditingAdmin(null)}>
                    <div style={styles.modal} onClick={e => e.stopPropagation()}>
                        <h3 style={styles.modalTitle}>Edit Admin</h3>
                        <form onSubmit={handleUpdateAdmin} style={styles.modalForm}>
                            <div style={styles.formField}>
                                <label style={styles.formFieldLabel}>Email</label>
                                <input
                                    type="email"
                                    value={editForm.email}
                                    onChange={(e) => setEditForm({...editForm, email: e.target.value})}
                                    style={styles.formInput}
                                    required
                                />
                            </div>
                            <div style={styles.formField}>
                                <label style={styles.formFieldLabel}>
                                    Password{' '}
                                    <span style={{ fontWeight: '400', opacity: 0.6 }}>
                                        (leave blank to keep current)
                                    </span>
                                </label>
                                <input
                                    type="password"
                                    value={editForm.password}
                                    onChange={(e) => setEditForm({...editForm, password: e.target.value})}
                                    placeholder="New password"
                                    style={styles.formInput}
                                />
                            </div>
                            <div style={styles.modalActions}>
                                <button type="submit" style={styles.submitBtn}>Save Changes</button>
                                <button
                                    type="button"
                                    onClick={() => setEditingAdmin(null)}
                                    style={styles.cancelBtn}
                                >
                                    Cancel
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}
        </div>
    );
}

const styles = {
    section: {
        marginBottom: '32px'
    },
    emptyState: {
        textAlign: 'center',
        padding: '32px',
        background: 'rgba(255,255,255,0.03)',
        borderRadius: '12px',
        border: '1px solid rgba(255,255,255,0.05)'
    },
    emptyText: {
        fontSize: '14px',
        color: 'rgba(255,255,255,0.5)',
        margin: 0
    },
    sectionHeader: {
        display: 'flex',
        justifyContent: 'space-between',
        alignItems: 'center',
        marginBottom: '20px'
    },
    sectionTitle: {
        fontSize: '18px',
        fontWeight: '700',
        color: '#f8fafc',
        margin: 0
    },
    createBtn: {
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        padding: '8px 16px',
        background: 'rgba(129, 140, 248, 0.1)',
        border: '1px solid rgba(129, 140, 248, 0.2)',
        borderRadius: '8px',
        cursor: 'pointer',
        fontSize: '13px',
        color: '#818cf8',
        fontWeight: '600'
    },
    createAdminForm: {
        background: 'rgba(255,255,255,0.03)',
        borderRadius: '12px',
        border: '1px solid rgba(255,255,255,0.05)',
        padding: '20px',
        marginBottom: '24px'
    },
    form: {
        display: 'flex',
        gap: '16px',
        alignItems: 'flex-end',
        flexWrap: 'wrap'
    },
    input: {
        flex: '1 1 200px',
        padding: '12px 16px',
        background: 'rgba(255,255,255,0.05)',
        border: '1px solid rgba(255,255,255,0.1)',
        borderRadius: '8px',
        color: '#f8fafc',
        fontSize: '14px',
        outline: 'none'
    },
    formActions: {
        display: 'flex',
        gap: '8px'
    },
    submitBtn: {
        padding: '12px 20px',
        background: 'rgba(129, 140, 248, 0.2)',
        border: '1px solid rgba(129, 140, 248, 0.3)',
        borderRadius: '8px',
        cursor: 'pointer',
        fontSize: '14px',
        color: '#818cf8',
        fontWeight: '600'
    },
    cancelBtn: {
        padding: '12px 20px',
        background: 'transparent',
        border: '1px solid rgba(255,255,255,0.1)',
        borderRadius: '8px',
        cursor: 'pointer',
        fontSize: '14px',
        color: 'rgba(255,255,255,0.6)'
    },
    adminList: {
        display: 'grid',
        gap: '12px'
    },
    adminCard: {
        display: 'flex',
        alignItems: 'center',
        gap: '16px',
        padding: '16px 20px',
        background: 'rgba(255,255,255,0.03)',
        borderRadius: '12px',
        border: '1px solid rgba(255,255,255,0.05)'
    },
    adminIcon: {
        width: '40px',
        height: '40px',
        borderRadius: '10px',
        background: 'rgba(129, 140, 248, 0.1)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        fontSize: '20px'
    },
    adminInfo: {
        flex: 1
    },
    adminEmail: {
        fontWeight: '600',
        color: '#f8fafc',
        fontSize: '14px'
    },
    adminMeta: {
        fontSize: '12px',
        color: 'rgba(255,255,255,0.4)',
        marginTop: '2px'
    },
    adminActions: {
        display: 'flex',
        gap: '8px',
        marginLeft: 'auto'
    },
    editBtn: {
        padding: '6px 12px',
        background: 'rgba(129, 140, 248, 0.1)',
        border: '1px solid rgba(129, 140, 248, 0.2)',
        borderRadius: '6px',
        cursor: 'pointer',
        fontSize: '12px',
        color: '#818cf8',
        fontWeight: '600'
    },
    adminDeleteBtn: {
        padding: '6px 12px',
        background: 'rgba(251, 113, 133, 0.1)',
        border: '1px solid rgba(251, 113, 133, 0.2)',
        borderRadius: '6px',
        cursor: 'pointer',
        fontSize: '12px',
        color: '#fb7185',
        fontWeight: '600'
    },
    modalOverlay: {
        position: 'fixed',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        background: 'rgba(0,0,0,0.7)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 10000
    },
    modal: {
        background: '#1e293b',
        padding: '24px',
        borderRadius: '16px',
        border: '1px solid rgba(255,255,255,0.1)',
        width: '100%',
        maxWidth: '400px'
    },
    modalTitle: {
        fontSize: '18px',
        fontWeight: '700',
        color: '#f8fafc',
        marginBottom: '16px'
    },
    modalForm: {
        display: 'flex',
        flexDirection: 'column',
        gap: '16px'
    },
    formField: {
        display: 'flex',
        flexDirection: 'column',
        gap: '6px'
    },
    formFieldLabel: {
        fontSize: '12px',
        fontWeight: '600',
        color: 'rgba(255,255,255,0.7)'
    },
    formInput: {
        padding: '10px 14px',
        background: 'rgba(255,255,255,0.05)',
        border: '1px solid rgba(255,255,255,0.1)',
        borderRadius: '8px',
        color: '#f8fafc',
        fontSize: '14px',
        outline: 'none'
    },
    modalActions: {
        display: 'flex',
        gap: '8px',
        justifyContent: 'flex-end',
        marginTop: '8px'
    }
};
