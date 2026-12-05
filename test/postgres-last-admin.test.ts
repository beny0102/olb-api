import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { Pool } from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import { GameNotFoundFilter } from "../src/filters/game-not-found.filter.js";
import { PG_POOL } from "../src/store/pg.js";

const enabled = Boolean(process.env.TEST_DATABASE_URL);
const schema = `olb_last_admin_${process.pid}`;
const SETUP_TOKEN = "last-admin-setup-token-0123456789";
const ADMIN_A = "last-admin-a@liga-postgres.olb";
const ADMIN_B = "last-admin-b@liga-postgres.olb";
const PASSWORD_A = "last-admin-password-a";
const PASSWORD_B = "last-admin-password-b";

describe.skipIf(!enabled)("last active org_admin", () => {
  let app: INestApplication;
  let admin: Pool;
  let pool: Pool;
  let holder: Pool;
  let previousDatabaseUrl: string | undefined;
  let previousSetupToken: string | undefined;
  let organizationId: string;
  let tokenA: string;
  let tokenB: string;
  let userIdA: string;
  let userIdB: string;
  let membershipA: string;
  let membershipB: string;

  beforeAll(async () => {
    const databaseUrl = process.env.TEST_DATABASE_URL!;
    previousDatabaseUrl = process.env.DATABASE_URL;
    previousSetupToken = process.env.SETUP_TOKEN;

    admin = new Pool({ connectionString: databaseUrl });
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.query(`CREATE SCHEMA "${schema}"`);

    const scoped = new URL(databaseUrl);
    scoped.searchParams.set("options", `-c search_path=${schema}`);
    process.env.DATABASE_URL = scoped.toString();
    process.env.SETUP_TOKEN = SETUP_TOKEN;

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalFilters(new GameNotFoundFilter());
    await app.init();
    pool = app.get<Pool>(PG_POOL);

    const setup = await request(app.getHttpServer())
      .post("/setup")
      .send({
        token: SETUP_TOKEN,
        organization: { name: "Liga Last Admin", slug: "liga-last-admin" },
        admin: { name: "Admin A", email: ADMIN_A, password: PASSWORD_A },
      })
      .expect(201);
    organizationId = setup.body.organization.id as string;

    const loginA = await request(app.getHttpServer())
      .post("/auth/login")
      .send({ email: ADMIN_A, password: PASSWORD_A })
      .expect(200);
    tokenA = loginA.body.token as string;
    userIdA = loginA.body.user.id as string;

    const createdB = await request(app.getHttpServer())
      .post("/admin/users")
      .set("authorization", `Bearer ${tokenA}`)
      .send({
        email: ADMIN_B,
        name: "Admin B",
        password: PASSWORD_B,
        memberships: [
          { scopeType: "organization", scopeId: organizationId, role: "org_admin" },
        ],
      })
      .expect(201);
    userIdB = createdB.body.user.id as string;

    const loginB = await request(app.getHttpServer())
      .post("/auth/login")
      .send({ email: ADMIN_B, password: PASSWORD_B })
      .expect(200);
    tokenB = loginB.body.token as string;

    const membershipsA = await request(app.getHttpServer())
      .get(`/admin/memberships?userId=${userIdA}`)
      .set("authorization", `Bearer ${tokenA}`)
      .expect(200);
    membershipA = (membershipsA.body as Array<Record<string, unknown>>).find(
      (row) =>
        row.scopeType === "organization" &&
        row.scopeId === organizationId &&
        row.role === "org_admin",
    )!.id as string;

    const membershipsB = await request(app.getHttpServer())
      .get(`/admin/memberships?userId=${userIdB}`)
      .set("authorization", `Bearer ${tokenA}`)
      .expect(200);
    membershipB = (membershipsB.body as Array<Record<string, unknown>>).find(
      (row) =>
        row.scopeType === "organization" &&
        row.scopeId === organizationId &&
        row.role === "org_admin",
    )!.id as string;

    holder = new Pool({ connectionString: process.env.DATABASE_URL });
  });

  afterAll(async () => {
    await app?.close();
    await holder?.end();
    await pool?.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
    if (previousSetupToken === undefined) delete process.env.SETUP_TOKEN;
    else process.env.SETUP_TOKEN = previousSetupToken;
  });

  it("serialises A removing B and B removing A", async () => {
    const lock = await holder.connect();
    try {
      await lock.query("BEGIN");
      await lock.query(
        `SELECT id FROM memberships
          WHERE scope_type = 'organization' AND scope_id = $1 AND role = 'org_admin'
            FOR UPDATE`,
        [organizationId],
      );

      const removingB = request(app.getHttpServer())
        .delete(`/admin/memberships/${membershipB}`)
        .set("authorization", `Bearer ${tokenA}`);
      const removingA = request(app.getHttpServer())
        .delete(`/admin/memberships/${membershipA}`)
        .set("authorization", `Bearer ${tokenB}`);

      // Both requests pass auth and wait on the same membership rows.
      const pending = Promise.all([removingB, removingA]);
      await new Promise((resolve) => setTimeout(resolve, 300));
      await lock.query("COMMIT");

      const results = await pending;
      const statuses = results.map((result) => result.status).sort();
      expect(statuses).toEqual([200, 409]);
    } finally {
      await lock.query("ROLLBACK").catch(() => undefined);
      lock.release();
    }

    const { rows } = await admin.query<{ count: number }>(
      `SELECT count(*)::int AS count
         FROM "${schema}".memberships m
         JOIN "${schema}".users u ON u.id = m.user_id
        WHERE m.scope_type = 'organization' AND m.scope_id = $1
          AND m.role = 'org_admin' AND u.status = 'active'`,
      [organizationId],
    );
    expect(rows[0]?.count).toBe(1);
  });
});
