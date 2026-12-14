import { randomBytes } from 'node:crypto';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type {
  ClinicReviewRating,
  ClinicReviewWorkAgain,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { EmailService } from '../notifications/email.service.js';
import { allowsEmailForEvent } from '../notifications/email-prefs.js';
import { formatJobDate } from '../notifications/notification-copy.js';
import { buildClinicReviewRequestEmail } from './clinic-review-copy.js';
import { CLINIC_REVIEW_REMINDER_DAYS } from './clinic-review.constants.js';
import type { SubmitClinicReviewDto } from './clinic-review.dto.js';

function newAccessToken(): string {
  return randomBytes(24).toString('base64url');
}

function appOrigin(config: ConfigService): string {
  return (
    config.get<string>('LOCUM_FRONTEND_URL')?.trim() ||
    config.get<string>('HOST_FRONTEND_URL')?.trim() ||
    config.get<string>('ALLOWED_ORIGINS')?.split(',')[0]?.trim() ||
    process.env.LOCUM_FRONTEND_URL?.trim() ||
    process.env.HOST_FRONTEND_URL?.trim() ||
    process.env.ALLOWED_ORIGINS?.split(',')[0]?.trim() ||
    'https://locumlink.ca'
  ).replace(/\/$/, '');
}

function coverageLabel(
  startDate: Date | string | null | undefined,
  endDate: Date | string | null | undefined,
): string {
  const start = formatJobDate(startDate);
  const end = formatJobDate(endDate);
  if (start && end && start !== end) return `${start} - ${end}`;
  return start || end || 'Your coverage dates';
}

function needsReviewFromAnswers(answers: {
  organization: ClinicReviewRating;
  facilities: ClinicReviewRating;
  staffSupport: ClinicReviewRating;
  postingAccuracy: ClinicReviewRating;
  workAgain: ClinicReviewWorkAgain;
}): boolean {
  const ratings = [
    answers.organization,
    answers.facilities,
    answers.staffSupport,
    answers.postingAccuracy,
  ];
  return ratings.some((r) => r === 'POOR') || answers.workAgain === 'NO';
}

@Injectable()
export class ClinicReviewService {
  private readonly logger = new Logger(ClinicReviewService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notif: NotificationsService,
    private readonly email: EmailService,
    private readonly config: ConfigService,
  ) {}

  /**
   * For each accepted application on newly COMPLETED postings, create a PENDING
   * clinic review (if missing) and notify the locum once.
   */
  async requestReviewsForCompletedPostings(
    jobPostingIds: string[],
  ): Promise<void> {
    const ids = [...new Set(jobPostingIds.filter(Boolean))];
    if (ids.length === 0) return;

    const apps = await this.prisma.application.findMany({
      where: {
        jobPostingId: { in: ids },
        jobPosting: { status: 'COMPLETED', isDeleted: false },
        OR: [{ locumResponse: 'ACCEPTED' }, { locumAcceptedAt: { not: null } }],
      },
      select: {
        id: true,
        jobPostingId: true,
        jobPosting: {
          select: {
            id: true,
            startDate: true,
            endDate: true,
            hostProfileId: true,
            hostProfile: { select: { practiceName: true } },
          },
        },
        locumProfile: {
          select: {
            user: { select: { id: true, email: true, emailPrefs: true } },
          },
        },
      },
    });

    for (const app of apps) {
      const locumUserId = app.locumProfile?.user?.id;
      const hostProfileId = app.jobPosting.hostProfileId;
      if (!locumUserId || !hostProfileId) continue;

      const existing = await this.prisma.clinicReview.findUnique({
        where: { applicationId: app.id },
        select: { id: true },
      });
      if (existing) continue;

      try {
        const accessToken = newAccessToken();
        const row = await this.prisma.clinicReview.create({
          data: {
            applicationId: app.id,
            jobPostingId: app.jobPostingId,
            locumUserId,
            hostProfileId,
            accessToken,
            status: 'PENDING',
          },
        });
        await this.notifyLocumRequest({
          applicationId: app.id,
          accessToken,
          locumUserId,
          locumEmail: app.locumProfile?.user?.email,
          emailPrefs: app.locumProfile?.user?.emailPrefs,
          clinicName:
            app.jobPosting.hostProfile?.practiceName?.trim() || 'The clinic',
          coverageLabel: coverageLabel(
            app.jobPosting.startDate,
            app.jobPosting.endDate,
          ),
          reminder: false,
        });
        void row;
      } catch (err) {
        this.logger.warn(
          `Clinic review create skipped for application ${app.id}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
  }

  /** Daily: one reminder for PENDING reviews older than N days. */
  async sendPendingReminders(): Promise<number> {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - CLINIC_REVIEW_REMINDER_DAYS);

    const pending = await this.prisma.clinicReview.findMany({
      where: {
        status: 'PENDING',
        reminderSentAt: null,
        requestedAt: { lte: cutoff },
      },
      select: {
        id: true,
        applicationId: true,
        accessToken: true,
        locumUserId: true,
        locumUser: { select: { email: true, emailPrefs: true } },
        jobPosting: {
          select: {
            startDate: true,
            endDate: true,
            hostProfile: { select: { practiceName: true } },
          },
        },
      },
      take: 200,
    });

    let sent = 0;
    for (const row of pending) {
      try {
        await this.notifyLocumRequest({
          applicationId: row.applicationId,
          accessToken: row.accessToken,
          locumUserId: row.locumUserId,
          locumEmail: row.locumUser?.email,
          emailPrefs: row.locumUser?.emailPrefs,
          clinicName:
            row.jobPosting.hostProfile?.practiceName?.trim() || 'The clinic',
          coverageLabel: coverageLabel(
            row.jobPosting.startDate,
            row.jobPosting.endDate,
          ),
          reminder: true,
        });
        await this.prisma.clinicReview.update({
          where: { id: row.id },
          data: { reminderSentAt: new Date() },
        });
        sent += 1;
      } catch (err) {
        this.logger.error(`Clinic review reminder failed for ${row.id}`, err);
      }
    }
    return sent;
  }

  async getForLocum(locumUserId: string, applicationId: string) {
    const row = await this.loadAuthorizedRow(locumUserId, applicationId);
    return this.toPayload(row);
  }

  /** Email-link access: no login required when token matches. */
  async getByAccessToken(applicationId: string, accessToken: string) {
    const row = await this.loadByAccessToken(applicationId, accessToken);
    return this.toPayload(row);
  }

  async submitForLocum(
    locumUserId: string,
    applicationId: string,
    dto: SubmitClinicReviewDto,
  ) {
    const row = await this.loadAuthorizedRow(locumUserId, applicationId);
    return this.submitAnswers(row.id, row.status, dto);
  }

  async submitByAccessToken(
    applicationId: string,
    accessToken: string,
    dto: SubmitClinicReviewDto,
  ) {
    const row = await this.loadByAccessToken(applicationId, accessToken);
    return this.submitAnswers(row.id, row.status, dto);
  }

  private async submitAnswers(
    rowId: string,
    status: 'PENDING' | 'SUBMITTED',
    dto: SubmitClinicReviewDto,
  ) {
    if (status === 'SUBMITTED') {
      const existing = await this.prisma.clinicReview.findUniqueOrThrow({
        where: { id: rowId },
        include: this.payloadInclude,
      });
      return this.toPayload(existing);
    }

    const answers = {
      organization: dto.organization as ClinicReviewRating,
      facilities: dto.facilities as ClinicReviewRating,
      staffSupport: dto.staffSupport as ClinicReviewRating,
      postingAccuracy: dto.postingAccuracy as ClinicReviewRating,
      workAgain: dto.workAgain as ClinicReviewWorkAgain,
    };

    const updated = await this.prisma.clinicReview.update({
      where: { id: rowId },
      data: {
        ...answers,
        comments: dto.comments?.trim() || null,
        status: 'SUBMITTED',
        submittedAt: new Date(),
        needsReview: needsReviewFromAnswers(answers),
      },
      include: this.payloadInclude,
    });

    return this.toPayload(updated);
  }

  private readonly payloadInclude = {
    jobPosting: {
      select: {
        title: true,
        startDate: true,
        endDate: true,
        hostProfile: { select: { practiceName: true } },
      },
    },
  } as const;

  private async loadByAccessToken(applicationId: string, accessToken: string) {
    const token = accessToken?.trim();
    if (!token) {
      throw new UnauthorizedException('Review link is missing its access token.');
    }
    const row = await this.prisma.clinicReview.findUnique({
      where: { applicationId },
      include: this.payloadInclude,
    });
    if (!row || row.accessToken !== token) {
      throw new UnauthorizedException(
        'This review link is invalid or has expired.',
      );
    }
    return row;
  }

  private async loadAuthorizedRow(locumUserId: string, applicationId: string) {
    const row = await this.prisma.clinicReview.findUnique({
      where: { applicationId },
      include: this.payloadInclude,
    });
    if (!row) {
      const app = await this.prisma.application.findUnique({
        where: { id: applicationId },
        select: {
          id: true,
          jobPosting: { select: { status: true } },
          locumProfile: { select: { userId: true } },
        },
      });
      if (!app) throw new NotFoundException('Review request not found.');
      if (app.locumProfile?.userId !== locumUserId) {
        throw new ForbiddenException('You cannot view this review form.');
      }
      if (app.jobPosting.status !== 'COMPLETED') {
        throw new BadRequestException(
          'The review is available after the placement ends.',
        );
      }
      throw new NotFoundException(
        'A review has not been requested for this placement yet.',
      );
    }
    if (row.locumUserId !== locumUserId) {
      throw new ForbiddenException('You cannot view this review form.');
    }
    return row;
  }

  private toPayload(
    row: Awaited<ReturnType<ClinicReviewService['loadAuthorizedRow']>>,
  ) {
    const clinicName =
      row.jobPosting.hostProfile?.practiceName?.trim() || 'The clinic';
    return {
      applicationId: row.applicationId,
      status: row.status,
      submittedAt: row.submittedAt,
      clinicName,
      jobTitle: row.jobPosting.title,
      coverageLabel: coverageLabel(
        row.jobPosting.startDate,
        row.jobPosting.endDate,
      ),
      answers:
        row.status === 'SUBMITTED'
          ? {
              organization: row.organization,
              facilities: row.facilities,
              staffSupport: row.staffSupport,
              postingAccuracy: row.postingAccuracy,
              workAgain: row.workAgain,
              comments: row.comments,
            }
          : null,
    };
  }

  private async notifyLocumRequest(params: {
    applicationId: string;
    accessToken: string;
    locumUserId: string;
    locumEmail?: string | null;
    emailPrefs?: unknown;
    clinicName: string;
    coverageLabel: string;
    reminder: boolean;
  }): Promise<void> {
    const formPath = `/locum/feedback/${encodeURIComponent(params.applicationId)}?t=${encodeURIComponent(params.accessToken)}`;
    const formUrl = `${appOrigin(this.config)}${formPath}`;
    const eventType = params.reminder
      ? 'L_018_CLINIC_REVIEW_REMINDER'
      : 'L_017_CLINIC_REVIEW_REQUEST';
    const title = params.reminder
      ? 'Reminder: review the clinic'
      : 'How was your placement at the clinic?';
    const body = params.reminder
      ? `Please share brief confidential feedback about ${params.clinicName} (${params.coverageLabel}).`
      : `Take about 2 minutes to share confidential feedback about ${params.clinicName} (${params.coverageLabel}).`;

    await this.notif.create({
      recipientId: params.locumUserId,
      eventType,
      title,
      body,
      href: formPath,
      priority: params.reminder ? 'NORMAL' : 'MEDIUM',
      actionLabel: 'Share your review',
      referenceId: params.applicationId,
      referenceType: 'Application',
    });

    if (!params.locumEmail) return;
    if (!allowsEmailForEvent(params.emailPrefs, eventType)) {
      this.logger.log(
        `Skipping clinic review email for ${params.locumEmail} (${eventType}): opted out`,
      );
      return;
    }

    const copy = buildClinicReviewRequestEmail({
      clinicName: params.clinicName,
      coverageLabel: params.coverageLabel,
      formUrl,
      reminder: params.reminder,
    });
    const result = await this.email.send({
      to: params.locumEmail,
      subject: copy.subject,
      text: copy.text,
      html: copy.html,
    });
    if (!result.ok) {
      this.logger.error(
        `Clinic review email failed for ${params.locumEmail}: ${result.error}`,
      );
    }
  }
}
