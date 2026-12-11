import { VerificationStatus } from '@prisma/client';
import { decideCredentialAdminNotification } from './cpsns-verified.js';

describe('decideCredentialAdminNotification', () => {
  const base = {
    previousStatus: null as VerificationStatus | null,
    cpsnsNumberChanged: false,
    cpsnsDocumentChanged: false,
    profileSubmittedForReview: true,
  };

  it('sends a single credential email on first submission even when both CPSNS number and document are provided', () => {
    // Regression: a brand-new user used to receive two "CPSNS updated" mails
    // (number + document) for one setup.
    expect(
      decideCredentialAdminNotification({
        ...base,
        previousStatus: null,
        cpsnsNumberChanged: true,
        cpsnsDocumentChanged: true,
      }),
    ).toEqual({ kind: 'credential' });
  });

  it('treats a previously UNVERIFIED profile as a first submission', () => {
    expect(
      decideCredentialAdminNotification({
        ...base,
        previousStatus: VerificationStatus.UNVERIFIED,
        cpsnsNumberChanged: true,
      }),
    ).toEqual({ kind: 'credential' });
  });

  it('treats a previously REJECTED profile as a first submission', () => {
    expect(
      decideCredentialAdminNotification({
        ...base,
        previousStatus: VerificationStatus.REJECTED,
      }),
    ).toEqual({ kind: 'credential' });
  });

  it('sends nothing on a first save that is not submittable', () => {
    expect(
      decideCredentialAdminNotification({
        ...base,
        previousStatus: null,
        profileSubmittedForReview: false,
      }),
    ).toEqual({ kind: 'none' });
  });

  it('sends nothing when an already-pending profile is re-saved without CPSNS changes', () => {
    // Regression: every re-save used to re-email admins for the same user.
    expect(
      decideCredentialAdminNotification({
        ...base,
        previousStatus: VerificationStatus.PENDING_REVIEW,
        profileSubmittedForReview: true,
      }),
    ).toEqual({ kind: 'none' });
  });

  it('notifies once when a pending profile changes its CPSNS number', () => {
    expect(
      decideCredentialAdminNotification({
        ...base,
        previousStatus: VerificationStatus.PENDING_REVIEW,
        cpsnsNumberChanged: true,
        cpsnsDocumentChanged: true,
      }),
    ).toEqual({ kind: 'cpsns', changeType: 'number' });
  });

  it('notifies about a document change when only the document changed on a verified profile', () => {
    expect(
      decideCredentialAdminNotification({
        ...base,
        previousStatus: VerificationStatus.VERIFIED,
        cpsnsNumberChanged: false,
        cpsnsDocumentChanged: true,
      }),
    ).toEqual({ kind: 'cpsns', changeType: 'document' });
  });

  it('sends nothing when a verified profile is re-saved with no CPSNS change', () => {
    expect(
      decideCredentialAdminNotification({
        ...base,
        previousStatus: VerificationStatus.VERIFIED,
      }),
    ).toEqual({ kind: 'none' });
  });
});
