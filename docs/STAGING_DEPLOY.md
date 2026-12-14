# Staging deployment (Cloud Run)

Staging and demo now run on **Cloud Run** against a shared **Cloud SQL** Postgres instance. The dedicated staging/demo VMs have been **retired**.

- One-time infra setup (project, Artifact Registry, Cloud SQL, secrets, custom domains): see **[`CLOUDRUN_NONPROD.md`](./CLOUDRUN_NONPROD.md)**.
- This page is the **day-to-day deploy** guide.

> The old VM pieces (systemd services, `scripts/deploy-staging.sh`, and `docker-compose.staging-db.yml`) are obsolete and no longer used for staging. Staging/demo no longer run their own Postgres container; they use Cloud SQL.

## Architecture

```text
staging.locumlink.ca → Cloud Run l2-web-staging
                         └─ rewrites /api/* → l2-api-staging → Cloud SQL db l2_staging

demo.locumlink.ca    → Cloud Run l2-web-demo
                         └─ rewrites /api/* → l2-api-demo    → Cloud SQL db l2_demo

Project:  locumlink-490817
Region:   northamerica-northeast1
Cloud SQL instance: locumlink-nonprod (shared; databases l2_staging and l2_demo)
OTP: NODE_ENV=staging + FIXED_OTP_CODE=000000 on both APIs (no OTP emails)
```

Custom domains are served through the global HTTPS load balancer (direct Cloud Run
domain mapping is not available in `northamerica-northeast1`). See
[`CLOUDRUN_NONPROD.md`](./CLOUDRUN_NONPROD.md#custom-domains).

Production (`locumlink.ca`) is unchanged and is deployed separately.

---

## Day-to-day deploy

1. **On your laptop: push to `staging`.**

   ```bash
   git push origin staging
   ```

2. **Deploy the Cloud Run services** (builds run in Cloud Build, so no local Docker is needed):

   ```bash
   # Web builds bake the public Supabase values into the Next bundle.
   export NEXT_PUBLIC_SUPABASE_URL=...
   export NEXT_PUBLIC_SUPABASE_ANON_KEY=...

   ./scripts/deploy-cloudrun-nonprod.sh staging
   # and, when needed:
   ./scripts/deploy-cloudrun-nonprod.sh demo
   ```

Prerequisites: `gcloud` authenticated (`gcloud auth login`) with access to project
`locumlink-490817`. No local Docker required.

### Deploy modes and flags

| Need | Command |
|------|---------|
| Normal deploy (API + web) | `./scripts/deploy-cloudrun-nonprod.sh staging` |
| API only | `SKIP_WEB=1 ./scripts/deploy-cloudrun-nonprod.sh staging` |
| Web only | `SKIP_API=1 ./scripts/deploy-cloudrun-nonprod.sh staging` |
| Full env replace (rare; bootstrap / Editor accounts) | `FORCE_ENV_REPLACE=1 ENV_VARS_FILE=/path/to/env.yaml ./scripts/deploy-cloudrun-nonprod.sh staging` |

**Env is image-only by default.** Values already set on the Cloud Run service
(including Console-set `STRIPE_*`, `HST_REGISTRATION_NUMBER`, etc.) are the source of
truth and are left untouched. Even with `FORCE_ENV_REPLACE`, Console-owned keys on the
live service win over the YAML file.

---

## Database migrations

**Migrations are applied automatically by deploying the API.** The backend container's
start command runs `prisma migrate deploy` before the server boots
(`backend/Dockerfile`), so each new API image applies any pending migrations against
Cloud SQL on startup.

So for a schema change the flow is just: commit the migration under
`database/prisma/migrations/`, push to `staging`, and deploy
(`./scripts/deploy-cloudrun-nonprod.sh staging`). No separate migrate step or VM SSH is
needed. Watch the new API revision's startup logs to confirm the migration ran.

The DB is **Cloud SQL** (`locumlink-nonprod`), not a Cloud Run container, so data
persists across deploys and scale-to-zero.

---

## OTP on staging / demo

With `FIXED_OTP_CODE=000000` and `NODE_ENV=staging` on both APIs:

- No OTP emails (user or admin)
- Enter **`000000`** at the verify step

Twilio is not required on the non-prod services.

---

## Verify

```bash
# App health (through the custom domain)
curl https://staging.locumlink.ca/api/health
curl https://demo.locumlink.ca/api/health
```

- In the GCP Console, open the latest `l2-api-staging` revision and confirm it is serving
  and that `prisma migrate deploy` succeeded in the startup logs.
- Sign up on staging and confirm data lands in the `l2_staging` database (not prod).
