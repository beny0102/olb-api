import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import { GameNotFoundFilter } from "../src/filters/game-not-found.filter.js";
import { GameStreamService } from "../src/games/game-stream.service.js";
import { ReadinessService } from "../src/health/readiness.service.js";
import { loadConfig } from "../src/config/config.js";
import type { EventStore } from "../src/store/store.js";
import type pg from "pg";

let app: INestApplication;

beforeAll(async () => {
  delete process.env.DATABASE_URL;
  delete process.env.REDIS_URL;

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication();
  app.useGlobalFilters(new GameNotFoundFilter());
  await app.init();
});

afterAll(async () => {
  await app.close();
});

describe("health probes", () => {
  it("answers liveness without touching dependencies", async () => {
    const response = await request(app.getHttpServer())
      .get("/health/live")
      .expect(200);
    expect(response.body).toEqual({ status: "ok" });
  });

  it("answers readiness with the minimal payload", async () => {
    const response = await request(app.getHttpServer())
      .get("/health/ready")
      .expect(200);
    expect(response.body).toEqual({ status: "ok" });
  });

  it("keeps the legacy health payload and status", async () => {
    const response = await request(app.getHttpServer()).get("/health").expect(200);
    expect(response.body).toMatchObject({
      status: "ok",
      contract: "olb.event/1",
      storage: "memory",
      realtime: {
        mode: "memory",
        connected: true,
        sse: { active: 0 },
      },
    });
    expect(typeof response.body.time).toBe("string");
  });
});

describe("readiness details", () => {
  const config = loadConfig({});

  function service(options: {
    store?: Partial<EventStore>;
    stream?: Partial<GameStreamService>;
    pool?: Partial<pg.Pool> | null;
  }): ReadinessService {
    const store = {
      kind: "memory",
      ping: async () => undefined,
      ...options.store,
    } as EventStore;
    const stream = {
      kind: "memory",
      health: async () => true,
      ...options.stream,
    } as GameStreamService;
    return new ReadinessService(
      store,
      stream,
      config,
      (options.pool ?? null) as pg.Pool | null,
    );
  }

  it("is not ready when the database ping fails", async () => {
    const report = await service({
      store: {
        ping: async () => {
          throw new Error("database down");
        },
      },
    }).check();
    expect(report).toEqual({
      ready: false,
      database: false,
      migrations: false,
      realtime: true,
    });
  });

  it("is not ready when a migration is missing", async () => {
    const pool = {
      query: async () => ({ rows: [{ version: "001_league_domain" }] }),
    } as unknown as pg.Pool;
    const report = await service({ pool }).check();
    expect(report.ready).toBe(false);
    expect(report.migrations).toBe(false);
  });

  it("is not ready when Redis realtime is configured but unhealthy", async () => {
    const report = await service({
      stream: { kind: "redis", health: async () => false },
    }).check();
    expect(report.ready).toBe(false);
    expect(report.realtime).toBe(false);
  });
});
