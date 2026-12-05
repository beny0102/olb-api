import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { randomBytes, scryptSync } from "node:crypto";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AppModule } from "../src/app.module.js";
import { seedAuth, SEED_AUTH_EMAILS } from "../src/auth/auth-seed.js";
import { AuthService, hashToken } from "../src/auth/auth.service.js";
import { AUTH_STORE, type AuthStore } from "../src/auth/auth.store.js";
import { MemoryAuthStore } from "../src/auth/memory-auth.store.js";
import { hashPassword } from "../src/auth/passwords.js";
import { loadConfig } from "../src/config/config.js";
import { GameNotFoundFilter } from "../src/filters/game-not-found.filter.js";
import {
  SEED_COMPETITION_IDS,
  SEED_ORGANIZATION_ID,
  seedLeague,
} from "../src/scripts/league-seed.js";
import { LEAGUE_STORE, type LeagueStore } from "../src/store/league.store.js";
import { TEST_SEED_PASSWORDS, VERIFIER_EMAIL, VERIFIER_PASSWORD } from "./support/auth.js";

const ADMIN_EMAIL = SEED_AUTH_EMAILS[0];
const ADMIN_PASSWORD = TEST_SEED_PASSWORDS.admin;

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
const ORG_ADMIN_USER_ID = "0192f3d0-0000-7010-8000-000000000010";
const ORG_ADMIN_EMAIL = "org-admin@liga-metropolitana.olb";
const ORG_ADMIN_PASSWORD = "olb-test-org-admin";
const CREATED_AT = "2026-01-01T00:00:00.000Z";

let app: INestApplication;
let authStore: AuthStore;

beforeAll(async () => {
  delete process.env.DATABASE_URL;

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication();
  app.useGlobalFilters(new GameNotFoundFilter());
  await app.init();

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

  authStore = app.get<AuthStore>(AUTH_STORE);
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
  await authStore.createUser({
    id: ORG_ADMIN_USER_ID,
    email: ORG_ADMIN_EMAIL,
    name: "Administración de Prueba",
    passwordHash: await hashPassword(ORG_ADMIN_PASSWORD),
    status: "active",
    createdAt: CREATED_AT,
  });
  await authStore.upsertMembership({
    id: "0192f3d0-0000-7010-8000-000000000011",
    userId: ORG_ADMIN_USER_ID,
    scopeType: "organization",
    scopeId: SEED_ORGANIZATION_ID,
    role: "org_admin",
    createdAt: CREATED_AT,
  });
});

afterAll(async () => {
  await app.close();
});

function login(email = ADMIN_EMAIL, password = ADMIN_PASSWORD) {
  return request(app.getHttpServer()).post("/auth/login").send({ email, password });
}

async function meFor(email: string, password: string) {
  const loggedIn = await login(email, password).expect(200);
  const response = await request(app.getHttpServer())
    .get("/auth/me")
    .set("authorization", `Bearer ${loggedIn.body.token}`)
    .expect(200);
  return response.body;
}

describe("auth login", () => {
  it("logs in a seeded user and returns a token without the password hash", async () => {
    const response = await login(`  ${ADMIN_EMAIL.toUpperCase()}  `).expect(200);

    expect(response.body.token).toEqual(expect.any(String));
    expect(response.body.token.length).toBeGreaterThan(20);
    expect(response.body.user).toMatchObject({
      email: ADMIN_EMAIL,
      name: "Administración Liga Metropolitana",
      status: "active",
    });
    expect(response.body.user).not.toHaveProperty("passwordHash");
    expect(JSON.stringify(response.body)).not.toContain("passwordHash");
    expect(response.body.memberships).toEqual([
      expect.objectContaining({ role: "org_admin", scopeType: "organization" }),
    ]);
  });

  it("stores only a scrypt hash and a hashed session token", async () => {
    const user = await authStore.getUserByEmail(ADMIN_EMAIL);
    expect(user?.passwordHash).toMatch(
      /^scrypt\$N=131072,r=8,p=1\$[0-9a-f]{32}\$[0-9a-f]{128}$/,
    );
    expect(user?.passwordHash).not.toContain(ADMIN_PASSWORD);

    const response = await login().expect(200);
    const session = await authStore.getSessionByTokenHash(hashToken(response.body.token));
    expect(session).not.toBeNull();
    expect(session?.tokenHash).not.toBe(response.body.token);
  });

  it("rejects a bad password and an unknown email with the same 401", async () => {
    const badPassword = await login(ADMIN_EMAIL, "wrong-password").expect(401);
    expect(badPassword.body.message).toBe("invalid credentials");

    const unknown = await login("nobody@liga-metropolitana.olb", ADMIN_PASSWORD).expect(401);
    expect(unknown.body.message).toBe("invalid credentials");
  });

  it("rejects a disabled user with the same 401", async () => {
    await authStore.upsertUser({
      id: "0192f3d0-0000-7000-8002-000000008888",
      email: "disabled@liga-metropolitana.olb",
      name: "Disabled",
      passwordHash: await hashPassword("olb-demo-disabled"),
      status: "disabled",
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    const response = await login("disabled@liga-metropolitana.olb", "olb-demo-disabled").expect(
      401,
    );
    expect(response.body.message).toBe("invalid credentials");
  });

  it("rejects an invalid body with 400", async () => {
    await request(app.getHttpServer())
      .post("/auth/login")
      .send({ email: ADMIN_EMAIL })
      .expect(400);
  });

  it("still logs in a password that predates the policy", async () => {
    const email = "legacy@liga-metropolitana.olb";
    await authStore.createUser({
      id: "0192f3d0-0000-7000-8002-000000000099",
      email,
      name: "Legacy User",
      passwordHash: await hashPassword("old-short"),
      status: "active",
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    await login(email, "old-short").expect(200);
  });

  it("verifies a hash without stored parameters and upgrades it on login", async () => {
    const email = "legacy-format@liga-metropolitana.olb";
    const password = "legacy-format-password-1";
    const salt = randomBytes(16);
    const legacy =
      `scrypt$${salt.toString("hex")}` +
      `$${scryptSync(password, salt, 64).toString("hex")}`;
    const created = await authStore.createUser({
      id: "0192f3d0-0000-7000-8002-000000000098",
      email,
      name: "Legacy Format",
      passwordHash: legacy,
      status: "active",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    expect(created.passwordHash).toBe(legacy);

    await login(email, password).expect(200);

    const upgraded = await authStore.getUserByEmail(email);
    expect(upgraded?.passwordHash).toMatch(
      /^scrypt\$N=131072,r=8,p=1\$[0-9a-f]{32}\$[0-9a-f]{128}$/,
    );
    await login(email, password).expect(200);
  });

  it("spends a verification on an unknown email instead of answering early", async () => {
    const started = performance.now();
    await login("nobody-timing@liga-metropolitana.olb", ADMIN_PASSWORD).expect(401);
    // A skipped verification answers in a few milliseconds; scrypt at the
    // current cost takes an order of magnitude longer even on a busy host.
    expect(performance.now() - started).toBeGreaterThan(50);
  });

  it("answers 429 after five failed attempts for one identity", async () => {
    const email = "blocked@liga-metropolitana.olb";
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await login(email, "wrong-password").expect(401);
    }

    const blocked = await login(email, "wrong-password").expect(429);
    expect(blocked.body).toMatchObject({
      statusCode: 429,
      code: "rate_limited",
      message: "too many login attempts",
    });
    expect(blocked.body.retryAfterSeconds).toBeGreaterThan(0);
  });
});

describe("guarded auth endpoints", () => {
  it("returns the current user and memberships", async () => {
    const loggedIn = await login().expect(200);
    const response = await request(app.getHttpServer())
      .get("/auth/me")
      .set("authorization", `Bearer ${loggedIn.body.token}`)
      .expect(200);

    expect(response.body.user).toMatchObject({ email: ADMIN_EMAIL });
    expect(response.body.user).not.toHaveProperty("passwordHash");
    expect(response.body.memberships).toHaveLength(1);
  });

  it("answers 401 without a token or with an invalid token", async () => {
    await request(app.getHttpServer()).get("/auth/me").expect(401);
    await request(app.getHttpServer())
      .get("/auth/me")
      .set("authorization", "Bearer not-a-real-token")
      .expect(401);
    await request(app.getHttpServer())
      .get("/auth/me")
      .set("authorization", "Basic abc")
      .expect(401);
  });

  it("answers 401 for an expired session", async () => {
    const user = await authStore.getUserByEmail(ADMIN_EMAIL);
    expect(user).not.toBeNull();

    const token = "expired-demo-token";
    await authStore.createSession({
      id: "0192f3d0-0000-7000-8002-000000009999",
      userId: user!.id,
      tokenHash: hashToken(token),
      createdAt: "2026-01-01T00:00:00.000Z",
      expiresAt: "2026-01-02T00:00:00.000Z",
      revokedAt: null,
    });

    await request(app.getHttpServer())
      .get("/auth/me")
      .set("authorization", `Bearer ${token}`)
      .expect(401);
  });

  it("logs out idempotently and invalidates the token", async () => {
    const loggedIn = await login().expect(200);
    const token = loggedIn.body.token as string;

    await request(app.getHttpServer())
      .post("/auth/logout")
      .set("authorization", `Bearer ${token}`)
      .expect(200);

    await request(app.getHttpServer())
      .get("/auth/me")
      .set("authorization", `Bearer ${token}`)
      .expect(401);

    // A replay of the same logout is a no-op, not a 401.
    await request(app.getHttpServer())
      .post("/auth/logout")
      .set("authorization", `Bearer ${token}`)
      .expect(200);

    await request(app.getHttpServer()).post("/auth/logout").expect(401);
  });

  it("creates missing seed rows without resetting an existing identity", async () => {
    const admin = await authStore.getUserByEmail(ADMIN_EMAIL);
    expect(admin).not.toBeNull();
    const rotatedHash = await hashPassword("rotated-admin-password-1");
    await authStore.setPasswordHash(admin!.id, rotatedHash);
    const membershipsBefore = await authStore.listMemberships(admin!.id);

    await seedAuth(authStore, {
      ...TEST_SEED_PASSWORDS,
      admin: "another-admin-password-1",
    });

    const after = await authStore.getUserByEmail(ADMIN_EMAIL);
    expect(after?.passwordHash).toBe(rotatedHash);
    expect(await authStore.listMemberships(admin!.id)).toHaveLength(
      membershipsBefore.length,
    );
  });
});

describe("auth me scoring organizations", () => {
  it("resolves competition and team-season scoring roles to both organizations", async () => {
    const body = await meFor(SCOPED_EMAIL, SCOPED_PASSWORD);

    expect(body.scoringOrganizations).toEqual([
      { id: SEED_ORGANIZATION_ID, name: "Liga Metropolitana" },
      { id: SECOND_ORGANIZATION_ID, name: SECOND_ORGANIZATION_NAME },
    ]);
    expect(body.memberships).toHaveLength(2);
  });

  it("returns the organization of an org_admin", async () => {
    const body = await meFor(ORG_ADMIN_EMAIL, ORG_ADMIN_PASSWORD);

    expect(body.scoringOrganizations).toEqual([
      { id: SEED_ORGANIZATION_ID, name: "Liga Metropolitana" },
    ]);
  });

  it("returns none for a verifier and for an organization viewer", async () => {
    expect(
      (await meFor(VERIFIER_EMAIL, VERIFIER_PASSWORD)).scoringOrganizations,
    ).toEqual([]);
    expect(
      (await meFor(VIEWER_EMAIL, VIEWER_PASSWORD)).scoringOrganizations,
    ).toEqual([]);
  });
});

describe("login-time password rehash", () => {
  it("accepts the login when a concurrent reset kept the same password", async () => {
    class RacingAuthStore extends MemoryAuthStore {
      concurrentHash = "";
      override async setPasswordHashIfCurrent(
        userId: string,
        expectedHash: string,
        passwordHash: string,
      ): Promise<boolean> {
        this.concurrentHash = await hashPassword(password);
        await super.setPasswordHash(userId, this.concurrentHash);
        return super.setPasswordHashIfCurrent(
          userId,
          expectedHash,
          passwordHash,
        );
      }
    }

    const store = new RacingAuthStore();
    const email = "rehash-race@liga-metropolitana.olb";
    const password = "rehash-race-password-1";
    const salt = randomBytes(16);
    const legacy =
      `scrypt$${salt.toString("hex")}` +
      `$${scryptSync(password, salt, 64).toString("hex")}`;
    const user = await store.createUser({
      id: "0192f3d0-0000-7002-8000-000000000097",
      email,
      name: "Rehash Race",
      passwordHash: legacy,
      status: "active",
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    let sessionsCreated = 0;
    const createSession = store.createSession.bind(store);
    store.createSession = async (input) => {
      sessionsCreated += 1;
      return createSession(input);
    };

    const service = new AuthService(store, loadConfig({}));
    const result = await service.login({ email, password });
    expect(result.token).toEqual(expect.any(String));
    expect(sessionsCreated).toBe(1);
    expect((await store.getUserById(user.id))?.passwordHash).toBe(
      store.concurrentHash,
    );
  });

  it("rejects the login when a concurrent reset changed the password", async () => {
    class RacingAuthStore extends MemoryAuthStore {
      concurrentHash = "";
      override async setPasswordHashIfCurrent(
        userId: string,
        expectedHash: string,
        passwordHash: string,
      ): Promise<boolean> {
        this.concurrentHash = await hashPassword("concurrent-reset-password-1");
        await super.setPasswordHash(userId, this.concurrentHash);
        return super.setPasswordHashIfCurrent(
          userId,
          expectedHash,
          passwordHash,
        );
      }
    }

    const store = new RacingAuthStore();
    const email = "rehash-race-different@liga-metropolitana.olb";
    const password = "rehash-race-password-1";
    const salt = randomBytes(16);
    const legacy =
      `scrypt$${salt.toString("hex")}` +
      `$${scryptSync(password, salt, 64).toString("hex")}`;
    const user = await store.createUser({
      id: "0192f3d0-0000-7002-8000-000000000098",
      email,
      name: "Rehash Race Different",
      passwordHash: legacy,
      status: "active",
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    let sessionsCreated = 0;
    const createSession = store.createSession.bind(store);
    store.createSession = async (input) => {
      sessionsCreated += 1;
      return createSession(input);
    };

    const service = new AuthService(store, loadConfig({}));
    await expect(service.login({ email, password })).rejects.toMatchObject({
      status: 401,
      message: "invalid credentials",
    });
    expect(sessionsCreated).toBe(0);
    expect((await store.getUserById(user.id))?.passwordHash).toBe(
      store.concurrentHash,
    );
  });
});

describe("session policy", () => {
  const HOUR_MS = 60 * 60 * 1000;
  const MINUTE_MS = 60 * 1000;
  const START = new Date("2026-01-01T00:00:00.000Z");
  const EMAIL = "session-policy@liga-metropolitana.olb";
  const PASSWORD = "session-policy-password-1";

  let store: MemoryAuthStore;
  let service: AuthService;
  let userId: string;

  beforeEach(async () => {
    store = new MemoryAuthStore();
    const user = await store.createUser({
      id: "0192f3d0-0000-7002-8000-000000000099",
      email: EMAIL,
      name: "Session Policy",
      passwordHash: await hashPassword(PASSWORD),
      status: "active",
      createdAt: START.toISOString(),
    });
    userId = user.id;
    service = new AuthService(store, loadConfig({}));
    vi.useFakeTimers();
    vi.setSystemTime(START);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function login(): Promise<string> {
    return (await service.login({ email: EMAIL, password: PASSWORD })).token;
  }

  it("expires a session after 24 hours without activity", async () => {
    const token = await login();
    vi.advanceTimersByTime(24 * HOUR_MS + 1);
    expect(await service.authenticate(token)).toBeNull();
  });

  it("extends the expiry after 15 minutes without writing before that", async () => {
    const token = await login();
    const renew = vi.spyOn(store, "renewSession");

    vi.advanceTimersByTime(14 * MINUTE_MS);
    expect(await service.authenticate(token)).not.toBeNull();
    expect(renew).not.toHaveBeenCalled();

    vi.advanceTimersByTime(MINUTE_MS);
    const renewed = await service.authenticate(token);
    expect(renewed).not.toBeNull();
    expect(renew).toHaveBeenCalledTimes(1);
    expect(renewed!.expiresAt).toBe(
      new Date(START.getTime() + 15 * MINUTE_MS + 24 * HOUR_MS).toISOString(),
    );

    vi.advanceTimersByTime(14 * MINUTE_MS);
    expect(await service.authenticate(token)).not.toBeNull();
    expect(renew).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(MINUTE_MS);
    expect(await service.authenticate(token)).not.toBeNull();
    expect(renew).toHaveBeenCalledTimes(2);
  });

  it("stops renewing at the absolute maximum lifetime", async () => {
    const capped = new AuthService(
      store,
      loadConfig({ SESSION_TTL_HOURS: "24", SESSION_MAX_DAYS: "2" }),
    );
    const token = (
      await capped.login({ email: EMAIL, password: PASSWORD })
    ).token;

    vi.advanceTimersByTime(23 * HOUR_MS + 50 * MINUTE_MS);
    const renewed = await capped.authenticate(token);
    expect(renewed).not.toBeNull();

    vi.advanceTimersByTime(24 * HOUR_MS + 10 * MINUTE_MS);
    expect(await capped.authenticate(token)).toBeNull();
  });

  it("caps a stored expiry at SESSION_MAX_DAYS from creation", async () => {
    const token = "overlong-session-token";
    await store.createSession({
      id: "0192f3d0-0000-7002-8000-000000000098",
      userId,
      tokenHash: hashToken(token),
      createdAt: START.toISOString(),
      expiresAt: new Date(
        START.getTime() + 30 * 24 * HOUR_MS,
      ).toISOString(),
      revokedAt: null,
    });

    vi.setSystemTime(START.getTime() + 7 * 24 * HOUR_MS + 1);
    expect(await service.authenticate(token)).toBeNull();
  });
});
