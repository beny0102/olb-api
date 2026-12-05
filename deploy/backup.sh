#!/usr/bin/env bash
# Dump the compose Postgres database into deploy/backups with a timestamp.
#
#   ./deploy/backup.sh
#   BACKUP_CONTAINER=olb-postgres ./deploy/backup.sh
#   RETENTION_DAYS=14 ./deploy/backup.sh
#   BACKUP_AGE_RECIPIENT=age1... ./deploy/backup.sh
#   ./deploy/backup.sh --dry-run
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COMPOSE_FILE="${COMPOSE_FILE:-$SCRIPT_DIR/docker-compose.yml}"

if [[ -f "$SCRIPT_DIR/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$SCRIPT_DIR/.env"
  set +a
fi

POSTGRES_USER="${POSTGRES_USER:-postgres}"
POSTGRES_DB="${POSTGRES_DB:-olb}"
BACKUP_DIR="${BACKUP_DIR:-$SCRIPT_DIR/backups}"
RETENTION_DAYS="${RETENTION_DAYS:-7}"
BACKUP_CONTAINER="${BACKUP_CONTAINER:-}"
BACKUP_AGE_RECIPIENT="${BACKUP_AGE_RECIPIENT:-}"
DRY_RUN=0

usage() {
  cat <<'EOF'
Usage: backup.sh [options]

Options:
  --container NAME   Dump from this container instead of the compose postgres service
  --retention DAYS   Keep dumps for this many days (default: 7)
  --dry-run          Print which old dumps retention would delete; write nothing
  -h, --help         Show this help

Environment:
  BACKUP_DIR             Output directory, mode 700 (default: deploy/backups)
  BACKUP_CONTAINER       Same as --container
  BACKUP_AGE_RECIPIENT   Encrypt with `age -r` and write olb-*.dump.age
  POSTGRES_USER          Database user (default: postgres)
  POSTGRES_DB            Database name (default: olb)
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --container)
      BACKUP_CONTAINER="${2:?--container needs a name}"
      shift 2
      ;;
    --retention)
      RETENTION_DAYS="${2:?--retention needs a number of days}"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if ! [[ "$RETENTION_DAYS" =~ ^[0-9]+$ ]]; then
  echo "retention must be a non-negative integer: $RETENTION_DAYS" >&2
  exit 2
fi

retention_candidates() {
  find "$BACKUP_DIR" -maxdepth 1 -type f \
    \( -name 'olb-*.dump' -o -name 'olb-*.dump.age' \) \
    -mtime +"$RETENTION_DAYS" -print
}

if [[ "$DRY_RUN" = "1" ]]; then
  echo "dry run: retention is $RETENTION_DAYS days in $BACKUP_DIR"
  if [[ -d "$BACKUP_DIR" ]]; then
    found=0
    while IFS= read -r old; do
      echo "would delete: $old"
      found=1
    done < <(retention_candidates)
    if [[ "$found" = "0" ]]; then
      echo "no files would be deleted"
    fi
  else
    echo "backup directory does not exist; no files would be deleted"
  fi
  echo "dry run: no backup written"
  exit 0
fi

if [[ -n "$BACKUP_AGE_RECIPIENT" ]]; then
  if ! command -v age >/dev/null 2>&1; then
    echo "BACKUP_AGE_RECIPIENT is set but the age command is not installed" >&2
    exit 1
  fi
fi

wait_for_postgres() {
  local attempt
  for attempt in {1..30}; do
    if [[ -n "$BACKUP_CONTAINER" ]]; then
      docker exec "$BACKUP_CONTAINER" \
        pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB" >/dev/null 2>&1 && return 0
    else
      docker compose -f "$COMPOSE_FILE" exec -T postgres \
        pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB" >/dev/null 2>&1 && return 0
    fi
    sleep 1
  done
  return 1
}

verify_dump() {
  local dump_file="$1"
  if command -v pg_restore >/dev/null 2>&1; then
    pg_restore --list "$dump_file" >/dev/null
  elif [[ -n "$BACKUP_CONTAINER" ]]; then
    docker exec -i "$BACKUP_CONTAINER" pg_restore --list < "$dump_file" >/dev/null
  else
    docker compose -f "$COMPOSE_FILE" exec -T postgres pg_restore --list < "$dump_file" >/dev/null
  fi
}

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

stamp="$(date -u +%Y%m%d-%H%M%S)"
suffix=".dump"
if [[ -n "$BACKUP_AGE_RECIPIENT" ]]; then
  suffix=".dump.age"
fi
file="$BACKUP_DIR/olb-$stamp$suffix"
tmp="$file.partial"
plain_tmp=""

if [[ -e "$file" ]]; then
  echo "backup already exists: $file" >&2
  exit 1
fi

cleanup() {
  rm -f "$tmp"
  if [[ -n "$plain_tmp" ]]; then
    rm -f "$plain_tmp"
  fi
}
trap cleanup EXIT

echo "waiting for ${BACKUP_CONTAINER:-compose postgres} to accept connections..."
if ! wait_for_postgres; then
  echo "Postgres did not accept connections after 30 seconds" >&2
  exit 1
fi

dump_path="$tmp"
if [[ -n "$BACKUP_AGE_RECIPIENT" ]]; then
  plain_tmp="$BACKUP_DIR/.olb-$stamp.dump.plain.partial"
  dump_path="$plain_tmp"
fi

echo "dumping $POSTGRES_DB from ${BACKUP_CONTAINER:-compose postgres}..."
if [[ -n "$BACKUP_CONTAINER" ]]; then
  docker exec -i "$BACKUP_CONTAINER" \
    pg_dump -U "$POSTGRES_USER" -Fc "$POSTGRES_DB" > "$dump_path"
else
  docker compose -f "$COMPOSE_FILE" exec -T postgres \
    pg_dump -U "$POSTGRES_USER" -Fc "$POSTGRES_DB" > "$dump_path"
fi

if [[ ! -s "$dump_path" ]]; then
  echo "pg_dump produced an empty file" >&2
  exit 1
fi

# A dump is not a backup until it can be read back: list the archive before
# publishing it, so a truncated or corrupt file never replaces a good one.
if ! verify_dump "$dump_path"; then
  echo "pg_restore could not read the dump; no backup was published" >&2
  exit 1
fi

if [[ -n "$BACKUP_AGE_RECIPIENT" ]]; then
  echo "encrypting for recipient $BACKUP_AGE_RECIPIENT..."
  age -r "$BACKUP_AGE_RECIPIENT" -o "$tmp" "$dump_path"
  rm -f "$plain_tmp"
  plain_tmp=""
  if [[ ! -s "$tmp" ]]; then
    echo "age produced an empty file" >&2
    exit 1
  fi
fi

mv "$tmp" "$file"
chmod 600 "$file"
trap - EXIT

# Retention is counted in days, not runs: a quiet week must not erase history.
while IFS= read -r old; do
  rm -f -- "$old"
  echo "deleted: $old"
done < <(retention_candidates)

echo "backup written: $file ($(du -h "$file" | cut -f1))"
echo "retention: ${RETENTION_DAYS} days"
if [[ -n "$BACKUP_AGE_RECIPIENT" ]]; then
  echo "encrypted: yes (age)"
fi
