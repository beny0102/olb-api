# olb-api

League API for **Open League Baseball**. It owns the event log for every game
and serves the game state derived from it.

**Status: pre-alpha.** A game can be scheduled, started, scored through the
API, finished, and read back as a box score and standings derived from its
event log. League operators can log in and manage the catalog through scoped
admin endpoints. Game state can also be followed over SSE, and season leaders
are folded from full-game logs. Game and proposal writes require an authenticated
membership with a covering scope; public reads stay open. The scorekeeper ships
inside the web app at `/score`; the standalone `olb-scorer` is retired except for
exporting drafts created before the cutover.

## Quick start

The contract is consumed as a local `file:../olb-contract` package at the
`v0.4.0` git tag; it is not published to npm or PyPI. CI checks out that tag as
a sibling directory, so `olb-contract` must sit next to this repository:

```
work/
  olb-contract/
  olb-api/
```

```bash
npm install
npm run build
npm start
```

Without `DATABASE_URL` the API uses an in-memory store. It is the default so
that `npm test` and a first run need no services, and it loses everything on
restart. Production refuses to boot without `DATABASE_URL` unless the operator
sets `ALLOW_MEMORY_STORE=1`. Use it for development and tests only: database cascades, polymorphic
membership cleanup, append-only triggers and migration checks are Postgres
behaviour, and the memory store approximates them in process where practical.

With Postgres:

```bash
docker run --rm -p 5432:5432 \
  -e POSTGRES_PASSWORD=olb -e POSTGRES_DB=olb \
  postgres:16-alpine

DATABASE_URL=postgres://postgres:olb@localhost:5432/olb npm start
```

The schema is created on startup (`games`, `events`, `proposals` and the league
catalog tables). The `games` row keeps the optional `scheduled_start` and
`venue` columns next to the teams.
Pending migrations are applied on startup, including additive `ALTER TABLE`
statements, so an existing volume is upgraded in place. Set
`MIGRATE_ON_START=false` to make startup read-only: the process then runs no
migrations or other DDL and waits for the operator to run `npm run db:migrate`.
A volume from before the migration ledger existed must be recreated
(`docker compose down -v`, or remove the container) because it has no
`schema_migrations` history.

## Deploy

`deploy/` is the canonical deployment. Two packages share the API and web
images, the database schema and the scripts in this directory:

| Package | Compose file | Shape |
| --- | --- | --- |
| basic | `deploy/docker-compose.yml` | Postgres, one-shot migration, API, web. The Caddy gateway is an optional `gateway` profile. |
| scaled | `deploy/docker-compose.scaled.yml` | Postgres, password-protected Redis, one-shot migration, N API replicas, web and the Caddy gateway. |

Both packages build from the workspace root, because `@olb/contract` is a
`file:../olb-contract` dependency. Postgres, Redis, the API and the web have no
host port: only the gateway (when enabled) and, in the basic package, the
loopback web/API ports are published. The scorer is part of the web app at
`/score`; the retired standalone scorer is not started.

### Secrets

Never copy the example files into `.env`: generate it. `deploy/init-env.sh`
writes a mode-600, gitignored `deploy/.env` with independent random values for
the Postgres superuser, the owner role, the runtime role, `SETUP_TOKEN` and, in
the scaled package, Redis. Re-running it keeps every non-empty value already in
the file, so it is safe after an edit or a partial setup.

```bash
./deploy/init-env.sh                    # basic, direct HTTP on loopback
./deploy/init-env.sh --profile scaled   # scaled, HTTPS gateway
./deploy/init-env.sh --profile basic --gateway
```

The compose files read every secret with `${VAR:?…}`: a missing or empty value
stops the stack instead of falling back to a weak default. The runtime password
is not printed by any script.

### Basic package

```bash
./deploy/init-env.sh
docker compose -f deploy/docker-compose.yml up -d --build

curl -fsS http://127.0.0.1:3201/health/ready
```

The API listens on loopback `3201` and the web on `3200`; Postgres publishes
nothing. To use psql from the host, add the opt-in loopback overlay instead of
publishing the port permanently:

```bash
docker compose -f deploy/docker-compose.yml \
  -f deploy/docker-compose.basic.db-port.yml up -d
psql "postgres://olb_owner:PASSWORD@127.0.0.1:55451/olb"
```

Seeding uses the owner role, because `seed-league` also runs migrations:

```bash
SEED_ADMIN_PASSWORD=... SEED_NORTE_PASSWORD=... \
SEED_TIBURONES_PASSWORD=... SEED_VERIFIER_PASSWORD=... \
  ./deploy/seed.sh league
./deploy/seed.sh full      # the reproducible game, through the API
```

`seed.sh` reads the compose package from `.env`; it works for both packages.
The seeds only insert missing rows, so a second run never resets a password, a
public-name consent or another edited value. There are no built-in demo
credentials.

### Scaled package

```bash
./deploy/init-env.sh --profile scaled
docker compose -f deploy/docker-compose.scaled.yml up -d --build --scale api=2

# The gateway uses Caddy's local CA until PUBLIC_HOST is a public domain.
docker compose -f deploy/docker-compose.scaled.yml cp \
  gateway:/data/caddy/pki/authorities/local/root.crt deploy/caddy-root.crt
curl --cacert deploy/caddy-root.crt https://localhost:9443/api/health/ready
```

The gateway is the only published port (loopback by default). `olb-api` strips
the `/api` prefix before proxying, so the public API is
`<PUBLIC_ORIGIN>/api/...`. `PUBLIC_ORIGIN` is used by CORS and
`NEXT_PUBLIC_API_URL` is baked into the web bundle at build time; change both
in `.env` and rebuild the web image when the address changes. `REQUIRE_REDIS=1`
makes startup and login fail closed when Redis is missing or unreachable. If
Redis goes down at runtime, live SSE degrades to the viewer's polling fallback;
game data already in Postgres is unaffected. The health endpoint reports
`realtime.mode`, `realtime.connected` and `realtime.sse`
(`active`/`max`/`maxPerIp`).

Each API process caps concurrent SSE streams at `SSE_MAX_CONNECTIONS` (default
500) and each client address at `SSE_MAX_PER_IP` (default 20); a heartbeat frame
goes out every `SSE_HEARTBEAT_MS` (default 15000) and carries the game's current
`seq` and `lastSeq`. Cursor `0` is valid: it is both an empty log before the
first event and the cursor after the first event. A connection over the global
cap gets `503`; an address over its own cap gets `429` with `Retry-After: 5`.
The per-address bucket normalises an IPv6 client to its `/64` prefix and folds
an IPv4-mapped IPv6 address (`::ffff:192.0.2.10`) back to IPv4, so one host
cannot rotate interface identifiers to multiply its budget.
The live viewer treats both as stream failures and falls back to 3-second
polling (`src/components/live-game.tsx`), so a cap does not leave the page
stalled. Probe a live game before raising the cap:

```bash
BASE_URL=http://127.0.0.1:3001 GAME_ID=<live-game-uuid> PASSWORD=... \
  CONNECTIONS=100 EVENTS=20 node deploy/sse-load.mjs

# Or split streams and writes across both replicas inside the scaled network.
BASE_URLS=http://api-1:3001,http://api-2:3001 GAME_ID=<live-game-uuid> \
  PASSWORD=... CONNECTIONS=500 EVENTS=20 HOLD_MS=20000 node deploy/sse-load.mjs
```

The 2026-11-23 local run with 500 streams split 250/250 across two replicas
measured p95 44.6 ms across 10,500 frames, then 500 heartbeats in a 20-second
idle soak with no stream errors. See
[the SSE load report](https://github.com/beny0102/olb/blob/main/docs/sse-load-2026-11-23.md).

### TLS

The gateway serves HTTPS and redirects plain HTTP. It has two configurations,
selected with `CADDYFILE`:

- `deploy/Caddyfile.internal` (default) issues a certificate from Caddy's local
  CA for `localhost`, a LAN name or a tailnet name. Trust the CA once per client:
  the root certificate is at
  `gateway:/data/caddy/pki/authorities/local/root.crt`. Export it with
  `docker compose ... cp gateway:/data/caddy/pki/authorities/local/root.crt deploy/caddy-root.crt`
  and pass `--cacert deploy/caddy-root.crt` to curl, or import it into the
  browser/OS trust store.
- `deploy/Caddyfile` obtains and renews an automatic certificate when
  `PUBLIC_HOST` is a public domain that resolves to the host and ports 80/443
  are reachable. Set `CADDYFILE=./Caddyfile`, `GATEWAY_HTTPS_PORT=443`,
  `GATEWAY_HTTP_PORT=80`, `GATEWAY_BIND=0.0.0.0`, and make
  `PUBLIC_ORIGIN`/`CORS_ORIGIN`/`NEXT_PUBLIC_API_URL` use the public origin.

Both configurations send HSTS only on HTTPS responses (`Strict-Transport-Security`
with a one-year max-age) and never buffer SSE (`flush_interval -1`). The
gateway's local CA is not a public certificate: a browser that has not trusted
it shows a warning even though the transport is encrypted.

The basic package keeps direct loopback HTTP as its default and adds the gateway
under the `gateway` profile. To use it, generate the file with `--gateway`, or
edit these values in an existing `deploy/.env` and rebuild the web image:

```dotenv
PUBLIC_ORIGIN=https://localhost:9443
CORS_ORIGIN=https://localhost:9443
NEXT_PUBLIC_API_URL=https://localhost:9443/api
TRUST_PROXY=1

docker compose -f deploy/docker-compose.yml --profile gateway up -d --build
docker compose -f deploy/docker-compose.yml cp \
  gateway:/data/caddy/pki/authorities/local/root.crt deploy/caddy-root.crt
curl --cacert deploy/caddy-root.crt https://localhost:9443/
```

### Database roles

The API never connects as a superuser. Postgres has two login roles:

| Role | Used by | Privileges |
| --- | --- | --- |
| `olb_owner` (`DB_OWNER_USER`) | one-shot `migrate`, `roles`, `seed.sh league`, backup, restore and physical purge | owns the database, the `public` schema, every table/sequence/function and the migration ledger |
| `olb_api` (`DB_API_USER`) | API replicas and `up.sh` | `SELECT`/`INSERT` on `events` and `audit_log`; `SELECT` on `schema_migrations`; normal DML on games, catalog, auth, proposals, consents, redactions and summaries; no DDL |

`deploy/sql/roles.sql` creates both roles, sets `ALTER DEFAULT PRIVILEGES` so
tables and sequences created by later owner-run migrations are granted to the
runtime role, grants `EXECUTE` on the trigger functions and then revokes
`UPDATE`/`DELETE`/`TRUNCATE` on `events` and `audit_log` (and writes on the
ledger). The append-only trigger still checks `olb.event_purge`/`olb.audit_purge`
as an accident guard, but that setting is not a privilege: the runtime role
cannot update those tables even with it on. The `005e` trigger updates
`games.seq` as the inserting user, and the runtime role has `UPDATE` on `games`,
so normal appends work without `SECURITY DEFINER`.

The roles are created on a fresh volume by the Postgres entrypoint and re-applied
after every migration by the `roles` one-shot. To repair them by hand:

```bash
./deploy/apply-roles.sh
./deploy/apply-roles.sh --db olb_restore_test
```

Prove the boundary against a running database:

```bash
docker compose -f deploy/docker-compose.yml exec -T postgres \
  psql -U olb_api -d olb -c "UPDATE events SET body = body WHERE false"
# ERROR: permission denied for table events

docker compose -f deploy/docker-compose.yml exec -T postgres \
  psql -U olb_api -d olb -c \
  "SET olb.event_purge='on'; DELETE FROM events WHERE false"
# ERROR: permission denied for table events

docker compose -f deploy/docker-compose.yml exec -T postgres \
  psql -U olb_api -d olb -c "SELECT count(*) FROM events"
# works
```

### Migrations

The API no longer assumes it may run DDL. Both packages run `migrate` once as
`olb_owner` before any API replica starts
(`depends_on: condition: service_completed_successfully`), then run `roles` to
re-apply grants, and start the API with `MIGRATE_ON_START=false`. The API does no
migrations or other DDL at startup; `/health/ready` stays `503` with a reason
until the ledger contains every migration and checksum this build expects. This
also removes the old 60-second advisory-lock race when replicas boot together.

```bash
# Run the pending migrations again after pulling a release.
docker compose -f deploy/docker-compose.yml run --rm migrate
docker compose -f deploy/docker-compose.scaled.yml run --rm migrate
```

`npm run db:migrate` (`node dist/scripts/migrate.js`) does the same from a
release when `DATABASE_URL` is the owner URL. A failed migration rolls back its
DDL and leaves no ledger row, so it can be fixed and retried. `schema_migrations`
stores a SHA-256 checksum of each applied migration; the API fails readiness with
the version name if the SQL file changed after it was applied. The `005*` and
`006` migrations were edited in place while this branch was unreleased; once the
branch is merged, every applied migration is frozen and changes require a new
version. Add a new `005x_*` or later migration instead of editing a shipped one.
The migration lock has a 10 second `lock_timeout`, so a stuck DDL statement fails
loudly instead of hanging a replica boot.

`games.seq` stays a stored high-water mark rather than a value recomputed on
every read: `lastSeq` is part of the game response and the append path already
holds the game row lock, so a trigger keeps it equal to the maximum event
sequence after each insert. A guard rejects decreases or values ahead of the
log. Recomputing it per read would change the API contract for no gain.

There is no automatic down path. To undo one migration, take a backup, stop the
API, and run the reverse DDL below inside a transaction, then delete its row from
`schema_migrations`. Re-apply the forward migration before restarting if the
build expects it.

| Version | Forward change | Manual reversal |
| --- | --- | --- |
| `001_league_domain` | League tables, `games`, `events`, `proposals`. | `DROP TABLE game_summaries, roster_entries, players, team_seasons, teams, competitions, seasons, organizations, proposals, events, games CASCADE;` |
| `002_auth` | `users`, `sessions`, `memberships` and indexes. | `DROP TABLE memberships, sessions, users CASCADE;` |
| `003_player_privacy` | `players.name_public`, `player_consents`. | `DROP TABLE player_consents; ALTER TABLE players DROP COLUMN name_public;` |
| `004_privacy_hardening` | `games.organization_id`, `event_redactions`. | `DROP TABLE event_redactions; DROP INDEX games_organization; ALTER TABLE games DROP COLUMN organization_id;` |
| `005_append_only_events` | Rejects `UPDATE`/`DELETE`/`TRUNCATE` on `events` unless `olb.event_purge='on'`; ties `game_id`/`seq` to the body. | `DROP TRIGGER events_no_truncate ON events; DROP TRIGGER events_no_update_delete ON events; DROP FUNCTION olb_reject_event_mutation(); ALTER TABLE events DROP CONSTRAINT events_body_identity;` |
| `005b_proposal_status` | `proposals.status` CHECK. | `ALTER TABLE proposals DROP CONSTRAINT proposals_status_check;` |
| `005c_session_expiry` | `sessions(expires_at)` index. | `DROP INDEX sessions_expires_at;` |
| `005d_membership_cleanup` | Removes polymorphic memberships when their scope row is deleted. | `DROP TRIGGER organizations_memberships_cleanup ON organizations; DROP TRIGGER competitions_memberships_cleanup ON competitions; DROP TRIGGER team_seasons_memberships_cleanup ON team_seasons; DROP FUNCTION olb_delete_scope_memberships();` |
| `005e_game_seq` | Derives `games.seq` from inserted events and rejects decreases. | `DROP TRIGGER games_seq_monotonic ON games; DROP FUNCTION olb_guard_game_seq(); DROP TRIGGER events_sync_game_seq ON events; DROP FUNCTION olb_sync_game_seq();` |
| `006_audit_log` | `audit_log` table, organization/time indexes, and append-only triggers (`olb.audit_purge='on'` bypass). Actor and organization UUIDs have no foreign keys so history outlives subjects. | `DROP TABLE audit_log; DROP FUNCTION olb_reject_audit_mutation();` |

### Backups and restore

Back up Postgres only; Redis holds no durable game data. Both packages use the
same service names the scripts read from `.env` (`POSTGRES_SERVICE`: `postgres`
for basic, `db` for scaled), and the dump runs as `olb_owner`.

```bash
./deploy/backup.sh                       # deploy/backups/olb-YYYYmmdd-HHMMSS.dump
BACKUP_AGE_RECIPIENT=age1... ./deploy/backup.sh   # olb-*.dump.age
RETENTION_DAYS=14 ./deploy/backup.sh     # keep 14 days instead of 7
./deploy/backup.sh --dry-run             # list what retention would delete
BACKUP_CONTAINER=olb-postgres ./deploy/backup.sh  # the manual deployment

# Restore into a scratch database. The live database requires --force.
./deploy/restore.sh deploy/backups/olb-20261105-030000.dump --db olb_restore_test
BACKUP_AGE_IDENTITY=keys.txt \
  ./deploy/restore.sh deploy/backups/olb-20261105-030000.dump.age --db olb_restore_test
```

`backup.sh` writes a custom-format archive (`pg_dump -Fc`), never a plain SQL
file, and prunes by file age (`RETENTION_DAYS`, default 7); it prints each
deleted file, and `--dry-run` lists them without writing or deleting anything.
It waits up to 30 seconds for `pg_isready`; after the dump it lists the archive
with `pg_restore --list` and only then publishes the file. A truncated or
unreadable dump exits non-zero and publishes nothing.

The scripts run with `umask 077`: the backup directory is `0700` and dumps are
`0600`. The generated `.env` sets `BACKUP_PRODUCTION=1`, so the canonical
packages refuse a plaintext dump unless `BACKUP_AGE_RECIPIENT` is set or
`BACKUP_ALLOW_PLAINTEXT=1` explicitly acknowledges that the file contains player
and guardian PII. A missing `age` binary fails clearly. `--dev` disables the
policy for a throwaway database. Encrypted archives restore with
`BACKUP_AGE_IDENTITY` pointing at the private key.

`restore.sh` decrypts and validates the archive (`pg_restore --list`) BEFORE it
creates or cleans the target, so a corrupt file cannot leave a partial database.
It refuses to touch the live database without `--force`, refuses the cluster
databases, creates the target as the superuser and restores the objects as
`olb_owner`. The restored database has the data but not the runtime grants:
before serving from it, run `./deploy/apply-roles.sh --db <name>`.

Retention is not an erasure mechanism: a player deleted from the live database
(including `?force=true`) remains inside backups until those backups age out. A
nightly cron job:

```cron
0 3 * * * cd /home/benyp/work/olb/olb-api && BACKUP_AGE_RECIPIENT=age1... ./deploy/backup.sh >> /var/log/olb-backup.log 2>&1
```

The same thing as a systemd timer (`/etc/systemd/system/olb-backup.service`
plus `olb-backup.timer`, `OnCalendar=*-*-* 03:00:00`) is preferable on a host
that already uses systemd. Whatever the scheduler, copy the dumps off-host:

```bash
rsync -a --delete deploy/backups/ backup-host:/srv/olb-backups/
```

A backup is not verified until it has been restored. Run the drill above after
changing the schema, compare the table counts and one game state, then drop the
scratch database with the command `restore.sh` prints.

### Upgrade from a single-role database

An existing deployment created before role separation has one login (usually
`postgres`) that owns every table, and the API connects as it. Keep the data:

1. Stop the API and web, keep the Postgres volume:
   `docker compose -f deploy/docker-compose.yml stop api web` (add `gateway`
   when its profile is running; use the scaled equivalents). Do not run
   `down -v`.
2. Back up first: `./deploy/backup.sh` against the old stack.
3. Update `deploy/.env`: `init-env.sh` preserves an existing
   `POSTGRES_PASSWORD` as `POSTGRES_SUPERUSER_PASSWORD`; set
   `DB_LEGACY_OWNER=postgres` (or the old login) when running the repair.
4. Start only the database with the new compose file:
   `docker compose -f deploy/docker-compose.yml up -d postgres`
   (scaled: `up -d db`).
5. Move ownership and create the roles, on the running database:
   `./deploy/apply-roles.sh --legacy-owner postgres`.
   This creates `olb_owner`/`olb_api`, alters every table, sequence, function,
   view, the `public` schema and the database to `olb_owner`, and installs the
   default privileges and runtime grants. It is idempotent.
6. Start the rest: `docker compose -f deploy/docker-compose.yml up -d --build`.
   `migrate` runs as `olb_owner`, `roles` re-applies the grants, and the API
   starts with the runtime role. Confirm `curl -fsS http://127.0.0.1:3201/health/ready`.

For a manual Postgres (for example the host `olb-postgres`), run the same
`roles.sql` with `psql -v owner_user=... -v api_user=... -v legacy_owner=postgres`,
then point the API at `olb_api`. Rotate the old password after the cutover.

### Plain processes (`up.sh`)

For a host that already has Node 24 and Postgres, `deploy/up.sh` builds and runs
the stack as plain processes: no Docker, no root, no service manager. The
Compose packages above remain the canonical deployment; this path is for
development and a single host behind a reverse proxy.

```bash
DATABASE_URL=postgres://olb_owner:...@127.0.0.1:5432/olb ./deploy/up.sh

# Role separation: migrate once as owner, run the API as the runtime role.
DATABASE_URL=postgres://olb_api:...@127.0.0.1:5432/olb \
MIGRATE_DATABASE_URL=postgres://olb_owner:...@127.0.0.1:5432/olb \
  ./deploy/up.sh

SEED=1 SEED_ADMIN_PASSWORD=... SEED_NORTE_PASSWORD=... \
  SEED_TIBURONES_PASSWORD=... SEED_VERIFIER_PASSWORD=... ./deploy/up.sh
./deploy/down.sh
```

There is no weak `DATABASE_URL` default: the script refuses to start without
one. `DATABASE_URL` has no default credentials and `MIGRATE_DATABASE_URL` is
optional. With it, `up.sh` runs `npm run db:migrate` as the owner and starts the
API with `MIGRATE_ON_START=false`; without it, the API applies its own
migrations, which only works when `DATABASE_URL` owns the schema.

Both processes bind `127.0.0.1` by default (`BIND_HOST` overrides it
deliberately; the API uses `deploy/bind-loopback.cjs` because Node's default
`listen(port)` binds every interface). `PUBLIC_HOST` defaults to `localhost`;
set it to the LAN or tailnet name only when a reverse proxy serves that name.
`CORS_ORIGIN` always includes `localhost` and `127.0.0.1` on both ports in
addition to the public URLs. Startup order is API, then web; `up.sh` waits for
`/health/ready` and `/`, so a printed URL has already answered. It refuses to
start when the API or web port is already listening (`ss -ltn`), before building
anything.

`up.sh` builds `../olb-contract`, the API, and the web app with
`NEXT_PUBLIC_API_URL=<API_PUBLIC_URL>` baked into the client bundles, and runs
the standalone Next output (`node .next/standalone/server.js`) with
`HOSTNAME=$BIND_HOST`, copying `.next/static` and `public` into the standalone
directory first. The web server also receives
`API_URL=http://127.0.0.1:<API_PORT>` for its server components.

`CORS_ORIGIN` is a comma-separated allowlist, never a wildcard. In production
the API refuses to boot when it is unset; outside production it defaults to
`http://localhost:3000,http://127.0.0.1:3000`. Set `TRUST_PROXY=1` (or the number
of trusted proxy hops) only when the API sits behind the gateway or another
reverse proxy, so `req.ip` and the login/SSE per-IP limits see the client
address; leave it unset for a directly exposed listener.

With `SEED=1` it then runs `npm run seed:league` (as the owner URL, because it
runs migrations) and `API_URL=http://127.0.0.1:<API_PORT> npm run seed:full`.
Seeding is opt-in (default `SEED=0`) and both commands only create missing rows.
The four `SEED_*_PASSWORD` variables are required when `SEED=1`; there are no
built-in demo passwords. `seed:full` additionally needs `SEED_ADMIN_PASSWORD`
(and uses `SEED_ADMIN_EMAIL`, default `admin@liga-metropolitana.olb`).

| Variable | Default | Purpose |
| --- | --- | --- |
| `BIND_HOST` | `127.0.0.1` | Listener address for both processes; set `0.0.0.0` only behind a deliberate proxy/firewall |
| `PUBLIC_HOST` | `localhost` | Host baked into the client URLs and printed at the end |
| `API_PUBLIC_URL` | `http://$PUBLIC_HOST:$API_PORT` | Public API origin baked into the web bundle and allowed by CORS |
| `WEB_PUBLIC_URL` | `http://$PUBLIC_HOST:$WEB_PORT` | Public web origin printed and allowed by CORS |
| `API_PORT` | `3001` | API listener and public URL port |
| `WEB_PORT` | `3000` | Web listener and public URL port (portal and `/score`) |
| `DATABASE_URL` | — (required) | API and seed connection string; no weak default |
| `MIGRATE_DATABASE_URL` | — | Owner URL; when set, migrations run once and the API skips startup DDL |
| `PGSSL` | `0` | `true` enables TLS to Postgres; the server certificate is verified |
| `PGSSL_REJECT_UNAUTHORIZED` | `1` | `false` disables certificate verification; throwaway environments only |
| `PGSSL_CA` | — | Path to a PEM CA bundle used to verify a private Postgres certificate |
| `SEED` | `0` | `1` runs both seed commands; requires the four passwords below |
| `SEED_ADMIN_PASSWORD` | — | Password for the seeded organization admin (required when `SEED=1`) |
| `SEED_NORTE_PASSWORD` | — | Password for the seeded competition admin |
| `SEED_TIBURONES_PASSWORD` | — | Password for the seeded team admin/scorer |
| `SEED_VERIFIER_PASSWORD` | — | Password for the seeded verifier |
| `ALLOW_KNOWN_DEMO_PASSWORDS` | `0` | `1` lets production boot despite known demo passwords; warning only |
| `RUN_DIR` | `deploy/run` | PID files (`api.pid`, `web.pid`) |
| `LOG_DIR` | `deploy/logs` | `api.log`, `web.log` |

The scripts leave the network alone: no `tailscale serve` and no firewall
changes. The final lines print the web and API URLs and the PID/log paths.
`deploy/run/` and `deploy/logs/` are gitignored.

### HTTPS tailnet (Tailscale Serve)

Tailscale Serve terminates TLS and proxies to the local ports, so the processes
keep listening on loopback and only the public URLs change:

```bash
tailscale serve --bg --https=8443 http://127.0.0.1:3000
tailscale serve --bg --https=8444 http://127.0.0.1:3001
PUBLIC_HOST=arch-server.tailc46b97.ts.net \
WEB_PUBLIC_URL=https://arch-server.tailc46b97.ts.net:8443 \
API_PUBLIC_URL=https://arch-server.tailc46b97.ts.net:8444 \
DATABASE_URL=postgres://olb_owner:...@127.0.0.1:5432/olb \
  ./deploy/up.sh
```

The HTTPS URL is tailnet only: Serve publishes on the tailnet, not the public
internet, and nothing here enables Funnel. Because it is a real HTTPS origin, it
is also the only URL where the service worker and the offline `/score` flow
work; plain `http://<host>:3000` is for direct/local access only.

### Migrating from the separate scorer

`./deploy/down.sh` also stops a `deploy/run/scorer.pid` left by the old
three-process deploy and removes it, so a cutover does not leave `:3002` running.

Local drafts use the merged scorer's export/import bundle
(`olb.local-games/1`). The retired scorer keeps an `/export` page at tag
`v0.1.0-legacy`: run it on `:3002`, export each device's drafts, and import the
JSON in `/score`. A device that cannot run that build must re-enter its drafts
in `/score` or finish them on the old scorer before the cutover. New drafts live
in `/score` on the web origin and move through its Export/Import controls.

## Configuration

The API reads its environment once at boot through `src/config/config.ts`.
That module validates every variable, collects all problems and exits with a
per-variable list instead of starting half configured. A running process never
re-reads configuration.

| Variable | Default | Production |
| --- | --- | --- |
| `NODE_ENV` | `development` | Set to `production` |
| `PORT` | `3001` | Optional; the image and `up.sh` use `3001` |
| `DATABASE_URL` | memory store | **Required** unless `ALLOW_MEMORY_STORE=1` |
| `MIGRATE_ON_START` | `true` | `false` leaves migrations to the operator; startup runs no DDL and `/health/ready` stays `503` until the ledger matches this build |
| `SESSION_TTL_HOURS` | `24` | Sliding session lifetime after the last authenticated request |
| `SESSION_MAX_DAYS` | `7` | Absolute session lifetime from creation; must cover `SESSION_TTL_HOURS` |
| `ALLOW_MEMORY_STORE` | `false` | Explicit opt-in for the in-memory store; destructive |
| `PGSSL` | `false` | Optional; `true` enables TLS and verifies the server certificate |
| `PGSSL_REJECT_UNAUTHORIZED` | `true` | `false` disables verification; throwaway environments only |
| `PGSSL_CA` | unset | Optional PEM CA bundle for a private Postgres certificate |
| `REDIS_URL` | memory bus | Optional |
| `REQUIRE_REDIS` | `false` | Required when Redis is mandatory |
| `CORS_ORIGIN` | localhost dev origins | **Required**, comma-separated, no `*` |
| `TRUST_PROXY` | `false` | Only behind a proxy |
| `SSE_MAX_CONNECTIONS` | `500` | Optional |
| `SSE_MAX_PER_IP` | `20` | Optional |
| `SSE_HEARTBEAT_MS` | `15000` | Optional, minimum `1000` |
| `INSTANCE_ID` | `HOSTNAME` or a random id | Optional; set per replica |
| `SETUP_TOKEN` / `SETUP_TOKEN_FILE` | unset | Optional, first-run setup only |
| `ALLOW_KNOWN_DEMO_PASSWORDS` | `false` | Only as a temporary risk acknowledgement |
| `METRICS_ENABLED` | `false` | Optional |
| `METRICS_TOKEN` | unset | Optional bearer token for `/metrics` |
| `LOG_LEVEL` | `error,warn,log` | Optional; any subset of `fatal,error,warn,log,debug,verbose` |

Booleans accept `1/0` or `true/false`. `TRUST_PROXY` accepts `true` or `1` for
exactly one proxy hop, `false` or `0` to ignore forwarding headers, and a
positive integer up to 32 for that many trusted hops. Set the hop count to the
number of proxies that append to `X-Forwarded-For` in front of this process:
`1` for a single gateway or reverse proxy, `2` when a CDN fronts that gateway.
Leaving it unset while behind a proxy makes every request appear to come from
the proxy, collapsing the login and SSE per-IP budgets onto one address.

Express takes the socket address and then trusts the rightmost
`TRUST_PROXY` entries of `X-Forwarded-For`; it does not trust the leftmost
client-supplied value by itself. Count only proxies operated by the deployment:
`1` for the compose Caddy gateway, `2` when a CDN fronts Caddy. If any path can
reach the API without passing through that chain, keep `TRUST_PROXY=false`:
otherwise a direct client can forge `X-Forwarded-For` and choose its login and
SSE bucket.

## Observability

Every request gets an `X-Request-Id`: a client value matching
`[A-Za-z0-9][A-Za-z0-9._:-]{7,127}` is echoed, anything else is replaced by a
generated UUID. The API writes one JSON line per request with `level`,
`timestamp`, `requestId`, `method`, `path`, `status` and `durationMs`; bodies,
query strings, authorization headers, tokens, emails and names are never
logged. Set `LOG_LEVEL` to a comma-separated subset of
`fatal,error,warn,log,debug,verbose` to change verbosity.

`GET /metrics` is disabled by default and answers `404` until the deployment
sets `METRICS_ENABLED=1`. It exports Prometheus text with request counts by
method, route pattern and status, the number of active SSE streams on this
process and the event append counter. When `METRICS_TOKEN` is set, scrape with
`Authorization: Bearer <token>` or `X-Metrics-Token: <token>`:

```bash
curl -fsS -H "Authorization: Bearer $METRICS_TOKEN" \
  http://127.0.0.1:3001/metrics
```

Liveness is `GET /health/live` (the process answered). Readiness is
`GET /health/ready` and checks the event store, that every known migration is
applied with the expected checksum, and, when Redis is configured, both the
publisher and the subscriber. A `503` includes a `reason` suitable for an
operator, such as `migrations not applied: … (run npm run db:migrate)` or
`migration checksum mismatch: …`. `GET /health` keeps its existing payload but
uses the same readiness status code, so the Docker and compose healthchecks
(`wget /health`) fail a replica that cannot read its own log or reach Redis.

League list and standings reads load every game log and every stored summary
in two batched queries instead of one or two queries per game. The project
deliberately keeps no in-process cache for these views: SSE only reports games
with a local subscriber, while another replica or the summary import path can
change a game without notifying this process. A TTL cache would therefore serve
a stale score, and a correct cache needs cross-replica invalidation, which is
outside this phase. Measure the current shape with
`test/postgres-league-batching.test.ts`; on the seeded eight-game league
`GET /seasons/:id/games` fell from 18 queries to 4 and
`GET /seasons/:id/standings` from 21 to 7.

## Audit log

`006_audit_log` stores one row per sensitive operation: `consent.grant`,
`consent.revoke`, `event.purge`, `event.redact`, `export.identified`,
`game.delete`, `guardian.erase`, `league.import`, `player.delete`,
`player.force_delete`, `search.free_text` and `user.unlock`.
Rows carry the actor,
the owning organization, the action, a target and a small JSON metadata object;
names, emails, guardian details, free text and reasons are never copied into
metadata. Deleting a player does not delete the audit history.

`AuditLog.record(input)` is the only write API. Nest services inject it and call
it after the operation succeeds:

```ts
constructor(private readonly audit: AuditLog) {}

await this.audit.record({
  actorUserId: auth.user.id,
  organizationId,
  action: "user.unlock",
  targetType: "user",
  targetId: userId,
  metadata: { source: "operator" }, // scalar fields only; PII-like keys are dropped
});
```

`GET /admin/audit-log?limit=50&offset=0` returns the newest entries for the
organizations where the caller is an `org_admin`, not every organization.
`limit` is 1 to 200 and `offset` is non-negative. The read is intentionally
separate from the write path: an audit failure fails the operation rather than
silently dropping the record.

Audit rows are not pruned automatically and are not part of player erasure.
Include the table in backups. If a legal retention window requires deletion,
archive the rows first and treat removing them as an explicit operator action,
because the table is evidence of past access and consent changes.

`audit_log` rejects `UPDATE`, `DELETE` and `TRUNCATE` unless the transaction sets
`SET LOCAL olb.audit_purge = 'on'`, mirroring the event-log guard. The actors and
organizations it references are stored as plain UUIDs without foreign keys, so
deleting a user or an organization never removes or blocks its audit history.
The setting prevents accidental mutation. It is not the security boundary: the
canonical deployment runs the API as `olb_api`, which has only `SELECT` and
`INSERT` on `audit_log`, so setting the GUC does not let it rewrite a row. The
owner role runs the audited purge procedure. See [Database roles](#database-roles).

Request bodies are validated in explicit helpers (`parseForce`, UUIDv7 checks,
event parsing through `@olb/contract`, and the per-field parsers in each
service), not through a global DTO `ValidationPipe`. The API accepts an open
event contract and has several routes whose payload is deliberately
pass-through, so a global DTO layer would either reject valid unknown fields or
duplicate the contract's own validation. New routes follow the same pattern:
validate at the boundary, return a 400 with a field-specific message, and keep
the contract parser authoritative.

Back up Postgres only; Redis holds no durable game data. The scripts read the
database service from `.env`, so `./deploy/backup.sh` works for both packages.
See [Backups and restore](#backups-and-restore).

The scaled compose has its own project name and volume, so `down -v` does not
touch the basic package's database. To roll back to one replica, stop the scaled
project and start `deploy/up.sh` against the database you intend to keep.

```bash
# Stop the stack. down -v also removes the project-scoped Postgres volume.
docker compose -f deploy/docker-compose.yml down
```

### Event purges

Redacting a field (`event_redactions`) hides it at read time, including SSE;
the original value stays in `events.body` and in every backup. Physical erasure
is an operator procedure, not an API endpoint:

```bash
npm run build
DATABASE_URL=postgres://olb_owner:...@127.0.0.1:5432/olb \
  npm run events:purge-redacted -- --dry-run --actor deploy-1
DATABASE_URL=postgres://olb_owner:...@127.0.0.1:5432/olb \
  npm run events:purge-redacted -- --game <game-id> --actor deploy-1 --confirm

# Canonical compose, where Postgres has no host port. Source .env for the owner
# URL, and use db:5432 with docker-compose.scaled.yml.
set -a; . deploy/.env; set +a
docker compose -f deploy/docker-compose.yml exec -T \
  -e DATABASE_URL="postgres://$DB_OWNER_USER:$DB_OWNER_PASSWORD@postgres:5432/$POSTGRES_DB" \
  api node dist/scripts/purge-redacted-events.js --game <game-id> --actor deploy-1 --confirm
```

The script rewrites only the fields listed in `event_redactions`, inside one
transaction with `SET LOCAL olb.event_purge = 'on'` so the append-only trigger
allows the controlled update. It refuses to write without `--confirm`; the dry
run prints how many events would change and writes nothing. Each purged game
also gets an `event.purge` row in `audit_log` with the event count, the
`--actor` operator label (defaults to the OS user) and no field values or free
text. Scores and stats do not change because the fold never reads free text.
Games without an organisation are purged too and audited with a null
`organization_id` plus `"organization":"none"` in the metadata; this is the
documented choice for legacy or detached games. Redactions created while the
script runs are not seen by that run: run it again after the redaction burst
to erase them.

Run it when a legal erasure request must remove the stored value, not merely
hide it. Backups are immutable copies: the original remains in every dump until
that dump is rotated out. After a purge, delete or expire the affected backups
per the retention policy in "Backups and restore", and record which dumps were
destroyed. Erasure is not complete while a backup with the original value is
still restorable.

The purge setting prevents accidental mutation; it is not the security boundary.
The canonical deployment runs the API as `olb_api`, which has only `SELECT` and
`INSERT` on `events`: setting `olb.event_purge` does not give it permission to
rewrite a row. The script runs as the owner role (`olb_owner`), which owns the
table, in one audited transaction. See [Database roles](#database-roles).

## Errors

Every error response keeps the fields clients already read and adds a stable
machine-readable `code`:

```json
{
  "statusCode": 409,
  "code": "game_already_started",
  "message": "game already started; it is live",
  "error": "Conflict"
}
```

`statusCode`, `message` and `error` keep their previous shapes. `message` is
human-facing and may change; switch on `code`. A throw site that does not pick a
domain code gets the generic code for its status (`bad_request`, `unauthorized`,
`forbidden`, `not_found`, `conflict`, `payload_too_large`, `rate_limited`,
`internal_error`, `service_unavailable`).

| HTTP | `code` | Meaning |
| --- | --- | --- |
| 409 | `event_id_conflict` | the event `id` already belongs to another game |
| 409 | `game_already_started` | a second start, or a start when the log already has events |
| 409 | `game_terminal` | a state-changing event after `final` or `forfeit` |
| 409 | `game_finish_conflict` | `/finish` score disagrees with the folded score |
| 400 | `game_end_score_mismatch` | an explicit `game.end.finalScore` disagrees with the fold |
| 409 | `proposal_changed` | the proposal changed while it was being resolved; retry |
| 403 | `legacy_game_unclaimed` | a write to a legacy game with no organization |
| 409 | `game_identity_locked` | teams, season or competition changed after events exist |
| 409 | `game_has_events` | deleting a game whose log has events |
| 409 | `import_conflict` | a bundle import clashes with existing records |
| 400 | `amendment_target_invalid` | an amendment targets a missing event or another amendment |
| 409 | `amendment_target_other_game` | an amendment targets an event in another game |
| 400 | `inning_end_inconsistent` | `inning.end` disagrees with the folded half inning |
| 400 | `resume_not_suspended` | `game.resume` from a game that is not suspended |
| 429 | `rate_limited` | login, setup, import or SSE limit reached |
| 413 | `payload_too_large` | request body exceeds the configured limit |
| 503 | `setup_unavailable` | setup lock could not be acquired in time |
| 409 | `unique_violation` | a database unique constraint rejected the write |
| 409 | `in_use` | a database foreign key still references the record |
| 400 | `invalid_slug` | an organization, team or export slug is not kebab-case |
| 404 | `game_not_found` | the game id is unknown |
| 409 | `organization_mismatch` | an import bundle belongs to another organization |

## Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/auth/login` | Exchange email and password for a Bearer session token |
| GET | `/auth/me` | Current user, memberships, `scoringOrganizations` and sliding `expiresAt` |
| POST | `/auth/logout` | Revoke the current session; idempotent |
| GET | `/health` | Readiness status, contract version, active storage (compose healthcheck) |
| GET | `/health/live` | Process liveness, always `200` when the API answers |
| GET | `/health/ready` | Database reachability, every migration with its checksum, and configured realtime dependencies; `503` with a `reason` when not ready |
| GET | `/metrics` | Prometheus text when `METRICS_ENABLED=1`; optional token |
| GET | `/admin/audit-log?limit=&offset=` | Newest audit rows for the caller's organizations |
| POST | `/games` | Schedule a game (`scheduled`, no event appended) |
| GET | `/games` | List recent games |
| POST | `/games/:id/start` | Append `game.start` and make the game live |
| POST | `/games/:id/finish` | Append `game.end` with the official score |
| GET | `/games/:id` | Game record and last sequence number |
| GET | `/games/:id/state` | Projection folded from the whole log |
| GET | `/games/:id/boxscore` | Runs, hits, errors, linescore and per-player batting/pitching lines derived from the log |
| GET | `/games/:id/events?fromSeq=N` | Event log from a sequence number |
| GET | `/games/:id/stream` | SSE: initial `snapshot`, `state` after each append, periodic `heartbeat` |
| POST | `/games/:id/events` | Append one event |
| POST | `/games/:id/proposals` | Propose a play (two-person mode) |
| GET | `/games/:id/proposals?status=open\|accepted\|rejected\|all` | List proposals, default `open` |
| POST | `/games/:id/proposals/:pid/resolve` | Accept or reject a proposal |
| GET | `/standings` | W/L, runs for and against, from every game's log; only `final` and `forfeit` games count |

Creating a game does not write to the log. The id is generated by default; a caller may pass a
UUIDv7 `id` so that a seed or replay is reproducible, and an existing id answers `409`. An empty
log already folds to `scheduled`, so `game.start` is appended only when the scorekeeper calls
`/start`; a second start, or a start on a game that already has events,
answers `409`. Finishing uses the folded score unless `finalScore` is given;
a provided score that disagrees with the fold is also a `409` and nothing is
appended.

### Pagination and request limits

List and event endpoints accept optional `limit` and `offset` query parameters.
Response bodies stay arrays; the unpaginated total is in the `X-Total-Count`
header, which CORS exposes to browser clients. `GET /games` defaults to the 100
most recent games, while league and admin lists stay unlimited unless a caller
passes `limit`. Event reads keep `fromSeq` and accept `limit` (default and
maximum 10000), so an existing client still receives the whole log; `limit=0`
is rejected. The global JSON body limit is 1 MB. `/admin/import` gets 10 MB
because it carries a whole organization bundle (seasons, teams, players, roster
and games) in one request, still bounded rather than unlimited. A single event
body is capped at 64 KiB and answers `413` above that.

## League domain

The catalog is stored in Postgres next to the event log: organizations, seasons,
competitions (leagues or divisions), teams, team seasons, players, roster entries
and games. With `DATABASE_URL` set, the API runs the migrations on startup by
default; without it the in-memory store is seeded on demand.

### Postgres TLS

`PGSSL=true` enables TLS and verifies the server certificate against the system
trust store. `PGSSL_CA=/path/to/ca.pem` adds a private CA. Setting
`PGSSL_REJECT_UNAUTHORIZED=false` turns verification off; it exists only for a
disposable local database that cannot present a valid certificate, and it makes
the connection vulnerable to a machine-in-the-middle. The API refuses to start
when `PGSSL_CA` points at a file it cannot read.

Production deployments should enable `PGSSL` whenever the database host is not
loopback; TLS on the public proxy does not protect the API-to-Postgres hop. In
`NODE_ENV=production` the API logs a startup warning when `PGSSL` is off and the
`DATABASE_URL` host is not `localhost`, `127.0.0.1` or `::1`.


```bash
export DATABASE_URL=postgres://postgres:olb@localhost:5432/olb
npm run db:migrate     # apply pending migrations (startup does this when MIGRATE_ON_START=true)
export SEED_ADMIN_PASSWORD=... SEED_NORTE_PASSWORD=... \
  SEED_TIBURONES_PASSWORD=... SEED_VERIFIER_PASSWORD=...
npm run seed:league    # create missing Liga Metropolitana rows
export SEED_ADMIN_PASSWORD=...
npm run seed:full      # completed nine-inning game through the running API
```

The seed creates one organization, one active season, two divisions, four teams
with 18-player rosters and eight scheduled games. It is fictional and
create-only: existing organizations, players, rosters, games, users and
memberships are left untouched, so running it twice never resets a password or
a `namePublic` consent.

`seed:full` runs against a live API (`API_URL`, default
`http://127.0.0.1:3001`) after `seed:league`. It requires
`SEED_ADMIN_PASSWORD` (it has no fallback) and logs in as `SEED_ADMIN_EMAIL` /
that password, creates a Tiburones-Faros game with
`full` coverage and appends a deterministic nine-inning log (final 5-3), so
`/seasons/:id/games`, `/seasons/:id/stats` and `/seasons/:id/leaders` show a
played game with non-empty batting and pitching leaders. The marker venue
`Estadio Metropolitano · seed full` makes it idempotent: a final game prints
`already seeded` and a partial log resumes by event id without duplicating a
play. It does not change `seed:league` or its scheduled games.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/organizations` | List organizations |
| GET | `/seasons?organizationId=` | Seasons, active first then year descending |
| GET | `/seasons/:id` | Season with its competitions |
| GET | `/seasons/:id/competitions` | Competitions of a season |
| GET | `/competitions/:id/teams` | Team seasons in a competition |
| GET | `/team-seasons/:id` | Team season with its roster; names hidden unless consented |
| GET | `/seasons/:id/games?competitionId=` | Games with status and score |
| GET | `/seasons/:id/standings?competitionId=` | Standings grouped by competition |
| GET | `/seasons/:id/leaders?competitionId=` | Batting and pitching leaders from full-game logs |
| GET | `/seasons/:id/stats?competitionId=` | Standings groups plus batting and pitching leaders |
| GET | `/league-games/:id` | One catalog game with its folded status and score, plus its stored summary |

Game status and score are derived, never stored by hand. A `full` game is
projected from its event log. A `summary` or `external` game reads the
`game_summaries` row instead, and a game with neither stays `scheduled` with a
`null` score. Standings count only `final` and `forfeit` games: a tie counts as
a game played but adds no win or loss, and rows are ordered by winning
percentage, wins, runs against and name.

Season leaders fold the applied events of `full` games. Summary and external
games still count in the standings but cannot contribute player lines because
they have no play-by-play. Batting exposes PA, AB, H, HR, RBI, R, BB, SO, HBP
and AVG (three decimals, `null` when AB is zero); pitching exposes pitches, SO,
BB and appearances. Unsupported fields such as ERA are not invented. An unknown
season, competition, team season or competition filter answers `404`.

Player names are private by default. Public rosters and leaders return `#jersey`
or the position instead, with empty `firstName`/`lastName`; an organization
admin grants a per-player `public_name` consent before the full name appears.
`GET /admin/team-seasons/:id` returns full names only to an `org_admin` of the
season's organization or to `team_admin`/`scorer` of that exact team season;
other members see the public label for private players while players with
`namePublic: true` keep their name. `identified` is `true` when every returned
name is visible to the caller. Deleting a player
with `?force=true` removes the identity and roster rows while the event log
keeps only the opaque player id.

Free text in events (`note.text`, `note.tags`, `ball_in_play.description` and
`raw`, `amendment.note`, `discrepancy.resolution`, `interference.description`,
`ejection.reason`, `game.suspend.reason`, `game.start.umpires[].name`) is
private to the game's organization. The list is derived from the contract's
generated `PRIVATE_FIELDS`, so an event type or private field added by a later
contract minor is covered without a hand-maintained whitelist. Anonymous
callers and members of other organizations receive `"[redacted]"` for strings
and `[]` for arrays from `GET /games/:id/events`; organization members see the
stored text. Unknown payload and envelope string fields, including `actor.id`,
are also masked for those audiences. The response header `X-OLB-Projection` is
`full` when the caller sees all stored text and `redacted` otherwise; the value
is exposed to browser clients through CORS. An `Authorization` header that does
not authenticate answers `401` instead of falling back to anonymous. An
`org_admin` can make a field permanently private for every audience, including
`actor.id`, by writing a redaction; the contract-derived whitelist is enforced
and the redaction applies to members too. Field paths keep the API's existing
`<type>.<path>` format (`note.text`, `game.start.umpires[].name`,
`note.actor.id`), and the free-text search indexes `actor.id` as well.


## Authentication and scopes

Authentication is a Bearer token issued by `POST /auth/login` and kept as a
SHA-256 hash in the `sessions` table. A session expires 24 hours after the last
authenticated request: each request slides the expiry forward, with the database
write throttled to at most once every 15 minutes per session. No session can
outlive `SESSION_MAX_DAYS` (default seven days) from its creation, even under
continuous activity; `SESSION_TTL_HOURS` changes the sliding window. Logout
revokes the session immediately, and expired or revoked tokens answer `401`.
Email is matched case-insensitively. Passwords are stored with `scrypt`
using the OWASP cost (`N=131072, r=8, p=1`, about 0.3 s per verification) in a
self-describing form, `scrypt$N=...,r=...,p=...$<saltHex>$<hashHex>`, never in
clear text. A row written in the old three-part form still verifies and is
re-hashed on the next successful login, so the cost increase forces no resets.
The upgrade is a compare-and-swap against the hash that was just verified: if a
concurrent password reset changed the row, the login fails with the generic
`401` instead of restoring the old password. Stored cost parameters are
validated (power-of-two `N` up to 2^20, `r`/`p` up to 32, a 64-byte key and a
sane salt); a malformed or oversized hash fails closed without running scrypt.
Hashing and verification run asynchronously; a login for an unknown email pays
the same verification before the generic `401`, so response time does not
reveal whether an account exists. No auth response includes the password hash.
Responses under `/admin`, `/auth` and `/setup`, and
any request carrying an `Authorization` header, send
`Cache-Control: no-store`; every response appends `Vary: Authorization`, and
`X-Powered-By` is disabled.

```bash
curl -X POST http://localhost:3001/auth/login \
  -H 'content-type: application/json' \
  -d "{\"email\":\"admin@liga-metropolitana.olb\",\"password\":\"$SEED_ADMIN_PASSWORD\"}"
```

Use the returned `token` on guarded endpoints:

```bash
curl http://localhost:3001/auth/me -H "Authorization: Bearer $TOKEN"
curl -X POST http://localhost:3001/auth/logout -H "Authorization: Bearer $TOKEN"
```

`POST /auth/logout` is idempotent: repeating it with the same token still
answers `200`. Missing, malformed, expired or revoked tokens answer `401`.

`GET /auth/me` also returns `scoringOrganizations`: the organizations where the
caller may create games, resolved from every scoring role whatever its scope
(organization, competition or team season), deduplicated and sorted by name.
This is the same list `POST /games` uses to require `organizationId` when the
caller has scoring roles in more than one organization. Verifiers and viewers
get an empty list. The response also includes `expiresAt`, the current sliding
expiry, so a client can refresh before the session dies. The rest of the
response (`user` and `memberships`) keeps its shape.

```json
{
  "scoringOrganizations": [
    {
      "id": "0192f3d0-0000-7000-8000-000000000001",
      "name": "Liga Metropolitana"
    }
  ]
}
```

`npm run seed:league` also creates four fictional identities when they are
missing. Passwords come only from `SEED_ADMIN_PASSWORD`,
`SEED_NORTE_PASSWORD`, `SEED_TIBURONES_PASSWORD` and
`SEED_VERIFIER_PASSWORD`; the API has no built-in demo password. A later seed
run never updates an existing user's password or memberships. Databases seeded
before that rule may still carry the old public demo passwords. At boot the API
checks only the four known demo emails against that old list: production
refuses to start unless the operator sets `ALLOW_KNOWN_DEMO_PASSWORDS=1`, while
other environments log a warning. Change those passwords and remove the
override.

| Email | Scope |
| --- | --- |
| `admin@liga-metropolitana.olb` | `org_admin` on the organization |
| `norte@liga-metropolitana.olb` | `competition_admin` on Zona Norte |
| `tiburones@liga-metropolitana.olb` | `team_admin` and `scorer` on the Tiburones team season |
| `verificador@liga-metropolitana.olb` | `verifier` on Zona Norte |

The seed creates four users and five memberships (Tiburones holds two roles).
Passwords must satisfy the policy below on first creation; they are not
revalidated at login, so rotating the policy does not lock out an existing
account.

### Bootstrap (setup)

A fresh deployment has no users. `GET /setup/status` reports
`{ "required": true }` until the first user exists.

| Method | Path | Guard |
| --- | --- | --- |
| GET | `/setup/status` | public |
| POST | `/setup` | setup token and no users; `409` afterwards |

`POST /setup` creates the organization, its first `active` user and an
`organization` / `org_admin` membership in one call, then removes the token
file:

```bash
curl -X POST http://localhost:3001/setup \
  -H 'content-type: application/json' \
  -d '{
    "token": "...",
    "organization": { "name": "Liga Metropolitana", "slug": "liga-metropolitana" },
    "admin": { "name": "Admin", "email": "admin@liga.olb", "password": "at-least-12-chars" }
  }'
```

`GET /setup/status` exposes only `{ "required": boolean }`, which is all the web
wizard reads. `POST /setup` takes an advisory lock in Postgres, so two API
replicas cannot both observe an empty user table and create a different first
admin; the loser waits up to two seconds and answers `503`
`setup temporarily unavailable`, and a request after setup is complete answers
`409`. The memory store keeps a per-process queue.

The token comes from `SETUP_TOKEN`, or from `deploy/.setup-token` (mode
`0600`) when the env var is unset. On boot, if neither exists, the API
generates 32 random bytes, writes the file and logs only its path. The scaled
compose has no default token and refuses to start until `SETUP_TOKEN` is set.
The token is never returned or logged, comparison is constant time, `/setup`
allows five attempts per minute per normalized client address (IPv6 is grouped
by `/64`, IPv4-mapped addresses fold to IPv4), and a wrong token answers `401`.
The attempt budget uses Redis with its own key namespace when `REDIS_URL` is set,
and stays in-process otherwise. Setup writes the organization, admin and
membership in one Postgres transaction when the auth and league stores share
the pool, so a failed write leaves no orphan; the memory store compensates.
After a successful setup the endpoint answers `409` even with the right token.

The CLI uses the same public endpoint:

```bash
export SETUP_TOKEN="$(cat deploy/.setup-token)"
npm run setup -- \
  --org-name "Liga Metropolitana" \
  --org-slug liga-metropolitana \
  --admin-name "Admin" \
  --admin-email admin@liga.olb
```

The password comes from `--admin-password` or `SETUP_ADMIN_PASSWORD`; it is
never printed. `OLB_API_URL` defaults to `http://127.0.0.1:3001`; the command
prints the organization slug, the admin email and the login URL
(`OLB_LOGIN_URL`, or `OLB_VIEWER_URL` + `/login`, default
`http://127.0.0.1:3000/login`), and exits non-zero on error.

### Users and memberships

All routes below require an `org_admin` membership. Only users holding a
membership in the caller's organization are visible; another organization's
user answers `404`, never `403`. Emails are unique case-insensitively (stored
normalized, `409` on duplicates). New or changed passwords need 12 to 128
characters, cannot equal the account email or its local part, and cannot be one
of a small embedded list of common passwords; a password change revokes that
user's sessions. Login never revalidates the policy, so an older shorter
password keeps working until it is changed. An admin cannot disable their own
account (`409`). No action may disable a user or remove a membership when that
would leave an organization without an active `org_admin`: the check locks that
organization's `org_admin` rows in a transaction, so concurrent
A-removes-B / B-removes-A requests still leave one admin (`409`), and disabling
a user checks every organization where they are an `org_admin`.

| Method | Path | Body / notes |
| --- | --- | --- |
| GET | `/admin/users` | users with a membership in the organization |
| POST | `/admin/users` | `{email,name,password,memberships?}` → `{user,memberships}` |
| PATCH | `/admin/users/:id` | `{name?,email?,status?}` (`active`/`disabled`) |
| POST | `/admin/users/:id/password` | `{password}`; revokes that user's sessions |
| POST | `/admin/users/:id/unlock` | clears the account's login backoff → `{unlocked:true,userId}` |
| GET | `/admin/memberships` | optional `?userId=` filter |
| POST | `/admin/memberships` | `{userId,scopeType,scopeId,role}` |
| DELETE | `/admin/memberships/:id` | revoke one membership |

`scopeType` is `organization`, `competition` or `team_season`; `role` is
`org_admin`, `competition_admin`, `team_admin`, `scorer`, `verifier` or
`viewer`. `viewer` is an authenticated read-only membership: it grants no admin
or scoring write, never appears in `scoringOrganizations`, and exists so an
organization can give someone a login that reads unredacted event text without
letting them score. A membership scope must belong to the caller's organization
(competition → season → organization, team season → season → organization);
a cross-organization scope answers `404`. A user created without memberships is
not manageable by an `org_admin` (password reset, disable, unlock or a new
membership answer `404`): otherwise an admin of any organization could claim an
orphan account by resetting its password.

### Admin writes

Public reads stay public. Authenticated admin reads and every admin write
require a Bearer token and a membership that covers the target row. A missing
token answers `401`; a token without the needed scope answers `403`; an invalid
body answers `400`; an unknown reference answers `404`. Failed logins are
throttled per address and email: five failures per fifteen-minute window, thirty
per address. The email-only bucket adds exponential backoff across addresses:
after five failures it blocks for 30 seconds, doubling on each further failure
up to the 15-minute window. A blocked attempt answers `429` with
`retryAfterSeconds`, and the API logs a structured `login_lockout` warning with
the user id (or a short keyed pseudonym for an unknown email) and an IP prefix,
never the raw email or address. An `org_admin` of an organization the user
belongs to can clear only the account bucket with
`POST /admin/users/:id/unlock`; address buckets stay in place. The backoff
trades resistance to password spraying for availability: anyone who knows an
email can deliberately lock that account for repeated short intervals, up to
15 minutes. Admins can unlock it, and the alternative (no per-account bucket)
lets a distributed attack test many passwords against one account. The default
`basic` limiter is in-process and assumes one API replica; the scaled
deployment sets `REDIS_URL` and shares all buckets across replicas (ADR 0011).

| Method | Path | Required scope |
| --- | --- | --- |
| POST | `/admin/seasons` | `org_admin` of `organizationId` |
| POST | `/admin/competitions` | `org_admin` of the season's organization, or `competition_admin` of a competition in that season |
| POST | `/admin/teams` | `org_admin` of `organizationId` |
| POST | `/admin/team-seasons` | `org_admin` of the season's organization, or `competition_admin` of `competitionId` |
| POST | `/admin/players` | `org_admin` of `organizationId` |
| GET | `/admin/team-seasons/:id` | any membership in the team season's organization; full names only for `org_admin` or that team's `team_admin`/`scorer` |
| GET/POST/DELETE | `/admin/players/:id/consent` | `org_admin` of the player's organization |
| DELETE | `/admin/players/:id/consent/guardian` | `org_admin`; `409` while consent is active |
| POST | `/admin/games/:gameId/events/:eventId/redactions` | `org_admin` of the game's organization |
| GET | `/admin/games/:gameId/redactions` | `org_admin` of the game's organization |
| GET | `/admin/free-text?q=` | `org_admin`; searches recent games of the caller's organizations |
| POST | `/admin/roster-entries` | `team_admin`/`scorer` of the team season, or a competition/organization admin above it |
| POST | `/admin/games` | `competition_admin` of the competition, or `team_admin`/`scorer` of either team season |

Seasons have one active row per organization: creating an active season
archives the others. Admin-created ids are server-generated UUIDv7 values; the
client cannot set or reuse one. Creating a game writes a `scheduled` catalog
row with `lastSeq = -1` and appends no events. The event log remains the only
source of truth for a `full` game's state and score.

```bash
curl -X POST http://localhost:3001/admin/games \
  -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{
    "seasonId": "...",
    "competitionId": "...",
    "homeTeamSeasonId": "...",
    "awayTeamSeasonId": "...",
    "scheduledStart": "2027-04-10T18:00:00.000Z",
    "venue": "Parque Central"
  }'
```

### League bundle export/import

An organization admin can move league configuration between deployments with
the `olb.league/1` bundle. The bundle carries seasons, competitions, teams,
team seasons with their rosters, and scheduled games only. Users, memberships,
events, proposals, summaries and games with events or a final score are never
exported.

By default the bundle is privacy-preserving: a player without public-name
consent appears under the same public label the viewer uses (jersey or
position), never as a full name, and no guardian data is included.
`?identified=true` (organization admin) adds full names and a top-level
`consents` list with the guardian name, relationship and timestamps.

| Method | Path | Required scope | Result |
| --- | --- | --- | --- |
| GET | `/admin/export?seasonId=&identified=` | `org_admin` of the season's organization; all seasons when the user administers one organization | `application/json` attachment |
| POST | `/admin/import?dryRun=true` | `org_admin` of the target organization | `200` dry-run diff, `201` applied |

The export body is the bundle itself:

```json
{
  "format": "olb.league/1",
  "exportedAt": "2026-11-11T18:00:00.000Z",
  "identified": false,
  "organization": { "slug": "liga-metropolitana", "name": "Liga Metropolitana" },
  "seasons": [{
    "id": "...", "year": 2026, "name": "2026", "status": "active",
    "startsOn": "2026-03-01", "endsOn": "2026-11-30",
    "competitions": [{
      "id": "...", "name": "Zona Norte", "kind": "division",
      "parentId": null, "level": 1, "sortOrder": 1
    }]
  }],
  "teams": [{ "id": "...", "name": "Tiburones", "slug": "tiburones", "abbreviation": "TIB" }],
  "teamSeasons": [{
    "id": "...", "teamId": "...", "seasonId": "...", "competitionId": "...",
    "name": "Tiburones", "abbreviation": "TIB",
    "roster": [{
      "id": "...",
      "player": { "id": "...", "firstName": "#2", "lastName": "" },
      "jersey": "2", "primaryPosition": "C",
      "eligibilityStart": "2026-03-01", "eligibilityEnd": null,
      "status": "active"
    }]
  }],
  "games": [{
    "id": "...", "seasonId": "...", "competitionId": "...",
    "homeTeamSeasonId": "...", "awayTeamSeasonId": "...",
    "scheduledStart": "2026-03-14T22:00:00.000Z",
    "venue": "Estadio Metropolitano", "coverage": "full",
    "dataSource": "official", "rulesProfile": null
  }],
  "consents": []
}
```

`POST /admin/import` takes that bundle as the request body directly (no
wrapper). The target is always the authenticated user's organization; the
bundle organization is metadata and its slug must match the target, otherwise
the request answers `409 organization_mismatch`. `dryRun` defaults to `false`;
a dry run writes nothing and returns
`{dryRun, created, updated, unchanged, conflicts, warnings}`. Counts cover
`seasons`, `competitions`, `teams`, `teamSeasons`, `players`, `rosterEntries`
and `games`.

Import matches rows by ID inside the target organization. A conflicting natural
key (team slug, season year, competition name, team-season team/season or name,
roster player/team season/eligibility start, game identity) or an ID owned by
another organization aborts with `409` and a conflict list; nothing is guessed
and nothing is written. On Postgres, applying runs in one transaction in dependency order, so a
conflict rolls the whole import back; the in-memory store snapshots its league
maps and restores them on failure. A second identical import reports
`created: 0, updated: 0`. Rows absent from
the bundle are never deleted. A game that already has events is left unchanged
and reported as a warning. Import always stores new players with
`namePublic: false` and never imports consent records, even from an identified
bundle: consent is granted inside the target organization, not copied from a
file. When the bundle has `identified: false`, an existing player keeps its
stored names; the masked label only creates missing players and never
overwrites data already in the target database.

The CLI uses the same endpoints, so the same scope rules apply:

```bash
npm run league:export -- --out league.json [--season <season-id>]
npm run league:import -- --file league.json [--dry-run] [--org <slug>]
```

Both read `OLB_API_URL` (default `http://127.0.0.1:3001`). Authentication is
`OLB_TOKEN`, or `OLB_EMAIL` plus `OLB_PASSWORD` to log in first. The token is
never printed. Import prints the created/updated/unchanged counts, warnings and
conflicts, and exits non-zero on a conflict or request error.

### Game writes

Legacy game writes now require a Bearer token and a scope that covers the
game. Reads (`GET /games`, `/state`, `/events`, `/boxscore`, `/stream`,
`/proposals`, `/standings`) stay public. A missing token answers `401`; an
authenticated user without the needed role answers `403`.

| Method | Path | Required scope |
| --- | --- | --- |
| POST | `/games` | any `org_admin`, `competition_admin`, `team_admin` or `scorer` membership |
| POST | `/games/:id/start` | catalog game: `org_admin` of its season's organization, `competition_admin` of its competition, or `team_admin`/`scorer` of either team season; claimed legacy game: a scoring membership of its organization |
| POST | `/games/:id/finish` | same as `start` |
| POST | `/games/:id/events` | same as `start` |
| POST | `/games/:id/proposals` | scoring roles above, plus `verifier` of the game's competition |
| POST | `/games/:id/proposals/:pid/resolve` | scoring roles above; a `verifier` cannot resolve |

A legacy game is one with no league catalog row. Games created through
`POST /games` are stamped with the creator's organization and follow its
scoring memberships. Older rows without an organization are read-only until an
operator claims them:

```bash
npm run games:claim -- --game <game-uuidv7> --organization <organization-uuidv7>
```

The command needs `DATABASE_URL`, refuses catalog games and games that already
have an organization, and prints the game, organization name and id on success.
After a claim, the normal organization rules apply to writes, private text and
redactions. The demo seed creates games through `POST /games`, so it must
authenticate as an organization member; `seed:full` already logs in with
`SEED_ADMIN_EMAIL`/`SEED_ADMIN_PASSWORD`.

Appending a pitch:

```bash
curl -X POST http://localhost:3001/games/$GAME/events \
  -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{
    "type": "pitch",
    "source": "human",
    "actor": { "kind": "user", "id": "usr_01HX" },
    "payload": {
      "pitchNo": 1,
      "batter": "0192f3a2-0001-7000-8000-000000000001",
      "pitcher": "0192f3a2-0001-7000-8000-000000000002",
      "count": { "balls": 0, "strikes": 0 },
      "call": "S"
    }
  }'
```

The client may supply `id` (a UUIDv7) and `occurredAt`. A retried POST with
the same `id` returns the stored event instead of appending a duplicate, even
when the retry carries a different payload; reusing the id in another game
answers `409`. `seq`, `recordedAt` and `contract` are always assigned by the
server, and an invalid id fails validation with `400`.

## How it works

```
POST /games/:id/events
        │
        ▼
  @olb/contract parseAnyEvent  reject malformed events; keep unknown types as opaque
        │
        ▼
  EventStore.append(gameId)     assign seq atomically, persist
        │
        ▼
  foldEvents(events)            pure projection, no writes
```

Three properties are worth stating explicitly:

- **The log is the source of truth.** `GET /state`, `/boxscore` and
  `/standings` are recomputed from events, never stored, so a corrected or
  amended event changes history the same way for every consumer (whitepaper P4).
- **Validation happens once, at the boundary.** Events are parsed with the
  local contract checkout (tag `v0.4.0`) before they are stored, so an invalid
  `call` code or a missing actor never reaches the log.
- **Unknown fields and event types survive.** The contract is open; a newer
  scorekeeper can send a field this build does not know and the API stores it
  untouched. A well-formed event whose `type` this build does not know is
  accepted, stored and skipped by the fold, never rejected or dropped.

`GameState` follows `gameState` in the contract's common schema, so the same
object can be wrapped in a realtime `snapshot` message without translation.

## Revisions and undo

The log is append-only: a correction is a new event, never a rewrite. To
replace an event, POST the replacement with the same `type` and `payload`
shape as the original and set `revisionOf` to the id of the event being
corrected:

```bash
curl -X POST http://localhost:3001/games/$GAME/events \
  -H 'content-type: application/json' \
  -d '{
    "id": "0192f3b2-0000-7000-8000-000000000001",
    "revisionOf": "0192f3b2-0000-7000-8000-000000000000",
    "type": "pitch",
    "source": "human",
    "actor": { "kind": "user", "id": "usr_01HX" },
    "payload": {
      "pitchNo": 1,
      "batter": "0192f3a2-0001-7000-8000-000000000001",
      "pitcher": "0192f3a2-0001-7000-8000-000000000002",
      "count": { "balls": 0, "strikes": 0 },
      "call": "S"
    }
  }'
```

The projection applies the revision and skips the replaced event. A chain
`A <- B <- C` applies only `C`, because both `A` and `B` are superseded.

To void an event without a replacement, append an `amendment` with
`payload.replacement: null` and either `payload.targetId` or `payload.targetSeq`
naming the event to remove. The target is skipped by the projection, and the
amendment itself is a no-op in the fold:

```json
{
  "type": "amendment",
  "source": "human",
  "actor": { "kind": "user", "id": "usr_01HX" },
  "payload": {
    "targetId": "0192f3b2-0000-7000-8000-000000000010",
    "targetSeq": 3,
    "reason": "other",
    "replacement": null
  }
}
```

`targetId` is authoritative and `targetSeq` is a compatibility cursor. When
`targetId` is present, the API rewrites `payload.targetSeq` to the target's
actual server sequence before storing the amendment, so an offline device that
only knows its local cursor can still undo, and legacy consumers that read only
`targetSeq` receive the right number. Only when `targetId` is absent does
`targetSeq` identify the target. The API still enforces the contract's
cross-event rules on append: the target must exist in this game, precede the
correction, and not be an amendment, and `revisionOf` must name an earlier
event in the same game. A target that exists in another game answers `409`; a
missing target answers `400`. The fold voids by `targetId` when present and
falls back to `targetSeq` only when the id is absent. A retry with the same
event `id` returns the stored, normalised amendment rather than appending a
second one.

Skipped events still count as consumed: `lastSeq` reflects the highest
sequence number in the log, so a client resuming from `fromSeq` never replays
a corrected or voided event.

Two stores implement the same `EventStore` interface: `MemoryEventStore` for
development and tests, and `PostgresEventStore` for real use. Postgres takes a
row lock on the game (`SELECT ... FOR UPDATE`) before computing the next
sequence number, which keeps two API replicas from writing the same `seq`.

## Proposals

Two-person mode lets a non-authoritative spotter suggest a play without writing
game data. A proposal lives in its own `proposals` table, never in
`GameState` and never in the event log:

```bash
curl -X POST http://localhost:3001/games/$GAME/proposals \
  -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{
    "author": "Verificador",
    "payload": { "kind": "pitch", "call": "S" }
  }'
```

`author` defaults to `"Verificador"` and is limited to 60 characters. The
payload is either `{ "kind": "pitch", "call": "B"|"C"|"S"|"F"|"T" }` or
`{ "kind": "outcome", "code": "out"|"1B"|"2B"|"3B"|"HR"|"E"|"FC" }`; anything
else answers `400`, and an unknown game answers `404`.

`GET /games/:id/proposals?status=open|accepted|rejected|all` returns proposals
ordered by creation time, `open` by default. Resolve one with
`POST /games/:id/proposals/:pid/resolve` and
`{ "status": "accepted"|"rejected" }`; resolving an already resolved proposal
returns it unchanged, so a retry is safe.

A proposal is an inbox, not game data. Accepting one does not append an event:
only the authoritative writer appends the accepted play, and `GET /state` and
`GET /events` never include proposals.

## Box score and standings

`GET /games/:id/boxscore` derives every number from the log. Runs come from the
plays that reach home (or the official `finalScore`), hits from play codes that
start with `S`, `D`, `T` or `HR` and are not sacrifices, errors from E-codes and
`error` fielding roles, and the linescore from each `inning.end.runsScored`,
padded to nine innings with `null`. Batting and pitching lines are keyed by
player id and labelled from the league roster. A hidden public name arrives as
its jersey number or position; a game without a roster omits player lines
rather than inventing identities. There is no fielding line yet.

`GET /standings` folds every game and counts only `final` games plus `forfeit`
games (a forfeit is terminal too). Teams are grouped by their exact label, and
the table is ordered by winning percentage and then run differential.

## Not implemented yet

- Realtime resume from an event cursor (the SSE stream starts with a snapshot;
  clients still reconcile through `/games/:id/events?fromSeq=`)
- Advanced statistics such as ERA, fielding and situational splits

## Development

```bash
npm run lint
npm run typecheck
npm test            # fold rules, lifecycle, HTTP reads, auth/scopes and admin writes
npm run test:coverage
npm run dev         # tsc --watch plus node --watch on dist/main.js
```

Commits need a DCO sign-off: use `git commit -s`; CI checks it.

### Running the full suite

The Postgres and Redis integration suites are skipped unless their URLs are
set. `deploy/docker-compose.test.yml` starts throwaway instances on loopback:
Postgres on `55432` and Redis on `56379`, both with data on tmpfs. The
credentials below are test-only.

```bash
npm run test:services:up

TEST_DATABASE_URL=postgres://olb_test:olb_test@127.0.0.1:55432/olb_test \
TEST_REDIS_URL=redis://127.0.0.1:56379 \
npm test

npm run test:services:down
```

`TEST_DATABASE_URL` must point at a disposable database: the tests create and
drop schemas there.

## License

Apache-2.0. Contributions use the DCO; see the
[whitepaper](https://github.com/beny0102/olb) for governance.
