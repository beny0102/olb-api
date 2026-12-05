import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { Pool } from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import { AUTH_STORE, type AuthStore } from "../src/auth/auth.store.js";
import { hashPassword } from "../src/auth/passwords.js";
import { GameNotFoundFilter } from "../src/filters/game-not-found.filter.js";
import { seedLeague } from "../src/scripts/league-seed.js";
import { LEAGUE_STORE, type LeagueStore } from "../src/store/league.store.js";
import { PG_POOL } from "../src/store/pg.js";
import type { LeagueBundle } from "../src/transfer/bundle.js";
import { ADMIN_EMAIL, ADMIN_PASSWORD, login, seedTestAuth } from "./support/auth.js";

const enabled = Boolean(process.env.TEST_DATABASE_URL);
const sourceSchema = `olb_transfer_src_${process.pid}`;
const targetSchema = `olb_transfer_dst_${process.pid}`;
const TARGET_ORGANIZATION_ID = "0192f3d0-0000-7011-8000-000000000001";
const TARGET_USER_ID = "0192f3d0-0000-7011-8000-000000000002";
const TARGET_MEMBERSHIP_ID = "0192f3d0-0000-7011-8000-000000000003";
const TARGET_EMAIL = "admin@liga-metropolitana.olb";
const TARGET_PASSWORD = "olb-demo-admin";
const CREATED_AT = "2026-01-01T00:00:00.000Z";

describe.skipIf(!enabled)("Postgres league transfer", () => {
  let admin: Pool;
  let source: INestApplication;
  let target: INestApplication;
  let sourcePool: Pool;
  let targetPool: Pool;
  let previousDatabaseUrl: string | undefined;
  let sourceToken: string;
  let targetToken: string;
  let targetLeague: LeagueStore;
  let bundle: LeagueBundle;

  function scopedUrl(schema: string): string {
    const scoped = new URL(process.env.TEST_DATABASE_URL!);
    scoped.searchParams.set("options", `-c search_path=${schema}`);
    return scoped.toString();
  }

  async function compileApp(databaseUrl: string): Promise<INestApplication> {
    process.env.DATABASE_URL = databaseUrl;
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    const app = moduleRef.createNestApplication();
    app.useGlobalFilters(new GameNotFoundFilter());
    await app.listen(0);
    return app;
  }

  beforeAll(async () => {
    previousDatabaseUrl = process.env.DATABASE_URL;
    admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL! });
    await admin.query(`DROP SCHEMA IF EXISTS "${sourceSchema}" CASCADE`);
    await admin.query(`DROP SCHEMA IF EXISTS "${targetSchema}" CASCADE`);
    await admin.query(`CREATE SCHEMA "${sourceSchema}"`);
    await admin.query(`CREATE SCHEMA "${targetSchema}"`);

    source = await compileApp(scopedUrl(sourceSchema));
    sourcePool = source.get<Pool>(PG_POOL);
    await seedLeague(source.get<LeagueStore>(LEAGUE_STORE));
    await seedTestAuth(source);
    sourceToken = await login(source, ADMIN_EMAIL, ADMIN_PASSWORD);

    const exported = await request(source.getHttpServer())
      .get("/admin/export")
      .set("authorization", `Bearer ${sourceToken}`)
      .expect(200);
    bundle = exported.body as LeagueBundle;

    target = await compileApp(scopedUrl(targetSchema));
    targetPool = target.get<Pool>(PG_POOL);
    targetLeague = target.get<LeagueStore>(LEAGUE_STORE);
    await targetLeague.upsertOrganization({
      id: TARGET_ORGANIZATION_ID,
      name: "Liga Metropolitana",
      slug: "liga-metropolitana",
      createdAt: CREATED_AT,
    });
    const auth = target.get<AuthStore>(AUTH_STORE);
    await auth.upsertUser({
      id: TARGET_USER_ID,
      email: TARGET_EMAIL,
      name: "Target Admin",
      passwordHash: await hashPassword(TARGET_PASSWORD),
      status: "active",
      createdAt: CREATED_AT,
    });
    await auth.upsertMembership({
      id: TARGET_MEMBERSHIP_ID,
      userId: TARGET_USER_ID,
      scopeType: "organization",
      scopeId: TARGET_ORGANIZATION_ID,
      role: "org_admin",
      createdAt: CREATED_AT,
    });
    targetToken = await login(target, TARGET_EMAIL, TARGET_PASSWORD);
  });

  afterAll(async () => {
    await source?.close();
    await target?.close();
    await sourcePool?.end();
    await targetPool?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS "${sourceSchema}" CASCADE`);
    await admin?.query(`DROP SCHEMA IF EXISTS "${targetSchema}" CASCADE`);
    await admin?.end();
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
  });

  it("dry-runs, round-trips and then is idempotent", async () => {
    const dryRun = await request(target.getHttpServer())
      .post("/admin/import?dryRun=true")
      .set("authorization", `Bearer ${targetToken}`)
      .send(bundle)
      .expect(200);

    expect(dryRun.body).toMatchObject({
      dryRun: true,
      created: {
        seasons: 1,
        competitions: 2,
        teams: 4,
        teamSeasons: 4,
        players: 72,
        rosterEntries: 72,
        games: 6,
      },
    });
    expect(await targetLeague.listSeasons(TARGET_ORGANIZATION_ID)).toHaveLength(0);

    const applied = await request(target.getHttpServer())
      .post("/admin/import")
      .set("authorization", `Bearer ${targetToken}`)
      .send(bundle)
      .expect(201);

    expect(applied.body).toMatchObject({
      dryRun: false,
      created: {
        seasons: 1,
        competitions: 2,
        teams: 4,
        teamSeasons: 4,
        players: 72,
        rosterEntries: 72,
        games: 6,
      },
      conflicts: [],
    });

    const importedAudit = await targetPool.query<{
      target_type: string;
      metadata: { created: number; unchanged: number; warnings: number };
    }>(
      `SELECT target_type, metadata
         FROM audit_log
        WHERE target_id = $1 AND action = 'league.import'
        ORDER BY occurred_at DESC
        LIMIT 1`,
      [TARGET_ORGANIZATION_ID],
    );
    expect(importedAudit.rows[0]).toMatchObject({
      target_type: "organization",
      metadata: {
        created: 161,
        unchanged: 0,
        warnings: expect.any(Number),
      },
    });

    const seasons = await targetLeague.listSeasons(TARGET_ORGANIZATION_ID);
    expect(seasons).toHaveLength(1);
    expect(await targetLeague.listTeamsByOrganization(TARGET_ORGANIZATION_ID)).toHaveLength(4);
    const teamSeasons = await targetLeague.listTeamSeasonsBySeason(seasons[0]!.id);
    expect(teamSeasons).toHaveLength(4);
    for (const teamSeason of teamSeasons) {
      expect(await targetLeague.listRoster(teamSeason.id)).toHaveLength(18);
    }
    expect(await targetLeague.listGames(seasons[0]!.id)).toHaveLength(6);

    const second = await request(target.getHttpServer())
      .post("/admin/import")
      .set("authorization", `Bearer ${targetToken}`)
      .send(bundle)
      .expect(201);

    expect(second.body.created).toMatchObject({
      seasons: 0,
      competitions: 0,
      teams: 0,
      teamSeasons: 0,
      players: 0,
      rosterEntries: 0,
      games: 0,
    });
    expect(second.body.updated).toMatchObject({ games: 0, rosterEntries: 0, players: 0 });
    expect(second.body.unchanged).toMatchObject({
      seasons: 1,
      competitions: 2,
      teams: 4,
      teamSeasons: 4,
      players: 72,
      rosterEntries: 72,
      games: 6,
    });

    const reexported = await request(target.getHttpServer())
      .get("/admin/export")
      .set("authorization", `Bearer ${targetToken}`)
      .expect(200);
    expect(reexported.body.organization).toEqual({
      slug: "liga-metropolitana",
      name: "Liga Metropolitana",
    });
    expect(reexported.body.games).toHaveLength(6);
  });

  it("sees a score committed while the import waits for the game lock", async () => {
    const game = bundle.games[0]!;
    const before = await targetPool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM audit_log WHERE action = 'league.import'`,
    );
    const client = await targetPool.connect();
    let committed = false;
    try {
      await client.query("BEGIN");
      // Lock the game row as the append path does, then let the trigger derive
      // games.seq from the inserted event instead of writing it by hand.
      await client.query("SELECT 1 FROM games WHERE id = $1 FOR UPDATE", [game.id]);
      await client.query(
        "INSERT INTO events (game_id, seq, body) VALUES ($1, 0, $2::jsonb)",
        [
          game.id,
          JSON.stringify({
            id: "0192f3d0-0000-7011-8000-000000000099",
            gameId: game.id,
            seq: 0,
            type: "note",
          }),
        ],
      );

      const changed = structuredClone(bundle);
      changed.games[0]!.scheduledStart = "2027-01-01T00:00:00.000Z";
      const importing = request(target.getHttpServer())
        .post("/admin/import")
        .set("authorization", `Bearer ${targetToken}`)
        .send(changed)
        .then((response) => response);

      await new Promise((resolve) => setTimeout(resolve, 250));
      await client.query("COMMIT");
      committed = true;

      const response = await importing;
      expect(response.status).toBe(409);
      expect(response.body.code).toBe("import_conflicts");
      expect(response.body.conflicts[0]).toMatchObject({
        entity: "game",
        id: game.id,
      });
      expect((await targetLeague.getGame(game.id))?.scheduledStart).toBe(
        game.scheduledStart,
      );
      const stored = await targetPool.query("SELECT seq FROM games WHERE id = $1", [
        game.id,
      ]);
      expect(stored.rows[0].seq).toBe(0);
      const events = await targetPool.query(
        "SELECT count(*)::int AS count FROM events WHERE game_id = $1",
        [game.id],
      );
      expect(events.rows[0].count).toBe(1);
      const after = await targetPool.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM audit_log WHERE action = 'league.import'`,
      );
      expect(after.rows[0]?.count).toBe(before.rows[0]?.count);
    } finally {
      if (!committed) await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  });
});
