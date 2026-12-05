import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import type pg from "pg";
import { AuditLog } from "../audit/audit-log.service.js";
import {
  AUTH_STORE,
  DuplicateAuthRecordError,
  ROLES,
  SCOPE_TYPES,
  type AuthStore,
  type MembershipRecord,
  type PublicUser,
  type Role,
  type ScopeType,
  type UserRecord,
  type UserStatus,
} from "../auth/auth.store.js";
import { normalizeEmail, toPublicUser } from "../auth/auth.service.js";
import {
  assertEmail,
  assertPassword,
  MAX_PASSWORD_LENGTH,
} from "../auth/credentials.js";
import { hashPassword } from "../auth/passwords.js";
import {
  LOGIN_RATE_LIMITER,
  type LoginRateLimiterContract,
} from "../auth/login-rate-limit.js";
import type { AuthContext } from "../auth/auth.service.js";
import { uuidv7 } from "../domain/uuid7.js";
import { LEAGUE_STORE, type LeagueStore } from "../store/league.store.js";
import { PG_POOL } from "../store/pg.js";
import {
  hasSharedTransaction,
  runStoreTransaction,
} from "../store/unit-of-work.js";
import {
  assertKnownFields,
  assertObject,
  isUuidV7,
  patchEnum,
  patchString,
  requiredEnum,
  requiredString,
  requiredUuid,
} from "../admin/catalog.dto.js";
import { MembershipScopeService } from "../memberships/membership-scope.service.js";

const USER_STATUSES = ["active", "disabled"] as const;
const MAX_EMAIL = 254;

export interface CreatedUser {
  user: PublicUser;
  memberships: MembershipRecord[];
}

export interface PasswordChange {
  updated: true;
  sessionsRevoked: number;
}

function valueOr<T>(value: T | undefined, fallback: T): T {
  return value === undefined ? fallback : value;
}

interface MembershipInput {
  scopeType: ScopeType;
  scopeId: string;
  role: Role;
}

/**
 * User and membership administration. Every method starts from the caller's
 * organization, which is the scope of their `org_admin` membership. A user or
 * membership outside that organization answers `404`, never `403`, so the API
 * does not reveal that another deployment/organization has that id.
 */
@Injectable()
export class UsersService {
  constructor(
    @Inject(AUTH_STORE) private readonly auth: AuthStore,
    @Inject(LEAGUE_STORE) private readonly league: LeagueStore,
    @Inject(MembershipScopeService) private readonly scopes: MembershipScopeService,
    @Inject(LOGIN_RATE_LIMITER)
    private readonly loginLimiter: LoginRateLimiterContract,
    @Inject(AuditLog) private readonly audit: AuditLog,
    @Optional() @Inject(PG_POOL) private readonly pool: pg.Pool | null = null,
  ) {}

  async listUsers(auth: AuthContext): Promise<PublicUser[]> {
    const organizationId = this.callerOrganization(auth);
    return this.auth.listUsersByOrganization(
      organizationId,
      await this.organizationScopeIds(organizationId),
    );
  }

  async createUser(auth: AuthContext, body: unknown): Promise<CreatedUser> {
    const organizationId = this.callerOrganization(auth);
    const input = assertObject(body);
    assertKnownFields(input, ["email", "name", "password", "memberships"]);

    const email = normalizeEmail(
      assertEmail(requiredString(input, "email", MAX_EMAIL)),
    );
    const name = requiredString(input, "name");
    const password = assertPassword(
      requiredString(input, "password", MAX_PASSWORD_LENGTH),
      email,
    );
    const membershipInputs = await this.parseMemberships(
      organizationId,
      input.memberships,
    );

    if (await this.auth.getUserByEmail(email)) {
      throw new ConflictException("email already exists");
    }

    const userInput: UserRecord = {
      id: uuidv7(),
      email,
      name,
      passwordHash: await hashPassword(password),
      status: "active",
      createdAt: new Date().toISOString(),
    };

    const transactional = hasSharedTransaction({
      auth: this.auth,
      league: this.league,
      pool: this.pool,
    });
    try {
      return await runStoreTransaction(
        { auth: this.auth, league: this.league, pool: this.pool },
        async (stores) => {
          const created = await stores.auth.createUser(userInput);
          const memberships: MembershipRecord[] = [];
          for (const membership of membershipInputs) {
            memberships.push(
              await stores.auth.upsertMembership({
                id: uuidv7(),
                userId: created.id,
                scopeType: membership.scopeType,
                scopeId: membership.scopeId,
                role: membership.role,
                createdAt: new Date().toISOString(),
              }),
            );
          }
          return { user: toPublicUser(created), memberships };
        },
      );
    } catch (error) {
      if (!transactional) {
        await this.auth.deleteUser(userInput.id).catch(() => undefined);
      }
      if (error instanceof DuplicateAuthRecordError) {
        throw new ConflictException("email already exists");
      }
      throw error;
    }
  }

  async updateUser(
    auth: AuthContext,
    id: string,
    body: unknown,
  ): Promise<PublicUser> {
    const organizationId = this.callerOrganization(auth);
    const user = await this.requireManagedUser(organizationId, id);

    const input = assertObject(body);
    assertKnownFields(input, ["name", "email", "status"]);

    const namePatch = patchString(input, "name");
    const emailPatch = patchString(input, "email", MAX_EMAIL);
    const statusPatch = patchEnum<UserStatus>(input, "status", USER_STATUSES);

    let updated: UserRecord | null;
    try {
      updated = await runStoreTransaction(
        { auth: this.auth, league: this.league, pool: this.pool },
        async (stores) => {
          // Serialise with a concurrent password reset and with another edit.
          // Every value and the disabling transition come from this locked row,
          // not from the read that authorisation used.
          const current = await stores.auth.lockUser(user.id);
          if (!current) return null;

          const name = valueOr(namePatch, current.name);
          const email = normalizeEmail(
            assertEmail(valueOr(emailPatch, current.email)),
          );
          const status = valueOr(statusPatch, current.status);

          if (current.id === auth.user.id && status === "disabled") {
            throw new ConflictException("an admin cannot disable their own account");
          }

          const disabling = current.status === "active" && status === "disabled";
          if (disabling) {
            // A user can administer several organizations. Disabling the
            // account must not strand any of them without an active admin.
            const memberships = await stores.auth.listMemberships(current.id);
            const organizationIds = [
              ...new Set(
                memberships
                  .filter(
                    (membership) =>
                      membership.scopeType === "organization" &&
                      membership.role === "org_admin",
                  )
                  .map((membership) => membership.scopeId),
              ),
            ].sort();
            for (const managedOrganizationId of organizationIds) {
              await stores.auth.lockOrganizationAdminMemberships(
                managedOrganizationId,
              );
              const activeAdmins =
                await stores.auth.countActiveOrganizationAdmins(
                  managedOrganizationId,
                );
              if (activeAdmins <= 1) {
                throw new ConflictException(
                  "cannot disable the last active org_admin of an organization",
                );
              }
            }
          }

          return stores.auth.updateUser({
            id: current.id,
            email,
            name,
            status,
            createdAt: current.createdAt,
          });
        },
      );
    } catch (error) {
      if (error instanceof DuplicateAuthRecordError) {
        throw new ConflictException("email already exists");
      }
      throw error;
    }
    if (!updated) throw new NotFoundException(`user ${id} not found`);
    return toPublicUser(updated);
  }

  async setPassword(
    auth: AuthContext,
    id: string,
    body: unknown,
  ): Promise<PasswordChange> {
    const organizationId = this.callerOrganization(auth);
    const user = await this.requireManagedUser(organizationId, id);

    const input = assertObject(body);
    assertKnownFields(input, ["password"]);
    const password = assertPassword(
      requiredString(input, "password", MAX_PASSWORD_LENGTH),
      user.email,
    );

    const passwordHash = await hashPassword(password);
    const result = await runStoreTransaction(
      { auth: this.auth, league: this.league, pool: this.pool },
      async (stores) => {
        const current = await stores.auth.lockUser(user.id);
        if (!current) return null;
        if (!(await stores.auth.setPasswordHash(current.id, passwordHash))) {
          return null;
        }
        const sessionsRevoked = await stores.auth.revokeSessionsByUser(current.id);
        return { updated: true as const, sessionsRevoked };
      },
    );
    if (!result) {
      throw new NotFoundException(`user ${id} not found`);
    }
    return result;
  }

  /** Clears the per-account login cooldown for a user of the caller's organization. */
  async unlockUser(
    auth: AuthContext,
    id: string,
  ): Promise<{ unlocked: true; userId: string }> {
    const organizationId = this.callerOrganization(auth);
    const user = await this.requireManagedUser(organizationId, id);
    await this.loginLimiter.clearAccountLock(user.email);
    await this.audit.record({
      actorUserId: auth.user.id,
      organizationId,
      action: "user.unlock",
      targetType: "user",
      targetId: user.id,
      metadata: { userId: user.id },
    });
    return { unlocked: true, userId: user.id };
  }

  async listMemberships(
    auth: AuthContext,
    userId?: string,
  ): Promise<MembershipRecord[]> {
    const organizationId = this.callerOrganization(auth);
    if (userId !== undefined) {
      await this.requireManagedUser(organizationId, userId);
    }
    const memberships = await this.auth.listMembershipsByOrganization(
      organizationId,
      await this.organizationScopeIds(organizationId),
    );
    return userId === undefined
      ? memberships
      : memberships.filter((membership) => membership.userId === userId);
  }

  async createMembership(
    auth: AuthContext,
    body: unknown,
  ): Promise<MembershipRecord> {
    const organizationId = this.callerOrganization(auth);
    const input = assertObject(body);
    assertKnownFields(input, ["userId", "scopeType", "scopeId", "role"]);

    const userId = requiredUuid(input, "userId");
    await this.requireManagedUser(organizationId, userId);

    const scopeType = requiredEnum<ScopeType>(input, "scopeType", SCOPE_TYPES);
    const scopeId = requiredUuid(input, "scopeId");
    const role = requiredEnum<Role>(input, "role", ROLES);
    await this.scopes.assertInOrganization(organizationId, scopeType, scopeId);

    return this.auth.upsertMembership({
      id: uuidv7(),
      userId,
      scopeType,
      scopeId,
      role,
      createdAt: new Date().toISOString(),
    });
  }

  async deleteMembership(
    auth: AuthContext,
    id: string,
  ): Promise<{ deleted: true }> {
    const organizationId = this.callerOrganization(auth);
    if (!isUuidV7(id)) throw new NotFoundException(`membership ${id} not found`);
    const membership = await this.auth.getMembershipById(id);
    if (!membership) throw new NotFoundException(`membership ${id} not found`);

    await this.scopes.assertInOrganization(
      organizationId,
      membership.scopeType,
      membership.scopeId,
    );

    if (
      membership.scopeType === "organization" &&
      membership.role === "org_admin"
    ) {
      return runStoreTransaction(
        { auth: this.auth, league: this.league, pool: this.pool },
        async (stores) => {
          await stores.auth.lockOrganizationAdminMemberships(membership.scopeId);
          const current = await stores.auth.getMembershipById(id);
          if (!current) throw new NotFoundException(`membership ${id} not found`);

          const user = await stores.auth.getUserById(current.userId);
          if (user?.status === "active") {
            const activeAdmins =
              await stores.auth.countActiveOrganizationAdmins(current.scopeId);
            if (activeAdmins <= 1) {
              throw new ConflictException(
                "cannot remove the last active org_admin of an organization",
              );
            }
          }

          if (!(await stores.auth.deleteMembership(id))) {
            throw new NotFoundException(`membership ${id} not found`);
          }
          return { deleted: true };
        },
      );
    }

    if (!(await this.auth.deleteMembership(id))) {
      throw new NotFoundException(`membership ${id} not found`);
    }
    return { deleted: true };
  }

  /** The organization of the caller's `org_admin` membership. */
  private callerOrganization(auth: AuthContext): string {
    const membership = auth.memberships.find(
      (row) => row.scopeType === "organization" && row.role === "org_admin",
    );
    if (!membership) {
      throw new ForbiddenException("organization admin role required");
    }
    return membership.scopeId;
  }

  /** Competition and team-season ids that live inside the organization. */
  private async organizationScopeIds(organizationId: string): Promise<string[]> {
    const seasons = await this.league.listSeasons(organizationId);
    const ids: string[] = [];
    for (const season of seasons) {
      const [competitions, teamSeasons] = await Promise.all([
        this.league.listCompetitions(season.id),
        this.league.listTeamSeasonsBySeason(season.id),
      ]);
      ids.push(...competitions.map((row) => row.id));
      ids.push(...teamSeasons.map((row) => row.id));
    }
    return ids;
  }

  /**
   * A user is manageable only when they already hold a scope in the caller's
   * organization. A user with no membership is deliberately unmanageable: an
   * org_admin of any organization could otherwise claim an orphan account by
   * resetting its password. Users of another organization answer `404`.
   */
  private async requireManagedUser(
    organizationId: string,
    userId: string,
  ): Promise<UserRecord> {
    if (!isUuidV7(userId)) throw new NotFoundException(`user ${userId} not found`);
    const user = await this.auth.getUserById(userId);
    if (!user) throw new NotFoundException(`user ${userId} not found`);

    const memberships = await this.auth.listMemberships(user.id);
    const scopeIds = new Set(await this.organizationScopeIds(organizationId));
    const belongs = memberships.some((membership) =>
      membership.scopeType === "organization"
        ? membership.scopeId === organizationId
        : scopeIds.has(membership.scopeId),
    );
    if (!belongs) throw new NotFoundException(`user ${userId} not found`);
    return user;
  }

  private async parseMemberships(
    organizationId: string,
    raw: unknown,
  ): Promise<MembershipInput[]> {
    if (raw === undefined) return [];
    if (!Array.isArray(raw)) {
      throw new BadRequestException("memberships must be an array");
    }

    const memberships: MembershipInput[] = [];
    for (const value of raw) {
      const input = assertObject(value);
      assertKnownFields(input, ["scopeType", "scopeId", "role"]);
      const scopeType = requiredEnum<ScopeType>(input, "scopeType", SCOPE_TYPES);
      const scopeId = requiredUuid(input, "scopeId");
      const role = requiredEnum<Role>(input, "role", ROLES);
      await this.scopes.assertInOrganization(organizationId, scopeType, scopeId);
      memberships.push({ scopeType, scopeId, role });
    }
    return memberships;
  }
}
