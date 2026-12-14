'use client';

import { useCallback, useEffect, useState } from 'react';
import AdminLayout from '@/components/AdminLayout';
import {
  adminListPlacementReviews,
  type AdminPlacementReviewRow,
  type AdminPlacementReviewsResponse,
  type AdminReviewSide,
} from '@/lib/adminApi';

const FILTERS: { id: string; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'needs_review', label: 'Needs review' },
  { id: 'pending', label: 'Pending' },
  { id: 'complete', label: 'Both submitted' },
];

const ANSWER_LABELS: Record<string, string> = {
  // Host -> locum ratings
  MET: 'Met expectations',
  SOME: 'Some concerns',
  SIGNIFICANT: 'Significant concerns',
  UNABLE: 'Unable to assess',
  DIRECT: 'Direct observation',
  STAFF: 'Feedback from clinic staff',
  BOTH: 'Both',
  // Clinic review ratings
  EXCELLENT: 'Excellent',
  GOOD: 'Good',
  FAIR: 'Fair',
  POOR: 'Poor',
  NA: 'Not applicable',
  // Shared
  YES: 'Yes',
  MAYBE: 'Maybe, with reservations',
  NO: 'No',
};

const HOST_QUESTIONS: { key: string; label: string }[] = [
  { key: 'professionalism', label: 'Professionalism' },
  { key: 'communication', label: 'Communication' },
  { key: 'reliability', label: 'Reliability' },
  { key: 'documentation', label: 'Documentation' },
  { key: 'bookAgain', label: 'Book again' },
  { key: 'basedOn', label: 'Based on' },
];

const CLINIC_QUESTIONS: { key: string; label: string }[] = [
  { key: 'organization', label: 'Organization & onboarding' },
  { key: 'facilities', label: 'Facilities & EMR' },
  { key: 'staffSupport', label: 'Staff support' },
  { key: 'postingAccuracy', label: 'Posting accuracy' },
  { key: 'workAgain', label: 'Work here again' },
];

function label(v: string | null | undefined): string {
  if (!v) return '-';
  return ANSWER_LABELS[v] ?? v;
}

function StatusPill({ side }: { side: AdminReviewSide | null }) {
  if (!side || side.status !== 'SUBMITTED') {
    return (
      <span style={{ fontSize: 12, fontWeight: 600, color: '#92400E', background: '#FEF3C7', padding: '3px 10px', borderRadius: 999 }}>
        Pending
      </span>
    );
  }
  if (side.needsReview) {
    return (
      <span style={{ fontSize: 12, fontWeight: 700, color: '#B91C1C', background: '#FEE2E2', padding: '3px 10px', borderRadius: 999 }}>
        Needs review
      </span>
    );
  }
  return (
    <span style={{ fontSize: 12, fontWeight: 600, color: '#166534', background: '#DCFCE7', padding: '3px 10px', borderRadius: 999 }}>
      Submitted
    </span>
  );
}

function AnswersBlock({
  title,
  side,
  questions,
}: {
  title: string;
  side: AdminReviewSide | null;
  questions: { key: string; label: string }[];
}) {
  return (
    <div style={{ flex: 1, minWidth: 240 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
        <span style={{ fontWeight: 700, fontSize: 13, color: '#0f172a' }}>{title}</span>
        <StatusPill side={side} />
      </div>
      {side?.status === 'SUBMITTED' && side.answers ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          {questions.map((q) => (
            <div key={q.key} style={{ fontSize: 13, color: '#374151', display: 'flex', justifyContent: 'space-between', gap: 12 }}>
              <span style={{ color: '#64748b' }}>{q.label}</span>
              <span style={{ fontWeight: 600 }}>{label(side.answers?.[q.key] ?? null)}</span>
            </div>
          ))}
          {side.answers.comments ? (
            <div style={{ marginTop: 6, fontSize: 13, color: '#374151', whiteSpace: 'pre-wrap', background: '#F8FAFC', borderRadius: 6, padding: 8 }}>
              {side.answers.comments}
            </div>
          ) : null}
        </div>
      ) : (
        <div style={{ fontSize: 13, color: '#94a3b8' }}>Not submitted yet.</div>
      )}
    </div>
  );
}

function SummaryCard({ label: l, value, tone }: { label: string; value: number; tone?: 'danger' }) {
  return (
    <div className="card" style={{ margin: 0, padding: '14px 16px', flex: 1, minWidth: 150 }}>
      <div style={{ fontSize: 13, color: '#64748b' }}>{l}</div>
      <div style={{ fontSize: 24, fontWeight: 700, color: tone === 'danger' ? '#B91C1C' : '#0f172a' }}>{value}</div>
    </div>
  );
}

export default function AdminPlacementReviewsPage() {
  const [filter, setFilter] = useState('all');
  const [q, setQ] = useState('');
  const [debouncedQ, setDebouncedQ] = useState('');
  const [data, setData] = useState<AdminPlacementReviewsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedQ(q), 350);
    return () => clearTimeout(t);
  }, [q]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await adminListPlacementReviews({ filter, q: debouncedQ });
      setData(res);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load reviews.');
    } finally {
      setLoading(false);
    }
  }, [filter, debouncedQ]);

  useEffect(() => {
    void load();
  }, [load]);

  function clinicAvg(row: AdminPlacementReviewRow): string {
    const a = data?.clinicAverages[row.clinic.hostProfileId];
    return a && a.avg != null ? `${a.avg}/4 (${a.reviews})` : '-';
  }
  function locumAvg(row: AdminPlacementReviewRow): string {
    const a = data?.locumAverages[row.locum.profileId];
    return a && a.avg != null ? `${a.avg}/3 (${a.reviews})` : '-';
  }

  return (
    <AdminLayout>
      <div className="page-header">
        <h1 className="page-title">Placements &amp; Reviews</h1>
        <p className="page-description">
          Completed placements with both sides of feedback: the host&apos;s review of the locum and the locum&apos;s
          review of the clinic. Flagged responses are pulled to the top for follow up.
        </p>
      </div>

      {data ? (
        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 18 }}>
          <SummaryCard label="Placements" value={data.summary.placements} />
          <SummaryCard label="Needs review" value={data.summary.needsReview} tone="danger" />
          <SummaryCard label="Host feedback done" value={data.summary.hostSubmitted} />
          <SummaryCard label="Host feedback pending" value={data.summary.hostPending} />
          <SummaryCard label="Clinic reviews done" value={data.summary.clinicSubmitted} />
          <SummaryCard label="Clinic reviews pending" value={data.summary.clinicPending} />
        </div>
      ) : null}

      <div style={{ display: 'flex', gap: 10, marginBottom: 14, flexWrap: 'wrap', alignItems: 'center' }}>
        {FILTERS.map((f) => (
          <button
            key={f.id}
            type="button"
            className={`btn ${filter === f.id ? 'btn-primary' : ''}`}
            onClick={() => setFilter(f.id)}
          >
            {f.label}
          </button>
        ))}
        <input
          type="text"
          className="input"
          placeholder="Search clinic, locum or job…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          style={{ marginLeft: 'auto', minWidth: 240, maxWidth: 320 }}
        />
      </div>

      {error ? <div className="alert"><div className="alert-description">{error}</div></div> : null}

      <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
        {loading ? (
          <div style={{ padding: 24, color: '#64748b' }}>Loading…</div>
        ) : !data || data.items.length === 0 ? (
          <div style={{ padding: 24, color: '#64748b' }}>No placements in this view.</div>
        ) : (
          data.items.map((row) => {
            const isOpen = expanded === row.applicationId;
            const flagged =
              Boolean(row.hostFeedback?.needsReview) || Boolean(row.clinicReview?.needsReview);
            return (
              <div key={row.applicationId} style={{ borderBottom: '1px solid #E5E7EB' }}>
                <button
                  type="button"
                  onClick={() => setExpanded(isOpen ? null : row.applicationId)}
                  style={{
                    width: '100%',
                    textAlign: 'left',
                    padding: '14px 18px',
                    background: isOpen ? '#F8FAFF' : flagged ? '#FFFBFB' : '#fff',
                    border: 'none',
                    borderLeft: flagged ? '3px solid #EF4444' : '3px solid transparent',
                    cursor: 'pointer',
                    fontFamily: 'inherit',
                    display: 'flex',
                    gap: 16,
                    alignItems: 'center',
                    justifyContent: 'space-between',
                  }}
                >
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 700, color: '#0f172a' }}>{row.jobTitle}</div>
                    <div style={{ fontSize: 13, color: '#64748b', marginTop: 2 }}>
                      {row.clinic.name} · {row.locum.name} · {row.coverageLabel}
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexShrink: 0 }}>
                    <StatusPill side={row.hostFeedback} />
                    <StatusPill side={row.clinicReview} />
                  </div>
                </button>
                {isOpen ? (
                  <div style={{ padding: '4px 18px 18px' }}>
                    <div style={{ fontSize: 12, color: '#64748b', marginBottom: 12 }}>
                      Clinic rating average: <strong>{clinicAvg(row)}</strong> · Locum rating average:{' '}
                      <strong>{locumAvg(row)}</strong>
                    </div>
                    <div style={{ display: 'flex', gap: 24, flexWrap: 'wrap' }}>
                      <AnswersBlock title="Host → Locum" side={row.hostFeedback} questions={HOST_QUESTIONS} />
                      <AnswersBlock title="Locum → Clinic" side={row.clinicReview} questions={CLINIC_QUESTIONS} />
                    </div>
                  </div>
                ) : null}
              </div>
            );
          })
        )}
      </div>
    </AdminLayout>
  );
}
