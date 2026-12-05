import { Logger } from "@nestjs/common";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SEED_AUTH_EMAILS } from "../src/auth/auth-seed.js";
import {
  DemoPasswordAuditService,
  demoPasswordStartupDecision,
  findKnownDemoPasswordAccounts,
} from "../src/auth/demo-password-audit.js";
import { MemoryAuthStore } from "../src/auth/memory-auth.store.js";
import { hashPassword } from "../src/auth/passwords.js";

const ENV_KEYS = ["NODE_ENV", "ALLOW_KNOWN_DEMO_PASSWORDS"] as const;
const KNOWN_USER_ID = "0192f3d0-0000-7030-8000-000000000001";
const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

async function storeWithKnownPassword(email = SEED_AUTH_EMAILS[0]) {
  const store = new MemoryAuthStore();
  await store.createUser({
    id: KNOWN_USER_ID,
    email,
    name: "Demo Admin",
    passwordHash: await hashPassword("olb-demo-admin"),
    status: "active",
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  return store;
}

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = originalEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  vi.restoreAllMocks();
});

describe("known demo password audit", () => {
  it("returns the ids of existing accounts whose hash matches the old demo passwords", async () => {
    const store = await storeWithKnownPassword();
    expect(await findKnownDemoPasswordAccounts(store)).toEqual([KNOWN_USER_ID]);
    expect(await findKnownDemoPasswordAccounts(new MemoryAuthStore())).toEqual([]);
  });

  it("refuses production unless explicitly acknowledged and warns otherwise", () => {
    const accounts = [KNOWN_USER_ID];
    expect(demoPasswordStartupDecision([], { NODE_ENV: "production" })).toBe("ok");
    expect(demoPasswordStartupDecision(accounts, { NODE_ENV: "production" })).toBe(
      "refuse",
    );
    expect(
      demoPasswordStartupDecision(accounts, {
        NODE_ENV: "production",
        ALLOW_KNOWN_DEMO_PASSWORDS: "1",
      }),
    ).toBe("warn");
    expect(demoPasswordStartupDecision(accounts, { NODE_ENV: "development" })).toBe(
      "warn",
    );
  });

  it("throws at boot in production and warns in development", async () => {
    const store = await storeWithKnownPassword();
    process.env.NODE_ENV = "production";
    delete process.env.ALLOW_KNOWN_DEMO_PASSWORDS;
    await expect(
      new DemoPasswordAuditService(store).onApplicationBootstrap(),
    ).rejects.toThrow(/known demo passwords.*change them/);

    const warning = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    process.env.ALLOW_KNOWN_DEMO_PASSWORDS = "1";
    await expect(
      new DemoPasswordAuditService(store).onApplicationBootstrap(),
    ).resolves.toBeUndefined();

    process.env.NODE_ENV = "development";
    delete process.env.ALLOW_KNOWN_DEMO_PASSWORDS;
    await expect(
      new DemoPasswordAuditService(store).onApplicationBootstrap(),
    ).resolves.toBeUndefined();
    expect(warning).toHaveBeenCalledWith({
      event: "demo_password_audit",
      accounts: 1,
      userIds: [KNOWN_USER_ID],
    });
    expect(JSON.stringify(warning.mock.calls)).not.toContain(SEED_AUTH_EMAILS[0]);
  });
});
