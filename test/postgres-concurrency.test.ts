import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { Pool } from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { uuidv7 } from "../src/domain/uuid7.js";
import { AppModule } from "../src/app.module.js";
import { GameNotFoundFilter } from "../src/filters/game-not-found.filter.js";
import {
  SEED_COMPETITION_IDS,
  SEED_SEASON_ID,
  SEED_TEAM_SEASON_IDS,
  seedLeague,
} from "../src/scripts/league-seed.js";
import { LEAGUE_STORE, type LeagueStore } from "../src/store/league.store.js";
import { PG_POOL } from "../src/store/pg.js";
import { ADMIN_PASSWORD, ADMIN_EMAIL, login, seedTestAuth } from "./support/auth.js";

const enabled = Boolean(process.env.TEST_DATABASE_URL);
const schema = `olb_concurrency_${process.pid}`;

describe.skipIf(!enabled)("service concurrency on Postgres", () => {
  let app: INestApplication;
  let admin: Pool;
  let pool: Pool;
  let league: LeagueStore;
  let previousDatabaseUrl: string | undefined;
  let previousConnectionTimeout: string | undefined;
  let token: string;

  beforeAll(async () => {
    const databaseUrl = process.env.TEST_DATABASE_URL!;
    previousDatabaseUrl = process.env.DATABASE_URL;
    previousConnectionTimeout = process.env.PG_CONNECTION_TIMEOUT_MS;
    process.env.PG_CONNECTION_TIMEOUT_MS = "750";
    admin = new Pool({ connectionString: databaseUrl });
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.query(`CREATE SCHEMA "${schema}"`);

    const scoped = new URL(databaseUrl);
    scoped.searchParams.set("options", `-c search_path=${schema}`);
    process.env.DATABASE_URL = scoped.toString();

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalFilters(new GameNotFoundFilter());
    await app.init();
    pool = app.get<Pool>(PG_POOL);
    league = app.get<LeagueStore>(LEAGUE_STORE);

    await seedLeague(league);
    await seedTestAuth(app);
    token = await login(app, ADMIN_EMAIL, ADMIN_PASSWORD);
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
    if (previousConnectionTimeout === undefined) delete process.env.PG_CONNECTION_TIMEOUT_MS;
    else process.env.PG_CONNECTION_TIMEOUT_MS = previousConnectionTimeout;
  });

  function send(method: "post" | "patch" | "delete", path: string) {
    return request(app.getHttpServer())[method](path).set("authorization", `Bearer ${token}`);
  }

  async function createStandaloneGame(): Promise<string> {
    const created = await send("post", "/games")
      .send({ homeTeam: "Marlins", awayTeam: "Tiburones" })
      .expect(201);
    return created.body.id as string;
  }

  async function createCatalogGame(): Promise<string> {
    const created = await send("post", "/admin/games")
      .send({
        seasonId: SEED_SEASON_ID,
        competitionId: SEED_COMPETITION_IDS[0],
        homeTeamSeasonId: SEED_TEAM_SEASON_IDS[0],
        awayTeamSeasonId: SEED_TEAM_SEASON_IDS[1],
        scheduledStart: "2026-06-01T23:00:00.000Z",
      })
      .expect(201);
    return created.body.id as string;
  }

  function pitch(id: string) {
    return {
      id,
      type: "pitch",
      source: "human",
      actor: { kind: "user", id: "usr_01HX" },
      payload: {
        pitchNo: 1,
        batter: "0192f3d0-0000-7000-8000-000000000100",
        pitcher: "0192f3d0-0000-7000-8000-000000000128",
        count: { balls: 0, strikes: 0 },
        call: "S",
      },
    };
  }

  it("lets a concurrent append win the race against delete, never losing the event", async () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const gameId = await createCatalogGame();
      const [deleted, started] = await Promise.all([
        send("delete", `/admin/games/${gameId}`).then((response) => response),
        send("post", `/games/${gameId}/start`).send({}).then((response) => response),
      ]);

      if (started.status === 201) {
        expect(deleted.status).toBe(409);
        const events = await request(app.getHttpServer())
          .get(`/games/${gameId}/events`)
          .expect(200);
        expect(events.body).toHaveLength(1);
        expect(events.body[0].type).toBe("game.start");
      } else {
        expect(started.status).toBe(404);
        expect(deleted.status).toBe(200);
        await request(app.getHttpServer()).get(`/games/${gameId}`).expect(404);
      }
    }
  });

  it("refuses to delete a game that already has an event", async () => {
    const gameId = await createCatalogGame();
    await send("post", `/games/${gameId}/start`).send({}).expect(201);

    await send("delete", `/admin/games/${gameId}`).expect(409);
    const events = await request(app.getHttpServer())
      .get(`/games/${gameId}/events`)
      .expect(200);
    expect(events.body).toHaveLength(1);
  });

  it("appends exactly one game.end for two concurrent finishes", async () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const gameId = await createStandaloneGame();
      await send("post", `/games/${gameId}/start`).send({}).expect(201);

      const [first, second] = await Promise.all([
        send("post", `/games/${gameId}/finish`)
          .send({ reason: "forfeit", finalScore: { home: 0, away: 0 } })
          .then((response) => response),
        send("post", `/games/${gameId}/finish`)
          .send({ reason: "forfeit", finalScore: { home: 0, away: 0 } })
          .then((response) => response),
      ]);

      expect([first.status, second.status].sort()).toEqual([201, 409]);
      const events = await request(app.getHttpServer())
        .get(`/games/${gameId}/events`)
        .expect(200);
      expect(events.body.filter((event: { type: string }) => event.type === "game.end")).toHaveLength(1);
    }
  });

  it("returns the same stored event for two concurrent duplicate posts", async () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const gameId = await createStandaloneGame();
      await send("post", `/games/${gameId}/start`).send({}).expect(201);
      const event = pitch(uuidv7());

      const [first, second] = await Promise.all([
        send("post", `/games/${gameId}/events`)
          .send(event)
          .then((response) => response),
        send("post", `/games/${gameId}/events`)
          .send(structuredClone(event))
          .then((response) => response),
      ]);

      expect([first.status, second.status]).toEqual([201, 201]);
      expect(second.body).toEqual(first.body);
      expect(first.body.seq).toBe(1);

      const events = await request(app.getHttpServer())
        .get(`/games/${gameId}/events`)
        .expect(200);
      expect(
        events.body.filter((stored: { id: string }) => stored.id === event.id),
      ).toHaveLength(1);
    }
  });

  it("returns a stored event on retry after later events move the state", async () => {
    const gameId = await createStandaloneGame();
    await send("post", `/games/${gameId}/start`).send({}).expect(201);
    const event = pitch(uuidv7());
    const first = await send("post", `/games/${gameId}/events`)
      .send(event)
      .expect(201);

    await send("post", `/games/${gameId}/finish`)
      .send({ reason: "forfeit", finalScore: { home: 0, away: 0 } })
      .expect(201);

    const retry = await send("post", `/games/${gameId}/events`)
      .send(event)
      .expect(201);
    expect(retry.body).toEqual(first.body);

    const events = await request(app.getHttpServer())
      .get(`/games/${gameId}/events`)
      .expect(200);
    expect(events.body).toHaveLength(3);
    expect(
      events.body.filter((stored: { id: string }) => stored.id === event.id),
    ).toHaveLength(1);
  });

  it("rejects an event id reused in another game", async () => {
    const firstGame = await createStandaloneGame();
    const secondGame = await createStandaloneGame();
    await send("post", `/games/${firstGame}/start`).send({}).expect(201);
    await send("post", `/games/${secondGame}/start`).send({}).expect(201);
    const event = pitch(uuidv7());

    await send("post", `/games/${firstGame}/events`).send(event).expect(201);
    const conflict = await send("post", `/games/${secondGame}/events`)
      .send(event)
      .expect(409);
    expect(conflict.body.code).toBe("event_id_conflict");
  });

  it("rejects a second start and state-changing events after a terminal state", async () => {
    const gameId = await createStandaloneGame();
    await send("post", `/games/${gameId}/start`).send({}).expect(201);

    const event = (type: string) => ({
      type,
      source: "human",
      actor: { kind: "user", id: "usr_01HX" },
      payload:
        type === "game.start"
          ? {}
          : type === "game.end"
            ? { reason: "forfeit", finalScore: { home: 0, away: 0 } }
            : type === "note"
              ? { text: "after the game" }
              : { batter: "0192f3d0-0000-7000-8000-000000000100", code: "HR", runsBattedIn: 1 },
    });

    await send("post", `/games/${gameId}/events`).send(event("game.start")).expect(409);

    await send("post", `/games/${gameId}/events`).send(event("game.end")).expect(201);
    await send("post", `/games/${gameId}/events`).send(event("game.end")).expect(409);
    await send("post", `/games/${gameId}/events`).send(event("ball_in_play")).expect(409);
    await send("post", `/games/${gameId}/events`).send(event("note")).expect(201);
  });

  it("freezes game identity once there are events or a summary", async () => {
    const target = {
      seasonId: SEED_SEASON_ID,
      competitionId: SEED_COMPETITION_IDS[1],
      homeTeamSeasonId: SEED_TEAM_SEASON_IDS[2],
      awayTeamSeasonId: SEED_TEAM_SEASON_IDS[3],
    };

    const played = await createCatalogGame();
    await send("post", `/games/${played}/start`).send({}).expect(201);
    const afterEvents = await send("patch", `/admin/games/${played}`)
      .send(target)
      .expect(409);
    expect(afterEvents.body.message).toMatch(/frozen/);

    const summarized = await createCatalogGame();
    await league.upsertGameSummary({
      gameId: summarized,
      homeScore: 3,
      awayScore: 1,
      linescore: null,
      teamBox: null,
      source: "test",
      updatedAt: "2026-06-02T00:00:00.000Z",
    });
    const afterSummary = await send("patch", `/admin/games/${summarized}`)
      .send({ ...target, venue: "Parque Nuevo" })
      .expect(409);
    expect(afterSummary.body.message).toMatch(/summary.*frozen/);

    const scheduled = await createCatalogGame();
    const rescheduled = await send("patch", `/admin/games/${scheduled}`)
      .send({ ...target, venue: "Parque Nuevo" })
      .expect(200);
    expect(rescheduled.body).toMatchObject({ venue: "Parque Nuevo" });
  });

  it("re-authorises game edits after a concurrent scope move", async () => {
    const gameId = await createCatalogGame();
    const organization = await league.upsertOrganization({
      id: uuidv7(),
      name: "Other Organisation",
      slug: `other-${process.pid}`,
      createdAt: new Date().toISOString(),
    });
    const season = await league.upsertSeason({
      id: uuidv7(),
      organizationId: organization.id,
      name: "Other Season",
      year: 2099,
      status: "active",
      startsOn: null,
      endsOn: null,
    });
    await pool.query(
      `UPDATE games SET season_id = $2, competition_id = NULL WHERE id = $1`,
      [gameId, season.id],
    );

    await send("patch", `/admin/games/${gameId}`)
      .send({ venue: "Fuera de alcance" })
      .expect(403);
    await send("delete", `/admin/games/${gameId}`).expect(403);
  });

  it("records a game deletion in the audit log", async () => {
    const gameId = await createCatalogGame();
    await send("delete", `/admin/games/${gameId}`).expect(200);

    const { rows } = await pool.query<{
      action: string;
      organization_id: string;
      target_type: string;
      metadata: { lastSeq: number };
    }>(
      `SELECT action, organization_id, target_type, metadata
         FROM audit_log
        WHERE target_id = $1 AND action = 'game.delete'`,
      [gameId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      organization_id: expect.any(String),
      target_type: "game",
      metadata: { lastSeq: -1 },
    });
  });

  it("answers 409 when two finishes disagree because one append won", async () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const gameId = await createStandaloneGame();
      await send("post", `/games/${gameId}/start`).send({}).expect(201);

      const [first, second] = await Promise.all([
        send("post", `/games/${gameId}/finish`)
          .send({ reason: "forfeit", finalScore: { home: 1, away: 0 } })
          .then((response) => response),
        send("post", `/games/${gameId}/finish`)
          .send({ reason: "forfeit", finalScore: { home: 0, away: 1 } })
          .then((response) => response),
      ]);

      expect([first.status, second.status].sort()).toEqual([201, 409]);
      const loser = first.status === 409 ? first : second;
      expect(loser.body.message).toMatch(/final score|already forfeit/i);
    }
  });

  it("keeps a concurrent password reset valid while an edit runs", async () => {
    const email = `concurrent-${uuidv7()}@example.test`;
    const originalPassword = "original-password-1";
    const nextPassword = "replacement-password-2";
    const created = await send("post", "/admin/users")
      .send({
        email,
        name: "Before Edit",
        password: originalPassword,
        memberships: [
          {
            scopeType: "team_season",
            scopeId: SEED_TEAM_SEASON_IDS[0],
            role: "team_admin",
          },
        ],
      })
      .expect(201);
    const userId = created.body.user.id as string;

    const [edited, changed] = await Promise.all([
      send("patch", `/admin/users/${userId}`).send({ name: "After Edit" }),
      send("post", `/admin/users/${userId}/password`).send({
        password: nextPassword,
      }),
    ]);
    expect(edited.status).toBe(200);
    expect(changed.status).toBe(200);

    await expect(login(app, email, originalPassword)).rejects.toThrow();
    const tokenAfterReset = await login(app, email, nextPassword);
    const me = await request(app.getHttpServer())
      .get("/auth/me")
      .set("authorization", `Bearer ${tokenAfterReset}`)
      .expect(200);
    expect(me.body.user.name).toBe("After Edit");
  });

  it("never asks for a second connection while a transaction client is held", async () => {
    const gameId = await createCatalogGame();
    const held = [];
    for (let index = 0; index < pool.options.max! - 1; index += 1) {
      held.push(await pool.connect());
    }
    try {
      await send("patch", `/admin/games/${gameId}`)
        .send({ venue: "Sin bloqueo" })
        .expect(200);
    } finally {
      for (const client of held) client.release();
    }
  });

  it("does not lose one field when two PATCHes run concurrently", async () => {
    const gameId = await createCatalogGame();

    const [venue, start] = await Promise.all([
      send("patch", `/admin/games/${gameId}`)
        .send({ venue: "Parque Concurrente" })
        .then((response) => response),
      send("patch", `/admin/games/${gameId}`)
        .send({ scheduledStart: "2026-07-01T23:00:00.000Z" })
        .then((response) => response),
    ]);

    expect([venue.status, start.status]).toEqual([200, 200]);
    const current = await request(app.getHttpServer())
      .get(`/games/${gameId}`)
      .expect(200);
    expect(current.body).toMatchObject({
      venue: "Parque Concurrente",
      scheduledStart: "2026-07-01T23:00:00.000Z",
    });
  });

  it("resolves a proposal once under two concurrent resolvers", async () => {
    const gameId = await createStandaloneGame();
    const created = await send("post", `/games/${gameId}/proposals`)
      .send({ payload: { kind: "pitch", call: "S" } })
      .expect(201);

    const [accepted, rejected] = await Promise.all([
      send("post", `/games/${gameId}/proposals/${created.body.id}/resolve`)
        .send({ status: "accepted" })
        .then((response) => response),
      send("post", `/games/${gameId}/proposals/${created.body.id}/resolve`)
        .send({ status: "rejected" })
        .then((response) => response),
    ]);

    expect([accepted.status, rejected.status].sort()).toEqual([201, 201]);
    expect(accepted.body.status).toBe(rejected.body.status);

    const list = await request(app.getHttpServer())
      .get(`/games/${gameId}/proposals?status=all`)
      .expect(200);
    expect(list.body).toHaveLength(1);
    expect(list.body[0].status).toBe(accepted.body.status);
  });
});
