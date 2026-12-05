#!/usr/bin/env bash
# Seed the canonical deployment from inside the API container.
#
#   ./deploy/seed.sh league    # catalog + users, create-only (owner role)
#   ./deploy/seed.sh full      # the completed demo game (through the API)
#   ./deploy/seed.sh all
#
# seed-league calls runMigrations, so it must connect as the owner role; the
# API itself runs as the runtime role and cannot create the schema. seed-full
# only calls the API over HTTP and uses the running container's API_URL.
#
# SEED=1 on up.sh does the same for the plain-process path.
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
MODE="${1:-}"
if [[ -f "$SCRIPT_DIR/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$SCRIPT_DIR/.env"
  set +a
fi

COMPOSE_FILE="${COMPOSE_FILE:-$SCRIPT_DIR/docker-compose.yml}"
POSTGRES_SERVICE="${POSTGRES_SERVICE:-postgres}"
POSTGRES_DB="${POSTGRES_DB:-olb}"

case "$MODE" in
  league | full | all) ;;
  *)
    echo "usage: $0 league|full|all" >&2
    exit 2
    ;;
esac

if [[ "$COMPOSE_FILE" != /* ]]; then
  if [[ -f "$COMPOSE_FILE" ]]; then
    COMPOSE_FILE="$(cd -- "$(dirname -- "$COMPOSE_FILE")" && pwd)/$(basename -- "$COMPOSE_FILE")"
  else
    COMPOSE_FILE="$SCRIPT_DIR/${COMPOSE_FILE#./}"
  fi
fi

if [[ -z "${DB_OWNER_USER:-}" || -z "${DB_OWNER_PASSWORD:-}" ]]; then
  echo "seed.sh: DB_OWNER_USER and DB_OWNER_PASSWORD are required; run deploy/init-env.sh" >&2
  exit 1
fi

owner_url="postgres://${DB_OWNER_USER}:${DB_OWNER_PASSWORD}@${POSTGRES_SERVICE}:5432/${POSTGRES_DB}"
compose=(docker compose -f "$COMPOSE_FILE")

seed_league() {
  local var
  for var in SEED_ADMIN_PASSWORD SEED_NORTE_PASSWORD SEED_TIBURONES_PASSWORD SEED_VERIFIER_PASSWORD; do
    if [[ -z "${!var:-}" ]]; then
      echo "seed.sh: league seeding requires $var" >&2
      exit 1
    fi
  done
  echo "==> seeding league catalog and users as ${DB_OWNER_USER}"
  "${compose[@]}" exec -T \
    -e DATABASE_URL="$owner_url" \
    -e SEED_ADMIN_PASSWORD \
    -e SEED_NORTE_PASSWORD \
    -e SEED_TIBURONES_PASSWORD \
    -e SEED_VERIFIER_PASSWORD \
    api node dist/scripts/seed-league.js
}

seed_full() {
  if [[ -z "${SEED_ADMIN_PASSWORD:-}" ]]; then
    echo "seed.sh: full-game seeding requires SEED_ADMIN_PASSWORD" >&2
    exit 1
  fi
  echo "==> seeding the completed demo game through the API"
  "${compose[@]}" exec -T \
    -e API_URL=http://127.0.0.1:3001 \
    -e SEED_ADMIN_PASSWORD \
    api node dist/scripts/seed-full-game.js
}

case "$MODE" in
  league) seed_league ;;
  full) seed_full ;;
  all)
    seed_league
    seed_full
    ;;
esac
