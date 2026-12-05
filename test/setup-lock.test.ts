import { HttpException } from "@nestjs/common";
import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import type { AuthStore } from "../src/auth/auth.store.js";
import type { LoginRateLimiterContract } from "../src/auth/login-rate-limit.js";
import type { LeagueStore } from "../src/store/league.store.js";
import { SetupService } from "../src/setup/setup.service.js";

describe("setup advisory lock", () => {
  it("answers 503 after a bounded wait instead of blocking forever", async () => {
    const releases: string[] = [];
    const queries: string[] = [];
    const client = {
      query: vi.fn(async (sql: string) => {
        queries.push(sql);
        return sql.includes("pg_try_advisory_lock")
          ? { rows: [{ locked: false }] }
          : { rows: [] };
      }),
      release: () => releases.push("released"),
    };
    const pool = {
      connect: async () => client,
    } as unknown as Pool;
    const limiter = {
      start: async () => undefined,
      assertAllowed: async () => undefined,
      recordFailure: async () => undefined,
      recordSuccess: async () => undefined,
      accountLockRemainingMs: async () => 0,
      clearAccountLock: async () => undefined,
      health: async () => true,
      stop: async () => undefined,
    } satisfies LoginRateLimiterContract;

    const service = new SetupService(
      {} as AuthStore,
      {} as LeagueStore,
      { token: "test-token", source: "env", filePath: null },
      limiter,
      pool,
    );

    const started = performance.now();
    const error = await service.setup({}, "127.0.0.1").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(503);
    expect((error as HttpException).getResponse()).toMatchObject({
      code: "setup_unavailable",
    });
    const elapsed = performance.now() - started;

    expect(elapsed).toBeGreaterThanOrEqual(1_900);
    expect(elapsed).toBeLessThan(5_000);
    expect(releases).toEqual(["released"]);
    expect(
      queries.filter((sql) => sql.includes("pg_try_advisory_lock")),
    ).not.toHaveLength(0);
    expect(queries.some((sql) => sql.includes("pg_advisory_lock("))).toBe(false);
  });
});
