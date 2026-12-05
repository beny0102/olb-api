import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import type { Pool } from "pg";
import { AuditLog } from "../audit/audit-log.service.js";
import type { AuthContext } from "../auth/auth.service.js";
import { uuidv7 } from "../domain/uuid7.js";
import { apiError } from "../errors/api-error.js";
import { assertSlug } from "../slug.js";
import {
  hasCompetitionAdmin,
  hasOrgAdmin,
  hasTeamRole,
  ScopesService,
} from "../auth/scopes.js";
import {
  LEAGUE_STORE,
  type CompetitionKind,
  type CompetitionRecord,
  type GameCoverage,
  type GameDataSource,
  type LeagueGameRecord,
  type LeagueStore,
  type OrganizationRecord,
  type PageOptions,
  type PlayerRecord,
  type RosterEntryRecord,
  type RosterImportRowInput,
  type RosterStatus,
  type SeasonRecord,
  type SeasonStatus,
  type TeamRecord,
  type TeamSeasonRecord,
} from "../store/league.store.js";
import { PG_POOL } from "../store/pg.js";
import { EVENT_STORE, type EventStore } from "../store/store.js";
import { CatalogAccessService } from "./catalog-access.service.js";
import {
  assertArray,
  assertKnownFields,
  assertObject,
  COMPETITION_KINDS,
  COVERAGES,
  DATA_SOURCES,
  hasField,
  isUuidV7,
  MAX_ABBREVIATION,
  MAX_JERSEY,
  MAX_POSITION,
  MAX_SLUG,
  MAX_VENUE,
  optionalBoolean,
  optionalDate,
  optionalEnum,
  optionalInteger,
  optionalString,
  optionalTimestamp,
  optionalUuid,
  patchEnum,
  patchInteger,
  patchNullableDate,
  patchNullableString,
  patchNullableTimestamp,
  patchNullableUuid,
  patchString,
  requiredEnum,
  requiredInteger,
  requiredString,
  requiredUuid,
  ROSTER_STATUSES,
  SEASON_STATUSES,
} from "./catalog.dto.js";

function valueOr<T>(value: T | undefined, fallback: T): T {
  return value === undefined ? fallback : value;
}

/**
 * League admin writes. Reads stay public; every method here receives the
 * authenticated context and checks the scope before touching the catalog.
 * The legacy game-event writes are deliberately still open until D2.
 */
@Injectable()
export class AdminService {
  constructor(
    @Inject(LEAGUE_STORE) private readonly league: LeagueStore,
    @Inject(ScopesService) private readonly scopes: ScopesService,
    @Inject(CatalogAccessService) private readonly access: CatalogAccessService,
    @Inject(EVENT_STORE) private readonly events: EventStore,
    @Inject(AuditLog) private readonly audit: AuditLog,
    @Optional() @Inject(PG_POOL) private readonly pool: Pool | null = null,
  ) {}

  async listOrganizations(
    auth: AuthContext,
    page?: PageOptions,
  ): Promise<OrganizationRecord[]> {
    const organizations = await this.access.organizationsFor(auth);
    if (page === undefined) return organizations;
    const offset = page.offset ?? 0;
    return page.limit === undefined
      ? organizations.slice(offset)
      : organizations.slice(offset, offset + page.limit);
  }

  async countOrganizations(auth: AuthContext): Promise<number> {
    return (await this.access.organizationsFor(auth)).length;
  }

  /** Teams of the organization, ordered by name by the store. */
  async listOrganizationTeams(
    auth: AuthContext,
    id: string,
    page?: PageOptions,
  ): Promise<TeamRecord[]> {
    const organization = await this.requireOrganizationV7(id);
    this.scopes.assertOrgAdmin(auth, organization.id);
    return this.league.listTeamsByOrganization(organization.id, page);
  }

  async countOrganizationTeams(auth: AuthContext, id: string): Promise<number> {
    const organization = await this.requireOrganizationV7(id);
    this.scopes.assertOrgAdmin(auth, organization.id);
    return this.league.countTeamsByOrganization(organization.id);
  }

  /** Players of the organization, ordered by last name then first name. */
  async listOrganizationPlayers(
    auth: AuthContext,
    id: string,
    page?: PageOptions,
  ): Promise<PlayerRecord[]> {
    const organization = await this.requireOrganizationV7(id);
    this.scopes.assertOrgAdmin(auth, organization.id);
    return this.league.listPlayersByOrganization(organization.id, page);
  }

  async countOrganizationPlayers(
    auth: AuthContext,
    id: string,
  ): Promise<number> {
    const organization = await this.requireOrganizationV7(id);
    this.scopes.assertOrgAdmin(auth, organization.id);
    return this.league.countPlayersByOrganization(organization.id);
  }

  async updateOrganization(
    auth: AuthContext,
    id: string,
    body: unknown,
  ): Promise<OrganizationRecord> {
    const organization = await this.requireOrganization(id);
    this.scopes.assertOrgAdmin(auth, organization.id);

    const input = assertObject(body);
    assertKnownFields(input, ["name", "slug"]);

    const name = valueOr(patchString(input, "name"), organization.name);
    const slug = assertSlug(
      valueOr(patchString(input, "slug", MAX_SLUG), organization.slug),
      "slug",
    );

    // The unique index is the authority; a concurrent writer cannot slip
    // between a check and this update. The exception filter maps 23505 to 409.
    const updated = await this.league.updateOrganization({
      ...organization,
      name,
      slug,
    });
    if (!updated) throw new NotFoundException(`organization ${id} not found`);
    return updated;
  }

  async createSeason(auth: AuthContext, body: unknown): Promise<SeasonRecord> {
    const input = assertObject(body);
    const organizationId = requiredUuid(input, "organizationId");
    await this.requireOrganization(organizationId);
    this.scopes.assertOrgAdmin(auth, organizationId);

    const name = requiredString(input, "name");
    const year = requiredInteger(input, "year", 1900, 9999);
    const status = requiredEnum<SeasonStatus>(input, "status", SEASON_STATUSES);

    // `seasons(organization_id, year)` is unique; conflicts surface as 409.
    const season = await this.league.upsertSeason({
      id: uuidv7(),
      organizationId,
      name,
      year,
      status,
      startsOn: optionalDate(input, "startsOn"),
      endsOn: optionalDate(input, "endsOn"),
    });

    if (season.status === "active") {
      await this.league.archiveActiveSeasons(organizationId, season.id);
    }

    return season;
  }

  async updateSeason(
    auth: AuthContext,
    id: string,
    body: unknown,
  ): Promise<SeasonRecord> {
    const season = await this.requireSeason(id);
    this.scopes.assertOrgAdmin(auth, season.organizationId);

    const input = assertObject(body);
    assertKnownFields(input, ["name", "year", "status", "startsOn", "endsOn"]);

    const name = valueOr(patchString(input, "name"), season.name);
    const year = valueOr(patchInteger(input, "year", 1900, 9999), season.year);
    const status = valueOr(
      patchEnum<SeasonStatus>(input, "status", SEASON_STATUSES),
      season.status,
    );
    const startsOn = valueOr(patchNullableDate(input, "startsOn"), season.startsOn);
    const endsOn = valueOr(patchNullableDate(input, "endsOn"), season.endsOn);

    // The `(organization_id, year)` unique index maps to 409 in the filter.
    const updated = await this.league.updateSeason({
      ...season,
      name,
      year,
      status,
      startsOn,
      endsOn,
    });
    if (!updated) throw new NotFoundException(`season ${id} not found`);

    if (updated.status === "active") {
      await this.league.archiveActiveSeasons(season.organizationId, updated.id);
    }
    return updated;
  }

  async deleteSeason(auth: AuthContext, id: string): Promise<{ deleted: true }> {
    const season = await this.requireSeason(id);
    this.scopes.assertOrgAdmin(auth, season.organizationId);

    const competitions = await this.league.listCompetitions(season.id);
    const teamSeasons = await this.league.listTeamSeasonsBySeason(season.id);
    const games = await this.league.listGames(season.id);
    if (competitions.length > 0 || teamSeasons.length > 0 || games.length > 0) {
      throw new ConflictException("season still has competitions, team seasons or games");
    }

    if (!(await this.league.deleteSeason(season.id))) {
      throw new NotFoundException(`season ${id} not found`);
    }
    return { deleted: true };
  }

  async createCompetition(auth: AuthContext, body: unknown): Promise<CompetitionRecord> {
    const input = assertObject(body);
    const seasonId = requiredUuid(input, "seasonId");
    const season = await this.requireSeason(seasonId);

    if (!hasOrgAdmin(auth, season.organizationId)) {
      const seasonCompetitions = await this.league.listCompetitions(season.id);
      if (!seasonCompetitions.some((competition) => hasCompetitionAdmin(auth, competition.id))) {
        throw new ForbiddenException("organization or competition admin role required");
      }
    }

    const parentId = optionalUuid(input, "parentId");
    if (parentId !== null) {
      const parent = await this.requireCompetition(parentId);
      if (parent.seasonId !== season.id) {
        throw new BadRequestException("parentId must belong to the same season");
      }
    }

    return this.league.upsertCompetition({
      id: uuidv7(),
      seasonId: season.id,
      parentId,
      name: requiredString(input, "name"),
      kind: requiredEnum<CompetitionKind>(input, "kind", COMPETITION_KINDS),
      level: optionalInteger(input, "level", 1, 0, 100),
      sortOrder: optionalInteger(input, "sortOrder", 0, -10000, 10000),
    });
  }

  async updateCompetition(
    auth: AuthContext,
    id: string,
    body: unknown,
  ): Promise<CompetitionRecord> {
    const competition = await this.requireCompetition(id);
    const season = await this.requireSeason(competition.seasonId);
    this.access.assertCompetitionManager(auth, season, competition);

    const input = assertObject(body);
    assertKnownFields(input, ["name", "kind", "parentId", "sortOrder"]);

    const name = valueOr(patchString(input, "name"), competition.name);
    const kind = valueOr(
      patchEnum<CompetitionKind>(input, "kind", COMPETITION_KINDS),
      competition.kind,
    );
    const parentId = valueOr(
      patchNullableUuid(input, "parentId"),
      competition.parentId,
    );
    const sortOrder = valueOr(
      patchInteger(input, "sortOrder", -10000, 10000),
      competition.sortOrder,
    );

    if (parentId !== null) {
      if (parentId === competition.id) {
        throw new BadRequestException("parentId cannot reference the competition itself");
      }
      const parent = await this.requireCompetition(parentId);
      if (parent.seasonId !== competition.seasonId) {
        throw new BadRequestException("parentId must belong to the same season");
      }
      await this.assertNoParentCycle(parentId, competition.id);
    }

    const updated = await this.league.updateCompetition({
      ...competition,
      parentId,
      name,
      kind,
      sortOrder,
    });
    if (!updated) throw new NotFoundException(`competition ${id} not found`);
    return updated;
  }

  async deleteCompetition(
    auth: AuthContext,
    id: string,
  ): Promise<{ deleted: true }> {
    const competition = await this.requireCompetition(id);
    const season = await this.requireSeason(competition.seasonId);
    this.scopes.assertOrgAdmin(auth, season.organizationId);

    const teamSeasons = await this.league.listTeams(competition.id);
    const games = await this.league.listGames(season.id, competition.id);
    if (teamSeasons.length > 0 || games.length > 0) {
      throw new ConflictException("competition still has team seasons or games");
    }

    if (!(await this.league.deleteCompetition(competition.id))) {
      throw new NotFoundException(`competition ${id} not found`);
    }
    return { deleted: true };
  }

  async createTeam(auth: AuthContext, body: unknown): Promise<TeamRecord> {
    const input = assertObject(body);
    const organizationId = requiredUuid(input, "organizationId");
    await this.requireOrganization(organizationId);
    this.scopes.assertOrgAdmin(auth, organizationId);

    const slug = assertSlug(requiredString(input, "slug", MAX_SLUG), "slug");

    // `teams.slug` is unique; the filter answers 409 without a read-then-write.
    return this.league.upsertTeam({
      id: uuidv7(),
      organizationId,
      name: requiredString(input, "name"),
      slug,
      abbreviation: optionalString(input, "abbreviation", MAX_ABBREVIATION),
      createdAt: new Date().toISOString(),
    });
  }

  async updateTeam(auth: AuthContext, id: string, body: unknown): Promise<TeamRecord> {
    const team = await this.requireTeam(id);
    this.scopes.assertOrgAdmin(auth, team.organizationId);

    const input = assertObject(body);
    assertKnownFields(input, ["name", "slug", "abbreviation"]);

    const name = valueOr(patchString(input, "name"), team.name);
    const slug = assertSlug(
      valueOr(patchString(input, "slug", MAX_SLUG), team.slug),
      "slug",
    );
    const abbreviation = valueOr(
      patchNullableString(input, "abbreviation", MAX_ABBREVIATION),
      team.abbreviation,
    );

    // `teams.slug` is unique; the filter maps a collision to 409.
    const updated = await this.league.updateTeam({
      ...team,
      name,
      slug,
      abbreviation,
    });
    if (!updated) throw new NotFoundException(`team ${id} not found`);
    return updated;
  }

  async deleteTeam(auth: AuthContext, id: string): Promise<{ deleted: true }> {
    const team = await this.requireTeam(id);
    this.scopes.assertOrgAdmin(auth, team.organizationId);

    const teamSeasons = await this.league.listTeamSeasonsByTeam(team.id);
    if (teamSeasons.length > 0) {
      throw new ConflictException("team still has team seasons");
    }

    if (!(await this.league.deleteTeam(team.id))) {
      throw new NotFoundException(`team ${id} not found`);
    }
    return { deleted: true };
  }

  async createTeamSeason(auth: AuthContext, body: unknown): Promise<TeamSeasonRecord> {
    const input = assertObject(body);
    const teamId = requiredUuid(input, "teamId");
    const seasonId = requiredUuid(input, "seasonId");
    const competitionId = requiredUuid(input, "competitionId");

    const team = await this.requireTeam(teamId);
    const season = await this.requireSeason(seasonId);
    const competition = await this.requireCompetition(competitionId);

    if (competition.seasonId !== season.id) {
      throw new BadRequestException("competitionId must belong to the same season");
    }
    if (team.organizationId !== season.organizationId) {
      throw new BadRequestException("teamId must belong to the season's organization");
    }
    if (
      !hasOrgAdmin(auth, season.organizationId) &&
      !hasCompetitionAdmin(auth, competition.id)
    ) {
      throw new ForbiddenException("organization or competition admin role required");
    }

    return this.league.upsertTeamSeason({
      id: uuidv7(),
      teamId: team.id,
      seasonId: season.id,
      competitionId: competition.id,
      name: optionalString(input, "name") ?? team.name,
      abbreviation:
        optionalString(input, "abbreviation", MAX_ABBREVIATION) ?? team.abbreviation,
    });
  }

  async updateTeamSeason(
    auth: AuthContext,
    id: string,
    body: unknown,
  ): Promise<TeamSeasonRecord> {
    const teamSeason = await this.requireTeamSeason(id);
    const season = await this.requireSeason(teamSeason.seasonId);
    this.access.assertTeamSeasonManager(auth, season, teamSeason);

    const input = assertObject(body);
    assertKnownFields(input, ["name", "abbreviation", "competitionId"]);

    const name = valueOr(patchString(input, "name"), teamSeason.name);
    const abbreviation = valueOr(
      patchNullableString(input, "abbreviation", MAX_ABBREVIATION),
      teamSeason.abbreviation,
    );
    const competitionId = valueOr(
      patchNullableUuid(input, "competitionId"),
      teamSeason.competitionId,
    );

    if (competitionId !== teamSeason.competitionId) {
      if (competitionId !== null) {
        const target = await this.requireCompetition(competitionId);
        if (target.seasonId !== teamSeason.seasonId) {
          throw new BadRequestException("competitionId must belong to the same season");
        }
        this.access.assertTeamSeasonMove(auth, season, teamSeason, target);
      } else {
        this.scopes.assertOrgAdmin(auth, season.organizationId);
      }
    }

    // `(season_id, name)` is unique; the filter maps a collision to 409.
    const updated = await this.league.updateTeamSeason({
      ...teamSeason,
      competitionId,
      name,
      abbreviation,
    });
    if (!updated) throw new NotFoundException(`team season ${id} not found`);
    return updated;
  }

  async deleteTeamSeason(
    auth: AuthContext,
    id: string,
  ): Promise<{ deleted: true }> {
    const teamSeason = await this.requireTeamSeason(id);
    const season = await this.requireSeason(teamSeason.seasonId);
    this.scopes.assertOrgAdmin(auth, season.organizationId);

    const games = await this.league.listGamesByTeamSeason(teamSeason.id);
    if (games.length > 0) {
      throw new ConflictException("team season still has games");
    }

    if (!(await this.league.deleteTeamSeason(teamSeason.id))) {
      throw new NotFoundException(`team season ${id} not found`);
    }
    return { deleted: true };
  }

  async getTeamSeason(auth: AuthContext, id: string) {
    const teamSeason = await this.requireTeamSeason(id);
    const season = await this.requireSeason(teamSeason.seasonId);
    const organizations = await this.access.organizationsFor(auth);
    if (!organizations.some((organization) => organization.id === season.organizationId)) {
      throw new ForbiddenException("organization membership required");
    }

    const roster = await this.league.listRoster(teamSeason.id);
    // Roster names are personal data: only the organisation admin and the
    // staff of this exact team season see them. Everyone else with access to
    // the admin surface gets the same public label the viewer uses.
    const canSeeNames =
      hasOrgAdmin(auth, season.organizationId) ||
      hasTeamRole(auth, teamSeason.id, ["team_admin", "scorer"]);
    return {
      teamSeason,
      roster: roster.map((entry) =>
        canSeeNames || entry.namePublic
          ? entry
          : { ...entry, firstName: "", lastName: "" },
      ),
      identified: canSeeNames || roster.every((entry) => entry.namePublic),
    };
  }

  async createPlayer(auth: AuthContext, body: unknown): Promise<PlayerRecord> {
    const input = assertObject(body);
    const organizationId = requiredUuid(input, "organizationId");
    await this.requireOrganization(organizationId);
    this.scopes.assertOrgAdmin(auth, organizationId);

    return this.league.upsertPlayer({
      id: uuidv7(),
      organizationId,
      firstName: requiredString(input, "firstName"),
      lastName: requiredString(input, "lastName"),
      namePublic: false,
      createdAt: new Date().toISOString(),
    });
  }

  async updatePlayer(
    auth: AuthContext,
    id: string,
    body: unknown,
  ): Promise<PlayerRecord> {
    const player = await this.requirePlayer(id);
    this.scopes.assertOrgAdmin(auth, player.organizationId);

    const input = assertObject(body);
    assertKnownFields(input, ["firstName", "lastName"]);

    const updated = await this.league.updatePlayer({
      ...player,
      firstName: valueOr(patchString(input, "firstName"), player.firstName),
      lastName: valueOr(patchString(input, "lastName"), player.lastName),
    });
    if (!updated) throw new NotFoundException(`player ${id} not found`);
    return updated;
  }

  async getNameConsent(auth: AuthContext, id: string) {
    const player = await this.requirePlayer(id);
    this.scopes.assertOrgAdmin(auth, player.organizationId);
    const consent = await this.league.getActiveNameConsent(player.id);
    return { playerId: player.id, namePublic: player.namePublic, consent };
  }

  async grantNameConsent(auth: AuthContext, id: string, body: unknown) {
    const player = await this.requirePlayer(id);
    this.scopes.assertOrgAdmin(auth, player.organizationId);

    const input = assertObject(body);
    assertKnownFields(input, ["guardianName", "relationship"]);
    try {
      return await this.league.transaction(async (store, context) => {
        const active = await store.getActiveNameConsent(player.id);
        if (active) {
          throw new ConflictException("player already has an active public-name consent");
        }
        const consent = await store.createNameConsent({
          id: uuidv7(),
          playerId: player.id,
          scope: "public_name",
          guardianName: requiredString(input, "guardianName"),
          relationship: optionalString(input, "relationship", 80),
          grantedAt: new Date().toISOString(),
          revokedAt: null,
          recordedBy: auth.user.id,
        });
        await this.audit.record(
          {
            actorUserId: auth.user.id,
            organizationId: player.organizationId,
            action: "consent.grant",
            targetType: "player",
            targetId: player.id,
            metadata: { playerId: player.id, scope: "public_name" },
          },
          context.audit ?? undefined,
        );
        return consent;
      });
    } catch (error) {
      if ((error as { code?: string }).code === "23505") {
        throw new ConflictException("player already has an active public-name consent");
      }
      throw error;
    }
  }

  async revokeNameConsent(auth: AuthContext, id: string) {
    const player = await this.requirePlayer(id);
    this.scopes.assertOrgAdmin(auth, player.organizationId);

    return await this.league.transaction(async (store, context) => {
      const revoked = await store.revokeNameConsents(
        player.id,
        new Date().toISOString(),
      );
      await this.audit.record(
        {
          actorUserId: auth.user.id,
          organizationId: player.organizationId,
          action: "consent.revoke",
          targetType: "player",
          targetId: player.id,
          metadata: { playerId: player.id, revoked },
        },
        context.audit ?? undefined,
      );
      return { playerId: player.id, namePublic: false, revoked };
    });
  }

  async eraseGuardianData(auth: AuthContext, id: string) {
    const player = await this.requirePlayer(id);
    this.scopes.assertOrgAdmin(auth, player.organizationId);

    return await this.league.transaction(async (store, context) => {
      if (await store.getActiveNameConsent(player.id)) {
        throw new ConflictException(
          "guardian data cannot be erased while consent is active; revoke it first",
        );
      }
      const cleared = await store.clearGuardianData(player.id);
      await this.audit.record(
        {
          actorUserId: auth.user.id,
          organizationId: player.organizationId,
          action: "guardian.erase",
          targetType: "player",
          targetId: player.id,
          metadata: { playerId: player.id, cleared },
        },
        context.audit ?? undefined,
      );
      return { playerId: player.id, namePublic: player.namePublic, cleared };
    });
  }

  async deletePlayer(
    auth: AuthContext,
    id: string,
    force: boolean,
  ): Promise<{ deleted: true; rosterEntriesDeleted: number }> {
    const player = await this.requirePlayer(id);
    this.scopes.assertOrgAdmin(auth, player.organizationId);

    return await this.league.transaction(async (store, context) => {
      const rosterEntries = await store.listRosterByPlayer(player.id);
      if (rosterEntries.length > 0 && !force) {
        throw new ConflictException("player still has roster entries; use force=true");
      }

      const rosterEntriesDeleted = force
        ? await store.deleteRosterEntriesByPlayer(player.id)
        : 0;
      if (!(await store.deletePlayer(player.id))) {
        throw new NotFoundException(`player ${id} not found`);
      }
      await this.audit.record(
        {
          actorUserId: auth.user.id,
          organizationId: player.organizationId,
          action: force ? "player.force_delete" : "player.delete",
          targetType: "player",
          targetId: player.id,
          metadata: { force, rosterEntriesDeleted },
        },
        context.audit ?? undefined,
      );
      return { deleted: true, rosterEntriesDeleted };
    });
  }

  async createRosterEntry(auth: AuthContext, body: unknown): Promise<RosterEntryRecord> {
    const input = assertObject(body);
    const teamSeasonId = requiredUuid(input, "teamSeasonId");
    const playerId = requiredUuid(input, "playerId");

    const teamSeason = await this.requireTeamSeason(teamSeasonId);
    const player = await this.requirePlayer(playerId);
    const team = await this.requireTeam(teamSeason.teamId);
    const season = await this.requireSeason(teamSeason.seasonId);

    if (player.organizationId !== team.organizationId) {
      throw new BadRequestException("playerId must belong to the team's organization");
    }

    this.access.assertRosterManager(auth, season, teamSeason);

    return this.league.upsertRosterEntry({
      id: uuidv7(),
      teamSeasonId: teamSeason.id,
      playerId: player.id,
      jersey: optionalString(input, "jersey", MAX_JERSEY),
      primaryPosition: optionalString(input, "primaryPosition", MAX_POSITION),
      eligibilityStart: optionalDate(input, "eligibilityStart"),
      eligibilityEnd: optionalDate(input, "eligibilityEnd"),
      status: optionalEnum<RosterStatus>(input, "status", ROSTER_STATUSES, "active"),
    });
  }

  async updateRosterEntry(
    auth: AuthContext,
    id: string,
    body: unknown,
  ): Promise<RosterEntryRecord> {
    const entry = await this.requireRosterEntry(id);
    const teamSeason = await this.requireTeamSeason(entry.teamSeasonId);
    const season = await this.requireSeason(teamSeason.seasonId);
    this.access.assertRosterManager(auth, season, teamSeason);

    const input = assertObject(body);
    assertKnownFields(input, [
      "jersey",
      "primaryPosition",
      "eligibilityStart",
      "eligibilityEnd",
      "status",
    ]);

    const updated = await this.league.updateRosterEntry({
      ...entry,
      jersey: valueOr(patchNullableString(input, "jersey", MAX_JERSEY), entry.jersey),
      primaryPosition: valueOr(
        patchNullableString(input, "primaryPosition", MAX_POSITION),
        entry.primaryPosition,
      ),
      eligibilityStart: valueOr(
        patchNullableDate(input, "eligibilityStart"),
        entry.eligibilityStart,
      ),
      eligibilityEnd: valueOr(
        patchNullableDate(input, "eligibilityEnd"),
        entry.eligibilityEnd,
      ),
      status: valueOr(
        patchEnum<RosterStatus>(input, "status", ROSTER_STATUSES),
        entry.status,
      ),
    });
    if (!updated) throw new NotFoundException(`roster entry ${id} not found`);
    return updated;
  }

  async deleteRosterEntry(
    auth: AuthContext,
    id: string,
  ): Promise<{ deleted: true }> {
    const entry = await this.requireRosterEntry(id);
    const teamSeason = await this.requireTeamSeason(entry.teamSeasonId);
    const season = await this.requireSeason(teamSeason.seasonId);
    this.access.assertRosterManager(auth, season, teamSeason);

    if (!(await this.league.deleteRosterEntry(entry.id))) {
      throw new NotFoundException(`roster entry ${id} not found`);
    }
    return { deleted: true };
  }

  async importRoster(
    auth: AuthContext,
    teamSeasonId: string,
    body: unknown,
  ) {
    const teamSeason = await this.requireTeamSeason(teamSeasonId);
    const season = await this.requireSeason(teamSeason.seasonId);
    this.access.assertRosterManager(auth, season, teamSeason);

    const input = assertObject(body);
    assertKnownFields(input, ["rows", "dryRun"]);
    const rawRows = assertArray(input, "rows");
    const dryRun = optionalBoolean(input, "dryRun", false);

    const rows: RosterImportRowInput[] = [];
    const seen = new Set<string>();
    for (const raw of rawRows) {
      const row = assertObject(raw);
      assertKnownFields(row, [
        "firstName",
        "lastName",
        "jersey",
        "primaryPosition",
        "eligibilityStart",
        "eligibilityEnd",
        "status",
      ]);
      const firstName = requiredString(row, "firstName");
      const lastName = requiredString(row, "lastName");
      const key = `${firstName.toLowerCase()}\u0000${lastName.toLowerCase()}`;
      if (seen.has(key)) {
        throw new BadRequestException(
          `duplicate roster row for ${firstName} ${lastName}`,
        );
      }
      seen.add(key);
      rows.push({
        firstName,
        lastName,
        jersey: optionalString(row, "jersey", MAX_JERSEY),
        primaryPosition: optionalString(row, "primaryPosition", MAX_POSITION),
        eligibilityStart: optionalDate(row, "eligibilityStart"),
        eligibilityEnd: optionalDate(row, "eligibilityEnd"),
        status: optionalEnum<RosterStatus>(row, "status", ROSTER_STATUSES, "active"),
      });
    }

    return this.league.importRoster({
      teamSeasonId: teamSeason.id,
      organizationId: season.organizationId,
      dryRun,
      rows,
    });
  }

  async createGame(auth: AuthContext, body: unknown): Promise<LeagueGameRecord> {
    const input = assertObject(body);
    const seasonId = requiredUuid(input, "seasonId");
    const competitionId = requiredUuid(input, "competitionId");
    const homeTeamSeasonId = requiredUuid(input, "homeTeamSeasonId");
    const awayTeamSeasonId = requiredUuid(input, "awayTeamSeasonId");

    const season = await this.requireSeason(seasonId);
    const competition = await this.requireCompetition(competitionId);
    const home = await this.requireTeamSeason(homeTeamSeasonId);
    const away = await this.requireTeamSeason(awayTeamSeasonId);

    if (competition.seasonId !== season.id) {
      throw new BadRequestException("competitionId must belong to the same season");
    }

    for (const [key, teamSeason] of [
      ["homeTeamSeasonId", home],
      ["awayTeamSeasonId", away],
    ] as const) {
      if (teamSeason.seasonId !== season.id) {
        throw new BadRequestException(`${key} must belong to the same season`);
      }
      if (teamSeason.competitionId !== competition.id) {
        throw new BadRequestException(`${key} must belong to the same competition`);
      }
    }

    if (home.id === away.id) {
      throw new BadRequestException("homeTeamSeasonId and awayTeamSeasonId must differ");
    }

    if (
      !hasOrgAdmin(auth, season.organizationId) &&
      !hasCompetitionAdmin(auth, competition.id)
    ) {
      throw new ForbiddenException("organization or competition admin role required");
    }

    return this.league.upsertGame({
      id: uuidv7(),
      seasonId: season.id,
      competitionId: competition.id,
      homeTeamSeasonId: home.id,
      awayTeamSeasonId: away.id,
      homeTeam: home.teamName,
      awayTeam: away.teamName,
      scheduledStart: optionalTimestamp(input, "scheduledStart"),
      venue: optionalString(input, "venue", MAX_VENUE),
      coverage: optionalEnum<GameCoverage>(input, "coverage", COVERAGES, "full"),
      dataSource: optionalEnum<GameDataSource>(input, "dataSource", DATA_SOURCES, "official"),
      rulesProfile: null,
      createdAt: new Date().toISOString(),
      lastSeq: -1,
    });
  }

  async updateGame(
    auth: AuthContext,
    id: string,
    body: unknown,
  ): Promise<LeagueGameRecord> {
    const game = await this.requireGame(id);
    if (game.seasonId === null) {
      throw new ForbiddenException("game has no league scope");
    }
    const season = await this.requireSeason(game.seasonId);

    const input = assertObject(body);
    assertKnownFields(input, [
      "scheduledStart",
      "venue",
      "coverage",
      "dataSource",
      "rulesProfile",
      "seasonId",
      "competitionId",
      "homeTeamSeasonId",
      "awayTeamSeasonId",
    ]);

    const privileged =
      this.access.isOrgAdmin(auth, season.organizationId) ||
      (game.competitionId !== null &&
        this.access.isCompetitionAdmin(auth, game.competitionId));
    if (!privileged) {
      this.access.assertGameReschedule(auth, season, game);
      const allowed = new Set(["scheduledStart", "venue"]);
      if (Object.keys(input).some((key) => !allowed.has(key))) {
        throw new ForbiddenException(
          "team admins may only change scheduledStart and venue",
        );
      }
    }

    const scheduledStart = patchNullableTimestamp(input, "scheduledStart");
    const venue = patchNullableString(input, "venue", MAX_VENUE);
    const coverage = patchEnum<GameCoverage>(input, "coverage", COVERAGES);
    const dataSource = patchEnum<GameDataSource>(
      input,
      "dataSource",
      DATA_SOURCES,
    );

    const updated = await this.league.transaction(async (league) => {
      // The row lock serialises this identity check with an event append: once
      // an append commits, the check below sees it and refuses the edit. Every
      // column is rebuilt from `current`, so a concurrent PATCH that committed
      // before this lock cannot be silently overwritten with a stale row.
      if (!(await league.lockGame(id))) {
        throw new NotFoundException(`game ${id} not found`);
      }
      const current = await league.getGame(id);
      if (!current) throw new NotFoundException(`game ${id} not found`);
      if (current.seasonId === null) {
        throw new ForbiddenException("game has no league scope");
      }
      const currentSeason = await league.getSeason(current.seasonId);
      if (!currentSeason) {
        throw new NotFoundException(`season ${current.seasonId} not found`);
      }
      // Re-authorise against the locked row. A PATCH may have moved the game to
      // another season or competition after the outer check read it.
      const currentPrivileged =
        this.access.isOrgAdmin(auth, currentSeason.organizationId) ||
        (current.competitionId !== null &&
          this.access.isCompetitionAdmin(auth, current.competitionId));
      if (!currentPrivileged) {
        this.access.assertGameReschedule(auth, currentSeason, current);
        const allowed = new Set(["scheduledStart", "venue"]);
        if (Object.keys(input).some((key) => !allowed.has(key))) {
          throw new ForbiddenException(
            "team admins may only change scheduledStart and venue",
          );
        }
      }

      const seasonId = valueOr(patchNullableUuid(input, "seasonId"), current.seasonId);
      const competitionId = valueOr(
        patchNullableUuid(input, "competitionId"),
        current.competitionId,
      );
      const homeTeamSeasonId = valueOr(
        patchNullableUuid(input, "homeTeamSeasonId"),
        current.homeTeamSeasonId,
      );
      const awayTeamSeasonId = valueOr(
        patchNullableUuid(input, "awayTeamSeasonId"),
        current.awayTeamSeasonId,
      );
      const identityChanged =
        seasonId !== current.seasonId ||
        competitionId !== current.competitionId ||
        homeTeamSeasonId !== current.homeTeamSeasonId ||
        awayTeamSeasonId !== current.awayTeamSeasonId;

      let homeTeam = current.homeTeam;
      let awayTeam = current.awayTeam;

      if (identityChanged) {
        if (await this.gameHasEvents(id, current.lastSeq)) {
          throw apiError(
            409,
            "game_identity_locked",
            "game has events; teams, season and competition are frozen",
          );
        }
        const summary = await league.getGameSummary(id);
        if (summary && (summary.homeScore !== null || summary.awayScore !== null)) {
          throw apiError(
            409,
            "game_identity_locked",
            "game has a summary; teams, season and competition are frozen",
          );
        }
        if (
          seasonId === null ||
          competitionId === null ||
          homeTeamSeasonId === null ||
          awayTeamSeasonId === null
        ) {
          throw new BadRequestException(
            "seasonId, competitionId, homeTeamSeasonId and awayTeamSeasonId are required",
          );
        }

        const targetSeason = await league.getSeason(seasonId);
        if (!targetSeason) throw new NotFoundException(`season ${seasonId} not found`);
        const competition = await league.getCompetition(competitionId);
        if (!competition) {
          throw new NotFoundException(`competition ${competitionId} not found`);
        }
        const home = await league.getTeamSeason(homeTeamSeasonId);
        if (!home) {
          throw new NotFoundException(`team season ${homeTeamSeasonId} not found`);
        }
        const away = await league.getTeamSeason(awayTeamSeasonId);
        if (!away) {
          throw new NotFoundException(`team season ${awayTeamSeasonId} not found`);
        }

        if (targetSeason.organizationId !== currentSeason.organizationId) {
          throw new BadRequestException("seasonId must belong to the game's organization");
        }
        if (competition.seasonId !== targetSeason.id) {
          throw new BadRequestException("competitionId must belong to the same season");
        }
        for (const [key, teamSeason] of [
          ["homeTeamSeasonId", home],
          ["awayTeamSeasonId", away],
        ] as const) {
          if (teamSeason.seasonId !== targetSeason.id) {
            throw new BadRequestException(`${key} must belong to the same season`);
          }
          if (teamSeason.competitionId !== competition.id) {
            throw new BadRequestException(`${key} must belong to the same competition`);
          }
        }
        if (home.id === away.id) {
          throw new BadRequestException(
            "homeTeamSeasonId and awayTeamSeasonId must differ",
          );
        }

        homeTeam = home.teamName;
        awayTeam = away.teamName;
      }

      return league.updateGame({
        id,
        seasonId,
        competitionId,
        homeTeamSeasonId,
        awayTeamSeasonId,
        homeTeam,
        awayTeam,
        scheduledStart: valueOr(scheduledStart, current.scheduledStart),
        venue: valueOr(venue, current.venue),
        coverage: valueOr(coverage, current.coverage),
        dataSource: valueOr(dataSource, current.dataSource),
        rulesProfile: hasField(input, "rulesProfile")
          ? input.rulesProfile
          : current.rulesProfile,
        createdAt: current.createdAt,
        lastSeq: current.lastSeq,
      });
    });
    if (!updated) throw new NotFoundException(`game ${id} not found`);
    return updated;
  }

  async deleteGame(auth: AuthContext, id: string): Promise<{ deleted: true }> {
    const game = await this.requireGame(id);
    if (game.seasonId === null) {
      throw new ForbiddenException("game has no league scope");
    }
    const season = await this.requireSeason(game.seasonId);
    this.access.assertGameManager(auth, season, game);

    return this.league.transaction(async (league, context) => {
      // Locks the shared `games` row. A concurrent append takes the same lock:
      // either it commits first and this re-check sees the event, or this
      // delete commits first and the append finds no game. Neither order can
      // lose an event or report a false success.
      if (!(await league.lockGame(game.id))) {
        throw new NotFoundException(`game ${id} not found`);
      }
      const current = await league.getGame(game.id);
      if (!current) throw new NotFoundException(`game ${id} not found`);
      if (current.seasonId === null) {
        throw new ForbiddenException("game has no league scope");
      }
      const currentSeason = await league.getSeason(current.seasonId);
      if (!currentSeason) {
        throw new NotFoundException(`season ${current.seasonId} not found`);
      }
      // Re-authorise against the locked row; authorization must not depend on
      // a season or competition that a concurrent edit may have changed.
      this.access.assertGameManager(auth, currentSeason, current);

      if (await this.gameHasEvents(id, current.lastSeq)) {
        throw apiError(409, "game_has_events", "game has events and cannot be deleted");
      }

      const summary = await league.getGameSummary(game.id);
      if (summary && (summary.homeScore !== null || summary.awayScore !== null)) {
        throw new ConflictException("only a scheduled game can be deleted");
      }

      if (!(await league.deleteGame(game.id))) {
        throw new NotFoundException(`game ${id} not found`);
      }
      // With Postgres both stores share the `games` table, so the delete above
      // already cascades to events and summaries on the same client. The
      // memory store keeps two maps and needs its own removal.
      if (!this.pool) await this.events.deleteGame(game.id);
      await this.audit.record(
        {
          actorUserId: auth.user.id,
          organizationId: currentSeason.organizationId,
          action: "game.delete",
          targetType: "game",
          targetId: current.id,
          metadata: { lastSeq: current.lastSeq },
        },
        context.audit ?? undefined,
      );
      return { deleted: true as const };
    });
  }

  /**
   * In Postgres the league row carries the log high-water mark and is the
   * only safe source while its transaction holds the game lock. The memory
   * store keeps games and events in separate maps, so consult the event store
   * there; no database connection is held, so this cannot self-deadlock.
   */
  private async gameHasEvents(id: string, lastSeq: number): Promise<boolean> {
    if (lastSeq >= 0) return true;
    if (this.pool) return false;
    return (await this.events.listEvents(id, 0)).length > 0;
  }

  private async assertNoParentCycle(parentId: string, competitionId: string): Promise<void> {
    const seen = new Set<string>();
    let current: string | null = parentId;
    while (current !== null) {
      if (current === competitionId) {
        throw new BadRequestException("parentId would create a competition cycle");
      }
      if (seen.has(current)) {
        throw new BadRequestException("competition parent chain contains a cycle");
      }
      seen.add(current);
      const competition = await this.league.getCompetition(current);
      current = competition?.parentId ?? null;
    }
  }

  /**
   * Path identifiers on the read routes answer `400` when they are not a
   * UUIDv7; the write routes keep their historical `404` for the same case.
   */
  private async requireOrganizationV7(id: string): Promise<OrganizationRecord> {
    if (!isUuidV7(id)) {
      throw new BadRequestException(`organization id ${id} is not a valid UUIDv7`);
    }
    return this.requireOrganization(id);
  }

  private async requireOrganization(id: string): Promise<OrganizationRecord> {
    if (!isUuidV7(id)) {
      throw new NotFoundException(`organization ${id} not found`);
    }
    const organizations = await this.league.listOrganizations();
    const organization = organizations.find((row) => row.id === id);
    if (!organization) throw new NotFoundException(`organization ${id} not found`);
    return organization;
  }

  private async requireSeason(id: string): Promise<SeasonRecord> {
    if (!isUuidV7(id)) throw new NotFoundException(`season ${id} not found`);
    const season = await this.league.getSeason(id);
    if (!season) throw new NotFoundException(`season ${id} not found`);
    return season;
  }

  private async requireCompetition(id: string): Promise<CompetitionRecord> {
    if (!isUuidV7(id)) throw new NotFoundException(`competition ${id} not found`);
    const competition = await this.league.getCompetition(id);
    if (!competition) throw new NotFoundException(`competition ${id} not found`);
    return competition;
  }

  private async requireTeam(id: string): Promise<TeamRecord> {
    if (!isUuidV7(id)) throw new NotFoundException(`team ${id} not found`);
    const team = await this.league.getTeam(id);
    if (!team) throw new NotFoundException(`team ${id} not found`);
    return team;
  }

  private async requireTeamSeason(id: string): Promise<TeamSeasonRecord> {
    if (!isUuidV7(id)) throw new NotFoundException(`team season ${id} not found`);
    const teamSeason = await this.league.getTeamSeason(id);
    if (!teamSeason) throw new NotFoundException(`team season ${id} not found`);
    return teamSeason;
  }

  private async requirePlayer(id: string): Promise<PlayerRecord> {
    if (!isUuidV7(id)) throw new NotFoundException(`player ${id} not found`);
    const player = await this.league.getPlayer(id);
    if (!player) throw new NotFoundException(`player ${id} not found`);
    return player;
  }

  private async requireRosterEntry(id: string): Promise<RosterEntryRecord> {
    if (!isUuidV7(id)) throw new NotFoundException(`roster entry ${id} not found`);
    const entry = await this.league.getRosterEntry(id);
    if (!entry) throw new NotFoundException(`roster entry ${id} not found`);
    return entry;
  }

  private async requireGame(id: string): Promise<LeagueGameRecord> {
    if (!isUuidV7(id)) throw new NotFoundException(`game ${id} not found`);
    const game = await this.league.getGame(id);
    if (!game) throw new NotFoundException(`game ${id} not found`);
    return game;
  }
}
