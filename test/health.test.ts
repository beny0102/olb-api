import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import { GameNotFoundFilter } from "../src/filters/game-not-found.filter.js";
import { GameStreamService } from "../src/games/game-stream.service.js";
import { ReadinessService } from "../src/health/readiness.service.js";
import { loadConfig } from "../src/config/config.js";
import { MIGRATIONS, migrationChecksum } from "../src/store/migrations.js";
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
      reasons: ["database unreachable"],
    });
  });

  it("is not ready when a migration is missing", async () => {
    const pool = {
      query: async () => ({ rows: [{ version: "001_league_domain" }] }),
    } as unknown as pg.Pool;
    const report = await service({ pool }).check();
    expect(report.ready).toBe(false);
    expect(report.migrations).toBe(false);
    expect(report.reasons.join(" ")).toContain("migrations not applied");
  });

  it("is not ready when a ledger checksum does not match this build", async () => {
    const rows = MIGRATIONS.map((migration) => ({
      version: migration.version,
      checksum: migrationChecksum(migration.sql),
    }));
    rows[0]!.checksum = "not-the-checksum";
    const pool = {
      query: async () => ({ rows }),
    } as unknown as pg.Pool;
    const report = await service({ pool }).check();
    expect(report.ready).toBe(false);
    expect(report.reasons.join(" ")).toContain("migration checksum mismatch");
  });

  it("is ready when every ledger checksum matches", async () => {
    const pool = {
      query: async () => ({
        rows: MIGRATIONS.map((migration) => ({
          version: migration.version,
          checksum: migrationChecksum(migration.sql),
        })),
      }),
    } as unknown as pg.Pool;
    const report = await service({ pool }).check();
    expect(report.ready).toBe(true);
    expect(report.reasons).toEqual([]);
  });

  it("stays ready with degraded realtime when Redis is optional", async () => {
    const report = await service({
      stream: { kind: "redis", health: async () => false },
    }).check();
    expect(report.ready).toBe(true);
    expect(report.realtime).toBe(false);
  });

  it("is not ready when Redis is required and unhealthy", async () => {
    const required = loadConfig({
      REQUIRE_REDIS: "true",
      REDIS_URL: "redis://127.0.0.1:6379",
    });
    const store = {
      kind: "memory",
      ping: async () => undefined,
    } as EventStore;
    const stream = {
      kind: "redis",
      health: async () => false,
    } as GameStreamService;
    const report = await new ReadinessService(store, stream, required, null).check();
    expect(report.ready).toBe(false);
    expect(report.realtime).toBe(false);
  });
});
