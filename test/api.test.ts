import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { isRealtimeMessage, parseAnyEvent } from "@olb/contract";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import { configureBodyParsers } from "../src/body-parsers.js";
import { GameNotFoundFilter } from "../src/filters/game-not-found.filter.js";
import { login, seedTestAuth } from "./support/auth.js";

let app: INestApplication;
let token: string;

beforeAll(async () => {
  delete process.env.DATABASE_URL;

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication();
  configureBodyParsers(app);
  app.useGlobalFilters(new GameNotFoundFilter());
  await app.init();

  await seedTestAuth(app);
  token = await login(app);
});

afterAll(async () => {
  await app.close();
});

function post(path: string) {
  return request(app.getHttpServer()).post(path).set("authorization", `Bearer ${token}`);
}

async function createGame(): Promise<string> {
  const response = await post("/games")
    .send({ homeTeam: "Marlins", awayTeam: "Tiburones" })
    .expect(201);
  await post(`/games/${response.body.id}/start`).send({}).expect(201);
  return response.body.id;
}

describe("olb-api", () => {
  it("reports health and the active storage", async () => {
    const response = await request(app.getHttpServer()).get("/health").expect(200);
    expect(response.body).toMatchObject({ status: "ok", contract: "olb.event/1", storage: "memory" });
  });

  it("creates a scheduled game and appends no event", async () => {
    const response = await post("/games")
      .send({
        homeTeam: "Marlins",
        awayTeam: "Tiburones",
        scheduledStart: "2026-04-11T23:40:00.000Z",
        venue: "Estadio Centenario",
      })
      .expect(201);

    expect(response.body).toMatchObject({
      homeTeam: "Marlins",
      awayTeam: "Tiburones",
      scheduledStart: "2026-04-11T23:40:00.000Z",
      venue: "Estadio Centenario",
      lastSeq: 0,
    });

    const events = await request(app.getHttpServer())
      .get(`/games/${response.body.id}/events`)
      .expect(200);

    expect(events.body).toHaveLength(0);

    const state = await request(app.getHttpServer())
      .get(`/games/${response.body.id}/state`)
      .expect(200);

    expect(state.body.status).toBe("scheduled");
  });

  it("answers 409 when a game id is reused", async () => {
    const id = "0192f3cc-0000-7000-8000-000000000001";
    await post("/games").send({ id, homeTeam: "Marlins", awayTeam: "Tiburones" }).expect(201);
    await post("/games").send({ id, homeTeam: "Marlins", awayTeam: "Tiburones" }).expect(409);
  });

  it("starts a scheduled game with game.start at sequence zero", async () => {
    const created = await post("/games")
      .send({ homeTeam: "Marlins", awayTeam: "Tiburones", venue: "Estadio Centenario" })
      .expect(201);

    const started = await post(`/games/${created.body.id}/start`)
      .send({ venue: "Estadio Centenario", fieldCondition: "dry" })
      .expect(201);

    expect(started.body).toMatchObject({ homeTeam: "Marlins", lastSeq: 0 });
    expect(started.body.state).toMatchObject({
      status: "live",
      inning: 1,
      half: "top",
      battingTeam: "away",
    });

    const events = await request(app.getHttpServer())
      .get(`/games/${created.body.id}/events`)
      .expect(200);

    expect(events.body).toHaveLength(1);
    expect(events.body[0]).toMatchObject({ seq: 0, type: "game.start", contract: "olb.event/1" });
    expect(events.body[0].payload).toMatchObject({
      venue: "Estadio Centenario",
      fieldCondition: "dry",
    });
  });

  it("rejects a game without both teams", async () => {
    await post("/games").send({ homeTeam: "Marlins" }).expect(400);
  });

  it("assigns sequence numbers and rejects an invalid payload", async () => {
    const gameId = await createGame();

    const first = await post(`/games/${gameId}/events`)
      .send({
        type: "pitch",
        source: "human",
        actor: { kind: "user", id: "usr_01HX" },
        payload: {
          pitchNo: 1,
          batter: "0192f3a2-0001-7000-8000-000000000001",
          pitcher: "0192f3a2-0001-7000-8000-000000000002",
          count: { balls: 0, strikes: 0 },
          call: "S",
        },
      })
      .expect(201);

    expect(first.body).toMatchObject({ seq: 1, type: "pitch", gameId });

    const second = await post(`/games/${gameId}/events`)
      .send({
        type: "pitch",
        source: "human",
        actor: { kind: "user", id: "usr_01HX" },
        payload: {
          pitchNo: 2,
          batter: "0192f3a2-0001-7000-8000-000000000001",
          pitcher: "0192f3a2-0001-7000-8000-000000000002",
          count: { balls: 0, strikes: 1 },
          call: "B",
        },
      })
      .expect(201);

    expect(second.body.seq).toBe(2);

    await post(`/games/${gameId}/events`)
      .send({
        type: "pitch",
        source: "human",
        actor: { kind: "user", id: "usr_01HX" },
        payload: {
          pitchNo: 3,
          batter: "0192f3a2-0001-7000-8000-000000000001",
          pitcher: "0192f3a2-0001-7000-8000-000000000002",
          count: { balls: 1, strikes: 1 },
          call: "Z",
        },
      })
      .expect(400);
  });

  it("serves a projection that validates as a realtime snapshot", async () => {
    const gameId = await createGame();

    await post(`/games/${gameId}/events`)
      .send({
        type: "pitch",
        source: "human",
        actor: { kind: "user", id: "usr_01HX" },
        payload: {
          pitchNo: 1,
          batter: "0192f3a2-0001-7000-8000-000000000001",
          pitcher: "0192f3a2-0001-7000-8000-000000000002",
          count: { balls: 0, strikes: 0 },
          call: "B",
        },
      })
      .expect(201);

    const state = await request(app.getHttpServer()).get(`/games/${gameId}/state`).expect(200);

    expect(state.body).toMatchObject({ status: "live", inning: 1, half: "top", battingTeam: "away" });
    expect(state.body.count).toEqual({ balls: 1, strikes: 0 });
    expect(
      isRealtimeMessage({
        type: "snapshot",
        gameId,
        seq: state.body.lastSeq,
        state: state.body,
      }),
    ).toBe(true);
  });

  it("folds hit by pitch, interference, substitution and suspension over HTTP", async () => {
    const created = await post("/games")
      .send({ homeTeam: "Marlins", awayTeam: "Tiburones" })
      .expect(201);
    const gameId = created.body.id;

    await post(`/games/${gameId}/start`)
      .send({
        rules: {
          innings: 7,
          mercy: true,
          dh: true,
          pitchLimit: 80,
          extraInningsPlacedRunner: true,
        },
      })
      .expect(201);

    const playerId = (n: number) =>
      `0192f3a2-${String(n).padStart(4, "0")}-7000-8000-${String(n).padStart(12, "0")}`;
    const positions = ["8", "4", "9", "3", "5", "6", "7", "2", "1"];
    const away = Array.from({ length: 9 }, (_, index) => playerId(401 + index));
    const home = Array.from({ length: 9 }, (_, index) => playerId(421 + index));
    const order = (players: string[]) =>
      players.map((player, index) => ({ player, position: positions[index] }));

    const append = (body: unknown) =>
      post(`/games/${gameId}/events`).send(body).expect(201);

    await append({
      type: "lineup.set",
      source: "human",
      actor: { kind: "user", id: "usr_01HX" },
      payload: { team: "away", battingOrder: order(away), pitcher: away[8], dh: true },
    });
    await append({
      type: "lineup.set",
      source: "human",
      actor: { kind: "user", id: "usr_01HX" },
      payload: { team: "home", battingOrder: order(home), pitcher: home[8], dh: true },
    });

    const interferenceBatter = playerId(441);
    await append({
      type: "pitch",
      source: "human",
      actor: { kind: "user", id: "usr_01HX" },
      payload: {
        pitchNo: 1,
        batter: away[0],
        pitcher: home[8],
        count: { balls: 0, strikes: 0 },
        call: "H",
      },
    });
    await append({
      type: "interference",
      source: "human",
      actor: { kind: "user", id: "usr_01HX" },
      payload: { batter: interferenceBatter, kind: "catcher", description: "Catcher's interference" },
    });

    const replacement = playerId(442);
    await append({
      type: "substitution",
      source: "human",
      actor: { kind: "user", id: "usr_01HX" },
      payload: {
        team: "away",
        playerIn: replacement,
        playerOut: away[0],
        position: "7",
        battingSlot: 1,
        reason: "reentry",
        reentry: true,
      },
    });
    await append({
      type: "game.suspend",
      source: "human",
      actor: { kind: "user", id: "usr_01HX" },
      payload: { reason: "rain", at: "2026-04-11T23:48:00.000Z" },
    });

    const suspended = await request(app.getHttpServer())
      .get(`/games/${gameId}/state`)
      .expect(200);
    expect(suspended.body.status).toBe("suspended");

    await append({
      type: "game.resume",
      source: "human",
      actor: { kind: "user", id: "usr_01HX" },
      payload: { at: "2026-04-12T00:20:00.000Z" },
    });

    const state = await request(app.getHttpServer())
      .get(`/games/${gameId}/state`)
      .expect(200);

    expect(state.body).toMatchObject({
      status: "live",
      count: { balls: 0, strikes: 0 },
      batter: away[2],
      pitcher: home[8],
      pitchCounts: { [home[8]]: 1 },
      rules: { innings: 7, mercy: true, dh: true, pitchLimit: 80, extraInningsPlacedRunner: true },
    });
    expect(state.body.bases).toEqual({
      first: interferenceBatter,
      second: away[0],
      third: null,
    });
    expect(state.body.lineups.away).toMatchObject({ pitcher: away[8], dh: true });
    expect(state.body.lineups.home).toMatchObject({ pitcher: home[8], dh: true });
    expect(state.body.lineups.away.battingOrder[0]).toEqual({
      player: replacement,
      position: "7",
    });

    expect(
      isRealtimeMessage({
        type: "snapshot",
        gameId,
        seq: state.body.lastSeq,
        state: state.body,
      }),
    ).toBe(true);
  });

  it("resumes the log from a sequence number", async () => {
    const gameId = await createGame();
    const pitch = {
      type: "pitch",
      source: "human",
      actor: { kind: "user", id: "usr_01HX" },
      payload: {
        pitchNo: 1,
        batter: "0192f3a2-0001-7000-8000-000000000001",
        pitcher: "0192f3a2-0001-7000-8000-000000000002",
        count: { balls: 0, strikes: 0 },
        call: "S",
      },
    };

    await post(`/games/${gameId}/events`).send(pitch).expect(201);
    await post(`/games/${gameId}/events`).send(pitch).expect(201);

    const resumed = await request(app.getHttpServer())
      .get(`/games/${gameId}/events?fromSeq=1`)
      .expect(200);

    expect(resumed.body.map((event: { seq: number }) => event.seq)).toEqual([1, 2]);
  });

  it("paginates event reads without changing the array response", async () => {
    const gameId = await createGame();
    await post(`/games/${gameId}/events`).send(pitch("S")).expect(201);
    await post(`/games/${gameId}/events`).send(pitch("B")).expect(201);
    await post(`/games/${gameId}/events`).send(pitch("S")).expect(201);

    const first = await request(app.getHttpServer())
      .get(`/games/${gameId}/events?limit=2`)
      .expect(200);
    expect(first.body).toHaveLength(2);
    expect(first.headers["x-total-count"]).toBe("4");

    const resumed = await request(app.getHttpServer())
      .get(`/games/${gameId}/events?fromSeq=1&limit=1`)
      .expect(200);
    expect(resumed.body.map((event: { seq: number }) => event.seq)).toEqual([1]);
    expect(resumed.headers["x-total-count"]).toBe("3");

    await request(app.getHttpServer())
      .get(`/games/${gameId}/events?limit=0`)
      .expect(400);
  });

  it("rejects a single event body larger than 64 KiB", async () => {
    const gameId = await createGame();
    await post(`/games/${gameId}/events`)
      .send({
        type: "note",
        source: "human",
        actor: { kind: "user", id: "u" },
        payload: { text: "x".repeat(70 * 1024) },
      })
      .expect(413);

    const events = await request(app.getHttpServer())
      .get(`/games/${gameId}/events`)
      .expect(200);
    expect(events.body).toHaveLength(1);
  });

  it("returns 404 for an unknown game", async () => {
    const missing = "0192f3ff-0000-7000-8000-000000000000";
    await request(app.getHttpServer()).get(`/games/${missing}`).expect(404);
    await post(`/games/${missing}/events`)
      .send({ type: "note", source: "human", actor: { kind: "user", id: "u" }, payload: { text: "hi" } })
      .expect(404);
  });

  it("keeps a client event id and treats a retry as the same event", async () => {
    const gameId = await createGame();
    const clientId = "0192f3b1-0000-7000-8000-000000000001";
    const occurredAt = "2026-04-11T23:41:07.412Z";

    const first = await post(`/games/${gameId}/events`)
      .send({ ...pitch("S"), id: clientId, occurredAt })
      .expect(201);

    expect(first.body).toMatchObject({ id: clientId, occurredAt, seq: 1 });
    expect(first.body.payload.call).toBe("S");

    const retry = await post(`/games/${gameId}/events`)
      .send({ ...pitch("B"), id: clientId })
      .expect(201);

    expect(retry.body).toEqual(first.body);

    const events = await request(app.getHttpServer())
      .get(`/games/${gameId}/events`)
      .expect(200);

    expect(events.body).toHaveLength(2);
  });

  it("rejects an invalid client event id", async () => {
    const gameId = await createGame();

    await post(`/games/${gameId}/events`)
      .send({ ...pitch("S"), id: "not-a-uuid" })
      .expect(400);
  });

  it("accepts, stores and skips an unknown event type", async () => {
    const gameId = await createGame();
    const stateBefore = await request(app.getHttpServer())
      .get(`/games/${gameId}/state`)
      .expect(200);
    const boxBefore = await request(app.getHttpServer())
      .get(`/games/${gameId}/boxscore`)
      .expect(200);

    const appended = await post(`/games/${gameId}/events`)
      .send({
        id: "0192f3b1-0000-7000-8000-000000000006",
        type: "future.play",
        source: "human",
        actor: { kind: "user", id: "usr_01HX" },
        contact: "ana@example.test",
        payload: { text: "Ana Pérez", tags: ["family"], count: 3 },
      })
      .expect(201);
    expect(appended.body).toMatchObject({ type: "future.play", seq: stateBefore.body.lastSeq + 1 });

    const stored = await request(app.getHttpServer())
      .get(`/games/${gameId}/events`)
      .expect(200);
    const unknown = stored.body.find((event: { type: string }) => event.type === "future.play");
    expect(unknown).toMatchObject({
      contact: "[redacted]",
      payload: { text: "[redacted]", tags: [], count: 3 },
    });
    for (const event of stored.body) expect(() => parseAnyEvent(event)).not.toThrow();

    const asMember = await request(app.getHttpServer())
      .get(`/games/${gameId}/events`)
      .set("authorization", `Bearer ${token}`)
      .expect(200);
    expect(
      asMember.body.find((event: { type: string }) => event.type === "future.play"),
    ).toMatchObject({
      contact: "ana@example.test",
      payload: { text: "Ana Pérez", tags: ["family"], count: 3 },
    });

    const stateAfter = await request(app.getHttpServer())
      .get(`/games/${gameId}/state`)
      .expect(200);
    expect(stateAfter.body).toEqual({
      ...stateBefore.body,
      lastSeq: appended.body.seq,
      ignoredEvents: stateBefore.body.ignoredEvents + 1,
    });
    const boxAfter = await request(app.getHttpServer())
      .get(`/games/${gameId}/boxscore`)
      .expect(200);
    expect(boxAfter.body).toEqual(boxBefore.body);
  });

  it("applies a revision instead of the original event", async () => {
    const gameId = await createGame();
    const originalId = "0192f3b1-0000-7000-8000-000000000002";

    const original = await post(`/games/${gameId}/events`)
      .send({ ...pitch("S"), id: originalId })
      .expect(201);

    await post(`/games/${gameId}/events`)
      .send({
        ...pitch("B"),
        id: "0192f3b1-0000-7000-8000-000000000003",
        revisionOf: originalId,
      })
      .expect(201);

    const state = await request(app.getHttpServer())
      .get(`/games/${gameId}/state`)
      .expect(200);

    expect(state.body.count).toEqual({ balls: 1, strikes: 0 });
    expect(state.body.lastSeq).toBe(original.body.seq + 1);
  });

  it("voids an event through an amendment", async () => {
    const gameId = await createGame();

    const original = await post(`/games/${gameId}/events`)
      .send({ ...pitch("B"), id: "0192f3b1-0000-7000-8000-000000000004" })
      .expect(201);

    await post(`/games/${gameId}/events`)
      .send({
        id: "0192f3b1-0000-7000-8000-000000000005",
        type: "amendment",
        source: "human",
        actor: { kind: "user", id: "usr_01HX" },
        payload: { targetSeq: original.body.seq, reason: "other", replacement: null },
      })
      .expect(201);

    const state = await request(app.getHttpServer())
      .get(`/games/${gameId}/state`)
      .expect(200);

    expect(state.body.count).toEqual({ balls: 0, strikes: 0 });
    expect(state.body.lastSeq).toBe(original.body.seq + 1);
  });

  it("rewrites a stale targetSeq from the authoritative targetId", async () => {
    const gameId = await createGame();

    // Server seq 1; a device that did not see game.start calls it local 0.
    const original = await post(`/games/${gameId}/events`)
      .send({ ...pitch("B"), id: "0192f3b1-0000-7000-8000-000000000007" })
      .expect(201);
    expect(original.body.seq).toBe(1);

    const stored = await post(`/games/${gameId}/events`)
      .send({
        type: "amendment",
        source: "human",
        actor: { kind: "user", id: "usr_01HX" },
        payload: {
          targetId: original.body.id,
          targetSeq: 0,
          reason: "other",
          replacement: null,
        },
      })
      .expect(201);

    expect(stored.body.payload).toMatchObject({
      targetId: original.body.id,
      targetSeq: original.body.seq,
    });

    const events = await request(app.getHttpServer())
      .get(`/games/${gameId}/events`)
      .expect(200);
    expect(
      events.body.find((event: { type: string }) => event.type === "amendment").payload,
    ).toMatchObject({ targetId: original.body.id, targetSeq: 1 });

    const state = await request(app.getHttpServer())
      .get(`/games/${gameId}/state`)
      .expect(200);
    expect(state.body.count).toEqual({ balls: 0, strikes: 0 });
    expect(state.body.lastSeq).toBe(2);
  });

  it("keeps a normalised amendment idempotent on retry", async () => {
    const gameId = await createGame();
    const original = await post(`/games/${gameId}/events`)
      .send({ ...pitch("B"), id: "0192f3b1-0000-7000-8000-00000000000a" })
      .expect(201);

    const amendment = {
      id: "0192f3b1-0000-7000-8000-00000000000b",
      type: "amendment",
      source: "human",
      actor: { kind: "user", id: "usr_01HX" },
      payload: {
        targetId: original.body.id,
        targetSeq: 0,
        reason: "other",
        replacement: null,
      },
    };
    const first = await post(`/games/${gameId}/events`).send(amendment).expect(201);
    expect(first.body.payload.targetSeq).toBe(1);

    const retry = await post(`/games/${gameId}/events`).send(amendment).expect(201);
    expect(retry.body).toEqual(first.body);

    const events = await request(app.getHttpServer())
      .get(`/games/${gameId}/events`)
      .expect(200);
    expect(events.body).toHaveLength(3);
    expect(
      events.body.filter((event: { type: string }) => event.type === "amendment"),
    ).toHaveLength(1);
    const state = await request(app.getHttpServer())
      .get(`/games/${gameId}/state`)
      .expect(200);
    expect(state.body.lastSeq).toBe(2);
  });

  it("rejects amendment and revision targets that cannot exist", async () => {
    const gameId = await createGame();
    const otherGameId = await createGame();
    const otherEvents = await request(app.getHttpServer())
      .get(`/games/${otherGameId}/events`)
      .expect(200);
    const foreignId = otherEvents.body[0].id as string;

    const amendment = {
      type: "amendment",
      source: "human",
      actor: { kind: "user", id: "usr_01HX" },
      payload: { targetSeq: 99, reason: "other", replacement: null },
    };
    const missing = await post(`/games/${gameId}/events`).send(amendment).expect(400);
    expect(missing.body.message).toBe("amendment targetSeq 99 not found in this game");
    expect(missing.body.code).toBe("amendment_target_invalid");

    const foreign = await post(`/games/${gameId}/events`)
      .send({
        ...amendment,
        payload: { targetSeq: 0, targetId: foreignId, reason: "other", replacement: null },
      })
      .expect(409);
    expect(foreign.body.message).toBe(
      `amendment target event ${foreignId} belongs to another game`,
    );
    expect(foreign.body.code).toBe("amendment_target_other_game");

    await post(`/games/${gameId}/events`)
      .send({
        ...amendment,
        payload: { targetSeq: 0, reason: "other", replacement: null },
      })
      .expect(201);

    const targetAmendment = {
      ...amendment,
      payload: { targetSeq: 1, reason: "other", replacement: null },
    };
    const nested = await post(`/games/${gameId}/events`).send(targetAmendment).expect(400);
    expect(nested.body.message).toBe("an amendment cannot target another amendment");
    expect(nested.body.code).toBe("amendment_target_invalid");

    const revision = await post(`/games/${gameId}/events`)
      .send({
        ...pitch("S"),
        revisionOf: "0192f3b1-0000-7000-8000-0000000000ff",
      })
      .expect(400);
    expect(revision.body.message).toBe(
      "revisionOf event 0192f3b1-0000-7000-8000-0000000000ff not found in this game",
    );

    const foreignRevision = await post(`/games/${gameId}/events`)
      .send({ ...pitch("S"), revisionOf: foreignId })
      .expect(409);
    expect(foreignRevision.body.message).toBe(
      `revisionOf event ${foreignId} belongs to another game`,
    );
    expect(foreignRevision.body.code).toBe("event_id_conflict");
  });

  it("rejects an event id that belongs to another game", async () => {
    const first = await createGame();
    const second = await createGame();
    const id = "0192f3b1-0000-7000-8000-0000000000ab";

    await post(`/games/${first}/events`)
      .send({ ...pitch("S"), id })
      .expect(201);

    const conflict = await post(`/games/${second}/events`)
      .send({ ...pitch("S"), id })
      .expect(409);
    expect(conflict.body.code).toBe("event_id_conflict");
  });

  it("accepts 900 KB JSON and rejects bodies over 1 MB", async () => {
    await post("/games")
      .send({
        homeTeam: "Marlins",
        awayTeam: "Tiburones",
        padding: "x".repeat(900 * 1024),
      })
      .expect(201);

    const oversized = await post("/games")
      .send({
        homeTeam: "Marlins",
        awayTeam: "Tiburones",
        padding: "y".repeat(1024 * 1024),
      })
      .expect(413);
    expect(oversized.body.code).toBe("payload_too_large");
  });

  it("rejects an anonymous oversized import before the 10 MB parser", async () => {
    await request(app.getHttpServer())
      .post("/admin/import")
      .set("content-type", "application/json")
      .send({ padding: "z".repeat(11 * 1024 * 1024) })
      .expect(401);
  });

  it("rate limits anonymous import attempts before parsing", async () => {
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const response = await request(app.getHttpServer())
        .post("/admin/import")
        .send({});
      statuses.push(response.status);
    }
    expect(statuses[0]).toBe(401);
    expect(statuses.at(-1)).toBe(429);
  });

  it("answers 404 for an invalid game id instead of a storage error", async () => {
    await request(app.getHttpServer()).get("/games/not-a-uuid").expect(404);
    await request(app.getHttpServer()).get("/games/not-a-uuid/state").expect(404);
  });
});

function pitch(call: "S" | "B") {
  return {
    type: "pitch",
    source: "human",
    actor: { kind: "user", id: "usr_01HX" },
    payload: {
      pitchNo: 1,
      batter: "0192f3a2-0001-7000-8000-000000000001",
      pitcher: "0192f3a2-0001-7000-8000-000000000002",
      count: { balls: 0, strikes: 0 },
      call,
    },
  };
}
