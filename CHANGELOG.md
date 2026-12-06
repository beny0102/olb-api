# Changelog

All notable changes to this repository are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). The coordinated
candidate tag is `v0.1.0-rc.4`; `package.json` keeps the `0.1.0` application
version.

## [0.1.0-rc.4] - 2026-12-05

This candidate folds the 2026-12-04 hardening phases into the Phase 1 league
API. It pins contract `v0.4.0`, includes migrations through `006_audit_log`,
and changes several operator-visible defaults. Read the
[release note](https://github.com/beny0102/olb-whitepaper/blob/main/docs/release-notes/v0.1.0-rc.4.md)
before upgrading an existing deployment.

### Added

- Shared `@olb/contract/domain` projection for state, linescore, box score,
  season stats, standings, rules and finish eligibility, with golden game
  fixtures and API regression baselines from real synthetic logs.
- Contract 0.3/0.4 support: open event types are stored and ignored by the
  fold, SSE frames are typed, amendments resolve by `targetId`, `game.start`
  carries team descriptors and rules, and private fields come from the
  contract.
- Per-player batting and pitching box score, standings and league summaries
  derived from the event log.
- Privacy controls: game ownership, consent lookup, guardian erasure,
  permanent event redactions, private-field masking, privacy-preserving
  league export/import and an audited physical purge for redacted bodies.
- `audit_log` with same-transaction writes for consent changes, redactions,
  purges, identified exports, game deletion, guardian erasure, league import,
  player deletion, free-text search, account unlock and other sensitive
  operations. Audit rows carry no foreign keys so they outlive their subjects.
- Canonical `deploy/` packages: basic and scaled Compose files, generated
  mode-600 secrets, Postgres owner/runtime roles, optional Caddy TLS gateway,
  password-protected scaled Redis, encrypted backups, validated restore and
  one-shot `migrate`/`roles` services.
- Structured JSON request logs with request ids, `/health/live`,
  `/health/ready`, readiness-aware `/health` and opt-in Prometheus `/metrics`.
- Stable machine-readable error `code`, `Retry-After` and `X-Total-Count`
  response headers, and `limit`/`offset` pagination on list and event reads.
- Viewer membership as an authenticated read-only role; organization admins
  can clear account lockouts; `/auth/me` lists scoring organizations.
- CI on `main`, pull requests and `v*` tags, with Postgres/Redis services,
  coverage thresholds, lint, dependency audit and a Docker build.

### Changed

- **Breaking (operator): the API default port is `3001`**, not `3000`. The
  basic Compose package publishes the API on loopback `3201`; set `PORT`,
  `API_URL`, `NEXT_PUBLIC_API_URL`, proxy rules and probes accordingly.
- **Breaking (operator): `CORS_ORIGIN` is required in production** and is a
  comma-separated allowlist. `*` is rejected and there is no wildcard
  fallback.
- **Breaking (operator): seeding is opt-in.** `SEED=0` by default; `SEED=1`
  requires `SEED_ADMIN_PASSWORD`, `SEED_NORTE_PASSWORD`,
  `SEED_TIBURONES_PASSWORD` and `SEED_VERIFIER_PASSWORD`. Seeds only create
  missing rows and never reset an edited password or consent.
- **Breaking (operator): there is no default `SETUP_TOKEN`.** Generate the
  deployment `.env` with `deploy/init-env.sh`, set `SETUP_TOKEN` or
  `SETUP_TOKEN_FILE`, and remove or rotate the token after first-run setup.
- **Breaking (operator): known demo passwords stop a production boot.** Set
  real passwords, or explicitly acknowledge the risk with
  `ALLOW_KNOWN_DEMO_PASSWORDS=1` for a temporary migration only.
- **Breaking (operator): the canonical packages run migrations once** through
  the owner-role `migrate` service, re-apply grants with `roles`, and start the
  API with `MIGRATE_ON_START=false`. A late or missing migration leaves
  `/health/ready` at `503`; the API no longer performs DDL at startup.
- **Breaking (operator): Postgres uses separate owner and runtime roles.**
  `olb_owner` migrates and owns objects; `olb_api` has DML only and no
  `UPDATE`/`DELETE`/`TRUNCATE` on `events` or `audit_log`. Existing
  single-role databases upgrade with `./deploy/apply-roles.sh
  --legacy-owner <old-owner>` after a backup.
- **Breaking (operator): sessions slide for 24 hours with a 7-day absolute
  maximum.** `SESSION_TTL_HOURS` and `SESSION_MAX_DAYS` override the defaults;
  idle users must authenticate again.
- **Breaking (operator): request bodies are bounded.** Global JSON is 1 MB,
  authenticated `/admin/import` is 10 MB and one event is 64 KiB; larger
  requests receive `413`.
- **Breaking (operator): `/health` returns `503` when the API is not ready.**
  Use `/health/live` for process liveness and `/health/ready` for database,
  migration-ledger and configured Redis checks.
- **Breaking (operator): production backups refuse plaintext by default.**
  Set `BACKUP_AGE_RECIPIENT` for age encryption, or explicitly set
  `BACKUP_ALLOW_PLAINTEXT=1` when the storage is protected by other means.
- **Breaking (operator): Node 24 is required** for the image, plain-process
  deployment and CI.
- **Breaking (operator): `/metrics` needs a token in production.** Enable it
  with `METRICS_ENABLED=1` and set `METRICS_TOKEN`; otherwise it stays `404`.
- Appends are serialized under the game row lock and a retry returns the
  already-stored event before validating the body again; `seq` is maintained
  by a database trigger.
- Pagination is backward compatible: response bodies remain arrays and totals
  move to `X-Total-Count`. `/games` defaults to the 100 most recent games;
  event reads default to and cap at 10,000.
- Postgres TLS verifies the server certificate by default (`PGSSL=true`);
  private CAs use `PGSSL_CA`.
- Dependency updates include NestJS 11.2.12, Vitest 5.1.2 and Node 24 images.

### Fixed

- Current batter, batter destination, linescore, finish eligibility, season
  stats and standings now come from the shared domain instead of divergent
  local folds.
- Lifecycle, deletion, identity-edit, import and user-edit races re-check
  inside their transactions; second `game.end`, late `game.start` and invalid
  resume transitions are rejected.
- Migration checksums are verified at startup, migrations run under a bounded
  advisory lock, and a failed migration leaves no ledger row.
- Password hashing is asynchronous scrypt with stored, validated parameters;
  rehashes use compare-and-swap and unknown-email logins keep a timing-equal
  path.
- Setup, admin edits and guardianship changes no longer leave cross-store
  orphans; the last organization admin cannot be removed.
- SSE delivers sequence zero, current heartbeats and idle-game eviction;
  per-address IPv6 buckets are normalized to `/64`.
- League and standings reads batch their log and summary queries; seasons are
  paged in SQL.
- Logs and audit metadata no longer include names, emails, tokens, bodies or
  query strings.

### Security

- `events` and `audit_log` reject `UPDATE`, `DELETE` and `TRUNCATE` through
  triggers; the operator purge paths use transaction-local settings. The
  canonical runtime role cannot use those settings to bypass the grants.
- Postgres role separation, certificate-verified TLS, backend-only ports and
  HSTS through the gateway.
- Stronger password policy, per-account login throttling with backoff,
  serialized first-run setup, restricted CORS, no-cache headers for sensitive
  responses and bounded SSE/request limits.
- Backups are mode-600, validated before publication and encrypted with age in
  production unless explicitly acknowledged.
- PII is excluded from logs; private event text is masked or redacted, and
  identified exports are audited.

### Removed

- `seed-demo`, built-in demo passwords and the default scaled `SETUP_TOKEN`.
- Implicit DDL at API startup in the canonical Compose packages; migrations
  are an explicit, owner-run step.

## [0.1.0-rc.3] - 2026-11-23

Scaled multi-replica package: Redis Pub/Sub fan-out, shared login counters,
Caddy gateway and migration safety.

## [0.1.0-rc.2] - 2026-11-23

Dependency-only candidate: Vitest 5.1.1.

## [0.1.0-rc.1] - 2026-11-23

First release candidate: event-log API, scheduled game lifecycle, per-player
box score, standings, container image and privacy controls.

[0.1.0-rc.4]: https://github.com/beny0102/olb-api/compare/v0.1.0-rc.3...v0.1.0-rc.4
[0.1.0-rc.3]: https://github.com/beny0102/olb-api/compare/v0.1.0-rc.2...v0.1.0-rc.3
[0.1.0-rc.2]: https://github.com/beny0102/olb-api/compare/v0.1.0-rc.1...v0.1.0-rc.2
[0.1.0-rc.1]: https://github.com/beny0102/olb-api/releases/tag/v0.1.0-rc.1
