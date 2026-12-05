import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { Pool } from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import { GameNotFoundFilter } from "../src/filters/game-not-found.filter.js";
import { PG_POOL } from "../src/store/pg.js";

const enabled = Boolean(process.env.TEST_DATABASE_URL);
const schema = `olb_setup_race_${process.pid}`;
const SETUP_TOKEN = "postgres-setup-race-token-0123456789";

describe.skipIf(!enabled)("Postgres setup across replicas", () => {
  let admin: Pool;
  let first: INestApplication;
  let second: INestApplication;
  let firstPool: Pool;
  let secondPool: Pool;
  let previousDatabaseUrl: string | undefined;
  let previousSetupToken: string | undefined;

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

    first = await createApp();
    second = await createApp();
    firstPool = first.get<Pool>(PG_POOL);
    secondPool = second.get<Pool>(PG_POOL);
  });

  afterAll(async () => {
    await first?.close();
    await second?.close();
    await firstPool?.end();
    await secondPool?.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
    if (previousSetupToken === undefined) delete process.env.SETUP_TOKEN;
    else process.env.SETUP_TOKEN = previousSetupToken;
  });

  async function createApp(): Promise<INestApplication> {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    const app = moduleRef.createNestApplication();
    app.useGlobalFilters(new GameNotFoundFilter());
    await app.init();
    return app;
  }

  function setup(app: INestApplication, slug: string) {
    return request(app.getHttpServer()).post("/setup").send({
      token: SETUP_TOKEN,
      organization: { name: slug, slug },
      admin: {
        name: `Admin ${slug}`,
        email: `${slug}@liga-race.olb`,
        password: "replica-admin-password-1",
      },
    });
  }

  it("lets exactly one replica create the first admin", async () => {
    const [left, right] = await Promise.all([
      setup(first, "liga-race-a"),
      setup(second, "liga-race-b"),
    ]);
    const statuses = [left.status, right.status].sort((a, b) => a - b);
    expect(statuses).toEqual([201, 409]);

    const counts = await admin.query<{ users: string; organizations: string }>(
      `SELECT
         (SELECT count(*) FROM "${schema}".users) AS users,
         (SELECT count(*) FROM "${schema}".organizations) AS organizations`,
    );
    expect(counts.rows[0]).toEqual({ users: "1", organizations: "1" });

    const status = await request(first.getHttpServer()).get("/setup/status").expect(200);
    expect(status.body).toEqual({ required: false });
  });
});
