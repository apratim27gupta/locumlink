-- Locum review of the host clinic for a completed placement match (mirror of placement_feedback).
CREATE TYPE "ClinicReviewRating" AS ENUM ('EXCELLENT', 'GOOD', 'FAIR', 'POOR', 'NA');
CREATE TYPE "ClinicReviewWorkAgain" AS ENUM ('YES', 'MAYBE', 'NO');

CREATE TABLE "clinic_review" (
  "id" TEXT NOT NULL,
  "application_id" TEXT NOT NULL,
  "job_posting_id" TEXT NOT NULL,
  "locum_user_id" TEXT NOT NULL,
  "host_profile_id" TEXT NOT NULL,
  "access_token" TEXT NOT NULL,
  "status" "PlacementFeedbackStatus" NOT NULL DEFAULT 'PENDING',
  "organization" "ClinicReviewRating",
  "facilities" "ClinicReviewRating",
  "staff_support" "ClinicReviewRating",
  "posting_accuracy" "ClinicReviewRating",
  "work_again" "ClinicReviewWorkAgain",
  "comments" TEXT,
  "needs_review" BOOLEAN NOT NULL DEFAULT false,
  "requested_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "submitted_at" TIMESTAMP(3),
  "reminder_sent_at" TIMESTAMP(3),
  CONSTRAINT "clinic_review_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "clinic_review_application_id_key" ON "clinic_review"("application_id");
CREATE UNIQUE INDEX "clinic_review_access_token_key" ON "clinic_review"("access_token");
CREATE INDEX "clinic_review_status_requested_at_idx" ON "clinic_review"("status", "requested_at");
CREATE INDEX "clinic_review_locum_user_id_status_idx" ON "clinic_review"("locum_user_id", "status");
CREATE INDEX "clinic_review_host_profile_id_status_idx" ON "clinic_review"("host_profile_id", "status");
CREATE INDEX "clinic_review_job_posting_id_idx" ON "clinic_review"("job_posting_id");
CREATE INDEX "clinic_review_needs_review_submitted_at_idx" ON "clinic_review"("needs_review", "submitted_at");

ALTER TABLE "clinic_review"
  ADD CONSTRAINT "clinic_review_application_id_fkey" FOREIGN KEY ("application_id") REFERENCES "applications"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "clinic_review"
  ADD CONSTRAINT "clinic_review_job_posting_id_fkey" FOREIGN KEY ("job_posting_id") REFERENCES "job_postings"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "clinic_review"
  ADD CONSTRAINT "clinic_review_locum_user_id_fkey" FOREIGN KEY ("locum_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "clinic_review"
  ADD CONSTRAINT "clinic_review_host_profile_id_fkey" FOREIGN KEY ("host_profile_id") REFERENCES "host_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
