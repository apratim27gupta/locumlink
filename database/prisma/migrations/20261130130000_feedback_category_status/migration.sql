-- Add triage fields to product feedback: a category (Bug/Suggestion/Other) and a review status (New/Reviewed/Resolved).
CREATE TYPE "FeedbackCategory" AS ENUM ('BUG', 'SUGGESTION', 'OTHER');
CREATE TYPE "FeedbackStatus" AS ENUM ('NEW', 'REVIEWED', 'RESOLVED');

ALTER TABLE "feedback"
  ADD COLUMN "category" "FeedbackCategory" NOT NULL DEFAULT 'OTHER',
  ADD COLUMN "status" "FeedbackStatus" NOT NULL DEFAULT 'NEW';
