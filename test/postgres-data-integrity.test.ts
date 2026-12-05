import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuditLog } from "../src/audit/audit-log.service.js";
import { PostgresAuditStore } from "../src/audit/audit.store.js";
import { PostgresAuthStore } from "../src/auth/postgres-auth.store.js";
import { PostgresLeagueStore } from "../src/store/postgres-league.store.js";
import { PostgresEventStore } from "../src/store/postgres.store.js";
import { runMigrations } from "../src/store/migrations.js";
import { purgeRedactedEvents, normalizePurgeActor } from "../src/scripts/purge-redacted-events.js";
import { uuidv7 } from "../src/domain/uuid7.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const schema = `olb_integrity_${process.pid}`;

interface EventBody {
  id: string;
  gameId: string;
  seq: number;
  type: string;
  actor: { id: string; role?: string };
  payload: Record<string, unknown>;
}

describe.skipIf(!databaseUrl)("phase 4A data integrity (postgres)", () => {
  let admin: pg.Pool;
  let pool: pg.Pool;

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: databaseUrl });
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new pg.Pool({
      connectionString: databaseUrl,
      options: `-c search_path=${schema}`,
    });
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool?.end();
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
      await admin.end();
    }
  });

  async function createGame(id = uuidv7(), organizationId: string | null = null): Promise<string> {
    await pool.query(
      `INSERT INTO games (id, home_team, away_team, scheduled_start, created_at, organization_id)
       VALUES ($1, 'Local', 'Visitante', now(), now(), $2)`,
      [id, organizationId],
    );
    return id;
  }

  async function createOrganization(): Promise<string> {
    const id = uuidv7();
    await pool.query(
      `INSERT INTO organizations (id, name, slug, created_at)
       VALUES ($1, 'Integrity', $2, now())`,
      [id, `integrity-${id}`],
    );
    return id;
  }

  function eventBody(gameId: string, seq: number, overrides: Partial<EventBody> = {}): EventBody {
    return {
      id: uuidv7(),
      gameId,
      seq,
      type: "note",
      actor: { id: uuidv7(), role: "scorer" },
      payload: { text: "texto privado", tags: ["uno", "dos"], opposite: "publico" },
      ...overrides,
    };
  }

  async function insertEvent(gameId: string, body: EventBody): Promise<void> {
    await pool.query(`INSERT INTO events (game_id, seq, body) VALUES ($1, $2, $3::jsonb)`, [
      gameId,
      body.seq,
      JSON.stringify(body),
    ]);
  }

  async function rejection(promise: Promise<unknown>): Promise<string> {
    try {
      await promise;
    } catch (error) {
      return (error as { code?: string }).code ?? "unknown";
    }
    throw new Error("expected the statement to be rejected");
  }

  it("rejects UPDATE, DELETE and TRUNCATE on events without the purge setting", async () => {
    const gameId = await createGame();
    const body = eventBody(gameId, 0);
    await insertEvent(gameId, body);

    const update = await rejection(
      pool.query(`UPDATE events SET body = body || '{"payload":{"text":"changed"}}' WHERE game_id = $1`, [gameId]),
    );
    expect(update).toBe("23000");
    const remove = await rejection(
      pool.query(`DELETE FROM events WHERE game_id = $1`, [gameId]),
    );
    expect(remove).toBe("23000");
    const truncate = await rejection(pool.query(`TRUNCATE events`));
    expect(truncate).toBe("23000");

    const { rows } = await pool.query<{ body: EventBody }>(
      `SELECT body FROM events WHERE game_id = $1`,
      [gameId],
    );
    expect(rows[0]?.body.payload.text).toBe("texto privado");
  });

  it("rejects UPDATE, DELETE and TRUNCATE on audit_log without the purge setting", async () => {
    const gameId = await createGame();
    const auditId = uuidv7();
    await pool.query(
      `INSERT INTO audit_log (id, occurred_at, action, target_type, target_id)
       VALUES ($1, now(), 'event.purge', 'game', $2)`,
      [auditId, gameId],
    );

    const update = await rejection(
      pool.query(`UPDATE audit_log SET action = 'player.delete' WHERE id = $1`, [auditId]),
    );
    expect(update).toBe("23000");
    const remove = await rejection(
      pool.query(`DELETE FROM audit_log WHERE id = $1`, [auditId]),
    );
    expect(remove).toBe("23000");
    const truncate = await rejection(pool.query(`TRUNCATE audit_log`));
    expect(truncate).toBe("23000");

    const { rows } = await pool.query<{ action: string }>(
      `SELECT action FROM audit_log WHERE id = $1`,
      [auditId],
    );
    expect(rows[0]?.action).toBe("event.purge");
  });

  it("keeps audit rows when their actor and organization are deleted", async () => {
    const auth = new PostgresAuthStore(pool);
    const league = new PostgresLeagueStore(pool);
    const organization = await league.upsertOrganization({
      id: uuidv7(),
      name: "Audit Subject",
      slug: `audit-subject-${process.pid}`,
      createdAt: new Date().toISOString(),
    });
    const userId = uuidv7();
    await pool.query(
      `INSERT INTO users (id, email, name, password_hash, status, created_at)
       VALUES ($1, $2, 'Audit Actor', 'x', 'active', now())`,
      [userId, `audit-${userId}@example.test`],
    );
    const auditId = uuidv7();
    await pool.query(
      `INSERT INTO audit_log
         (id, occurred_at, actor_user_id, organization_id, action, target_type, target_id)
       VALUES ($1, now(), $2, $3, 'player.delete', 'player', $4)`,
      [auditId, userId, organization.id, uuidv7()],
    );

    expect(await auth.deleteUser(userId)).toBe(true);
    await league.deleteOrganization(organization.id);

    const { rows } = await pool.query<{
      actor_user_id: string | null;
      organization_id: string | null;
    }>(
      `SELECT actor_user_id, organization_id FROM audit_log WHERE id = $1`,
      [auditId],
    );
    expect(rows[0]).toEqual({
      actor_user_id: userId,
      organization_id: organization.id,
    });
  });

  it("stores a normalized audit target type", async () => {
    const audit = new AuditLog(new PostgresAuditStore(pool));
    const entry = await audit.record({
      actorUserId: null,
      organizationId: null,
      action: "event.purge",
      targetType: "  game  ",
      targetId: uuidv7(),
      metadata: {},
    });
    expect(entry.targetType).toBe("game");
  });

  it("updates public user fields without overwriting the password hash", async () => {
    const auth = new PostgresAuthStore(pool);
    const user = await auth.createUser({
      id: uuidv7(),
      email: `public-fields-${uuidv7()}@example.test`,
      name: "Original",
      passwordHash: "scrypt$original",
      status: "active",
      createdAt: new Date().toISOString(),
    });

    const updated = await auth.updateUser({
      id: user.id,
      email: user.email,
      name: "Renamed",
      status: "active",
      createdAt: user.createdAt,
    });
    expect(updated).toMatchObject({ name: "Renamed" });
    expect(updated?.passwordHash).toBe("scrypt$original");

    const locked = await auth.lockUser(user.id);
    expect(locked?.name).toBe("Renamed");
    expect(locked?.passwordHash).toBe("scrypt$original");
  });

  it("allows updates and deletes only inside a transaction that opts in", async () => {
    const gameId = await createGame();
    await insertEvent(gameId, eventBody(gameId, 0));

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SET LOCAL olb.event_purge = 'on'`);
      await client.query(
        `UPDATE events SET body = jsonb_set(body, '{payload,text}', '"purged"') WHERE game_id = $1`,
        [gameId],
      );
      await client.query(`DELETE FROM events WHERE game_id = $1`, [gameId]);
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }

    const { rows } = await pool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM events WHERE game_id = $1`,
      [gameId],
    );
    expect(rows[0]?.count).toBe(1);
  });

  it("ties events.game_id and events.seq to the stored body", async () => {
    const gameId = await createGame();
    const body = eventBody(gameId, 0);

    expect(
      await rejection(
        pool.query(`INSERT INTO events (game_id, seq, body) VALUES ($1, 1, $2::jsonb)`, [
          gameId,
          JSON.stringify(body),
        ]),
      ),
    ).toBe("23514");

    const otherGame = await createGame();
    expect(
      await rejection(
        pool.query(`INSERT INTO events (game_id, seq, body) VALUES ($1, 0, $2::jsonb)`, [
          otherGame,
          JSON.stringify(body),
        ]),
      ),
    ).toBe("23514");
  });

  it("keeps games.seq derived from the log and rejects desynchronising writes", async () => {
    const gameId = await createGame();
    await insertEvent(gameId, eventBody(gameId, 0));
    await insertEvent(gameId, eventBody(gameId, 1));

    const { rows } = await pool.query<{ seq: number }>(
      `SELECT seq FROM games WHERE id = $1`,
      [gameId],
    );
    expect(rows[0]?.seq).toBe(1);

    expect(await rejection(pool.query(`UPDATE games SET seq = 0 WHERE id = $1`, [gameId]))).toBe(
      "23000",
    );
    expect(await rejection(pool.query(`UPDATE games SET seq = 5 WHERE id = $1`, [gameId]))).toBe(
      "23000",
    );

    await pool.query(`UPDATE games SET seq = 1 WHERE id = $1`, [gameId]);
  });

  it("still deletes a scheduled game with zero events", async () => {
    const gameId = await createGame();
    await pool.query(`DELETE FROM games WHERE id = $1`, [gameId]);
    const { rows } = await pool.query(`SELECT 1 FROM games WHERE id = $1`, [gameId]);
    expect(rows).toHaveLength(0);
  });

  it("enforces the proposals status check", async () => {
    const gameId = await createGame();
    const insert = (status: string) =>
      pool.query(
        `INSERT INTO proposals (id, game_id, created_at, author, status, payload)
         VALUES ($1, $2, now(), 'scorer', $3, '{}'::jsonb)`,
        [uuidv7(), gameId, status],
      );

    expect(await rejection(insert("pending"))).toBe("23514");
    await insert("open");
  });

  it("pages seasons in SQL with active first and a stable order", async () => {
    const league = new PostgresLeagueStore(pool);
    const organization = await league.upsertOrganization({
      id: uuidv7(),
      name: "Liga Páginas",
      slug: `liga-paginas-${process.pid}`,
      createdAt: new Date().toISOString(),
    });
    const season = (name: string, year: number, status: "active" | "archived") =>
      league.upsertSeason({
        id: uuidv7(),
        organizationId: organization.id,
        name,
        year,
        status,
        startsOn: null,
        endsOn: null,
      });
    await season("2024", 2024, "active");
    await season("2026", 2026, "active");
    await season("2027", 2027, "archived");

    const first = await league.listSeasons(organization.id, { limit: 2 });
    const second = await league.listSeasons(organization.id, { limit: 2, offset: 2 });
    expect(first.map((row) => row.name)).toEqual(["2026", "2024"]);
    expect(second.map((row) => row.name)).toEqual(["2027"]);
  });

  it("removes polymorphic memberships when their scope is deleted", async () => {
    const auth = new PostgresAuthStore(pool);
    const league = new PostgresLeagueStore(pool);
    const userId = uuidv7();

    const organization = await league.upsertOrganization({
      id: uuidv7(),
      name: "Liga Integridad",
      slug: `liga-integridad-${process.pid}`,
      createdAt: new Date().toISOString(),
    });
    const season = await league.upsertSeason({
      id: uuidv7(),
      organizationId: organization.id,
      name: "2026",
      year: 2026,
      status: "active",
      startsOn: null,
      endsOn: null,
    });
    const competition = await league.upsertCompetition({
      id: uuidv7(),
      seasonId: season.id,
      parentId: null,
      name: "Mayor",
      kind: "league",
      level: 1,
      sortOrder: 0,
    });
    const team = await league.upsertTeam({
      id: uuidv7(),
      organizationId: organization.id,
      name: "Tiburones",
      slug: `tiburones-integridad-${process.pid}`,
      abbreviation: "TIB",
      createdAt: new Date().toISOString(),
    });
    const teamSeason = await league.upsertTeamSeason({
      id: uuidv7(),
      teamId: team.id,
      seasonId: season.id,
      competitionId: competition.id,
      name: "Tiburones Mayor",
      abbreviation: "TIB",
      createdAt: new Date().toISOString(),
    });

    await pool.query(
      `INSERT INTO users (id, email, name, password_hash, status, created_at)
       VALUES ($1, $2, 'Integridad', 'x', 'active', now())`,
      [userId, `integridad-${userId}@example.test`],
    );

    for (const [scopeType, scopeId] of [
      ["organization", organization.id],
      ["competition", competition.id],
      ["team_season", teamSeason.id],
    ] as const) {
      await auth.upsertMembership({
        id: uuidv7(),
        userId,
        scopeType,
        scopeId,
        role: "scorer",
        createdAt: new Date().toISOString(),
      });
    }

    await league.deleteCompetition(competition.id);
    await league.deleteTeamSeason(teamSeason.id);
    expect(await auth.listMemberships(userId)).toHaveLength(1);

    await league.deleteOrganization(organization.id);
    expect(await auth.listMemberships(userId)).toHaveLength(0);
  });

  it("purges expired sessions at login and on demand", async () => {
    const auth = new PostgresAuthStore(pool);
    const userId = uuidv7();
    await pool.query(
      `INSERT INTO users (id, email, name, password_hash, status, created_at)
       VALUES ($1, $2, 'Sesiones', 'x', 'active', now())`,
      [userId, `sesiones-${userId}@example.test`],
    );

    const expired = {
      id: uuidv7(),
      userId,
      tokenHash: `expired-${uuidv7()}`,
      createdAt: new Date(Date.now() - 60_000).toISOString(),
      expiresAt: new Date(Date.now() - 1_000).toISOString(),
      revokedAt: null,
    };
    const active = {
      ...expired,
      id: uuidv7(),
      tokenHash: `active-${uuidv7()}`,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    // Insert directly so createSession cannot purge the expired row first.
    await pool.query(
      `INSERT INTO sessions (id, user_id, token_hash, created_at, expires_at, revoked_at)
       VALUES ($1, $2, $3, $4, $5, $6), ($7, $8, $9, $10, $11, $12)`,
      [
        expired.id,
        expired.userId,
        expired.tokenHash,
        expired.createdAt,
        expired.expiresAt,
        expired.revokedAt,
        active.id,
        active.userId,
        active.tokenHash,
        active.createdAt,
        active.expiresAt,
        active.revokedAt,
      ],
    );

    expect(await auth.purgeExpiredSessions()).toBe(1);
    expect(await auth.getSessionByTokenHash(expired.tokenHash)).toBeNull();
    expect(await auth.getSessionByTokenHash(active.tokenHash)).not.toBeNull();
  });

  it("runs roster and consent writes inside an explicit transaction", async () => {
    const league = new PostgresLeagueStore(pool);
    const organization = await league.upsertOrganization({
      id: uuidv7(),
      name: "Liga Transaccion",
      slug: `liga-transaccion-${process.pid}`,
      createdAt: new Date().toISOString(),
    });
    const season = await league.upsertSeason({
      id: uuidv7(),
      organizationId: organization.id,
      name: "2026",
      year: 2026,
      status: "active",
      startsOn: null,
      endsOn: null,
    });
    const team = await league.upsertTeam({
      id: uuidv7(),
      organizationId: organization.id,
      name: "Transaccion",
      slug: `transaccion-${process.pid}`,
      abbreviation: "TRA",
      createdAt: new Date().toISOString(),
    });
    const teamSeason = await league.upsertTeamSeason({
      id: uuidv7(),
      teamId: team.id,
      seasonId: season.id,
      competitionId: null,
      name: "Transaccion Mayor",
      abbreviation: "TRA",
    });
    const player = await league.upsertPlayer({
      id: uuidv7(),
      organizationId: organization.id,
      firstName: "Ana",
      lastName: "Prueba",
      namePublic: false,
      createdAt: new Date().toISOString(),
    });
    await league.upsertRosterEntry({
      id: uuidv7(),
      teamSeasonId: teamSeason.id,
      playerId: player.id,
      jersey: "7",
      primaryPosition: null,
      eligibilityStart: null,
      eligibilityEnd: null,
      status: "active",
    });

    await league.transaction(async (tx) => {
      await tx.createNameConsent({
        id: uuidv7(),
        playerId: player.id,
        scope: "public_name",
        guardianName: "Madre Prueba",
        relationship: "madre",
        grantedAt: new Date().toISOString(),
        revokedAt: null,
        recordedBy: null,
      });
      const roster = await tx.listRoster(teamSeason.id);
      expect(roster[0]).toMatchObject({ displayName: "Ana Prueba" });
    });

    const [row] = await league.listRoster(teamSeason.id);
    expect(row).toMatchObject({ namePublic: true, displayName: "Ana Prueba" });
  });

  it("rolls the password hash back with its session revocation", async () => {
    const auth = new PostgresAuthStore(pool);
    const user = await auth.createUser({
      id: uuidv7(),
      email: `password-tx-${uuidv7()}@example.test`,
      name: "Password Tx",
      passwordHash: "scrypt$old",
      status: "active",
      createdAt: new Date().toISOString(),
    });
    const tokenHash = `token-${uuidv7()}`;
    await auth.createSession({
      id: uuidv7(),
      userId: user.id,
      tokenHash,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      revokedAt: null,
    });

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const tx = new PostgresAuthStore(client);
      await tx.setPasswordHash(user.id, "scrypt$new");
      await tx.revokeSessionsByUser(user.id);
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }

    const stored = await auth.lockUser(user.id);
    expect(stored?.passwordHash).toBe("scrypt$old");
    expect((await auth.getSessionByTokenHash(tokenHash))?.revokedAt).toBeNull();
  });

  it("physically purges redacted fields inside the append-only guard", async () => {
    const gameId = await createGame();
    const body = eventBody(gameId, 0);
    await insertEvent(gameId, body);
    await pool.query(
      `INSERT INTO event_redactions (event_id, game_id, field_path, reason, created_at)
       VALUES ($1, $2, 'note.text', 'legal request', now()),
              ($1, $2, 'note.actor.id', 'legal request', now())`,
      [body.id, gameId],
    );

    const dryRun = await purgeRedactedEvents(pool, { dryRun: true, confirm: false, actor: "operator", gameId });
    expect(dryRun).toMatchObject({
      gamesScanned: 1,
      eventsScanned: 1,
      redactionRows: 2,
      eventsUpdated: 1,
    });
    const before = await pool.query<{ body: EventBody }>(
      `SELECT body FROM events WHERE game_id = $1`,
      [gameId],
    );
    expect(before.rows[0]?.body.payload.text).toBe("texto privado");

    await expect(
      purgeRedactedEvents(pool, { dryRun: false, confirm: false, actor: "operator", gameId }),
    ).rejects.toThrow(/--confirm/);

    const summary = await purgeRedactedEvents(pool, { dryRun: false, confirm: true, actor: "operator", gameId });
    expect(summary.eventsUpdated).toBe(1);

    const after = await pool.query<{ body: EventBody }>(
      `SELECT body FROM events WHERE game_id = $1`,
      [gameId],
    );
    expect(after.rows[0]?.body.payload).toMatchObject({
      text: "[redacted]",
      tags: ["uno", "dos"],
      opposite: "publico",
    });
    expect(after.rows[0]?.body.actor.id).toBe("[redacted]");

    const audit = await pool.query<{
      action: string;
      target_id: string;
      metadata: Record<string, unknown>;
    }>(
      `SELECT action, target_id, metadata FROM audit_log
        WHERE action = 'event.purge' AND target_id = $1`,
      [gameId],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({
      action: "event.purge",
      target_id: gameId,
      metadata: { events: 1, actor: "operator", organization: "none" },
    });
    expect(JSON.stringify(audit.rows[0])).not.toContain("texto privado");

    const again = await purgeRedactedEvents(pool, { dryRun: false, confirm: true, actor: "operator", gameId });
    expect(again.eventsUpdated).toBe(0);
    const auditAgain = await pool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM audit_log
        WHERE action = 'event.purge' AND target_id = $1`,
      [gameId],
    );
    expect(auditAgain.rows[0]?.count).toBe(1);
  });

  it("validates purge operator labels and resolves organization through the season", async () => {
    expect(() => normalizePurgeActor("bad actor!")).toThrow(/actor/i);
    expect(normalizePurgeActor("  ops.team  ")).toBe("ops.team");

    const league = new PostgresLeagueStore(pool);
    const organizationId = await createOrganization();
    const season = await league.upsertSeason({
      id: uuidv7(),
      organizationId,
      name: "Purge Season",
      year: 2026,
      status: "active",
      startsOn: null,
      endsOn: null,
    });
    const competition = await league.upsertCompetition({
      id: uuidv7(),
      seasonId: season.id,
      parentId: null,
      name: "Purge Cup",
      kind: "league",
      level: 1,
      sortOrder: 1,
    });
    const gameId = await createGame();
    await pool.query(
      `UPDATE games SET season_id = $2, competition_id = $3 WHERE id = $1`,
      [gameId, season.id, competition.id],
    );
    const body = eventBody(gameId, 0);
    await insertEvent(gameId, body);
    await pool.query(
      `INSERT INTO event_redactions (event_id, game_id, field_path, reason, created_at)
       VALUES ($1, $2, 'note.text', 'legal request', now())`,
      [body.id, gameId],
    );

    await purgeRedactedEvents(pool, {
      dryRun: false,
      confirm: true,
      actor: "operator",
      gameId,
    });
    const audit = await pool.query<{ organization_id: string | null }>(
      `SELECT organization_id FROM audit_log
        WHERE action = 'event.purge' AND target_id = $1`,
      [gameId],
    );
    expect(audit.rows[0]?.organization_id).toBe(organizationId);
  });

  it("filters free-text search in SQL, including array paths and redactions", async () => {
    const organizationId = await createOrganization();
    const gameId = await createGame(uuidv7(), organizationId);
    const body = eventBody(gameId, 0, {
      type: "game.start",
      payload: {
        startedAt: "2026-04-11T23:40:00.000Z",
        umpires: [{ name: "Umpiro Búsqueda", role: "plate" }],
      },
    });
    await insertEvent(gameId, body);

    const events = new PostgresEventStore(pool);
    const found = await events.searchPrivateEvents(
      [organizationId],
      "umpiro",
      10,
    );
    expect(found).toHaveLength(1);
    expect(found[0]?.event.id).toBe(body.id);
    expect(found[0]?.redactedFields).toEqual([]);

    await pool.query(
      `INSERT INTO event_redactions (event_id, game_id, field_path, reason, created_at)
       VALUES ($1, $2, 'game.start.umpires[].name', 'test', now())`,
      [body.id, gameId],
    );
    const redacted = await events.searchPrivateEvents(
      [organizationId],
      "umpiro",
      10,
    );
    expect(redacted).toEqual([]);

    const otherOrganization = await createOrganization();
    const isolated = await events.searchPrivateEvents(
      [otherOrganization],
      "umpiro",
      10,
    );
    expect(isolated).toEqual([]);
  });

  it("commits redactions and their audit row together", async () => {
    const organizationId = await createOrganization();
    const gameId = await createGame(uuidv7(), organizationId);
    const first = eventBody(gameId, 0);
    const second = eventBody(gameId, 1);
    await insertEvent(gameId, first);
    await insertEvent(gameId, second);
    const events = new PostgresEventStore(pool);

    await events.transaction(async (store, context) => {
      await store.createRedactions([
        {
          eventId: first.id,
          gameId,
          fieldPath: "note.text",
          reason: "request",
          actorUserId: null,
          createdAt: "2026-04-11T23:40:00.000Z",
        },
      ]);
      await new AuditLog(context.audit!).record({
        actorUserId: null,
        organizationId,
        action: "event.redact",
        targetType: "game",
        targetId: gameId,
        metadata: { fields: 1 },
      });
    });

    await expect(
      events.transaction(async (store, context) => {
        await store.createRedactions([
          {
            eventId: second.id,
            gameId,
            fieldPath: "note.text",
            reason: "request",
            actorUserId: null,
            createdAt: "2026-04-11T23:40:00.000Z",
          },
        ]);
        throw new Error(`audit failed after ${context.audit ? "binding" : "missing"} store`);
      }),
    ).rejects.toThrow("audit failed");

    const redactions = await pool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM event_redactions WHERE game_id = $1`,
      [gameId],
    );
    const audit = await pool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM audit_log
        WHERE action = 'event.redact' AND target_id = $1`,
      [gameId],
    );
    expect(redactions.rows[0]?.count).toBe(1);
    expect(audit.rows[0]?.count).toBe(1);
  });

  it("stores a migration checksum and fails when an applied migration changes", async () => {
    const checksumSchema = `${schema}_checksum`;
    await admin.query(`DROP SCHEMA IF EXISTS "${checksumSchema}" CASCADE`);
    await admin.query(`CREATE SCHEMA "${checksumSchema}"`);
    const checksumPool = new pg.Pool({
      connectionString: databaseUrl,
      options: `-c search_path=${checksumSchema}`,
    });
    try {
      await runMigrations(checksumPool);
      await checksumPool.query(
        `UPDATE schema_migrations SET checksum = 'tampered' WHERE version = '001_league_domain'`,
      );
      await expect(runMigrations(checksumPool)).rejects.toThrow(
        /migration 001_league_domain changed after it was applied/,
      );
    } finally {
      await checksumPool.end();
      await admin
        .query(`DROP SCHEMA IF EXISTS "${checksumSchema}" CASCADE`)
        .catch(() => undefined);
    }
  });
});
