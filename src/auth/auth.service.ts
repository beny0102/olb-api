import { createHash, randomBytes } from "node:crypto";
import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  UnauthorizedException,
} from "@nestjs/common";
import { uuidv7 } from "../domain/uuid7.js";
import { AUTH_STORE, type AuthStore, type MembershipRecord, type PublicUser, type UserRecord } from "./auth.store.js";
import { hashPassword, needsPasswordRehash, verifyPassword } from "./passwords.js";

const SESSION_DAYS = 7;
const SESSION_TTL_MS = SESSION_DAYS * 24 * 60 * 60 * 1000;

/**
 * A real hash of a value no account uses. Unknown emails verify against it so
 * the response time does not reveal whether the account exists; the salt and
 * parameters are the current ones, so the cost matches a normal login.
 */
const DUMMY_PASSWORD_HASH =
  "scrypt$N=131072,r=8,p=1$1567145fb31c673ce7ca2c16aa742217" +
  "$07b5231dbfdf70812536b26e02f224d756302a74daf13fef9faf7189f46602ffe" +
  "276c4c0f785750588b059d8f92b523d5ed58581d5419115edc7e347cef2cea0";

export interface AuthContext {
  token: string;
  sessionId: string;
  expiresAt: string;
  user: PublicUser;
  memberships: MembershipRecord[];
}

export interface LoginResult {
  token: string;
  user: PublicUser;
  memberships: MembershipRecord[];
}

/** Email is the login key; case and surrounding spaces are not significant. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function toPublicUser(user: UserRecord): PublicUser {
  const { passwordHash: _passwordHash, ...publicUser } = user;
  return publicUser;
}

function assertLoginBody(body: unknown): { email: string; password: string } {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new BadRequestException("request body must be a JSON object");
  }
  const input = body as Record<string, unknown>;
  const email = input.email;
  const password = input.password;
  if (typeof email !== "string" || email.trim().length === 0) {
    throw new BadRequestException("email must be a non-empty string");
  }
  if (typeof password !== "string" || password.length === 0) {
    throw new BadRequestException("password must be a non-empty string");
  }
  return { email, password };
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(@Inject(AUTH_STORE) private readonly store: AuthStore) {}

  async login(body: unknown): Promise<LoginResult> {
    const { email, password } = assertLoginBody(body);
    const user = await this.store.getUserByEmail(normalizeEmail(email));

    // Unknown email, disabled user and a bad password all answer the same
    // way, and all of them pay for one scrypt verification: a missing account
    // must not be measurably faster than a wrong password.
    const valid = await verifyPassword(
      password,
      user?.passwordHash ?? DUMMY_PASSWORD_HASH,
    );
    if (!user || user.status !== "active" || !valid) {
      throw new UnauthorizedException("invalid credentials");
    }

    // A successful login upgrades a row written with older parameters. This
    // is a compare-and-swap: if an admin reset the password between our read
    // and this write, the old password must not mint a session just because the
    // upgrade lost. Re-read the row and verify the supplied password against
    // the current hash; losing the CAS is fine when the password still matches.
    let authenticated = user;
    if (needsPasswordRehash(user.passwordHash)) {
      let upgraded = true;
      try {
        upgraded = await this.store.setPasswordHashIfCurrent(
          user.id,
          user.passwordHash,
          await hashPassword(password),
        );
      } catch {
        // An unavailable upgrade path must not lock out a valid login; the
        // next successful login retries the write.
        this.logger.warn(`could not upgrade the password hash for user ${user.id}`);
      }
      if (!upgraded) {
        const current = await this.store.getUserById(user.id);
        const stillValid =
          current?.status === "active" &&
          (await verifyPassword(password, current.passwordHash));
        if (!current || !stillValid) {
          this.logger.warn(`password changed during login for user ${user.id}`);
          throw new UnauthorizedException("invalid credentials");
        }
        authenticated = current;
      }
    }

    const token = randomBytes(32).toString("base64url");
    const now = new Date();
    const createdAt = now.toISOString();
    const expiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();

    await this.store.createSession({
      id: uuidv7(),
      userId: authenticated.id,
      tokenHash: hashToken(token),
      createdAt,
      expiresAt,
      revokedAt: null,
    });

    return {
      token,
      user: toPublicUser(user),
      memberships: await this.store.listMemberships(user.id),
    };
  }

  /** Resolves the internal id for a failed-login audit line without exposing PII. */
  async userIdForEmail(email: string): Promise<string | null> {
    return (await this.store.getUserByEmail(normalizeEmail(email)))?.id ?? null;
  }

  async authenticate(
    token: string,
    options: { allowRevoked?: boolean } = {},
  ): Promise<AuthContext | null> {
    if (token.length === 0) return null;

    const session = await this.store.getSessionByTokenHash(hashToken(token));
    if (
      !session ||
      (!options.allowRevoked && session.revokedAt !== null) ||
      Date.parse(session.expiresAt) <= Date.now()
    ) {
      return null;
    }

    const user = await this.store.getUserById(session.userId);
    if (!user || user.status !== "active") return null;

    return {
      token,
      sessionId: session.id,
      expiresAt: session.expiresAt,
      user: toPublicUser(user),
      memberships: await this.store.listMemberships(user.id),
    };
  }

  /** Idempotent: an already revoked or unknown token is not an error. */
  async logout(token: string): Promise<void> {
    await this.store.revokeSession(hashToken(token));
  }
}
