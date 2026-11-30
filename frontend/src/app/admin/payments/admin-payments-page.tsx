'use client';
import { APP_TIME_ZONE } from '@/lib/appTimezone';
import { showPrompt } from '@/components/ui/AppDialog';

import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import AdminLayout from '@/components/AdminLayout';
import {
  adminAddMatchFeeNote,
  adminClearMatchFeeReview,
  adminDiscretionaryMatchFeeRefund,
  adminListMatchFees,
  adminMatchFeeSummary,
  adminRefundDuplicatePayment,
  adminResolveMatchFeeRefund,
  adminSendMatchFeeReminder,
  adminWriteOffMatchFee,
  type AdminMatchFeeInvoice,
  type AdminMatchFeePaymentAttempt,
  type AdminMatchFeeRefund,
  type AdminMatchFeeStatusGuide,
  type AdminMatchFeeSummary,
} from '@/lib/adminApi';
import {
  formatCents,
  hstFor,
  matchFeeStatusColor,
  matchFeeStatusLabel,
  matchFeeVisualStatus,
  matchFeeRefundDueReason,
  adminMatchFeeRefundEligibility,
  adminMatchFeeRefundInFlight,
} from '@/components/payments/MatchFeePolicy';
import { MatchFeeEventTimeline } from '@/components/payments/MatchFeeEventTimeline';
import { AdminMatchFeeRefundConfirmModal } from '@/components/payments/AdminMatchFeeRefundConfirmModal';

const ATTEMPT_STATUS_LABEL: Record<AdminMatchFeePaymentAttempt['status'], string> = {
  OPEN: 'Checkout open',
  PAID: 'Paid',
  EXPIRED: 'Expired',
  FAILED: 'Failed',
  SUPERSEDED: 'Replaced by newer checkout',
  REJECTED: 'Rejected - needs review',
  DUPLICATE: 'Extra payment - refund needed',
  DUPLICATE_REFUNDED: 'Extra payment - refunded',
};

const ATTEMPT_STATUS_COLOR: Partial<Record<AdminMatchFeePaymentAttempt['status'], string>> = {
  PAID: '#047857',
  FAILED: '#B91C1C',
  REJECTED: '#B91C1C',
  DUPLICATE: '#B91C1C',
  DUPLICATE_REFUNDED: '#B45309',
};

const REFUND_STATUS_LABEL: Record<AdminMatchFeeRefund['status'], string> = {
  REQUESTED: 'Sent to Stripe',
  PENDING: 'Processing at Stripe',
  SUCCEEDED: 'Refunded',
  FAILED: 'Failed',
  CANCELED: 'Canceled',
};

const REFUND_KIND_LABEL: Record<AdminMatchFeeRefund['kind'], string> = {
  CANCELLATION: 'Cancellation',
  NO_REPLACEMENT: 'No replacement',
  POST_COMPLETION: 'Post-completion',
  DUPLICATE_PAYMENT: 'Extra payment',
};

type RefundConfirmState = {
  invoice: AdminMatchFeeInvoice;
  mode: 'policy' | 'discretionary' | 'duplicate';
  amountCents?: number;
  attempt?: AdminMatchFeePaymentAttempt;
};

/** Prefix a person's name with "Dr." unless it is empty or already titled. */
function withDoctorTitle(name: string | null | undefined): string {
  const trimmed = (name ?? '').trim();
  if (!trimmed) return '';
  return /^dr\.?\s/i.test(trimmed) ? trimmed : `Dr. ${trimmed}`;
}

export default function AdminPaymentsPage() {
  const [items, setItems] = useState<AdminMatchFeeInvoice[]>([]);
  const [statusGuide, setStatusGuide] = useState<AdminMatchFeeStatusGuide[]>([]);
  const [summary, setSummary] = useState<AdminMatchFeeSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState('');
  const [escalatedOnly, setEscalatedOnly] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [guideOpen, setGuideOpen] = useState(false);
  const [reminderMenuId, setReminderMenuId] = useState<string | null>(null);
  const [refundConfirm, setRefundConfirm] = useState<RefundConfirmState | null>(null);
  // Deep-link from the admin jobs table: ?job=<id> narrows to one post's invoices,
  // ?invoice=<id> scrolls to and highlights that card.
  const [jobFilter, setJobFilter] = useState<string | null>(null);
  const [focusInvoiceId, setFocusInvoiceId] = useState<string | null>(null);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    setJobFilter(params.get('job'));
    setFocusInvoiceId(params.get('invoice'));
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [res, sum] = await Promise.all([
        adminListMatchFees({
          status: statusFilter || undefined,
          escalatedOnly,
          jobPostingId: jobFilter || undefined,
        }),
        adminMatchFeeSummary(),
      ]);
      setItems(res.items);
      setStatusGuide(res.statusGuide ?? []);
      setSummary(sum);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load match fees.');
    } finally {
      setLoading(false);
    }
  }, [statusFilter, escalatedOnly, jobFilter]);

  useEffect(() => {
    void load();
  }, [load]);

  // After the filtered list loads, scroll to and briefly highlight the target invoice.
  useEffect(() => {
    if (loading || !focusInvoiceId) return;
    if (!items.some((i) => i.id === focusInvoiceId)) return;
    const el = document.getElementById(`mf-${focusInvoiceId}`);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [loading, focusInvoiceId, items]);

  const clearJobFilter = useCallback(() => {
    setJobFilter(null);
    setFocusInvoiceId(null);
    window.history.replaceState(null, '', '/admin/payments');
  }, []);

  async function runAction(invoiceId: string, action: () => Promise<unknown>) {
    setBusyId(invoiceId);
    try {
      await action();
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Action failed.');
    } finally {
      setBusyId(null);
    }
  }

  async function sendReminder(
    invoice: AdminMatchFeeInvoice,
    options: { sendEmail: boolean; sendNotification: boolean },
  ) {
    setReminderMenuId(null);
    await runAction(invoice.id, () => adminSendMatchFeeReminder(invoice.id, options));
  }

  async function confirmRefund(params: { notes: string; amountCents?: number }) {
    if (!refundConfirm) return;
    const { invoice, mode } = refundConfirm;
    setBusyId(invoice.id);
    setError(null);
    try {
      if (mode === 'policy') {
        await adminResolveMatchFeeRefund(invoice.id, params.notes);
      } else if (mode === 'duplicate') {
        if (!refundConfirm.attempt) return;
        await adminRefundDuplicatePayment(refundConfirm.attempt.id, params.notes);
      } else {
        const amount = (params.amountCents ?? refundConfirm.amountCents) as
          | 12_500
          | 25_000;
        await adminDiscretionaryMatchFeeRefund(invoice.id, {
          amountCents: amount,
          adminNotes: params.notes,
        });
      }
      setRefundConfirm(null);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Refund failed.');
    } finally {
      setBusyId(null);
    }
  }

  async function addNote(invoice: AdminMatchFeeInvoice) {
    const notes = await showPrompt({
      title: 'Add note',
      message: 'Add a note to this invoice history.',
      placeholder: 'Note',
      confirmLabel: 'Add note',
      multiline: true,
    });
    if (notes == null) return;
    const trimmed = notes.trim();
    if (!trimmed) return;
    await runAction(invoice.id, () => adminAddMatchFeeNote(invoice.id, trimmed));
  }

  async function writeOff(invoice: AdminMatchFeeInvoice) {
    const notes = await showPrompt({
      title: 'Write off invoice',
      message:
        'Cancel this unpaid invoice as a write-off. The host will not be charged. Add a short reason for the audit trail.',
      placeholder: 'Reason for write-off',
      confirmLabel: 'Write off',
      multiline: true,
    });
    if (notes == null) return;
    const trimmed = notes.trim();
    if (trimmed.length < 3) {
      setError('Add a short reason (at least 3 characters) before writing off.');
      return;
    }
    await runAction(invoice.id, () => adminWriteOffMatchFee(invoice.id, trimmed));
  }

  const cardStyle: CSSProperties = {
    border: '1px solid #E5E7EB',
    borderRadius: 10,
    padding: '12px 14px',
    background: '#fff',
    minWidth: 100,
  };

  return (
    <AdminLayout>
      <div style={{ padding: '8px 0 32px' }}>
        <h1 style={{ margin: '0 0 8px', fontSize: 24, fontWeight: 700 }}>Match Fees</h1>
        <p style={{ margin: '0 0 16px', color: '#6B7280', fontSize: 14 }}>
          Policy due dates, payment timeline, reminders, and collection status.
          {summary && !summary.stripeEnabled
            ? ' Stripe is not configured on the API, so hosts cannot pay right now.'
            : null}
        </p>

        {summary ? (
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 16 }}>
            {(
              [
                ['PENDING', 'Pending'],
                ['OVERDUE', 'Overdue'],
                ['PAID', 'Paid'],
                ['REFUNDED', 'Refunded'],
                ['PENDING_REPLACEMENT', 'Replacement pending'],
              ] as const
            ).map(([key, label]) => (
              <div key={key} style={cardStyle}>
                <div style={{ fontSize: 12, color: '#6B7280' }}>{label}</div>
                <div style={{ fontSize: 20, fontWeight: 700 }}>{summary.byStatus[key] ?? 0}</div>
              </div>
            ))}
            <div style={cardStyle}>
              <div style={{ fontSize: 12, color: '#6B7280' }}>Escalated</div>
              <div style={{ fontSize: 20, fontWeight: 700, color: summary.escalated ? '#B45309' : undefined }}>
                {summary.escalated}
              </div>
            </div>
            <div style={cardStyle}>
              <div style={{ fontSize: 12, color: '#6B7280' }}>Hosts under review</div>
              <div style={{ fontSize: 20, fontWeight: 700 }}>{summary.reviewHosts}</div>
            </div>
          </div>
        ) : null}

        <button
          type="button"
          onClick={() => setGuideOpen((v) => !v)}
          style={{
            marginBottom: 16,
            fontSize: 13,
            color: '#2563EB',
            background: 'none',
            border: 'none',
            cursor: 'pointer',
            padding: 0,
            textDecoration: 'underline',
          }}
        >
          {guideOpen ? 'Hide status guide' : 'Show status guide'}
        </button>

        {guideOpen && statusGuide.length > 0 ? (
          <div
            style={{
              marginBottom: 20,
              border: '1px solid #E5E7EB',
              borderRadius: 12,
              padding: 16,
              background: '#F9FAFB',
            }}
          >
            <div style={{ fontWeight: 700, marginBottom: 10 }}>What each status means</div>
            <div style={{ display: 'grid', gap: 12 }}>
              {statusGuide.map((g) => (
                <div key={g.status}>
                  <div style={{ fontWeight: 600, fontSize: 14 }}>{g.label}</div>
                  <div style={{ fontSize: 13, color: '#4B5563', marginTop: 2 }}>{g.summary}</div>
                  <div style={{ fontSize: 12, color: '#6B7280', marginTop: 4 }}>
                    Host: {g.hostObligation}
                  </div>
                </div>
              ))}
            </div>
          </div>
        ) : null}

        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 16 }}>
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            style={{ padding: '8px 10px', borderRadius: 8, border: '1px solid #D1D5DB' }}
          >
            <option value="">All statuses</option>
            <option value="PENDING">Pending</option>
            <option value="OVERDUE">Overdue</option>
            <option value="PAID">Paid</option>
            <option value="PENDING_REPLACEMENT">Replacement pending</option>
            <option value="REFUNDED">Refunded</option>
            <option value="CANCELLED">Cancelled</option>
          </select>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 14 }}>
            <input
              type="checkbox"
              checked={escalatedOnly}
              onChange={(e) => setEscalatedOnly(e.target.checked)}
            />
            Escalated only
          </label>
        </div>

        {error ? <div style={{ color: '#B91C1C', marginBottom: 12 }}>{error}</div> : null}
        {loading ? <div>Loading…</div> : null}

        {jobFilter ? (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              padding: '10px 14px',
              marginBottom: 12,
              borderRadius: 8,
              background: '#EFF6FF',
              border: '1px solid #BFDBFE',
              color: '#1E3A8A',
            }}
          >
            <span>
              Showing invoices for one job posting
              {items[0]?.jobTitle ? ` — ${items[0].jobTitle}` : ''}.
            </span>
            <button type="button" className="btn btn-secondary" onClick={clearJobFilter}>
              Show all invoices
            </button>
          </div>
        ) : null}

        {!loading && items.length === 0 ? (
          <div style={{ color: '#6B7280' }}>
            {jobFilter
              ? 'No match-fee invoices for this job posting.'
              : 'No invoices found.'}
          </div>
        ) : null}

        <div style={{ display: 'grid', gap: 12 }}>
          {items.map((invoice) => {
            const refundInFlight = adminMatchFeeRefundInFlight(invoice);
            const visual = matchFeeVisualStatus(
              invoice.status,
              invoice.refundPendingReview,
              {
                stripeRefundProcessing: refundInFlight,
                refundedCents: invoice.refundedCents,
                totalCents: invoice.totalCents,
              },
            );
            const colors = matchFeeStatusColor(visual);
            const disabled = busyId === invoice.id;
            const guide = invoice.statusGuide;
            const tl = invoice.timeline;
            const refundWhy = matchFeeRefundDueReason(invoice);
            const focused = focusInvoiceId === invoice.id;
            return (
              <div
                key={invoice.id}
                id={`mf-${invoice.id}`}
                style={{
                  border: focused ? '2px solid #2563EB' : '1px solid #E5E7EB',
                  borderRadius: 12,
                  padding: 16,
                  background: focused ? '#EFF6FF' : '#fff',
                  scrollMarginTop: 80,
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
                  <div style={{ flex: 1, minWidth: 220 }}>
                    <div style={{ fontWeight: 700 }}>
                      {invoice.jobTitle}
                      {invoice.kind === 'TIER_TOP_UP' ? (
                        <span
                          style={{
                            marginLeft: 8,
                            fontSize: 12,
                            fontWeight: 600,
                            color: '#92400E',
                            background: '#FEF3C7',
                            borderRadius: 6,
                            padding: '2px 8px',
                          }}
                        >
                          Full-day top-up
                        </span>
                      ) : null}
                    </div>
                    <div style={{ fontSize: 13, color: '#6B7280' }}>
                      {withDoctorTitle(invoice.hostPracticeName)}
                      {invoice.hostEmail ? ` · ${invoice.hostEmail}` : ''}
                    </div>
                    <div style={{ fontSize: 13, color: '#111827', marginTop: 6, fontWeight: 600 }}>
                      Locum: {withDoctorTitle(invoice.locumName)}
                    </div>
                    {invoice.replacedByLocumName ? (
                      <div style={{ fontSize: 13, color: '#374151', marginTop: 4 }}>
                        {withDoctorTitle(invoice.replacedByLocumName)} replaced{' '}
                        {withDoctorTitle(invoice.locumName)}
                      </div>
                    ) : invoice.replacementStatus === 'SEARCHING' ||
                      invoice.status === 'PENDING_REPLACEMENT' ? (
                      <div style={{ fontSize: 13, color: '#B45309', marginTop: 4 }}>
                        Seeking replacement for {withDoctorTitle(invoice.locumName)}
                      </div>
                    ) : null}
                    {guide && !invoice.refundPendingReview ? (
                      <div style={{ fontSize: 13, color: '#374151', marginTop: 8, lineHeight: 1.45 }}>
                        <strong>{guide.label}.</strong> {guide.summary}
                      </div>
                    ) : null}
                    {tl ? (
                      <div
                        style={{
                          marginTop: 10,
                          padding: '10px 12px',
                          background: '#F3F4F6',
                          borderRadius: 8,
                          fontSize: 13,
                        }}
                      >
                        <div style={{ fontWeight: 600, color: '#111827' }}>{tl.primaryDateLabel}</div>
                        {tl.secondaryDateLabel ? (
                          <div style={{ color: '#6B7280', marginTop: 2 }}>{tl.secondaryDateLabel}</div>
                        ) : null}
                        <div style={{ color: '#6B7280', marginTop: 6, fontSize: 12 }}>
                          Policy: {tl.duePolicyText}
                        </div>
                        <div style={{ color: '#6B7280', marginTop: 4, fontSize: 12 }}>
                          Invoiced {new Date(tl.invoiceCreatedAt).toLocaleDateString('en-CA', { timeZone: APP_TIME_ZONE })}
                          {invoice.lastReminderAt
                            ? ` · Last reminder ${new Date(invoice.lastReminderAt).toLocaleString('en-CA', { timeZone: APP_TIME_ZONE })}`
                            : ''}
                        </div>
                      </div>
                    ) : null}
                    {invoice.events?.length ? (
                      <MatchFeeEventTimeline events={invoice.events} />
                    ) : null}
                    {invoice.paymentProvider === 'STRIPE' && invoice.paidAt ? (
                      <div style={{ fontSize: 12, color: '#6B7280', marginTop: 6 }}>
                        Paid via Stripe
                        {invoice.stripePaymentIntentId
                          ? ` · ${invoice.stripePaymentIntentId.slice(0, 20)}…`
                          : ''}
                      </div>
                    ) : null}
                    {invoice.paymentAttempts?.length ? (
                      <details style={{ marginTop: 6, fontSize: 12, color: '#6B7280' }}>
                        <summary style={{ cursor: 'pointer' }}>
                          Payment attempts ({invoice.paymentAttempts.length})
                        </summary>
                        <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
                          {invoice.paymentAttempts.map((a) => (
                            <li key={a.id} style={{ marginBottom: 4 }}>
                              <span
                                style={{
                                  fontWeight: 600,
                                  color: ATTEMPT_STATUS_COLOR[a.status] ?? '#374151',
                                }}
                              >
                                {ATTEMPT_STATUS_LABEL[a.status] ?? a.status}
                              </span>
                              {' - '}
                              {new Date(a.createdAt).toLocaleString('en-CA', { timeZone: APP_TIME_ZONE })}
                              {a.stripeCheckoutSessionId
                                ? ` - ${a.stripeCheckoutSessionId.slice(0, 24)}…`
                                : ''}
                              {' - '}
                              {formatCents(a.amountCents)}
                              {a.failureReason ? (
                                <div style={{ color: '#B91C1C' }}>{a.failureReason}</div>
                              ) : null}
                            </li>
                          ))}
                        </ul>
                      </details>
                    ) : null}
                    {invoice.refunds?.length ? (
                      <details style={{ marginTop: 6, fontSize: 12, color: '#6B7280' }}>
                        <summary style={{ cursor: 'pointer' }}>
                          Refunds ({invoice.refunds.length})
                        </summary>
                        <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
                          {invoice.refunds.map((r) => (
                            <li key={r.id} style={{ marginBottom: 4 }}>
                              <span
                                style={{
                                  fontWeight: 600,
                                  color:
                                    r.status === 'SUCCEEDED'
                                      ? '#047857'
                                      : r.status === 'FAILED' || r.status === 'CANCELED'
                                        ? '#B91C1C'
                                        : '#B45309',
                                }}
                              >
                                {REFUND_STATUS_LABEL[r.status] ?? r.status}
                              </span>
                              {` - ${REFUND_KIND_LABEL[r.kind] ?? r.kind} - ${formatCents(r.amountCents)}`}
                              {r.taxCents > 0 ? ` (incl. ${formatCents(r.taxCents)} HST)` : ''}
                              {` - ${new Date(r.createdAt).toLocaleString('en-CA', { timeZone: APP_TIME_ZONE })}`}
                              {r.requestedByAdminEmail ? ` - by ${r.requestedByAdminEmail}` : ''}
                              {r.reason ? <div>{r.reason}</div> : null}
                              {r.failureReason && r.status !== 'SUCCEEDED' ? (
                                <div style={{ color: '#B91C1C' }}>{r.failureReason}</div>
                              ) : null}
                            </li>
                          ))}
                        </ul>
                      </details>
                    ) : null}
                    {refundWhy ? (
                      <div
                        style={{
                          marginTop: 8,
                          padding: '10px 12px',
                          background: '#FFF7ED',
                          border: '1px solid #FDBA74',
                          borderRadius: 8,
                        }}
                      >
                        <div style={{ fontSize: 13, fontWeight: 700, color: '#9A3412' }}>
                          Why this refund is due
                        </div>
                        <div
                          style={{
                            marginTop: 4,
                            fontSize: 13,
                            color: '#7C2D12',
                            lineHeight: 1.45,
                          }}
                        >
                          {refundWhy}
                        </div>
                        <div
                          style={{
                            marginTop: 6,
                            fontSize: 13,
                            color: '#B91C1C',
                            fontWeight: 600,
                          }}
                        >
                          Review and approve with &quot;Refund to payment method&quot;.
                        </div>
                      </div>
                    ) : null}
                    {invoice.paymentAttempts
                      ?.filter((a) => a.status === 'DUPLICATE')
                      .map((a) => (
                        <div
                          key={a.id}
                          style={{
                            marginTop: 8,
                            fontSize: 13,
                            color: '#B91C1C',
                            display: 'flex',
                            gap: 8,
                            alignItems: 'center',
                            flexWrap: 'wrap',
                          }}
                        >
                          <span style={{ fontWeight: 600 }}>
                            Extra payment of {formatCents(a.amountCents)} received on{' '}
                            {new Date(a.createdAt).toLocaleDateString('en-CA', { timeZone: APP_TIME_ZONE })}.
                          </span>
                          <button
                            type="button"
                            className="btn btn-secondary"
                            disabled={busyId === invoice.id}
                            onClick={() =>
                              setRefundConfirm({ invoice, mode: 'duplicate', attempt: a })
                            }
                          >
                            Refund extra payment
                          </button>
                        </div>
                      ))}
                    {invoice.matchFeeReviewRequired ? (
                      <div style={{ marginTop: 6, fontSize: 12, color: '#B45309', fontWeight: 600 }}>
                        Host flagged for review
                      </div>
                    ) : null}
                    {invoice.escalatedAt ? (
                      <div style={{ marginTop: 4, fontSize: 12, color: '#B91C1C' }}>
                        Escalated {new Date(invoice.escalatedAt).toLocaleDateString('en-CA', { timeZone: APP_TIME_ZONE })}
                      </div>
                    ) : null}
                  </div>
                  <div style={{ textAlign: 'right' }}>
                    <div style={{ fontWeight: 700 }}>{formatCents(invoice.totalCents)}</div>
                    {invoice.taxCents > 0 ? (
                      <div style={{ fontSize: 12, color: '#6B7280' }}>
                        incl. {formatCents(invoice.taxCents)} HST
                      </div>
                    ) : null}
                    {(invoice.refundedCents ?? 0) > 0 ? (
                      <div style={{ fontSize: 12, color: '#B45309' }}>
                        {formatCents(invoice.refundedCents ?? 0)} refunded
                      </div>
                    ) : null}
                    <span
                      style={{
                        display: 'inline-block',
                        marginTop: 6,
                        padding: '3px 10px',
                        borderRadius: 999,
                        fontSize: 12,
                        fontWeight: 600,
                        background: colors.bg,
                        color: colors.text,
                      }}
                    >
                      {matchFeeStatusLabel(visual)}
                    </span>
                  </div>
                </div>

                <div
                  style={{
                    display: 'flex',
                    gap: 8,
                    flexWrap: 'wrap',
                    marginTop: 14,
                    paddingTop: 14,
                    borderTop: '1px solid #E5E7EB',
                    alignItems: 'center',
                  }}
                >
                  {tl?.canSendReminder ? (
                    <RemindHostMenu
                      open={reminderMenuId === invoice.id}
                      disabled={disabled}
                      onToggle={() =>
                        setReminderMenuId((id) => (id === invoice.id ? null : invoice.id))
                      }
                      onClose={() => setReminderMenuId(null)}
                      onSend={(options) => void sendReminder(invoice, options)}
                    />
                  ) : null}
                  {invoice.status === 'PENDING_REPLACEMENT' || invoice.status === 'PAID' ? (
                    (() => {
                      const eligibility = adminMatchFeeRefundEligibility(invoice);
                      const remaining =
                        invoice.totalCents - (invoice.refundedCents ?? 0);
                      const withHst = (feeCents: number) =>
                        feeCents + hstFor(feeCents, invoice.taxRateBps);
                      const hstSuffix = invoice.taxRateBps > 0 ? ' + HST' : '';
                      const postCompletion =
                        invoice.status === 'PAID' &&
                        invoice.postingCompleted === true &&
                        remaining > 0;
                      return (
                        <>
                          <button
                            type="button"
                            className="btn btn-secondary"
                            disabled={disabled || !eligibility.allowed}
                            title={eligibility.reason}
                            onClick={() => {
                              if (!eligibility.allowed) return;
                              setRefundConfirm({ invoice, mode: 'policy' });
                            }}
                          >
                            Refund to payment method
                          </button>
                          {postCompletion ? (
                            <>
                              {remaining >= withHst(12_500) ? (
                                <button
                                  type="button"
                                  className="btn btn-secondary"
                                  disabled={disabled}
                                  title={`Post-completion refund (${formatCents(withHst(12_500))}) - requires confirmation`}
                                  onClick={() =>
                                    setRefundConfirm({
                                      invoice,
                                      mode: 'discretionary',
                                      amountCents: 12_500,
                                    })
                                  }
                                >
                                  Refund CA$125{hstSuffix}
                                </button>
                              ) : null}
                              {remaining >= withHst(25_000) ? (
                                <button
                                  type="button"
                                  className="btn btn-secondary"
                                  disabled={disabled}
                                  title={`Post-completion refund (${formatCents(withHst(25_000))}) - requires confirmation`}
                                  onClick={() =>
                                    setRefundConfirm({
                                      invoice,
                                      mode: 'discretionary',
                                      amountCents: 25_000,
                                    })
                                  }
                                >
                                  Refund CA$250{hstSuffix}
                                </button>
                              ) : null}
                            </>
                          ) : null}
                        </>
                      );
                    })()
                  ) : null}
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={disabled}
                    onClick={() => void addNote(invoice)}
                  >
                    Add note
                  </button>
                  {invoice.status === 'PENDING' || invoice.status === 'OVERDUE' ? (
                    <button
                      type="button"
                      className="btn btn-secondary"
                      disabled={disabled}
                      onClick={() => void writeOff(invoice)}
                    >
                      Write off
                    </button>
                  ) : null}
                  {invoice.matchFeeReviewRequired ? (
                    <button
                      type="button"
                      className="btn btn-secondary"
                      disabled={disabled}
                      onClick={() =>
                        void runAction(invoice.id, () =>
                          adminClearMatchFeeReview(invoice.hostProfileId),
                        )
                      }
                    >
                      Clear review flag
                    </button>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <AdminMatchFeeRefundConfirmModal
        invoice={refundConfirm?.invoice ?? null}
        open={refundConfirm != null}
        busy={busyId === refundConfirm?.invoice.id}
        mode={refundConfirm?.mode ?? 'policy'}
        amountCents={refundConfirm?.amountCents}
        attempt={refundConfirm?.attempt ?? null}
        onClose={() => {
          if (busyId !== refundConfirm?.invoice.id) setRefundConfirm(null);
        }}
        onConfirm={(params) => void confirmRefund(params)}
      />
    </AdminLayout>
  );
}

function RemindHostMenu({
  open,
  disabled,
  onToggle,
  onClose,
  onSend,
}: {
  open: boolean;
  disabled: boolean;
  onToggle: () => void;
  onClose: () => void;
  onSend: (options: { sendEmail: boolean; sendNotification: boolean }) => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [sendEmail, setSendEmail] = useState(true);
  const [sendNotification, setSendNotification] = useState(true);

  useEffect(() => {
    if (open) {
      setSendEmail(true);
      setSendNotification(true);
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    function onDocMouseDown(e: MouseEvent) {
      if (!rootRef.current?.contains(e.target as Node)) onClose();
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose();
    }
    document.addEventListener('mousedown', onDocMouseDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocMouseDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, onClose]);

  const canSend = sendEmail || sendNotification;

  return (
    <div ref={rootRef} style={{ position: 'relative', display: 'inline-block' }}>
      <button
        type="button"
        className="btn btn-primary"
        disabled={disabled}
        aria-expanded={open}
        onClick={onToggle}
      >
        Remind ▾
      </button>
      {open ? (
        <div
          style={{
            position: 'absolute',
            top: 'calc(100% + 6px)',
            left: 0,
            zIndex: 20,
            minWidth: 180,
            background: '#fff',
            border: '1px solid #E5E7EB',
            borderRadius: 8,
            padding: '12px 14px',
            boxShadow: '0 4px 16px rgba(0, 0, 0, 0.08)',
          }}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginBottom: 12 }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 14, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={sendEmail}
                onChange={(e) => setSendEmail(e.target.checked)}
              />
              Email
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 14, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={sendNotification}
                onChange={(e) => setSendNotification(e.target.checked)}
              />
              In-app notification
            </label>
          </div>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!canSend || disabled}
            style={{ width: '100%' }}
            onClick={() => onSend({ sendEmail, sendNotification })}
          >
            Send
          </button>
        </div>
      ) : null}
    </div>
  );
}
