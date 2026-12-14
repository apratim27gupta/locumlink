'use client';
import { APP_TIME_ZONE } from '@/lib/appTimezone';

import { useCallback, useEffect, useState } from 'react';
import AdminLayout from '@/components/AdminLayout';
import { showAlert } from '@/components/ui/AppDialog';
import {
  adminListFeedback,
  adminUpdateFeedback,
  type AdminFeedbackCategory,
  type AdminFeedbackRow,
  type AdminFeedbackStatus,
} from '@/lib/adminApi';

const CATEGORY_OPTIONS: AdminFeedbackCategory[] = ['BUG', 'SUGGESTION', 'OTHER'];
const STATUS_OPTIONS: AdminFeedbackStatus[] = ['NEW', 'REVIEWED', 'RESOLVED'];

const CATEGORY_LABELS: Record<AdminFeedbackCategory, string> = {
  BUG: 'Bug',
  SUGGESTION: 'Suggestion',
  OTHER: 'Other',
};

const STATUS_LABELS: Record<AdminFeedbackStatus, string> = {
  NEW: 'New',
  REVIEWED: 'Reviewed',
  RESOLVED: 'Resolved',
};

function fmtDate(iso: string): string {
  return new Date(iso).toLocaleString('en-CA', {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: APP_TIME_ZONE,
  });
}

const cellStyle: React.CSSProperties = {
  padding: '12px 16px',
  borderBottom: '1px solid #F3F4F6',
  verticalAlign: 'top',
};

const selectStyle: React.CSSProperties = {
  border: '1px solid #D1D5DB',
  borderRadius: 6,
  padding: '4px 8px',
  fontSize: 13,
  fontFamily: 'inherit',
  background: '#fff',
};

export default function AdminFeedbackPage() {
  const [items, setItems] = useState<AdminFeedbackRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [savingId, setSavingId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const data = await adminListFeedback();
      setItems(data.items);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load feedback.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function patch(
    id: string,
    patchBody: { category?: AdminFeedbackCategory; status?: AdminFeedbackStatus },
  ) {
    const prev = items;
    // Optimistic update.
    setItems((rows) => rows.map((r) => (r.id === id ? { ...r, ...patchBody } : r)));
    setSavingId(id);
    try {
      await adminUpdateFeedback(id, patchBody);
    } catch (err) {
      setItems(prev);
      void showAlert(err instanceof Error ? err.message : 'Could not update feedback.');
    } finally {
      setSavingId(null);
    }
  }

  return (
    <AdminLayout>
      <div className="page-header">
        <h1 className="page-title">Product Feedback</h1>
        <p style={{ margin: '6px 0 0', color: '#6B7280', fontSize: 14 }}>
          Feedback submitted by hosts and locums from the app sidebar. Triage each item by category and status.
        </p>
      </div>

      {error ? (
        <div className="card" style={{ color: '#B91C1C', marginBottom: 16 }}>
          {error}
        </div>
      ) : null}

      <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
        {loading ? (
          <div style={{ padding: 24, color: '#6B7280' }}>Loading…</div>
        ) : error ? null : items.length === 0 ? (
          <div style={{ padding: 24, color: '#6B7280' }}>No feedback yet.</div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 14 }}>
              <thead>
                <tr style={{ background: '#F9FAFB', textAlign: 'left' }}>
                  <th style={{ padding: '12px 16px', borderBottom: '1px solid #E5E7EB' }}>User</th>
                  <th style={{ padding: '12px 16px', borderBottom: '1px solid #E5E7EB' }}>Role</th>
                  <th style={{ padding: '12px 16px', borderBottom: '1px solid #E5E7EB' }}>Feedback</th>
                  <th style={{ padding: '12px 16px', borderBottom: '1px solid #E5E7EB' }}>Category</th>
                  <th style={{ padding: '12px 16px', borderBottom: '1px solid #E5E7EB' }}>Date</th>
                  <th style={{ padding: '12px 16px', borderBottom: '1px solid #E5E7EB' }}>Status</th>
                </tr>
              </thead>
              <tbody>
                {items.map((row) => (
                  <tr key={row.id} style={{ opacity: savingId === row.id ? 0.6 : 1 }}>
                    <td style={cellStyle}>
                      <div style={{ fontWeight: 600, color: '#111827' }}>{row.user.name}</div>
                      <div style={{ color: '#6B7280', fontSize: 13 }}>{row.user.email}</div>
                    </td>
                    <td style={cellStyle}>{row.user.role}</td>
                    <td style={{ ...cellStyle, whiteSpace: 'pre-wrap', maxWidth: 420 }}>
                      {row.message}
                    </td>
                    <td style={cellStyle}>
                      <select
                        aria-label="Category"
                        value={row.category}
                        disabled={savingId === row.id}
                        style={selectStyle}
                        onChange={(e) =>
                          void patch(row.id, { category: e.target.value as AdminFeedbackCategory })
                        }
                      >
                        {CATEGORY_OPTIONS.map((c) => (
                          <option key={c} value={c}>
                            {CATEGORY_LABELS[c]}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td style={{ ...cellStyle, color: '#6B7280', whiteSpace: 'nowrap' }}>
                      {fmtDate(row.createdAt)}
                    </td>
                    <td style={cellStyle}>
                      <select
                        aria-label="Status"
                        value={row.status}
                        disabled={savingId === row.id}
                        style={selectStyle}
                        onChange={(e) =>
                          void patch(row.id, { status: e.target.value as AdminFeedbackStatus })
                        }
                      >
                        {STATUS_OPTIONS.map((s) => (
                          <option key={s} value={s}>
                            {STATUS_LABELS[s]}
                          </option>
                        ))}
                      </select>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </AdminLayout>
  );
}
