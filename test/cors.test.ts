import { describe, expect, it } from "vitest";
import { CORS_EXPOSED_HEADERS, resolveCorsOrigins } from "../src/cors.js";

describe("CORS allowlist", () => {
  it("defaults to local development origins outside production", () => {
    expect(resolveCorsOrigins({})).toEqual([
      "http://localhost:3000",
      "http://127.0.0.1:3000",
    ]);
  });

  it("fails at boot when production has no allowlist", () => {
    expect(() => resolveCorsOrigins({ NODE_ENV: "production" })).toThrow(
      /CORS_ORIGIN is required in production/,
    );
  });

  it("exposes projection, pagination and retry headers to browser clients", () => {
    expect(CORS_EXPOSED_HEADERS).toEqual([
      "X-OLB-Projection",
      "X-Total-Count",
      "Retry-After",
      "X-Request-Id",
    ]);
  });

  it("parses a trimmed comma-separated allowlist", () => {
    expect(
      resolveCorsOrigins({
        NODE_ENV: "production",
        CORS_ORIGIN: "https://olb.example, https://admin.example ",
      }),
    ).toEqual(["https://olb.example", "https://admin.example"]);
  });

  it("rejects an empty or wildcard allowlist", () => {
    expect(() => resolveCorsOrigins({ CORS_ORIGIN: " , " })).toThrow(
      /at least one origin/,
    );
    expect(() => resolveCorsOrigins({ CORS_ORIGIN: "*" })).toThrow(
      /does not accept/,
    );
  });
});
