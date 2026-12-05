import { HttpException } from "@nestjs/common";
import { describe, expect, it } from "vitest";
import { LoginRateLimiter } from "../src/auth/login-rate-limit.js";

describe("login rate limiter", () => {
  it("blocks the sixth failed attempt in the window", async () => {
    const limiter = new LoginRateLimiter();
    const now = 1_000_000;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await limiter.assertAllowed("127.0.0.1", "player@example.test", now);
      await limiter.recordFailure("127.0.0.1", "player@example.test", now);
    }

    await expect(
      limiter.assertAllowed("127.0.0.1", "player@example.test", now + 1),
    ).rejects.toBeInstanceOf(HttpException);
  });

  it("opens a fresh bucket after the window", async () => {
    const limiter = new LoginRateLimiter();
    const now = 1_000_000;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await limiter.recordFailure("127.0.0.1", "player@example.test", now);
    }

    await expect(
      limiter.assertAllowed(
        "127.0.0.1",
        "player@example.test",
        now + 15 * 60 * 1000,
      ),
    ).resolves.toBeUndefined();
  });

  it("clears the identity bucket but keeps the address budget on success", async () => {
    const limiter = new LoginRateLimiter();
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await limiter.recordFailure("127.0.0.1", "player@example.test");
    }
    await limiter.recordSuccess("127.0.0.1", "player@example.test");

    await expect(
      limiter.assertAllowed("127.0.0.1", "player@example.test"),
    ).resolves.toBeUndefined();

    // Twenty-six more accounts from the same address reach the per-IP cap.
    // The success above must not have erased that spraying budget.
    for (let attempt = 0; attempt < 26; attempt += 1) {
      await limiter.recordFailure("127.0.0.1", `spray${attempt}@example.test`);
    }
    await expect(
      limiter.assertAllowed("127.0.0.1", "one-more@example.test"),
    ).rejects.toBeInstanceOf(HttpException);
  });

  it("limits a single address across different emails", async () => {
    const limiter = new LoginRateLimiter();
    for (let attempt = 0; attempt < 30; attempt += 1) {
      await limiter.recordFailure("127.0.0.1", `player${attempt}@example.test`);
    }

    await expect(
      limiter.assertAllowed("127.0.0.1", "another@example.test"),
    ).rejects.toBeInstanceOf(HttpException);
  });

  it("blocks one account across addresses and doubles its cooldown", async () => {
    const limiter = new LoginRateLimiter({
      maxPerAccount: 2,
      accountBackoffMs: 1_000,
    });
    const email = "victim@example.test";
    const now = 1_000_000;

    await limiter.recordFailure("198.51.100.1", email, now);
    await limiter.recordFailure("198.51.100.2", email, now);

    const first = await limiter
      .assertAllowed("198.51.100.3", email, now + 1)
      .catch((error: unknown) => error);
    expect(first).toBeInstanceOf(HttpException);
    expect((first as HttpException).getResponse()).toMatchObject({
      statusCode: 429,
      retryAfterSeconds: 1,
    });

    await expect(
      limiter.assertAllowed("198.51.100.3", email, now + 1_001),
    ).resolves.toBeUndefined();

    await limiter.recordFailure("198.51.100.4", email, now + 1_001);
    const second = await limiter
      .assertAllowed("198.51.100.5", email, now + 1_002)
      .catch((error: unknown) => error);
    expect((second as HttpException).getResponse()).toMatchObject({
      retryAfterSeconds: 2,
    });
  });

  it("clears the per-account bucket on a successful login", async () => {
    const limiter = new LoginRateLimiter({ maxPerAccount: 2 });
    const email = "player@example.test";
    await limiter.recordFailure("198.51.100.1", email);
    await limiter.recordFailure("198.51.100.2", email);
    await limiter.recordSuccess("198.51.100.1", email);

    await expect(
      limiter.assertAllowed("198.51.100.3", email),
    ).resolves.toBeUndefined();
  });
});
