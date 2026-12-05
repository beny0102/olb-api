import { Logger } from "@nestjs/common";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPool, databaseUrlNeedsTls, poolSslOptions } from "../src/store/pg.js";

describe("createPool", () => {
  const pools: ReturnType<typeof createPool>[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(pools.splice(0).map((pool) => pool.end()));
  });

  it("keeps an idle-client error from terminating the process", async () => {
    vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    const pool = createPool("postgres://olb:olb@127.0.0.1:1/olb");
    pools.push(pool);

    expect(pool.listenerCount("error")).toBe(1);
    expect(() => pool.emit("error", new Error("simulated idle-client failure"))).not.toThrow();
  });

  it("uses the SSL options passed by the application", async () => {
    const pool = createPool("postgres://olb:olb@127.0.0.1:1/olb", {
      rejectUnauthorized: true,
      ca: "test-ca",
    });
    pools.push(pool);

    expect(pool.options.ssl).toEqual({ rejectUnauthorized: true, ca: "test-ca" });
  });

  it("bounds connection checkouts", async () => {
    const pool = createPool("postgres://olb:olb@127.0.0.1:1/olb", undefined, {
      connectionTimeoutMillis: 750,
    });
    pools.push(pool);

    expect(pool.options.connectionTimeoutMillis).toBe(750);
  });

  it("accepts the same PGSSL values as the application config", () => {
    expect(poolSslOptions({ PGSSL: "1" })).toEqual({ rejectUnauthorized: true });
    expect(
      poolSslOptions({ PGSSL: "true", PGSSL_REJECT_UNAUTHORIZED: "false" }),
    ).toEqual({ rejectUnauthorized: false });
    expect(poolSslOptions({ PGSSL: "0" })).toBeUndefined();
  });

  it("recognises remote database hosts that need TLS", () => {
    expect(databaseUrlNeedsTls("postgres://olb:olb@db.example.test:5432/olb")).toBe(true);
    expect(databaseUrlNeedsTls("postgres://olb:olb@127.0.0.1:5432/olb")).toBe(false);
    expect(databaseUrlNeedsTls("postgres://olb:olb@[::1]:5432/olb")).toBe(false);
    expect(databaseUrlNeedsTls("postgresql:///olb?host=/var/run/postgresql")).toBe(false);
  });
});
