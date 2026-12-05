import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
  UnauthorizedException,
} from "@nestjs/common";
import type pg from "pg";
import { apiError } from "../errors/api-error.js";
import {
  AUTH_STORE,
  DuplicateAuthRecordError,
  type AuthStore,
  type MembershipRecord,
  type PublicUser,
  type UserRecord,
} from "../auth/auth.store.js";
import { normalizeEmail, toPublicUser } from "../auth/auth.service.js";
import {
  assertEmail,
  assertPassword,
  MAX_PASSWORD_LENGTH,
} from "../auth/credentials.js";
import { hashPassword } from "../auth/passwords.js";
import type { LoginRateLimiterContract } from "../auth/login-rate-limit.js";
import { uuidv7 } from "../domain/uuid7.js";
import { LEAGUE_STORE, type LeagueStore, type OrganizationRecord } from "../store/league.store.js";
import { PG_POOL } from "../store/pg.js";
import {
  hasSharedTransaction,
  runStoreTransaction,
} from "../store/unit-of-work.js";
import {
  assertKnownFields,
  assertObject,
  requiredString,
} from "../admin/catalog.dto.js";
import { removeSetupTokenFile, safeEqual, SETUP_TOKEN_STATE, type SetupTokenState } from "./setup-token.js";

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_SLUG = 80;
const SETUP_ADVISORY_LOCK = "8028900397792195701";
const SETUP_LOCK_WAIT_MS = 2_000;
const SETUP_LOCK_RETRY_MS = 50;

export const SETUP_RATE_LIMITER = Symbol("SETUP_RATE_LIMITER");

export interface SetupResult {
  organization: OrganizationRecord;
  user: PublicUser;
  membership: MembershipRecord;
}

export interface SetupStatus {
  required: boolean;
}

@Injectable()
export class SetupService {
  private readonly logger = new Logger(SetupService.name);
  /** Serializes setup requests so two concurrent calls cannot both win. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    @Inject(AUTH_STORE) private readonly auth: AuthStore,
    @Inject(LEAGUE_STORE) private readonly league: LeagueStore,
    @Inject(SETUP_TOKEN_STATE) private readonly tokenState: SetupTokenState,
    @Inject(SETUP_RATE_LIMITER)
    private readonly limiter: LoginRateLimiterContract,
    @Optional() @Inject(PG_POOL) private readonly pool: pg.Pool | null = null,
  ) {}

  async status(): Promise<SetupStatus> {
    return { required: (await this.auth.countUsers()) === 0 };
  }

  async setup(body: unknown, clientIp: string): Promise<SetupResult> {
    const run = this.queue.then(
      () => this.runSetup(body, clientIp),
      () => this.runSetup(body, clientIp),
    );
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async runSetup(body: unknown, clientIp: string): Promise<SetupResult> {
    await this.consumeAttempt(clientIp);
    return this.withSetupLock(() => this.createFirstAdmin(body));
  }

  /**
   * Postgres replicas share one advisory lock, so only one of them can observe
   * the empty user table and create the first admin. The wait is bounded: a
   * replica that cannot acquire the lock answers 503 instead of hanging a
   * request forever. The memory store has no cross-process peers and relies on
   * the per-instance queue.
   */
  private async withSetupLock<T>(fn: () => Promise<T>): Promise<T> {
    if (this.pool === null) return fn();

    const client = await this.pool.connect();
    let acquired = false;
    try {
      const deadline = Date.now() + SETUP_LOCK_WAIT_MS;
      while (!acquired) {
        const { rows } = await client.query<{ locked: boolean }>(
          "SELECT pg_try_advisory_lock($1) AS locked",
          [SETUP_ADVISORY_LOCK],
        );
        acquired = rows[0]?.locked === true;
        if (!acquired && Date.now() >= deadline) {
          throw apiError(503, "setup_unavailable", "setup temporarily unavailable");
        }
        if (!acquired) {
          await new Promise((resolve) => setTimeout(resolve, SETUP_LOCK_RETRY_MS));
        }
      }
      return await fn();
    } finally {
      if (acquired) {
        await client
          .query("SELECT pg_advisory_unlock($1)", [SETUP_ADVISORY_LOCK])
          .catch(() => undefined);
      }
      client.release();
    }
  }

  private async createFirstAdmin(body: unknown): Promise<SetupResult> {
    if ((await this.auth.countUsers()) > 0) {
      throw new ConflictException("setup already completed");
    }

    const input = assertObject(body);
    assertKnownFields(input, ["token", "organization", "admin"]);

    const token = requiredString(input, "token", 512);
    if (!safeEqual(token, this.tokenState.token)) {
      throw new UnauthorizedException("invalid setup token");
    }

    const organizationInput = assertObject(input.organization);
    assertKnownFields(organizationInput, ["name", "slug"]);
    const adminInput = assertObject(input.admin);
    assertKnownFields(adminInput, ["name", "email", "password"]);

    const organizationName = requiredString(organizationInput, "name");
    const organizationSlug = requiredString(organizationInput, "slug", MAX_SLUG);
    if (!SLUG.test(organizationSlug)) {
      throw new BadRequestException(
        "organization slug must be lowercase kebab-case",
      );
    }
    const adminName = requiredString(adminInput, "name");
    const adminEmail = normalizeEmail(assertEmail(requiredString(adminInput, "email", 254)));
    const adminPassword = assertPassword(
      requiredString(adminInput, "password", MAX_PASSWORD_LENGTH),
      adminEmail,
    );

    const organizations = await this.league.listOrganizations();
    if (organizations.some((row) => row.slug === organizationSlug)) {
      throw new ConflictException(`organization slug ${organizationSlug} already exists`);
    }

    const now = new Date().toISOString();
    const organization: OrganizationRecord = {
      id: uuidv7(),
      name: organizationName,
      slug: organizationSlug,
      createdAt: now,
    };
    const userInput: UserRecord = {
      id: uuidv7(),
      email: adminEmail,
      name: adminName,
      passwordHash: await hashPassword(adminPassword),
      status: "active",
      createdAt: now,
    };
    const membershipInput: MembershipRecord = {
      id: uuidv7(),
      userId: userInput.id,
      scopeType: "organization",
      scopeId: organization.id,
      role: "org_admin",
      createdAt: now,
    };

    // A SQL deployment writes the organization, the admin and the membership
    // on one client, so a failure rolls all three back. The memory stores
    // have no shared transaction and keep the explicit compensation path.
    const transactional = hasSharedTransaction({
      auth: this.auth,
      league: this.league,
      pool: this.pool,
    });
    let createdUserId: string | null = null;
    try {
      const result = await runStoreTransaction(
        { auth: this.auth, league: this.league, pool: this.pool },
        async (stores) => {
          // Re-checked under the same transaction that writes: the advisory
          // lock keeps replicas apart, this keeps the data honest.
          if ((await stores.auth.countUsers()) > 0) {
            throw new ConflictException("setup already completed");
          }
          const rows = await stores.league.listOrganizations();
          if (rows.some((row) => row.slug === organizationSlug)) {
            throw new ConflictException(`organization slug ${organizationSlug} already exists`);
          }

          await stores.league.upsertOrganization(organization);
          const createdUser = await stores.auth.createUser(userInput);
          createdUserId = createdUser.id;
          const membership = await stores.auth.upsertMembership(membershipInput);
          return {
            organization,
            user: toPublicUser(createdUser),
            membership,
          };
        },
      );
      removeSetupTokenFile(this.tokenState, (message) => this.logger.warn(message));
      return result;
    } catch (error) {
      if (!transactional) {
        await this.compensate(organization.id, createdUserId);
      }
      if (error instanceof DuplicateAuthRecordError) {
        throw new ConflictException("email already exists");
      }
      throw error;
    }
  }

  /**
   * Sliding-window limiter: five attempts per minute per IP, counted before
   * the token is compared so a brute-force loop burns its budget either way.
   * The Redis instance is a separate namespace from login but the same
   * implementation, so replicas share the budget when Redis is configured.
   */
  private async consumeAttempt(clientIp: string): Promise<void> {
    try {
      await this.limiter.assertAllowed(clientIp, "setup");
      await this.limiter.recordFailure(clientIp, "setup");
    } catch (error) {
      if (error instanceof HttpException && error.getStatus() === HttpStatus.TOO_MANY_REQUESTS) {
        throw apiError(429, "rate_limited", "too many setup attempts");
      }
      if (error instanceof ServiceUnavailableException) {
        throw apiError(503, "setup_unavailable", "setup temporarily unavailable");
      }
      throw error;
    }
  }

  private async compensate(organizationId: string, userId: string | null): Promise<void> {
    if (userId !== null) {
      await this.auth.deleteUser(userId).catch((error: unknown) => {
        this.logger.error(`setup compensation could not delete user: ${String(error)}`);
      });
    }
    await this.league.deleteOrganization(organizationId).catch((error: unknown) => {
      this.logger.error(
        `setup compensation could not delete organization: ${String(error)}`,
      );
    });
  }
}
