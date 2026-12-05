import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import { GameNotFoundFilter } from "../src/filters/game-not-found.filter.js";
import { login, seedTestAuth } from "./support/auth.js";

const METRICS_TOKEN = "test-metrics-token-0123456789";

let app: INestApplication;
let token: string;

beforeAll(async () => {
  delete process.env.DATABASE_URL;
  delete process.env.REDIS_URL;
  process.env.METRICS_ENABLED = "1";
  process.env.METRICS_TOKEN = METRICS_TOKEN;

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication();
  app.useGlobalFilters(new GameNotFoundFilter());
  await app.init();

  await seedTestAuth(app);
  token = await login(app);
});

afterAll(async () => {
  delete process.env.METRICS_ENABLED;
  delete process.env.METRICS_TOKEN;
  await app.close();
});

describe("metrics endpoint", () => {
  it("requires the bearer token when METRICS_TOKEN is set", async () => {
    await request(app.getHttpServer()).get("/metrics").expect(401);
    await request(app.getHttpServer())
      .get("/metrics")
      .set("authorization", "Bearer wrong-token")
      .expect(401);
  });

  it("exports Prometheus text with route and event counters", async () => {
    await request(app.getHttpServer()).get("/health/live").expect(200);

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

    const response = await request(app.getHttpServer())
      .get("/metrics")
      .set("authorization", `Bearer ${METRICS_TOKEN}`)
      .expect(200);

    expect(response.headers["content-type"]).toContain("text/plain");
    expect(response.text).toContain(
      'olb_api_http_requests_total{method="GET",route="/health/live",status="200"}',
    );
    expect(response.text).toContain(
      'olb_api_http_requests_total{method="POST",route="/games/:id/start",status="201"}',
    );
    expect(response.text).toContain("olb_api_sse_active_streams 0");
    expect(response.text).toMatch(/olb_api_event_appends_total [1-9]\d*/);
    expect(response.text).not.toContain(METRICS_TOKEN);
  });
});
