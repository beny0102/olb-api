import { Logger, UnauthorizedException } from "@nestjs/common";
import type { Request } from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthController } from "../src/auth/auth.controller.js";
import type { AuthService } from "../src/auth/auth.service.js";
import type { LoginRateLimiterContract } from "../src/auth/login-rate-limit.js";
import { clientIp } from "../src/setup/setup.controller.js";

afterEach(() => {
  vi.restoreAllMocks();
});

function limiter(): LoginRateLimiterContract & {
  seen: Array<[string, string]>;
} {
  const seen: Array<[string, string]> = [];
  return {
    seen,
    start: async () => undefined,
    assertAllowed: async (ip, email) => {
      seen.push([ip, email]);
    },
    recordFailure: async () => undefined,
    recordSuccess: async () => undefined,
    accountLockRemainingMs: async () => 0,
    clearAccountLock: async () => undefined,
    health: async () => true,
    stop: async () => undefined,
  };
}

describe("client IP normalization", () => {
  it("uses the SSE IPv6 /64 form for the login limiter", async () => {
    const limits = limiter();
    const auth = {
      login: async () => ({ token: "token" }),
    } as unknown as AuthService;
    const controller = new AuthController(auth, limits);

    await controller.login(
      { email: "player@example.test", password: "password" },
      "2001:db8:1:2:aaaa::1",
    );

    expect(limits.seen).toEqual([
      ["2001:db8:1:2::/64", "player@example.test"],
    ]);
  });

  it("normalizes the setup address the same way, including IPv4-mapped IPv6", () => {
    const request = {
      ip: "::ffff:192.0.2.10",
      socket: {},
    } as unknown as Request;
    expect(clientIp(request)).toBe("192.0.2.10");

    const ipv6 = { ip: "2001:db8:1:2:aaaa::1", socket: {} } as unknown as Request;
    expect(clientIp(ipv6)).toBe("2001:db8:1:2::/64");
  });

  it("logs a keyed account pseudonym and an IP prefix, never the raw values", async () => {
    const limits = limiter();
    limits.accountLockRemainingMs = async () => 60_000;
    const email = "ghost@example.test";
    const auth = {
      login: async () => {
        throw new UnauthorizedException("invalid credentials");
      },
      userIdForEmail: async () => null,
    } as unknown as AuthService;
    const controller = new AuthController(auth, limits);
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);

    await expect(
      controller.login({ email, password: "wrong" }, "2001:db8:1:2:aaaa::1"),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    const entry = warn.mock.calls[0]?.[0] as {
      event: string;
      userId: string | null;
      accountKey: string;
      ipPrefix: string;
    };
    expect(entry).toMatchObject({
      event: "login_lockout",
      userId: null,
      ipPrefix: "2001:db8:1:2::/64",
    });
    expect(entry.accountKey).toMatch(/^[0-9a-f]{12}$/);
    const output = JSON.stringify(warn.mock.calls);
    expect(output).not.toContain(email);
    expect(output).not.toContain("aaaa::1");
  });
});
