#!/usr/bin/env bash
# Create or repair the owner/runtime Postgres roles on an existing deployment.
#
#   ./deploy/apply-roles.sh
#   ./deploy/apply-roles.sh --legacy-owner postgres     # upgrade from one role
#   COMPOSE_FILE=deploy/docker-compose.scaled.yml ./deploy/apply-roles.sh
#
# Run it after `docker compose up -d postgres` (or `db`) and before starting the
# API or the migration service. The script uses the superuser credentials from
# deploy/.env through the database container's local socket, moves the objects
# of an old single role to the owner role, and re-applies every grant. It is
# idempotent and can be run against a healthy stack at any time.
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

if [[ -f "$SCRIPT_DIR/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$SCRIPT_DIR/.env"
  set +a
fi

COMPOSE_FILE="${COMPOSE_FILE:-$SCRIPT_DIR/docker-compose.yml}"
LEGACY_OWNER="${DB_LEGACY_OWNER:-}"
TARGET_DB="${POSTGRES_DB:-}"

usage() {
  cat <<'EOF'
Usage: apply-roles.sh [options]

Options:
  --legacy-owner NAME   Old single role that owns an existing database
                        (for example `postgres`); its objects move to the owner.
  --service NAME        Compose database service (default: POSTGRES_SERVICE or postgres)
  --db NAME             Database to grant in (default: POSTGRES_DB, used after a restore)
  --file PATH           Compose file (default: COMPOSE_FILE or deploy/docker-compose.yml)
  -h, --help            Show this help

Environment is read from deploy/.env first; exported values win over the file.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --legacy-owner)
      LEGACY_OWNER="${2:?--legacy-owner needs a role name}"
      shift 2
      ;;
    --service)
      POSTGRES_SERVICE="${2:?--service needs a name}"
      shift 2
      ;;
    --db)
      TARGET_DB="${2:?--db needs a name}"
      shift 2
      ;;
    --file)
      COMPOSE_FILE="${2:?--file needs a path}"
      shift 2
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      echo "apply-roles.sh: unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

POSTGRES_SERVICE="${POSTGRES_SERVICE:-postgres}"
POSTGRES_DB="${POSTGRES_DB:-olb}"
TARGET_DB="${TARGET_DB:-$POSTGRES_DB}"

if [[ "$COMPOSE_FILE" != /* ]]; then
  if [[ -f "$COMPOSE_FILE" ]]; then
    COMPOSE_FILE="$(cd -- "$(dirname -- "$COMPOSE_FILE")" && pwd)/$(basename -- "$COMPOSE_FILE")"
  else
    COMPOSE_FILE="$SCRIPT_DIR/${COMPOSE_FILE#./}"
  fi
fi

if [[ ! -f "$COMPOSE_FILE" ]]; then
  echo "apply-roles.sh: compose file not found: $COMPOSE_FILE" >&2
  exit 1
fi

if [[ -z "${DB_OWNER_USER:-}" || -z "${DB_OWNER_PASSWORD:-}" || -z "${DB_API_USER:-}" || -z "${DB_API_PASSWORD:-}" ]]; then
  echo "apply-roles.sh: DB_OWNER_* and DB_API_* are required; run deploy/init-env.sh first" >&2
  exit 1
fi

echo "applying roles to service '$POSTGRES_SERVICE' in $TARGET_DB"
docker compose -f "$COMPOSE_FILE" exec -T \
  -e DB_LEGACY_OWNER="$LEGACY_OWNER" \
  -e PGDATABASE="$TARGET_DB" \
  "$POSTGRES_SERVICE" sh /opt/olb/roles.sh

echo "roles applied. Start or restart the stack so migrations run as ${DB_OWNER_USER}."
