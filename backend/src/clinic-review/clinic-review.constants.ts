/** Days after request before a single reminder is sent. */
export const CLINIC_REVIEW_REMINDER_DAYS = 3;

export const CLINIC_REVIEW_RATINGS = [
  'EXCELLENT',
  'GOOD',
  'FAIR',
  'POOR',
  'NA',
] as const;

export const CLINIC_REVIEW_WORK_AGAIN = ['YES', 'MAYBE', 'NO'] as const;

export type ClinicReviewRatingValue = (typeof CLINIC_REVIEW_RATINGS)[number];
export type ClinicReviewWorkAgainValue =
  (typeof CLINIC_REVIEW_WORK_AGAIN)[number];

/** Rating dimensions a locum scores the clinic on. */
export const CLINIC_REVIEW_RATING_FIELDS = [
  'organization',
  'facilities',
  'staffSupport',
  'postingAccuracy',
] as const;

export type ClinicReviewRatingField =
  (typeof CLINIC_REVIEW_RATING_FIELDS)[number];
