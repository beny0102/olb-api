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
  process.env.SSE_MAX_CONNECTIONS = "10";
  process.env.SSE_MAX_PER_IP = "1";
  process.env.SSE_HEARTBEAT_MS = "1000";

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication();
  app.useGlobalFilters(new GameNotFoundFilter());
  await app.listen(0, "127.0.0.1");
  baseUrl = await app.getUrl();

  await seedTestAuth(app);
  token = await login(app);
});

afterAll(async () => {
  delete process.env.SSE_MAX_CONNECTIONS;
  delete process.env.SSE_MAX_PER_IP;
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

describe("SSE per-address budget", () => {
  it("answers 429 with Retry-After and frees the slot on close", async () => {
    const gameId = await startedGame();
    const first = new SseClient(`${baseUrl}/games/${gameId}/stream`);
    await first.ready;
    await first.next();

    const rejected = await request(app.getHttpServer()).get(
      `/games/${gameId}/stream`,
    );
    expect(rejected.status).toBe(429);
    expect(rejected.headers["retry-after"]).toBe("5");
    expect(rejected.body.message).toContain("for this address");

    first.close();
    await new Promise((resolve) => setTimeout(resolve, 50));

    const replacement = new SseClient(`${baseUrl}/games/${gameId}/stream`);
    await replacement.ready;
    await replacement.next();
    replacement.close();
  });
});
