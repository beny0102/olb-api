import { Logger, type INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AppModule } from "../src/app.module.js";
import { AuditLog } from "../src/audit/audit-log.service.js";
import {
  LOGIN_RATE_LIMITER,
  LoginRateLimiter,
} from "../src/auth/login-rate-limit.js";
import { GameNotFoundFilter } from "../src/filters/game-not-found.filter.js";
import {
  SEED_ORGANIZATION_ID,
  seedLeague,
} from "../src/scripts/league-seed.js";
import { LEAGUE_STORE, type LeagueStore } from "../src/store/league.store.js";
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  login,
  NORTE_EMAIL,
  NORTE_PASSWORD,
  seedTestAuth,
} from "./support/auth.js";

let app: INestApplication;
let adminToken: string;
let norteToken: string;
let userId: string;

const EMAIL = "locked-player@liga.olb";
const PASSWORD = "unlock-password-1";

beforeAll(async () => {
  delete process.env.DATABASE_URL;
  process.env.SETUP_TOKEN = "unlock-test-setup-token";
  delete process.env.SETUP_TOKEN_FILE;

  const limiter = new LoginRateLimiter({
    maxPerIdentity: 100,
    maxPerIp: 100,
    maxPerAccount: 2,
    accountBackoffMs: 60_000,
  });
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(LOGIN_RATE_LIMITER)
    .useValue(limiter)
    .compile();
  app = moduleRef.createNestApplication();
  app.useGlobalFilters(new GameNotFoundFilter());
  await app.init();

  await seedLeague(app.get<LeagueStore>(LEAGUE_STORE));
  await seedTestAuth(app);
  adminToken = await login(app, ADMIN_EMAIL, ADMIN_PASSWORD);
  norteToken = await login(app, NORTE_EMAIL, NORTE_PASSWORD);

  const created = await request(app.getHttpServer())
    .post("/admin/users")
    .set("authorization", `Bearer ${adminToken}`)
    .send({
      email: EMAIL,
      name: "Locked Player",
      password: PASSWORD,
      memberships: [
        { scopeType: "organization", scopeId: SEED_ORGANIZATION_ID, role: "viewer" },
      ],
    })
    .expect(201);
  userId = created.body.user.id as string;
});

afterAll(async () => {
  await app?.close();
});

function unlock(token: string, id = userId) {
  return request(app.getHttpServer())
    .post(`/admin/users/${id}/unlock`)
    .set("authorization", `Bearer ${token}`);
}

describe("admin account unlock", () => {
  it("warns on lockout, refuses the correct password, unlocks and accepts it", async () => {
    const warn = vi.spyOn(Logger.prototype, "warn");
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await request(app.getHttpServer())
        .post("/auth/login")
        .send({ email: EMAIL, password: "wrong-password" })
        .expect(401);
    }
    const lockout = warn.mock.calls.find(
      ([message]) =>
        typeof message === "object" &&
        message !== null &&
        (message as { event?: string }).event === "login_lockout",
    );
    expect(lockout?.[0]).toMatchObject({
      event: "login_lockout",
      userId,
      ipPrefix: "127.0.0.0/24",
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain(EMAIL);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("127.0.0.1");
    warn.mockRestore();

    await request(app.getHttpServer())
      .post("/auth/login")
      .send({ email: EMAIL, password: PASSWORD })
      .expect(429);

    await unlock(adminToken)
      .expect(200)
      .expect({ unlocked: true, userId });

    const audit = await app
      .get(AuditLog)
      .list([SEED_ORGANIZATION_ID], 10, 0);
    expect(audit).toContainEqual(
      expect.objectContaining({
        action: "user.unlock",
        targetType: "user",
        targetId: userId,
      }),
    );

    const loggedIn = await request(app.getHttpServer())
      .post("/auth/login")
      .send({ email: EMAIL, password: PASSWORD })
      .expect(200);
    expect(loggedIn.body.user.email).toBe(EMAIL);
  });

  it("requires org_admin of the user's organization", async () => {
    await unlock(norteToken).expect(403);
  });

  it("answers 404 for unknown or non-v7 user ids", async () => {
    await unlock(adminToken, "0192f3d0-0000-7009-8000-0000000000ee").expect(404);
    await unlock(adminToken, "0192f3d0-0000-4009-8000-0000000000ee").expect(404);
  });
});
