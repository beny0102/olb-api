import { BadRequestException } from "@nestjs/common";
import { describe, expect, it } from "vitest";
import {
  assertPassword,
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
} from "../src/auth/credentials.js";

function message(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(BadRequestException);
    return (error as BadRequestException).message;
  }
  throw new Error("expected the password to be rejected");
}

describe("password policy", () => {
  it("requires 12 to 128 characters", () => {
    expect(MIN_PASSWORD_LENGTH).toBe(12);
    expect(MAX_PASSWORD_LENGTH).toBe(128);
    expect(message(() => assertPassword("a".repeat(11)))).toContain("12");
    expect(message(() => assertPassword("a".repeat(129)))).toContain("128");
    expect(assertPassword("a".repeat(12))).toHaveLength(12);
    expect(assertPassword("a".repeat(128))).toHaveLength(128);
  });

  it("rejects the account email and its local part", () => {
    expect(
      message(() => assertPassword("player@example.test", "player@example.test")),
    ).toContain("email");
    expect(
      message(() => assertPassword("PLAYER@EXAMPLE.TEST", "player@example.test")),
    ).toContain("email");
    expect(
      message(() => assertPassword("playerplayer", "playerplayer@example.test")),
    ).toContain("email");
  });

  it("rejects an embedded list of common passwords", () => {
    expect(message(() => assertPassword("password1234"))).toContain("common");
    expect(message(() => assertPassword("Qwertyuiop123"))).toContain("common");
  });

  it("accepts a long passphrase that is not the email", () => {
    expect(assertPassword("correct horse battery staple")).toBe(
      "correct horse battery staple",
    );
  });
});
