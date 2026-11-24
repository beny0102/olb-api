import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import { GameNotFoundFilter } from "../src/filters/game-not-found.filter.js";
import { login, seedTestAuth } from "./support/auth.js";
import { SseClient } from "./support/sse.js";

let app: INestApplication;
let baseUrl: string;
let token: string;

beforeAll(async () => {
  delete process.env.DATABASE_URL;
  process.env.SSE_MAX_CONNECTIONS = "1";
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
  delete process.env.SSE_MAX_CONNECTIONS;
  delete process.env.SSE_HEARTBEAT_MS;
  await app.close();
});

async function startedGame(): Promise<string> {
  const created = await request(app.getHttpServer())
    .post("/games")
    .set("authorization", `Bearer ${token}`)
    .send({ homeTeam: "Marlins", awayTeam: "Tiburones" })
    .expect(201);
  await request(app.getHttpServer())
    .post(`/games/${created.body.id}/start`)
    .set("authorization", `Bearer ${token}`)
    .send({})
    .expect(201);
  return created.body.id as string;
}

describe("SSE budget and heartbeat", () => {
  it("rejects a connection over the per-replica cap without opening a stream", async () => {
    const gameId = await startedGame();
    const first = new SseClient(`${baseUrl}/games/${gameId}/stream`);
    await first.ready;
    await first.next();

    const second = await request(app.getHttpServer()).get(`/games/${gameId}/stream`);
    expect(second.status).toBe(503);
    expect(second.body.message).toContain("connection limit");

    first.close();
  });

  it("sends a heartbeat frame that the viewer can ignore", async () => {
    const gameId = await startedGame();
    const client = new SseClient(`${baseUrl}/games/${gameId}/stream`);
    await client.ready;
    await client.next();

    const heartbeat = (await client.next(2_000)) as {
      type: string;
      gameId: string;
      lastSeq: number;
    };
    expect(heartbeat).toMatchObject({ type: "heartbeat", gameId, lastSeq: 0 });

    client.close();
  });
});
