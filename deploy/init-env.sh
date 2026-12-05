#!/usr/bin/env bash
# Create deploy/.env with strong random secrets and safe defaults.
#
#   ./deploy/init-env.sh                    # basic package, direct HTTP on loopback
#   ./deploy/init-env.sh --profile scaled   # scaled package, HTTPS gateway
#   ./deploy/init-env.sh --profile basic --gateway
#   ./deploy/init-env.sh --tls public --public-host liga.example.org
#
# The file is mode 600 and ignored by git. Existing values are never
# overwritten: run it again to add missing keys or after editing the file. The
# script prints no secret values.
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
TARGET="$SCRIPT_DIR/.env"
PROFILE="basic"
GATEWAY=0
TLS_MODE="${TLS_MODE:-internal}"
PUBLIC_HOST="${PUBLIC_HOST:-localhost}"

usage() {
  cat <<'EOF'
Usage: init-env.sh [options]

Options:
  --profile basic|scaled   Deployment package to configure (default: basic)
  --gateway                Basic package: bake the gateway HTTPS URLs
  --tls internal|public    internal = local CA, public = automatic certificate
  --public-host NAME       Host users open (default: localhost)
  --file PATH              Output file (default: deploy/.env)
  -h, --help               Show this help

Environment overrides: PUBLIC_HOST, GATEWAY_HTTP_PORT, GATEWAY_HTTPS_PORT,
API_PORT, WEB_PORT. Values already present in the target file win over every
override; the target is created or rewritten with mode 600.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --profile)
      PROFILE="${2:?--profile needs basic or scaled}"
      shift 2
      ;;
    --gateway)
      GATEWAY=1
      shift
      ;;
    --tls)
      TLS_MODE="${2:?--tls needs internal or public}"
      shift 2
      ;;
    --public-host)
      PUBLIC_HOST="${2:?--public-host needs a name}"
      shift 2
      ;;
    --file)
      TARGET="${2:?--file needs a path}"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "init-env.sh: unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

case "$PROFILE" in
  basic | scaled) ;;
  *)
    echo "init-env.sh: --profile must be basic or scaled (got '$PROFILE')" >&2
    exit 2
    ;;
esac
case "$TLS_MODE" in
  internal | public) ;;
  *)
    echo "init-env.sh: --tls must be internal or public (got '$TLS_MODE')" >&2
    exit 2
    ;;
esac

mkdir -p "$(dirname -- "$TARGET")"

# Read KEY=VALUE pairs without executing the file. Values may contain '='.
declare -A EXISTING=()
declare -a EXISTING_KEYS=()
if [[ -f "$TARGET" ]]; then
  while IFS= read -r line || [[ -n "$line" ]]; do
    if [[ "$line" =~ ^([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]]; then
      key="${BASH_REMATCH[1]}"
      value="${BASH_REMATCH[2]}"
      if [[ -z "${EXISTING[$key]+set}" ]]; then
        EXISTING_KEYS+=("$key")
      fi
      EXISTING["$key"]="$value"
    fi
  done <"$TARGET"
fi

secret() {
  openssl rand -hex "${1:-24}"
}

# Precedence: existing .env > process environment > generated/default. An
# existing non-empty value is never rewritten, which keeps passwords and a
# public origin stable across re-runs.
value() {
  local key=$1 fallback=$2
  if [[ -n "${EXISTING[$key]:-}" ]]; then
    printf '%s' "${EXISTING[$key]}"
  elif [[ -n "${!key:-}" ]]; then
    printf '%s' "${!key}"
  else
    printf '%s' "$fallback"
  fi
}

# An old single-role .env carried POSTGRES_PASSWORD. Keep that value so an
# existing volume still accepts its superuser after the upgrade.
legacy_superuser_password="${EXISTING[POSTGRES_PASSWORD]:-${POSTGRES_PASSWORD:-}}"
superuser_password="$(value POSTGRES_SUPERUSER_PASSWORD "${legacy_superuser_password:-$(secret)}")"
owner_password="$(value DB_OWNER_PASSWORD "$(secret)")"
api_password="$(value DB_API_PASSWORD "$(secret)")"
setup_token="$(value SETUP_TOKEN "$(secret 32)")"
redis_password="$(value REDIS_PASSWORD "$(secret)")"

superuser="$(value POSTGRES_SUPERUSER "${EXISTING[POSTGRES_USER]:-postgres}")"
database="$(value POSTGRES_DB olb)"
owner_user="$(value DB_OWNER_USER olb_owner)"
api_user="$(value DB_API_USER olb_api)"

if [[ "$PROFILE" = "scaled" ]]; then
  compose_file="$(value COMPOSE_FILE docker-compose.scaled.yml)"
  postgres_service="$(value POSTGRES_SERVICE db)"
else
  compose_file="$(value COMPOSE_FILE docker-compose.yml)"
  postgres_service="$(value POSTGRES_SERVICE postgres)"
fi

api_port="$(value API_PORT 3201)"
web_port="$(value WEB_PORT 3200)"

default_https_port=9443
default_http_port=9080
if [[ "$TLS_MODE" = "public" ]]; then
  default_https_port=443
  default_http_port=80
fi
https_port="$(value GATEWAY_HTTPS_PORT "$default_https_port")"
http_port="$(value GATEWAY_HTTP_PORT "$default_http_port")"
gateway_bind="$(value GATEWAY_BIND 127.0.0.1)"

public_host="$(value PUBLIC_HOST "$PUBLIC_HOST")"

if [[ "$https_port" = "443" ]]; then
  gateway_origin="https://${public_host}"
else
  gateway_origin="https://${public_host}:${https_port}"
fi

if [[ "$PROFILE" = "scaled" || "$GATEWAY" = "1" ]]; then
  computed_public_origin="$gateway_origin"
  computed_api_url="${gateway_origin}/api"
  computed_cors_origin="$gateway_origin"
  computed_trust_proxy="1"
  caddyfile="$(value CADDYFILE "./$([[ "$TLS_MODE" = "public" ]] && echo Caddyfile || echo Caddyfile.internal)")"
else
  computed_public_origin="http://${public_host}:${web_port}"
  computed_api_url="http://${public_host}:${api_port}"
  computed_cors_origin="http://${public_host}:${web_port}"
  computed_trust_proxy="0"
  caddyfile="$(value CADDYFILE "./Caddyfile.internal")"
fi

public_origin="$(value PUBLIC_ORIGIN "$computed_public_origin")"
next_api_url="$(value NEXT_PUBLIC_API_URL "$computed_api_url")"
cors_origin="$(value CORS_ORIGIN "$computed_cors_origin")"
trust_proxy="$(value TRUST_PROXY "$computed_trust_proxy")"

sse_max_connections="$(value SSE_MAX_CONNECTIONS 500)"
sse_max_per_ip="$(value SSE_MAX_PER_IP 20)"
sse_heartbeat_ms="$(value SSE_HEARTBEAT_MS 15000)"

tmp="$TARGET.partial"
trap 'rm -f "$tmp"' EXIT

declare -A WRITTEN=()
{
  cat <<EOF
# Generated by deploy/init-env.sh for the ${PROFILE} package.
# Mode 600, ignored by git. This file holds secrets: never commit or paste it.
# Re-running init-env.sh keeps every non-empty value already in this file.

# --- Compose package -------------------------------------------------------
COMPOSE_FILE=${compose_file}
POSTGRES_SERVICE=${postgres_service}

# --- PostgreSQL roles (owner runs migrations and purges; runtime is the API) -
POSTGRES_SUPERUSER=${superuser}
POSTGRES_SUPERUSER_PASSWORD=${superuser_password}
POSTGRES_DB=${database}
DB_OWNER_USER=${owner_user}
DB_OWNER_PASSWORD=${owner_password}
DB_API_USER=${api_user}
DB_API_PASSWORD=${api_password}

# --- First-run setup -------------------------------------------------------
SETUP_TOKEN=${setup_token}

# --- Public origins --------------------------------------------------------
PUBLIC_HOST=${public_host}
PUBLIC_ORIGIN=${public_origin}
CORS_ORIGIN=${cors_origin}
NEXT_PUBLIC_API_URL=${next_api_url}
TRUST_PROXY=${trust_proxy}
API_PORT=${api_port}
WEB_PORT=${web_port}

# --- HTTPS gateway (optional profile in the basic package) -----------------
CADDYFILE=${caddyfile}
GATEWAY_BIND=${gateway_bind}
GATEWAY_HTTP_PORT=${http_port}
GATEWAY_HTTPS_PORT=${https_port}

# --- Backups ---------------------------------------------------------------
# Canonical packages are production: plaintext dumps are refused unless
# BACKUP_AGE_RECIPIENT or BACKUP_ALLOW_PLAINTEXT=1 is set.
BACKUP_PRODUCTION=1

# --- Live streams ----------------------------------------------------------
SSE_MAX_CONNECTIONS=${sse_max_connections}
SSE_MAX_PER_IP=${sse_max_per_ip}
SSE_HEARTBEAT_MS=${sse_heartbeat_ms}
EOF

  if [[ "$PROFILE" = "scaled" ]]; then
    cat <<EOF

# --- Redis (ephemeral fan-out and shared login counters) -------------------
REDIS_PASSWORD=${redis_password}
REDIS_URL=redis://:${redis_password}@redis:6379
REQUIRE_REDIS=1
EOF
  fi

  # Preserve keys this version of the script does not know about.
  for key in "${EXISTING_KEYS[@]}"; do
    case "$key" in
      COMPOSE_FILE | POSTGRES_SERVICE | POSTGRES_SUPERUSER | POSTGRES_SUPERUSER_PASSWORD | \
        POSTGRES_DB | DB_OWNER_USER | DB_OWNER_PASSWORD | DB_API_USER | DB_API_PASSWORD | \
        SETUP_TOKEN | PUBLIC_HOST | PUBLIC_ORIGIN | CORS_ORIGIN | NEXT_PUBLIC_API_URL | \
        TRUST_PROXY | API_PORT | WEB_PORT | CADDYFILE | GATEWAY_BIND | GATEWAY_HTTP_PORT | \
        GATEWAY_HTTPS_PORT | BACKUP_PRODUCTION | SSE_MAX_CONNECTIONS | SSE_MAX_PER_IP | \
        SSE_HEARTBEAT_MS | REDIS_PASSWORD | REDIS_URL | REQUIRE_REDIS | POSTGRES_USER | POSTGRES_PASSWORD)
        ;;
      *)
        printf '%s=%s\n' "$key" "${EXISTING[$key]}"
        ;;
    esac
  done
} >"$tmp"

mv "$tmp" "$TARGET"
chmod 600 "$TARGET"
trap - EXIT

echo "wrote $TARGET (mode 600, ${PROFILE} package, no secret values printed)."
echo "Next: docker compose -f deploy/${compose_file} up -d --build"
