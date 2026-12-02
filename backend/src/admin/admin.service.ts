import { PushService } from '../notifications/push.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { EmailService } from '../notifications/email.service.js';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { createHash } from 'crypto';
import type { Request } from 'express';
import {
  AuditAction,
  PostingStatus,
  Prisma,
  Role,
  UserReportStatus,
  UserStatus,
  VerificationStatus,
} from '@prisma/client';
import { GcsService } from '../gcs/gcs.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { AdminJwtPayload } from '../admin-auth/admin-auth.types.js';
import { AuditService } from '../audit/audit.service.js';
import type { AdminUpdateUserDto } from './dto/admin-update-user.dto.js';
import type { AdminUpdateVerificationDto } from './dto/admin-update-verification.dto.js';
import type { AdminReportActionDto } from './dto/admin-report-action.dto.js';
import type { AdminBroadcastUsersDto } from './dto/admin-broadcast-users.dto.js';
import type { AdminBroadcastDraftDto } from './dto/admin-broadcast-draft.dto.js';
import {
  analyticsSummaryToCsv,
  buildAnalyticsSummary,
  parseAnalyticsRange,
  type AnalyticsSummary,
} from './admin-analytics.js';
import {
  getAdminJobDetail,
  listAdminApplications,
  listAdminJobs,
} from './admin-marketplace.js';
import {
  htmlToPlainText,
  sanitizeBroadcastHtml,
  wrapBroadcastEmailHtml,
} from './broadcast-html.js';
import {
  credentialQueueSubmittedAt,
  formatAdminCpsnsDisplay,
  isEligibleForCredentialQueueHost,
  isEligibleForCredentialQueueLocum,
  mergeCredentialSubmittedAtPatch,
} from '../cpsns/cpsns-verified.js';
import {
  adminUserAccountFilterKey,
  adminUserCredentialFilterKey,
  computeInCredentialQueue,
  emptyAdminUserAccountCounts,
  emptyAdminUserCredentialCounts,
  parseAdminUserAccountFilters,
  parseAdminUserCredentialFilters,
} from './admin-user-filters.js';
import {
  formatAuditAction,
  formatAuditDetail,
  formatAuditEntity,
  formatAuditOutcome,
} from './audit-detail.js';

const BROADCAST_CONCURRENCY = 5;
const BROADCAST_EMAIL_BATCH_SIZE = 5;
/** Pause between email batches to reduce spam-filter pressure. */
const BROADCAST_EMAIL_BATCH_DELAY_MS = 2000;
const BROADCAST_MAX_RECIPIENTS = 2000;
/** Suppress duplicate broadcasts (same key/content) within this window. */
const BROADCAST_IDEMPOTENCY_WINDOW_MS = 30 * 60 * 1000;

/** Addresses CC'd on a single archive copy of every email broadcast. */
const DEFAULT_BROADCAST_CC_EMAILS = [
  'doctor@locumlink.ca',
  'ash@aebeolleconsulting.com',
  'satyam24034@gmail.com',
] as const;

/** Comma-separated BROADCAST_CC_EMAILS override, else doctor@ + ash@. */
function broadcastCcEmails(): string[] {
  const raw = process.env.BROADCAST_CC_EMAILS?.trim();
  const list = raw ? raw.split(',') : [...DEFAULT_BROADCAST_CC_EMAILS];
  return [...new Set(list.map((e) => e.trim().toLowerCase()).filter(Boolean))];
}

type BroadcastRecipient = {
  id: string;
  email: string;
  role: Role;
  status: UserStatus;
};

type BroadcastJobState = {
  status: 'queued' | 'completed';
  recipientCount: number;
  sentNotification: number;
  sentEmail: number;
  failed: Array<{ userId: string; error: string }>;
  queuedAt: number;
};
const VERIFICATION_PENDING_FILTER: VerificationStatus[] = [
  VerificationStatus.UNVERIFIED,
  VerificationStatus.PENDING_REVIEW,
];

/** Matches VerificationStatus enum values in schema (avoids enum-as-namespace in type positions). */
type VerificationListFilter = 'PENDING_TAB' | 'VERIFIED' | 'REJECTED';

const reportUserSelect = {
  id: true,
  email: true,
  role: true,
  status: true,
  locumProfile: { select: { firstName: true, lastName: true } },
  hostProfile: {
    select: {
      contactFirstName: true,
      contactLastName: true,
      practiceName: true,
    },
  },
} as const;


@Injectable()
export class AdminService {
  private readonly logger = new Logger(AdminService.name);
  /** In-process dedupe for in-flight / recent broadcasts (survives proxy retries). */
  private readonly broadcastJobs = new Map<string, BroadcastJobState>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly gcs: GcsService,
    private readonly pushService: PushService,
    private readonly notifService: NotificationsService,
    private readonly email: EmailService,
  ) {}

  private cpsnsProfileField(
    value: string | null | undefined,
  ): { label: string; value: string } {
    return { label: 'CPSNS', value: formatAdminCpsnsDisplay(value) };
  }

  private profileField(
    label: string,
    value: unknown,
  ): { label: string; value: string } | null {
    if (value === null || value === undefined) return null;
    const s = String(value).trim();
    if (!s) return null;
    return { label, value: s };
  }

  private reportUserSummary(user: {
    id: string;
    email: string;
    role: Role;
    status: UserStatus;
    locumProfile?: { firstName: string | null; lastName: string | null } | null;
    hostProfile?: {
      contactFirstName: string | null;
      contactLastName: string | null;
      practiceName: string | null;
    } | null;
  }) {
    const locumName = [
      user.locumProfile?.firstName,
      user.locumProfile?.lastName,
    ]
      .filter(Boolean)
      .join(' ')
      .trim();
    const hostContact = [
      user.hostProfile?.contactFirstName,
      user.hostProfile?.contactLastName,
    ]
      .filter(Boolean)
      .join(' ')
      .trim();
    return {
      id: user.id,
      email: user.email,
      role: user.role,
      status: user.status,
      name: user.hostProfile?.practiceName || locumName || hostContact || user.email,
    };
  }

  private async verificationDocument(
    id: string,
    label: string,
    storagePath: string | null | undefined,
    displayName: string | null | undefined,
  ): Promise<{
    id: string;
    label: string;
    fileName: string;
    signedUrl: string;
  } | null> {
    const path = storagePath?.trim();
    if (!path) return null;
    const fileName = displayName?.trim() || path.split('/').pop() || label;
    const signedUrl = await this.gcs.signedUrl(path);
    if (!signedUrl) return null;
    return { id, label, fileName, signedUrl };
  }

  async stats(): Promise<{
    totalUsers: number;
    hostUsers: number;
    locumUsers: number;
    verifiedHostUsers: number;
    verifiedLocumUsers: number;
    pendingVerifications: number;
    activeJobPostings: number;
    totalJobPostings: number;
    totalApplications: number;
    fillRate: number;
    avgTimesToPlacementHours: number | null;
    openReports: number;
    openHostTickets: number;
  }> {
    const [
      roleGroups,
      verifiedHostUsers,
      verifiedLocumUsers,
      pendingLocumVerifications,
      pendingHostVerifications,
      activeJobPostings,
      totalJobPostings,
      totalApplications,
      confirmedApplications,
      placedApplications,
      openReports,
      openHostTickets,
    ] = await Promise.all([
      this.prisma.user.groupBy({
        by: ['role'],
        _count: { id: true },
      }),
      this.prisma.hostProfile.count({
        where: {
          cpsnsVerificationStatus: VerificationStatus.VERIFIED,
          user: { role: Role.HOST },
        },
      }),
      this.prisma.locumProfile.count({
        where: {
          cpsnsVerificationStatus: VerificationStatus.VERIFIED,
          user: { role: Role.LOCUM },
        },
      }),
      // Fetch (not count) pending profiles so the badge can apply the same
      // credential-queue eligibility filter the list uses. A raw count here
      // over-counts: it includes empty pending profiles (no CPSNS, no docs,
      // no name) that are hidden from the queue list, so the two never match.
      this.prisma.locumProfile.findMany({
        where: { cpsnsVerificationStatus: { in: VERIFICATION_PENDING_FILTER } },
        select: {
          cpsnsVerificationStatus: true,
          cpsnsId: true,
          licenseFileName: true,
          resumeFileName: true,
          firstName: true,
          lastName: true,
        },
      }),
      this.prisma.hostProfile.findMany({
        where: { cpsnsVerificationStatus: { in: VERIFICATION_PENDING_FILTER } },
        select: {
          cpsnsVerificationStatus: true,
          cpsnsNumber: true,
          practiceName: true,
          licenseFile: true,
          photoIdFile: true,
        },
      }),
      this.prisma.jobPosting.count({
        where: { status: PostingStatus.ACTIVE, isDeleted: false },
      }),
      this.prisma.jobPosting.count({ where: { isDeleted: false } }),
      this.prisma.application.count(),
      this.prisma.application.count({
        where: { status: 'CONFIRMED' },
      }),
      // For avg time-to-placement: get confirmed apps with placedAt set
      this.prisma.application.findMany({
        where: {
          status: 'CONFIRMED',
          placedAt: { not: null },
        },
        select: { appliedAt: true, placedAt: true },
        take: 1000,
      }),
      this.prisma.userReport.count({
        where: { status: UserReportStatus.OPEN },
      }),
      this.prisma.supportTicket.count({
        where: { status: 'OPEN' },
      }),
    ]);

    let hostUsers = 0;
    let locumUsers = 0;
    let totalUsers = 0;
    for (const g of roleGroups) {
      totalUsers += g._count.id;
      if (g.role === Role.HOST) hostUsers = g._count.id;
      if (g.role === Role.LOCUM) locumUsers = g._count.id;
    }

    const pendingVerifications =
      pendingLocumVerifications.filter((p) =>
        isEligibleForCredentialQueueLocum(p),
      ).length +
      pendingHostVerifications.filter((p) =>
        isEligibleForCredentialQueueHost(p),
      ).length;

    // Fill rate: confirmed / total applications * 100
    const fillRate =
      totalApplications > 0
        ? Math.round((confirmedApplications / totalApplications) * 100)
        : 0;

    // Avg time-to-placement in hours
    let avgTimesToPlacementHours: number | null = null;
    if (placedApplications.length > 0) {
      const totalMs = placedApplications.reduce((sum, a) => {
        const placed = a.placedAt ? new Date(a.placedAt).getTime() : 0;
        const applied = new Date(a.appliedAt).getTime();
        return sum + (placed - applied);
      }, 0);
      avgTimesToPlacementHours =
        Math.round((totalMs / placedApplications.length / 3600000) * 10) / 10;
    }

    return {
      totalUsers,
      hostUsers,
      locumUsers,
      verifiedHostUsers,
      verifiedLocumUsers,
      pendingVerifications,
      activeJobPostings,
      totalJobPostings,
      totalApplications,
      fillRate,
      avgTimesToPlacementHours,
      openReports,
      openHostTickets,
    };
  }

  async analyticsSummary(query?: {
    preset?: string;
    dateFrom?: string;
    dateTo?: string;
  }): Promise<AnalyticsSummary> {
    return buildAnalyticsSummary(this.prisma, parseAnalyticsRange(query ?? {}));
  }

  async listJobs(params: {
    preset?: string;
    dateFrom?: string;
    dateTo?: string;
    status?: string;
    q?: string;
    page: number;
    pageSize: number;
  }) {
    return listAdminJobs(this.prisma, {
      range: parseAnalyticsRange(params),
      status: params.status,
      q: params.q,
      page: params.page,
      pageSize: params.pageSize,
    });
  }

  async getJob(id: string) {
    return getAdminJobDetail(this.prisma, id);
  }

  async listApplications(params: {
    preset?: string;
    dateFrom?: string;
    dateTo?: string;
    status?: string;
    q?: string;
    page: number;
    pageSize: number;
  }) {
    return listAdminApplications(this.prisma, {
      range: parseAnalyticsRange(params),
      status: params.status,
      q: params.q,
      page: params.page,
      pageSize: params.pageSize,
    });
  }

  async exportAnalyticsCsv(
    req: Request,
    admin: AdminJwtPayload,
    query?: {
      preset?: string;
      dateFrom?: string;
      dateTo?: string;
    },
  ): Promise<string> {
    const summary = await buildAnalyticsSummary(
      this.prisma,
      parseAnalyticsRange(query ?? {}),
    );
    this.audit.log({
      adminActorId: admin.sub,
      action: AuditAction.EXPORT,
      entity: 'AnalyticsReport',
      endpoint: '/api/admin/analytics/export',
      ip: extractIp(req),
      userAgent:
        typeof req.headers['user-agent'] === 'string'
          ? req.headers['user-agent']
          : undefined,
      actorRole: 'ADMIN',
    });
    return analyticsSummaryToCsv(summary);
  }

  async listUsers(params: {
    q?: string;
    page: number;
    pageSize: number;
    role?: string;
    accountStatus?: string;
    credentialStatus?: string;
  }) {
    const q = params.q?.trim();
    const roleRaw = params.role?.trim().toUpperCase();
    const roleFilter =
      roleRaw === Role.LOCUM || roleRaw === Role.HOST ? roleRaw : undefined;
    const accountFilters = parseAdminUserAccountFilters(params.accountStatus);
    const credentialFilters = parseAdminUserCredentialFilters(
      params.credentialStatus,
    );
    const where: Prisma.UserWhereInput = {
      role: roleFilter ?? { not: Role.ADMIN },
      ...(q ? { email: { contains: q, mode: 'insensitive' } } : {}),
    };
    const users = await this.prisma.user.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        email: true,
        role: true,
        status: true,
        createdAt: true,
        lastLoginAt: true,
        suspensionNote: true,
        suspendedAt: true,
        lastProfileReminderAt: true,
        lastProfileReminderChannel: true,
        locumProfile: {
          select: {
            cpsnsVerificationStatus: true,
            cpsnsId: true,
            licenseFileName: true,
            resumeFileName: true,
            firstName: true,
            lastName: true,
          },
        },
        hostProfile: {
          select: {
            cpsnsVerificationStatus: true,
            cpsnsNumber: true,
            practiceName: true,
            licenseFile: true,
            photoIdFile: true,
          },
        },
      },
    });

    const mapped = users.map((u) => {
      const cpsnsVerificationStatus =
        u.role === Role.LOCUM
          ? (u.locumProfile?.cpsnsVerificationStatus ?? null)
          : u.role === Role.HOST
            ? (u.hostProfile?.cpsnsVerificationStatus ?? null)
            : null;
      const inCredentialQueue = computeInCredentialQueue(u);
      const row = {
        id: u.id,
        email: u.email,
        role: u.role,
        status: u.status,
        cpsnsVerificationStatus,
        inCredentialQueue,
        createdAt: u.createdAt.toISOString(),
        lastLoginAt: u.lastLoginAt
          ? u.lastLoginAt.toISOString().slice(0, 10)
          : null,
        suspendedAt: u.suspendedAt ? u.suspendedAt.toISOString() : null,
        lastProfileReminderAt: u.lastProfileReminderAt
          ? u.lastProfileReminderAt.toISOString()
          : null,
        lastProfileReminderChannel: u.lastProfileReminderChannel ?? null,
      };
      return {
        ...row,
        accountFilterKey: adminUserAccountFilterKey(row.status),
        credentialFilterKey: adminUserCredentialFilterKey({
          cpsnsVerificationStatus,
          inCredentialQueue,
        }),
      };
    });

    const accountCounts = emptyAdminUserAccountCounts();
    const credentialCounts = emptyAdminUserCredentialCounts();
    for (const row of mapped) {
      accountCounts[row.accountFilterKey] += 1;
      credentialCounts[row.credentialFilterKey] += 1;
    }

    const filtered = mapped.filter((row) => {
      const accountOk =
        accountFilters.length === 0 ||
        accountFilters.includes(row.accountFilterKey);
      const credentialOk =
        credentialFilters.length === 0 ||
        credentialFilters.includes(row.credentialFilterKey);
      return accountOk && credentialOk;
    });

    const total = filtered.length;
    const start = Math.max(0, (params.page - 1) * params.pageSize);
    const pageRows = filtered.slice(start, start + params.pageSize);

    return {
      total,
      page: params.page,
      pageSize: params.pageSize,
      accountCounts,
      credentialCounts,
      users: pageRows.map(
        ({ accountFilterKey: _account, credentialFilterKey: _credential, ...rest }) =>
          rest,
      ),
    };
  }

  async exportUsersCsv(q?: string): Promise<string> {
    const where = q?.trim()
      ? { email: { contains: q.trim(), mode: 'insensitive' as const } }
      : undefined;
    const users = await this.prisma.user.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 10_000,
      select: {
        id: true,
        email: true,
        role: true,
        status: true,
        createdAt: true,
        lastLoginAt: true,
        suspensionNote: true,
      },
    });
    const header = [
      'id',
      'email',
      'role',
      'status',
      'createdAt',
      'lastLoginAt',
      'suspensionNote',
    ].join(',');
    const lines = users.map((u) =>
      [
        u.id,
        csvEscape(u.email),
        u.role,
        u.status,
        u.createdAt.toISOString(),
        u.lastLoginAt?.toISOString() ?? '',
        csvEscape(u.suspensionNote ?? ''),
      ].join(','),
    );
    return [header, ...lines].join('\n');
  }

  async listReports(params: { status?: string }) {
    const status =
      params.status &&
      ['OPEN', 'DISMISSED', 'WARNED', 'SUSPENDED'].includes(params.status)
        ? (params.status as UserReportStatus)
        : UserReportStatus.OPEN;
    const [rows, grouped] = await Promise.all([
      this.prisma.userReport.findMany({
        where: { status },
        orderBy: { createdAt: 'desc' },
        take: 200,
        include: {
          reporter: { select: reportUserSelect },
          reported: { select: reportUserSelect },
          reviewedBy: { select: { id: true, email: true, name: true } },
        },
      }),
      this.prisma.userReport.groupBy({
        by: ['status'],
        _count: { _all: true },
      }),
    ]);
    const counts: Record<UserReportStatus, number> = {
      OPEN: 0,
      WARNED: 0,
      SUSPENDED: 0,
      DISMISSED: 0,
    };
    for (const g of grouped) {
      counts[g.status] = g._count._all;
    }
    return {
      counts,
      items: rows.map((row) => ({
        id: row.id,
        reason: row.reason,
        details: row.details,
        status: row.status,
        alsoBlockedReporter: row.alsoBlockedReporter,
        createdAt: row.createdAt.toISOString(),
        reviewedAt: row.reviewedAt?.toISOString() ?? null,
        warningNote: row.warningNote,
        reporter: this.reportUserSummary(row.reporter),
        reported: this.reportUserSummary(row.reported),
        reviewedBy: row.reviewedBy,
      })),
    };
  }

  async getReport(reportId: string) {
    const report = await this.prisma.userReport.findUnique({
      where: { id: reportId },
      include: {
        reporter: { select: reportUserSelect },
        reported: { select: reportUserSelect },
        reviewedBy: { select: { id: true, email: true, name: true } },
      },
    });
    if (!report) throw new NotFoundException('Report not found');

    const newestMessages = await this.prisma.message.findMany({
      where: {
        deletedAt: null,
        OR: [
          { senderId: report.reporterId, recipientId: report.reportedId },
          { senderId: report.reportedId, recipientId: report.reporterId },
        ],
      },
      orderBy: { sentAt: 'desc' },
      take: 5,
      include: {
        attachments: {
          select: {
            id: true,
            fileName: true,
            mimeType: true,
            size: true,
          },
        },
      },
    });

    return {
      id: report.id,
      reason: report.reason,
      details: report.details,
      status: report.status,
      alsoBlockedReporter: report.alsoBlockedReporter,
      createdAt: report.createdAt.toISOString(),
      reviewedAt: report.reviewedAt?.toISOString() ?? null,
      warningNote: report.warningNote,
      reporter: this.reportUserSummary(report.reporter),
      reported: this.reportUserSummary(report.reported),
      reviewedBy: report.reviewedBy,
      messages: newestMessages.reverse().map((message) => ({
        id: message.id,
        senderId: message.senderId,
        recipientId: message.recipientId,
        body: message.body,
        sentAt: message.sentAt.toISOString(),
        editedAt: message.editedAt?.toISOString() ?? null,
        attachments: message.attachments,
      })),
    };
  }

  async actionReport(
    req: Request,
    adminPayload: AdminJwtPayload,
    reportId: string,
    dto: AdminReportActionDto,
  ) {
    const report = await this.prisma.userReport.findUnique({
      where: { id: reportId },
      include: { reported: true },
    });
    if (!report) throw new NotFoundException('Report not found');

    if (dto.action === 'WARN') {
      const warningNote = dto.warningNote?.trim();
      if (!warningNote) {
        throw new BadRequestException('Warning note is required.');
      }
      if (report.reported.role === Role.LOCUM) {
        await this.notifService.notifyLocumAccountWarning({
          recipientId: report.reported.id,
          recipientEmail: report.reported.email,
          warningNote,
          referenceId: report.reported.id,
        });
      } else if (report.reported.role === Role.HOST) {
        await this.notifService.notifyHostAccountWarning({
          recipientId: report.reported.id,
          recipientEmail: report.reported.email,
          warningNote,
          referenceId: report.reported.id,
        });
      }
      await this.prisma.userReport.update({
        where: { id: reportId },
        data: {
          status: UserReportStatus.WARNED,
          warningNote,
          reviewedAt: new Date(),
          reviewedById: adminPayload.sub,
        },
      });
    } else if (dto.action === 'SUSPEND') {
      const suspensionNote = dto.suspensionNote?.trim();
      if (!suspensionNote) {
        throw new BadRequestException('Suspension note is required.');
      }
      await this.updateUser(req, adminPayload, report.reportedId, {
        status: UserStatus.SUSPENDED,
        suspensionNote,
      });
      await this.prisma.userReport.update({
        where: { id: reportId },
        data: {
          status: UserReportStatus.SUSPENDED,
          reviewedAt: new Date(),
          reviewedById: adminPayload.sub,
        },
      });
    } else {
      await this.prisma.userReport.update({
        where: { id: reportId },
        data: {
          status: UserReportStatus.DISMISSED,
          reviewedAt: new Date(),
          reviewedById: adminPayload.sub,
        },
      });
    }

    this.audit.log({
      adminActorId: adminPayload.sub,
      subjectId: report.reportedId,
      action: AuditAction.UPDATE,
      entity: 'UserReport',
      entityId: reportId,
      before: { status: report.status },
      after: { action: dto.action },
      ip: extractIp(req),
      userAgent: req.headers['user-agent'],
      endpoint: `${req.method} ${req.originalUrl}`,
      outcome: 'SUCCESS',
      actorRole: 'admin',
    });

    return this.getReport(reportId);
  }

  async remindUserProfile(
    req: Request,
    adminPayload: AdminJwtPayload,
    userId: string,
    channel: 'email' | 'notification',
  ) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        role: true,
        status: true,
        locumProfile: {
          select: {
            cpsnsVerificationStatus: true,
            cpsnsId: true,
            licenseFileName: true,
            resumeFileName: true,
            firstName: true,
            lastName: true,
          },
        },
        hostProfile: {
          select: {
            cpsnsVerificationStatus: true,
            cpsnsNumber: true,
            practiceName: true,
            licenseFile: true,
            photoIdFile: true,
          },
        },
      },
    });
    if (!user) throw new NotFoundException('User not found');
    if (user.role === Role.ADMIN) {
      throw new BadRequestException('Cannot remind admin accounts');
    }
    if (
      user.status === UserStatus.SUSPENDED ||
      user.status === UserStatus.DEACTIVATED
    ) {
      throw new BadRequestException(
        'Cannot remind suspended or deactivated users',
      );
    }

    const cpsnsVerificationStatus =
      user.role === Role.LOCUM
        ? (user.locumProfile?.cpsnsVerificationStatus ?? null)
        : user.role === Role.HOST
          ? (user.hostProfile?.cpsnsVerificationStatus ?? null)
          : null;

    if (cpsnsVerificationStatus === VerificationStatus.VERIFIED) {
      throw new BadRequestException('User profile is already verified');
    }

    try {
      if (user.role === Role.LOCUM) {
        await this.notifService.notifyLocumProfileReminder({
          recipientId: user.id,
          recipientEmail: user.email,
          channel,
          referenceId: user.id,
        });
      } else if (user.role === Role.HOST) {
        await this.notifService.notifyHostProfileReminder({
          recipientId: user.id,
          recipientEmail: user.email,
          channel,
          referenceId: user.id,
        });
      } else {
        throw new BadRequestException('Unsupported user role');
      }
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : 'Failed to send reminder';
      throw new BadRequestException(message);
    }

    const now = new Date();
    const updated = await this.prisma.user.update({
      where: { id: userId },
      data: {
        lastProfileReminderAt: now,
        lastProfileReminderChannel: channel,
      },
      select: {
        id: true,
        lastProfileReminderAt: true,
        lastProfileReminderChannel: true,
      },
    });

    this.audit.log({
      adminActorId: adminPayload.sub,
      subjectId: user.id,
      action: AuditAction.UPDATE,
      entity: 'User',
      entityId: user.id,
      before: {},
      after: {
        profileReminderChannel: channel,
        lastProfileReminderAt: now.toISOString(),
      },
      ip: extractIp(req),
      userAgent: req.headers['user-agent'],
      endpoint: `${req.method} ${req.originalUrl}`,
      outcome: 'SUCCESS',
      actorRole: 'admin',
    });

    return {
      ok: true,
      user: {
        id: updated.id,
        lastProfileReminderAt:
          updated.lastProfileReminderAt?.toISOString() ?? null,
        lastProfileReminderChannel:
          updated.lastProfileReminderChannel ?? null,
      },
    };
  }

  async broadcastUsers(
    req: Request,
    adminPayload: AdminJwtPayload,
    dto: AdminBroadcastUsersDto,
  ) {
    const wantNotification = dto.channels.includes('notification');
    const wantEmail = dto.channels.includes('email');
    if (!wantNotification && !wantEmail) {
      throw new BadRequestException('Select at least one channel');
    }
    if (!dto.selectAllFiltered && (!dto.userIds || dto.userIds.length === 0)) {
      throw new BadRequestException(
        'Provide userIds or set selectAllFiltered',
      );
    }

    const subject = dto.subject.trim();
    if (!subject) throw new BadRequestException('Subject is required');

    const sanitizedHtml = sanitizeBroadcastHtml(dto.bodyHtml);
    const bodyText =
      (dto.bodyText?.trim() || htmlToPlainText(sanitizedHtml)).trim() ||
      htmlToPlainText(dto.bodyHtml);
    if (!bodyText && !sanitizedHtml) {
      throw new BadRequestException('Message body is required');
    }

    const emailHtml = wrapBroadcastEmailHtml(
      sanitizedHtml || `<p>${escapeHtmlText(bodyText)}</p>`,
    );

    const recipients = await this.resolveBroadcastRecipients(dto);
    if (recipients.length === 0) {
      throw new BadRequestException('No eligible recipients');
    }
    if (recipients.length > BROADCAST_MAX_RECIPIENTS) {
      throw new BadRequestException(
        `Too many recipients (max ${BROADCAST_MAX_RECIPIENTS})`,
      );
    }

    const fingerprint = this.broadcastFingerprint({
      adminId: adminPayload.sub,
      subject,
      channels: dto.channels,
      bodyText,
      recipientIds: recipients.map((r) => r.id),
    });
    const idempotencyKey =
      dto.idempotencyKey?.trim() || `fp:${fingerprint}`;

    this.pruneBroadcastJobs();

    const respondFromState = (state: BroadcastJobState, duplicate: boolean) => ({
      ok: true,
      queued: state.status === 'queued',
      duplicate,
      sentNotification: state.sentNotification,
      sentEmail: state.sentEmail,
      recipientCount: state.recipientCount,
      failed: state.failed,
    });

    const inFlight = this.broadcastJobs.get(idempotencyKey);
    if (
      inFlight &&
      Date.now() - inFlight.queuedAt < BROADCAST_IDEMPOTENCY_WINDOW_MS
    ) {
      return respondFromState(inFlight, true);
    }

    const prior = await this.findRecentBroadcastAudit(
      adminPayload.sub,
      idempotencyKey,
      fingerprint,
    );
    if (prior) {
      const after = (prior.after ?? {}) as Record<string, unknown>;
      const state: BroadcastJobState = {
        status: prior.outcome === 'QUEUED' ? 'queued' : 'completed',
        recipientCount:
          typeof after.recipientCount === 'number'
            ? after.recipientCount
            : recipients.length,
        sentNotification:
          typeof after.sentNotification === 'number'
            ? after.sentNotification
            : 0,
        sentEmail: typeof after.sentEmail === 'number' ? after.sentEmail : 0,
        failed: [],
        queuedAt: prior.createdAt.getTime(),
      };
      this.broadcastJobs.set(idempotencyKey, state);
      return respondFromState(state, true);
    }

    // Claim before any further await so concurrent retries share one job.
    if (this.broadcastJobs.has(idempotencyKey)) {
      return respondFromState(this.broadcastJobs.get(idempotencyKey)!, true);
    }
    const queuedState: BroadcastJobState = {
      status: 'queued',
      recipientCount: recipients.length,
      sentNotification: 0,
      sentEmail: 0,
      failed: [],
      queuedAt: Date.now(),
    };
    this.broadcastJobs.set(idempotencyKey, queuedState);

    const auditBase = {
      adminActorId: adminPayload.sub,
      action: AuditAction.UPDATE,
      entity: 'UserBroadcast',
      endpoint: `${req.method} ${req.originalUrl}`,
      ip: extractIp(req),
      userAgent:
        typeof req.headers['user-agent'] === 'string'
          ? req.headers['user-agent']
          : undefined,
      actorRole: 'admin' as const,
    };

    this.audit.log({
      ...auditBase,
      outcome: 'QUEUED',
      after: {
        recipientCount: recipients.length,
        channels: dto.channels,
        selectAllFiltered: Boolean(dto.selectAllFiltered),
        subjectLength: subject.length,
        idempotencyKey,
        fingerprint,
        queued: true,
      },
    });

    void this.deliverBroadcast({
      recipients,
      wantNotification,
      wantEmail,
      subject,
      bodyText,
      sanitizedHtml,
      emailHtml,
    })
      .then((result) => {
        const completed: BroadcastJobState = {
          status: 'completed',
          recipientCount: recipients.length,
          sentNotification: result.sentNotification,
          sentEmail: result.sentEmail,
          failed: result.failed,
          queuedAt: queuedState.queuedAt,
        };
        this.broadcastJobs.set(idempotencyKey, completed);
        if (result.failed.length > 0) {
          this.logger.warn(
            `Broadcast partial delivery (key=${idempotencyKey}): ` +
              `${result.failed.length}/${recipients.length} failed; ` +
              `sentEmail=${result.sentEmail} sentNotification=${result.sentNotification}. ` +
              `First error: ${result.failed[0]?.error ?? 'unknown'}`,
          );
        }
        // Email the admin who sent it a confirmation with the delivery counts.
        void this.sendBroadcastConfirmationToAdmin({
          adminEmail: adminPayload.email,
          subject,
          channels: dto.channels,
          recipientCount: recipients.length,
          sentNotification: result.sentNotification,
          sentEmail: result.sentEmail,
          failedCount: result.failed.length,
        });
        this.audit.log({
          ...auditBase,
          outcome: result.failed.length === 0 ? 'SUCCESS' : 'PARTIAL',
          after: {
            recipientCount: recipients.length,
            channels: dto.channels,
            selectAllFiltered: Boolean(dto.selectAllFiltered),
            sentNotification: result.sentNotification,
            sentEmail: result.sentEmail,
            failedCount: result.failed.length,
            subjectLength: subject.length,
            idempotencyKey,
            fingerprint,
            queued: false,
          },
        });
      })
      .catch((err: unknown) => {
        this.broadcastJobs.delete(idempotencyKey);
        this.logger.error(
          `Broadcast delivery failed (key=${idempotencyKey})`,
          err instanceof Error ? err.stack : String(err),
        );
        this.audit.log({
          ...auditBase,
          outcome: 'FAILURE',
          after: {
            recipientCount: recipients.length,
            channels: dto.channels,
            idempotencyKey,
            fingerprint,
            error: err instanceof Error ? err.message : 'Broadcast failed',
          },
        });
      });

    return {
      ok: true,
      queued: true,
      duplicate: false,
      sentNotification: 0,
      sentEmail: 0,
      recipientCount: recipients.length,
      failed: [] as Array<{ userId: string; error: string }>,
    };
  }

  private broadcastFingerprint(params: {
    adminId: string;
    subject: string;
    channels: Array<'notification' | 'email'>;
    bodyText: string;
    recipientIds: string[];
  }): string {
    const ids = [...params.recipientIds].sort().join(',');
    const channels = [...params.channels].sort().join(',');
    return createHash('sha256')
      .update(
        [
          params.adminId,
          params.subject,
          channels,
          params.bodyText.slice(0, 2000),
          ids,
        ].join('\n'),
      )
      .digest('hex');
  }

  private pruneBroadcastJobs(): void {
    const cutoff = Date.now() - BROADCAST_IDEMPOTENCY_WINDOW_MS;
    for (const [key, state] of this.broadcastJobs) {
      if (state.queuedAt < cutoff) this.broadcastJobs.delete(key);
    }
  }

  private async findRecentBroadcastAudit(
    adminId: string,
    idempotencyKey: string,
    fingerprint: string,
  ) {
    const recent = await this.prisma.auditLog.findMany({
      where: {
        entity: 'UserBroadcast',
        adminActorId: adminId,
        createdAt: {
          gte: new Date(Date.now() - BROADCAST_IDEMPOTENCY_WINDOW_MS),
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 40,
    });
    return (
      recent.find((row) => {
        if (
          row.outcome !== 'QUEUED' &&
          row.outcome !== 'SUCCESS' &&
          row.outcome !== 'PARTIAL'
        ) {
          return false;
        }
        const after = (row.after ?? {}) as Record<string, unknown>;
        return (
          after.idempotencyKey === idempotencyKey ||
          after.fingerprint === fingerprint
        );
      }) ?? null
    );
  }

  private async deliverBroadcast(params: {
    recipients: BroadcastRecipient[];
    wantNotification: boolean;
    wantEmail: boolean;
    subject: string;
    bodyText: string;
    sanitizedHtml: string;
    emailHtml: string;
  }) {
    const {
      recipients,
      wantNotification,
      wantEmail,
      subject,
      bodyText,
      sanitizedHtml,
      emailHtml,
    } = params;

    let sentNotification = 0;
    let sentEmail = 0;
    const failed: Array<{ userId: string; error: string }> = [];

    if (wantNotification) {
      await mapPool(recipients, BROADCAST_CONCURRENCY, async (user) => {
        try {
          const href =
            user.role === Role.HOST ? '/host/dashboard' : '/locum/dashboard';
          await this.notifService.create({
            recipientId: user.id,
            eventType: 'U_001_ADMIN_MESSAGE',
            title: subject,
            body: sanitizedHtml || bodyText,
            href,
            priority: 'HIGH',
            actionLabel: 'Open dashboard',
            pushTitle: subject,
            pushBody: bodyText.slice(0, 180),
          });
          sentNotification += 1;
        } catch (err: unknown) {
          failed.push({
            userId: user.id,
            error: err instanceof Error ? err.message : 'Notification failed',
          });
        }
      });
    }

    if (wantEmail) {
      const emailRecipients = recipients.filter((u) => Boolean(u.email?.trim()));

      for (let i = 0; i < emailRecipients.length; i += BROADCAST_EMAIL_BATCH_SIZE) {
        const batch = emailRecipients.slice(i, i + BROADCAST_EMAIL_BATCH_SIZE);
        await Promise.all(
          batch.map(async (user) => {
            try {
              const result = await this.email.send({
                to: user.email,
                subject,
                text: bodyText,
                html: emailHtml,
                eventType: 'U_001_ADMIN_MESSAGE',
                referenceType: 'UserBroadcast',
                referenceId: user.id,
              });
              if (!result.ok) {
                failed.push({ userId: user.id, error: result.error });
              } else if (!result.skipped) {
                sentEmail += 1;
              }
            } catch (err: unknown) {
              failed.push({
                userId: user.id,
                error: err instanceof Error ? err.message : 'Email failed',
              });
            }
          }),
        );
        if (i + BROADCAST_EMAIL_BATCH_SIZE < emailRecipients.length) {
          await sleep(BROADCAST_EMAIL_BATCH_DELAY_MS);
        }
      }

      // One archive copy of the broadcast, with the oversight inboxes in CC.
      // Addressed to the noreply sender so both configured addresses stay in CC.
      const ccEmails = broadcastCcEmails();
      if (ccEmails.length > 0) {
        const archiveTo =
          process.env.MAIL_FROM_ADDRESS?.trim() || ccEmails[0];
        try {
          const result = await this.email.send({
            to: archiveTo,
            cc: ccEmails,
            subject,
            text: bodyText,
            html: emailHtml,
          });
          if (!result.ok) {
            failed.push({ userId: 'broadcast-cc', error: result.error });
          }
        } catch (err: unknown) {
          failed.push({
            userId: 'broadcast-cc',
            error: err instanceof Error ? err.message : 'Archive email failed',
          });
        }
      }
    }

    return { sentNotification, sentEmail, failed };
  }

  /** Confirmation email to the admin who just sent a broadcast. Best-effort. */
  private async sendBroadcastConfirmationToAdmin(params: {
    adminEmail: string;
    subject: string;
    channels: Array<'notification' | 'email'>;
    recipientCount: number;
    sentNotification: number;
    sentEmail: number;
    failedCount: number;
  }): Promise<void> {
    const to = params.adminEmail?.trim();
    if (!to) return;
    const channelList = params.channels.join(', ') || 'none';
    const lines = [
      `Your broadcast "${params.subject}" has been sent.`,
      '',
      `Recipients: ${params.recipientCount}`,
      `Channels: ${channelList}`,
      `In-app notifications delivered: ${params.sentNotification}`,
      `Emails delivered: ${params.sentEmail}`,
      `Failed: ${params.failedCount}`,
    ];
    const text = lines.join('\n');
    const html = `<p>${lines
      .map((l) => (l === '' ? '<br>' : escapeHtmlText(l)))
      .join('<br>')}</p>`;
    try {
      await this.email.send({
        to,
        subject: `Broadcast sent: ${params.subject}`,
        text,
        html,
      });
    } catch (err) {
      this.logger.warn(
        `Broadcast confirmation email to admin failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  // ----- Broadcast drafts (unsent messages, private to the author) -----

  private mapBroadcastDraft(draft: {
    id: string;
    subject: string;
    bodyHtml: string;
    bodyText: string;
    channels: string[];
    recipientIds: string[];
    createdAt: Date;
    updatedAt: Date;
  }) {
    return {
      id: draft.id,
      subject: draft.subject,
      bodyHtml: draft.bodyHtml,
      bodyText: draft.bodyText,
      channels: draft.channels,
      recipientIds: draft.recipientIds,
      createdAt: draft.createdAt.toISOString(),
      updatedAt: draft.updatedAt.toISOString(),
    };
  }

  async listBroadcastDrafts(adminPayload: AdminJwtPayload) {
    const drafts = await this.prisma.broadcastDraft.findMany({
      where: { adminId: adminPayload.sub },
      orderBy: { updatedAt: 'desc' },
    });
    return { drafts: drafts.map((d) => this.mapBroadcastDraft(d)) };
  }

  async createBroadcastDraft(
    adminPayload: AdminJwtPayload,
    dto: AdminBroadcastDraftDto,
  ) {
    const draft = await this.prisma.broadcastDraft.create({
      data: {
        adminId: adminPayload.sub,
        subject: dto.subject?.trim() ?? '',
        bodyHtml: dto.bodyHtml ?? '',
        bodyText: dto.bodyText ?? '',
        channels: dto.channels ?? [],
        recipientIds: dto.recipientIds ?? [],
      },
    });
    return this.mapBroadcastDraft(draft);
  }

  async updateBroadcastDraft(
    adminPayload: AdminJwtPayload,
    id: string,
    dto: AdminBroadcastDraftDto,
  ) {
    // Scope the update to the author so one admin cannot edit another's draft.
    const result = await this.prisma.broadcastDraft.updateMany({
      where: { id, adminId: adminPayload.sub },
      data: {
        ...(dto.subject !== undefined ? { subject: dto.subject.trim() } : {}),
        ...(dto.bodyHtml !== undefined ? { bodyHtml: dto.bodyHtml } : {}),
        ...(dto.bodyText !== undefined ? { bodyText: dto.bodyText } : {}),
        ...(dto.channels !== undefined ? { channels: dto.channels } : {}),
        ...(dto.recipientIds !== undefined
          ? { recipientIds: dto.recipientIds }
          : {}),
      },
    });
    if (result.count === 0) {
      throw new NotFoundException('Draft not found');
    }
    const draft = await this.prisma.broadcastDraft.findUniqueOrThrow({
      where: { id },
    });
    return this.mapBroadcastDraft(draft);
  }

  async deleteBroadcastDraft(adminPayload: AdminJwtPayload, id: string) {
    const result = await this.prisma.broadcastDraft.deleteMany({
      where: { id, adminId: adminPayload.sub },
    });
    if (result.count === 0) {
      throw new NotFoundException('Draft not found');
    }
    return { ok: true };
  }

  private async resolveBroadcastRecipients(dto: AdminBroadcastUsersDto) {
    const excludeStatuses: UserStatus[] = [
      UserStatus.SUSPENDED,
      UserStatus.DEACTIVATED,
    ];
    const select = {
      id: true,
      email: true,
      role: true,
      status: true,
    } as const;

    if (dto.selectAllFiltered) {
      const q = dto.q?.trim();
      const where: Prisma.UserWhereInput = {
        role: { not: Role.ADMIN },
        status: { notIn: excludeStatuses },
      };
      if (q) {
        where.email = { contains: q, mode: 'insensitive' };
      }
      if (dto.role === 'LOCUM' || dto.role === 'HOST') {
        where.role = dto.role;
      }
      return this.prisma.user.findMany({
        where,
        select,
        orderBy: { createdAt: 'desc' },
        take: BROADCAST_MAX_RECIPIENTS + 1,
      });
    }

    const ids = [...new Set((dto.userIds ?? []).map((id) => id.trim()).filter(Boolean))];
    if (ids.length === 0) return [];

    const users = await this.prisma.user.findMany({
      where: { id: { in: ids } },
      select,
    });

    return users.filter(
      (u) =>
        u.role !== Role.ADMIN &&
        u.status !== UserStatus.SUSPENDED &&
        u.status !== UserStatus.DEACTIVATED,
    );
  }

  async updateUser(
    req: Request,
    adminPayload: AdminJwtPayload,
    userId: string,
    dto: AdminUpdateUserDto,
  ) {
    const existing = await this.prisma.user.findUnique({
      where: { id: userId },
    });
    if (!existing) throw new NotFoundException('User not found');
    if (dto.status === undefined && dto.role === undefined)
      throw new BadRequestException('Nothing to update');

    const beforePick = pickUserAudit(existing);

    // Build update data
    const updateData: Record<string, unknown> = {};
    if (dto.status !== undefined) updateData.status = dto.status;
    if (dto.role !== undefined) updateData.role = dto.role;

    // PRD L2-E7.4: save suspension note + timestamp when suspending
    if (dto.status === UserStatus.SUSPENDED) {
      updateData.suspensionNote = dto.suspensionNote ?? null;
      updateData.suspendedAt = new Date();
    }
    // Clear suspension fields on reinstate
    if (
      dto.status === UserStatus.ACTIVE ||
      dto.status === UserStatus.DEACTIVATED
    ) {
      updateData.suspensionNote = null;
      updateData.suspendedAt = null;
    }

    try {
      const updated = await this.prisma.user.update({
        where: { id: userId },
        data: updateData,
      });
      const afterPick = pickUserAudit(updated);
      this.audit.log({
        adminActorId: adminPayload.sub,
        subjectId: updated.id,
        action: AuditAction.STATUS_CHANGE,
        entity: 'User',
        entityId: updated.id,
        before: beforePick,
        after: {
          ...afterPick,
          suspensionNote: dto.suspensionNote ?? null,
        },
        ip: extractIp(req),
        userAgent: req.headers['user-agent'],
        endpoint: `${req.method} ${req.originalUrl}`,
        outcome: 'SUCCESS',
        actorRole: 'admin',
      });
      // Notify user of account status change (L-011 locum / H-007 host)
      try {
        if (dto.status === UserStatus.SUSPENDED) {
          if (updated.role === Role.LOCUM) {
            await this.notifService.notifyLocumAccountSuspended({
              recipientId: updated.id,
              recipientEmail: updated.email,
              suspensionNote: dto.suspensionNote,
              referenceId: updated.id,
            });
          } else if (updated.role === Role.HOST) {
            await this.notifService.notifyHostAccountSuspended({
              recipientId: updated.id,
              recipientEmail: updated.email,
              suspensionNote: dto.suspensionNote,
              referenceId: updated.id,
            });
          }
        }
      } catch {}
      return {
        id: updated.id,
        email: updated.email,
        role: updated.role,
        status: updated.status,
        createdAt: updated.createdAt.toISOString(),
        lastLoginAt: updated.lastLoginAt
          ? updated.lastLoginAt.toISOString().slice(0, 10)
          : null,
      };
    } catch (err: unknown) {
      throw new ConflictException(
        String(
          err && typeof err === 'object' && 'message' in err
            ? (err as { message: unknown }).message
            : err,
        ),
      );
    }
  }

  async listVerifications(params: { filter: VerificationListFilter }) {
    const cpsnsWhere =
      params.filter === 'PENDING_TAB'
        ? { cpsnsVerificationStatus: { in: VERIFICATION_PENDING_FILTER } }
        : { cpsnsVerificationStatus: params.filter as VerificationStatus };

    const [locums, hosts] = await Promise.all([
      this.prisma.locumProfile.findMany({
        where: cpsnsWhere,
        orderBy: { updatedAt: 'asc' },
        take: 200,
        include: { user: { select: { email: true } } },
      }),
      this.prisma.hostProfile.findMany({
        where: cpsnsWhere,
        orderBy: { updatedAt: 'asc' },
        take: 200,
        include: { user: { select: { email: true } } },
      }),
    ]);

    const eligibleLocums =
      params.filter === 'PENDING_TAB'
        ? locums.filter((p) => isEligibleForCredentialQueueLocum(p))
        : locums;
    const eligibleHosts =
      params.filter === 'PENDING_TAB'
        ? hosts.filter((p) => isEligibleForCredentialQueueHost(p))
        : hosts;

    const locumRows = eligibleLocums.map((p) => ({
      id: p.id,
      userId: p.userId,
      email: p.user.email,
      name: [p.firstName, p.lastName].filter(Boolean).join(' ').trim() || '—',
      cpsns: formatAdminCpsnsDisplay(p.cpsnsId),
      submittedAt: credentialQueueSubmittedAt(p).toISOString(),
      cpsnsVerificationStatus: p.cpsnsVerificationStatus,
      rejectionReason: p.rejectionReason ?? null,
      rejectedAt: p.rejectedAt ? p.rejectedAt.toISOString() : null,
      userRole: 'LOCUM' as const,
      profileType: 'locum' as const,
    }));

    const hostRows = eligibleHosts.map((p) => ({
      id: p.id,
      userId: p.userId,
      email: p.user.email,
      name:
        [p.contactFirstName, p.contactLastName]
          .filter(Boolean)
          .join(' ')
          .trim() ||
        p.practiceName ||
        '—',
      cpsns: formatAdminCpsnsDisplay(p.cpsnsNumber),
      submittedAt: credentialQueueSubmittedAt(p).toISOString(),
      cpsnsVerificationStatus: p.cpsnsVerificationStatus,
      rejectionReason: p.rejectionReason ?? null,
      rejectedAt: p.rejectedAt ? p.rejectedAt.toISOString() : null,
      userRole: 'HOST' as const,
      profileType: 'host' as const,
    }));

    return [...locumRows, ...hostRows].sort(
      (a, b) =>
        new Date(a.submittedAt).getTime() - new Date(b.submittedAt).getTime(),
    );
  }

  async resolveVerificationProfileType(
    profileId: string,
    hint?: 'locum' | 'host',
  ): Promise<'locum' | 'host' | null> {
    const order: ('locum' | 'host')[] =
      hint === 'host'
        ? ['host', 'locum']
        : hint === 'locum'
          ? ['locum', 'host']
          : ['locum', 'host'];

    for (const kind of order) {
      if (kind === 'host') {
        const row = await this.prisma.hostProfile.findUnique({
          where: { id: profileId },
          select: { id: true },
        });
        if (row) return 'host';
      } else {
        const row = await this.prisma.locumProfile.findUnique({
          where: { id: profileId },
          select: { id: true },
        });
        if (row) return 'locum';
      }
    }
    return null;
  }

  async getVerificationDetail(
    profileId: string,
    profileType: 'locum' | 'host',
  ): Promise<{
    profileType: 'locum' | 'host';
    documents: Array<{
      id: string;
      label: string;
      fileName: string;
      signedUrl: string;
    }>;
    profileFields: Array<{ label: string; value: string }>;
  } | null> {
    const primary =
      profileType === 'host'
        ? await this.buildHostVerificationDetail(profileId)
        : await this.buildLocumVerificationDetail(profileId);
    if (primary) return primary;

    return profileType === 'host'
      ? await this.buildLocumVerificationDetail(profileId)
      : await this.buildHostVerificationDetail(profileId);
  }

  /** Profile + signed documents for admin user management (lookup by User.id). */
  async getUserProfileByUserId(userId: string): Promise<{
    profileType: 'locum' | 'host';
    documents: Array<{
      id: string;
      label: string;
      fileName: string;
      signedUrl: string;
    }>;
    profileFields: Array<{ label: string; value: string }>;
    userId: string;
    email: string;
    role: 'LOCUM' | 'HOST';
    hasProfile: boolean;
  } | null> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        role: true,
        status: true,
        locumProfile: { select: { id: true } },
        hostProfile: { select: { id: true } },
      },
    });
    if (!user || user.role === Role.ADMIN) return null;

    if (user.role === Role.HOST && user.hostProfile) {
      const detail = await this.buildHostVerificationDetail(user.hostProfile.id);
      if (detail) {
        return {
          ...detail,
          userId: user.id,
          email: user.email,
          role: 'HOST',
          hasProfile: true,
        };
      }
    }

    if (user.role === Role.LOCUM && user.locumProfile) {
      const detail = await this.buildLocumVerificationDetail(user.locumProfile.id);
      if (detail) {
        return {
          ...detail,
          userId: user.id,
          email: user.email,
          role: 'LOCUM',
          hasProfile: true,
        };
      }
    }

    const profileType = user.role === Role.HOST ? ('host' as const) : ('locum' as const);
    const profileFields = [
      this.profileField('Email', user.email),
      this.profileField('Account status', user.status),
      this.profileField(
        'Role',
        user.role === Role.HOST ? 'Host Physician' : 'Locum Physician',
      ),
    ].filter((f): f is { label: string; value: string } => f !== null);

    return {
      profileType,
      documents: [],
      profileFields,
      userId: user.id,
      email: user.email,
      role: user.role === Role.HOST ? 'HOST' : 'LOCUM',
      hasProfile: false,
    };
  }

  private async buildHostVerificationDetail(profileId: string) {
    const profile = await this.prisma.hostProfile.findUnique({
      where: { id: profileId },
      include: { user: { select: { email: true } } },
    });
    if (!profile) return null;

    const docCandidates = await Promise.all([
      this.verificationDocument(
        'license',
        'CPSNS License',
        profile.licenseFile,
        profile.licenseOriginalName,
      ),
      this.verificationDocument(
        'photo-id',
        'Photo ID',
        profile.photoIdFile,
        profile.photoIdOriginalName,
      ),
    ]);
    const documents = docCandidates.filter(
      (d): d is NonNullable<typeof d> => d !== null,
    );

    const profileFields = [
      this.profileField('Email', profile.user.email),
      this.profileField('Clinic / practice', profile.practiceName),
      this.profileField(
        'Contact',
        [profile.contactFirstName, profile.contactLastName]
          .filter(Boolean)
          .join(' '),
      ),
      this.cpsnsProfileField(profile.cpsnsNumber),
      this.profileField('Speciality', profile.speciality),
      this.profileField('Address', profile.address1 ?? profile.address),
      this.profileField('Address line 2', profile.address2),
      this.profileField('City', profile.city),
      this.profileField('Province', profile.province),
      this.profileField('Postal code', profile.postalCode),
      this.profileField('Practice type', profile.practiceType),
      this.profileField('Physicians on site', profile.numPhysicians),
      this.profileField('EMR', profile.emr),
      this.profileField('Patient volume', profile.patientVol),
      this.profileField('Services', profile.servicesOffered?.join(', ')),
      this.profileField(
        'Accommodation provided',
        profile.accommodationProvided ? 'Yes' : 'No',
      ),
      this.profileField('Clinic description', profile.highlights),
      this.profileField('Verification status', profile.cpsnsVerificationStatus),
    ].filter((f): f is { label: string; value: string } => f !== null);

    return {
      profileType: 'host' as const,
      documents,
      profileFields,
    };
  }

  private async buildLocumVerificationDetail(profileId: string) {
    const profile = await this.prisma.locumProfile.findUnique({
      where: { id: profileId },
      include: { user: { select: { email: true } } },
    });
    if (!profile) return null;

    const docCandidates = await Promise.all([
      this.verificationDocument(
        'license',
        'CPSNS License',
        profile.licenseFileName,
        profile.licenseOriginalName,
      ),
      this.verificationDocument(
        'resume',
        'CV / Resume',
        profile.resumeFileName,
        profile.resumeOriginalName,
      ),
      this.verificationDocument(
        'extra',
        'Additional documents',
        profile.extraFileName,
        profile.extraOriginalName,
      ),
    ]);
    const documents = docCandidates.filter(
      (d): d is NonNullable<typeof d> => d !== null,
    );

    const profileFields = [
      this.profileField('Email', profile.user.email),
      this.profileField('First name', profile.firstName),
      this.profileField('Last name', profile.lastName),
      this.cpsnsProfileField(profile.cpsnsId),
      this.profileField(
        'Specialty',
        profile.specializationText ?? profile.specialty,
      ),
      this.profileField('Years of experience', profile.yearsOfExperience),
      this.profileField(
        'Address',
        [profile.address1, profile.address2].filter(Boolean).join(', '),
      ),
      this.profileField('City', profile.city),
      this.profileField('Province', profile.province),
      this.profileField('Postal code', profile.postalCode),
      this.profileField('Professional summary', profile.summary),
      this.profileField('Verification status', profile.cpsnsVerificationStatus),
    ].filter((f): f is { label: string; value: string } => f !== null);

    return {
      profileType: 'locum' as const,
      documents,
      profileFields,
    };
  }

  async updateLocumVerification(
    req: Request,
    adminPayload: AdminJwtPayload,
    locumProfileId: string,
    dto: AdminUpdateVerificationDto,
  ) {
    const { cpsnsVerificationStatus: nextStatus, rejectionReason } = dto;

    // PRD AD-02: rejection reason is mandatory when rejecting
    if (
      nextStatus === VerificationStatus.REJECTED &&
      !rejectionReason?.trim()
    ) {
      throw new BadRequestException(
        'Rejection reason is required when rejecting a credential submission.',
      );
    }

    const profile = await this.prisma.locumProfile.findUnique({
      where: { id: locumProfileId },
      include: { user: { select: { email: true } } },
    });
    if (!profile) throw new NotFoundException('Locum profile not found');

    const before = {
      cpsnsVerificationStatus: profile.cpsnsVerificationStatus,
      cpsnsVerifiedAt: profile.cpsnsVerifiedAt?.toISOString() ?? null,
    };

    const updated = await this.prisma.locumProfile.update({
      where: { id: locumProfileId },
      data: {
        cpsnsVerificationStatus: nextStatus,
        cpsnsVerifiedAt:
          nextStatus === VerificationStatus.VERIFIED ? new Date() : null,
        // PRD L2-E7.3: save rejection reason + timestamp
        rejectionReason:
          nextStatus === VerificationStatus.REJECTED
            ? (rejectionReason ?? null)
            : null,
        rejectedAt:
          nextStatus === VerificationStatus.REJECTED ? new Date() : null,
      },
    });

    const after = {
      cpsnsVerificationStatus: updated.cpsnsVerificationStatus,
      cpsnsVerifiedAt: updated.cpsnsVerifiedAt?.toISOString() ?? null,
      rejectionReason: updated.rejectionReason ?? null,
    };

    this.audit.log({
      adminActorId: adminPayload.sub,
      subjectId: profile.userId,
      action: AuditAction.STATUS_CHANGE,
      entity: 'LocumProfile',
      entityId: profile.id,
      before,
      after,
      ip: extractIp(req),
      userAgent: req.headers['user-agent'],
      endpoint: `${req.method} ${req.originalUrl}`,
      outcome: 'SUCCESS',
      actorRole: 'admin',
    });

    const name =
      [updated.firstName, updated.lastName].filter(Boolean).join(' ').trim() ||
      '—';

    // L-009 / L-010: notify locum of verification result
    try {
      if (nextStatus === 'VERIFIED') {
        await this.notifService.notifyLocumAccountVerified({
          recipientId: profile.userId,
          recipientEmail: profile.user.email,
          firstName: updated.firstName,
          lastName: updated.lastName,
          referenceId: profile.id,
        });
      } else if (nextStatus === 'REJECTED') {
        await this.notifService.notifyLocumVerificationRejected({
          recipientId: profile.userId,
          recipientEmail: profile.user.email,
          firstName: updated.firstName,
          lastName: updated.lastName,
          rejectionReason,
          referenceId: profile.id,
        });
      }
    } catch {}

    return {
      id: updated.id,
      userId: updated.userId,
      email: profile.user.email,
      name,
      cpsns: formatAdminCpsnsDisplay(updated.cpsnsId),
      submittedAt: updated.updatedAt.toISOString(),
      cpsnsVerificationStatus: updated.cpsnsVerificationStatus,
      rejectionReason: updated.rejectionReason ?? null,
    };
  }

  async updateHostVerification(
    req: Request,
    adminPayload: AdminJwtPayload,
    hostProfileId: string,
    dto: AdminUpdateVerificationDto,
  ) {
    const { cpsnsVerificationStatus: nextStatus, rejectionReason } = dto;

    if (
      nextStatus === VerificationStatus.REJECTED &&
      !rejectionReason?.trim()
    ) {
      throw new BadRequestException(
        'Rejection reason is required when rejecting a credential submission.',
      );
    }

    const profile = await this.prisma.hostProfile.findUnique({
      where: { id: hostProfileId },
      include: { user: { select: { email: true } } },
    });
    if (!profile) throw new NotFoundException('Host profile not found');

    const before = {
      cpsnsVerificationStatus: profile.cpsnsVerificationStatus,
      cpsnsVerifiedAt: profile.cpsnsVerifiedAt?.toISOString() ?? null,
    };

    const updated = await this.prisma.hostProfile.update({
      where: { id: hostProfileId },
      data: {
        cpsnsVerificationStatus: nextStatus,
        cpsnsVerifiedAt:
          nextStatus === VerificationStatus.VERIFIED ? new Date() : null,
        rejectionReason:
          nextStatus === VerificationStatus.REJECTED
            ? (rejectionReason ?? null)
            : null,
        rejectedAt:
          nextStatus === VerificationStatus.REJECTED ? new Date() : null,
      },
    });

    this.audit.log({
      adminActorId: adminPayload.sub,
      subjectId: profile.userId,
      action: AuditAction.STATUS_CHANGE,
      entity: 'HostProfile',
      entityId: hostProfileId,
      before,
      after: {
        cpsnsVerificationStatus: updated.cpsnsVerificationStatus,
        cpsnsVerifiedAt: updated.cpsnsVerifiedAt?.toISOString() ?? null,
        rejectionReason: updated.rejectionReason ?? null,
      },
      ip: extractIp(req),
      userAgent: req.headers['user-agent'],
      endpoint: `${req.method} ${req.originalUrl}`,
      outcome: 'SUCCESS',
      actorRole: 'admin',
    });

    // H-005 / H-006: notify host of verification result
    try {
      if (nextStatus === 'VERIFIED') {
        await this.notifService.notifyHostAccountVerified({
          recipientId: profile.userId,
          recipientEmail: profile.user.email,
          contactFirstName: updated.contactFirstName,
          contactLastName: updated.contactLastName,
          referenceId: profile.id,
        });
      } else if (nextStatus === 'REJECTED') {
        await this.notifService.notifyHostVerificationRejected({
          recipientId: profile.userId,
          recipientEmail: profile.user.email,
          contactFirstName: updated.contactFirstName,
          contactLastName: updated.contactLastName,
          rejectionReason,
          referenceId: profile.id,
        });
      }
    } catch {}

    return {
      id: updated.id,
      userId: updated.userId,
      email: profile.user.email,
      name:
        [profile.contactFirstName, profile.contactLastName]
          .filter(Boolean)
          .join(' ')
          .trim() ||
        profile.practiceName ||
        '—',
      cpsns: formatAdminCpsnsDisplay(updated.cpsnsNumber),
      submittedAt: updated.updatedAt.toISOString(),
      cpsnsVerificationStatus: updated.cpsnsVerificationStatus,
      rejectionReason: updated.rejectionReason ?? null,
      userRole: 'HOST' as const,
    };
  }

  async listAuditLogs(params: { q?: string; take: number }) {
    const q = params.q?.trim();
    const rows = await this.prisma.auditLog.findMany({
      where: q
        ? {
            OR: [
              { entity: { contains: q, mode: 'insensitive' } },
              { entityId: { contains: q, mode: 'insensitive' } },
            ],
          }
        : undefined,
      orderBy: { createdAt: 'desc' },
      take: params.take,
      include: {
        actor: { select: { email: true } },
        adminActor: { select: { email: true } },
        subject: { select: { email: true } },
      },
    });

    return rows.map((r) => ({
      id: r.id,
      actor: r.adminActor?.email ?? r.actor?.email ?? 'System',
      actorRole: r.actorRole ?? '',
      action: formatAuditAction(r.action),
      entity: formatAuditEntity(r.entity),
      outcome: formatAuditOutcome(r.outcome),
      createdAt: r.createdAt.toISOString(),
      detail: formatAuditDetail({
        entity: r.entity,
        before: r.before,
        after: r.after,
        subjectEmail: r.subject?.email,
      }),
    }));
  }

  /**
   * Completed placements with both review sides (host -> locum feedback and
   * locum -> clinic review), plus per-clinic and per-locum rating averages, so
   * admins see trends and a needs-review queue rather than raw dumps.
   */
  async listPlacementReviews(params: { filter?: string; q?: string }) {
    const HOST_SCORE: Record<string, number> = {
      MET: 3,
      SOME: 2,
      SIGNIFICANT: 1,
    };
    const CLINIC_SCORE: Record<string, number> = {
      EXCELLENT: 4,
      GOOD: 3,
      FAIR: 2,
      POOR: 1,
    };

    const [feedbacks, reviews] = await Promise.all([
      this.prisma.placementFeedback.findMany({
        orderBy: { requestedAt: 'desc' },
        take: 1000,
        include: {
          jobPosting: {
            select: {
              title: true,
              startDate: true,
              endDate: true,
              hostProfileId: true,
              hostProfile: { select: { practiceName: true } },
            },
          },
          locumProfile: { select: { id: true, firstName: true, lastName: true } },
        },
      }),
      this.prisma.clinicReview.findMany({
        orderBy: { requestedAt: 'desc' },
        take: 1000,
        include: {
          jobPosting: {
            select: { title: true, startDate: true, endDate: true },
          },
          hostProfile: { select: { practiceName: true } },
          application: {
            select: {
              locumProfile: {
                select: { id: true, firstName: true, lastName: true },
              },
            },
          },
        },
      }),
    ]);

    const coverage = (start: Date | null, end: Date | null): string => {
      const s = start ? start.toISOString().slice(0, 10) : '';
      const e = end ? end.toISOString().slice(0, 10) : '';
      if (s && e && s !== e) return `${s} to ${e}`;
      return s || e || 'Coverage dates';
    };
    const locumName = (p?: { firstName: string | null; lastName: string | null } | null) =>
      [p?.firstName, p?.lastName].filter(Boolean).join(' ').trim() || 'Locum physician';

    type Row = {
      applicationId: string;
      jobTitle: string;
      coverageLabel: string;
      clinic: { hostProfileId: string; name: string };
      locum: { profileId: string; name: string };
      hostFeedback: {
        status: string;
        needsReview: boolean;
        submittedAt: string | null;
        answers: Record<string, unknown> | null;
      } | null;
      clinicReview: {
        status: string;
        needsReview: boolean;
        submittedAt: string | null;
        answers: Record<string, unknown> | null;
      } | null;
    };

    const byApp = new Map<string, Row>();
    const ensure = (
      applicationId: string,
      base: {
        jobTitle: string;
        coverageLabel: string;
        hostProfileId: string;
        clinicName: string;
        locumProfileId: string;
        locumName: string;
      },
    ): Row => {
      let row = byApp.get(applicationId);
      if (!row) {
        row = {
          applicationId,
          jobTitle: base.jobTitle,
          coverageLabel: base.coverageLabel,
          clinic: { hostProfileId: base.hostProfileId, name: base.clinicName },
          locum: { profileId: base.locumProfileId, name: base.locumName },
          hostFeedback: null,
          clinicReview: null,
        };
        byApp.set(applicationId, row);
      }
      return row;
    };

    // Per-clinic / per-locum averages across submitted rows.
    const clinicAgg = new Map<string, { sum: number; n: number; reviews: number }>();
    const locumAgg = new Map<string, { sum: number; n: number; reviews: number }>();
    const addScore = (
      agg: Map<string, { sum: number; n: number; reviews: number }>,
      key: string,
      scores: (number | undefined)[],
    ) => {
      const valid = scores.filter((s): s is number => typeof s === 'number');
      const cur = agg.get(key) ?? { sum: 0, n: 0, reviews: 0 };
      cur.sum += valid.reduce((a, b) => a + b, 0);
      cur.n += valid.length;
      cur.reviews += 1;
      agg.set(key, cur);
    };

    for (const f of feedbacks) {
      const row = ensure(f.applicationId, {
        jobTitle: f.jobPosting.title,
        coverageLabel: coverage(f.jobPosting.startDate, f.jobPosting.endDate),
        hostProfileId: f.jobPosting.hostProfileId,
        clinicName: f.jobPosting.hostProfile?.practiceName?.trim() || 'Clinic',
        locumProfileId: f.locumProfile.id,
        locumName: locumName(f.locumProfile),
      });
      row.hostFeedback = {
        status: f.status,
        needsReview: f.needsReview,
        submittedAt: f.submittedAt?.toISOString() ?? null,
        answers:
          f.status === 'SUBMITTED'
            ? {
                professionalism: f.professionalism,
                communication: f.communication,
                reliability: f.reliability,
                documentation: f.documentation,
                bookAgain: f.bookAgain,
                basedOn: f.basedOn,
                comments: f.comments,
              }
            : null,
      };
      if (f.status === 'SUBMITTED') {
        addScore(locumAgg, f.locumProfile.id, [
          HOST_SCORE[f.professionalism ?? ''],
          HOST_SCORE[f.communication ?? ''],
          HOST_SCORE[f.reliability ?? ''],
          HOST_SCORE[f.documentation ?? ''],
        ]);
      }
    }

    for (const r of reviews) {
      const row = ensure(r.applicationId, {
        jobTitle: r.jobPosting.title,
        coverageLabel: coverage(r.jobPosting.startDate, r.jobPosting.endDate),
        hostProfileId: r.hostProfileId,
        clinicName: r.hostProfile?.practiceName?.trim() || 'Clinic',
        locumProfileId: r.application.locumProfile?.id ?? '',
        locumName: locumName(r.application.locumProfile),
      });
      row.clinicReview = {
        status: r.status,
        needsReview: r.needsReview,
        submittedAt: r.submittedAt?.toISOString() ?? null,
        answers:
          r.status === 'SUBMITTED'
            ? {
                organization: r.organization,
                facilities: r.facilities,
                staffSupport: r.staffSupport,
                postingAccuracy: r.postingAccuracy,
                workAgain: r.workAgain,
                comments: r.comments,
              }
            : null,
      };
      if (r.status === 'SUBMITTED') {
        addScore(clinicAgg, r.hostProfileId, [
          CLINIC_SCORE[r.organization ?? ''],
          CLINIC_SCORE[r.facilities ?? ''],
          CLINIC_SCORE[r.staffSupport ?? ''],
          CLINIC_SCORE[r.postingAccuracy ?? ''],
        ]);
      }
    }

    let items = [...byApp.values()];

    const q = params.q?.trim().toLowerCase();
    if (q) {
      items = items.filter(
        (i) =>
          i.jobTitle.toLowerCase().includes(q) ||
          i.clinic.name.toLowerCase().includes(q) ||
          i.locum.name.toLowerCase().includes(q),
      );
    }

    const needsReview = (i: Row) =>
      Boolean(i.hostFeedback?.needsReview) || Boolean(i.clinicReview?.needsReview);
    const isPending = (i: Row) =>
      i.hostFeedback?.status !== 'SUBMITTED' || i.clinicReview?.status !== 'SUBMITTED';

    const filter = params.filter ?? 'all';
    if (filter === 'needs_review') items = items.filter(needsReview);
    else if (filter === 'pending') items = items.filter(isPending);
    else if (filter === 'complete') items = items.filter((i) => !isPending(i));

    const summary = {
      placements: byApp.size,
      hostSubmitted: feedbacks.filter((f) => f.status === 'SUBMITTED').length,
      hostPending: feedbacks.filter((f) => f.status !== 'SUBMITTED').length,
      clinicSubmitted: reviews.filter((r) => r.status === 'SUBMITTED').length,
      clinicPending: reviews.filter((r) => r.status !== 'SUBMITTED').length,
      needsReview: [...byApp.values()].filter(needsReview).length,
    };

    const toAvg = (agg: Map<string, { sum: number; n: number; reviews: number }>) => {
      const out: Record<string, { avg: number | null; reviews: number }> = {};
      for (const [key, v] of agg) {
        out[key] = { avg: v.n > 0 ? Math.round((v.sum / v.n) * 10) / 10 : null, reviews: v.reviews };
      }
      return out;
    };

    return {
      summary,
      items,
      clinicAverages: toAvg(clinicAgg),
      locumAverages: toAvg(locumAgg),
    };
  }
}

function pickUserAudit(u: { status: UserStatus; role: Role }) {
  return { status: u.status, role: u.role };
}

function extractIp(req: Request): string | undefined {
  const xf = req.headers['x-forwarded-for'];
  if (typeof xf === 'string' && xf.length) return xf.split(',')[0]?.trim();
  return req.ip;
}

function csvEscape(s: string): string {
  if (/[",\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function escapeHtmlText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function mapPool<T>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let next = 0;
  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    async () => {
      while (next < items.length) {
        const idx = next;
        next += 1;
        await fn(items[idx]!);
      }
    },
  );
  await Promise.all(workers);
}
