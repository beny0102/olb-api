import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { Pool } from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import { SEED_AUTH_EMAILS, seedAuth } from "../src/auth/auth-seed.js";
import { AUTH_STORE, type AuthStore } from "../src/auth/auth.store.js";
import { hashPassword } from "../src/auth/passwords.js";
import { GameNotFoundFilter } from "../src/filters/game-not-found.filter.js";
import {
  SEED_COMPETITION_IDS,
  SEED_ORGANIZATION_ID,
  seedLeague,
} from "../src/scripts/league-seed.js";
import { LEAGUE_STORE, type LeagueStore } from "../src/store/league.store.js";
import { PG_POOL } from "../src/store/pg.js";
import { TEST_SEED_PASSWORDS } from "./support/auth.js";

const enabled = Boolean(process.env.TEST_DATABASE_URL);
const schema = `olb_auth_orgs_${process.pid}`;
const SECOND_ORGANIZATION_ID = "0192f3d0-0000-7010-8000-000000000001";
const SECOND_ORGANIZATION_NAME = "Liga del Sur";
const SECOND_SEASON_ID = "0192f3d0-0000-7010-8000-000000000002";
const SECOND_TEAM_ID = "0192f3d0-0000-7010-8000-000000000003";
const SECOND_TEAM_SEASON_ID = "0192f3d0-0000-7010-8000-000000000004";
const SCOPED_USER_ID = "0192f3d0-0000-7010-8000-000000000005";
const SCOPED_EMAIL = "scoped@liga-metropolitana.olb";
const SCOPED_PASSWORD = "olb-test-scoped-scoring";
const VIEWER_USER_ID = "0192f3d0-0000-7010-8000-000000000006";
const VIEWER_EMAIL = "viewer@liga-metropolitana.olb";
const VIEWER_PASSWORD = "olb-test-org-viewer";
const CREATED_AT = "2026-01-01T00:00:00.000Z";

describe.skipIf(!enabled)("Postgres auth scoring organizations", () => {
  let app: INestApplication;
  let admin: Pool;
  let pool: Pool;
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
    pool = app.get<Pool>(PG_POOL);

    const league = app.get<LeagueStore>(LEAGUE_STORE);
    await seedLeague(league);
    await league.upsertOrganization({
      id: SECOND_ORGANIZATION_ID,
      name: SECOND_ORGANIZATION_NAME,
      slug: "liga-del-sur",
      createdAt: CREATED_AT,
    });
    await league.upsertSeason({
      id: SECOND_SEASON_ID,
      organizationId: SECOND_ORGANIZATION_ID,
      name: "2026",
      year: 2026,
      status: "active",
      startsOn: null,
      endsOn: null,
    });
    await league.upsertTeam({
      id: SECOND_TEAM_ID,
      organizationId: SECOND_ORGANIZATION_ID,
      name: "Halcones del Sur",
      slug: "halcones-del-sur",
      abbreviation: "HDS",
      createdAt: CREATED_AT,
    });
    await league.upsertTeamSeason({
      id: SECOND_TEAM_SEASON_ID,
      teamId: SECOND_TEAM_ID,
      seasonId: SECOND_SEASON_ID,
      competitionId: null,
      name: "Halcones del Sur",
      abbreviation: "HDS",
    });

    const authStore = app.get<AuthStore>(AUTH_STORE);
    await seedAuth(authStore, TEST_SEED_PASSWORDS);
    await authStore.createUser({
      id: SCOPED_USER_ID,
      email: SCOPED_EMAIL,
      name: "Rol de Anotación Multi Liga",
      passwordHash: await hashPassword(SCOPED_PASSWORD),
      status: "active",
      createdAt: CREATED_AT,
    });
    await authStore.upsertMembership({
      id: "0192f3d0-0000-7010-8000-000000000007",
      userId: SCOPED_USER_ID,
      scopeType: "competition",
      scopeId: SEED_COMPETITION_IDS[0],
      role: "scorer",
      createdAt: CREATED_AT,
    });
    await authStore.upsertMembership({
      id: "0192f3d0-0000-7010-8000-000000000008",
      userId: SCOPED_USER_ID,
      scopeType: "team_season",
      scopeId: SECOND_TEAM_SEASON_ID,
      role: "scorer",
      createdAt: CREATED_AT,
    });
    await authStore.createUser({
      id: VIEWER_USER_ID,
      email: VIEWER_EMAIL,
      name: "Consulta Liga Metropolitana",
      passwordHash: await hashPassword(VIEWER_PASSWORD),
      status: "active",
      createdAt: CREATED_AT,
    });
    await authStore.upsertMembership({
      id: "0192f3d0-0000-7010-8000-000000000009",
      userId: VIEWER_USER_ID,
      scopeType: "organization",
      scopeId: SEED_ORGANIZATION_ID,
      role: "viewer",
      createdAt: CREATED_AT,
    });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
  });

  async function scoringOrganizationsFor(email: string, password: string) {
    const loggedIn = await request(app.getHttpServer())
      .post("/auth/login")
      .send({ email, password })
      .expect(200);
    const response = await request(app.getHttpServer())
      .get("/auth/me")
      .set("authorization", `Bearer ${loggedIn.body.token}`)
      .expect(200);
    return response.body.scoringOrganizations;
  }

  it("resolves competition and team-season scoring roles to both organizations", async () => {
    const organizations = await scoringOrganizationsFor(SCOPED_EMAIL, SCOPED_PASSWORD);

    expect(organizations).toEqual([
      { id: SEED_ORGANIZATION_ID, name: "Liga Metropolitana" },
      { id: SECOND_ORGANIZATION_ID, name: SECOND_ORGANIZATION_NAME },
    ]);
  });

  it("returns the organization of an org_admin", async () => {
    const organizations = await scoringOrganizationsFor(
      SEED_AUTH_EMAILS[0],
      TEST_SEED_PASSWORDS.admin,
    );

    expect(organizations).toEqual([
      { id: SEED_ORGANIZATION_ID, name: "Liga Metropolitana" },
    ]);
  });

  it("returns none for a verifier and for an organization viewer", async () => {
    expect(
      await scoringOrganizationsFor(SEED_AUTH_EMAILS[3], TEST_SEED_PASSWORDS.verifier),
    ).toEqual([]);
    expect(await scoringOrganizationsFor(VIEWER_EMAIL, VIEWER_PASSWORD)).toEqual([]);
  });
});
