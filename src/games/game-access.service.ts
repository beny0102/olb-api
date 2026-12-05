import { BadRequestException, ForbiddenException, Inject, Injectable } from "@nestjs/common";
import type { AuthContext } from "../auth/auth.service.js";
import type { MembershipRecord, Role } from "../auth/auth.store.js";
import { hasAnyRole, hasCompetitionAdmin, hasOrgAdmin, hasTeamRole } from "../auth/scopes.js";
import { isUuidV7 } from "../domain/uuid7.js";
import { GameNotFoundError } from "../store/errors.js";
import { apiError } from "../errors/api-error.js";
import {
  LEAGUE_STORE,
  type LeagueGameRecord,
  type LeagueStore,
} from "../store/league.store.js";
import { EVENT_STORE, type EventStore } from "../store/store.js";

/** Roles that may write game data. The verifier is added for proposals only. */
const SCORING_ROLES: readonly Role[] = ["org_admin", "competition_admin", "team_admin", "scorer"];
const TEAM_SCORING_ROLES: readonly Role[] = ["team_admin", "scorer"];
const PROPOSING_ROLES: readonly Role[] = [...SCORING_ROLES, "verifier"];
const VERIFIER_ONLY_MESSAGE =
  "verifier role can only submit proposals; scoring requires scorer, team, competition or organization role";

function hasAnyMembershipRole(auth: AuthContext, roles: readonly Role[]): boolean {
  return auth.memberships.some((membership) => roles.includes(membership.role));
}

/**
 * Postgres keeps league and legacy games in the same `games` table, so a
 * legacy row is still returned by `LeagueStore.getGame` with every league
 * link set to null. Only a row with at least one league link is catalogued.
 */
export function hasLeagueIdentity(game: LeagueGameRecord): boolean {
  return (
    game.seasonId !== null ||
    game.competitionId !== null ||
    game.homeTeamSeasonId !== null ||
    game.awayTeamSeasonId !== null
  );
}

/**
 * Authorizes the legacy game writes against the league catalog.
 *
 * A game with no league row is legacy: its stamped organization decides the
 * scope. An unclaimed legacy row is read-only until an operator assigns an
 * organization. A catalog game is checked against its season's organization,
 * its competition and the two team seasons.
 */
@Injectable()
export class GameAccessService {
  constructor(
    @Inject(LEAGUE_STORE) private readonly league: LeagueStore,
    @Inject(EVENT_STORE) private readonly events: EventStore,
  ) {}

  assertCanCreate(auth: AuthContext): void {
    if (!hasAnyMembershipRole(auth, SCORING_ROLES)) {
      throw new ForbiddenException("scorer, team, competition or organization role required");
    }
  }

  /**
   * Organization stamped on a legacy game at creation. A caller with several
   * scoring organizations must name one; a caller with one gets it implicitly.
   */
  async resolveCreationOrganization(
    auth: AuthContext,
    requested: unknown,
  ): Promise<string> {
    const organizations = await this.scoringOrganizationIds(auth);
    if (requested !== undefined) {
      if (typeof requested !== "string" || !organizations.includes(requested)) {
        throw new BadRequestException(
          "organizationId must be an organization where the caller has a scoring role",
        );
      }
      return requested;
    }
    if (organizations.length === 0) {
      throw new BadRequestException("organizationId is required");
    }
    if (organizations.length > 1) {
      throw new BadRequestException(
        "organizationId is required when the caller belongs to several organizations",
      );
    }
    return organizations[0]!;
  }

  /**
   * True when an authenticated member of the game's organization, in any role,
   * may read the unredacted event text. Legacy rows created before ownership
   * was stamped have no organization, so only their explicit redactions apply.
   */
  async canSeePrivateText(auth: AuthContext | null, gameId: string): Promise<boolean> {
    if (auth === null || !isUuidV7(gameId)) return false;
    const organizationId = await this.getGameOrganization(gameId);
    if (organizationId === null) return false;
    return this.isMemberOfOrganization(auth, organizationId);
  }

  async assertCanScore(auth: AuthContext, gameId: string): Promise<void> {
    await this.assertGameAccess(auth, gameId, SCORING_ROLES, false);
  }

  async assertCanPropose(auth: AuthContext, gameId: string): Promise<void> {
    await this.assertGameAccess(auth, gameId, PROPOSING_ROLES, true);
  }

  async assertCanResolve(auth: AuthContext, gameId: string): Promise<void> {
    await this.assertGameAccess(auth, gameId, SCORING_ROLES, false);
  }

  private async assertGameAccess(
    auth: AuthContext,
    gameId: string,
    roles: readonly Role[],
    allowVerifier: boolean,
  ): Promise<void> {
    // A malformed id cannot exist, and Postgres would reject the cast before
    // the game-not-found filter could answer 404.
    if (!isUuidV7(gameId)) throw new GameNotFoundError(gameId);

    const game = await this.league.getGame(gameId);

    if (game === null || !hasLeagueIdentity(game)) {
      // Reject a game that exists in neither catalog nor event log before
      // checking roles, so a missing legacy game still answers 404.
      const legacy = await this.events.getGame(gameId);
      if (!legacy) throw new GameNotFoundError(gameId);

      // Legacy rows created before ownership was recorded have no
      // organization to check. They are read-only until an operator claims
      // them; allowing any organization admin to write would cross tenants.
      if (legacy.organizationId === null) {
        throw apiError(
          403,
          "legacy_game_unclaimed",
          "legacy game has no organization; claim it before writing",
        );
      }

      if (await this.isMemberOfOrganization(auth, legacy.organizationId, roles)) return;
      throw new ForbiddenException("game is outside the caller's scope");
    }

    if (await this.canWriteLeagueGame(auth, game, roles, allowVerifier)) return;

    // A verifier is a known role with a proposals-only permission, not a caller
    // that lost its scope. Say so instead of reporting a scope mismatch.
    if (
      !allowVerifier &&
      !hasAnyMembershipRole(auth, SCORING_ROLES) &&
      hasAnyMembershipRole(auth, ["verifier"])
    ) {
      throw new ForbiddenException(VERIFIER_ONLY_MESSAGE);
    }

    throw new ForbiddenException("game is outside the caller's scope");
  }

  private async canWriteLeagueGame(
    auth: AuthContext,
    game: LeagueGameRecord,
    roles: readonly Role[],
    allowVerifier: boolean,
  ): Promise<boolean> {
    if (game.seasonId !== null) {
      const season = await this.league.getSeason(game.seasonId);
      if (season && hasOrgAdmin(auth, season.organizationId)) return true;
    }

    if (game.competitionId !== null) {
      if (hasCompetitionAdmin(auth, game.competitionId)) return true;
      if (allowVerifier && hasAnyRole(auth, "competition", game.competitionId, ["verifier"])) {
        return true;
      }
    }

    for (const teamSeasonId of [game.homeTeamSeasonId, game.awayTeamSeasonId]) {
      if (teamSeasonId !== null && hasTeamRole(auth, teamSeasonId, TEAM_SCORING_ROLES)) {
        return true;
      }
    }

    return false;
  }

  /** Organization that owns the game, catalog or legacy; null when unclaimed. */
  async getGameOrganization(gameId: string): Promise<string | null> {
    const leagueGame = await this.league.getGame(gameId);
    if (leagueGame !== null && hasLeagueIdentity(leagueGame)) {
      return this.leagueGameOrganization(leagueGame);
    }
    const legacy = await this.events.getGame(gameId);
    return legacy?.organizationId ?? null;
  }

  private async leagueGameOrganization(game: LeagueGameRecord): Promise<string | null> {
    if (game.seasonId !== null) {
      const season = await this.league.getSeason(game.seasonId);
      if (season) return season.organizationId;
    }
    if (game.competitionId !== null) {
      const competition = await this.league.getCompetition(game.competitionId);
      if (competition) {
        const season = await this.league.getSeason(competition.seasonId);
        if (season) return season.organizationId;
      }
    }
    for (const teamSeasonId of [game.homeTeamSeasonId, game.awayTeamSeasonId]) {
      if (teamSeasonId === null) continue;
      const teamSeason = await this.league.getTeamSeason(teamSeasonId);
      if (teamSeason) {
        const season = await this.league.getSeason(teamSeason.seasonId);
        if (season) return season.organizationId;
      }
    }
    return null;
  }

  private async isMemberOfOrganization(
    auth: AuthContext,
    organizationId: string,
    roles?: readonly Role[],
  ): Promise<boolean> {
    for (const membership of auth.memberships) {
      if (roles !== undefined && !roles.includes(membership.role)) continue;
      if ((await this.membershipOrganizationId(membership)) === organizationId) return true;
    }
    return false;
  }

  /** Organizations reached by the caller's memberships in one role. */
  async organizationIdsForRole(auth: AuthContext, role: Role): Promise<string[]> {
    const organizations = new Set<string>();
    for (const membership of auth.memberships) {
      if (membership.role !== role) continue;
      const organizationId = await this.membershipOrganizationId(membership);
      if (organizationId !== null) organizations.add(organizationId);
    }
    return [...organizations];
  }

  /**
   * Organizations where the caller may create games, reached through any
   * scoring role whatever its scope. Sorted by name, without duplicates.
   */
  async scoringOrganizations(
    auth: AuthContext,
  ): Promise<Array<{ id: string; name: string }>> {
    const organizationIds = await this.scoringOrganizationIds(auth);
    if (organizationIds.length === 0) return [];
    const selected = new Set(organizationIds);
    return (await this.league.listOrganizations())
      .filter((organization) => selected.has(organization.id))
      .map((organization) => ({
        id: organization.id,
        name: organization.name,
      }));
  }

  private async scoringOrganizationIds(auth: AuthContext): Promise<string[]> {
    const organizations = new Set<string>();
    for (const membership of auth.memberships) {
      if (!SCORING_ROLES.includes(membership.role)) continue;
      const organizationId = await this.membershipOrganizationId(membership);
      if (organizationId !== null) organizations.add(organizationId);
    }
    return [...organizations];
  }

  private async membershipOrganizationId(
    membership: MembershipRecord,
  ): Promise<string | null> {
    if (membership.scopeType === "organization") return membership.scopeId;
    if (membership.scopeType === "competition") {
      const competition = await this.league.getCompetition(membership.scopeId);
      if (!competition) return null;
      const season = await this.league.getSeason(competition.seasonId);
      return season?.organizationId ?? null;
    }
    const teamSeason = await this.league.getTeamSeason(membership.scopeId);
    if (!teamSeason) return null;
    const season = await this.league.getSeason(teamSeason.seasonId);
    return season?.organizationId ?? null;
  }
}
