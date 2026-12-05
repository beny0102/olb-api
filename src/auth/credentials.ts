import { BadRequestException } from "@nestjs/common";

export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 128;
const EMAIL = /^[^\s@]+@[^\s@]+$/;

// Short entries are unreachable because of the length floor, but the list is
// kept explicit: it documents what the policy refuses and catches future
// changes to the floor. Comparison is case-insensitive.
const COMMON_PASSWORDS = new Set([
  "123456789012",
  "1234567890123",
  "12345678901234",
  "abc123456789",
  "admin1234567",
  "administrator",
  "changeme1234",
  "contraseña123",
  "iloveyou1234",
  "letmein12345",
  "password1234",
  "password12345",
  "qwertyuiop123",
  "secretpassword",
  "welcome12345",
]);

/**
 * Admin-set passwords only; login never enforces a policy, so an existing
 * credential keeps working after the rules change. When the account email is
 * known, a password equal to it (or its local part) is rejected.
 */
export function assertPassword(password: string, email?: string): string {
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new BadRequestException(
      `password must be at least ${MIN_PASSWORD_LENGTH} characters`,
    );
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    throw new BadRequestException(
      `password must be at most ${MAX_PASSWORD_LENGTH} characters`,
    );
  }

  const normalized = password.toLowerCase();
  if (COMMON_PASSWORDS.has(normalized)) {
    throw new BadRequestException("password is too common");
  }

  if (email !== undefined) {
    const normalizedEmail = email.trim().toLowerCase();
    const localPart = normalizedEmail.split("@")[0] ?? normalizedEmail;
    if (
      normalizedEmail.length > 0 &&
      (normalized === normalizedEmail || normalized === localPart)
    ) {
      throw new BadRequestException(
        "password must not match the account email",
      );
    }
  }

  return password;
}

/** Basic shape check; the unique constraint and login are the real gates. */
export function assertEmail(email: string): string {
  const trimmed = email.trim();
  if (trimmed.length === 0 || trimmed.length > 254 || !EMAIL.test(trimmed)) {
    throw new BadRequestException("email must be a valid address");
  }
  return trimmed;
}
