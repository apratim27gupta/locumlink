#!/usr/bin/env bash
# DEPRECATED: the dedicated staging VM has been retired.
# Staging now runs on Cloud Run. Deploy with:
#   ./scripts/deploy-cloudrun-nonprod.sh staging
# See docs/STAGING_DEPLOY.md and docs/CLOUDRUN_NONPROD.md.
# This script is kept only for reference and does nothing unless you set
# ALLOW_LEGACY_VM_DEPLOY=1.
#
# Deploy latest staging branch on the dedicated staging VM.
#
# Usage (as root on staging-vm):
#   ./scripts/deploy-staging.sh              # default: pull + build + restart
#   ./scripts/deploy-staging.sh quick        # same as default
#   ./scripts/deploy-staging.sh full         # first deploy / after reboot / deps or schema changed
#   ./scripts/deploy-staging.sh env          # env file edits only — restart services
#   ./scripts/deploy-staging.sh migrate      # pull + migrate + build + restart
#   ./scripts/deploy-staging.sh install      # pull + npm install + build + restart
#
# See docs/STAGING_DEPLOY.md for when to use each mode.
set -euo pipefail

if [ "${ALLOW_LEGACY_VM_DEPLOY:-0}" != "1" ]; then
  echo "DEPRECATED: staging runs on Cloud Run now." >&2
  echo "Use: ./scripts/deploy-cloudrun-nonprod.sh staging" >&2
  echo "(Set ALLOW_LEGACY_VM_DEPLOY=1 to override for an old VM.)" >&2
  exit 1
fi

ROOT="${STAGING_ROOT:-/root/locumlink}"
MODE="${1:-quick}"

cd "$ROOT"

# Root .npmrc may set Windows script-shell; Linux deploys must use bash.
if [ "$(uname -s)" = "Linux" ] && [ -f .npmrc ]; then
  export npm_config_script_shell=/bin/bash
  sed -i '/^script-shell=/d' .npmrc
fi

load_staging_env() {
  set -a
  # shellcheck disable=SC1091
  source <(grep -v '^#' backend/.env.staging | sed 's/^/export /')
  set +a
}

pull_staging() {
  echo "==> Pull latest staging"
  git fetch origin
  git checkout staging
  git pull origin staging
}

ensure_postgres() {
  echo "==> Ensure staging Postgres is up"
  docker compose -f docker-compose.staging-db.yml up -d
}

install_deps() {
  echo "==> Install dependencies"
  npm install
}

migrate_db() {
  echo "==> Migrate staging DB"
  load_staging_env
  npx prisma migrate deploy --schema=database/prisma/schema.prisma
  npx prisma generate --schema=database/prisma/schema.prisma
}

build_apps() {
  echo "==> Build backend + frontend"
  npm run build -w backend
  npm run build -w frontend
}

restart_services() {
  echo "==> Restart app services"
  systemctl restart locumlink-api
  systemctl restart locumlink-web
}

health_check() {
  echo "==> Health check"
  sleep 3
  curl -fsS http://127.0.0.1:3000/api/health
  echo ""
  echo "Staging deploy OK"
}

case "$MODE" in
  quick | --quick)
    pull_staging
    build_apps
    restart_services
    health_check
    ;;
  full | --full)
    ensure_postgres
    pull_staging
    install_deps
    migrate_db
    build_apps
    restart_services
    health_check
    ;;
  env | --env)
    restart_services
    health_check
    ;;
  migrate | --migrate)
    pull_staging
    migrate_db
    build_apps
    restart_services
    health_check
    ;;
  install | --install)
    pull_staging
    install_deps
    build_apps
    restart_services
    health_check
    ;;
  -h | --help)
    sed -n '2,12p' "$0"
    exit 0
    ;;
  *)
    echo "Unknown mode: $MODE (try: quick, full, env, migrate, install)" >&2
    exit 1
    ;;
esac
