import type { Job, MyApplication } from '@/lib/api';
import { HOST_PHYSICIAN_GUIDE_HREF, LOCUM_PHYSICIAN_GUIDE_HREF } from '@/lib/resourceGuides';

/**
 * Status-driven "What happens next?" guidance for the host and locum dashboards.
 *
 * The text is intentionally plain and avoids em dashes. Host guidance is derived
 * only from job-level fields (status, application count, accepted coverage) so it
 * stays correct when a job has many applicants at different stages, and when a job
 * is only partly filled.
 */

export type NextStepLink = { label: string; href: string };

export type NextStep = {
  /** Small leading emoji, matching the stage. */
  emoji: string;
  /** Short title for the stage. */
  heading: string;
  /** One line describing what just happened. */
  happened: string;
  /** What the user should expect or do next. */
  next: string;
  /** Relevant actions, guides or forms. */
  links: NextStepLink[];
};

const HOST_RESOURCES_HREF = '/host/resources';
const LOCUM_RESOURCES_HREF = '/locum/resources';

function isJobPastEndDate(job: Job): boolean {
  const end = job.endDate ? new Date(job.endDate) : null;
  if (!end || Number.isNaN(end.getTime())) return false;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return end < today;
}

/** Host guidance for a single job posting, based on its current status and coverage. */
export function getHostJobNextStep(job: Job): NextStep | null {
  const status = String(job.status ?? '').toUpperCase();
  const applicantsHref = `/host/applicants/${job.id}`;
  const hostGuide: NextStepLink = { label: 'View Host Guide', href: HOST_PHYSICIAN_GUIDE_HREF };
  const programGuide: NextStepLink = {
    label: 'GP Locum Program guidelines',
    href: HOST_RESOURCES_HREF,
  };
  const reviewLink: NextStepLink = { label: 'Review applications', href: applicantsHref };
  const gpApplicationLink: NextStepLink = {
    label: 'Open GP Locum Application',
    href: applicantsHref,
  };

  if (status === 'DRAFT') {
    return {
      emoji: '📝',
      heading: 'This job is still a draft',
      happened: 'It is saved but not visible to locums yet.',
      next: 'Post the job to make it live. Verified locums can then see it and apply.',
      links: [hostGuide],
    };
  }

  if (status === 'COMPLETED') {
    return {
      emoji: '🎉',
      heading: 'This assignment is complete',
      happened: 'The shifts for this job have finished.',
      next: 'If this placement was under the GP Locum Program, make sure the claims and payment are handled through the usual MSI process. For placements outside the program, settle payment directly with the locum.',
      links: [hostGuide],
    };
  }

  if (status === 'EXPIRED' || (status === 'ACTIVE' && isJobPastEndDate(job))) {
    return {
      emoji: '⌛',
      heading: 'This job has expired',
      happened: 'The dates for this job have passed, so it is no longer visible to locums.',
      next: 'If you still need coverage, repost the job with new dates.',
      links: [hostGuide],
    };
  }

  const coverage = job.slotCoverage ?? null;
  const hasCoverage =
    job.hasAcceptedLocum === true || (coverage != null && coverage.filled > 0);
  const fullyCovered =
    coverage != null && coverage.total > 0 && coverage.filled >= coverage.total;

  // Fully covered jobs move to SCHEDULED or ONGOING once a locum accepts.
  if (status === 'SCHEDULED' || status === 'ONGOING' || (hasCoverage && fullyCovered)) {
    return {
      emoji: '✅',
      heading: 'Your locum is confirmed',
      happened: 'A locum has accepted the shifts for this job.',
      next: 'If this placement is under the Nova Scotia GP Locum Program, open the GP Locum Application, check the details, sign it and submit it to MSI for approval before the assignment begins. For placements outside the program, agree the clinical and payment details directly with the locum. Any LocumLink match fee is separate from the MSI process.',
      links: [gpApplicationLink, programGuide, hostGuide],
    };
  }

  // Active job that is only partly covered: some shifts matched, others still open.
  if (status === 'ACTIVE' && hasCoverage) {
    return {
      emoji: '✅',
      heading: 'Part of this job is covered',
      happened: 'At least one locum has accepted shifts on this job. The remaining shifts are still open.',
      next: 'For the confirmed shifts, open the GP Locum Application if this placement is under the GP Locum Program and submit it to MSI before the assignment starts. The shifts that are still open keep accepting applications, so you can review and confirm more locums.',
      links: [gpApplicationLink, reviewLink, hostGuide],
    };
  }

  // Active job with applications but nothing confirmed yet.
  if (status === 'ACTIVE' && (job.applicationsCount ?? 0) > 0) {
    return {
      emoji: '👥',
      heading: 'You have applications to review',
      happened: 'One or more locums have applied to this job.',
      next: 'Open the applicants list to review each profile and the shifts they can cover. Shortlist the ones you like to start messaging them. When you are ready, confirm the shifts you want to offer. The locum then needs to accept before the match is final. A job can have several applicants, so you can shortlist and confirm more than one when you have multiple shifts.',
      links: [reviewLink, hostGuide],
    };
  }

  // Active job, no applications yet.
  if (status === 'ACTIVE') {
    return {
      emoji: '✅',
      heading: 'Your job has been published',
      happened: 'Your opportunity is now live and visible to verified locums.',
      next: 'Locums can now apply for your shifts. You will get a notification when someone applies. You can then review each application, shortlist suitable locums and message them before confirming coverage.',
      links: [reviewLink, hostGuide],
    };
  }

  return null;
}

/** Locum guidance for a single application, based on its current status. */
export function getLocumApplicationNextStep(
  app: MyApplication,
  opts: { messagesHref: string },
): NextStep | null {
  const locumGuide: NextStepLink = {
    label: 'View Locum Physician Guide',
    href: LOCUM_PHYSICIAN_GUIDE_HREF,
  };
  const programInfo: NextStepLink = {
    label: 'GP Locum Program information',
    href: LOCUM_RESOURCES_HREF,
  };
  const messageHost: NextStepLink = { label: 'Open messages', href: opts.messagesHref };

  const accepted = app.locumResponse === 'ACCEPTED' || Boolean(app.locumAcceptedAt);

  if (app.status === 'CONFIRMED' && accepted) {
    return {
      emoji: '✅',
      heading: 'Your placement is confirmed',
      happened: 'You have accepted the shifts for this job.',
      next: 'If this placement is funded through the Nova Scotia GP Locum Program, give the host any information they still need for the GP Locum Application and make sure MSI approval is in place before you start. After you finish the assignment, follow the usual billing and claims process to get paid. For placements outside the program, follow the payment arrangements you agreed with the host.',
      links: [messageHost, programInfo, locumGuide],
    };
  }

  if (app.status === 'CONFIRMED' && !accepted) {
    return {
      emoji: '⏳',
      heading: 'The host has offered you shifts',
      happened: 'The host has selected you for shifts on this job.',
      next: 'Review the offered dates, times and pay, then accept or decline below. The placement is only final once you accept.',
      links: [locumGuide],
    };
  }

  if (app.status === 'SHORTLISTED') {
    return {
      emoji: '💬',
      heading: 'You have been shortlisted',
      happened: 'The host is interested in your application.',
      next: 'You can now message the host through LocumLink to discuss the position, your availability and the working arrangements.',
      links: [messageHost, locumGuide],
    };
  }

  if (app.status === 'APPLIED') {
    return {
      emoji: '✅',
      heading: 'Application submitted',
      happened: 'Your application has been sent to the host.',
      next: 'The host will review your application. You will get a notification if you are shortlisted. There is nothing you need to do right now.',
      links: [locumGuide],
    };
  }

  return null;
}
