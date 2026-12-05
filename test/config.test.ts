import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ConfigError,
  DEFAULT_LOG_LEVELS,
  DEFAULT_PORT,
  DEFAULT_SSE_HEARTBEAT_MS,
  DEFAULT_SSE_MAX_CONNECTIONS,
  DEFAULT_SSE_MAX_PER_IP,
  loadConfig,
} from "../src/config/config.js";

describe("startup configuration", () => {
  it("applies safe defaults outside production", () => {
    const config = loadConfig({});

    expect(config).toMatchObject({
      nodeEnv: "development",
      isProduction: false,
      port: DEFAULT_PORT,
      databaseUrl: null,
      migrateOnStart: true,
      sessionTtlHours: 24,
      sessionMaxDays: 7,
      pgSsl: false,
      redisUrl: null,
      requireRedis: false,
      trustProxyHops: false,
      corsOrigins: ["http://localhost:3000", "http://127.0.0.1:3000"],
      sseMaxConnections: DEFAULT_SSE_MAX_CONNECTIONS,
      sseMaxPerIp: DEFAULT_SSE_MAX_PER_IP,
      sseHeartbeatMs: DEFAULT_SSE_HEARTBEAT_MS,
      metricsEnabled: false,
      metricsToken: null,
      logLevels: [...DEFAULT_LOG_LEVELS],
    });
    expect(config.instanceId.length).toBeGreaterThan(0);
  });

  it("parses explicit values with their real types", () => {
    const config = loadConfig({
      NODE_ENV: "production",
      DATABASE_URL: "postgres://olb:olb@db:5432/olb",
      REDIS_URL: "redis://cache:6379",
      REQUIRE_REDIS: "1",
      PGSSL: "true",
      PORT: "3001",
      MIGRATE_ON_START: "false",
      SESSION_TTL_HOURS: "36",
      SESSION_MAX_DAYS: "10",
      CORS_ORIGIN: "https://olb.example, https://admin.example",
      TRUST_PROXY: "2",
      SSE_MAX_CONNECTIONS: "40",
      SSE_MAX_PER_IP: "4",
      SSE_HEARTBEAT_MS: "5000",
      INSTANCE_ID: "api-1",
      METRICS_ENABLED: "1",
      METRICS_TOKEN: "metrics-secret",
      LOG_LEVEL: "error,warn",
      SETUP_TOKEN: "setup-token-value-123",
      ALLOW_KNOWN_DEMO_PASSWORDS: "true",
    });

    expect(config).toMatchObject({
      isProduction: true,
      port: 3001,
      migrateOnStart: false,
      sessionTtlHours: 36,
      sessionMaxDays: 10,
      requireRedis: true,
      pgSsl: true,
      trustProxyHops: 2,
      sseMaxConnections: 40,
      sseMaxPerIp: 4,
      sseHeartbeatMs: 5000,
      instanceId: "api-1",
      metricsEnabled: true,
      metricsToken: "metrics-secret",
      logLevels: ["error", "warn"],
      setupToken: "setup-token-value-123",
      allowKnownDemoPasswords: true,
    });
  });

  it("requires the database and an explicit CORS allowlist in production", () => {
    try {
      loadConfig({ NODE_ENV: "production" });
      expect.fail("configuration should have failed");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const problems = (error as ConfigError).problems.join("\n");
      expect(problems).toContain(
        "DATABASE_URL is required in production unless ALLOW_MEMORY_STORE=1",
      );
      expect(problems).toContain("CORS_ORIGIN is required in production");
    }
  });

  it("allows the memory store in production only with an explicit opt-in", () => {
    const config = loadConfig({
      NODE_ENV: "production",
      ALLOW_MEMORY_STORE: "1",
      CORS_ORIGIN: "https://olb.example",
    });
    expect(config.databaseUrl).toBeNull();
    expect(config.allowMemoryStore).toBe(true);
  });

  it("requires a metrics token when metrics are enabled in production", () => {
    try {
      loadConfig({
        NODE_ENV: "production",
        DATABASE_URL: "postgres://olb:olb@db:5432/olb",
        CORS_ORIGIN: "https://olb.example",
        METRICS_ENABLED: "1",
      });
      expect.fail("configuration should have failed");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as ConfigError).problems.join("\n")).toContain(
        "METRICS_TOKEN is required when METRICS_ENABLED=1 in production",
      );
    }
  });

  it("parses the Postgres connection timeout", () => {
    expect(loadConfig({ PG_CONNECTION_TIMEOUT_MS: "750" }).pgConnectionTimeoutMs).toBe(750);
    expect(() => loadConfig({ PG_CONNECTION_TIMEOUT_MS: "50" })).toThrow(ConfigError);
  });

  it("defaults the API port to 3001", () => {
    expect(DEFAULT_PORT).toBe(3001);
    expect(loadConfig({}).port).toBe(3001);
  });

  it("rejects a session maximum below the sliding TTL", () => {
    expect(() =>
      loadConfig({ SESSION_TTL_HOURS: "48", SESSION_MAX_DAYS: "1" }),
    ).toThrow(ConfigError);
  });

  it("reports every invalid value at once without echoing secrets", () => {
    try {
      loadConfig({
        NODE_ENV: "staging",
        DATABASE_URL: "mysql://user:supersecret@db/olb",
        REDIS_URL: "http://cache:6379",
        REQUIRE_REDIS: "1",
        PORT: "0",
        SSE_MAX_CONNECTIONS: "-1",
        SSE_MAX_PER_IP: "nope",
        SSE_HEARTBEAT_MS: "500",
        TRUST_PROXY: "gateway",
        METRICS_ENABLED: "sometimes",
        LOG_LEVEL: "loud",
      });
      expect.fail("configuration should have failed");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const problems = (error as ConfigError).problems.join("\n");
      expect(problems).toContain("NODE_ENV");
      expect(problems).toContain("DATABASE_URL");
      expect(problems).toContain("REDIS_URL");
      expect(problems).toContain("REDIS_URL is required when REQUIRE_REDIS");
      expect(problems).toContain("PORT");
      expect(problems).toContain("SSE_MAX_CONNECTIONS");
      expect(problems).toContain("SSE_MAX_PER_IP");
      expect(problems).toContain("SSE_HEARTBEAT_MS");
      expect(problems).toContain("TRUST_PROXY");
      expect(problems).toContain("METRICS_ENABLED");
      expect(problems).toContain("LOG_LEVEL");
      expect(problems).not.toContain("supersecret");
    }
  });

  it("owns the Postgres TLS settings and reads the CA once", () => {
    const dir = mkdtempSync(join(tmpdir(), "olb-config-"));
    try {
      const ca = join(dir, "ca.pem");
      writeFileSync(ca, "-----BEGIN CERTIFICATE-----\ntest\n-----END CERTIFICATE-----\n");

      const config = loadConfig({
        PGSSL: "true",
        PGSSL_REJECT_UNAUTHORIZED: "false",
        PGSSL_CA: ca,
      });
      expect(config.pgSsl).toBe(true);
      expect(config.pgSslRejectUnauthorized).toBe(false);
      expect(config.pgSslCa).toContain("BEGIN CERTIFICATE");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    expect(loadConfig({}).pgSslRejectUnauthorized).toBe(true);
    expect(() => loadConfig({ PGSSL_CA: "/definitely/missing/ca.pem" })).toThrow(
      /PGSSL_CA could not be read/,
    );
  });

  it("accepts the documented TRUST_PROXY spellings and rejects unsafe values", () => {
    expect(loadConfig({ TRUST_PROXY: "true" }).trustProxyHops).toBe(1);
    expect(loadConfig({ TRUST_PROXY: "1" }).trustProxyHops).toBe(1);
    expect(loadConfig({ TRUST_PROXY: "3" }).trustProxyHops).toBe(3);
    expect(loadConfig({ TRUST_PROXY: "false" }).trustProxyHops).toBe(false);
    expect(loadConfig({ TRUST_PROXY: "0" }).trustProxyHops).toBe(false);
    expect(() => loadConfig({ TRUST_PROXY: "33" })).toThrow(ConfigError);
    expect(() => loadConfig({ TRUST_PROXY: "all" })).toThrow(ConfigError);
  });
});
