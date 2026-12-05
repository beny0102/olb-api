import type { LogLevel } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolveCorsOrigins } from "../cors.js";

export const DEFAULT_PORT = 3001;
export const DEFAULT_SESSION_TTL_HOURS = 24;
export const DEFAULT_SESSION_MAX_DAYS = 7;
export const DEFAULT_SSE_MAX_CONNECTIONS = 500;
export const DEFAULT_SSE_MAX_PER_IP = 20;
export const DEFAULT_SSE_HEARTBEAT_MS = 15_000;
export const DEFAULT_PG_CONNECTION_TIMEOUT_MS = 10_000;
export const DEFAULT_LOG_LEVELS: readonly LogLevel[] = ["error", "warn", "log"];
const LOG_LEVELS: readonly LogLevel[] = [
  "fatal",
  "error",
  "warn",
  "log",
  "debug",
  "verbose",
];

/** DI token for the validated snapshot of one Nest application. */
export const APP_CONFIG = Symbol("APP_CONFIG");

/**
 * Every environment value the API process reads at runtime. The module keeps
 * one immutable snapshot: a running process never changes its ports, limits or
 * credentials because an environment variable changed afterwards.
 */
export interface AppConfig {
  readonly nodeEnv: "development" | "test" | "production";
  readonly isProduction: boolean;
  readonly port: number;
  readonly databaseUrl: string | null;
  /** `false` leaves every pending migration to the operator (`npm run db:migrate`). */
  readonly migrateOnStart: boolean;
  readonly sessionTtlHours: number;
  readonly sessionMaxDays: number;
  readonly pgSsl: boolean;
  readonly pgSslRejectUnauthorized: boolean;
  /** PEM contents loaded at startup; never a path. */
  readonly pgSslCa: string | null;
  /** Fails a pool checkout instead of waiting forever on a self-deadlock. */
  readonly pgConnectionTimeoutMs: number;
  readonly redisUrl: string | null;
  readonly requireRedis: boolean;
  /** `false` when X-Forwarded-* headers must be ignored. */
  readonly trustProxyHops: number | false;
  readonly corsOrigins: string[];
  readonly sseMaxConnections: number;
  readonly sseMaxPerIp: number;
  readonly sseHeartbeatMs: number;
  readonly instanceId: string;
  readonly metricsEnabled: boolean;
  readonly metricsToken: string | null;
  readonly logLevels: LogLevel[];
  readonly setupToken: string | null;
  readonly setupTokenFile: string | null;
  readonly allowKnownDemoPasswords: boolean;
  /** Production opt-in for the in-memory store; development and test ignore it. */
  readonly allowMemoryStore: boolean;
}

export class ConfigError extends Error {
  readonly problems: string[];

  constructor(problems: string[]) {
    super(`invalid configuration:\n${problems.map((problem) => `- ${problem}`).join("\n")}`);
    this.name = "ConfigError";
    this.problems = problems;
  }
}

const NODE_ENVIRONMENTS = new Set(["development", "test", "production"]);

function readBoolean(
  name: string,
  value: string | undefined,
  fallback: boolean,
  problems: string[],
): boolean {
  if (value === undefined || value.trim() === "") return fallback;
  const normalised = value.trim().toLowerCase();
  if (normalised === "1" || normalised === "true") return true;
  if (normalised === "0" || normalised === "false") return false;
  problems.push(`${name} must be 1, 0, true or false (received "${value}")`);
  return fallback;
}

function readInteger(
  name: string,
  value: string | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
  problems: string[],
): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    problems.push(
      `${name} must be an integer between ${minimum} and ${maximum} (received "${value}")`,
    );
    return fallback;
  }
  return parsed;
}

function readUrl(
  name: string,
  value: string | undefined,
  protocols: readonly string[],
  problems: string[],
): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (!protocols.includes(url.protocol)) {
      problems.push(
        `${name} must use ${protocols.join(" or ")} (received "${url.protocol}")`,
      );
      return null;
    }
    return trimmed;
  } catch {
    problems.push(`${name} must be a valid URL`);
    return null;
  }
}

function readLogLevels(value: string | undefined, problems: string[]): LogLevel[] {
  if (value === undefined || value.trim() === "") return [...DEFAULT_LOG_LEVELS];
  const requested = value
    .split(",")
    .map((level) => level.trim().toLowerCase())
    .filter((level) => level.length > 0);
  const invalid = requested.filter(
    (level) => !LOG_LEVELS.includes(level as LogLevel),
  );
  if (invalid.length > 0) {
    problems.push(
      `LOG_LEVEL must be a comma-separated subset of ${LOG_LEVELS.join(", ")} ` +
        `(invalid: ${invalid.join(", ")})`,
    );
    return [...DEFAULT_LOG_LEVELS];
  }
  return requested as LogLevel[];
}

function readTrustProxy(
  value: string | undefined,
  problems: string[],
): number | false {
  const trimmed = value?.trim();
  if (!trimmed || trimmed === "0" || trimmed.toLowerCase() === "false") {
    return false;
  }
  if (trimmed === "1" || trimmed.toLowerCase() === "true") return 1;
  if (/^[1-9]\d*$/.test(trimmed)) {
    const hops = Number(trimmed);
    if (hops <= 32) return hops;
  }
  problems.push(
    'TRUST_PROXY must be "true", "1", "false", "0" or a positive hop count up to 32',
  );
  return false;
}

function readSetupValue(
  name: string,
  value: string | undefined,
  maximum: number,
  problems: string[],
): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  if (trimmed.length > maximum) {
    problems.push(`${name} must be at most ${maximum} characters`);
    return null;
  }
  return trimmed;
}

/**
 * Validates the whole environment and reports every problem at once. A
 * partial start would be harder to diagnose than a single failed boot.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const problems: string[] = [];

  const nodeEnvValue = env.NODE_ENV?.trim() || "development";
  if (!NODE_ENVIRONMENTS.has(nodeEnvValue)) {
    problems.push(
      `NODE_ENV must be development, test or production (received "${nodeEnvValue}")`,
    );
  }
  const nodeEnv = NODE_ENVIRONMENTS.has(nodeEnvValue)
    ? (nodeEnvValue as AppConfig["nodeEnv"])
    : "development";
  const isProduction = nodeEnv === "production";

  const databaseUrl = readUrl(
    "DATABASE_URL",
    env.DATABASE_URL,
    ["postgres:", "postgresql:"],
    problems,
  );
  const allowMemoryStore = readBoolean(
    "ALLOW_MEMORY_STORE",
    env.ALLOW_MEMORY_STORE,
    false,
    problems,
  );
  if (isProduction && !databaseUrl && !allowMemoryStore) {
    problems.push(
      "DATABASE_URL is required in production unless ALLOW_MEMORY_STORE=1",
    );
  }

  const migrateOnStart = readBoolean(
    "MIGRATE_ON_START",
    env.MIGRATE_ON_START,
    true,
    problems,
  );
  const sessionTtlHours = readInteger(
    "SESSION_TTL_HOURS",
    env.SESSION_TTL_HOURS,
    DEFAULT_SESSION_TTL_HOURS,
    1,
    8_760,
    problems,
  );
  const sessionMaxDays = readInteger(
    "SESSION_MAX_DAYS",
    env.SESSION_MAX_DAYS,
    DEFAULT_SESSION_MAX_DAYS,
    1,
    365,
    problems,
  );
  if (sessionMaxDays * 24 < sessionTtlHours) {
    problems.push("SESSION_MAX_DAYS must be at least SESSION_TTL_HOURS / 24");
  }

  const redisUrl = readUrl("REDIS_URL", env.REDIS_URL, ["redis:", "rediss:"], problems);
  const requireRedis = readBoolean("REQUIRE_REDIS", env.REQUIRE_REDIS, false, problems);
  if (requireRedis && !redisUrl) {
    problems.push("REDIS_URL is required when REQUIRE_REDIS is enabled");
  }

  let corsOrigins: string[] = [];
  try {
    corsOrigins = resolveCorsOrigins(env);
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
  }

  const port = readInteger("PORT", env.PORT, DEFAULT_PORT, 1, 65_535, problems);
  const sseMaxConnections = readInteger(
    "SSE_MAX_CONNECTIONS",
    env.SSE_MAX_CONNECTIONS,
    DEFAULT_SSE_MAX_CONNECTIONS,
    1,
    1_000_000,
    problems,
  );
  const sseMaxPerIp = readInteger(
    "SSE_MAX_PER_IP",
    env.SSE_MAX_PER_IP,
    DEFAULT_SSE_MAX_PER_IP,
    1,
    1_000_000,
    problems,
  );
  const sseHeartbeatMs = readInteger(
    "SSE_HEARTBEAT_MS",
    env.SSE_HEARTBEAT_MS,
    DEFAULT_SSE_HEARTBEAT_MS,
    1_000,
    3_600_000,
    problems,
  );

  const metricsToken = readSetupValue(
    "METRICS_TOKEN",
    env.METRICS_TOKEN,
    512,
    problems,
  );
  const metricsEnabled = readBoolean(
    "METRICS_ENABLED",
    env.METRICS_ENABLED,
    false,
    problems,
  );

  const instanceId =
    env.INSTANCE_ID?.trim() || env.HOSTNAME?.trim() || randomUUID();

  const pgConnectionTimeoutMs = readInteger(
    "PG_CONNECTION_TIMEOUT_MS",
    env.PG_CONNECTION_TIMEOUT_MS,
    DEFAULT_PG_CONNECTION_TIMEOUT_MS,
    100,
    120_000,
    problems,
  );

  if (isProduction && metricsEnabled && !metricsToken) {
    problems.push("METRICS_TOKEN is required when METRICS_ENABLED=1 in production");
  }

  const pgSsl = readBoolean("PGSSL", env.PGSSL, false, problems);
  const pgSslRejectUnauthorized = readBoolean(
    "PGSSL_REJECT_UNAUTHORIZED",
    env.PGSSL_REJECT_UNAUTHORIZED,
    true,
    problems,
  );
  const pgSslCaPath = readSetupValue("PGSSL_CA", env.PGSSL_CA, 4096, problems);
  let pgSslCa: string | null = null;
  if (pgSslCaPath) {
    try {
      pgSslCa = readFileSync(pgSslCaPath, "utf8");
    } catch {
      // Do not echo the path: it may contain a username or a private mount.
      problems.push("PGSSL_CA could not be read");
    }
  }

  const config: AppConfig = {
    nodeEnv,
    isProduction,
    port,
    databaseUrl,
    migrateOnStart,
    sessionTtlHours,
    sessionMaxDays,
    pgSsl,
    pgSslRejectUnauthorized,
    pgSslCa,
    pgConnectionTimeoutMs,
    redisUrl,
    requireRedis,
    trustProxyHops: readTrustProxy(env.TRUST_PROXY, problems),
    corsOrigins,
    sseMaxConnections,
    sseMaxPerIp,
    sseHeartbeatMs,
    instanceId,
    metricsEnabled,
    metricsToken,
    logLevels: readLogLevels(env.LOG_LEVEL, problems),
    setupToken: readSetupValue("SETUP_TOKEN", env.SETUP_TOKEN, 512, problems),
    setupTokenFile: readSetupValue(
      "SETUP_TOKEN_FILE",
      env.SETUP_TOKEN_FILE,
      4096,
      problems,
    ),
    allowKnownDemoPasswords: readBoolean(
      "ALLOW_KNOWN_DEMO_PASSWORDS",
      env.ALLOW_KNOWN_DEMO_PASSWORDS,
      false,
      problems,
    ),
    allowMemoryStore,
  };

  if (problems.length > 0) throw new ConfigError(problems);
  return config;
}

const CONFIG_ENV_KEYS = [
  "ALLOW_KNOWN_DEMO_PASSWORDS",
  "ALLOW_MEMORY_STORE",
  "CORS_ORIGIN",
  "DATABASE_URL",
  "HOSTNAME",
  "INSTANCE_ID",
  "LOG_LEVEL",
  "METRICS_ENABLED",
  "METRICS_TOKEN",
  "MIGRATE_ON_START",
  "NODE_ENV",
  "PG_CONNECTION_TIMEOUT_MS",
  "PGSSL",
  "PGSSL_CA",
  "PGSSL_REJECT_UNAUTHORIZED",
  "PORT",
  "REDIS_URL",
  "REQUIRE_REDIS",
  "SESSION_MAX_DAYS",
  "SESSION_TTL_HOURS",
  "SETUP_TOKEN",
  "SETUP_TOKEN_FILE",
  "SSE_HEARTBEAT_MS",
  "SSE_MAX_CONNECTIONS",
  "SSE_MAX_PER_IP",
  "TRUST_PROXY",
] as const;

const cached = new Map<string, AppConfig>();

function configCacheKey(): string {
  return JSON.stringify(CONFIG_ENV_KEYS.map((key) => process.env[key] ?? null));
}

/**
 * Returns the configuration snapshot for the current environment. Bootstrap
 * loads it once before Nest starts; tests that boot several apps with
 * different URLs get a snapshot per configuration instead of leaking the
 * first app's database into the next one.
 */
export function getConfig(): AppConfig {
  const key = configCacheKey();
  let config = cached.get(key);
  if (!config) {
    config = loadConfig();
    cached.set(key, config);
  }
  return config;
}

/** Test seam for modules that need a fresh snapshot in the same process. */
export function resetConfigCache(): void {
  cached.clear();
}
