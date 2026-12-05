import { describe, expect, it } from "vitest";
import { seedPasswordsFromEnv } from "../src/auth/auth-seed.js";

describe("seed passwords", () => {
  it("requires every SEED_*_PASSWORD instead of falling back to a demo value", () => {
    expect(() => seedPasswordsFromEnv({})).toThrow(/SEED_ADMIN_PASSWORD/);

    expect(() =>
      seedPasswordsFromEnv({
        SEED_ADMIN_PASSWORD: "admin-password-1",
        SEED_NORTE_PASSWORD: "norte-password-1",
        SEED_TIBURONES_PASSWORD: "tiburones-password-1",
      }),
    ).toThrow(/SEED_VERIFIER_PASSWORD/);
  });

  it("returns the configured values", () => {
    expect(
      seedPasswordsFromEnv({
        SEED_ADMIN_PASSWORD: "admin-password-1",
        SEED_NORTE_PASSWORD: "norte-password-1",
        SEED_TIBURONES_PASSWORD: "tiburones-password-1",
        SEED_VERIFIER_PASSWORD: "verifier-password-1",
      }),
    ).toEqual({
      admin: "admin-password-1",
      norte: "norte-password-1",
      tiburones: "tiburones-password-1",
      verifier: "verifier-password-1",
    });
  });
});
