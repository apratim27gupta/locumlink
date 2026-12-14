'use client';

const nestApiBase = () =>
  (process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3000').replace(/\/$/, '');

/**
 * API base for admin requests.
 * In the browser we use the same origin (e.g. :3002) so `/api/*` rewrites to Nest and the
 * `ll_admin` cookie stays on one host. Server components use NEXT_PUBLIC_API_URL.
 */
export function adminApiBase(): string {
  if (typeof window !== 'undefined') {
    return window.location.origin;
  }
  return nestApiBase();
}

async function parseError(res: Response): Promise<string> {
  try {
    const j = await res.json();
    if (j?.message !== undefined && typeof j.message === 'string') return j.message;
    if (Array.isArray(j?.message))
      return j.message.join(', ');
    if (j?.error !== undefined && typeof j.error === 'string') return j.error;
  }
    catch {}
  try {
    return await res.text();
  }
 catch {
    return `${res.status} ${res.statusText}`;
  }
}

export async function adminFetchJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${adminApiBase()}${path}`, {
    credentials: 'include',
    ...init,
    headers: {
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...init?.headers,
    },
  });
  if (!res.ok) throw new Error(await parseError(res));
  return res.json() as Promise<T>;
}

export async function adminDownloadUsersCsv(q: string): Promise<void> {
  const qs = new URLSearchParams();
  if (q.trim()) qs.set('q', q.trim());
  const res = await fetch(
    `${adminApiBase()}/api/admin/users/export?${qs.toString()}`,
    { credentials: 'include' },
  );
  if (!res.ok) throw new Error(await parseError(res));
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'users.csv';
  a.click();
  URL.revokeObjectURL(url);
}

export type AdminNotificationItem = {
  id: string;
  type: 'registration' | 'credential' | 'flagged' | 'payment';
  title: string;
  body: string;
  href: string;
  read: boolean;
  createdAt: string;
  priority?: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'NORMAL';
  actionLabel?: string;
  eventType?: string;
};

export async function adminGetNotifications(): Promise<{
  total: number;
  notifications: AdminNotificationItem[];
}> {
  return adminFetchJson('/api/admin/notifications');
}

export async function adminMarkNotificationRead(id: string): Promise<void> {
  await adminFetchJson(`/api/admin/notifications/${encodeURIComponent(id)}/read`, {
    method: 'PATCH',
  });
}

export async function adminDownloadAnalyticsReport(
  query?: Record<string, string>,
): Promise<void> {
  const qs = new URLSearchParams(query ?? {});
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  const res = await fetch(
    `${adminApiBase()}/api/admin/analytics/export${suffix}`,
    { credentials: 'include' },
  );
  if (!res.ok) throw new Error(await parseError(res));
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  const date = new Date().toISOString().slice(0, 10);
  a.download = `locumlink-analytics-${date}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

export type AdminReportStatus = 'OPEN' | 'DISMISSED' | 'WARNED' | 'SUSPENDED';
export type AdminReportReason = 'HARASSMENT' | 'SPAM' | 'INAPPROPRIATE_CONTENT' | 'FRAUD' | 'OTHER';

export type AdminReportUser = {
  id: string;
  email: string;
  role: 'HOST' | 'LOCUM' | 'ADMIN';
  status: string;
  name: string;
};

export type AdminReportRow = {
  id: string;
  reason: AdminReportReason;
  details: string | null;
  status: AdminReportStatus;
  alsoBlockedReporter: boolean;
  createdAt: string;
  reviewedAt: string | null;
  warningNote: string | null;
  reporter: AdminReportUser;
  reported: AdminReportUser;
  reviewedBy?: { id: string; email: string; name: string } | null;
};

export type AdminReportDetail = AdminReportRow & {
  messages: Array<{
    id: string;
    senderId: string;
    recipientId: string;
    body: string;
    sentAt: string;
    editedAt: string | null;
    attachments: Array<{
      id: string;
      fileName: string;
      mimeType: string;
      size: number;
    }>;
  }>;
};

export type AdminFeedbackCategory = 'BUG' | 'SUGGESTION' | 'OTHER';
export type AdminFeedbackStatus = 'NEW' | 'REVIEWED' | 'RESOLVED';

export type AdminFeedbackRow = {
  id: string;
  message: string;
  category: AdminFeedbackCategory;
  status: AdminFeedbackStatus;
  createdAt: string;
  user: {
    id: string;
    email: string;
    role: string;
    name: string;
  };
};

export async function adminListFeedback(): Promise<{ items: AdminFeedbackRow[] }> {
  return adminFetchJson('/api/admin/feedback');
}

export async function adminUpdateFeedback(
  id: string,
  patch: { category?: AdminFeedbackCategory; status?: AdminFeedbackStatus },
): Promise<{ success: boolean }> {
  return adminFetchJson(`/api/admin/feedback/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
}

export async function adminListDemoRequests(): Promise<{
  items: Array<{
    id: string;
    email: string;
    phone: string;
    notes: string | null;
    createdAt: string;
  }>;
}> {
  return adminFetchJson('/api/admin/demo-requests');
}

export type AdminReviewSide = {
  status: 'PENDING' | 'SUBMITTED';
  needsReview: boolean;
  submittedAt: string | null;
  answers: Record<string, string | null> | null;
};

export type AdminPlacementReviewRow = {
  applicationId: string;
  jobTitle: string;
  coverageLabel: string;
  clinic: { hostProfileId: string; name: string };
  locum: { profileId: string; name: string };
  hostFeedback: AdminReviewSide | null;
  clinicReview: AdminReviewSide | null;
};

export type AdminPlacementReviewsResponse = {
  summary: {
    placements: number;
    hostSubmitted: number;
    hostPending: number;
    clinicSubmitted: number;
    clinicPending: number;
    needsReview: number;
  };
  items: AdminPlacementReviewRow[];
  clinicAverages: Record<string, { avg: number | null; reviews: number }>;
  locumAverages: Record<string, { avg: number | null; reviews: number }>;
};

export async function adminListPlacementReviews(params?: {
  filter?: string;
  q?: string;
}): Promise<AdminPlacementReviewsResponse> {
  const qs = new URLSearchParams();
  if (params?.filter && params.filter !== 'all') qs.set('filter', params.filter);
  if (params?.q?.trim()) qs.set('q', params.q.trim());
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return adminFetchJson(`/api/admin/placement-reviews${suffix}`);
}

export type AdminReportCounts = Record<AdminReportStatus, number>;

export async function adminListReports(status: AdminReportStatus = 'OPEN'): Promise<{ items: AdminReportRow[]; counts: AdminReportCounts }> {
  return adminFetchJson(`/api/admin/reports?${new URLSearchParams({ status }).toString()}`);
}

export async function adminGetReport(id: string): Promise<AdminReportDetail> {
  return adminFetchJson(`/api/admin/reports/${encodeURIComponent(id)}`);
}

export async function adminActionReport(
  id: string,
  body:
    | { action: 'DISMISS' }
    | { action: 'WARN'; warningNote: string }
    | { action: 'SUSPEND'; suspensionNote: string },
): Promise<AdminReportDetail> {
  return adminFetchJson(`/api/admin/reports/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(body),
  });
}

export type AdminMatchFeeStatusGuide = {
  status: string;
  label: string;
  summary: string;
  hostObligation: string;
};

export type AdminMatchFeeTimeline = {
  invoiceCreatedAt: string;
  earliestShiftDate: string | null;
  dueAt: string;
  duePolicyText: string;
  paidAt: string | null;
  primaryDateLabel: string;
  secondaryDateLabel: string | null;
  daysUntilDue: number | null;
  daysOverdue: number | null;
  canSendReminder: boolean;
};

export type AdminMatchFeePaymentAttempt = {
  id: string;
  status:
    | 'OPEN'
    | 'PAID'
    | 'EXPIRED'
    | 'FAILED'
    | 'SUPERSEDED'
    | 'REJECTED'
    | 'DUPLICATE'
    | 'DUPLICATE_REFUNDED';
  /** Total charged, including HST. */
  amountCents: number;
  currency: string;
  stripeCheckoutSessionId: string | null;
  stripePaymentIntentId: string | null;
  expiresAt: string | null;
  completedAt: string | null;
  lastEventType: string | null;
  failureReason: string | null;
  createdAt: string;
};

export type AdminMatchFeeRefund = {
  id: string;
  kind: 'CANCELLATION' | 'NO_REPLACEMENT' | 'POST_COMPLETION' | 'DUPLICATE_PAYMENT';
  status: 'REQUESTED' | 'PENDING' | 'SUCCEEDED' | 'FAILED' | 'CANCELED';
  /** Total refunded, including HST. */
  amountCents: number;
  taxCents: number;
  currency: string;
  paymentAttemptId: string | null;
  stripeRefundId: string | null;
  reason: string | null;
  requestedByAdminEmail: string | null;
  failureReason: string | null;
  completedAt: string | null;
  createdAt: string;
};

export type AdminMatchFeeInvoice = {
  id: string;
  hostProfileId: string;
  hostUserId: string | null;
  hostEmail: string | null;
  applicationId: string;
  /** PRIMARY at accept; TIER_TOP_UP = half→full delta after placement. */
  kind?: 'PRIMARY' | 'TIER_TOP_UP';
  jobPostingId: string;
  /** Match fee before HST. */
  amountCents: number;
  taxRateBps: number;
  taxCents: number;
  totalCents: number;
  currency: string;
  status: string;
  refundResolution?: string;
  refundPendingReview?: boolean;
  refunds?: AdminMatchFeeRefund[];
  dueAt: string;
  paidAt: string | null;
  paymentProvider: string | null;
  stripeCheckoutSessionId: string | null;
  stripePaymentIntentId: string | null;
  paymentAttempts?: AdminMatchFeePaymentAttempt[];
  lastReminderAt: string | null;
  escalatedAt: string | null;
  createdAt: string;
  jobTitle: string;
  locumName: string;
  replacedByLocumName?: string | null;
  replacementApplicationId?: string | null;
  hostPracticeName: string;
  matchFeeReviewRequired: boolean;
  adminNotes: string | null;
  cancelledBy?: string | null;
  cancellationReason?: string | null;
  replacementStatus?: string | null;
  daysUntilStart: number | null;
  postingCompleted?: boolean;
  refundedCents?: number;
  statusGuide: AdminMatchFeeStatusGuide | null;
  timeline: AdminMatchFeeTimeline;
  events: MatchFeeInvoiceEventItem[];
};

export type MatchFeeInvoiceEventItem = {
  id: string;
  eventType: string;
  label: string;
  detail: string | null;
  actor: string;
  occurredAt: string;
};

export type AdminMatchFeeSummary = {
  byStatus: Record<string, number>;
  escalated: number;
  reviewHosts: number;
  stripeEnabled: boolean;
  received: {
    days: number | null;
    count: number;
    amountCents: number;
  };
};

export async function adminMatchFeeSummary(params?: {
  days?: number | 'all';
}): Promise<AdminMatchFeeSummary> {
  const qs = new URLSearchParams();
  if (params?.days != null && params.days !== 'all') {
    qs.set('days', String(params.days));
  } else if (params?.days === 'all') {
    qs.set('days', 'all');
  }
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return adminFetchJson(`/api/admin/match-fees/summary${suffix}`);
}

export async function adminSendMatchFeeReminder(
  invoiceId: string,
  options: { sendEmail: boolean; sendNotification: boolean },
): Promise<{ success: boolean }> {
  return adminFetchJson(`/api/admin/match-fees/${encodeURIComponent(invoiceId)}/send-reminder`, {
    method: 'POST',
    body: JSON.stringify(options),
  });
}

export async function adminListMatchFees(params?: {
  cursor?: string;
  limit?: number;
  status?: string;
  escalatedOnly?: boolean;
  jobPostingId?: string;
}): Promise<{
  items: AdminMatchFeeInvoice[];
  statusGuide: AdminMatchFeeStatusGuide[];
  nextCursor: string | null;
  hasNextPage: boolean;
}> {
  const qs = new URLSearchParams();
  if (params?.cursor) qs.set('cursor', params.cursor);
  if (params?.limit != null) qs.set('limit', String(params.limit));
  if (params?.status) qs.set('status', params.status);
  if (params?.escalatedOnly) qs.set('escalatedOnly', 'true');
  if (params?.jobPostingId) qs.set('jobPostingId', params.jobPostingId);
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return adminFetchJson(`/api/admin/match-fees${suffix}`);
}

export async function adminResolveMatchFeeRefund(
  invoiceId: string,
  adminNotes?: string,
): Promise<{ success: boolean }> {
  return adminFetchJson(`/api/admin/match-fees/${encodeURIComponent(invoiceId)}/resolve-refund`, {
    method: 'POST',
    body: JSON.stringify({ adminNotes }),
  });
}

export async function adminRefundDuplicatePayment(
  attemptId: string,
  adminNotes: string,
): Promise<{ success: boolean }> {
  return adminFetchJson(
    `/api/admin/match-fees/payment-attempts/${encodeURIComponent(attemptId)}/refund-duplicate`,
    {
      method: 'POST',
      body: JSON.stringify({ adminNotes }),
    },
  );
}

export async function adminDiscretionaryMatchFeeRefund(
  invoiceId: string,
  params: { amountCents: 12_500 | 25_000; adminNotes?: string; ticketId?: string },
): Promise<{ success: boolean }> {
  return adminFetchJson(
    `/api/admin/match-fees/${encodeURIComponent(invoiceId)}/discretionary-refund`,
    {
      method: 'POST',
      body: JSON.stringify(params),
    },
  );
}

export async function adminAddMatchFeeNote(
  invoiceId: string,
  adminNotes: string,
): Promise<{ success: boolean }> {
  return adminFetchJson(
    `/api/admin/match-fees/${encodeURIComponent(invoiceId)}/admin-note`,
    {
      method: 'POST',
      body: JSON.stringify({ adminNotes }),
    },
  );
}

export type AdminSupportTicket = {
  id: string;
  status: 'OPEN' | 'RESOLVED' | 'DISMISSED';
  message: string;
  adminNotes: string | null;
  createdAt: string;
  resolvedAt: string | null;
  jobPostingId: string;
  jobTitle: string;
  postingStatus: string;
  hostProfileId: string;
  hostPracticeName: string;
  hostName: string;
  hostEmail: string;
  matchFeeInvoiceId: string | null;
  invoice: {
    id: string;
    amountCents: number;
    taxCents: number;
    taxRateBps: number;
    totalCents: number;
    refundedCents: number;
    status: string;
    currency: string;
    locumName?: string;
    replacedByLocumName?: string | null;
    remainingRefundableCents: number;
    events?: Array<{
      id: string;
      eventType: string;
      detail: string | null;
      actor: string;
      occurredAt: string;
    }>;
  } | null;
};

export async function adminListSupportTickets(status?: string): Promise<{
  items: AdminSupportTicket[];
}> {
  const qs = status ? `?status=${encodeURIComponent(status)}` : '';
  return adminFetchJson(`/api/admin/support-tickets${qs}`);
}

export async function adminResolveSupportTicket(
  ticketId: string,
  params: { status: 'RESOLVED' | 'DISMISSED'; adminNotes?: string },
): Promise<{ success: boolean }> {
  return adminFetchJson(`/api/admin/support-tickets/${encodeURIComponent(ticketId)}`, {
    method: 'PATCH',
    body: JSON.stringify(params),
  });
}

export async function adminWriteOffMatchFee(
  invoiceId: string,
  adminNotes?: string,
): Promise<{ success: boolean }> {
  return adminFetchJson(`/api/admin/match-fees/${encodeURIComponent(invoiceId)}/write-off`, {
    method: 'POST',
    body: JSON.stringify({ adminNotes }),
  });
}

export async function adminClearMatchFeeReview(
  hostProfileId: string,
  adminNotes?: string,
): Promise<{ success: boolean }> {
  return adminFetchJson(
    `/api/admin/hosts/${encodeURIComponent(hostProfileId)}/clear-match-fee-review`,
    {
      method: 'POST',
      body: JSON.stringify({ adminNotes }),
    },
  );
}

