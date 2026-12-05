import {
  HttpException,
  Injectable,
  Logger,
  ServiceUnavailableException,
  type OnModuleDestroy,
} from "@nestjs/common";
import { createHash } from "node:crypto";
import { apiError } from "../errors/api-error.js";
import { createClient, type RedisClientType } from "redis";

export const LOGIN_RATE_LIMITER = Symbol("LOGIN_RATE_LIMITER");

interface Bucket {
  count: number;
  resetAt: number;
}

interface AccountBucket extends Bucket {
  blockedUntil: number;
}

export interface LoginRateLimitOptions {
  windowMs?: number;
  maxPerIdentity?: number;
  maxPerIp?: number;
  /** Failed attempts before the email-only bucket starts backing off. */
  maxPerAccount?: number;
  /** First account cooldown; doubles with every additional failure. */
  accountBackoffMs?: number;
  /** Redis key prefix; login is the default and setup uses its own namespace. */
  redisPrefix?: string;
}

export interface LoginRateLimiterContract {
  readonly kind: "memory" | "redis";
  start(): Promise<void>;
  assertAllowed(ip: string, email: string, now?: number): Promise<void>;
  recordFailure(ip: string, email: string, now?: number): Promise<void>;
  recordSuccess(ip: string, email: string): Promise<void>;
  /** Remaining account-only cooldown, zero when the account is not locked. */
  accountLockRemainingMs(email: string, now?: number): Promise<number>;
  /** Admin action: clears the account and block buckets, leaving IP buckets. */
  clearAccountLock(email: string): Promise<void>;
  health(): Promise<boolean>;
  stop(): Promise<void>;
}

const DEFAULT_WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_MAX_PER_IDENTITY = 5;
const DEFAULT_MAX_PER_IP = 30;
const DEFAULT_MAX_PER_ACCOUNT = 5;
const DEFAULT_ACCOUNT_BACKOFF_MS = 30 * 1000;
const PRUNE_EVERY = 1000;
const REDIS_PREFIX = "olb:login";
const REDIS_COMMAND_TIMEOUT_MS = 1_500;

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function tooMany(retryAfterMs: number): HttpException {
  return apiError(429, "rate_limited", "too many login attempts", {
    retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
  });
}

/**
 * In-process login throttle for tests and the single-replica deployment.
 * Counts failed attempts only; a successful login clears both buckets.
 *
 * This is not a distributed limiter. Use `RedisLoginRateLimiter` when the API
 * runs behind multiple replicas.
 */
@Injectable()
export class LoginRateLimiter implements LoginRateLimiterContract {
  readonly kind = "memory" as const;
  private readonly identities = new Map<string, Bucket>();
  private readonly addresses = new Map<string, Bucket>();
  private readonly accounts = new Map<string, AccountBucket>();
  private readonly windowMs: number;
  private readonly maxPerIdentity: number;
  private readonly maxPerIp: number;
  private readonly maxPerAccount: number;
  private readonly accountBackoffMs: number;
  private failures = 0;

  constructor(options: LoginRateLimitOptions = {}) {
    this.windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
    this.maxPerIdentity = options.maxPerIdentity ?? DEFAULT_MAX_PER_IDENTITY;
    this.maxPerIp = options.maxPerIp ?? DEFAULT_MAX_PER_IP;
    this.maxPerAccount = options.maxPerAccount ?? DEFAULT_MAX_PER_ACCOUNT;
    this.accountBackoffMs = options.accountBackoffMs ?? DEFAULT_ACCOUNT_BACKOFF_MS;
  }

  async start(): Promise<void> {}

  async assertAllowed(ip: string, email: string, now = Date.now()): Promise<void> {
    const identity = this.identities.get(this.identityKey(ip, email));
    if (
      identity &&
      identity.resetAt > now &&
      identity.count >= this.maxPerIdentity
    ) {
      throw tooMany(identity.resetAt - now);
    }
    const address = this.addresses.get(ip);
    if (address && address.resetAt > now && address.count >= this.maxPerIp) {
      throw tooMany(address.resetAt - now);
    }
    const account = this.accounts.get(normalizeEmail(email));
    if (account && account.blockedUntil > now) {
      throw tooMany(account.blockedUntil - now);
    }
  }

  async recordFailure(ip: string, email: string, now = Date.now()): Promise<void> {
    this.increment(this.identities, this.identityKey(ip, email), now);
    this.increment(this.addresses, ip, now);
    this.incrementAccount(normalizeEmail(email), now);
    this.failures += 1;
    // Arbitrary emails would otherwise grow the identity map forever. Pruning
    // expired buckets keeps memory proportional to the active window.
    if (this.failures % PRUNE_EVERY === 0) this.prune(now);
  }

  async recordSuccess(ip: string, email: string): Promise<void> {
    // The per-address budget intentionally survives a success: otherwise an
    // attacker who knows one valid account could reset an IP spraying budget.
    this.identities.delete(this.identityKey(ip, email));
    this.accounts.delete(normalizeEmail(email));
  }

  async accountLockRemainingMs(email: string, now = Date.now()): Promise<number> {
    const account = this.accounts.get(normalizeEmail(email));
    return account && account.blockedUntil > now ? account.blockedUntil - now : 0;
  }

  async clearAccountLock(email: string): Promise<void> {
    this.accounts.delete(normalizeEmail(email));
  }

  async health(): Promise<boolean> {
    return true;
  }

  async stop(): Promise<void> {}

  private identityKey(ip: string, email: string): string {
    return `${ip}|${normalizeEmail(email)}`;
  }

  private increment(map: Map<string, Bucket>, key: string, now: number): void {
    const current = map.get(key);
    if (!current || current.resetAt <= now) {
      map.set(key, { count: 1, resetAt: now + this.windowMs });
      return;
    }
    current.count += 1;
  }

  private incrementAccount(email: string, now: number): void {
    const current = this.accounts.get(email);
    const bucket: AccountBucket =
      !current || current.resetAt <= now
        ? { count: 0, resetAt: now + this.windowMs, blockedUntil: 0 }
        : current;
    bucket.count += 1;
    if (bucket.count >= this.maxPerAccount) {
      const exponent = bucket.count - this.maxPerAccount;
      const delay = Math.min(
        this.windowMs,
        this.accountBackoffMs * 2 ** exponent,
      );
      bucket.blockedUntil = Math.max(bucket.blockedUntil, now + delay);
    }
    this.accounts.set(email, bucket);
  }

  private prune(now: number): void {
    for (const map of [this.identities, this.addresses, this.accounts]) {
      for (const [key, bucket] of map) {
        const blockedUntil = (bucket as AccountBucket).blockedUntil ?? 0;
        if (bucket.resetAt <= now && blockedUntil <= now) map.delete(key);
      }
    }
  }
}

const INCREMENT_SCRIPT = `
local identity = redis.call('INCR', KEYS[1])
if identity == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
local address = redis.call('INCR', KEYS[2])
if address == 1 then
  redis.call('PEXPIRE', KEYS[2], ARGV[1])
end
local account = redis.call('INCR', KEYS[3])
if account == 1 then
  redis.call('PEXPIRE', KEYS[3], ARGV[1])
end
if account >= tonumber(ARGV[2]) then
  local exponent = account - tonumber(ARGV[2])
  local delay = tonumber(ARGV[3]) * (2 ^ exponent)
  if delay > tonumber(ARGV[1]) then
    delay = tonumber(ARGV[1])
  end
  local current = redis.call('PTTL', KEYS[4])
  if current < delay then
    redis.call('SET', KEYS[4], '1', 'PX', math.floor(delay))
  end
end
return {identity, address, account}
`;

/**
 * Shared fixed-window throttle for multi-replica deployments. Keys contain
 * SHA-256 digests only, so raw IP addresses and emails are never stored.
 *
 * A configured Redis instance is required for correctness: if it is
 * unreachable, login is refused instead of silently bypassing the limit.
 */
@Injectable()
export class RedisLoginRateLimiter implements LoginRateLimiterContract, OnModuleDestroy {
  readonly kind = "redis" as const;
  private readonly logger = new Logger(RedisLoginRateLimiter.name);
  private readonly client: RedisClientType;
  private readonly windowMs: number;
  private readonly maxPerIdentity: number;
  private readonly maxPerIp: number;
  private readonly maxPerAccount: number;
  private readonly accountBackoffMs: number;
  private readonly redisPrefix: string;
  private started = false;

  constructor(url: string, options: LoginRateLimitOptions = {}) {
    this.windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
    this.maxPerIdentity = options.maxPerIdentity ?? DEFAULT_MAX_PER_IDENTITY;
    this.maxPerIp = options.maxPerIp ?? DEFAULT_MAX_PER_IP;
    this.maxPerAccount = options.maxPerAccount ?? DEFAULT_MAX_PER_ACCOUNT;
    this.accountBackoffMs = options.accountBackoffMs ?? DEFAULT_ACCOUNT_BACKOFF_MS;
    this.redisPrefix = options.redisPrefix ?? REDIS_PREFIX;
    this.client = createClient({ url, disableOfflineQueue: true });
    this.client.on("error", (error: unknown) => {
      this.logger.warn(`redis login limiter: ${errorMessage(error)}`);
    });
  }

  async start(): Promise<void> {
    if (this.started) return;
    await this.client.connect();
    this.started = true;
  }

  async onModuleDestroy(): Promise<void> {
    await this.stop();
  }

  async assertAllowed(
    ip: string,
    email: string,
    _now = Date.now(),
  ): Promise<void> {
    const identityKey = this.identityKey(ip, email);
    const addressKey = this.addressKey(ip);
    const blockKey = this.blockKey(email);
    const [identityValue, addressValue, blockValue] = await this.withRedis(() =>
      this.client.mGet([identityKey, addressKey, blockKey]),
    );

    const identity = Number(identityValue ?? 0);
    if (identity >= this.maxPerIdentity) {
      throw tooMany(await this.retryAfter(identityKey));
    }
    const address = Number(addressValue ?? 0);
    if (address >= this.maxPerIp) {
      throw tooMany(await this.retryAfter(addressKey));
    }
    if (blockValue !== null) {
      throw tooMany(await this.retryAfter(blockKey));
    }
  }

  async recordFailure(
    ip: string,
    email: string,
    _now = Date.now(),
  ): Promise<void> {
    await this.withRedis(() =>
      this.client.eval(INCREMENT_SCRIPT, {
        keys: [
          this.identityKey(ip, email),
          this.addressKey(ip),
          this.accountKey(email),
          this.blockKey(email),
        ],
        arguments: [
          String(this.windowMs),
          String(this.maxPerAccount),
          String(this.accountBackoffMs),
        ],
      }),
    );
  }

  async recordSuccess(ip: string, email: string): Promise<void> {
    // Keep the address bucket: a success must not reset an IP spraying budget.
    await this.withRedis(() =>
      this.client.del([
        this.identityKey(ip, email),
        this.accountKey(email),
        this.blockKey(email),
      ]),
    );
  }

  async accountLockRemainingMs(email: string): Promise<number> {
    const ttl = await this.withRedis(() => this.client.pTTL(this.blockKey(email)));
    return ttl > 0 ? ttl : 0;
  }

  async clearAccountLock(email: string): Promise<void> {
    await this.withRedis(() =>
      this.client.del([this.accountKey(email), this.blockKey(email)]),
    );
  }

  async health(): Promise<boolean> {
    if (!this.client.isOpen) return false;
    try {
      return (await this.client.ping()) === "PONG";
    } catch (error) {
      this.logger.warn(`redis ping failed: ${errorMessage(error)}`);
      return false;
    }
  }

  async stop(): Promise<void> {
    if (!this.client.isOpen) return;
    await this.client.quit();
  }

  private identityKey(ip: string, email: string): string {
    return `${this.redisPrefix}:identity:${digest(`${ip}|${normalizeEmail(email)}`)}`;
  }

  private addressKey(ip: string): string {
    return `${this.redisPrefix}:address:${digest(ip)}`;
  }

  private accountKey(email: string): string {
    return `${this.redisPrefix}:account:${digest(normalizeEmail(email))}`;
  }

  private blockKey(email: string): string {
    return `${this.redisPrefix}:block:${digest(normalizeEmail(email))}`;
  }

  private async retryAfter(key: string): Promise<number> {
    const ttl = await this.withRedis(() => this.client.pTTL(key));
    return ttl > 0 ? ttl : this.windowMs;
  }

  private async withRedis<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await withTimeout(operation(), REDIS_COMMAND_TIMEOUT_MS);
    } catch (error) {
      this.logger.error(`redis unavailable: ${errorMessage(error)}`);
      throw new ServiceUnavailableException("login temporarily unavailable");
    }
  }
}

function withTimeout<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`redis command timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
    operation.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createLoginRateLimiter(
  redisUrl: string | undefined,
  requireRedis: boolean,
  options: LoginRateLimitOptions = {},
): LoginRateLimiterContract {
  if (redisUrl) return new RedisLoginRateLimiter(redisUrl, options);
  if (requireRedis) {
    throw new Error("REQUIRE_REDIS=1 requires REDIS_URL");
  }
  return new LoginRateLimiter(options);
}
