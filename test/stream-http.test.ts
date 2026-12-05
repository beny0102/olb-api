import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { isRealtimeMessage, parseRealtimeMessage } from "@olb/contract";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import { GameNotFoundFilter } from "../src/filters/game-not-found.filter.js";
import { login, seedTestAuth } from "./support/auth.js";
import { SseClient } from "./support/sse.js";

const UNKNOWN = "0192f3ff-0000-7000-8000-000000000000";

let app: INestApplication;
let baseUrl: string;
let token: string;

beforeAll(async () => {
  delete process.env.DATABASE_URL;
  process.env.SSE_HEARTBEAT_MS = "1000";

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication();
  app.useGlobalFilters(new GameNotFoundFilter());
  await app.listen(0);
  baseUrl = await app.getUrl();

  await seedTestAuth(app);
  token = await login(app);
});

afterAll(async () => {
  delete process.env.SSE_HEARTBEAT_MS;
  await app.close();
});

function post(path: string) {
  return request(app.getHttpServer()).post(path).set("authorization", `Bearer ${token}`);
}

async function startedGame(): Promise<string> {
  const created = await post("/games")
    .send({ homeTeam: "Marlins", awayTeam: "Tiburones" })
    .expect(201);
  await post(`/games/${created.body.id}/start`).send({}).expect(201);
  return created.body.id;
}

function pitch(call: "B" | "S") {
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

async function appendInningEnd(
  gameId: string,
  inning: number,
  half: "top" | "bottom",
  runsScored = 0,
): Promise<void> {
  await post(`/games/${gameId}/events`)
    .send({
      type: "inning.end",
      source: "human",
      actor: { kind: "user", id: "usr_01HX" },
      payload: { inning, half, runsScored, outs: 3 },
    })
    .expect(201);
}

describe("GET /games/:id/stream", () => {
  it("opens text/event-stream with an initial snapshot", async () => {
    const gameId = await startedGame();
    const client = new SseClient(`${baseUrl}/games/${gameId}/stream`);
    const { status, headers } = await client.ready;

    expect(status).toBe(200);
    expect(String(headers["content-type"])).toContain("text/event-stream");

    const message = (await client.next()) as {
      type: string;
      gameId: string;
      lastSeq: number;
      seq: number;
      state: { status: string; lastSeq: number };
    };
    expect(message).toMatchObject({ type: "snapshot", gameId, lastSeq: 0, seq: 0 });
    expect(message.state).toMatchObject({ status: "live", lastSeq: 0 });
    client.close();
  });

  it("emits a state message after an append", async () => {
    const gameId = await startedGame();
    const client = new SseClient(`${baseUrl}/games/${gameId}/stream`);
    await client.ready;
    await client.next();

    await post(`/games/${gameId}/events`)
      .send(pitch("B"))
      .expect(201);

    const message = (await client.next()) as {
      type: string;
      gameId: string;
      lastSeq: number;
      state: { count: { balls: number; strikes: number }; lastSeq: number };
    };
    expect(message).toMatchObject({ type: "state", gameId, lastSeq: 1 });
    expect(message.state.count).toEqual({ balls: 1, strikes: 0 });
    expect(message.state.lastSeq).toBe(1);
    client.close();
  });

  it("heartbeat carries the current seq", async () => {
    const gameId = await startedGame();
    const client = new SseClient(`${baseUrl}/games/${gameId}/stream`);
    try {
      await client.ready;
      await client.next();

      await post(`/games/${gameId}/events`).send(pitch("B")).expect(201);

      let heartbeat: { type: string; seq: number; lastSeq: number } | null = null;
      for (let index = 0; index < 4 && heartbeat === null; index += 1) {
        const frame = (await client.next(5000)) as {
          type: string;
          seq: number;
          lastSeq: number;
        };
        if (frame.type === "heartbeat") heartbeat = frame;
      }

      expect(heartbeat).toMatchObject({
        type: "heartbeat",
        seq: 1,
        lastSeq: 1,
      });
    } finally {
      client.close();
    }
  });

  it("emits a state message after the game is finished", async () => {
    const gameId = await startedGame();
    const client = new SseClient(`${baseUrl}/games/${gameId}/stream`);
    await client.ready;
    await client.next();

    // A run for the visitors, then nine scoreless innings so `completed` is
    // allowed at regulation distance.
    await post(`/games/${gameId}/events`)
      .send({
        type: "ball_in_play",
        source: "human",
        actor: { kind: "user", id: "usr_01HX" },
        payload: {
          batter: "0192f3a2-0001-7000-8000-000000000001",
          code: "HR",
          runsBattedIn: 1,
        },
      })
      .expect(201);
    await appendInningEnd(gameId, 1, "top", 1);
    for (let inning = 1; inning <= 9; inning += 1) {
      if (inning > 1) await appendInningEnd(gameId, inning, "top");
      await appendInningEnd(gameId, inning, "bottom");
    }
    for (let index = 0; index < 19; index += 1) await client.next();

    await post(`/games/${gameId}/finish`)
      .send({ reason: "completed" })
      .expect(201);

    const message = (await client.next()) as {
      type: string;
      lastSeq: number;
      state: { status: string };
    };
    expect(message.type).toBe("state");
    expect(message.lastSeq).toBe(20);
    expect(message.state.status).toBe("final");
    client.close();
  });

  it("emits only frames that validate as contract realtime messages", async () => {
    let client: SseClient | null = null;
    try {
      const gameId = await startedGame();
      client = new SseClient(`${baseUrl}/games/${gameId}/stream`);
      await client.ready;

      const frames: unknown[] = [await client.next()];
      await post(`/games/${gameId}/events`).send(pitch("S")).expect(201);
      frames.push(await client.next());
      frames.push(await client.next(5000));

      for (const frame of frames) {
        expect(isRealtimeMessage(frame)).toBe(true);
        expect(() => parseRealtimeMessage(frame)).not.toThrow();
      }

      const [snapshot, state, heartbeat] = frames.map((frame) =>
        parseRealtimeMessage(frame),
      );
      expect(snapshot.type).toBe("snapshot");
      expect(state.type).toBe("state");
      expect(heartbeat.type).toBe("heartbeat");
      if (snapshot.type === "snapshot") {
        expect(snapshot.state.lastSeq).toBe(snapshot.lastSeq);
      }
      if (state.type === "state") {
        expect(state.state.lastSeq).toBe(state.lastSeq);
      }
      expect(heartbeat).toMatchObject({ gameId, seq: 1, lastSeq: 1 });
    } finally {
      client?.close();
    }
  });

  it("answers 404 for an unknown or invalid game before opening the stream", async () => {
    await request(app.getHttpServer()).get(`/games/${UNKNOWN}/stream`).expect(404);
    await request(app.getHttpServer()).get("/games/not-a-uuid/stream").expect(404);
  });
});
