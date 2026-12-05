import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { randomBytes } from "node:crypto";
import { Pool } from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import { resetConfigCache } from "../src/config/config.js";
import { GameNotFoundFilter } from "../src/filters/game-not-found.filter.js";
import { PG_POOL } from "../src/store/pg.js";
import { MIGRATIONS, migrationChecksum, runMigrations } from "../src/store/migrations.js";

const enabled = Boolean(process.env.TEST_DATABASE_URL);
const schema = `olb_health_${process.pid}`;

function scopedDatabaseUrl(
  databaseUrl: string,
  targetSchema: string,
  role?: { username: string; password: string },
): string {
  const scoped = new URL(databaseUrl);
  if (role) {
    scoped.username = role.username;
    scoped.password = role.password;
  }
  scoped.searchParams.set("options", `-c search_path=${targetSchema}`);
  return scoped.toString();
}

async function bootApp(): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = moduleRef.createNestApplication();
  app.useGlobalFilters(new GameNotFoundFilter());
  await app.init();
  return app;
}

describe.skipIf(!enabled)("Postgres readiness", () => {
  let app: INestApplication;
  let admin: Pool;
  let previousDatabaseUrl: string | undefined;

  beforeAll(async () => {
    const databaseUrl = process.env.TEST_DATABASE_URL!;
    previousDatabaseUrl = process.env.DATABASE_URL;
    delete process.env.MIGRATE_ON_START;
    admin = new Pool({ connectionString: databaseUrl });
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.query(`CREATE SCHEMA "${schema}"`);

    process.env.DATABASE_URL = scopedDatabaseUrl(databaseUrl, schema);
    resetConfigCache();
    app = await bootApp();
  });

  afterAll(async () => {
    await app?.close();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
    resetConfigCache();
  });

  it("reports 503 until every migration is in the ledger", async () => {
    await request(app.getHttpServer()).get("/health/ready").expect(200);

    const pool = app.get<Pool>(PG_POOL);
    const removed = await pool.query<{ version: string; checksum: string | null }>(
      `DELETE FROM schema_migrations
       WHERE version = (SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1)
       RETURNING version, checksum`,
    );
    expect(removed.rowCount).toBe(1);

    const notReady = await request(app.getHttpServer())
      .get("/health/ready")
      .expect(503);
    expect(notReady.body).toMatchObject({
      status: "unavailable",
      reason: expect.stringContaining("migrations not applied"),
    });

    const legacy = await request(app.getHttpServer()).get("/health").expect(503);
    expect(legacy.body).toMatchObject({
      status: "unavailable",
      storage: "postgres",
    });
    expect(legacy.body.reason).toContain("migrations not applied");

    await pool.query(
      `INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)`,
      [removed.rows[0]!.version, removed.rows[0]!.checksum],
    );
    await request(app.getHttpServer()).get("/health/ready").expect(200);
  });

  it("reports 503 on a checksum mismatch", async () => {
    const pool = app.get<Pool>(PG_POOL);
    const target = MIGRATIONS[0]!;
    const original = migrationChecksum(target.sql);
    await pool.query(`UPDATE schema_migrations SET checksum = 'tampered' WHERE version = $1`, [
      target.version,
    ]);

    const notReady = await request(app.getHttpServer())
      .get("/health/ready")
      .expect(503);
    expect(notReady.body.reason).toContain("migration checksum mismatch");

    await pool.query(`UPDATE schema_migrations SET checksum = $2 WHERE version = $1`, [
      target.version,
      original,
    ]);
    await request(app.getHttpServer()).get("/health/ready").expect(200);
  });
});

describe.skipIf(!enabled)("operator-managed migrations", () => {
  const manualSchema = `olb_manual_${process.pid}`;
  let app: INestApplication;
  let admin: Pool;
  let previousDatabaseUrl: string | undefined;
  let previousMigrateOnStart: string | undefined;
  let databaseUrl: string;

  beforeAll(async () => {
    databaseUrl = process.env.TEST_DATABASE_URL!;
    previousDatabaseUrl = process.env.DATABASE_URL;
    previousMigrateOnStart = process.env.MIGRATE_ON_START;
    admin = new Pool({ connectionString: databaseUrl });
    await admin.query(`DROP SCHEMA IF EXISTS "${manualSchema}" CASCADE`);
    await admin.query(`CREATE SCHEMA "${manualSchema}"`);

    process.env.DATABASE_URL = scopedDatabaseUrl(databaseUrl, manualSchema);
    process.env.MIGRATE_ON_START = "false";
    resetConfigCache();
    app = await bootApp();
  });

  afterAll(async () => {
    await app?.close();
    await admin.query(`DROP SCHEMA IF EXISTS "${manualSchema}" CASCADE`);
    await admin.end();
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
    if (previousMigrateOnStart === undefined) delete process.env.MIGRATE_ON_START;
    else process.env.MIGRATE_ON_START = previousMigrateOnStart;
    resetConfigCache();
  });

  it("runs no DDL at startup and answers 503 until the operator migrates", async () => {
    const before = await admin.query<{ count: number }>(
      `SELECT count(*)::int AS count
         FROM information_schema.tables
        WHERE table_schema = $1 AND table_name = 'schema_migrations'`,
      [manualSchema],
    );
    expect(before.rows[0]!.count).toBe(0);

    const notReady = await request(app.getHttpServer())
      .get("/health/ready")
      .expect(503);
    expect(notReady.body).toMatchObject({
      status: "unavailable",
      reason: expect.stringContaining("migration ledger unreadable"),
    });

    const migrationPool = new Pool({
      connectionString: scopedDatabaseUrl(databaseUrl, manualSchema),
    });
    try {
      const applied = await runMigrations(migrationPool);
      expect(applied.length).toBeGreaterThan(0);
    } finally {
      await migrationPool.end();
    }

    await request(app.getHttpServer()).get("/health/ready").expect(200);
  });
});

describe.skipIf(!enabled)("no-DDL runtime role", () => {
  const restrictedSchema = `olb_restricted_${process.pid}`;
  const roleName = `olb_rt_${process.pid}_${randomBytes(4).toString("hex")}`;
  const rolePassword = randomBytes(24).toString("hex");
  let app: INestApplication;
  let admin: Pool;
  let previousDatabaseUrl: string | undefined;
  let previousMigrateOnStart: string | undefined;
  let databaseUrl: string;

  function quoteIdentifier(value: string): string {
    return `"${value.replaceAll('"', '""')}"`;
  }

  beforeAll(async () => {
    databaseUrl = process.env.TEST_DATABASE_URL!;
    previousDatabaseUrl = process.env.DATABASE_URL;
    previousMigrateOnStart = process.env.MIGRATE_ON_START;
    admin = new Pool({ connectionString: databaseUrl });
    await admin.query(`DROP SCHEMA IF EXISTS "${restrictedSchema}" CASCADE`);
    await admin.query(`CREATE SCHEMA "${restrictedSchema}"`);

    const migrationPool = new Pool({
      connectionString: scopedDatabaseUrl(databaseUrl, restrictedSchema),
    });
    try {
      await runMigrations(migrationPool);
    } finally {
      await migrationPool.end();
    }

    await admin.query(
      `CREATE ROLE ${quoteIdentifier(roleName)} LOGIN PASSWORD '${rolePassword}'`,
    );
    await admin.query(
      `GRANT USAGE ON SCHEMA ${quoteIdentifier(restrictedSchema)} TO ${quoteIdentifier(roleName)}`,
    );
    await admin.query(
      `GRANT SELECT ON ${quoteIdentifier(restrictedSchema)}.schema_migrations,
                       ${quoteIdentifier(restrictedSchema)}.users
         TO ${quoteIdentifier(roleName)}`,
    );
    await admin.query(
      `GRANT SELECT, INSERT ON ${quoteIdentifier(restrictedSchema)}.events,
                                ${quoteIdentifier(restrictedSchema)}.audit_log
         TO ${quoteIdentifier(roleName)}`,
    );

    process.env.DATABASE_URL = scopedDatabaseUrl(databaseUrl, restrictedSchema, {
      username: roleName,
      password: rolePassword,
    });
    process.env.MIGRATE_ON_START = "false";
    resetConfigCache();
    app = await bootApp();
  });

  afterAll(async () => {
    await app?.close();
    await admin.query(`DROP SCHEMA IF EXISTS "${restrictedSchema}" CASCADE`);
    await admin.query(`DROP ROLE IF EXISTS ${quoteIdentifier(roleName)}`);
    await admin.end();
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
    if (previousMigrateOnStart === undefined) delete process.env.MIGRATE_ON_START;
    else process.env.MIGRATE_ON_START = previousMigrateOnStart;
    resetConfigCache();
  });

  it("boots and reports ready with no DDL rights", async () => {
    const canCreate = await admin.query<{ allowed: boolean }>(
      `SELECT has_schema_privilege($1, $2, 'CREATE') AS allowed`,
      [roleName, restrictedSchema],
    );
    expect(canCreate.rows[0]!.allowed).toBe(false);

    const restricted = new Pool({
      connectionString: scopedDatabaseUrl(databaseUrl, restrictedSchema, {
        username: roleName,
        password: rolePassword,
      }),
    });
    try {
      await expect(
        restricted.query(`CREATE TABLE ddl_probe (id int)`),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await restricted.end();
    }

    const ready = await request(app.getHttpServer()).get("/health/ready").expect(200);
    expect(ready.body).toEqual({ status: "ok" });
  });
});
