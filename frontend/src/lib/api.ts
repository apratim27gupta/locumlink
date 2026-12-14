import type { HostProfile, LocumProfile } from '@/types';
import {
    getToken,
    getRole,
    saveRole,
    clearSession,
    syncCookies,
    type Role,
} from '@/lib/auth';
import { startLoader, stopLoader } from '@/lib/topLoader';
/** Server: direct Nest URL. Browser: same-origin `/api/*` via Next rewrites (avoids CORS). */
const NEST_BASE =
    typeof window === 'undefined'
        ? (process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3000').replace(/\/$/, '')
        : '';
function networkFetchError(label: string, err: unknown): Error {
    const isProd = process.env.NODE_ENV === 'production';
    const baseHint = NEST_BASE
        ? (isProd && (!process.env.NEXT_PUBLIC_API_URL || /localhost/.test(NEST_BASE))
            ? ` (check Vercel env NEXT_PUBLIC_API_URL; current base is "${NEST_BASE}")`
            : ` (base: "${NEST_BASE}")`)
        : ' (via same-origin /api proxy — ensure the API on port 3000 is running)';
    const msg = err instanceof Error && err.message
        ? err.message
        : 'Failed to fetch (network error)';
    return new Error(`${label} failed: ${msg}${baseHint}`);
}
export class ApiHttpError extends Error {
    readonly status: number;
    constructor(message: string, status: number) {
        super(message);
        this.name = 'ApiHttpError';
        this.status = status;
    }
}

export type PaginatedResult<T> = {
    items: T[];
    nextCursor: string | null;
    hasNextPage: boolean;
    total?: number;
};

export type PaginationQuery = {
    cursor?: string;
    limit?: number;
    direction?: 'asc' | 'desc';
    status?: string;
    unreadOnly?: boolean;
};

function buildPaginationQs(params?: PaginationQuery & Record<string, string | number | boolean | undefined>): string {
    if (!params)
        return '';
    const sp = new URLSearchParams();
    if (params.cursor)
        sp.set('cursor', params.cursor);
    if (params.limit != null)
        sp.set('limit', String(params.limit));
    if (params.direction)
        sp.set('direction', params.direction);
    if (params.status)
        sp.set('status', params.status);
    if (params.unreadOnly)
        sp.set('unreadOnly', 'true');
    for (const [key, value] of Object.entries(params)) {
        if (['cursor', 'limit', 'direction', 'status', 'unreadOnly'].includes(key))
            continue;
        if (value === undefined || value === null || value === '')
            continue;
        sp.set(key, String(value));
    }
    const qs = sp.toString();
    return qs ? `?${qs}` : '';
}

/** Fetch all pages when a screen needs the full list (e.g. dashboard tab filters). */
export async function fetchAllPaginated<T>(
    fetchPage: (cursor?: string) => Promise<PaginatedResult<T>>,
    maxPages = 20,
): Promise<T[]> {
    const all: T[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
        const page = await fetchPage(cursor);
        all.push(...page.items);
        cursor = page.nextCursor ?? undefined;
        pages += 1;
    } while (cursor && pages < maxPages);
    return all;
}
function pathRoleFromLocation(): Role | null {
    if (typeof window === 'undefined')
        return null;
    const path = window.location.pathname;
    if (path.startsWith('/host'))
        return 'clinic';
    if (path.startsWith('/locum'))
        return 'locum';
    return null;
}

function handleUnauthorized(): void {
    if (typeof window === 'undefined')
        return;
    // Already on auth — do not bounce the page again.
    if (window.location.pathname.startsWith('/auth'))
        return;

    // Heal role from the route so a host session is not rewritten to locum on /auth.
    const pathRole = pathRoleFromLocation();
    if (pathRole)
        saveRole(pathRole);

    const token = getToken();
    if (!token) {
        clearSession();
        const roleQs = pathRole ?? getRole();
        const next = encodeURIComponent(
            `${window.location.pathname}${window.location.search}`,
        );
        window.location.href = roleQs
            ? `/auth?mode=signin&role=${roleQs}&next=${next}`
            : `/auth?mode=signin&next=${next}`;
        return;
    }

    // Session cookie/JWT still present: realign only. Never hard-navigate —
    // applicants/posting polls (and notif polls) were forcing a full refresh
    // every few seconds on transient 401s.
    syncCookies();
}
function nestHeaders(json: boolean, tokenOverride?: string | null): HeadersInit {
    const token = tokenOverride ?? getToken();
    const h: Record<string, string> = {};
    if (json)
        h['Content-Type'] = 'application/json';
    if (token)
        h.Authorization = `Bearer ${token}`;
    if (typeof window !== 'undefined') {
        try {
            const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
            if (tz)
                h['X-Client-Timezone'] = tz;
        }
        catch {
            /* ignore */
        }
    }
    return h;
}
type TrackedInit = RequestInit & {
    skipTopLoader?: boolean;
};
function trackedFetchInit(init?: TrackedInit): RequestInit {
    if (!init)
        return {};
    const { skipTopLoader: _skip, ...rest } = init;
    return rest;
}
async function trackedFetch(input: RequestInfo | URL, init?: TrackedInit): Promise<Response> {
    const skip = init?.skipTopLoader === true;
    const plain = trackedFetchInit(init);
    if (typeof window === 'undefined' || skip) {
        return fetch(input, plain);
    }
    startLoader();
    try {
        return await fetch(input, plain);
    }
    finally {
        stopLoader();
    }
}
export type UploadResult = {
    path: string;
    signedUrl: string;
    fileName: string;
    size: number;
    mimeType: string;
};
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const ALLOWED_UPLOAD_MIME_TYPES = new Set([
    'application/pdf',
    'image/jpeg',
    'image/png',
    'image/webp',
    'image/gif',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
]);
/** Browser: same-origin `/api/*` (Next rewrites). Server: direct Nest URL. */
function clientApiBase(): string {
    if (typeof window !== 'undefined')
        return '';
    return (process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3000').replace(/\/$/, '');
}

function apiFetchUrl(path: string): string {
    const base = clientApiBase();
    const normalized = path.startsWith('/') ? path : `/${path}`;
    return base ? `${base}${normalized}` : normalized;
}

async function readJsonResponse<T>(res: Response, label: string): Promise<T> {
    const contentType = res.headers.get('content-type') ?? '';
    if (!contentType.includes('application/json')) {
        const preview = (await res.text()).trim().slice(0, 120);
        throw new Error(
            `${label} returned HTML instead of JSON (HTTP ${res.status}). `
            + 'Ensure the Nest API is running on port 3000 and Next rewrites use API_INTERNAL_URL=http://127.0.0.1:3000. '
            + `Response started with: ${preview || '(empty)'}`,
        );
    }
    return res.json() as Promise<T>;
}
export async function uploadFile(file: File, folder?: string): Promise<UploadResult> {
    if (file.size > MAX_UPLOAD_BYTES) {
        throw new Error('File must be 10 MB or smaller.');
    }
    if (file.type && !ALLOWED_UPLOAD_MIME_TYPES.has(file.type)) {
        throw new Error('Only PDF, JPG, PNG, WEBP, GIF, DOC, or DOCX files are allowed.');
    }
    const formData = new FormData();
    formData.append('file', file);
    if (folder)
        formData.append('folder', folder);
    const token = getToken();
    const res = await trackedFetch(apiFetchUrl('/api/upload'), {
        method: 'POST',
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        body: formData,
        skipTopLoader: true,
    });
    if (!res.ok) {
        const text = await res.text();
        throw nestHttpError(text, res.status, 'Uploading file');
    }
    return res.json() as Promise<UploadResult>;
}
const DASHBOARD_LOAD_LABELS = new Set([
    'Loading jobs',
    'Loading dashboard stats',
]);
type NestHttpErrorOpts = {
    skipAuthRedirect?: boolean;
};
function nestHttpError(body: string, status: number, label: string, options?: NestHttpErrorOpts): Error {
    const trimmed = body.trim();
    let parsedMessage: string | null = null;
    try {
        const j = JSON.parse(trimmed) as {
            message?: string | string[];
        };
        const raw = j.message;
        const m = Array.isArray(raw) ? raw.join(', ') : raw;
        if (m && typeof m === 'string')
            parsedMessage = m;
    }
    catch {
    }
    if (status === 401) {
        if (!options?.skipAuthRedirect)
            handleUnauthorized();
        return new ApiHttpError(parsedMessage || 'Unauthorized', 401);
    }
    const generic500 = status === 500 &&
        (!parsedMessage || /^internal server error$/i.test(parsedMessage.trim()));
    if (generic500) {
        if (DASHBOARD_LOAD_LABELS.has(label)) {
            return new Error('Could not load dashboard (server error). Restart the API after `backend/.env.staging` and `frontend/.env.local` exist, run `npm run db:prepare`, then sign in again so your token matches `JWT_SECRET`.');
        }
        return new Error(`${label} failed (server error). Ensure the API is running, DATABASE_URL is set, migrations are applied, then restart the backend.`);
    }
    if (parsedMessage)
        return new Error(parsedMessage);
    return new Error(trimmed || `${label} failed (${status})`);
}
async function parseAuthApiError(res: Response, label: string): Promise<Error> {
    const text = await res.text();
    if (text.trimStart().startsWith('<')) {
        return new Error(
            `${label} hit an HTML page (HTTP ${res.status}), not the API. `
            + 'Start the Nest backend on port 3000 and set API_INTERNAL_URL=http://127.0.0.1:3000 in frontend/.env.local.',
        );
    }
    return nestHttpError(text, res.status, label);
}
export type AuthMeResponse = {
    id: string;
    email: string;
    role: string;
    avatarUrl: string | null;
    hasSeenHostTour?: boolean;
    hasSeenLocumTour?: boolean;
    status?: string;
    emailVerified?: boolean;
    createdAt?: string;
    updatedAt?: string;
    emailPrefs?: EmailPrefs;
};

export type EmailPrefs = {
    messages: boolean;
    applications: boolean;
    reminders: boolean;
    account: boolean;
};

export const DEFAULT_EMAIL_PREFS: EmailPrefs = {
    messages: true,
    applications: true,
    reminders: true,
    account: true,
};
export const authApi = {
    sendOtp: async (
        email: string,
        role: Role,
        captchaToken?: string,
    ): Promise<void> => {
        const res = await trackedFetch(apiFetchUrl('/api/auth/send-otp'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                email,
                role,
                ...(captchaToken ? { captchaToken } : {}),
            }),
        });
        if (!res.ok) {
            throw await parseAuthApiError(res, 'Send verification code');
        }
    },
    verifyOtp: async (email: string, otp: string, role: Role): Promise<{
        accessToken: string;
        refreshToken: string;
    }> => {
        const res = await trackedFetch(apiFetchUrl('/api/auth/verify-otp'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email, otp, role }),
        });
        if (!res.ok) {
            throw await parseAuthApiError(res, 'Verify code');
        }
        return readJsonResponse<{ accessToken: string; refreshToken: string }>(
            res,
            'Verify code',
        );
    },
    syncFromSupabase: async (
        role: Role,
        supabaseAccessToken: string,
    ): Promise<{
        accessToken: string;
        refreshToken: string;
    }> => {
        const res = await trackedFetch(apiFetchUrl('/api/auth/sync-supabase'), {
            method: 'POST',
            headers: nestHeaders(true, supabaseAccessToken),
            body: JSON.stringify({ role }),
        });
        if (!res.ok) {
            const text = await res.text();
            throw new Error(text || `sync-supabase failed: ${res.status}`);
        }
        return readJsonResponse<{ accessToken: string; refreshToken: string }>(
            res,
            'Sync session',
        );
    },
    getMe: async (): Promise<AuthMeResponse> => {
        const res = await trackedFetch(`${NEST_BASE}/api/auth/me`, {
            cache: 'no-store',
            headers: nestHeaders(false),
        });
        if (!res.ok) {
            const text = await res.text();
            throw new Error(text || `auth/me failed: ${res.status}`);
        }
        return res.json() as Promise<AuthMeResponse>;
    },
    listRoles: async (): Promise<{
        roles: Array<'HOST' | 'LOCUM'>;
        activeRole: 'HOST' | 'LOCUM';
    }> => {
        const res = await trackedFetch(`${NEST_BASE}/api/auth/roles`, {
            cache: 'no-store',
            headers: nestHeaders(false),
        });
        if (!res.ok) {
            const text = await res.text();
            throw new Error(text || `auth/roles failed: ${res.status}`);
        }
        return res.json() as Promise<{
            roles: Array<'HOST' | 'LOCUM'>;
            activeRole: 'HOST' | 'LOCUM';
        }>;
    },
    switchRole: async (
        role: Role | 'HOST' | 'LOCUM',
    ): Promise<{ accessToken: string; refreshToken: string }> => {
        const nestRole =
            role === 'clinic' || role === 'HOST' ? 'HOST' : 'LOCUM';
        const res = await trackedFetch(`${NEST_BASE}/api/auth/switch-role`, {
            method: 'POST',
            headers: nestHeaders(true),
            body: JSON.stringify({ role: nestRole }),
        });
        if (res.status === 404) {
            const err = new Error('needsSignup') as Error & { code?: string };
            err.code = 'needsSignup';
            throw err;
        }
        if (!res.ok) {
            throw await parseAuthApiError(res, 'Switch role');
        }
        return readJsonResponse<{ accessToken: string; refreshToken: string }>(
            res,
            'Switch role',
        );
    },
    updateEmailPrefs: async (
        prefs: Partial<EmailPrefs>,
    ): Promise<EmailPrefs> => {
        const res = await trackedFetch(`${NEST_BASE}/api/auth/me/email-prefs`, {
            method: 'PATCH',
            headers: nestHeaders(true),
            body: JSON.stringify(prefs),
        });
        if (!res.ok) {
            const text = await res.text();
            throw new Error(text || `Could not update email preferences (${res.status})`);
        }
        const data = (await res.json()) as { emailPrefs: EmailPrefs };
        return data.emailPrefs;
    },
    markTourSeen: async (tourKey: 'host' | 'locum'): Promise<void> => {
        const res = await trackedFetch(`${NEST_BASE}/api/auth/me/tour`, {
            method: 'PATCH',
            headers: nestHeaders(true),
            body: JSON.stringify({ tourKey }),
        });
        if (!res.ok) {
            const text = await res.text();
            throw new Error(text || `auth/me/tour failed: ${res.status}`);
        }
    },
    updateAvatar: async (storagePath: string): Promise<void> => {
        const res = await trackedFetch(`${NEST_BASE}/api/auth/me/avatar`, {
            method: 'PATCH',
            headers: nestHeaders(true),
            body: JSON.stringify({ storagePath }),
        });
        if (!res.ok) {
            const text = await res.text();
            throw new Error(text || `Could not save profile photo (${res.status})`);
        }
    },
    clearAvatar: async (): Promise<void> => {
        const res = await trackedFetch(`${NEST_BASE}/api/auth/me/avatar`, {
            method: 'DELETE',
            headers: nestHeaders(true),
        });
        if (!res.ok) {
            const text = await res.text();
            throw new Error(text || `Could not remove profile photo (${res.status})`);
        }
    },
    permanentDeleteAccount: async (): Promise<void> => {
    const res = await trackedFetch(`${NEST_BASE}/api/auth/me/permanent-delete`, {
        method: 'DELETE',
        headers: nestHeaders(false),
    });
    if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(text || `Could not delete account (${res.status})`);
    }
},
    deactivateAccount: async (): Promise<void> => {
        const res = await trackedFetch(`${NEST_BASE}/api/auth/me/deactivate`, {
            method: 'POST',
            headers: nestHeaders(true),
        });
        if (!res.ok) {
            const text = await res.text();
            throw new Error(text || `Could not deactivate account (${res.status})`);
        }
    },
};
export type BrowseJobHostProfile = {
    practiceName: string;
    contactFirstName?: string | null;
    contactLastName?: string | null;
    cpsnsVerificationStatus?: import('@/lib/cpsnsVerify').CpsnsVerificationStatus | null;
    city: string;
    province: string;
    postalCode?: string;
    address: string | null;
    address1: string | null;
    practiceType: string | null;
    emr: string | null;
    numPhysicians?: string | null;
    patientVol?: string | null;
    servicesOffered: string[];
    highlights: string | null;
};
/** One individually chosen day/slot with start/end time (UTC HH:mm strings). */
export type JobShift = {
    id?: string;
    date: string;
    startTime: string | null;
    endTime: string | null;
    shiftType?: string | null;
    slotKind?: 'HALF' | 'FULL' | null;
    hours?: number | null;
    /** True when another locum already accepted this slot. */
    isTaken?: boolean;
};
export type BrowseJob = {
    id: string;
    title: string;
    description: string;
    location: string;
    createdAt: string;
    /** When the job went live (ACTIVE). Prefer over createdAt for “posted X ago”. */
    publishedAt?: string | null;
    applicationsCount: number;
    hostProfile: BrowseJobHostProfile;
    startDate: string | null;
    endDate: string | null;
    /** Individually chosen days (YYYY-MM-DD). Non-empty => specific-dates posting. */
    dates?: string[] | null;
    /** Individually chosen days, each with its own optional start/end time (UTC HH:mm). */
    shifts?: JobShift[] | null;
    /** 'DATES' or 'RANGES' when the posting used individual days / multiple ranges. */
    scheduleType?: string | null;
    /** LEGACY = free times; SLOTS = half/full day with computed end. */
    scheduleModel?: 'LEGACY' | 'SLOTS' | null;
    startTime: string | null;
    endTime: string | null;
    payPerDay: string | number | null;
    requiredCredentials: string[];
    keyResponsibilities: string[];
    minYearsExperience: number | null;
    isRural: boolean;
    accommodationProvided: boolean;
    isDeleted?: boolean;
};
export type PlacementAcceptPreview = {
    proposedDates: string[];
    takenDates: string[];
    remainingDates: string[];
    /** Present for SLOTS postings (prefer these over date lists in UI). */
    proposedShiftIds?: string[];
    takenShiftIds?: string[];
    remainingShiftIds?: string[];
};
export type MyApplication = {
    id: string;
    status: 'APPLIED' | 'SHORTLISTED' | 'CONFIRMED' | 'REJECTED' | 'WITHDRAWN';
    locumResponse: 'ACCEPTED' | 'REJECTED' | null;
    appliedAt: string;
    coverNote?: string | null;
    availabilityKind?: 'FULL' | 'PARTIAL' | null;
    availableDates?: string[] | null;
    requestedShiftIds?: string[] | null;
    shiftClaims?: { shiftId: string }[] | null;
    locumAcceptedAt?: string | null;
    /** Present when host-confirmed and locum has not accepted yet. */
    acceptPreview?: PlacementAcceptPreview | null;
    hostViewedAt?: string | null;
    jobPosting: {
        id: string;
        title: string;
        description: string;
        isDeleted?: boolean;
        status?: string;
        createdAt?: string;
        publishedAt?: string | null;
        startDate: string | null;
        endDate: string | null;
        dates?: string[] | null;
        shifts?: JobShift[] | null;
        scheduleType?: string | null;
        scheduleModel?: 'LEGACY' | 'SLOTS' | null;
        startTime: string | null;
        endTime: string | null;
        payPerDay?: string | number | null;
        requiredCredentials?: string[];
        keyResponsibilities?: string[];
        minYearsExperience?: number | null;
        isRural?: boolean;
        accommodationProvided?: boolean;
        location?: string;
        hostProfile: {
            userId: string;
            practiceName: string;
            contactFirstName?: string | null;
            contactLastName?: string | null;
            cpsnsVerificationStatus?: import('@/lib/cpsnsVerify').CpsnsVerificationStatus | null;
            city: string;
            province: string;
            postalCode?: string | null;
            address?: string | null;
            address1?: string | null;
            practiceType?: string | null;
            emr?: string | null;
            numPhysicians?: string | null;
            patientVol?: string | null;
            servicesOffered?: string[];
            highlights?: string | null;
        };
    };
};
export const landingApi = {
    getRecentHostAvatars: async (): Promise<{
        avatars: string[];
    }> => {
        const res = await trackedFetch(apiFetchUrl('/api/public/recent-host-avatars'), {
            cache: 'no-store',
            headers: nestHeaders(false),
        });
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Loading host avatars');
        }
        return res.json() as Promise<{
            avatars: string[];
        }>;
    },
    requestDemo: async (body: {
        email: string;
        phone: string;
        notes?: string;
    }): Promise<{ id: string }> => {
        const res = await trackedFetch(apiFetchUrl('/api/demo-requests'), {
            method: 'POST',
            headers: nestHeaders(true),
            body: JSON.stringify(body),
        });
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Request demo');
        }
        return readJsonResponse(res, 'Request demo');
    },
};

export type LinkedCpsns = { cpsnsNumber: string | null; verified: boolean };
async function fetchLinkedCpsns(role: 'host' | 'locum'): Promise<LinkedCpsns> {
    const res = await trackedFetch(`${NEST_BASE}/api/${role}/profile/linked-cpsns`, {
        cache: 'no-store',
        headers: nestHeaders(false),
        skipTopLoader: true,
    });
    if (!res.ok) {
        const text = await res.text();
        throw nestHttpError(text, res.status, 'Loading linked CPSNS');
    }
    return res.json() as Promise<LinkedCpsns>;
}
export const locumApi = {
    getLinkedCpsns: () => fetchLinkedCpsns('locum'),
    getProfile: async (): Promise<{
        exists: boolean;
        profile: LocumProfile | null;
    }> => {
        const res = await trackedFetch(`${NEST_BASE}/api/locum/profile`, {
            cache: 'no-store',
            headers: nestHeaders(false),
        });
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Loading profile');
        }
        return res.json() as Promise<{
            exists: boolean;
            profile: LocumProfile | null;
        }>;
    },
    saveProfile: async (data: LocumProfile): Promise<unknown> => {
        const res = await trackedFetch(`${NEST_BASE}/api/locum/profile`, {
            method: 'POST',
            headers: nestHeaders(true),
            body: JSON.stringify(data),
        });
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Saving profile');
        }
        return res.json();
    },
    getBrowseOpportunitiesCount: async (): Promise<{
        count: number;
    }> => {
        const res = await trackedFetch(`${NEST_BASE}/api/locum/jobs/browse-count`, {
            cache: 'no-store',
            headers: nestHeaders(false),
        });
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Loading opportunity count');
        }
        return res.json() as Promise<{
            count: number;
        }>;
    },
    browseJobs: async (params?: PaginationQuery): Promise<PaginatedResult<BrowseJob>> => {
        const res = await trackedFetch(`${NEST_BASE}/api/locum/jobs${buildPaginationQs(params)}`, {
            cache: 'no-store',
            headers: nestHeaders(false),
        });
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Loading jobs');
        }
        return res.json() as Promise<PaginatedResult<BrowseJob>>;
    },
    applyToJob: async (
        jobId: string,
        opts?: {
            coverNote?: string;
            availabilityKind?: 'FULL' | 'PARTIAL';
            availableDates?: string[];
            shiftIds?: string[];
        },
    ): Promise<unknown> => {
        const body: Record<string, unknown> = {};
        if (opts?.coverNote !== undefined && opts.coverNote !== '') body.coverNote = opts.coverNote;
        if (opts?.availabilityKind) body.availabilityKind = opts.availabilityKind;
        if (opts?.availabilityKind === 'PARTIAL') body.availableDates = opts.availableDates ?? [];
        if (opts?.shiftIds && opts.shiftIds.length > 0) body.shiftIds = opts.shiftIds;
        const res = await trackedFetch(`${NEST_BASE}/api/locum/jobs/${encodeURIComponent(jobId)}/apply`, {
            method: 'POST',
            headers: nestHeaders(true),
            body: JSON.stringify(body),
        });
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Applying to job');
        }
        return res.json();
    },
    getDashboardStats: async (): Promise<{
        totalAppliedShifts: number;
        totalAcceptedShifts: number;
        completedShifts: number;
        appliedPosts: number;
        acceptedPosts: number;
        completedPosts: number;
    }> => {
        const res = await trackedFetch(`${NEST_BASE}/api/locum/stats`, {
            cache: 'no-store',
            headers: nestHeaders(false),
        });
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Loading dashboard stats');
        }
        return res.json() as Promise<{
            totalAppliedShifts: number;
            totalAcceptedShifts: number;
            completedShifts: number;
            appliedPosts: number;
            acceptedPosts: number;
            completedPosts: number;
        }>;
    },
    getMyApplications: async (params?: PaginationQuery): Promise<PaginatedResult<MyApplication>> => {
        const res = await trackedFetch(`${NEST_BASE}/api/locum/applications${buildPaginationQs(params)}`, {
            cache: 'no-store',
            headers: nestHeaders(false),
        });
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Loading applications');
        }
        return res.json() as Promise<PaginatedResult<MyApplication>>;
    },
    respondToConfirmedPlacement: async (applicationId: string, response: 'accept' | 'decline'): Promise<{
        success: boolean;
        finalizedDates?: string[];
    }> => {
        const res = await trackedFetch(`${NEST_BASE}/api/locum/applications/${encodeURIComponent(applicationId)}/respond`, {
            method: 'PATCH',
            headers: nestHeaders(true),
            body: JSON.stringify({ response }),
        });
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Updating application');
        }
        return res.json() as Promise<{ success: boolean; finalizedDates?: string[] }>;
    },
    updateApplicationAvailability: async (
        applicationId: string,
        opts: {
            availabilityKind: 'FULL' | 'PARTIAL';
            availableDates?: string[];
            shiftIds?: string[];
        },
    ): Promise<{ success: boolean }> => {
        const body: Record<string, unknown> = {
            availabilityKind: opts.availabilityKind,
        };
        if (opts.availabilityKind === 'PARTIAL') {
            body.availableDates = opts.availableDates ?? [];
        }
        if (opts.shiftIds && opts.shiftIds.length > 0) body.shiftIds = opts.shiftIds;
        const res = await trackedFetch(
            `${NEST_BASE}/api/locum/applications/${encodeURIComponent(applicationId)}/availability`,
            {
                method: 'PATCH',
                headers: nestHeaders(true),
                body: JSON.stringify(body),
            },
        );
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Updating availability');
        }
        return res.json() as Promise<{ success: boolean }>;
    },
    withdrawApplication: async (
        applicationId: string,
    ): Promise<{ success: boolean; reopened?: boolean }> => {
        const res = await trackedFetch(
            `${NEST_BASE}/api/locum/applications/${encodeURIComponent(applicationId)}/withdraw`,
            {
                method: 'PATCH',
                headers: nestHeaders(true),
            },
        );
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Withdrawing application');
        }
        return res.json() as Promise<{ success: boolean; reopened?: boolean }>;
    },
    getMatchFeePolicy: async (): Promise<MatchFeePolicyResponse> => {
        const res = await trackedFetch(`${NEST_BASE}/api/locum/match-fees/policy`, {
            cache: 'no-store',
            headers: nestHeaders(false),
        });
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Loading match fee policy');
        }
        return res.json() as Promise<MatchFeePolicyResponse>;
    },
    getClinicReview: async (
        applicationId: string,
        accessToken?: string,
    ): Promise<ClinicReviewPayload> => {
        const token = accessToken?.trim();
        const url = token
            ? `${NEST_BASE}/api/public/clinic-review/${encodeURIComponent(applicationId)}?token=${encodeURIComponent(token)}`
            : `${NEST_BASE}/api/locum/clinic-review/${encodeURIComponent(applicationId)}`;
        const res = await trackedFetch(url, {
            cache: 'no-store',
            headers: nestHeaders(false),
        });
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Loading clinic review', {
                skipAuthRedirect: Boolean(token),
            });
        }
        return res.json() as Promise<ClinicReviewPayload>;
    },
    submitClinicReview: async (
        applicationId: string,
        body: ClinicReviewSubmitBody,
        accessToken?: string,
    ): Promise<ClinicReviewPayload> => {
        const token = accessToken?.trim();
        const url = token
            ? `${NEST_BASE}/api/public/clinic-review/${encodeURIComponent(applicationId)}?token=${encodeURIComponent(token)}`
            : `${NEST_BASE}/api/locum/clinic-review/${encodeURIComponent(applicationId)}`;
        const res = await trackedFetch(url, {
            method: 'POST',
            headers: nestHeaders(true),
            body: JSON.stringify(body),
        });
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Submitting clinic review', {
                skipAuthRedirect: Boolean(token),
            });
        }
        return res.json() as Promise<ClinicReviewPayload>;
    },
};

export type ClinicReviewRating = 'EXCELLENT' | 'GOOD' | 'FAIR' | 'POOR' | 'NA';
export type ClinicReviewWorkAgain = 'YES' | 'MAYBE' | 'NO';

export type ClinicReviewSubmitBody = {
    organization: ClinicReviewRating;
    facilities: ClinicReviewRating;
    staffSupport: ClinicReviewRating;
    postingAccuracy: ClinicReviewRating;
    workAgain: ClinicReviewWorkAgain;
    comments?: string;
};

export type ClinicReviewPayload = {
    applicationId: string;
    status: 'PENDING' | 'SUBMITTED';
    submittedAt: string | null;
    clinicName: string;
    jobTitle: string;
    coverageLabel: string;
    answers: ClinicReviewSubmitBody | null;
};
export type PostingStatus = 'DRAFT' | 'ACTIVE' | 'SCHEDULED' | 'ONGOING' | 'COMPLETED' | 'EXPIRED';
export type Job = {
    id: string;
    title: string;
    description: string;
    status: PostingStatus;
    isDeleted?: boolean;
    applicationsCount: number;
    hasAcceptedLocum?: boolean;
    /** Slots (SLOTS postings) or days covered by accepted locums; null without a discrete schedule. */
    slotCoverage?: { filled: number; total: number; unit: 'slot' | 'day' } | null;
    startDate?: string | null;
    endDate?: string | null;
    /** Individually chosen days (YYYY-MM-DD). Non-empty => specific-dates posting. */
    dates?: string[] | null;
    /** Individually chosen days, each with its own optional start/end time (UTC HH:mm). */
    shifts?: JobShift[] | null;
    scheduleType?: string | null;
    payPerDay?: string | number | null;
    location?: string;
    keyResponsibilities?: string[];
    isRural?: boolean;
    accommodationProvided?: boolean;
    expiresAt?: string | null;
    [key: string]: unknown;
};
function normalizePostingStatus(value: unknown): PostingStatus {
    const s = String(value ?? 'DRAFT').toUpperCase();
    if (s === 'ACTIVE' || s === 'SCHEDULED' || s === 'ONGOING' || s === 'COMPLETED' || s === 'EXPIRED')
        return s;
    return 'DRAFT';
}
export function normalizeHostJob(raw: unknown): Job {
    const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const count = r.applicationsCount ?? (r._count as {
        applications?: number;
    } | undefined)?.applications;
    return {
        ...r,
        id: String(r.id ?? ''),
        title: String(r.title ?? ''),
        description: String(r.description ?? ''),
        status: normalizePostingStatus(r.status),
        applicationsCount: typeof count === 'number' ? count : Number(count ?? 0),
        hasAcceptedLocum: r.hasAcceptedLocum === true,
        payPerDay: r.payPerDay != null ? Number(r.payPerDay) : null,
    } as Job;
}
export function isActiveJob(job: Job): boolean {
    return job.status === 'ACTIVE' || job.status === 'ONGOING';
}
export function isDraftJob(job: Job): boolean {
    return job.status === 'DRAFT';
}
export type LocumDocumentSnippet = {
    id: string;
    documentType: string;
    storageUrl: string;
    fileName: string;
};
export type ApplicationRecord = {
    id: string;
    status: 'APPLIED' | 'SHORTLISTED' | 'CONFIRMED' | 'REJECTED' | 'WITHDRAWN';
    locumResponse: 'ACCEPTED' | 'REJECTED' | null;
    coverNote?: string | null;
    /** 'FULL' = available for the whole schedule; 'PARTIAL' = only availableDates. */
    availabilityKind?: 'FULL' | 'PARTIAL' | null;
    availableDates?: string[] | null;
    requestedShiftIds?: string[] | null;
    shiftClaims?: { shiftId: string }[] | null;
    hostViewedAt?: string | null;
    locumProfile: {
        id: string;
        userId: string;
        firstName: string | null;
        lastName: string | null;
        cpsnsId: string;
        specialty: string;
        summary: string | null;
        yearsOfExperience: number | null;
        documents: LocumDocumentSnippet[];
        user: {
            email: string;
        };
    };
};
/** Host-edited MSI GP Locum Application values for one accepted match. */
export type GpLocumApplicationFields = {
    locumName: string;
    locumCpsns: string;
    locumMsiProviderNumber: string;
    locumMailingAddress: string;
    locumPracticeAddress: string;
    locumPhone: string;
    locumFax: string;
    locumEmail: string;
    preferredPayment: 'guaranteed_daily' | 'fee_for_service' | '';
    hostName: string;
    hostMsiProviderNumber: string;
    hostPracticeAddress: string;
    hostPhone: string;
    hostFax: string;
    hostEmail: string;
    overheadPayee: string;
    primaryRemuneration: 'fee_for_service' | 'contract' | 'other' | '';
    primaryRemunerationOther: string;
    datesWorked: string;
    serviceType: 'office' | 'nursing_home';
    claimsSubmitter: string;
    submitterId: string;
    billingEmail: string;
    billingPhone: string;
    previouslyProvided: 'yes' | 'no' | '';
    additionalInformation: string;
    hostSignatureDate: string;
};
export type DashboardStats = {
    totalJobsPosted: number;
    activeJobs: number;
    completedJobs: number;
    applications: number;
    comparisons: {
        totalJobsPosted: {
            change: number;
            direction: 'up' | 'down';
            period: string;
        };
        activeJobs: {
            change: number;
            direction: 'up' | 'down';
            period: string;
        };
        completedJobs: {
            change: number;
            direction: 'up' | 'down';
            period: string;
        };
        applications: {
            change: number;
            direction: 'up' | 'down';
            period: string;
        };
    };
};
export interface CreateJobPayload {
    title: string;
    description?: string;
    location?: string;
    expiresAt?: string;
    servicesRequired?: string[];
    amenities?: string[];
    isRural?: boolean;
    accommodationProvided?: boolean;
    practiceType?: string;
    numPhysicians?: string;
    emr?: string;
    patientVol?: string;
    clinicDesc?: string;
    keyResponsibilities?: string[];
    startDate?: string;
    endDate?: string;
    /** Individually chosen days (YYYY-MM-DD). When set, replaces the start/end range. */
    dates?: string[];
    /** Individually chosen days, each with start time + optional end (LEGACY) or slotKind (SLOTS). */
    shifts?: {
        date: string;
        startTime?: string;
        endTime?: string;
        slotKind?: 'HALF' | 'FULL';
    }[];
    /** 'DATES' (individual days) or 'RANGES' (multiple date ranges). */
    scheduleType?: 'DATES' | 'RANGES';
    startTime?: string;
    endTime?: string;
    payPerDay?: number;
    minYearsExperience?: number;
    travelRequired?: boolean;
    scheduleFlexible?: boolean;
    requiredCredentials?: string[];
    status?: 'ACTIVE' | 'DRAFT';
    /** When true, always persists as DRAFT (draft locum shift), even if host is CPSNS-verified. */
    saveAsDraft?: boolean;
}
function mapRawToHostProfile(raw: Record<string, unknown>): HostProfile {
    return {
        clinicName: String(raw.clinicName ?? raw.practiceName ?? ''),
        contactFirstName: String(raw.contactFirstName ?? ''),
        contactLastName: String(raw.contactLastName ?? ''),
        cpsnsNumber: String(raw.cpsnsNumber ?? ''),
        msiProviderNumber: String(raw.msiProviderNumber ?? ''),
        cpsnsVerificationStatus: raw.cpsnsVerificationStatus as HostProfile['cpsnsVerificationStatus'],
        rejectionReason: (raw.rejectionReason as string | null | undefined) ?? null,
        rejectedAt: (raw.rejectedAt as string | null | undefined) ?? null,
        accountStatus: raw.accountStatus as HostProfile['accountStatus'],
        suspensionNote: (raw.suspensionNote as string | null | undefined) ?? null,
        suspendedAt: (raw.suspendedAt as string | null | undefined) ?? null,
        speciality: String(raw.speciality ?? ''),
        licenseFile: (raw.licenseFile as string | null | undefined) ?? null,
        licenseOriginalName: (raw.licenseOriginalName as string | null | undefined) ?? null,
        address1: String(raw.address1 ?? ''),
        address2: String(raw.address2 ?? ''),
        postalCode: String(raw.postalCode ?? ''),
        city: String(raw.city ?? ''),
        province: String(raw.province ?? ''),
        phone: String(raw.phone ?? ''),
        fax: String(raw.fax ?? ''),
        overheadPayee: String(raw.overheadPayee ?? ''),
        amenities: Array.isArray(raw.servicesOffered)
            ? (raw.servicesOffered as string[])
            : Array.isArray(raw.amenities)
                ? (raw.amenities as string[])
                : [],
        accommodationProvided: Boolean(raw.accommodationProvided),
        practiceType: String(raw.practiceType ?? ''),
        numPhysicians: String(raw.numPhysicians ?? ''),
        emr: String(raw.emr ?? ''),
        patientVol: String(raw.patientVol ?? ''),
        clinicDesc: String(raw.clinicDesc ?? raw.highlights ?? '').slice(0, 1000),
    };
}
function parseHostProfileResponse(data: unknown): HostProfile | null {
    if (data == null || typeof data !== 'object')
        return null;
    const wrapped = data as { exists?: boolean; profile?: unknown };
    if (wrapped.exists === false)
        return null;
    const raw = ((wrapped.profile ?? data) as Record<string, unknown>);
    return mapRawToHostProfile(raw);
}
export const hostApi = {
    getLinkedCpsns: () => fetchLinkedCpsns('host'),
    getProfile: async (): Promise<HostProfile | null> => {
        const res = await trackedFetch(`${NEST_BASE}/api/host/profile`, {
            cache: 'no-store',
            headers: nestHeaders(false),
        });
        if (res.status === 404)
            return null;
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Loading host profile');
        }
        const data = await res.json();
        return parseHostProfileResponse(data);
    },
    saveProfile: async (data: HostProfile): Promise<HostProfile> => {
        const res = await trackedFetch(`${NEST_BASE}/api/host/profile`, {
            method: 'POST',
            headers: nestHeaders(true),
            body: JSON.stringify(data),
        });
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Saving host profile');
        }
        const resData = await res.json();
        const saved = parseHostProfileResponse(resData);
        if (!saved)
            throw new Error('Saving host profile failed: empty response');
        return saved;
    },
    createJob: async (body: CreateJobPayload): Promise<{
        success: boolean;
        job: Job;
    }> => {
        let res: Response;
        try {
            res = await trackedFetch(`${NEST_BASE}/api/host/jobs`, {
                method: 'POST',
                headers: nestHeaders(true),
                body: JSON.stringify(body),
            });
        }
        catch (err) {
            throw networkFetchError('Creating job', err);
        }
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Creating job');
        }
        const data = await res.json() as {
            success?: boolean;
            job?: unknown;
        };
        if (!data.job)
            throw new Error('Creating job failed: empty response');
        return { success: data.success ?? true, job: normalizeHostJob(data.job) };
    },
    getJobs: async (opts?: PaginationQuery & { deleted?: boolean }): Promise<PaginatedResult<Job>> => {
        let res: Response;
        const qs = buildPaginationQs({
            ...opts,
            ...(opts?.deleted ? { deleted: 'true' } : {}),
        });
        try {
            res = await trackedFetch(`${NEST_BASE}/api/host/jobs${qs}`, {
                cache: 'no-store',
                headers: nestHeaders(false),
            });
        }
        catch (err) {
            throw networkFetchError('Loading jobs', err);
        }
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Loading jobs');
        }
        const data = await res.json() as PaginatedResult<unknown>;
        return {
            items: (data.items ?? []).map((j) => normalizeHostJob(j)),
            nextCursor: data.nextCursor ?? null,
            hasNextPage: data.hasNextPage ?? false,
            total: data.total,
        };
    },
    getJob: async (jobId: string): Promise<{
        job: Job;
    }> => {
        let res: Response;
        try {
            res = await trackedFetch(`${NEST_BASE}/api/host/jobs/${encodeURIComponent(jobId)}`, {
                cache: 'no-store',
                headers: nestHeaders(false),
                // Polled on applicants/posting — do not flash the top loader.
                skipTopLoader: true,
            });
        }
        catch (err) {
            throw networkFetchError('Loading job', err);
        }
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Loading job', {
                skipAuthRedirect: true,
            });
        }
        return res.json() as Promise<{
            job: Job;
        }>;
    },
    updateJob: async (jobId: string, body: Partial<CreateJobPayload>): Promise<unknown> => {
        let res: Response;
        try {
            res = await trackedFetch(`${NEST_BASE}/api/host/jobs/${encodeURIComponent(jobId)}`, {
                method: 'PATCH',
                headers: nestHeaders(true),
                body: JSON.stringify(body),
            });
        }
        catch (err) {
            throw networkFetchError('Updating job', err);
        }
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Updating job');
        }
        return res.json();
    },
    deleteJob: async (jobId: string): Promise<void> => {
        let res: Response;
        try {
            res = await trackedFetch(`${NEST_BASE}/api/host/jobs/${encodeURIComponent(jobId)}`, {
                method: 'DELETE',
                headers: nestHeaders(false),
            });
        }
        catch (err) {
            throw networkFetchError('Deleting job', err);
        }
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Deleting job');
        }
    },
    getDashboardStats: async (): Promise<DashboardStats> => {
        let res: Response;
        try {
            res = await trackedFetch(`${NEST_BASE}/api/host/stats`, {
                cache: 'no-store',
                headers: nestHeaders(false),
            });
        }
        catch (err) {
            throw networkFetchError('Loading dashboard stats', err);
        }
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Loading dashboard stats');
        }
        return res.json() as Promise<DashboardStats>;
    },
    getApplications: async (jobId: string, params?: PaginationQuery): Promise<PaginatedResult<ApplicationRecord>> => {
        let res: Response;
        try {
            res = await trackedFetch(
                `${NEST_BASE}/api/host/jobs/${encodeURIComponent(jobId)}/applications${buildPaginationQs(params)}`,
                {
                    cache: 'no-store',
                    headers: nestHeaders(false),
                    // Polled every few seconds on applicants — silent background fetch.
                    skipTopLoader: true,
                },
            );
        }
        catch (err) {
            throw networkFetchError('Loading applications', err);
        }
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Loading applications', {
                skipAuthRedirect: true,
            });
        }
        return res.json() as Promise<PaginatedResult<ApplicationRecord>>;
    },
    updateApplication: async (jobId: string, appId: string, status: 'SHORTLISTED' | 'REJECTED' | 'CONFIRMED'): Promise<unknown> => {
        const res = await trackedFetch(`${NEST_BASE}/api/host/jobs/${encodeURIComponent(jobId)}/applications/${encodeURIComponent(appId)}`, {
            method: 'PATCH',
            headers: nestHeaders(true),
            body: JSON.stringify({ status }),
        });
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Updating application');
        }
        return res.json();
    },
    markApplicationViewed: async (jobId: string, appId: string): Promise<{
        hostViewedAt: string;
    }> => {
        const res = await trackedFetch(`${NEST_BASE}/api/host/jobs/${encodeURIComponent(jobId)}/applications/${encodeURIComponent(appId)}/view`, {
            method: 'POST',
            headers: nestHeaders(true),
            skipTopLoader: true,
        });
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Marking application viewed');
        }
        return res.json() as Promise<{
            hostViewedAt: string;
        }>;
    },
    reopenJob: async (jobId: string, payload: {
        startDate?: string;
        endDate?: string;
    }): Promise<unknown> => {
        const res = await trackedFetch(`${NEST_BASE}/api/host/jobs/${encodeURIComponent(jobId)}/reopen`, {
            method: 'POST',
            headers: nestHeaders(true),
            body: JSON.stringify(payload),
        });
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Reopening job');
        }
        return res.json();
    },
    getMatchFeePolicy: async (): Promise<MatchFeePolicyResponse> => {
        const res = await trackedFetch(`${NEST_BASE}/api/host/match-fees/policy`, {
            cache: 'no-store',
            headers: nestHeaders(false),
        });
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Loading match fee policy');
        }
        return res.json() as Promise<MatchFeePolicyResponse>;
    },
    getMatchFeeDueCount: async (): Promise<{ dueCount: number; overdueCount: number }> => {
        const res = await trackedFetch(`${NEST_BASE}/api/host/match-fees/due-count`, {
            cache: 'no-store',
            headers: nestHeaders(false),
            skipTopLoader: true,
        });
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Loading match fee count');
        }
        return res.json() as Promise<{ dueCount: number; overdueCount: number }>;
    },
    listMatchFees: async (params?: PaginationQuery & { jobPostingId?: string }): Promise<PaginatedResult<MatchFeeInvoice>> => {
        const res = await trackedFetch(`${NEST_BASE}/api/host/match-fees${buildPaginationQs(params)}`, {
            cache: 'no-store',
            headers: nestHeaders(false),
            skipTopLoader: true,
        });
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Loading match fees', {
                skipAuthRedirect: true,
            });
        }
        return res.json() as Promise<PaginatedResult<MatchFeeInvoice>>;
    },
    syncMatchFeePayment: async (invoiceId: string): Promise<MatchFeeInvoice> => {
        const res = await trackedFetch(`${NEST_BASE}/api/host/match-fees/${encodeURIComponent(invoiceId)}/sync-payment`, {
            method: 'POST',
            headers: nestHeaders(true),
        });
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Confirming payment');
        }
        return res.json() as Promise<MatchFeeInvoice>;
    },
    payMatchFeeStripe: async (invoiceId: string): Promise<{ success: boolean; url: string }> => {
        const res = await trackedFetch(`${NEST_BASE}/api/host/match-fees/${encodeURIComponent(invoiceId)}/pay-stripe`, {
            method: 'POST',
            headers: nestHeaders(true),
        });
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Starting Stripe checkout');
        }
        return res.json() as Promise<{ success: boolean; url: string }>;
    },
    /** One-click email pay link: authorizes via the per-invoice token, no sign-in needed. */
    payMatchFeeStripeByToken: async (
        invoiceId: string,
        token: string,
    ): Promise<{ success: boolean; url: string }> => {
        const res = await trackedFetch(
            `${NEST_BASE}/api/public/match-fees/${encodeURIComponent(invoiceId)}/pay-stripe?token=${encodeURIComponent(token)}`,
            { method: 'POST', headers: nestHeaders(true) },
        );
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Starting Stripe checkout');
        }
        return res.json() as Promise<{ success: boolean; url: string }>;
    },
    downloadMatchFeeReceipt: async (invoiceId: string): Promise<void> => {
        const res = await trackedFetch(
            `${NEST_BASE}/api/host/match-fees/${encodeURIComponent(invoiceId)}/receipt.pdf`,
            { headers: nestHeaders(false) },
        );
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Downloading receipt');
        }
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `locumlink-match-fee-${invoiceId.slice(-8)}.pdf`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
    },
    cancelAcceptedMatch: async (applicationId: string, reason?: string): Promise<{ success: boolean }> => {
        const res = await trackedFetch(`${NEST_BASE}/api/host/applications/${encodeURIComponent(applicationId)}/cancel-match`, {
            method: 'POST',
            headers: nestHeaders(true),
            body: JSON.stringify({ reason }),
        });
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Cancelling match');
        }
        return res.json() as Promise<{ success: boolean }>;
    },
    downloadGpLocumApplication: async (applicationId: string, locumLabel?: string): Promise<void> => {
        const res = await trackedFetch(
            `${NEST_BASE}/api/host/applications/${encodeURIComponent(applicationId)}/gp-locum-application.pdf`,
            { headers: nestHeaders(false) },
        );
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Downloading GP locum application');
        }
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        const safe = (locumLabel ?? 'locum').replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 40);
        a.download = `gp-locum-application-${safe}-${applicationId.slice(-8)}.pdf`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
    },
    getGpLocumApplication: async (
        applicationId: string,
    ): Promise<{
        fields: GpLocumApplicationFields;
        savedAt: string | null;
        locumLabel: string;
        filename: string;
    }> => {
        const res = await trackedFetch(
            `${NEST_BASE}/api/host/applications/${encodeURIComponent(applicationId)}/gp-locum-application`,
            { headers: nestHeaders(false) },
        );
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Loading GP locum application');
        }
        return res.json();
    },
    saveGpLocumApplication: async (
        applicationId: string,
        fields: Partial<GpLocumApplicationFields>,
    ): Promise<{ fields: GpLocumApplicationFields; savedAt: string }> => {
        const res = await trackedFetch(
            `${NEST_BASE}/api/host/applications/${encodeURIComponent(applicationId)}/gp-locum-application`,
            {
                method: 'PATCH',
                headers: nestHeaders(true),
                body: JSON.stringify(fields),
            },
        );
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Saving GP locum application');
        }
        return res.json();
    },
    createSupportTicket: async (params: {
        jobPostingId: string;
        message: string;
        matchFeeInvoiceId: string;
    }): Promise<{ success: boolean; ticket: { id: string } }> => {
        const res = await trackedFetch(`${NEST_BASE}/api/host/support-tickets`, {
            method: 'POST',
            headers: nestHeaders(true),
            body: JSON.stringify(params),
        });
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Submitting ticket');
        }
        return res.json() as Promise<{ success: boolean; ticket: { id: string } }>;
    },
    getPlacementFeedback: async (
        applicationId: string,
        accessToken?: string,
    ): Promise<PlacementFeedbackPayload> => {
        const token = accessToken?.trim();
        const url = token
            ? `${NEST_BASE}/api/public/placement-feedback/${encodeURIComponent(applicationId)}?token=${encodeURIComponent(token)}`
            : `${NEST_BASE}/api/host/placement-feedback/${encodeURIComponent(applicationId)}`;
        const res = await trackedFetch(url, {
            cache: 'no-store',
            headers: nestHeaders(false),
        });
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Loading placement feedback', {
                skipAuthRedirect: Boolean(token),
            });
        }
        return res.json() as Promise<PlacementFeedbackPayload>;
    },
    submitPlacementFeedback: async (
        applicationId: string,
        body: PlacementFeedbackSubmitBody,
        accessToken?: string,
    ): Promise<PlacementFeedbackPayload> => {
        const token = accessToken?.trim();
        const url = token
            ? `${NEST_BASE}/api/public/placement-feedback/${encodeURIComponent(applicationId)}?token=${encodeURIComponent(token)}`
            : `${NEST_BASE}/api/host/placement-feedback/${encodeURIComponent(applicationId)}`;
        const res = await trackedFetch(url, {
            method: 'POST',
            headers: nestHeaders(true),
            body: JSON.stringify(body),
        });
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Submitting placement feedback', {
                skipAuthRedirect: Boolean(token),
            });
        }
        return res.json() as Promise<PlacementFeedbackPayload>;
    },
};

export type PlacementFeedbackRating = 'MET' | 'SOME' | 'SIGNIFICANT' | 'UNABLE';
export type PlacementFeedbackBookAgain = 'YES' | 'MAYBE' | 'NO';
export type PlacementFeedbackBasedOn = 'DIRECT' | 'STAFF' | 'BOTH';

export type PlacementFeedbackSubmitBody = {
    professionalism: PlacementFeedbackRating;
    communication: PlacementFeedbackRating;
    reliability: PlacementFeedbackRating;
    documentation: PlacementFeedbackRating;
    bookAgain: PlacementFeedbackBookAgain;
    basedOn: PlacementFeedbackBasedOn;
    comments?: string;
};

export type PlacementFeedbackPayload = {
    applicationId: string;
    status: 'PENDING' | 'SUBMITTED';
    submittedAt: string | null;
    locumName: string;
    clinicName: string;
    jobTitle: string;
    coverageLabel: string;
    answers: PlacementFeedbackSubmitBody | null;
};
export type MatchFeeInvoiceStatus =
    | 'PENDING'
    | 'PAID'
    | 'OVERDUE'
    | 'CANCELLED'
    | 'REFUNDED'
    | 'CREDITED'
    | 'PENDING_REPLACEMENT';
export type MatchFeeInvoice = {
    id: string;
    applicationId: string;
    /** PRIMARY at accept; TIER_TOP_UP = half→full delta after placement. */
    kind?: 'PRIMARY' | 'TIER_TOP_UP';
    jobPostingId: string;
    /** Match fee before HST. */
    amountCents: number;
    taxRateBps: number;
    taxCents: number;
    /** What the host pays, including HST. */
    totalCents: number;
    currency: string;
    status: MatchFeeInvoiceStatus;
    /** Cancellation qualified for a refund; LocumLink has not approved it yet. */
    refundPendingReview: boolean;
    /** Card refund submitted to Stripe and not yet succeeded. */
    stripeRefundProcessing?: boolean;
    /** Paid fee kept after host late cancel (within 14 days of start). */
    feeRetained?: boolean;
    dueAt: string;
    paidAt: string | null;
    cancelledAt: string | null;
    cancelledBy: string | null;
    cancellationReason: string | null;
    refundResolution: string;
    replacementStatus: string;
    escalatedAt: string | null;
    createdAt: string;
    jobTitle: string;
    postingLocation: string | null;
    postingScheduleLabel: string | null;
    /** Posting ended / COMPLETED — host may raise a support ticket. */
    postingCompleted?: boolean;
    /** Existing host ticket for this invoice (at most one). */
    supportTicket?: { id: string; status: string } | null;
    refundedCents?: number;
    /** Original confirmed locum this invoice was created for. */
    locumName: string;
    /** Locum who accepted as replacement (when applicable). */
    replacedByLocumName?: string | null;
    replacementApplicationId?: string | null;
    daysUntilStart: number | null;
    events: MatchFeeInvoiceEvent[];
};
export type MatchFeeInvoiceEvent = {
    id: string;
    eventType: string;
    label: string;
    detail: string | null;
    actor: string;
    occurredAt: string;
};
export type MatchFeePolicyResponse = {
    role: 'HOST' | 'LOCUM';
    emphasis: string;
    locumFee: string;
    hostPostingFee: string;
    matchFeeAmountCad: number;
    matchFeeHalfCad?: number;
    matchFeeFullCad?: number;
    matchFeeDescription: string;
    matchFeePoints?: string[];
    perPostFeeRule?: string;
    perLocumFeeRule?: string;
    dueRule: string;
    clinicalPayNote: string;
    cancellationRules: Array<{ id: string; summary: string }>;
    paymentMethods?: { enabled: boolean };
};
export type ConversationPartner = {
    id: string;
    email: string;
    role: string;
    locumProfile: {
        firstName: string | null;
        lastName: string | null;
    } | null;
    hostProfile: {
        contactFirstName: string | null;
        contactLastName: string | null;
        practiceName: string;
    } | null;
};
export type BlockStatus = {
    blockedByMe: boolean;
    blockedByPartner: boolean;
    isMessagingBlocked: boolean;
};
export type MessagingPermission = {
    canSend: boolean;
    reason: string | null;
};
export type BlockedUser = {
    userId: string;
    blockedAt: string;
    user: ConversationPartner;
};
export type ReportReason = 'HARASSMENT' | 'SPAM' | 'INAPPROPRIATE_CONTENT' | 'FRAUD' | 'OTHER';
export type Conversation = {
    partnerId: string;
    partner: ConversationPartner;
    lastMessage: {
        id: string;
        body: string;
        sentAt: string;
        senderId: string;
        deletedAt: string | null;
        jobPosting: {
            id: string;
            title: string;
        } | null;
    };
    unreadCount: number;
    blockStatus?: BlockStatus;
};
export type ThreadMessage = {
    id: string;
    body: string;
    sentAt: string;
    readAt: string | null;
    editedAt: string | null;
    deletedAt: string | null;
    senderId: string;
    sender: ConversationPartner;
    attachments?: {
        id: string;
        storagePath: string;
        fileName: string;
        mimeType: string;
        size: number;
        signedUrl?: string;
        createdAt: string;
    }[];
};
export type ThreadPartner = ConversationPartner & {
    locumProfile: {
        firstName: string | null;
        lastName: string | null;
        specializationText: string | null;
        specialty: string;
        city: string | null;
        province: string | null;
    } | null;
    hostProfile: {
        contactFirstName: string | null;
        contactLastName: string | null;
        practiceName: string;
        city: string | null;
        province: string | null;
    } | null;
};
export const messageApi = {
    getConversations: async (opts?: {
        skipTopLoader?: boolean;
        q?: string;
    }): Promise<{
        conversations: Conversation[];
    }> => {
        const q = opts?.q?.trim();
        const qs = q ? `?${new URLSearchParams({ q }).toString()}` : '';
        const res = await trackedFetch(`${NEST_BASE}/api/messages/conversations${qs}`, {
            cache: 'no-store',
            headers: nestHeaders(false),
            skipTopLoader: opts?.skipTopLoader ?? false,
        });
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Loading conversations');
        }
        return res.json() as Promise<{
            conversations: Conversation[];
        }>;
    },
    getThread: async (partnerId: string, opts?: PaginationQuery & {
        skipTopLoader?: boolean;
        /** ISO timestamp — poll only messages newer than this (lighter on RAM/CPU). */
        since?: string;
    }): Promise<PaginatedResult<ThreadMessage> & {
        partner: ThreadPartner | null;
        blockStatus?: BlockStatus;
        messagingPermission?: MessagingPermission;
    }> => {
        const sp = new URLSearchParams();
        if (opts?.since)
            sp.set('since', opts.since);
        if (opts?.cursor)
            sp.set('cursor', opts.cursor);
        if (opts?.limit != null)
            sp.set('limit', String(opts.limit));
        if (opts?.direction)
            sp.set('direction', opts.direction);
        const qs = sp.toString() ? `?${sp.toString()}` : '';
        const res = await trackedFetch(`${NEST_BASE}/api/messages/thread/${encodeURIComponent(partnerId)}${qs}`, {
            cache: 'no-store',
            headers: nestHeaders(false),
            skipTopLoader: opts?.skipTopLoader ?? false,
        });
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Loading thread');
        }
        return res.json() as Promise<PaginatedResult<ThreadMessage> & {
            partner: ThreadPartner | null;
            blockStatus?: BlockStatus;
            messagingPermission?: MessagingPermission;
        }>;
    },
    sendMessage: async (recipientId: string, body: string, jobPostingId?: string, attachments?: {
        storagePath: string;
        fileName: string;
        mimeType: string;
        size: number;
    }[]): Promise<{
        message: ThreadMessage;
    }> => {
        const res = await trackedFetch(`${NEST_BASE}/api/messages`, {
            method: 'POST',
            headers: nestHeaders(true),
            skipTopLoader: true,
            body: JSON.stringify({
                recipientId,
                body,
                ...(jobPostingId ? { jobPostingId } : {}),
                ...(attachments?.length ? { attachments } : {}),
            }),
        });
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Sending message');
        }
        return res.json() as Promise<{
            message: ThreadMessage;
        }>;
    },
    editMessage: async (messageId: string, body: string): Promise<{
        message: ThreadMessage;
    }> => {
        const res = await trackedFetch(`${NEST_BASE}/api/messages/${encodeURIComponent(messageId)}`, {
            method: 'PATCH',
            headers: nestHeaders(true),
            skipTopLoader: true,
            body: JSON.stringify({ body }),
        });
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Editing message');
        }
        return res.json() as Promise<{
            message: ThreadMessage;
        }>;
    },
    deleteMessage: async (messageId: string): Promise<{
        message: ThreadMessage;
    }> => {
        const res = await trackedFetch(`${NEST_BASE}/api/messages/${encodeURIComponent(messageId)}`, {
            method: 'DELETE',
            headers: nestHeaders(false),
            skipTopLoader: true,
        });
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Deleting message');
        }
        return res.json() as Promise<{
            message: ThreadMessage;
        }>;
    },
    blockUser: async (userId: string): Promise<{ ok: true }> => {
        const res = await trackedFetch(`${NEST_BASE}/api/messages/blocks`, {
            method: 'POST',
            headers: nestHeaders(true),
            skipTopLoader: true,
            body: JSON.stringify({ userId }),
        });
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Blocking user');
        }
        return res.json() as Promise<{ ok: true }>;
    },
    reportUser: async (
        userId: string,
        reason: ReportReason,
        details?: string,
        opts?: { block?: boolean },
    ): Promise<{ ok: true; reportId: string; blocked: boolean }> => {
        const res = await trackedFetch(`${NEST_BASE}/api/messages/reports`, {
            method: 'POST',
            headers: nestHeaders(true),
            skipTopLoader: true,
            body: JSON.stringify({
                userId,
                reason,
                ...(details?.trim() ? { details: details.trim() } : {}),
                ...(opts?.block ? { block: true } : {}),
            }),
        });
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, opts?.block ? 'Blocking and reporting user' : 'Reporting user');
        }
        return res.json() as Promise<{ ok: true; reportId: string; blocked: boolean }>;
    },
    unblockUser: async (userId: string): Promise<{ ok: true }> => {
        const res = await trackedFetch(`${NEST_BASE}/api/messages/blocks/${encodeURIComponent(userId)}`, {
            method: 'DELETE',
            headers: nestHeaders(false),
            skipTopLoader: true,
        });
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Unblocking user');
        }
        return res.json() as Promise<{ ok: true }>;
    },
    getBlockedUsers: async (opts?: { skipTopLoader?: boolean }): Promise<{
        blockedUsers: BlockedUser[];
    }> => {
        const res = await trackedFetch(`${NEST_BASE}/api/messages/blocks`, {
            cache: 'no-store',
            headers: nestHeaders(false),
            skipTopLoader: opts?.skipTopLoader ?? false,
        });
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Loading blocked users');
        }
        return res.json() as Promise<{ blockedUsers: BlockedUser[] }>;
    },
};
export type NotificationPriority = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'NORMAL' | 'LOW';

export type NotificationItem = {
    id: string;
    type: 'message' | 'application' | 'shortlisted' | 'reminder' | 'account' | 'cancellation' | 'registration' | 'credential' | 'flagged';
    category?: 'messages' | 'applications' | 'reminders' | 'account' | 'cancellations';
    title: string;
    body: string;
    href: string;
    read?: boolean;
    createdAt: string;
    priority?: NotificationPriority;
    actionLabel?: string;
    eventType?: string;
};
export type NotificationsResponse = PaginatedResult<NotificationItem>;
export const notificationsApi = {
    get: async (opts?: PaginationQuery & {
        skipTopLoader?: boolean;
    }): Promise<NotificationsResponse> => {
        const res = await trackedFetch(`${NEST_BASE}/api/notifications${buildPaginationQs(opts)}`, {
            cache: 'no-store',
            headers: nestHeaders(false),
            skipTopLoader: opts?.skipTopLoader ?? false,
        });
        if (!res.ok) {
            const text = await res.text();
            throw nestHttpError(text, res.status, 'Loading notifications', {
                skipAuthRedirect: true,
            });
        }
        return res.json() as Promise<NotificationsResponse>;
    },
    getVapidKey: async (): Promise<string> => {
        const res = await trackedFetch(`${NEST_BASE}/api/notifications/push/vapid-public-key`, {
            cache: 'no-store', headers: nestHeaders(false), skipTopLoader: true,
        });
        if (!res.ok) throw new Error('Failed to get VAPID key');
        const data = await res.json() as { key: string };
        return data.key;
    },
    subscribe: async (sub: PushSubscriptionJSON): Promise<void> => {
        const res = await trackedFetch(`${NEST_BASE}/api/notifications/push/subscribe`, {
            method: 'POST', cache: 'no-store', headers: nestHeaders(true), skipTopLoader: true,
            body: JSON.stringify(sub),
        });
        if (!res.ok) throw new Error('Failed to save push subscription');
    },
    unsubscribe: async (endpoint: string): Promise<void> => {
        const res = await trackedFetch(`${NEST_BASE}/api/notifications/push/unsubscribe`, {
            method: 'DELETE', cache: 'no-store', headers: nestHeaders(true), skipTopLoader: true,
            body: JSON.stringify({ endpoint }),
        });
        if (!res.ok) throw new Error('Failed to remove push subscription');
    },
    registerExpoToken: async (token: string, platform: 'ios' | 'android'): Promise<void> => {
        const res = await trackedFetch(`${NEST_BASE}/api/notifications/push/register-expo`, {
            method: 'POST',
            cache: 'no-store',
            headers: nestHeaders(true),
            skipTopLoader: true,
            body: JSON.stringify({ token, platform }),
        });
        if (!res.ok) throw new Error('Failed to register Expo push token');
    },
    unregisterExpoToken: async (token: string): Promise<void> => {
        const res = await trackedFetch(`${NEST_BASE}/api/notifications/push/unregister-expo`, {
            method: 'DELETE',
            cache: 'no-store',
            headers: nestHeaders(true),
            skipTopLoader: true,
            body: JSON.stringify({ token }),
        });
        if (!res.ok) throw new Error('Failed to unregister Expo push token');
    },
    markRead: async (id: string): Promise<void> => {
        const res = await trackedFetch(`${NEST_BASE}/api/notifications/${encodeURIComponent(id)}/read`, {
            method: 'PATCH',
            cache: 'no-store',
            headers: nestHeaders(true),
            skipTopLoader: true,
        });
        if (!res.ok) throw new Error('Failed to mark notification read');
    },
    markAllRead: async (): Promise<void> => {
        const res = await trackedFetch(`${NEST_BASE}/api/notifications/read-all`, {
            method: 'PATCH',
            cache: 'no-store',
            headers: nestHeaders(true),
            skipTopLoader: true,
        });
        if (!res.ok) throw new Error('Failed to mark notifications read');
    },
};

export async function submitFeedback(message: string): Promise<{ success: boolean; id: string }> {
    const res = await trackedFetch(apiFetchUrl('/api/feedback'), {
        method: 'POST',
        cache: 'no-store',
        headers: nestHeaders(true),
        body: JSON.stringify({ message }),
    });
    if (!res.ok) {
        const err = await res.json().catch(() => ({})) as { message?: string };
        throw new Error(
            typeof err.message === 'string' ? err.message : 'Failed to submit feedback',
        );
    }
    return readJsonResponse(res, 'Submit feedback');
}
