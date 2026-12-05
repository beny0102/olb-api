#!/usr/bin/env bash
# Restore a pg_dump custom-format archive into a target database.
#
#   ./deploy/restore.sh deploy/backups/olb-20261105-030000.dump --db olb_restore_test
#   RESTORE_DB=olb_restore_test ./deploy/restore.sh deploy/backups/olb-20261105-030000.dump
#   ./deploy/restore.sh dump.dump --db olb --force
#   BACKUP_AGE_IDENTITY=key.txt ./deploy/restore.sh olb-20261105-030000.dump.age --db olb_restore_test
#
# The archive is decrypted and read with `pg_restore --list` BEFORE the target is
# created or cleaned, so a corrupt file cannot leave a partial database. The live
# database is never overwritten unless --force is passed. The dump is restored as
# the owner role; creating the target database needs the cluster superuser.
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [[ -f "$SCRIPT_DIR/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$SCRIPT_DIR/.env"
  set +a
fi

COMPOSE_FILE="${COMPOSE_FILE:-$SCRIPT_DIR/docker-compose.yml}"
POSTGRES_SERVICE="${POSTGRES_SERVICE:-postgres}"
POSTGRES_DB="${POSTGRES_DB:-olb}"
RESTORE_USER="${RESTORE_USER:-${DB_OWNER_USER:-${POSTGRES_USER:-postgres}}}"
RESTORE_ADMIN_USER="${RESTORE_ADMIN_USER:-${POSTGRES_SUPERUSER:-${POSTGRES_USER:-postgres}}}"
RESTORE_DB="${RESTORE_DB:-}"
RESTORE_CONTAINER="${RESTORE_CONTAINER:-}"
RESTORE_FILE="${RESTORE_FILE:-}"
BACKUP_AGE_IDENTITY="${BACKUP_AGE_IDENTITY:-}"
FORCE=0
decrypted=""

usage() {
  cat <<'EOF'
Usage: restore.sh DUMP [options]

Options:
  --db NAME          Target database (required; or set RESTORE_DB)
  --container NAME   Restore into this container instead of the compose service
  --service NAME     Compose database service (default: POSTGRES_SERVICE or postgres)
  --force            Allow restoring over the live database
  -h, --help         Show this help

Environment is read from deploy/.env first:
  RESTORE_DB            Same as --db
  RESTORE_CONTAINER     Same as --container
  RESTORE_FILE          Dump path, when it is not the first argument
  BACKUP_AGE_IDENTITY   age identity file, required for a .dump.age backup
  DB_OWNER_USER         Role that owns the restored objects (default: POSTGRES_USER)
  POSTGRES_SUPERUSER    Role that creates the target database (default: POSTGRES_USER)
  POSTGRES_DB           Live database name guarded by --force (default: olb)
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --db)
      RESTORE_DB="${2:?--db needs a name}"
      shift 2
      ;;
    --container)
      RESTORE_CONTAINER="${2:?--container needs a name}"
      shift 2
      ;;
    --service)
      POSTGRES_SERVICE="${2:?--service needs a name}"
      shift 2
      ;;
    --force)
      FORCE=1
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    --*)
      echo "unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
    *)
      if [[ -n "$RESTORE_FILE" ]]; then
        echo "unexpected argument: $1" >&2
        exit 2
      fi
      RESTORE_FILE="$1"
      shift
      ;;
  esac
done

if [[ "$COMPOSE_FILE" != /* ]]; then
  if [[ -f "$COMPOSE_FILE" ]]; then
    COMPOSE_FILE="$(cd -- "$(dirname -- "$COMPOSE_FILE")" && pwd)/$(basename -- "$COMPOSE_FILE")"
  else
    COMPOSE_FILE="$SCRIPT_DIR/${COMPOSE_FILE#./}"
  fi
fi

if [[ -z "$RESTORE_FILE" ]]; then
  echo "a dump file is required" >&2
  usage >&2
  exit 2
fi
if [[ ! -f "$RESTORE_FILE" ]]; then
  echo "dump not found: $RESTORE_FILE" >&2
  exit 1
fi
if [[ -z "$RESTORE_DB" ]]; then
  echo "RESTORE_DB (or --db) is required" >&2
  usage >&2
  exit 2
fi
if ! [[ "$RESTORE_DB" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]]; then
  echo "invalid database name: $RESTORE_DB" >&2
  exit 2
fi
case "$RESTORE_DB" in
  postgres | template0 | template1)
    echo "refusing to restore into the cluster database '$RESTORE_DB'" >&2
    exit 1
    ;;
esac
if [[ "$RESTORE_DB" == "$POSTGRES_DB" && "$FORCE" != "1" ]]; then
  echo "refusing to overwrite live database '$POSTGRES_DB'; pass --force to allow it" >&2
  exit 1
fi

cleanup() {
  if [[ -n "$decrypted" ]]; then
    rm -f "$decrypted"
  fi
}
trap cleanup EXIT

restore_input="$RESTORE_FILE"
if [[ "$RESTORE_FILE" == *.age ]]; then
  if [[ -z "$BACKUP_AGE_IDENTITY" ]]; then
    echo "BACKUP_AGE_IDENTITY is required to restore $RESTORE_FILE" >&2
    exit 1
  fi
  if [[ ! -f "$BACKUP_AGE_IDENTITY" ]]; then
    echo "age identity file not found: $BACKUP_AGE_IDENTITY" >&2
    exit 1
  fi
  if ! command -v age >/dev/null 2>&1; then
    echo "the backup is encrypted but the age command is not installed" >&2
    exit 1
  fi
  decrypted="$(mktemp "${TMPDIR:-/tmp}/olb-restore.XXXXXX")"
  echo "decrypting $RESTORE_FILE..."
  age -d -i "$BACKUP_AGE_IDENTITY" "$RESTORE_FILE" >"$decrypted"
  restore_input="$decrypted"
fi

run_psql_admin() {
  if [[ -n "$RESTORE_CONTAINER" ]]; then
    docker exec -i "$RESTORE_CONTAINER" psql -U "$RESTORE_ADMIN_USER" -v ON_ERROR_STOP=1 "$@"
  else
    docker compose -f "$COMPOSE_FILE" exec -T "$POSTGRES_SERVICE" \
      psql -U "$RESTORE_ADMIN_USER" -v ON_ERROR_STOP=1 "$@"
  fi
}

run_pg_restore() {
  if [[ -n "$RESTORE_CONTAINER" ]]; then
    docker exec -i "$RESTORE_CONTAINER" \
      pg_restore -U "$RESTORE_USER" -d "$RESTORE_DB" \
      --clean --if-exists --no-owner --no-privileges
  else
    docker compose -f "$COMPOSE_FILE" exec -T "$POSTGRES_SERVICE" \
      pg_restore -U "$RESTORE_USER" -d "$RESTORE_DB" \
      --clean --if-exists --no-owner --no-privileges
  fi
}

verify_archive() {
  if [[ -n "$RESTORE_CONTAINER" ]]; then
    docker exec -i "$RESTORE_CONTAINER" pg_restore --list
  else
    docker compose -f "$COMPOSE_FILE" exec -T "$POSTGRES_SERVICE" pg_restore --list
  fi
}

# Validate before touching the target: pg_restore --list reads the archive table
# of contents and fails on a truncated, corrupt or wrongly encrypted file.
echo "validating $RESTORE_FILE..."
if ! verify_archive <"$restore_input" >/dev/null; then
  echo "dump did not validate; target database was not created or changed" >&2
  exit 1
fi

echo "checking target database $RESTORE_DB..."
exists="$(run_psql_admin -d postgres -tAc \
  "SELECT 1 FROM pg_database WHERE datname = '$RESTORE_DB'" | tr -d '[:space:]')"

if [[ "$exists" != "1" ]]; then
  echo "creating database $RESTORE_DB..."
  run_psql_admin -d postgres -c "CREATE DATABASE \"$RESTORE_DB\""
else
  echo "database $RESTORE_DB already exists; restoring with --clean --if-exists"
fi

# A freshly created database is owned by the superuser and, since PostgreSQL 15,
# its public schema grants CREATE only to pg_database_owner. Hand both to the
# owner role before pg_restore runs as that role.
run_psql_admin -d postgres -v db="$RESTORE_DB" -v owner="$RESTORE_USER" <<'SQL'
ALTER DATABASE :"db" OWNER TO :"owner";
SQL
run_psql_admin -d "$RESTORE_DB" -v owner="$RESTORE_USER" <<'SQL'
ALTER SCHEMA public OWNER TO :"owner";
SQL

echo "restoring $RESTORE_FILE into $RESTORE_DB as $RESTORE_USER..."
run_pg_restore <"$restore_input"

tables="$(run_psql_admin -d "$RESTORE_DB" -tAc \
  "SELECT count(*) FROM information_schema.tables \
   WHERE table_schema = 'public' AND table_type = 'BASE TABLE'" | tr -d '[:space:]')"

echo "restore complete: $RESTORE_DB ($tables public tables)"
if [[ "$RESTORE_DB" != "$POSTGRES_DB" ]]; then
  echo "The scratch database has the restored objects but not the runtime grants."
  echo "Before serving from it, run: ./deploy/apply-roles.sh --db $RESTORE_DB"
  echo "Remove the drill database with:"
  if [[ -n "$RESTORE_CONTAINER" ]]; then
    echo "  docker exec $RESTORE_CONTAINER dropdb -U $RESTORE_ADMIN_USER $RESTORE_DB"
  else
    echo "  docker compose -f $COMPOSE_FILE exec -T $POSTGRES_SERVICE dropdb -U $RESTORE_ADMIN_USER $RESTORE_DB"
  fi
fi
