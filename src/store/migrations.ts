import { createHash } from "node:crypto";
import type pg from "pg";

export interface Migration {
  version: string;
  sql: string;
}

/**
 * Versioned DDL. Migrations are append-only: never edit one that has shipped,
 * add a new version instead.
 */
export const MIGRATIONS: Migration[] = [
  {
    version: "001_league_domain",
    sql: `
CREATE TABLE IF NOT EXISTS games (
  id uuid PRIMARY KEY,
  home_team text NOT NULL,
  away_team text NOT NULL,
  scheduled_start timestamptz,
  venue text,
  created_at timestamptz NOT NULL,
  seq integer NOT NULL DEFAULT -1
);

CREATE TABLE IF NOT EXISTS events (
  game_id uuid NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  seq integer NOT NULL,
  body jsonb NOT NULL,
  PRIMARY KEY (game_id, seq)
);

CREATE UNIQUE INDEX IF NOT EXISTS events_event_id_unique ON events ((body->>'id'));

CREATE TABLE IF NOT EXISTS proposals (
  id uuid PRIMARY KEY,
  game_id uuid NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL,
  author text NOT NULL,
  status text NOT NULL,
  payload jsonb NOT NULL
);

CREATE INDEX IF NOT EXISTS proposals_game_status ON proposals (game_id, status);

CREATE TABLE IF NOT EXISTS organizations (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  slug text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS seasons (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name text NOT NULL,
  year integer NOT NULL,
  status text NOT NULL CHECK (status IN ('active', 'archived')),
  starts_on date,
  ends_on date,
  UNIQUE (organization_id, year)
);

CREATE TABLE IF NOT EXISTS competitions (
  id uuid PRIMARY KEY,
  season_id uuid NOT NULL REFERENCES seasons(id) ON DELETE CASCADE,
  parent_id uuid REFERENCES competitions(id) ON DELETE SET NULL,
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('league', 'division')),
  level integer NOT NULL DEFAULT 1,
  sort_order integer NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS teams (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name text NOT NULL,
  slug text NOT NULL UNIQUE,
  abbreviation text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS team_seasons (
  id uuid PRIMARY KEY,
  team_id uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  season_id uuid NOT NULL REFERENCES seasons(id) ON DELETE CASCADE,
  competition_id uuid REFERENCES competitions(id) ON DELETE SET NULL,
  name text NOT NULL,
  abbreviation text,
  UNIQUE (team_id, season_id),
  UNIQUE (season_id, name)
);

CREATE TABLE IF NOT EXISTS players (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  first_name text NOT NULL,
  last_name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS roster_entries (
  id uuid PRIMARY KEY,
  team_season_id uuid NOT NULL REFERENCES team_seasons(id) ON DELETE CASCADE,
  player_id uuid NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  jersey text,
  primary_position text,
  eligibility_start date,
  eligibility_end date,
  status text NOT NULL CHECK (status IN ('active', 'inactive')),
  UNIQUE (team_season_id, player_id, eligibility_start)
);

CREATE TABLE IF NOT EXISTS game_summaries (
  game_id uuid PRIMARY KEY REFERENCES games(id) ON DELETE CASCADE,
  home_score integer,
  away_score integer,
  linescore jsonb,
  team_box jsonb,
  source text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE games
  ADD COLUMN IF NOT EXISTS season_id uuid REFERENCES seasons(id),
  ADD COLUMN IF NOT EXISTS competition_id uuid REFERENCES competitions(id),
  ADD COLUMN IF NOT EXISTS home_team_season_id uuid REFERENCES team_seasons(id),
  ADD COLUMN IF NOT EXISTS away_team_season_id uuid REFERENCES team_seasons(id),
  ADD COLUMN IF NOT EXISTS coverage text NOT NULL DEFAULT 'full'
    CHECK (coverage IN ('full', 'summary', 'external')),
  ADD COLUMN IF NOT EXISTS data_source text NOT NULL DEFAULT 'official'
    CHECK (data_source IN ('official', 'team_report', 'import', 'external')),
  ADD COLUMN IF NOT EXISTS rules_profile jsonb;

CREATE INDEX IF NOT EXISTS seasons_org_status ON seasons (organization_id, status);
CREATE INDEX IF NOT EXISTS competitions_season ON competitions (season_id);
CREATE INDEX IF NOT EXISTS team_seasons_season ON team_seasons (season_id);
CREATE INDEX IF NOT EXISTS roster_entries_team ON roster_entries (team_season_id);
CREATE INDEX IF NOT EXISTS games_season ON games (season_id);
CREATE INDEX IF NOT EXISTS games_competition ON games (competition_id);
CREATE INDEX IF NOT EXISTS games_home_team ON games (home_team_season_id);
CREATE INDEX IF NOT EXISTS games_away_team ON games (away_team_season_id);
`,
  },
  {
    version: "002_auth",
    sql: `
CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY,
  email text NOT NULL UNIQUE,
  name text NOT NULL,
  password_hash text NOT NULL,
  status text NOT NULL CHECK (status IN ('active', 'disabled')),
  created_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);

CREATE TABLE IF NOT EXISTS memberships (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scope_type text NOT NULL CHECK (scope_type IN ('organization', 'competition', 'team_season')),
  scope_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN (
    'org_admin', 'competition_admin', 'team_admin', 'scorer', 'verifier', 'viewer'
  )),
  created_at timestamptz NOT NULL,
  UNIQUE (user_id, scope_type, scope_id, role)
);

CREATE INDEX IF NOT EXISTS sessions_token_hash ON sessions (token_hash);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions (user_id);
CREATE INDEX IF NOT EXISTS memberships_user ON memberships (user_id);
CREATE INDEX IF NOT EXISTS memberships_scope ON memberships (scope_type, scope_id);
`,
  },
  {
    version: "003_player_privacy",
    sql: `
ALTER TABLE players
  ADD COLUMN IF NOT EXISTS name_public boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS player_consents (
  id uuid PRIMARY KEY,
  player_id uuid NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  scope text NOT NULL CHECK (scope IN ('public_name')),
  guardian_name text NOT NULL,
  relationship text,
  granted_at timestamptz NOT NULL,
  revoked_at timestamptz,
  recorded_by uuid REFERENCES users(id) ON DELETE SET NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS player_consents_active
  ON player_consents (player_id, scope)
  WHERE revoked_at IS NULL;
`,
  },
  {
    version: "004_privacy_hardening",
    sql: `
ALTER TABLE games
  ADD COLUMN IF NOT EXISTS organization_id uuid;

CREATE INDEX IF NOT EXISTS games_organization ON games (organization_id);

CREATE TABLE IF NOT EXISTS event_redactions (
  event_id uuid NOT NULL,
  game_id uuid NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  field_path text NOT NULL,
  reason text NOT NULL,
  actor_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (event_id, field_path)
);

CREATE INDEX IF NOT EXISTS event_redactions_game ON event_redactions (game_id);
`,
  },
  {
    version: "005_append_only_events",
    sql: `
-- The log is append-only after insert. A controlled purge may rewrite bodies
-- only inside a transaction that opts in with SET LOCAL olb.event_purge = 'on'.
CREATE OR REPLACE FUNCTION olb_reject_event_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('olb.event_purge', true) = 'on' THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'events are append-only: % is not allowed', TG_OP
    USING ERRCODE = 'integrity_constraint_violation';
END;
$$;

DROP TRIGGER IF EXISTS events_no_update_delete ON events;
CREATE TRIGGER events_no_update_delete
  BEFORE UPDATE OR DELETE ON events
  FOR EACH ROW EXECUTE FUNCTION olb_reject_event_mutation();

DROP TRIGGER IF EXISTS events_no_truncate ON events;
CREATE TRIGGER events_no_truncate
  BEFORE TRUNCATE ON events
  FOR EACH STATEMENT EXECUTE FUNCTION olb_reject_event_mutation();

-- Row columns are a queryable copy of the body; they may not drift from it.
ALTER TABLE events DROP CONSTRAINT IF EXISTS events_body_identity;
ALTER TABLE events ADD CONSTRAINT events_body_identity CHECK (
  body->>'gameId' = game_id::text
  AND body->>'seq' = seq::text
) NOT VALID;
ALTER TABLE events VALIDATE CONSTRAINT events_body_identity;
`,
  },
  {
    version: "005b_proposal_status",
    sql: `
ALTER TABLE proposals DROP CONSTRAINT IF EXISTS proposals_status_check;
ALTER TABLE proposals ADD CONSTRAINT proposals_status_check
  CHECK (status IN ('open', 'accepted', 'rejected')) NOT VALID;
ALTER TABLE proposals VALIDATE CONSTRAINT proposals_status_check;
`,
  },
  {
    version: "005c_session_expiry",
    sql: `
CREATE INDEX IF NOT EXISTS sessions_expires_at ON sessions (expires_at);
`,
  },
  {
    version: "005d_membership_cleanup",
    sql: `
-- memberships.scope_id is polymorphic and cannot carry a foreign key, so the
-- owning row removes its memberships when it is deleted.
CREATE OR REPLACE FUNCTION olb_delete_scope_memberships() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM memberships
   WHERE scope_type = TG_ARGV[0] AND scope_id = OLD.id;
  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS organizations_memberships_cleanup ON organizations;
CREATE TRIGGER organizations_memberships_cleanup
  AFTER DELETE ON organizations
  FOR EACH ROW EXECUTE FUNCTION olb_delete_scope_memberships('organization');

DROP TRIGGER IF EXISTS competitions_memberships_cleanup ON competitions;
CREATE TRIGGER competitions_memberships_cleanup
  AFTER DELETE ON competitions
  FOR EACH ROW EXECUTE FUNCTION olb_delete_scope_memberships('competition');

DROP TRIGGER IF EXISTS team_seasons_memberships_cleanup ON team_seasons;
CREATE TRIGGER team_seasons_memberships_cleanup
  AFTER DELETE ON team_seasons
  FOR EACH ROW EXECUTE FUNCTION olb_delete_scope_memberships('team_season');
`,
  },
  {
    version: "005e_game_seq",
    sql: `
-- Existing deployments may carry a games.seq that drifted before the guard;
-- reconcile it with the log before the trigger starts rejecting writes.
UPDATE games g
SET seq = m.max
FROM (
  SELECT game_id, max(seq) AS max
    FROM events
   GROUP BY game_id
) m
WHERE g.id = m.game_id AND g.seq IS DISTINCT FROM m.max;

UPDATE games g
SET seq = -1
WHERE g.seq IS DISTINCT FROM -1
  AND NOT EXISTS (SELECT 1 FROM events e WHERE e.game_id = g.id);

-- games.seq is the next-sequence cache. Derive it from the log on insert so a
-- direct writer cannot leave it behind, and reject moves that would lower it.
CREATE OR REPLACE FUNCTION olb_sync_game_seq() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE games SET seq = GREATEST(seq, NEW.seq) WHERE id = NEW.game_id;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS events_sync_game_seq ON events;
CREATE TRIGGER events_sync_game_seq
  AFTER INSERT ON events
  FOR EACH ROW EXECUTE FUNCTION olb_sync_game_seq();

CREATE OR REPLACE FUNCTION olb_guard_game_seq() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  log_seq integer;
BEGIN
  IF NEW.seq < OLD.seq THEN
    RAISE EXCEPTION 'games.seq cannot decrease (was %, got %)', OLD.seq, NEW.seq
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  SELECT COALESCE(max(seq), -1) INTO log_seq FROM events WHERE game_id = NEW.id;
  IF NEW.seq > log_seq THEN
    RAISE EXCEPTION 'games.seq % is ahead of the log (max %)', NEW.seq, log_seq
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS games_seq_monotonic ON games;
CREATE TRIGGER games_seq_monotonic
  BEFORE UPDATE OF seq ON games
  FOR EACH ROW EXECUTE FUNCTION olb_guard_game_seq();
`,
  },
  {
    version: "006_audit_log",
    sql: `
CREATE TABLE IF NOT EXISTS audit_log (
  id uuid PRIMARY KEY,
  occurred_at timestamptz NOT NULL,
  -- These are plain references, not foreign keys. Audit rows must outlive the
  -- user or organization they name; an ON DELETE SET NULL foreign key would
  -- rewrite an append-only row, which the trigger below rejects.
  actor_user_id uuid,
  organization_id uuid,
  action text NOT NULL,
  target_type text NOT NULL,
  target_id text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  CONSTRAINT audit_log_metadata_object CHECK (jsonb_typeof(metadata) = 'object')
);

CREATE INDEX IF NOT EXISTS audit_log_organization_time
  ON audit_log (organization_id, occurred_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS audit_log_time ON audit_log (occurred_at);

-- Audit rows are append-only like events. Retention tooling may opt in with
-- SET LOCAL olb.audit_purge = 'on' inside its own reviewed transaction.
CREATE OR REPLACE FUNCTION olb_reject_audit_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('olb.audit_purge', true) = 'on' THEN
    IF TG_OP = 'UPDATE' THEN RETURN NEW; END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NULL;
  END IF;
  RAISE EXCEPTION 'audit_log is append-only'
    USING ERRCODE = 'integrity_constraint_violation';
END;
$$;

DROP TRIGGER IF EXISTS audit_log_no_update_delete ON audit_log;
CREATE TRIGGER audit_log_no_update_delete
  BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION olb_reject_audit_mutation();

DROP TRIGGER IF EXISTS audit_log_no_truncate ON audit_log;
CREATE TRIGGER audit_log_no_truncate
  BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION olb_reject_audit_mutation();
`,
  },
];

/**
 * Serialises concurrent migration runners. API replicas start together, so two
 * processes must not read the same pending set and race the DDL. The lock is
 * session-scoped and released automatically if the connection dies.
 */
const MIGRATION_LOCK_KEY = 730124001;

/**
 * Applies every pending migration in its own transaction. The public
 * `schema_migrations` table is the ledger; a failed migration rolls back the
 * DDL and leaves no version row behind.
 */
export function migrationChecksum(sql: string): string {
  // Formatting edits to an already-applied migration must not brick startup.
  // Whitespace is normalised, but every SQL token remains part of the hash.
  const normalised = sql.replace(/\s+/g, " ").trim();
  return createHash("sha256").update(normalised, "utf8").digest("hex");
}

export function rawMigrationChecksum(sql: string): string {
  return createHash("sha256").update(sql, "utf8").digest("hex");
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export async function runMigrations(pool: pg.Pool): Promise<string[]> {
  const client = await pool.connect();
  try {
    // Replicas may boot together and one may hold the advisory lock for a
    // while. Wait up to a minute instead of failing instantly, then fail
    // clearly rather than block startup forever.
    let locked = false;
    for (let attempt = 0; attempt < 60 && !locked; attempt += 1) {
      const result = await client.query<{ locked: boolean }>(
        `SELECT pg_try_advisory_lock($1) AS locked`,
        [MIGRATION_LOCK_KEY],
      );
      locked = result.rows[0]?.locked === true;
      if (!locked) await sleep(1_000);
    }
    if (!locked) {
      throw new Error(
        "could not acquire the migration lock within 60s; another migration run is stuck",
      );
    }

    // DDL lock timeout only; the advisory lock above has its own bounded wait.
    await client.query(`SET lock_timeout = '10s'`);
    await client.query(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
         version text PRIMARY KEY,
         applied_at timestamptz NOT NULL DEFAULT now()
       )`,
    );
    await client.query(
      `ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum text`,
    );
    await client.query(`RESET lock_timeout`);

    // Re-read after taking the lock: another replica may have applied the
    // whole set while this process was waiting.
    const { rows } = await client.query<{ version: string; checksum: string | null }>(
      `SELECT version, checksum FROM schema_migrations`,
    );
    const byVersion = new Map(MIGRATIONS.map((migration) => [migration.version, migration]));
    const missingChecksums = rows.filter((row) => row.checksum === null).length;
    if (missingChecksums > 0) {
      process.stderr.write(
        `olb-api migrations: baselining checksums for ${missingChecksums} migrations\n`,
      );
    }
    for (const row of rows) {
      const migration = byVersion.get(row.version);
      if (!migration) {
        throw new Error(
          `database has applied migration ${row.version}, but this build does not define it. ` +
            "Deploy the matching build or remove the ledger row manually after reviewing " +
            'README "Migrations".',
        );
      }
      const expected = migrationChecksum(migration.sql);
      if (row.checksum === null) {
        // Ledger rows written before checksums existed cannot be verified.
        // Pin them to the current file and verify every later startup.
        await client.query(
          `UPDATE schema_migrations SET checksum = $2 WHERE version = $1`,
          [row.version, expected],
        );
      } else if (
        row.checksum !== expected &&
        row.checksum !== rawMigrationChecksum(migration.sql)
      ) {
        throw new Error(
          `migration ${row.version} changed after it was applied ` +
            `(ledger ${row.checksum}, code ${expected}). Add a new migration instead; ` +
            'see README "Migrations" for manual recovery.',
        );
      }
    }
    const applied = new Set(rows.map((row) => row.version));
    const appliedNow: string[] = [];

    for (const migration of MIGRATIONS) {
      if (applied.has(migration.version)) continue;

      try {
        await client.query("BEGIN");
        await client.query(`SET LOCAL lock_timeout = '10s'`);
        await client.query(migration.sql);
        await client.query(
          `INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)`,
          [migration.version, migrationChecksum(migration.sql)],
        );
        await client.query("COMMIT");
        appliedNow.push(migration.version);
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      }
    }

    return appliedNow;
  } finally {
    await client
      .query(`SELECT pg_advisory_unlock($1)`, [MIGRATION_LOCK_KEY])
      .catch(() => undefined);
    // Do not leak the migration lock timeout into pooled application queries.
    await client.query(`RESET lock_timeout`).catch(() => undefined);
    client.release();
  }
}
