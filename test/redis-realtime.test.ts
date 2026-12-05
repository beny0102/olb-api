import { HttpException } from "@nestjs/common";
import { createClient } from "redis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { initialState, type GameState } from "@olb/contract/domain";
import {
  RedisGameStreamBus,
  type GameStreamBusMessage,
} from "../src/games/game-stream.bus.js";
import { RedisLoginRateLimiter } from "../src/auth/login-rate-limit.js";

const redisUrl = process.env.TEST_REDIS_URL;

function state(lastSeq: number): GameState {
  return { ...initialState, status: "live", lastSeq };
}

describe.skipIf(!redisUrl)("redis realtime and login limits", () => {
  let observer: ReturnType<typeof createClient>;

  beforeAll(async () => {
    observer = createClient({ url: redisUrl! });
    await observer.connect();
  });

  afterAll(async () => {
    if (observer?.isOpen) {
      const keys = await observer.keys("olb:login:*");
      if (keys.length > 0) await observer.del(keys);
      const setupKeys = await observer.keys("olb:setup:*");
      if (setupKeys.length > 0) await observer.del(setupKeys);
      await observer.quit();
    }
  });

  it("fans out a game state between two bus instances", async () => {
    const publisher = new RedisGameStreamBus(redisUrl!);
    const subscriber = new RedisGameStreamBus(redisUrl!);
    let resolve!: (message: GameStreamBusMessage) => void;
    const received = new Promise<GameStreamBusMessage>((res) => {
      resolve = res;
    });
    const timer = setTimeout(() => {
      resolve({
        origin: "timeout",
        gameId: "timeout",
        state: state(-1),
      });
    }, 3000);

    try {
      await subscriber.start((message) => {
        clearTimeout(timer);
        resolve(message);
      });
      await publisher.start(() => undefined);
      const gameId = `0192f3ff-0000-7000-8000-${String(Date.now()).slice(-12)}`;

      await publisher.publish({
        origin: "test-a",
        gameId,
        state: state(4),
      });

      const message = await received;
      expect(message.origin).toBe("test-a");
      expect(message.gameId).toBe(gameId);
      expect(message.state.lastSeq).toBe(4);
    } finally {
      clearTimeout(timer);
      await subscriber.stop();
      await publisher.stop();
    }
  });

  it("checks both the publisher and the subscriber", async () => {
    const bus = new RedisGameStreamBus(redisUrl!);
    try {
      await bus.start(() => undefined);
      await expect(bus.health()).resolves.toBe(true);

      const internal = bus as unknown as {
        subscriber: ReturnType<typeof createClient>;
      };
      internal.subscriber.disconnect();
      await expect(bus.health()).resolves.toBe(false);
    } finally {
      await bus.stop();
    }
  });

  it("shares the failed-login budget across two limiters", async () => {
    const first = new RedisLoginRateLimiter(redisUrl!, {
      windowMs: 60_000,
      maxPerIdentity: 2,
      maxPerIp: 100,
    });
    const second = new RedisLoginRateLimiter(redisUrl!, {
      windowMs: 60_000,
      maxPerIdentity: 2,
      maxPerIp: 100,
    });
    const ip = `198.51.100.${Date.now() % 200}`;
    const email = `redis-${Date.now()}@example.test`;

    try {
      await first.start();
      await second.start();

      await first.recordFailure(ip, email);
      await first.recordFailure(ip, email);

      let blocked: unknown;
      try {
        await second.assertAllowed(ip, email);
      } catch (error) {
        blocked = error;
      }
      expect(blocked).toBeInstanceOf(HttpException);
      expect((blocked as HttpException).getStatus()).toBe(429);

      const keys = await observer.keys("olb:login:*");
      expect(keys.every((key) => !key.includes(email) && !key.includes(ip))).toBe(true);

      await second.recordSuccess(ip, email);
      await expect(second.assertAllowed(ip, email)).resolves.toBeUndefined();
    } finally {
      await first.stop().catch(() => undefined);
      await second.stop().catch(() => undefined);
    }
  });

  it("keeps setup attempts in a redis namespace separate from login", async () => {
    const options = {
      windowMs: 60_000,
      maxPerIdentity: 1,
      maxPerIp: 100,
    };
    const loginLimiter = new RedisLoginRateLimiter(redisUrl!, options);
    const setupLimiter = new RedisLoginRateLimiter(redisUrl!, {
      ...options,
      redisPrefix: "olb:setup",
    });
    const ip = "198.51.100.77";
    const email = "setup-namespace@example.test";

    try {
      await loginLimiter.start();
      await setupLimiter.start();

      await loginLimiter.recordFailure(ip, email);
      await expect(setupLimiter.assertAllowed(ip, email)).resolves.toBeUndefined();

      await setupLimiter.recordFailure(ip, email);
      const keys = await observer.keys("olb:setup:*");
      expect(keys.length).toBeGreaterThan(0);
      expect(keys.every((key) => !key.includes(email) && !key.includes(ip))).toBe(true);
    } finally {
      const keys = await observer.keys("olb:setup:*");
      if (keys.length > 0) await observer.del(keys);
      await loginLimiter.stop().catch(() => undefined);
      await setupLimiter.stop().catch(() => undefined);
    }
  });

  it("keeps the address budget after a successful login", async () => {
    const limiter = new RedisLoginRateLimiter(redisUrl!, {
      windowMs: 60_000,
      maxPerIdentity: 100,
      maxPerIp: 3,
    });
    const ip = `198.51.100.${(Date.now() % 100) + 100}`;
    const first = `spray-a-${Date.now()}@example.test`;

    try {
      await limiter.start();
      await limiter.recordFailure(ip, first);
      await limiter.recordFailure(ip, `spray-b-${Date.now()}@example.test`);
      await limiter.recordSuccess(ip, first);
      await limiter.recordFailure(ip, `spray-c-${Date.now()}@example.test`);

      await expect(
        limiter.assertAllowed(ip, `spray-d-${Date.now()}@example.test`),
      ).rejects.toBeInstanceOf(HttpException);
    } finally {
      await limiter.stop().catch(() => undefined);
    }
  });

  it("clears only the account lock when an admin unlocks it", async () => {
    const limiter = new RedisLoginRateLimiter(redisUrl!, {
      windowMs: 60_000,
      maxPerIdentity: 100,
      maxPerIp: 100,
      maxPerAccount: 1,
      accountBackoffMs: 60_000,
    });
    const email = `redis-unlock-${Date.now()}@example.test`;
    const blockedIp = "198.51.100.88";
    const unlockedIp = "198.51.100.89";

    try {
      await limiter.start();
      await limiter.recordFailure(blockedIp, email);

      await expect(limiter.accountLockRemainingMs(email)).resolves.toBeGreaterThan(0);
      await expect(
        limiter.assertAllowed(unlockedIp, email),
      ).rejects.toBeInstanceOf(HttpException);

      await limiter.clearAccountLock(email);
      await expect(limiter.accountLockRemainingMs(email)).resolves.toBe(0);
      await expect(
        limiter.assertAllowed(unlockedIp, email),
      ).resolves.toBeUndefined();
    } finally {
      await limiter.stop().catch(() => undefined);
    }
  });

  it("shares the per-account backoff across addresses and limiters", async () => {
    const options = {
      windowMs: 60_000,
      maxPerIdentity: 100,
      maxPerIp: 100,
      maxPerAccount: 2,
      accountBackoffMs: 1_000,
    };
    const first = new RedisLoginRateLimiter(redisUrl!, options);
    const second = new RedisLoginRateLimiter(redisUrl!, options);
    const email = `redis-account-${Date.now()}@example.test`;

    try {
      await first.start();
      await second.start();

      await first.recordFailure("198.51.100.11", email);
      await first.recordFailure("198.51.100.12", email);

      let blocked: unknown;
      try {
        await second.assertAllowed("198.51.100.13", email);
      } catch (error) {
        blocked = error;
      }
      expect(blocked).toBeInstanceOf(HttpException);
      expect((blocked as HttpException).getResponse()).toMatchObject({
        statusCode: 429,
        retryAfterSeconds: 1,
      });

      await second.recordSuccess("198.51.100.13", email);
      await expect(
        second.assertAllowed("198.51.100.14", email),
      ).resolves.toBeUndefined();
    } finally {
      await first.stop().catch(() => undefined);
      await second.stop().catch(() => undefined);
    }
  });
});
