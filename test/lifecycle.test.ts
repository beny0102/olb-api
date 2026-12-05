import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import { GameNotFoundFilter } from "../src/filters/game-not-found.filter.js";
import { login, seedTestAuth } from "./support/auth.js";

let app: INestApplication;
let token: string;

const missing = "0192f3ff-0000-7000-8000-000000000000";
const batter = "0192f3a2-0001-7000-8000-000000000001";

beforeAll(async () => {
  delete process.env.DATABASE_URL;

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication();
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

async function schedule(homeTeam = "Tiburones", awayTeam = "Marlins"): Promise<string> {
  const response = await post("/games").send({ homeTeam, awayTeam }).expect(201);
  return response.body.id;
}

async function start(gameId: string, body: Record<string, unknown> = {}): Promise<void> {
  await post(`/games/${gameId}/start`).send(body).expect(201);
}

async function append(gameId: string, body: unknown): Promise<void> {
  await post(`/games/${gameId}/events`).send(body).expect(201);
}

function ballInPlay(runsBattedIn: number) {
  return {
    type: "ball_in_play",
    source: "human",
    actor: { kind: "user", id: "usr_01HX" },
    payload: { batter, code: "HR", runsBattedIn },
  };
}

function inningEnd(inning: number, half: "top" | "bottom", runsScored: number) {
  return {
    type: "inning.end",
    source: "human",
    actor: { kind: "user", id: "usr_01HX" },
    payload: { inning, half, runsScored, outs: 3 },
  };
}

const endEvent = (reason: string, finalScore: { home: number; away: number }) => ({
  type: "game.end",
  source: "human",
  actor: { kind: "user", id: "usr_01HX" },
  payload: { reason, finalScore },
});

/** Ends empty halves until the projection reaches the requested point. */
async function advanceTo(
  gameId: string,
  inning: number,
  half: "top" | "bottom",
): Promise<void> {
  const response = await request(app.getHttpServer()).get(`/games/${gameId}/state`).expect(200);
  let at: number = response.body.inning;
  let side: "top" | "bottom" = response.body.half;
  let runs: number = response.body.runsThisHalf ?? 0;

  while (at < inning || (at === inning && side === "top" && half === "bottom")) {
    await append(gameId, inningEnd(at, side, runs));
    runs = 0;
    if (side === "top") {
      side = "bottom";
    } else {
      side = "top";
      at += 1;
    }
  }
}

describe("game lifecycle", () => {
  it("starts a scheduled game and refuses a second start", async () => {
    const gameId = await schedule();

    const state = await request(app.getHttpServer()).get(`/games/${gameId}/state`).expect(200);
    expect(state.body.status).toBe("scheduled");

    const started = await post(`/games/${gameId}/start`)
      .send({ venue: "Estadio Centenario", startedAt: "2026-04-11T23:41:07.412Z" })
      .expect(201);

    expect(started.body.state).toMatchObject({ status: "live", inning: 1, half: "top" });
    expect(started.body.lastSeq).toBe(0);

    const secondStart = await post(`/games/${gameId}/start`).send({}).expect(409);
    expect(secondStart.body.code).toBe("game_already_started");
  });

  it("returns 404 when starting, finishing or reading the box score of an unknown game", async () => {
    await post(`/games/${missing}/start`).send({}).expect(404);
    await post(`/games/${missing}/finish`)
      .send({ reason: "completed" })
      .expect(404);
    await request(app.getHttpServer()).get(`/games/${missing}/boxscore`).expect(404);
  });

  it("refuses a finisher whose finalScore disagrees with the fold and appends nothing", async () => {
    const gameId = await schedule();
    await start(gameId);

    await append(gameId, ballInPlay(1));
    await append(gameId, ballInPlay(1));
    // A completed finish needs regulation distance: the rest of the game is
    // played out so the mismatch check, not the new length check, is exercised.
    await advanceTo(gameId, 10, "top");

    const before = await request(app.getHttpServer())
      .get(`/games/${gameId}/events`)
      .expect(200);

    const mismatch = await post(`/games/${gameId}/finish`)
      .send({ reason: "completed", finalScore: { home: 0, away: 3 } })
      .expect(409);
    expect(mismatch.body.code).toBe("game_finish_conflict");

    const after = await request(app.getHttpServer()).get(`/games/${gameId}/events`).expect(200);
    expect(after.body).toHaveLength(before.body.length);

    const finished = await post(`/games/${gameId}/finish`)
      .send({ reason: "completed" })
      .expect(201);

    expect(finished.body.state).toMatchObject({
      status: "final",
      score: { home: 0, away: 2 },
    });

    const box = await request(app.getHttpServer())
      .get(`/games/${gameId}/boxscore`)
      .expect(200);

    expect(box.body).toMatchObject({
      gameId,
      status: "final",
      away: { runs: 2, hits: 2, errors: 0 },
      home: { runs: 0, hits: 0, errors: 0 },
    });
    expect(box.body.away.linescore).toEqual([2, 0, 0, 0, 0, 0, 0, 0, 0]);

    const secondFinish = await post(`/games/${gameId}/finish`)
      .send({ reason: "completed" })
      .expect(409);
    expect(secondFinish.body.code).toBe("game_terminal");
  });

  it("uses the folded score when finalScore is omitted and accepts an explicit match", async () => {
    const gameId = await schedule("Norteños", "Sureños");
    await start(gameId);
    await append(gameId, ballInPlay(1));

    const finished = await post(`/games/${gameId}/finish`)
      .send({ reason: "rain", finalScore: { home: 0, away: 1 } })
      .expect(201);

    expect(finished.body.state).toMatchObject({
      status: "suspended",
      score: { home: 0, away: 1 },
    });
  });

  it("finishes a completed game after nine innings", async () => {
    const gameId = await schedule();
    await start(gameId);
    await append(gameId, ballInPlay(1));
    await advanceTo(gameId, 10, "top");

    const finished = await post(`/games/${gameId}/finish`)
      .send({ reason: "completed" })
      .expect(201);

    expect(finished.body.state).toMatchObject({
      status: "final",
      score: { home: 0, away: 1 },
    });
  });

  it("finishes a completed game after 8.5 innings when the home team is ahead", async () => {
    const gameId = await schedule();
    await start(gameId);
    await advanceTo(gameId, 1, "bottom");
    await append(gameId, ballInPlay(1));
    await advanceTo(gameId, 9, "bottom");

    const finished = await post(`/games/${gameId}/finish`)
      .send({ reason: "completed" })
      .expect(201);

    expect(finished.body.state).toMatchObject({
      status: "final",
      score: { home: 1, away: 0 },
    });
  });

  it("rejects a completed finish before regulation distance", async () => {
    const gameId = await schedule();
    await start(gameId);

    await post(`/games/${gameId}/finish`)
      .send({ reason: "completed" })
      .expect(400);
  });

  it("finishes a shortened game after five innings with a winner", async () => {
    const gameId = await schedule();
    await start(gameId);
    await append(gameId, ballInPlay(1));
    await advanceTo(gameId, 6, "top");

    const finished = await post(`/games/${gameId}/finish`)
      .send({ reason: "shortened" })
      .expect(201);

    expect(finished.body.state).toMatchObject({
      status: "final",
      score: { home: 0, away: 1 },
    });
  });

  it("rejects a shortened finish before five innings", async () => {
    const gameId = await schedule();
    await start(gameId);

    await post(`/games/${gameId}/finish`)
      .send({ reason: "shortened" })
      .expect(400);
  });

  it("validates a game.end appended through the events endpoint", async () => {
    const gameId = await schedule();
    await start(gameId);

    await post(`/games/${gameId}/events`)
      .send(endEvent("completed", { home: 0, away: 0 }))
      .expect(400);

    await post(`/games/${gameId}/events`)
      .send(endEvent("mercy", { home: 0, away: 0 }))
      .expect(400);

    await advanceTo(gameId, 6, "top");

    const scoreMismatch = await post(`/games/${gameId}/events`)
      .send(endEvent("shortened", { home: 1, away: 0 }))
      .expect(400);
    expect(scoreMismatch.body.code).toBe("game_end_score_mismatch");

    // A shortened tie is not final unless the rules allow ties.
    await post(`/games/${gameId}/events`)
      .send(endEvent("shortened", { home: 0, away: 0 }))
      .expect(400);

    await append(gameId, ballInPlay(1));

    await post(`/games/${gameId}/events`)
      .send(endEvent("shortened", { home: 0, away: 1 }))
      .expect(201);

    const state = await request(app.getHttpServer()).get(`/games/${gameId}/state`).expect(200);
    expect(state.body).toMatchObject({
      status: "final",
      score: { home: 0, away: 1 },
    });
  });

  it("rejects an inning.end that disagrees with the fold", async () => {
    const gameId = await schedule();
    await start(gameId);
    await append(gameId, ballInPlay(1));

    const rejected = await post(`/games/${gameId}/events`)
      .send(inningEnd(1, "top", 0))
      .expect(400);
    expect(rejected.body.message).toMatch(/runsScored says 0/);
    expect(rejected.body.code).toBe("inning_end_inconsistent");

    await append(gameId, inningEnd(1, "top", 1));
    const state = await request(app.getHttpServer()).get(`/games/${gameId}/state`).expect(200);
    expect(state.body).toMatchObject({ inning: 1, half: "bottom", score: { home: 0, away: 1 } });
  });

  it("rejects game.resume unless the game is suspended", async () => {
    const gameId = await schedule();
    await start(gameId);

    const rejected = await post(`/games/${gameId}/events`)
      .send({
        type: "game.resume",
        source: "human",
        actor: { kind: "user", id: "usr_01HX" },
        payload: { at: "2026-04-12T00:20:00.000Z" },
      })
      .expect(400);
    expect(rejected.body.message).toMatch(/only valid from suspended/);
    expect(rejected.body.code).toBe("resume_not_suspended");
  });

  it("reads regulation from the rules stored in the log", async () => {
    const gameId = await schedule();
    await start(gameId, { rules: { innings: 7 } });
    await append(gameId, ballInPlay(1));
    await advanceTo(gameId, 8, "top");

    const finished = await post(`/games/${gameId}/finish`)
      .send({ reason: "completed" })
      .expect(201);
    expect(finished.body.state).toMatchObject({ status: "final" });
  });

  it("rejects an invalid schedule and an invalid finish reason", async () => {
    await post("/games")
      .send({ homeTeam: "Tiburones", awayTeam: "Marlins", scheduledStart: "tomorrow" })
      .expect(400);

    await post("/games")
      .send({ homeTeam: "Tiburones", awayTeam: "Marlins", venue: "x".repeat(201) })
      .expect(400);

    const gameId = await schedule();
    await start(gameId);
    await post(`/games/${gameId}/finish`)
      .send({ reason: "mercy" })
      .expect(400);
  });
});
