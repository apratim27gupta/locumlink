import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  paginateNotificationEvents,
  parsePaginationParams,
} from '../common/pagination/index.js';
import { PushService } from './push.service.js';
import { EmailService } from './email.service.js';
import { allowsEmailForEvent } from './email-prefs.js';
import { getPlatformTimezone } from '../host/job-schedule.util.js';
import {
  buildL001NewOpportunity,
  buildL002HostConfirmed,
  buildLocumPlacementDatesCopy,
  buildL003ApplicationAccepted,
  buildL004ApplicationDeclined,
  buildL005ShiftReminder48h,
  buildL006ShiftReminderEvening,
  buildL007ShiftReminder2h,
  buildL008NewMessage,
  buildL013AccountWarning,
  buildL012ShiftCancelled,
  buildL015ApplicationSubmitted,
  contactSupportMailtoHref,
  formatLocumDoctorName,
  formatJobDate,
  formatSubmittedAt,
  formatJobDateHostApplicantTitle,
  formatSuspensionReason,
  formatVerificationRejectionReason,
  locumBrowseHref,
  locumMessagesHref,
  L009_LOCUM_ACCOUNT_VERIFIED,
  L010_LOCUM_VERIFICATION_REJECTED,
  L011_LOCUM_ACCOUNT_SUSPENDED,
  L014_LOCUM_PROFILE_REMINDER,
} from './notification-copy.js';
import {
  resolveNotificationActionFields,
  resolveNotificationTitle,
} from './notification-defaults.js';
import { sanitizeNotificationCopy } from './sanitize-notification-copy.js';
import {
  buildH001LocumApplied,
  buildH002LocumAccepted,
  buildH003LocumDeclined,
  buildH004NewMessage,
  buildH010AccountWarning,
  buildH008PostingExpiring,
  buildH009ShiftCancelled,
  buildH012JobPosted,
  formatHostDoctorName,
  formatHostRejectionReason,
  H005_HOST_ACCOUNT_VERIFIED,
  H006_HOST_VERIFICATION_REJECTED,
  H007_HOST_ACCOUNT_SUSPENDED,
  H011_HOST_PROFILE_REMINDER,
  buildH013AvailabilityUpdated,
  hostMessagesHref,
} from './host-notification-copy.js';

export type NotifEventType =
  // Host
  | 'H_001_LOCUM_APPLIED'
  | 'H_002_LOCUM_ACCEPTED'
  | 'H_003_LOCUM_DECLINED'
  | 'H_004_NEW_MESSAGE'
  | 'H_005_ACCOUNT_VERIFIED'
  | 'H_006_ACCOUNT_REJECTED'
  | 'H_007_ACCOUNT_SUSPENDED'
  | 'H_008_POSTING_EXPIRING'
  | 'H_009_SHIFT_CANCELLED'
  | 'H_010_ACCOUNT_WARNING'
  | 'H_011_PROFILE_REMINDER'
  | 'H_012_JOB_POSTED'
  | 'H_013_AVAILABILITY_UPDATED'
  | 'H_014_MATCH_FEE_INVOICED'
  | 'H_015_MATCH_FEE_DUE_SOON'
  | 'H_016_MATCH_FEE_OVERDUE'
  | 'H_017_MATCH_FEE_PAID'
  | 'H_018_MATCH_FEE_REFUND'
  | 'H_019_MATCH_FEE_CANCELLED'
  | 'H_020_PLACEMENT_FEEDBACK_REQUEST'
  | 'H_021_PLACEMENT_FEEDBACK_REMINDER'
  // Locum
  | 'L_001_NEW_OPPORTUNITY'
  | 'L_002_HOST_CONFIRMED'
  | 'L_002_PLACEMENT_DATES'
  | 'L_003_APPLICATION_ACCEPTED'
  | 'L_004_APPLICATION_DECLINED'
  | 'L_005_SHIFT_REMINDER_48H'
  | 'L_006_SHIFT_REMINDER_EVENING'
  | 'L_007_SHIFT_REMINDER_2H'
  | 'L_008_NEW_MESSAGE'
  | 'L_009_ACCOUNT_VERIFIED'
  | 'L_010_ACCOUNT_REJECTED'
  | 'L_011_ACCOUNT_SUSPENDED'
  | 'L_012_SHIFT_CANCELLED'
  | 'L_013_ACCOUNT_WARNING'
  | 'L_014_PROFILE_REMINDER'
  | 'L_015_MATCH_FEE_INFO'
  | 'L_015_APPLICATION_SUBMITTED'
  | 'L_016_PLACEMENT_PAYMENT_CONFIRMED'
  | 'L_017_CLINIC_REVIEW_REQUEST'
  | 'L_018_CLINIC_REVIEW_REMINDER'
  // Shared / system
  | 'U_001_ADMIN_MESSAGE'
  // Admin
  | 'A_001_NEW_HOST_REGISTRATION'
  | 'A_002_NEW_LOCUM_REGISTRATION'
  | 'A_003_CREDENTIAL_UPLOADED'
  | 'A_004_ACCOUNT_FLAGGED';

export type NotificationPriority =
  | 'CRITICAL'
  | 'HIGH'
  | 'MEDIUM'
  | 'NORMAL'
  | 'LOW';

export type NotificationItem = {
  id: string;
  type:
    | 'message'
    | 'application'
    | 'shortlisted'
    | 'reminder'
    | 'account'
    | 'cancellation'
    | 'registration'
    | 'credential'
    | 'flagged';
  category?:
    | 'messages'
    | 'applications'
    | 'reminders'
    | 'account'
    | 'cancellations';
  title: string;
  body: string;
  href: string;
  read: boolean;
  createdAt: string;
  priority?: NotificationPriority;
  actionLabel?: string;
  eventType?: string;
};

/** Absolute link for plain-text emails; follows the same frontend URL as Stripe return links. */
function appUrl(path: string): string {
  const base = (
    process.env.HOST_FRONTEND_URL?.trim() ||
    process.env.ALLOWED_ORIGINS?.split(',')[0]?.trim() ||
    'https://locumlink.ca'
  ).replace(/\/$/, '');
  return `${base}${path}`;
}

/** Escape user-supplied text for safe inclusion in HTML email bodies. */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatCents(cents: number): string {
  return `CA$${(cents / 100).toFixed(2)}`;
}

/** `amountCents` is the total the host pays; `taxCents` is the HST included in it. */
function formatMatchFee(amountCents: number, taxCents?: number): string {
  const total = formatCents(amountCents);
  return taxCents ? `${total} (including ${formatCents(taxCents)} HST)` : total;
}

function eventTypeToCategory(eventType: string): NotificationItem['type'] {
  if (eventType.includes('MESSAGE')) return 'message';
  if (eventType.includes('REMINDER') || eventType.includes('EXPIRING'))
    return 'reminder';
  if (
    eventType.includes('APPLIED') ||
    eventType.includes('ACCEPTED') ||
    eventType.includes('DECLINED') ||
    eventType.includes('CONFIRMED') ||
    eventType.includes('PLACEMENT_FEEDBACK')
  )
    return 'application';
  if (eventType.includes('CANCELLED') || eventType.includes('MATCH_FEE'))
    return 'cancellation';
  if (eventType.includes('REGISTRATION')) return 'registration';
  if (eventType.includes('CREDENTIAL')) return 'credential';
  if (eventType.includes('FLAGGED')) return 'flagged';
  if (
    eventType.includes('VERIFIED') ||
    eventType.includes('REJECTED') ||
    eventType.includes('SUSPENDED')
  )
    return 'account';
  return 'application';
}

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly push: PushService,
    private readonly email: EmailService,
  ) {}

  async create(params: {
    recipientId: string;
    eventType: NotifEventType;
    title: string;
    body: string;
    href: string;
    referenceId?: string;
    referenceType?: string;
    pushTitle?: string;
    pushBody?: string;
    priority?: NotificationPriority;
    actionLabel?: string;
    emailTo?: string;
    emailSubject?: string;
    emailBody?: string;
  }): Promise<void> {
    const title = sanitizeNotificationCopy(params.title);
    const body = sanitizeNotificationCopy(params.body);
    const pushTitle = sanitizeNotificationCopy(
      params.pushTitle ?? params.title,
    );
    const pushBody = sanitizeNotificationCopy(params.pushBody ?? params.body);
    const emailSubject = params.emailSubject
      ? sanitizeNotificationCopy(params.emailSubject)
      : undefined;
    const emailBody = params.emailBody
      ? sanitizeNotificationCopy(params.emailBody)
      : undefined;

    await this.prisma.notificationEvent.create({
      data: {
        recipientId: params.recipientId,
        eventType: params.eventType,
        referenceId: params.referenceId,
        referenceType: params.referenceType,
        payload: {
          title,
          body,
          href: params.href,
          priority: params.priority,
          actionLabel: params.actionLabel,
          eventType: params.eventType,
        },
        deliveryStatus: 'DELIVERED',
        deliveredAt: new Date(),
      },
    });

    await this.push.sendToUser(params.recipientId, {
      title: pushTitle,
      body: pushBody,
      url: params.href,
    });

    if (params.emailTo && emailSubject && emailBody) {
      const user = await this.prisma.user.findUnique({
        where: { id: params.recipientId },
        select: { emailPrefs: true },
      });
      if (!allowsEmailForEvent(user?.emailPrefs, params.eventType)) {
        this.logger.log(
          `Skipping email for ${params.emailTo} (${params.eventType}): user opted out`,
        );
      } else {
        const emailResult = await this.email.send({
          to: params.emailTo,
          subject: emailSubject,
          text: emailBody,
        });
        if (!emailResult.ok) {
          this.logger.error(
            `Notification email failed for ${params.emailTo} (${params.eventType}): ${emailResult.error}`,
          );
        }
      }
    }
  }

  /** L-001: new job posting for verified locums */
  async notifyLocumNewOpportunity(params: {
    recipientId: string;
    recipientEmail: string;
    firstName?: string | null;
    lastName?: string | null;
    jobId: string;
    jobTitle: string;
    startDate?: Date | string | null;
    payPerDay?: number | null;
    city?: string | null;
    province?: string | null;
  }): Promise<void> {
    const copy = buildL001NewOpportunity({
      jobTitle: params.jobTitle,
      payPerDay: params.payPerDay,
    });
    await this.create({
      recipientId: params.recipientId,
      eventType: 'L_001_NEW_OPPORTUNITY',
      title: copy.inAppTitle,
      body: copy.inAppBody,
      href: locumBrowseHref(params.jobId),
      priority: copy.priority,
      actionLabel: copy.actionLabel,
      referenceId: params.jobId,
      referenceType: 'JobPosting',
      emailTo: params.recipientEmail,
      emailSubject: copy.emailSubject,
      emailBody: copy.emailBody,
    });
  }

  /** L-002: host confirmed locum for shift */
  async notifyLocumHostConfirmed(params: {
    recipientId: string;
    recipientEmail: string;
    firstName?: string | null;
    lastName?: string | null;
    jobTitle: string;
    clinicName: string;
    startTime?: string | null;
    endTime?: string | null;
    address?: string | null;
    applicationId: string;
  }): Promise<void> {
    const copy = buildL002HostConfirmed({
      jobTitle: params.jobTitle,
      clinicName: params.clinicName,
    });
    await this.create({
      recipientId: params.recipientId,
      eventType: 'L_002_HOST_CONFIRMED',
      title: copy.inAppTitle,
      body: copy.inAppBody,
      href: '/locum/dashboard',
      priority: copy.priority,
      actionLabel: copy.actionLabel,
      referenceId: params.applicationId,
      referenceType: 'Application',
      emailTo: params.recipientEmail,
      emailSubject: copy.emailSubject,
      emailBody: copy.emailBody,
    });
  }

  /** Notify locum of finalized / updated / cleared placement dates after accept races. */
  async notifyLocumPlacementDates(params: {
    recipientId: string;
    recipientEmail: string;
    jobTitle: string;
    dates: string[];
    kind: 'finalized' | 'updated' | 'cleared';
    applicationId: string;
  }): Promise<void> {
    const dateList = params.dates
      .map((d) => {
        const cal = d.slice(0, 10);
        return formatJobDate(/^\d{4}-\d{2}-\d{2}$/.test(cal) ? `${cal}T12:00:00` : d);
      })
      .filter(Boolean)
      .join(', ');
    const copy = buildLocumPlacementDatesCopy({
      jobTitle: params.jobTitle,
      dateList: dateList || 'none',
      kind: params.kind,
    });
    await this.create({
      recipientId: params.recipientId,
      eventType: 'L_002_PLACEMENT_DATES',
      title: copy.inAppTitle,
      body: copy.inAppBody,
      href: '/locum/dashboard',
      priority: copy.priority,
      actionLabel: copy.actionLabel,
      referenceId: params.applicationId,
      referenceType: 'Application',
      emailTo: params.recipientEmail,
      emailSubject: copy.emailSubject,
      emailBody: copy.emailBody,
    });
  }

  /** L-003: application shortlisted by host */
  async notifyLocumApplicationAccepted(params: {
    recipientId: string;
    recipientEmail: string;
    firstName?: string | null;
    lastName?: string | null;
    jobTitle: string;
    startDate?: Date | string | null;
    applicationId: string;
  }): Promise<void> {
    const doctorName = formatLocumDoctorName(params.firstName, params.lastName);
    const copy = buildL003ApplicationAccepted({
      doctorName,
      jobTitle: params.jobTitle,
      dateStr: formatJobDate(params.startDate),
    });
    await this.create({
      recipientId: params.recipientId,
      eventType: 'L_003_APPLICATION_ACCEPTED',
      title: copy.inAppTitle,
      body: copy.inAppBody,
      href: '/locum/dashboard',
      priority: copy.priority,
      actionLabel: copy.actionLabel,
      referenceId: params.applicationId,
      referenceType: 'Application',
      emailTo: params.recipientEmail,
      emailSubject: copy.emailSubject,
      emailBody: copy.emailBody,
    });
  }

  /** L-015: confirmation to the locum that their application was submitted */
  async notifyLocumApplicationSubmitted(params: {
    recipientId: string;
    recipientEmail: string;
    firstName?: string | null;
    lastName?: string | null;
    jobTitle: string;
    clinicName?: string | null;
    submittedAt: Date;
    applicationId: string;
  }): Promise<void> {
    const copy = buildL015ApplicationSubmitted({
      doctorName: formatLocumDoctorName(params.firstName, params.lastName),
      jobTitle: params.jobTitle,
      clinicName: params.clinicName?.trim() ?? '',
      submittedAtStr: formatSubmittedAt(params.submittedAt, getPlatformTimezone()),
    });
    await this.create({
      recipientId: params.recipientId,
      eventType: 'L_015_APPLICATION_SUBMITTED',
      title: copy.inAppTitle,
      body: copy.inAppBody,
      href: '/locum/dashboard',
      priority: copy.priority,
      actionLabel: copy.actionLabel,
      referenceId: params.applicationId,
      referenceType: 'Application',
      emailTo: params.recipientEmail,
      emailSubject: copy.emailSubject,
      emailBody: copy.emailBody,
    });
  }

  /** L-004: application declined by host */
  async notifyLocumApplicationDeclined(params: {
    recipientId: string;
    recipientEmail: string;
    firstName?: string | null;
    lastName?: string | null;
    jobTitle: string;
    applicationId: string;
  }): Promise<void> {
    const doctorName = formatLocumDoctorName(params.firstName, params.lastName);
    const copy = buildL004ApplicationDeclined({
      doctorName,
      jobTitle: params.jobTitle,
    });
    await this.create({
      recipientId: params.recipientId,
      eventType: 'L_004_APPLICATION_DECLINED',
      title: copy.inAppTitle,
      body: copy.inAppBody,
      href: '/locum/browse',
      priority: copy.priority,
      actionLabel: copy.actionLabel,
      referenceId: params.applicationId,
      referenceType: 'Application',
      emailTo: params.recipientEmail,
      emailSubject: copy.emailSubject,
      emailBody: copy.emailBody,
    });
  }

  /** L-005: shift reminder 48 hours before */
  async notifyLocumShiftReminder48h(params: {
    recipientId: string;
    recipientEmail: string;
    firstName?: string | null;
    lastName?: string | null;
    clinicName: string;
    startDate: Date | string;
    startTime?: string | null;
    applicationId: string;
  }): Promise<void> {
    const doctorName = formatLocumDoctorName(params.firstName, params.lastName);
    const copy = buildL005ShiftReminder48h({
      doctorName,
      clinicName: params.clinicName,
      dateStr: formatJobDate(params.startDate),
      timeStr: params.startTime?.trim() ?? '',
    });
    await this.create({
      recipientId: params.recipientId,
      eventType: 'L_005_SHIFT_REMINDER_48H',
      title: copy.inAppTitle,
      body: copy.inAppBody,
      href: '/locum/dashboard',
      priority: copy.priority,
      actionLabel: copy.actionLabel,
      referenceId: params.applicationId,
      referenceType: 'Application',
      emailTo: params.recipientEmail,
      emailSubject: copy.emailSubject,
      emailBody: copy.emailBody,
    });
  }

  /** L-006: evening-before shift reminder */
  async notifyLocumShiftReminderEvening(params: {
    recipientId: string;
    recipientEmail: string;
    firstName?: string | null;
    lastName?: string | null;
    clinicName: string;
    startTime?: string | null;
    applicationId: string;
  }): Promise<void> {
    const doctorName = formatLocumDoctorName(params.firstName, params.lastName);
    const copy = buildL006ShiftReminderEvening({
      doctorName,
      clinicName: params.clinicName,
      timeStr: params.startTime?.trim() ?? '',
    });
    await this.create({
      recipientId: params.recipientId,
      eventType: 'L_006_SHIFT_REMINDER_EVENING',
      title: copy.inAppTitle,
      body: copy.inAppBody,
      href: '/locum/dashboard',
      priority: copy.priority,
      actionLabel: copy.actionLabel,
      referenceId: params.applicationId,
      referenceType: 'Application',
      emailTo: params.recipientEmail,
      emailSubject: copy.emailSubject,
      emailBody: copy.emailBody,
    });
  }

  /** L-007: shift reminder 2 hours before */
  async notifyLocumShiftReminder2h(params: {
    recipientId: string;
    recipientEmail: string;
    firstName?: string | null;
    lastName?: string | null;
    clinicName: string;
    startTime?: string | null;
    applicationId: string;
  }): Promise<void> {
    const doctorName = formatLocumDoctorName(params.firstName, params.lastName);
    const copy = buildL007ShiftReminder2h({
      doctorName,
      clinicName: params.clinicName,
      timeStr: params.startTime?.trim() ?? '',
    });
    await this.create({
      recipientId: params.recipientId,
      eventType: 'L_007_SHIFT_REMINDER_2H',
      title: copy.inAppTitle,
      body: copy.inAppBody,
      href: '/locum/dashboard',
      priority: copy.priority,
      actionLabel: copy.actionLabel,
      referenceId: params.applicationId,
      referenceType: 'Application',
      emailTo: params.recipientEmail,
      emailSubject: copy.emailSubject,
      emailBody: copy.emailBody,
    });
  }

  /** L-008: new message received */
  async notifyLocumNewMessage(params: {
    recipientId: string;
    recipientEmail: string;
    senderId: string;
    hostFirstName?: string | null;
    hostLastName?: string | null;
    jobTitle: string;
    startDate?: Date | string | null;
    messageId: string;
  }): Promise<void> {
    const hostName =
      [params.hostFirstName, params.hostLastName]
        .filter(Boolean)
        .join(' ')
        .trim() || 'Host';
    const copy = buildL008NewMessage({
      hostName,
      jobTitle: params.jobTitle,
      startDateStr: formatJobDate(params.startDate),
    });
    await this.create({
      recipientId: params.recipientId,
      eventType: 'L_008_NEW_MESSAGE',
      title: copy.inAppTitle,
      body: copy.inAppBody,
      href: locumMessagesHref(params.senderId),
      priority: copy.priority,
      actionLabel: copy.actionLabel,
      referenceId: params.messageId,
      referenceType: 'Message',
      emailTo: params.recipientEmail,
      emailSubject: copy.emailSubject,
      emailBody: copy.emailBody,
    });
  }

  /** L-012: host cancelled a confirmed shift */
  async notifyLocumShiftCancelled(params: {
    recipientId: string;
    recipientEmail: string;
    firstName?: string | null;
    lastName?: string | null;
    clinicName: string;
    jobTitle: string;
    startDate?: Date | string | null;
    jobId: string;
  }): Promise<void> {
    const doctorName = formatLocumDoctorName(params.firstName, params.lastName);
    const copy = buildL012ShiftCancelled({
      doctorName,
      clinicName: params.clinicName,
      dateStr: formatJobDate(params.startDate),
      jobTitle: params.jobTitle,
    });
    await this.create({
      recipientId: params.recipientId,
      eventType: 'L_012_SHIFT_CANCELLED',
      title: copy.inAppTitle,
      body: copy.inAppBody,
      href: '/locum/browse',
      priority: copy.priority,
      actionLabel: copy.actionLabel,
      referenceId: params.jobId,
      referenceType: 'JobPosting',
      emailTo: params.recipientEmail,
      emailSubject: copy.emailSubject,
      emailBody: copy.emailBody,
    });
  }

  /** L-009: locum credential verification approved — in-app, push, and email. */
  async notifyLocumAccountVerified(params: {
    recipientId: string;
    recipientEmail: string;
    firstName?: string | null;
    lastName?: string | null;
    referenceId?: string;
  }): Promise<void> {
    const copy = L009_LOCUM_ACCOUNT_VERIFIED;
    await this.create({
      recipientId: params.recipientId,
      eventType: 'L_009_ACCOUNT_VERIFIED',
      title: copy.inAppTitle,
      body: copy.inAppBody,
      href: copy.browseHref,
      priority: copy.priority,
      actionLabel: copy.actionLabel,
      referenceId: params.referenceId,
      referenceType: 'LocumProfile',
      pushTitle: copy.inAppTitle,
      pushBody: copy.inAppBody,
      emailTo: params.recipientEmail,
      emailSubject: copy.emailSubject,
      emailBody: copy.emailBody,
    });
  }

  /** L-010: locum credential verification rejected — in-app, push, and email. */
  async notifyLocumVerificationRejected(params: {
    recipientId: string;
    recipientEmail: string;
    firstName?: string | null;
    lastName?: string | null;
    rejectionReason?: string | null;
    referenceId?: string;
  }): Promise<void> {
    const copy = L010_LOCUM_VERIFICATION_REJECTED;
    await this.create({
      recipientId: params.recipientId,
      eventType: 'L_010_ACCOUNT_REJECTED',
      title: copy.inAppTitle,
      body: copy.inAppBody,
      href: copy.profileHref,
      priority: copy.priority,
      actionLabel: copy.actionLabel,
      referenceId: params.referenceId,
      referenceType: 'LocumProfile',
      pushTitle: copy.inAppTitle,
      pushBody: copy.inAppBody,
      emailTo: params.recipientEmail,
      emailSubject: copy.emailSubject,
      emailBody: copy.emailBody,
    });
  }

  /** L-011: locum account suspended by admin — in-app, push, and email. */
  async notifyLocumAccountSuspended(params: {
    recipientId: string;
    recipientEmail: string;
    suspensionNote?: string | null;
    referenceId?: string;
  }): Promise<void> {
    const copy = L011_LOCUM_ACCOUNT_SUSPENDED;
    await this.create({
      recipientId: params.recipientId,
      eventType: 'L_011_ACCOUNT_SUSPENDED',
      title: copy.inAppTitle,
      body: copy.inAppBody,
      href: contactSupportMailtoHref(),
      priority: copy.priority,
      actionLabel: copy.actionLabel,
      referenceId: params.referenceId,
      referenceType: 'User',
      pushTitle: copy.inAppTitle,
      pushBody: copy.inAppBody,
      emailTo: params.recipientEmail,
      emailSubject: copy.emailSubject,
      emailBody: copy.emailBody,
    });
  }

  /** L-013: locum account warning by admin — in-app, push, and email. */
  async notifyLocumAccountWarning(params: {
    recipientId: string;
    recipientEmail: string;
    warningNote: string;
    referenceId?: string;
  }): Promise<void> {
    const copy = buildL013AccountWarning({
      warningNote: params.warningNote,
    });
    await this.create({
      recipientId: params.recipientId,
      eventType: 'L_013_ACCOUNT_WARNING',
      title: copy.inAppTitle,
      body: copy.inAppBody,
      href: contactSupportMailtoHref(),
      priority: copy.priority,
      actionLabel: copy.actionLabel,
      referenceId: params.referenceId,
      referenceType: 'User',
      pushTitle: copy.inAppTitle,
      pushBody: copy.inAppBody,
      emailTo: params.recipientEmail,
      emailSubject: copy.emailSubject,
      emailBody: copy.emailBody,
    });
  }

  /** L-014: admin reminder to complete locum profile. */
  async notifyLocumProfileReminder(params: {
    recipientId: string;
    recipientEmail: string;
    channel: 'email' | 'notification';
    referenceId?: string;
  }): Promise<void> {
    const copy = L014_LOCUM_PROFILE_REMINDER;
    if (params.channel === 'email') {
      const user = await this.prisma.user.findUnique({
        where: { id: params.recipientId },
        select: { emailPrefs: true },
      });
      if (!allowsEmailForEvent(user?.emailPrefs, 'L_014_PROFILE_REMINDER')) {
        this.logger.log(
          `Skipping profile reminder email for ${params.recipientEmail}: user opted out`,
        );
        return;
      }
      const emailResult = await this.email.send({
        to: params.recipientEmail,
        subject: copy.emailSubject,
        text: copy.emailBody,
      });
      if (!emailResult.ok) {
        this.logger.error(
          `Profile reminder email failed for ${params.recipientEmail}: ${emailResult.error}`,
        );
        throw new Error(emailResult.error || 'Failed to send reminder email');
      }
      return;
    }
    await this.create({
      recipientId: params.recipientId,
      eventType: 'L_014_PROFILE_REMINDER',
      title: copy.inAppTitle,
      body: copy.inAppBody,
      href: copy.profileHref,
      priority: copy.priority,
      actionLabel: copy.actionLabel,
      referenceId: params.referenceId,
      referenceType: 'User',
      pushTitle: copy.inAppTitle,
      pushBody: copy.inAppBody,
    });
  }

  /** H-001: locum applied to host posting */
  async notifyHostLocumApplied(params: {
    recipientId: string;
    recipientEmail: string;
    locumFirstName?: string | null;
    locumLastName?: string | null;
    jobId: string;
    jobTitle: string;
    startDate?: Date | string | null;
    applicationId: string;
  }): Promise<void> {
    const locumName = formatLocumDoctorName(
      params.locumFirstName,
      params.locumLastName,
    );
    const copy = buildH001LocumApplied({
      locumName,
      jobTitle: params.jobTitle,
      dateStr: formatJobDate(params.startDate),
      titleDateStr: formatJobDateHostApplicantTitle(params.startDate),
    });
    await this.create({
      recipientId: params.recipientId,
      eventType: 'H_001_LOCUM_APPLIED',
      title: copy.inAppTitle,
      body: copy.inAppBody,
      href: `/host/applicants/${params.jobId}`,
      priority: copy.priority,
      actionLabel: copy.actionLabel,
      referenceId: params.applicationId,
      referenceType: 'Application',
      emailTo: params.recipientEmail,
      emailSubject: copy.emailSubject,
      emailBody: copy.emailBody,
    });
  }

  /** H-002: locum accepted confirmed placement */
  async notifyHostLocumAccepted(params: {
    recipientId: string;
    recipientEmail: string;
    locumFirstName?: string | null;
    locumLastName?: string | null;
    startDate?: Date | string | null;
    applicationId: string;
  }): Promise<void> {
    const locumName = formatLocumDoctorName(
      params.locumFirstName,
      params.locumLastName,
    );
    const copy = buildH002LocumAccepted({
      locumName,
      dateStr: formatJobDate(params.startDate),
    });
    await this.create({
      recipientId: params.recipientId,
      eventType: 'H_002_LOCUM_ACCEPTED',
      title: copy.inAppTitle,
      body: copy.inAppBody,
      href: '/host/dashboard',
      priority: copy.priority,
      actionLabel: copy.actionLabel,
      referenceId: params.applicationId,
      referenceType: 'Application',
      emailTo: params.recipientEmail,
      emailSubject: copy.emailSubject,
      emailBody: copy.emailBody,
    });
  }

  /** H-003: locum declined confirmed placement */
  async notifyHostLocumDeclined(params: {
    recipientId: string;
    recipientEmail: string;
    locumFirstName?: string | null;
    locumLastName?: string | null;
    startDate?: Date | string | null;
    applicationId: string;
    jobId: string;
  }): Promise<void> {
    const locumName = formatLocumDoctorName(
      params.locumFirstName,
      params.locumLastName,
    );
    const copy = buildH003LocumDeclined({
      locumName,
      dateStr: formatJobDate(params.startDate),
    });
    await this.create({
      recipientId: params.recipientId,
      eventType: 'H_003_LOCUM_DECLINED',
      title: copy.inAppTitle,
      body: copy.inAppBody,
      href: '/host/dashboard',
      priority: copy.priority,
      actionLabel: copy.actionLabel,
      referenceId: params.applicationId,
      referenceType: 'Application',
      emailTo: params.recipientEmail,
      emailSubject: copy.emailSubject,
      emailBody: copy.emailBody,
    });
  }

  /** H-013: locum updated availability on an open application */
  async notifyHostAvailabilityUpdated(params: {
    recipientId: string;
    recipientEmail: string;
    locumFirstName?: string | null;
    locumLastName?: string | null;
    jobId: string;
    jobTitle: string;
    applicationId: string;
    availabilityKind: 'FULL' | 'PARTIAL';
    dayCount: number;
  }): Promise<void> {
    const locumName = formatLocumDoctorName(
      params.locumFirstName,
      params.locumLastName,
    );
    const copy = buildH013AvailabilityUpdated({
      locumName,
      jobTitle: params.jobTitle,
      kind: params.availabilityKind,
      dayCount: params.dayCount,
    });
    await this.create({
      recipientId: params.recipientId,
      eventType: 'H_013_AVAILABILITY_UPDATED',
      title: copy.inAppTitle,
      body: copy.inAppBody,
      href: `/host/applicants/${params.jobId}`,
      priority: copy.priority,
      actionLabel: copy.actionLabel,
      referenceId: params.applicationId,
      referenceType: 'Application',
      emailTo: params.recipientEmail,
      emailSubject: copy.emailSubject,
      emailBody: copy.emailBody,
    });
  }

  /** H-009: last-minute cancellation (<24h) — host alert on locum decline. */
  async notifyHostShiftCancelled(params: {
    recipientId: string;
    recipientEmail: string;
    startDate?: Date | string | null;
    clinicName: string;
    cancelledBy: string;
    reason: string;
    jobId: string;
  }): Promise<void> {
    const copy = buildH009ShiftCancelled({
      dateStr: formatJobDate(params.startDate),
      clinicName: params.clinicName,
      cancelledBy: params.cancelledBy,
      reason: params.reason,
    });
    await this.create({
      recipientId: params.recipientId,
      eventType: 'H_009_SHIFT_CANCELLED',
      title: copy.inAppTitle,
      body: copy.inAppBody,
      href: '/host/dashboard?postJob=1',
      priority: copy.priority,
      actionLabel: copy.actionLabel,
      referenceId: params.jobId,
      referenceType: 'JobPosting',
      emailTo: params.recipientEmail,
      emailSubject: copy.emailSubject,
      emailBody: copy.emailBody,
    });
  }

  /** H-004: new message from locum */
  async notifyHostNewMessage(params: {
    recipientId: string;
    recipientEmail: string;
    senderId: string;
    locumName: string;
    jobTitle: string;
    preview: string;
    messageId: string;
  }): Promise<void> {
    const copy = buildH004NewMessage({
      locumName: params.locumName,
      jobTitle: params.jobTitle,
    });
    await this.create({
      recipientId: params.recipientId,
      eventType: 'H_004_NEW_MESSAGE',
      title: copy.inAppTitle,
      body: copy.inAppBody,
      href: hostMessagesHref(params.senderId),
      priority: copy.priority,
      actionLabel: copy.actionLabel,
      referenceId: params.messageId,
      referenceType: 'Message',
      emailTo: params.recipientEmail,
      emailSubject: copy.emailSubject,
      emailBody: copy.emailBody,
    });
  }

  /** H-005: host account verified */
  async notifyHostAccountVerified(params: {
    recipientId: string;
    recipientEmail: string;
    contactFirstName?: string | null;
    contactLastName?: string | null;
    referenceId?: string;
  }): Promise<void> {
    const hostName = formatHostDoctorName(
      params.contactFirstName,
      params.contactLastName,
    );
    const copy = H005_HOST_ACCOUNT_VERIFIED;
    await this.create({
      recipientId: params.recipientId,
      eventType: 'H_005_ACCOUNT_VERIFIED',
      title: copy.inAppTitle,
      body: copy.inAppBody,
      href: copy.postJobHref,
      priority: copy.priority,
      actionLabel: copy.actionLabel,
      referenceId: params.referenceId,
      referenceType: 'HostProfile',
      emailTo: params.recipientEmail,
      emailSubject: copy.emailSubject,
      emailBody: copy.emailBody(hostName),
    });
  }

  /** H-006: host verification rejected */
  async notifyHostVerificationRejected(params: {
    recipientId: string;
    recipientEmail: string;
    contactFirstName?: string | null;
    contactLastName?: string | null;
    rejectionReason?: string | null;
    referenceId?: string;
  }): Promise<void> {
    const hostName = formatHostDoctorName(
      params.contactFirstName,
      params.contactLastName,
    );
    const reason = formatHostRejectionReason(params.rejectionReason);
    const copy = H006_HOST_VERIFICATION_REJECTED;
    await this.create({
      recipientId: params.recipientId,
      eventType: 'H_006_ACCOUNT_REJECTED',
      title: copy.inAppTitle,
      body: copy.inAppBody,
      href: copy.profileHref,
      priority: copy.priority,
      actionLabel: copy.actionLabel,
      referenceId: params.referenceId,
      referenceType: 'HostProfile',
      emailTo: params.recipientEmail,
      emailSubject: copy.emailSubject,
      emailBody: copy.emailBody(hostName, reason),
    });
  }

  /** H-007: host account suspended */
  async notifyHostAccountSuspended(params: {
    recipientId: string;
    recipientEmail: string;
    suspensionNote?: string | null;
    referenceId?: string;
  }): Promise<void> {
    const reason = formatSuspensionReason(params.suspensionNote);
    const copy = H007_HOST_ACCOUNT_SUSPENDED;
    await this.create({
      recipientId: params.recipientId,
      eventType: 'H_007_ACCOUNT_SUSPENDED',
      title: copy.inAppTitle,
      body: copy.inAppBody,
      href: contactSupportMailtoHref(),
      priority: copy.priority,
      actionLabel: copy.actionLabel,
      referenceId: params.referenceId,
      referenceType: 'User',
      emailTo: params.recipientEmail,
      emailSubject: copy.emailSubject,
      emailBody: copy.emailBody(reason),
    });
  }

  /** H-010: host account warning by admin — in-app, push, and email. */
  async notifyHostAccountWarning(params: {
    recipientId: string;
    recipientEmail: string;
    warningNote: string;
    referenceId?: string;
  }): Promise<void> {
    const copy = buildH010AccountWarning({
      warningNote: params.warningNote,
    });
    await this.create({
      recipientId: params.recipientId,
      eventType: 'H_010_ACCOUNT_WARNING',
      title: copy.inAppTitle,
      body: copy.inAppBody,
      href: contactSupportMailtoHref(),
      priority: copy.priority,
      actionLabel: copy.actionLabel,
      referenceId: params.referenceId,
      referenceType: 'User',
      pushTitle: copy.inAppTitle,
      pushBody: copy.inAppBody,
      emailTo: params.recipientEmail,
      emailSubject: copy.emailSubject,
      emailBody: copy.emailBody,
    });
  }

  /** H-011: admin reminder to complete host profile. */
  async notifyHostProfileReminder(params: {
    recipientId: string;
    recipientEmail: string;
    channel: 'email' | 'notification';
    referenceId?: string;
  }): Promise<void> {
    const copy = H011_HOST_PROFILE_REMINDER;
    if (params.channel === 'email') {
      const user = await this.prisma.user.findUnique({
        where: { id: params.recipientId },
        select: { emailPrefs: true },
      });
      if (!allowsEmailForEvent(user?.emailPrefs, 'H_011_PROFILE_REMINDER')) {
        this.logger.log(
          `Skipping profile reminder email for ${params.recipientEmail}: user opted out`,
        );
        return;
      }
      const emailResult = await this.email.send({
        to: params.recipientEmail,
        subject: copy.emailSubject,
        text: copy.emailBody,
      });
      if (!emailResult.ok) {
        this.logger.error(
          `Profile reminder email failed for ${params.recipientEmail}: ${emailResult.error}`,
        );
        throw new Error(emailResult.error || 'Failed to send reminder email');
      }
      return;
    }
    await this.create({
      recipientId: params.recipientId,
      eventType: 'H_011_PROFILE_REMINDER',
      title: copy.inAppTitle,
      body: copy.inAppBody,
      href: copy.profileHref,
      priority: copy.priority,
      actionLabel: copy.actionLabel,
      referenceId: params.referenceId,
      referenceType: 'User',
      pushTitle: copy.inAppTitle,
      pushBody: copy.inAppBody,
    });
  }

  /** H-012: host confirmation that their job posting is live */
  async notifyHostJobPosted(params: {
    recipientId: string;
    recipientEmail: string;
    jobId: string;
    jobTitle: string;
    startDate?: Date | string | null;
  }): Promise<void> {
    const copy = buildH012JobPosted({
      jobTitle: params.jobTitle,
      dateStr: formatJobDate(params.startDate),
    });
    await this.create({
      recipientId: params.recipientId,
      eventType: 'H_012_JOB_POSTED',
      title: copy.inAppTitle,
      body: copy.inAppBody,
      href: `/host/jobs/${params.jobId}/edit`,
      priority: copy.priority,
      actionLabel: copy.actionLabel,
      referenceId: params.jobId,
      referenceType: 'JobPosting',
      emailTo: params.recipientEmail,
      emailSubject: copy.emailSubject,
      emailBody: copy.emailBody,
    });
  }

  /** H-008: posting expiring in 48 hours */
  async notifyHostPostingExpiring(params: {
    recipientId: string;
    recipientEmail: string;
    jobId: string;
    jobTitle: string;
    startDate?: Date | string | null;
  }): Promise<void> {
    const copy = buildH008PostingExpiring({
      dateStr: formatJobDate(params.startDate),
      jobTitle: params.jobTitle,
    });
    await this.create({
      recipientId: params.recipientId,
      eventType: 'H_008_POSTING_EXPIRING',
      title: copy.inAppTitle,
      body: copy.inAppBody,
      href: `/host/jobs/${params.jobId}/edit`,
      priority: copy.priority,
      actionLabel: copy.actionLabel,
      referenceId: params.jobId,
      referenceType: 'JobPosting',
      emailTo: params.recipientEmail,
      emailSubject: copy.emailSubject,
      emailBody: copy.emailBody,
    });
  }

  async getNotifications(
    userId: string,
    _role: string,
    query: Record<string, unknown> = {},
  ): Promise<{
    items: NotificationItem[];
    nextCursor: string | null;
    hasNextPage: boolean;
    total?: number;
  }> {
    const pagination = parsePaginationParams(query, 20);
    pagination.direction = 'desc';
    const unreadOnly =
      query.unreadOnly === 'true' ||
      query.unreadOnly === true ||
      query.unread === 'true' ||
      query.unread === true;

    const page = await paginateNotificationEvents(
      this.prisma,
      { recipientId: userId, unreadOnly },
      pagination,
    );

    const notifications: NotificationItem[] = page.items.map((e) => {
      const payload = (e.payload ?? {}) as {
        title?: string;
        body?: string;
        href?: string;
        priority?: NotificationPriority;
        actionLabel?: string;
        eventType?: string;
      };
      const resolved = resolveNotificationActionFields(e.eventType, payload);
      return {
        id: e.id,
        type: eventTypeToCategory(e.eventType),
        title: sanitizeNotificationCopy(
          resolveNotificationTitle(e.eventType, payload.title),
        ),
        body: sanitizeNotificationCopy(payload.body ?? ''),
        href: resolved.href,
        read: e.deliveryStatus === 'READ',
        createdAt: e.sentAt.toISOString(),
        priority: payload.priority,
        actionLabel: resolved.actionLabel,
        eventType: payload.eventType ?? e.eventType,
      };
    });

    const unreadCount = await this.prisma.notificationEvent.count({
      where: { recipientId: userId, deliveryStatus: { not: 'READ' } },
    });

    return {
      items: notifications,
      nextCursor: page.nextCursor,
      hasNextPage: page.hasNextPage,
      total: unreadCount,
    };
  }

  async markAllRead(userId: string): Promise<void> {
    await this.prisma.notificationEvent.updateMany({
      where: { recipientId: userId, deliveryStatus: { not: 'READ' } },
      data: { deliveryStatus: 'READ' },
    });
  }

  async markRead(userId: string, notifId: string): Promise<void> {
    await this.prisma.notificationEvent.updateMany({
      where: { id: notifId, recipientId: userId },
      data: { deliveryStatus: 'READ' },
    });
  }

  async notifyHostMatchFeeInvoiced(params: {
    recipientId: string;
    recipientEmail: string;
    jobTitle: string;
    dueAt: Date;
    invoiceId: string;
    applicationId: string;
    amountCents: number;
    taxCents?: number;
  }): Promise<void> {
    const dueStr = params.dueAt.toLocaleDateString('en-CA');
    const fee = formatMatchFee(params.amountCents, params.taxCents);
    await this.create({
      recipientId: params.recipientId,
      eventType: 'H_014_MATCH_FEE_INVOICED',
      title: 'Match fee invoice due',
      body: `A ${fee} LocumLink match fee is due for ${params.jobTitle} by ${dueStr}. Pay from Match Fees when ready.`,
      href: '/host/invoices',
      priority: 'HIGH',
      actionLabel: 'View Invoice',
      referenceId: params.invoiceId,
      referenceType: 'MatchFeeInvoice',
      emailTo: params.recipientEmail,
      emailSubject: `Match fee invoice: ${params.jobTitle}`,
      emailBody: `Your locum confirmed the match for ${params.jobTitle}. The ${fee} LocumLink match fee is due by ${dueStr}. Sign in to pay from Match Fees.`,
    });
  }

  /** Half→full after placement: new top-up invoice or bumped unpaid primary. */
  async notifyHostMatchFeeTierTopUp(params: {
    recipientId: string;
    recipientEmail: string;
    jobTitle: string;
    dueAt: Date;
    invoiceId: string;
    applicationId: string;
    amountCents: number;
    taxCents?: number;
    updatedExisting: boolean;
  }): Promise<void> {
    const dueStr = params.dueAt.toLocaleDateString('en-CA');
    const fee = formatMatchFee(params.amountCents, params.taxCents);
    const title = params.updatedExisting
      ? 'Match fee updated to full-day tier'
      : 'Additional match fee due';
    const body = params.updatedExisting
      ? `After the placement ended, claimed hours reached the full-day tier. Your match fee for ${params.jobTitle} is now ${fee}, due by ${dueStr}.`
      : `After the placement ended, claimed hours reached the full-day tier. An additional ${fee} LocumLink match fee is due for ${params.jobTitle} by ${dueStr}.`;
    await this.create({
      recipientId: params.recipientId,
      eventType: 'H_014_MATCH_FEE_INVOICED',
      title,
      body,
      href: '/host/invoices',
      priority: 'HIGH',
      actionLabel: 'View Invoice',
      referenceId: params.invoiceId,
      referenceType: 'MatchFeeInvoice',
      emailTo: params.recipientEmail,
      emailSubject: `${title}: ${params.jobTitle}`,
      emailBody: `${body} Sign in to pay from Match Fees.`,
    });
  }

  async notifyHostMatchFeeOverdue(params: {
    recipientId: string;
    recipientEmail: string;
    jobTitle: string;
    invoiceId: string;
    amountCents: number;
    taxCents?: number;
  }): Promise<void> {
    const fee = formatMatchFee(params.amountCents, params.taxCents);
    await this.create({
      recipientId: params.recipientId,
      eventType: 'H_016_MATCH_FEE_OVERDUE',
      title: 'Match fee overdue',
      body: `Your ${fee} match fee for ${params.jobTitle} is overdue. Please pay from Match Fees.`,
      href: '/host/invoices',
      priority: 'CRITICAL',
      actionLabel: 'Pay Match Fee',
      referenceId: params.invoiceId,
      referenceType: 'MatchFeeInvoice',
      emailTo: params.recipientEmail,
      emailSubject: `Overdue match fee: ${params.jobTitle}`,
      emailBody: `Your ${fee} LocumLink match fee for ${params.jobTitle} is overdue. Please sign in and pay from Match Fees.`,
    });
  }

  async notifyHostMatchFeePaid(params: {
    recipientId: string;
    recipientEmail: string;
    jobTitle: string;
    invoiceId: string;
    amountCents: number;
    taxCents?: number;
  }): Promise<void> {
    const fee = formatMatchFee(params.amountCents, params.taxCents);
    await this.create({
      recipientId: params.recipientId,
      eventType: 'H_017_MATCH_FEE_PAID',
      title: 'Match fee received',
      body: `We received your ${fee} match fee for ${params.jobTitle}. Thank you.`,
      href: '/host/invoices',
      priority: 'NORMAL',
      actionLabel: 'View Receipt',
      referenceId: params.invoiceId,
      referenceType: 'MatchFeeInvoice',
      emailTo: params.recipientEmail,
      emailSubject: `Match fee paid: ${params.jobTitle}`,
      emailBody: `Thank you. Your ${fee} LocumLink match fee for ${params.jobTitle} has been recorded.`,
    });
  }

  async notifyHostMatchFeePaymentReminder(params: {
    recipientId: string;
    recipientEmail: string;
    jobTitle: string;
    jobPostingId: string;
    dueAt: Date;
    invoiceId: string;
    /** Secret that lets the emailed pay link mint Stripe checkout without sign-in. */
    payToken?: string;
    amountCents: number;
    taxCents?: number;
    currency?: string;
    issuedAt?: Date;
    locumName?: string;
    status: 'PENDING' | 'OVERDUE';
    sendEmail: boolean;
    sendNotification: boolean;
  }): Promise<void> {
    const dueStr = params.dueAt.toLocaleDateString('en-CA', {
      timeZone: getPlatformTimezone(),
    });
    const fee = formatMatchFee(params.amountCents, params.taxCents);
    const overdue = params.status === 'OVERDUE';
    const title = overdue ? 'Match fee overdue reminder' : 'Match fee payment reminder';
    const body = overdue
      ? `Your ${fee} match fee for ${params.jobTitle} was due by ${dueStr}. Please pay from Match Fees.`
      : `Reminder: your ${fee} match fee for ${params.jobTitle} is due by ${dueStr}.`;
    const eventType = overdue ? 'H_016_MATCH_FEE_OVERDUE' : 'H_015_MATCH_FEE_DUE_SOON';
    const invoiceHref = `/host/invoices?invoiceId=${encodeURIComponent(params.invoiceId)}`;
    // One-hop pay link: opens the app, mints a fresh Stripe session, redirects to Stripe.
    // The token lets the host pay straight from the email without signing in first.
    const payQuery = params.payToken
      ? `?t=${encodeURIComponent(params.payToken)}`
      : '';
    const payHref = `/host/invoices/${encodeURIComponent(params.invoiceId)}/pay${payQuery}`;
    const payUrl = appUrl(payHref);
    const emailSubject = `${title}: ${params.jobTitle}`;

    // Richer payment summary for the email.
    const currency = params.currency ?? 'CAD';
    const taxCents = params.taxCents ?? 0;
    const subtotalStr = formatCents(params.amountCents - taxCents);
    const taxStr = formatCents(taxCents);
    const totalStr = formatCents(params.amountCents);
    const invoiceRef = params.invoiceId.slice(-8).toUpperCase();
    const issuedStr = params.issuedAt
      ? params.issuedAt.toLocaleDateString('en-CA')
      : null;
    const locumTrimmed = params.locumName?.trim();
    const physician = locumTrimmed
      ? /^dr\.?\s/i.test(locumTrimmed)
        ? locumTrimmed
        : `Dr. ${locumTrimmed}`
      : 'Assigned locum';
    const dayMs = 86_400_000;
    const diffDays = Math.round((params.dueAt.getTime() - Date.now()) / dayMs);
    const dueContext = overdue
      ? diffDays <= -1
        ? `${Math.abs(diffDays)} day${Math.abs(diffDays) === 1 ? '' : 's'} overdue`
        : 'overdue'
      : diffDays <= 0
        ? 'due today'
        : `due in ${diffDays} day${diffDays === 1 ? '' : 's'}`;

    // Label/value rows shared by the text and HTML renderings.
    const summaryRows: Array<[string, string]> = [
      ['Physician', physician],
      ['Position', params.jobTitle],
      ['Invoice', `#${invoiceRef}`],
      ...(issuedStr ? [['Issued', issuedStr] as [string, string]] : []),
      ['Due', `${dueStr} (${dueContext})`],
      ['Match fee', subtotalStr],
      ['HST', taxStr],
      ['Total due', `${totalStr} ${currency}`],
    ];

    const explainer =
      'This match fee is charged when a locum is confirmed for your posting. ' +
      'Once paid, your invoice is marked paid and a receipt is available in Match Fees.';
    const signInNote = params.payToken
      ? 'Pay now takes you straight to secure checkout — no sign-in needed. Viewing the invoice will ask you to sign in.'
      : 'You will be asked to sign in if you are not already.';

    const emailBody = [
      body,
      '',
      'Payment summary',
      ...summaryRows.map(([label, value]) => `  ${label}: ${value}`),
      '',
      `Pay now: ${payUrl}`,
      '',
      `View invoice: ${appUrl(invoiceHref)}`,
      '',
      explainer,
      signInNote,
    ].join('\n');

    const summaryHtmlRows = summaryRows
      .map(([label, value], i) => {
        const emphasize = label === 'Total due';
        const weight = emphasize ? 'font-weight:bold;' : '';
        const border = i === 0 ? '' : 'border-top:1px solid #E5E7EB;';
        return (
          `<tr>` +
          `<td style="padding:8px 12px;${border}font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#64748b">${escapeHtml(label)}</td>` +
          `<td style="padding:8px 12px;${border}font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#1f2937;text-align:right;${weight}">${escapeHtml(value)}</td>` +
          `</tr>`
        );
      })
      .join('');

    const emailHtml = [
      `<p style="font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5;color:#1f2937">${escapeHtml(body)}</p>`,
      `<table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:collapse;width:100%;max-width:440px;border:1px solid #E5E7EB;border-radius:8px;margin:16px 0">${summaryHtmlRows}</table>`,
      `<p style="margin:20px 0"><a href="${payUrl}" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;padding:12px 28px;border-radius:8px;font-family:Arial,Helvetica,sans-serif;font-size:16px;font-weight:bold">Pay now (${escapeHtml(totalStr)})</a>` +
        `&nbsp;&nbsp;<a href="${appUrl(invoiceHref)}" style="display:inline-block;background:#ffffff;color:#4f46e5;text-decoration:none;padding:12px 28px;border:1px solid #4f46e5;border-radius:8px;font-family:Arial,Helvetica,sans-serif;font-size:16px;font-weight:bold">View invoice</a></p>`,
      `<p style="font-family:Arial,Helvetica,sans-serif;font-size:13px;line-height:1.6;color:#64748b">${escapeHtml(explainer)}<br>${escapeHtml(signInNote)}</p>`,
    ].join('\n');

    if (params.sendNotification) {
      await this.create({
        recipientId: params.recipientId,
        eventType,
        title,
        body,
        href: invoiceHref,
        priority: overdue ? 'CRITICAL' : 'HIGH',
        actionLabel: 'Pay Match Fee',
        referenceId: params.invoiceId,
        referenceType: 'MatchFeeInvoice',
      });
    }

    if (params.sendEmail) {
      const user = await this.prisma.user.findUnique({
        where: { id: params.recipientId },
        select: { emailPrefs: true },
      });
      if (allowsEmailForEvent(user?.emailPrefs, eventType)) {
        await this.email.send({
          to: params.recipientEmail,
          subject: emailSubject,
          text: emailBody,
          html: emailHtml,
        });
      }
    }
  }

  async notifyHostMatchFeeRefund(params: {
    recipientId: string;
    recipientEmail: string;
    jobTitle: string;
    invoiceId: string;
    /** Total refund amount in cents (fee + HST). */
    amountCents: number;
  }): Promise<void> {
    const amount = formatCents(params.amountCents);
    const timing =
      `${amount} will be refunded to your original payment method in about 10-14 business days.`;
    await this.create({
      recipientId: params.recipientId,
      eventType: 'H_018_MATCH_FEE_REFUND',
      title: 'Match fee refund approved',
      body: `Your match fee refund for ${params.jobTitle} was approved. ${timing}`,
      href: '/host/invoices',
      priority: 'MEDIUM',
      actionLabel: 'View Invoice',
      referenceId: params.invoiceId,
      referenceType: 'MatchFeeInvoice',
      emailTo: params.recipientEmail,
      emailSubject: `Match fee refund approved: ${params.jobTitle}`,
      emailBody: `LocumLink approved your match fee refund for ${params.jobTitle}. ${timing}`,
    });
  }

  async notifyHostMatchFeeCancelled(params: {
    recipientId: string;
    recipientEmail: string;
    jobTitle: string;
    reason: string;
    invoiceId: string;
  }): Promise<void> {
    await this.create({
      recipientId: params.recipientId,
      eventType: 'H_019_MATCH_FEE_CANCELLED',
      title: 'Match fee updated after cancellation',
      body: `${params.reason} (${params.jobTitle})`,
      href: '/host/invoices',
      priority: 'MEDIUM',
      actionLabel: 'View Invoice',
      referenceId: params.invoiceId,
      referenceType: 'MatchFeeInvoice',
      emailTo: params.recipientEmail,
      emailSubject: `Match fee update: ${params.jobTitle}`,
      emailBody: `${params.reason}`,
    });
  }

  async notifyLocumMatchFeeInfo(params: {
    recipientId: string;
    recipientEmail: string;
    jobTitle: string;
    applicationId: string;
  }): Promise<void> {
    await this.create({
      recipientId: params.recipientId,
      eventType: 'L_015_MATCH_FEE_INFO',
      title: 'Placement confirmed',
      body: `You accepted ${params.jobTitle}. LocumLink is free for locums; the host pays the platform match fee.`,
      href: '/locum/dashboard',
      priority: 'LOW',
      actionLabel: 'View Dashboard',
      referenceId: params.applicationId,
      referenceType: 'Application',
      emailTo: params.recipientEmail,
      emailSubject: `Placement confirmed: ${params.jobTitle}`,
      emailBody: `You accepted ${params.jobTitle}. LocumLink is free for locums. The host pays the platform match fee.`,
    });
  }

  /** L-016: host paid the match fee for this locum's placement */
  async notifyLocumMatchFeePaid(params: {
    recipientId: string;
    recipientEmail: string;
    firstName?: string | null;
    lastName?: string | null;
    jobTitle: string;
    clinicName: string;
    invoiceId: string;
  }): Promise<void> {
    const doctorName = formatLocumDoctorName(params.firstName, params.lastName);
    const at = params.clinicName ? ` at ${params.clinicName}` : '';
    await this.create({
      recipientId: params.recipientId,
      eventType: 'L_016_PLACEMENT_PAYMENT_CONFIRMED',
      title: 'Placement payment confirmed',
      body: `The host has paid the LocumLink match fee for ${params.jobTitle}${at}. Your placement is all set.`,
      href: '/locum/dashboard',
      priority: 'NORMAL',
      actionLabel: 'View Placement',
      referenceId: params.invoiceId,
      referenceType: 'MatchFeeInvoice',
      emailTo: params.recipientEmail,
      emailSubject: `Placement payment confirmed: ${params.jobTitle}`,
      emailBody: `Hello ${doctorName}, The host has paid the LocumLink match fee for ${params.jobTitle}${at}, so your placement is all set. You do not need to do anything. LocumLink is free for locums. You can view the shift details from My Applications in Locum Link.`,
    });
  }
}
