import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { poolSslOptions } from "../src/store/pg.js";

describe("Postgres TLS configuration", () => {
  it("leaves TLS off unless PGSSL is true", () => {
    expect(poolSslOptions({})).toBeUndefined();
    expect(poolSslOptions({ PGSSL: "false" })).toBeUndefined();
  });

  it("verifies the server certificate by default", () => {
    expect(poolSslOptions({ PGSSL: "true" })).toEqual({ rejectUnauthorized: true });
  });

  it("allows an explicit opt-out and a CA file", () => {
    const dir = mkdtempSync(join(tmpdir(), "olb-pgssl-"));
    try {
      const ca = join(dir, "ca.pem");
      writeFileSync(ca, "-----BEGIN CERTIFICATE-----\ntest\n-----END CERTIFICATE-----\n");

      expect(
        poolSslOptions({ PGSSL: "true", PGSSL_REJECT_UNAUTHORIZED: "false" }),
      ).toEqual({ rejectUnauthorized: false });
      expect(poolSslOptions({ PGSSL: "true", PGSSL_CA: ca })).toEqual({
        rejectUnauthorized: true,
        ca: "-----BEGIN CERTIFICATE-----\ntest\n-----END CERTIFICATE-----\n",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails loudly when the CA file cannot be read", () => {
    expect(() =>
      poolSslOptions({ PGSSL: "true", PGSSL_CA: "/definitely/missing/ca.pem" }),
    ).toThrow();
  });
});
