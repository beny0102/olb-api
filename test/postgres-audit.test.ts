import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { Pool } from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import {
  SEED_ORGANIZATION_ID,
  seedLeague,
} from "../src/scripts/league-seed.js";
import { LEAGUE_STORE, type LeagueStore } from "../src/store/league.store.js";
import { PG_POOL } from "../src/store/pg.js";
import { login, seedTestAuth } from "./support/auth.js";

const enabled = Boolean(process.env.TEST_DATABASE_URL);
const schema = `olb_audit_${process.pid}`;
const PLAYER_ID = "0192f3d0-0000-7000-8000-000000000100";

describe.skipIf(!enabled)("Postgres audit log", () => {
  let app: INestApplication;
  let admin: Pool;
  let previousDatabaseUrl: string | undefined;
  let token: string;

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
    await app.init();

    await seedLeague(app.get<LeagueStore>(LEAGUE_STORE));
    await seedTestAuth(app);
    token = await login(app);
  });

  afterAll(async () => {
    await app?.close();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
  });

  it("applies 006 and persists audit entries with filtered metadata", async () => {
    await request(app.getHttpServer())
      .post(`/admin/players/${PLAYER_ID}/consent`)
      .set("authorization", `Bearer ${token}`)
      .send({ guardianName: "Madre de Ana", relationship: "mother" })
      .expect(201);

    const pool = app.get<Pool>(PG_POOL);
    const migration = await pool.query<{ version: string }>(
      `SELECT version FROM schema_migrations WHERE version = '006_audit_log'`,
    );
    expect(migration.rowCount).toBe(1);

    const { rows } = await pool.query<{
      action: string;
      organization_id: string;
      target_id: string;
      metadata: Record<string, unknown>;
    }>(
      `SELECT action, organization_id, target_id, metadata
         FROM audit_log ORDER BY occurred_at DESC, id DESC`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: "consent.grant",
      organization_id: SEED_ORGANIZATION_ID,
      target_id: PLAYER_ID,
      metadata: { playerId: PLAYER_ID, scope: "public_name" },
    });
    expect(JSON.stringify(rows[0]!.metadata)).not.toContain("Madre de Ana");

    const response = await request(app.getHttpServer())
      .get("/admin/audit-log")
      .set("authorization", `Bearer ${token}`)
      .expect(200);
    expect(response.body.entries).toHaveLength(1);
    expect(response.body.entries[0]).toMatchObject({
      action: "consent.grant",
      targetType: "player",
      targetId: PLAYER_ID,
    });
  });
});
