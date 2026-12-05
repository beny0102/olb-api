import { randomBytes, scryptSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  hashPassword,
  needsPasswordRehash,
  PASSWORD_SCRYPT,
  verifyPassword,
} from "../src/auth/passwords.js";

const PASSWORD = "correct horse battery staple";

function legacyHash(password: string): string {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString("hex")}$${scryptSync(password, salt, 64).toString("hex")}`;
}

describe("password hashing", () => {
  it("stores the parameters next to the salt and hash", async () => {
    const stored = await hashPassword(PASSWORD);
    expect(stored).toMatch(
      new RegExp(
        `^scrypt\\$N=${PASSWORD_SCRYPT.N},r=${PASSWORD_SCRYPT.r},p=${PASSWORD_SCRYPT.p}` +
          "\\$[0-9a-f]{32}\\$[0-9a-f]{128}$",
      ),
    );
    expect(await verifyPassword(PASSWORD, stored)).toBe(true);
    expect(await verifyPassword(`${PASSWORD}!`, stored)).toBe(false);
    expect(await verifyPassword(PASSWORD, "not-a-hash")).toBe(false);
  });

  it("verifies the old three-part format without forcing a reset", async () => {
    const stored = legacyHash(PASSWORD);
    expect(await verifyPassword(PASSWORD, stored)).toBe(true);
    expect(await verifyPassword("wrong", stored)).toBe(false);
    expect(needsPasswordRehash(stored)).toBe(true);
  });

  it("does not request a rehash for a current hash", async () => {
    expect(needsPasswordRehash(await hashPassword(PASSWORD))).toBe(false);
  });

  it("runs scrypt off the event loop", async () => {
    let ticked = false;
    const pending = hashPassword(PASSWORD);
    setTimeout(() => {
      ticked = true;
    }, 0);
    await pending;
    expect(ticked).toBe(true);
  });
});
