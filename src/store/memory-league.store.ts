import { Injectable } from "@nestjs/common";
import { uuidv7 } from "../domain/uuid7.js";
import { UniqueViolationError } from "./errors.js";
import type { StoreTransactionContext } from "./transaction.js";
import type {
  CompetitionInput,
  CompetitionRecord,
  CreateLeagueGameInput,
  GameSummaryInput,
  GameSummaryRecord,
  LeagueGameRecord,
  LeagueStore,
  OrganizationInput,
  OrganizationRecord,
  PageOptions,
  PlayerConsentInput,
  PlayerConsentRecord,
  PlayerInput,
  PlayerRecord,
  RosterEntryInput,
  RosterEntryRecord,
  RosterImportAction,
  RosterImportInput,
  RosterImportResult,
  RosterImportRowInput,
  SeasonInput,
  SeasonRecord,
  TeamInput,
  TeamRecord,
  TeamSeasonInput,
  TeamSeasonRecord,
} from "./league.store.js";

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function pageRows<T>(rows: T[], page?: PageOptions): T[] {
  if (page === undefined) return rows;
  const offset = page.offset ?? 0;
  return page.limit === undefined
    ? rows.slice(offset)
    : rows.slice(offset, offset + page.limit);
}

function assertNaturalKeyFree(
  existing: { id: string } | undefined,
  inputId: string,
  message: string,
): void {
  if (existing && existing.id !== inputId) {
    throw new UniqueViolationError(message);
  }
}

function cloneMap<K, V extends object>(source: Map<K, V>): Map<K, V> {
  return new Map([...source].map(([key, value]) => [key, { ...value }]));
}

function restoreMap<K, V>(target: Map<K, V>, source: Map<K, V>): void {
  target.clear();
  for (const [key, value] of source) target.set(key, value);
}

function publicRosterLabel(
  record: RosterEntryInput,
  firstName: string,
  lastName: string,
  namePublic: boolean,
): string {
  if (namePublic) return `${firstName} ${lastName}`.trim();
  if (record.jersey) return `#${record.jersey}`;
  return record.primaryPosition || "Jugador";
}

function compareJersey(a: RosterEntryRecord, b: RosterEntryRecord): number {
  const left = a.jersey === null ? Number.POSITIVE_INFINITY : Number(a.jersey);
  const right = b.jersey === null ? Number.POSITIVE_INFINITY : Number(b.jersey);
  return left - right || compareText(a.lastName, b.lastName) || compareText(a.id, b.id);
}

function sameRosterFields(existing: RosterEntryInput, row: RosterImportRowInput): boolean {
  return (
    existing.jersey === row.jersey &&
    existing.primaryPosition === row.primaryPosition &&
    existing.eligibilityEnd === row.eligibilityEnd &&
    existing.status === row.status
  );
}

/**
 * In-memory league catalog for development and the default test path. Upserts
 * respect the same natural keys as the Postgres unique constraints so seeding
 * twice is a no-op in both stores.
 */
@Injectable()
export class MemoryLeagueStore implements LeagueStore {
  readonly kind = "memory" as const;

  private readonly organizations = new Map<string, OrganizationRecord>();
  private readonly seasons = new Map<string, SeasonRecord>();
  private readonly competitions = new Map<string, CompetitionRecord>();
  private readonly teams = new Map<string, TeamRecord>();
  private readonly teamSeasons = new Map<string, TeamSeasonInput>();
  private readonly players = new Map<string, PlayerRecord>();
  private readonly playerConsents = new Map<string, PlayerConsentRecord>();
  private readonly rosterEntries = new Map<string, RosterEntryInput>();
  private readonly games = new Map<string, LeagueGameRecord>();
  private readonly gameSummaries = new Map<string, GameSummaryRecord>();

  async upsertOrganization(input: OrganizationInput): Promise<OrganizationRecord> {
    const existing = [...this.organizations.values()].find((row) => row.slug === input.slug);
    assertNaturalKeyFree(existing, input.id, `organization slug ${input.slug} already exists`);
    const record: OrganizationRecord = { ...input };
    this.organizations.set(record.id, record);
    return { ...record };
  }

  async upsertSeason(input: SeasonInput): Promise<SeasonRecord> {
    const existing = [...this.seasons.values()].find(
      (row) => row.organizationId === input.organizationId && row.year === input.year,
    );
    assertNaturalKeyFree(
      existing,
      input.id,
      `season ${input.year} already exists for this organization`,
    );
    const record: SeasonRecord = { ...input };
    this.seasons.set(record.id, record);
    return { ...record };
  }

  async upsertCompetition(input: CompetitionInput): Promise<CompetitionRecord> {
    const record: CompetitionRecord = { ...input };
    this.competitions.set(record.id, record);
    return { ...record };
  }

  async upsertTeam(input: TeamInput): Promise<TeamRecord> {
    const existing = [...this.teams.values()].find((row) => row.slug === input.slug);
    assertNaturalKeyFree(existing, input.id, `team slug ${input.slug} already exists`);
    const record: TeamRecord = { ...input };
    this.teams.set(record.id, record);
    return { ...record };
  }

  async upsertTeamSeason(input: TeamSeasonInput): Promise<TeamSeasonRecord> {
    const existing = [...this.teamSeasons.values()].find(
      (row) => row.teamId === input.teamId && row.seasonId === input.seasonId,
    );
    assertNaturalKeyFree(
      existing,
      input.id,
      "this team already has a team season in the season",
    );
    const sameName = [...this.teamSeasons.values()].find(
      (row) => row.seasonId === input.seasonId && row.name === input.name,
    );
    assertNaturalKeyFree(
      sameName,
      input.id,
      `team season name ${input.name} already exists in this season`,
    );
    const record: TeamSeasonInput = { ...input };
    this.teamSeasons.set(record.id, record);
    return this.enrichTeamSeason(record);
  }

  async upsertPlayer(input: PlayerInput): Promise<PlayerRecord> {
    const record: PlayerRecord = { ...input };
    this.players.set(record.id, record);
    return { ...record };
  }

  async upsertRosterEntry(input: RosterEntryInput): Promise<RosterEntryRecord> {
    const existing = [...this.rosterEntries.values()].find(
      (row) =>
        row.teamSeasonId === input.teamSeasonId &&
        row.playerId === input.playerId &&
        row.eligibilityStart === input.eligibilityStart,
    );
    const record: RosterEntryInput = { ...input, id: existing?.id ?? input.id };
    this.rosterEntries.set(record.id, record);
    return this.enrichRosterEntry(record);
  }

  async upsertGame(input: CreateLeagueGameInput): Promise<LeagueGameRecord> {
    const record: LeagueGameRecord = { ...input, lastSeq: input.lastSeq ?? -1 };
    this.games.set(record.id, record);
    return this.enrichGame(record);
  }

  async upsertGameSummary(input: GameSummaryInput): Promise<GameSummaryRecord> {
    const record: GameSummaryRecord = { ...input };
    this.gameSummaries.set(record.gameId, record);
    return { ...record };
  }

  async updateOrganization(input: OrganizationInput): Promise<OrganizationRecord | null> {
    if (!this.organizations.has(input.id)) return null;
    const existing = [...this.organizations.values()].find(
      (row) => row.id !== input.id && row.slug === input.slug,
    );
    assertNaturalKeyFree(existing, input.id, `organization slug ${input.slug} already exists`);
    const record: OrganizationRecord = { ...input };
    this.organizations.set(record.id, record);
    return { ...record };
  }

  async updateSeason(input: SeasonInput): Promise<SeasonRecord | null> {
    if (!this.seasons.has(input.id)) return null;
    const existing = [...this.seasons.values()].find(
      (row) =>
        row.id !== input.id &&
        row.organizationId === input.organizationId &&
        row.year === input.year,
    );
    assertNaturalKeyFree(
      existing,
      input.id,
      `season ${input.year} already exists for this organization`,
    );
    const record: SeasonRecord = { ...input };
    this.seasons.set(record.id, record);
    return { ...record };
  }

  async updateCompetition(input: CompetitionInput): Promise<CompetitionRecord | null> {
    if (!this.competitions.has(input.id)) return null;
    const record: CompetitionRecord = { ...input };
    this.competitions.set(record.id, record);
    return { ...record };
  }

  async updateTeam(input: TeamInput): Promise<TeamRecord | null> {
    if (!this.teams.has(input.id)) return null;
    const existing = [...this.teams.values()].find(
      (row) => row.id !== input.id && row.slug === input.slug,
    );
    assertNaturalKeyFree(existing, input.id, `team slug ${input.slug} already exists`);
    const record: TeamRecord = { ...input };
    this.teams.set(record.id, record);
    return { ...record };
  }

  async updateTeamSeason(input: TeamSeasonInput): Promise<TeamSeasonRecord | null> {
    if (!this.teamSeasons.has(input.id)) return null;
    const sameTeam = [...this.teamSeasons.values()].find(
      (row) =>
        row.id !== input.id &&
        row.teamId === input.teamId &&
        row.seasonId === input.seasonId,
    );
    assertNaturalKeyFree(
      sameTeam,
      input.id,
      "this team already has a team season in the season",
    );
    const sameName = [...this.teamSeasons.values()].find(
      (row) =>
        row.id !== input.id && row.seasonId === input.seasonId && row.name === input.name,
    );
    assertNaturalKeyFree(
      sameName,
      input.id,
      `team season name ${input.name} already exists in this season`,
    );
    const record: TeamSeasonInput = { ...input };
    this.teamSeasons.set(record.id, record);
    return this.enrichTeamSeason(record);
  }

  async updatePlayer(input: PlayerInput): Promise<PlayerRecord | null> {
    if (!this.players.has(input.id)) return null;
    const record: PlayerRecord = { ...input };
    this.players.set(record.id, record);
    return { ...record };
  }

  async updateRosterEntry(input: RosterEntryInput): Promise<RosterEntryRecord | null> {
    if (!this.rosterEntries.has(input.id)) return null;
    const record: RosterEntryInput = { ...input };
    this.rosterEntries.set(record.id, record);
    return this.enrichRosterEntry(record);
  }

  async updateGame(input: CreateLeagueGameInput): Promise<LeagueGameRecord | null> {
    const existing = this.games.get(input.id);
    if (!existing) return null;
    const record: LeagueGameRecord = {
      ...input,
      lastSeq: input.lastSeq ?? existing.lastSeq,
    };
    this.games.set(record.id, record);
    return this.enrichGame(record);
  }

  async deleteOrganization(id: string): Promise<boolean> {
    return this.organizations.delete(id);
  }

  async deleteSeason(id: string): Promise<boolean> {
    return this.seasons.delete(id);
  }

  async deleteCompetition(id: string): Promise<boolean> {
    return this.competitions.delete(id);
  }

  async deleteTeam(id: string): Promise<boolean> {
    return this.teams.delete(id);
  }

  async deleteTeamSeason(id: string): Promise<boolean> {
    return this.teamSeasons.delete(id);
  }

  async deletePlayer(id: string): Promise<boolean> {
    return this.players.delete(id);
  }

  async deleteRosterEntry(id: string): Promise<boolean> {
    return this.rosterEntries.delete(id);
  }

  async deleteGame(id: string): Promise<boolean> {
    this.gameSummaries.delete(id);
    return this.games.delete(id);
  }

  async listOrganizations(page?: PageOptions): Promise<OrganizationRecord[]> {
    const rows = [...this.organizations.values()]
      .sort((a, b) => compareText(a.name, b.name) || compareText(a.id, b.id))
      .map((record) => ({ ...record }));
    return pageRows(rows, page);
  }

  async countOrganizations(): Promise<number> {
    return this.organizations.size;
  }

  async getSeason(id: string): Promise<SeasonRecord | null> {
    const record = this.seasons.get(id);
    return record ? { ...record } : null;
  }

  async listSeasons(
    organizationId?: string,
    page?: PageOptions,
  ): Promise<SeasonRecord[]> {
    const rows = [...this.seasons.values()]
      .filter((row) => organizationId === undefined || row.organizationId === organizationId)
      .sort(
        (a, b) =>
          Number(b.status === "active") - Number(a.status === "active") ||
          b.year - a.year ||
          compareText(a.name, b.name) ||
          compareText(a.id, b.id),
      )
      .map((record) => ({ ...record }));
    return pageRows(rows, page);
  }

  async countSeasons(organizationId?: string): Promise<number> {
    return [...this.seasons.values()].filter(
      (row) => organizationId === undefined || row.organizationId === organizationId,
    ).length;
  }

  async getCompetition(id: string): Promise<CompetitionRecord | null> {
    const record = this.competitions.get(id);
    return record ? { ...record } : null;
  }

  async listCompetitions(
    seasonId: string,
    page?: PageOptions,
  ): Promise<CompetitionRecord[]> {
    const rows = [...this.competitions.values()]
      .filter((row) => row.seasonId === seasonId)
      .sort(
        (a, b) =>
          a.sortOrder - b.sortOrder || compareText(a.name, b.name) || compareText(a.id, b.id),
      )
      .map((record) => ({ ...record }));
    return pageRows(rows, page);
  }

  async countCompetitions(seasonId: string): Promise<number> {
    return [...this.competitions.values()].filter((row) => row.seasonId === seasonId)
      .length;
  }

  async getTeam(id: string): Promise<TeamRecord | null> {
    const record = this.teams.get(id);
    return record ? { ...record } : null;
  }

  async getTeamBySlug(slug: string): Promise<TeamRecord | null> {
    const record = [...this.teams.values()].find((row) => row.slug === slug);
    return record ? { ...record } : null;
  }

  async listTeams(
    competitionId: string,
    page?: PageOptions,
  ): Promise<TeamSeasonRecord[]> {
    const rows = [...this.teamSeasons.values()]
      .filter((row) => row.competitionId === competitionId)
      .map((row) => this.enrichTeamSeason(row))
      .sort((a, b) => compareText(a.name, b.name) || compareText(a.id, b.id));
    return pageRows(rows, page);
  }

  async countTeams(competitionId: string): Promise<number> {
    return [...this.teamSeasons.values()].filter(
      (row) => row.competitionId === competitionId,
    ).length;
  }

  async listTeamsByOrganization(
    organizationId: string,
    page?: PageOptions,
  ): Promise<TeamRecord[]> {
    const rows = [...this.teams.values()]
      .filter((row) => row.organizationId === organizationId)
      .sort((a, b) => compareText(a.name, b.name) || compareText(a.id, b.id))
      .map((record) => ({ ...record }));
    return pageRows(rows, page);
  }

  async countTeamsByOrganization(organizationId: string): Promise<number> {
    return [...this.teams.values()].filter(
      (row) => row.organizationId === organizationId,
    ).length;
  }

  async listTeamSeasonsBySeason(seasonId: string): Promise<TeamSeasonRecord[]> {
    return [...this.teamSeasons.values()]
      .filter((row) => row.seasonId === seasonId)
      .map((row) => this.enrichTeamSeason(row))
      .sort((a, b) => compareText(a.name, b.name) || compareText(a.id, b.id));
  }

  async listTeamSeasonsByTeam(teamId: string): Promise<TeamSeasonRecord[]> {
    return [...this.teamSeasons.values()]
      .filter((row) => row.teamId === teamId)
      .map((row) => this.enrichTeamSeason(row))
      .sort((a, b) => compareText(a.name, b.name) || compareText(a.id, b.id));
  }

  async getTeamSeason(id: string): Promise<TeamSeasonRecord | null> {
    const record = this.teamSeasons.get(id);
    return record ? this.enrichTeamSeason(record) : null;
  }

  async getPlayer(id: string): Promise<PlayerRecord | null> {
    const record = this.players.get(id);
    return record ? { ...record } : null;
  }

  async findPlayerByName(
    organizationId: string,
    firstName: string,
    lastName: string,
  ): Promise<PlayerRecord | null> {
    const first = firstName.toLowerCase();
    const last = lastName.toLowerCase();
    const record = [...this.players.values()].find(
      (row) =>
        row.organizationId === organizationId &&
        row.firstName.toLowerCase() === first &&
        row.lastName.toLowerCase() === last,
    );
    return record ? { ...record } : null;
  }

  async listPlayersByOrganization(
    organizationId: string,
    page?: PageOptions,
  ): Promise<PlayerRecord[]> {
    const rows = [...this.players.values()]
      .filter((row) => row.organizationId === organizationId)
      .sort(
        (a, b) =>
          compareText(a.lastName, b.lastName) ||
          compareText(a.firstName, b.firstName) ||
          compareText(a.id, b.id),
      )
      .map((record) => ({ ...record }));
    return pageRows(rows, page);
  }

  async countPlayersByOrganization(organizationId: string): Promise<number> {
    return [...this.players.values()].filter(
      (row) => row.organizationId === organizationId,
    ).length;
  }

  async getActiveNameConsent(playerId: string): Promise<PlayerConsentRecord | null> {
    const active = [...this.playerConsents.values()]
      .filter(
        (row) =>
          row.playerId === playerId &&
          row.scope === "public_name" &&
          row.revokedAt === null,
      )
      .sort(
        (a, b) =>
          compareText(b.grantedAt, a.grantedAt) || compareText(b.id, a.id),
      )[0];
    return active ? { ...active } : null;
  }

  async createNameConsent(input: PlayerConsentInput): Promise<PlayerConsentRecord> {
    const record: PlayerConsentRecord = { ...input };
    this.playerConsents.set(record.id, record);
    const player = this.players.get(input.playerId);
    if (player) this.players.set(player.id, { ...player, namePublic: true });
    return { ...record };
  }

  async listNameConsents(playerId: string): Promise<PlayerConsentRecord[]> {
    return [...this.playerConsents.values()]
      .filter((row) => row.playerId === playerId)
      .sort(
        (a, b) =>
          compareText(b.grantedAt, a.grantedAt) || compareText(b.id, a.id),
      )
      .map((row) => ({ ...row }));
  }

  async clearGuardianData(playerId: string): Promise<number> {
    let cleared = 0;
    for (const [id, consent] of this.playerConsents) {
      if (
        consent.playerId === playerId &&
        consent.revokedAt !== null &&
        (consent.guardianName !== "" || consent.relationship !== null)
      ) {
        this.playerConsents.set(id, {
          ...consent,
          guardianName: "",
          relationship: null,
        });
        cleared += 1;
      }
    }
    return cleared;
  }

  async revokeNameConsents(playerId: string, revokedAt: string): Promise<number> {
    let revoked = 0;
    for (const [id, consent] of this.playerConsents) {
      if (
        consent.playerId === playerId &&
        consent.scope === "public_name" &&
        consent.revokedAt === null
      ) {
        this.playerConsents.set(id, { ...consent, revokedAt });
        revoked += 1;
      }
    }
    const player = this.players.get(playerId);
    if (player) this.players.set(playerId, { ...player, namePublic: false });
    return revoked;
  }

  async listRoster(teamSeasonId: string): Promise<RosterEntryRecord[]> {
    return [...this.rosterEntries.values()]
      .filter((row) => row.teamSeasonId === teamSeasonId)
      .map((row) => this.enrichRosterEntry(row))
      .sort(compareJersey);
  }

  async listRosterByPlayer(playerId: string): Promise<RosterEntryRecord[]> {
    return [...this.rosterEntries.values()]
      .filter((row) => row.playerId === playerId)
      .map((row) => this.enrichRosterEntry(row))
      .sort(compareJersey);
  }

  async getRosterEntry(id: string): Promise<RosterEntryRecord | null> {
    const record = this.rosterEntries.get(id);
    return record ? this.enrichRosterEntry(record) : null;
  }

  async deleteRosterEntriesByPlayer(playerId: string): Promise<number> {
    let deleted = 0;
    for (const [id, entry] of this.rosterEntries) {
      if (entry.playerId === playerId) {
        this.rosterEntries.delete(id);
        deleted += 1;
      }
    }
    return deleted;
  }

  async listGames(
    seasonId: string,
    competitionId?: string,
    page?: PageOptions,
  ): Promise<LeagueGameRecord[]> {
    const rows = [...this.games.values()]
      .filter(
        (row) =>
          row.seasonId === seasonId &&
          (competitionId === undefined || row.competitionId === competitionId),
      )
      .sort(
        (a, b) =>
          compareText(a.scheduledStart ?? "", b.scheduledStart ?? "") ||
          compareText(a.id, b.id),
      )
      .map((record) => this.enrichGame(record));
    return pageRows(rows, page);
  }

  async countGames(seasonId: string, competitionId?: string): Promise<number> {
    return [...this.games.values()].filter(
      (row) =>
        row.seasonId === seasonId &&
        (competitionId === undefined || row.competitionId === competitionId),
    ).length;
  }

  async listGamesByTeamSeason(teamSeasonId: string): Promise<LeagueGameRecord[]> {
    return [...this.games.values()]
      .filter(
        (row) =>
          row.homeTeamSeasonId === teamSeasonId || row.awayTeamSeasonId === teamSeasonId,
      )
      .sort(
        (a, b) =>
          compareText(a.scheduledStart ?? "", b.scheduledStart ?? "") ||
          compareText(a.id, b.id),
      )
      .map((record) => this.enrichGame(record));
  }

  async getGameSummary(gameId: string): Promise<GameSummaryRecord | null> {
    const record = this.gameSummaries.get(gameId);
    return record ? { ...record } : null;
  }

  async listGameSummaries(
    gameIds: readonly string[],
  ): Promise<Map<string, GameSummaryRecord>> {
    const summaries = new Map<string, GameSummaryRecord>();
    for (const gameId of gameIds) {
      const record = this.gameSummaries.get(gameId);
      if (record) summaries.set(gameId, { ...record });
    }
    return summaries;
  }

  async getGame(id: string): Promise<LeagueGameRecord | null> {
    const record = this.games.get(id);
    return record ? this.enrichGame(record) : null;
  }

  async lockGame(id: string): Promise<boolean> {
    return this.games.has(id);
  }

  async lockImportScope(organizationId: string): Promise<void> {
    void organizationId;
  }

  async importRoster(input: RosterImportInput): Promise<RosterImportResult> {
    const result: RosterImportResult = {
      dryRun: input.dryRun,
      created: { players: 0, rosterEntries: 0 },
      updated: { rosterEntries: 0 },
      unchanged: 0,
      rows: [],
    };

    for (const row of input.rows) {
      const player = await this.findPlayerByName(
        input.organizationId,
        row.firstName,
        row.lastName,
      );
      const newPlayer: PlayerRecord = player ?? {
        id: uuidv7(),
        organizationId: input.organizationId,
        firstName: row.firstName,
        lastName: row.lastName,
        namePublic: false,
        createdAt: new Date().toISOString(),
      };
      const playerCreated = player === null;

      const existing = [...this.rosterEntries.values()].find(
        (entry) =>
          entry.teamSeasonId === input.teamSeasonId &&
          entry.playerId === newPlayer.id &&
          entry.eligibilityStart === row.eligibilityStart,
      );

      let action: RosterImportAction;
      let rosterEntryId: string | null = existing?.id ?? null;

      if (existing) {
        const changed = !sameRosterFields(existing, row);
        if (changed) {
          result.updated.rosterEntries += 1;
          if (!input.dryRun) {
            this.rosterEntries.set(existing.id, {
              ...existing,
              jersey: row.jersey,
              primaryPosition: row.primaryPosition,
              eligibilityEnd: row.eligibilityEnd,
              status: row.status,
            });
          }
          action = "update_roster_entry";
        } else {
          result.unchanged += 1;
          action = "unchanged";
        }
      } else {
        if (playerCreated) result.created.players += 1;
        result.created.rosterEntries += 1;
        if (playerCreated && !input.dryRun) this.players.set(newPlayer.id, newPlayer);

        const entry: RosterEntryInput = {
          id: uuidv7(),
          teamSeasonId: input.teamSeasonId,
          playerId: newPlayer.id,
          jersey: row.jersey,
          primaryPosition: row.primaryPosition,
          eligibilityStart: row.eligibilityStart,
          eligibilityEnd: row.eligibilityEnd,
          status: row.status,
        };
        if (!input.dryRun) this.rosterEntries.set(entry.id, entry);
        rosterEntryId = input.dryRun ? null : entry.id;
        action = playerCreated ? "create_player" : "create_roster_entry";
      }

      result.rows.push({
        ...row,
        action,
        playerId: player === null && input.dryRun ? null : newPlayer.id,
        rosterEntryId,
      });
    }

    return result;
  }

  async archiveActiveSeasons(organizationId: string, keepId?: string): Promise<number> {
    let archived = 0;
    for (const record of this.seasons.values()) {
      if (
        record.organizationId === organizationId &&
        record.status === "active" &&
        record.id !== keepId
      ) {
        record.status = "archived";
        archived += 1;
      }
    }
    return archived;
  }

  async transaction<T>(
    fn: (store: LeagueStore, context: StoreTransactionContext) => Promise<T>,
  ): Promise<T> {
    const snapshot = {
      organizations: cloneMap(this.organizations),
      seasons: cloneMap(this.seasons),
      competitions: cloneMap(this.competitions),
      teams: cloneMap(this.teams),
      teamSeasons: cloneMap(this.teamSeasons),
      players: cloneMap(this.players),
      playerConsents: cloneMap(this.playerConsents),
      rosterEntries: cloneMap(this.rosterEntries),
      games: cloneMap(this.games),
      gameSummaries: cloneMap(this.gameSummaries),
    };

    try {
      return await fn(this, { audit: null });
    } catch (error) {
      restoreMap(this.organizations, snapshot.organizations);
      restoreMap(this.seasons, snapshot.seasons);
      restoreMap(this.competitions, snapshot.competitions);
      restoreMap(this.teams, snapshot.teams);
      restoreMap(this.teamSeasons, snapshot.teamSeasons);
      restoreMap(this.players, snapshot.players);
      restoreMap(this.playerConsents, snapshot.playerConsents);
      restoreMap(this.rosterEntries, snapshot.rosterEntries);
      restoreMap(this.games, snapshot.games);
      restoreMap(this.gameSummaries, snapshot.gameSummaries);
      throw error;
    }
  }

  async ping(): Promise<void> {
    return;
  }

  private enrichTeamSeason(record: TeamSeasonInput): TeamSeasonRecord {
    const team = this.teams.get(record.teamId);
    const competition =
      record.competitionId === null ? undefined : this.competitions.get(record.competitionId);
    return {
      ...record,
      teamName: team?.name ?? record.name,
      competitionName: competition?.name ?? null,
    };
  }

  private enrichRosterEntry(record: RosterEntryInput): RosterEntryRecord {
    const player = this.players.get(record.playerId);
    const firstName = player?.firstName ?? "";
    const lastName = player?.lastName ?? "";
    const namePublic = player?.namePublic ?? false;
    return {
      ...record,
      firstName,
      lastName,
      namePublic,
      displayName: publicRosterLabel(record, firstName, lastName, namePublic),
    };
  }

  private enrichGame(record: LeagueGameRecord): LeagueGameRecord {
    const homeSeason =
      record.homeTeamSeasonId === null ? undefined : this.teamSeasons.get(record.homeTeamSeasonId);
    const awaySeason =
      record.awayTeamSeasonId === null ? undefined : this.teamSeasons.get(record.awayTeamSeasonId);
    const homeTeam = homeSeason
      ? (this.teams.get(homeSeason.teamId)?.name ?? record.homeTeam)
      : record.homeTeam;
    const awayTeam = awaySeason
      ? (this.teams.get(awaySeason.teamId)?.name ?? record.awayTeam)
      : record.awayTeam;

    return { ...record, homeTeam, awayTeam };
  }
}
