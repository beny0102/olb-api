import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { Pool } from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import { GameNotFoundFilter } from "../src/filters/game-not-found.filter.js";
import { PG_POOL } from "../src/store/pg.js";

const enabled = Boolean(process.env.TEST_DATABASE_URL);
const schema = `olb_health_${process.pid}`;

describe.skipIf(!enabled)("Postgres readiness", () => {
  let app: INestApplication;
  let admin: Pool;
  let previousDatabaseUrl: string | undefined;

  beforeAll(async () => {
    const databaseUrl = process.env.TEST_DATABASE_URL!;
    previousDatabaseUrl = process.env.DATABASE_URL;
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
  });

  afterAll(async () => {
    await app?.close();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
  });

  it("reports 503 until every migration is in the ledger", async () => {
    await request(app.getHttpServer()).get("/health/ready").expect(200);

    const pool = app.get<Pool>(PG_POOL);
    const removed = await pool.query<{ version: string }>(
      `DELETE FROM schema_migrations
       WHERE version = (SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1)
       RETURNING version`,
    );
    expect(removed.rowCount).toBe(1);

    const notReady = await request(app.getHttpServer())
      .get("/health/ready")
      .expect(503);
    expect(notReady.body).toEqual({ status: "unavailable" });

    const legacy = await request(app.getHttpServer()).get("/health").expect(503);
    expect(legacy.body).toMatchObject({
      status: "unavailable",
      storage: "postgres",
    });

    await pool.query(`INSERT INTO schema_migrations (version) VALUES ($1)`, [
      removed.rows[0]!.version,
    ]);
    await request(app.getHttpServer()).get("/health/ready").expect(200);
  });
});
