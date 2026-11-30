-- Persist the full Stripe event body so failed webhooks can be inspected and replayed later.
ALTER TABLE "stripe_webhook_events"
  ADD COLUMN "payload" JSONB;
