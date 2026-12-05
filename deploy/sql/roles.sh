#!/bin/sh
# Apply deploy/sql/roles.sql with the credentials from the container environment.
#
# Mounted into the Postgres image both as /docker-entrypoint-initdb.d/00-olb-roles.sh
# (fresh volume) and as /opt/olb/roles.sh (the `roles` one-shot compose service
# that re-runs after every migration). `deploy/apply-roles.sh` runs the same
# script through `docker compose exec`, which is the upgrade path for a database
# that already has data.
set -eu

: "${DB_OWNER_USER:?DB_OWNER_USER is required}"
: "${DB_OWNER_PASSWORD:?DB_OWNER_PASSWORD is required}"
: "${DB_API_USER:?DB_API_USER is required}"
: "${DB_API_PASSWORD:?DB_API_PASSWORD is required}"

psql_user="${PGUSER:-${POSTGRES_SUPERUSER:-${POSTGRES_USER:-postgres}}}"
psql_database="${PGDATABASE:-${POSTGRES_DB:-olb}}"

exec psql \
  -v ON_ERROR_STOP=1 \
  --username "$psql_user" \
  --dbname "$psql_database" \
  -v owner_user="$DB_OWNER_USER" \
  -v owner_password="$DB_OWNER_PASSWORD" \
  -v api_user="$DB_API_USER" \
  -v api_password="$DB_API_PASSWORD" \
  -v legacy_owner="${DB_LEGACY_OWNER:-}" \
  -f "${ROLES_SQL:-/opt/olb/roles.sql}"
