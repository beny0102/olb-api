import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { Pool } from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import { GameNotFoundFilter } from "../src/filters/game-not-found.filter.js";
import { PG_POOL } from "../src/store/pg.js";

const enabled = Boolean(process.env.TEST_DATABASE_URL);
const schema = `olb_uow_${process.pid}`;
const SETUP_TOKEN = "postgres-uow-token-0123456789";
const ADMIN_EMAIL = "atomic-admin@liga-postgres.olb";
const ADMIN_PASSWORD = "postgres-admin-1";

describe.skipIf(!enabled)("Postgres unit of work for setup and users", () => {
  let app: INestApplication;
  let admin: Pool;
  let pool: Pool;
  let previousDatabaseUrl: string | undefined;
  let previousSetupToken: string | undefined;
  let organizationId: string;
  let token: string;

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
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
    if (previousSetupToken === undefined) delete process.env.SETUP_TOKEN;
    else process.env.SETUP_TOKEN = previousSetupToken;
  });

  function post(path: string, body: unknown) {
    return request(app.getHttpServer())
      .post(path)
      .set("authorization", `Bearer ${token}`)
      .send(body);
  }

  it("rolls back the setup organization when the admin insert fails", async () => {
    await pool.query(`
      CREATE FUNCTION fail_setup_user() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'simulated user failure';
      END;
      $$ LANGUAGE plpgsql
    `);
    await pool.query(`
      CREATE TRIGGER fail_setup_user BEFORE INSERT ON users
      FOR EACH ROW WHEN (NEW.email = '${ADMIN_EMAIL}')
      EXECUTE FUNCTION fail_setup_user()
    `);

    await request(app.getHttpServer())
      .post("/setup")
      .send({
        token: SETUP_TOKEN,
        organization: { name: "Atomic League", slug: "atomic-league" },
        admin: { name: "Atomic Admin", email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
      })
      .expect(500);

    const users = await pool.query("SELECT count(*)::int AS count FROM users");
    const organizations = await pool.query(
      "SELECT count(*)::int AS count FROM organizations",
    );
    expect(users.rows[0].count).toBe(0);
    expect(organizations.rows[0].count).toBe(0);

    await pool.query("DROP TRIGGER fail_setup_user ON users");
    await pool.query("DROP FUNCTION fail_setup_user()");
  });

  it("commits the organization, admin and membership together", async () => {
    const created = await request(app.getHttpServer())
      .post("/setup")
      .send({
        token: SETUP_TOKEN,
        organization: { name: "Atomic League", slug: "atomic-league" },
        admin: { name: "Atomic Admin", email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
      })
      .expect(201);

    organizationId = created.body.organization.id as string;
    const login = await request(app.getHttpServer())
      .post("/auth/login")
      .send({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD })
      .expect(200);
    token = login.body.token as string;

    const rows = await pool.query(
      `SELECT
         (SELECT count(*)::int FROM organizations) AS organizations,
         (SELECT count(*)::int FROM users) AS users,
         (SELECT count(*)::int FROM memberships WHERE scope_id = $1) AS memberships`,
      [organizationId],
    );
    expect(rows.rows[0]).toEqual({ organizations: 1, users: 1, memberships: 1 });
  });

  it("rolls back a user when a membership write fails", async () => {
    await pool.query(`
      CREATE FUNCTION fail_membership() RETURNS trigger AS $$
      BEGIN
        IF NEW.role = 'viewer' THEN
          RAISE EXCEPTION 'simulated membership failure';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql
    `);
    await pool.query(`
      CREATE TRIGGER fail_membership BEFORE INSERT ON memberships
      FOR EACH ROW EXECUTE FUNCTION fail_membership()
    `);

    const email = "orphan-check@liga-postgres.olb";
    await post("/admin/users", {
      email,
      name: "Orphan Check",
      password: "orphan-password-1",
      memberships: [
        { scopeType: "organization", scopeId: organizationId, role: "viewer" },
      ],
    }).expect(500);

    const users = await pool.query("SELECT count(*)::int AS count FROM users WHERE email = $1", [
      email,
    ]);
    expect(users.rows[0].count).toBe(0);

    await pool.query("DROP TRIGGER fail_membership ON memberships");
    await pool.query("DROP FUNCTION fail_membership()");

    await post("/admin/users", {
      email,
      name: "Orphan Check",
      password: "orphan-password-1",
      memberships: [
        { scopeType: "organization", scopeId: organizationId, role: "viewer" },
      ],
    }).expect(201);
  });
});
