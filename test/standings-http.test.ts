import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import { GameNotFoundFilter } from "../src/filters/game-not-found.filter.js";
import { uuidv7 } from "../src/domain/uuid7.js";
import { EVENT_STORE, type EventStore } from "../src/store/store.js";
import { login, seedTestAuth } from "./support/auth.js";

let app: INestApplication;
let token: string;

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

async function append(gameId: string, type: string, payload: unknown): Promise<void> {
  await post(`/games/${gameId}/events`)
    .send({
      type,
      source: "human",
      actor: { kind: "user", id: "usr_01HX" },
      payload,
    })
    .expect(201);
}

async function scoreRuns(gameId: string, runs: number): Promise<void> {
  // A home run without explicit advances scores one run, so emit one per run.
  for (let run = 0; run < runs; run += 1) {
    await append(gameId, "ball_in_play", { batter, code: "HR", runsBattedIn: 1 });
  }
}

async function play(
  homeTeam: string,
  awayTeam: string,
  homeRuns: number,
  awayRuns: number,
): Promise<string> {
  const created = await post("/games")
    .send({ homeTeam, awayTeam })
    .expect(201);
  const gameId = created.body.id;

  await post(`/games/${gameId}/start`).send({}).expect(201);

  await scoreRuns(gameId, awayRuns);
  await append(gameId, "inning.end", {
    inning: 1,
    half: "top",
    runsScored: awayRuns,
    outs: 3,
  });
  await scoreRuns(gameId, homeRuns);
  await append(gameId, "inning.end", {
    inning: 1,
    half: "bottom",
    runsScored: homeRuns,
    outs: 3,
  });

  // A completed finish needs regulation distance; the remaining innings are
  // scoreless so the standings totals stay exactly as requested.
  for (let inning = 2; inning <= 9; inning += 1) {
    for (const half of ["top", "bottom"] as const) {
      await append(gameId, "inning.end", { inning, half, runsScored: 0, outs: 3 });
    }
  }

  await post(`/games/${gameId}/finish`)
    .send({ reason: "completed" })
    .expect(201);

  return gameId;
}

describe("GET /standings", () => {
  it("derives W/L, runs for and against from two finals, ordered by run differential", async () => {
    await play("Tiburones", "Marlins", 3, 1);
    await play("Tiburones", "Marlins", 2, 5);

    const response = await request(app.getHttpServer()).get("/standings").expect(200);

    expect(response.body).toEqual({
      games: 2,
      teams: [
        { team: "Marlins", w: 1, l: 1, runsFor: 6, runsAgainst: 5, pct: 0.5 },
        { team: "Tiburones", w: 1, l: 1, runsFor: 5, runsAgainst: 6, pct: 0.5 },
      ],
    });
  });

  it("counts every final even past the recent-games listing cap", async () => {
    const store = app.get<EventStore>(EVENT_STORE);
    const total = 101;
    for (let index = 0; index < total; index += 1) {
      const id = uuidv7();
      await store.createGame({
        id,
        homeTeam: "Cap Home",
        awayTeam: "Cap Away",
        scheduledStart: null,
        venue: null,
        createdAt: new Date().toISOString(),
      });
      await store.append(id, (seq) => {
        const now = new Date().toISOString();
        return {
          contract: "olb.event/1",
          id: uuidv7(),
          gameId: id,
          seq,
          occurredAt: now,
          recordedAt: now,
          type: "game.end",
          source: "human",
          actor: { kind: "system", id: "olb-api" },
          payload: { reason: "forfeit", finalScore: { home: 1, away: 0 } },
        } as never;
      });
    }

    const response = await request(app.getHttpServer()).get("/standings").expect(200);
    expect(response.body.games).toBe(total + 2);
    const home = response.body.teams.find((row: { team: string }) => row.team === "Cap Home");
    expect(home).toMatchObject({ w: total, l: 0, runsFor: total, runsAgainst: 0 });
  });
});
