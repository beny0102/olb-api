import type { StoreTransactionContext } from "./transaction.js";

export type SeasonStatus = "active" | "archived";
export type CompetitionKind = "league" | "division";
export type RosterStatus = "active" | "inactive";
export type GameCoverage = "full" | "summary" | "external";
export type GameDataSource = "official" | "team_report" | "import" | "external";

/** Optional page window for list reads; omitted limit returns everything. */
export interface PageOptions {
  limit?: number;
  offset?: number;
}

export interface OrganizationInput {
  id: string;
  name: string;
  slug: string;
  createdAt: string;
}

export type OrganizationRecord = OrganizationInput;

export interface SeasonInput {
  id: string;
  organizationId: string;
  name: string;
  year: number;
  status: SeasonStatus;
  startsOn: string | null;
  endsOn: string | null;
}

export type SeasonRecord = SeasonInput;

export interface CompetitionInput {
  id: string;
  seasonId: string;
  parentId: string | null;
  name: string;
  kind: CompetitionKind;
  level: number;
  sortOrder: number;
}

export type CompetitionRecord = CompetitionInput;

export interface TeamInput {
  id: string;
  organizationId: string;
  name: string;
  slug: string;
  abbreviation: string | null;
  createdAt: string;
}

export type TeamRecord = TeamInput;

export interface TeamSeasonInput {
  id: string;
  teamId: string;
  seasonId: string;
  competitionId: string | null;
  name: string;
  abbreviation: string | null;
}

export interface TeamSeasonRecord extends TeamSeasonInput {
  teamName: string;
  competitionName: string | null;
}

export interface PlayerInput {
  id: string;
  organizationId: string;
  firstName: string;
  lastName: string;
  /** Public name publication is opt-in and false until a consent exists. */
  namePublic: boolean;
  createdAt: string;
}

export type PlayerRecord = PlayerInput;

export interface PlayerConsentInput {
  id: string;
  playerId: string;
  scope: "public_name";
  guardianName: string;
  relationship: string | null;
  grantedAt: string;
  revokedAt: string | null;
  recordedBy: string | null;
}

export type PlayerConsentRecord = PlayerConsentInput;

export interface RosterEntryInput {
  id: string;
  teamSeasonId: string;
  playerId: string;
  jersey: string | null;
  primaryPosition: string | null;
  eligibilityStart: string | null;
  eligibilityEnd: string | null;
  status: RosterStatus;
}

export interface RosterEntryRecord extends RosterEntryInput {
  firstName: string;
  lastName: string;
  namePublic: boolean;
  /** Full name for internal readers, jersey label for public readers. */
  displayName: string;
}

export interface CreateLeagueGameInput {
  id: string;
  seasonId: string | null;
  competitionId: string | null;
  homeTeamSeasonId: string | null;
  awayTeamSeasonId: string | null;
  homeTeam: string;
  awayTeam: string;
  scheduledStart: string | null;
  venue: string | null;
  coverage: GameCoverage;
  dataSource: GameDataSource;
  rulesProfile: unknown;
  createdAt: string;
  lastSeq?: number;
}

export interface LeagueGameRecord {
  id: string;
  seasonId: string | null;
  competitionId: string | null;
  homeTeamSeasonId: string | null;
  awayTeamSeasonId: string | null;
  homeTeam: string;
  awayTeam: string;
  scheduledStart: string | null;
  venue: string | null;
  coverage: GameCoverage;
  dataSource: GameDataSource;
  rulesProfile: unknown;
  createdAt: string;
  lastSeq: number;
}

/**
 * A stored score for a game whose log is not in this system: `summary` games
 * have a linescore and box score, `external` games may have only the final.
 * The event log remains authoritative for `full` coverage.
 */
export interface GameSummaryInput {
  gameId: string;
  homeScore: number | null;
  awayScore: number | null;
  linescore: unknown;
  teamBox: unknown;
  source: string | null;
  updatedAt: string;
}

export type GameSummaryRecord = GameSummaryInput;

export interface RosterImportRowInput {
  firstName: string;
  lastName: string;
  jersey: string | null;
  primaryPosition: string | null;
  eligibilityStart: string | null;
  eligibilityEnd: string | null;
  status: RosterStatus;
}

export interface RosterImportInput {
  teamSeasonId: string;
  organizationId: string;
  dryRun: boolean;
  rows: RosterImportRowInput[];
}

export type RosterImportAction =
  | "create_player"
  | "create_roster_entry"
  | "update_roster_entry"
  | "unchanged";

export interface RosterImportRowResult extends RosterImportRowInput {
  action: RosterImportAction;
  playerId: string | null;
  rosterEntryId: string | null;
}

export interface RosterImportResult {
  dryRun: boolean;
  created: { players: number; rosterEntries: number };
  updated: { rosterEntries: number };
  unchanged: number;
  rows: RosterImportRowResult[];
}

/**
 * League catalog reads and idempotent seed upserts. This is separate from
 * `EventStore`: a league row is descriptive metadata, while the event log
 * remains the only source of truth for a game's state and score.
 */
export interface LeagueStore {
  readonly kind: "memory" | "postgres";

  upsertOrganization(input: OrganizationInput): Promise<OrganizationRecord>;
  upsertSeason(input: SeasonInput): Promise<SeasonRecord>;
  upsertCompetition(input: CompetitionInput): Promise<CompetitionRecord>;
  upsertTeam(input: TeamInput): Promise<TeamRecord>;
  upsertTeamSeason(input: TeamSeasonInput): Promise<TeamSeasonRecord>;
  upsertPlayer(input: PlayerInput): Promise<PlayerRecord>;
  upsertRosterEntry(input: RosterEntryInput): Promise<RosterEntryRecord>;
  upsertGame(input: CreateLeagueGameInput): Promise<LeagueGameRecord>;
  upsertGameSummary(input: GameSummaryInput): Promise<GameSummaryRecord>;

  updateOrganization(input: OrganizationInput): Promise<OrganizationRecord | null>;
  updateSeason(input: SeasonInput): Promise<SeasonRecord | null>;
  updateCompetition(input: CompetitionInput): Promise<CompetitionRecord | null>;
  updateTeam(input: TeamInput): Promise<TeamRecord | null>;
  updateTeamSeason(input: TeamSeasonInput): Promise<TeamSeasonRecord | null>;
  updatePlayer(input: PlayerInput): Promise<PlayerRecord | null>;
  updateRosterEntry(input: RosterEntryInput): Promise<RosterEntryRecord | null>;
  updateGame(input: CreateLeagueGameInput): Promise<LeagueGameRecord | null>;

  /** Used only to compensate a failed setup before the first admin exists. */
  deleteOrganization(id: string): Promise<boolean>;
  deleteSeason(id: string): Promise<boolean>;
  deleteCompetition(id: string): Promise<boolean>;
  deleteTeam(id: string): Promise<boolean>;
  deleteTeamSeason(id: string): Promise<boolean>;
  deletePlayer(id: string): Promise<boolean>;
  deleteRosterEntry(id: string): Promise<boolean>;
  deleteGame(id: string): Promise<boolean>;

  listOrganizations(page?: PageOptions): Promise<OrganizationRecord[]>;
  countOrganizations(): Promise<number>;
  getSeason(id: string): Promise<SeasonRecord | null>;
  listSeasons(organizationId?: string, page?: PageOptions): Promise<SeasonRecord[]>;
  countSeasons(organizationId?: string): Promise<number>;
  getCompetition(id: string): Promise<CompetitionRecord | null>;
  listCompetitions(seasonId: string, page?: PageOptions): Promise<CompetitionRecord[]>;
  countCompetitions(seasonId: string): Promise<number>;
  getTeam(id: string): Promise<TeamRecord | null>;
  getTeamBySlug(slug: string): Promise<TeamRecord | null>;
  listTeams(competitionId: string, page?: PageOptions): Promise<TeamSeasonRecord[]>;
  countTeams(competitionId: string): Promise<number>;
  listTeamsByOrganization(organizationId: string, page?: PageOptions): Promise<TeamRecord[]>;
  countTeamsByOrganization(organizationId: string): Promise<number>;
  listTeamSeasonsBySeason(seasonId: string): Promise<TeamSeasonRecord[]>;
  listTeamSeasonsByTeam(teamId: string): Promise<TeamSeasonRecord[]>;
  getTeamSeason(id: string): Promise<TeamSeasonRecord | null>;
  getPlayer(id: string): Promise<PlayerRecord | null>;
  /** All players of the organization, ordered by last name then first name. */
  listPlayersByOrganization(
    organizationId: string,
    page?: PageOptions,
  ): Promise<PlayerRecord[]>;
  countPlayersByOrganization(organizationId: string): Promise<number>;
  getActiveNameConsent(playerId: string): Promise<PlayerConsentRecord | null>;
  /** Every consent record of a player, active or revoked, newest first. */
  listNameConsents(playerId: string): Promise<PlayerConsentRecord[]>;
  createNameConsent(input: PlayerConsentInput): Promise<PlayerConsentRecord>;
  revokeNameConsents(playerId: string, revokedAt: string): Promise<number>;
  /** Clears guardian PII on revoked consents; returns the number of rows. */
  clearGuardianData(playerId: string): Promise<number>;
  findPlayerByName(
    organizationId: string,
    firstName: string,
    lastName: string,
  ): Promise<PlayerRecord | null>;
  listRoster(teamSeasonId: string): Promise<RosterEntryRecord[]>;
  listRosterByPlayer(playerId: string): Promise<RosterEntryRecord[]>;
  getRosterEntry(id: string): Promise<RosterEntryRecord | null>;
  deleteRosterEntriesByPlayer(playerId: string): Promise<number>;
  /** Archives every active season of an organization except `keepId`. */
  archiveActiveSeasons(organizationId: string, keepId?: string): Promise<number>;
  listGames(
    seasonId: string,
    competitionId?: string,
    page?: PageOptions,
  ): Promise<LeagueGameRecord[]>;
  countGames(seasonId: string, competitionId?: string): Promise<number>;
  listGamesByTeamSeason(teamSeasonId: string): Promise<LeagueGameRecord[]>;
  getGame(id: string): Promise<LeagueGameRecord | null>;
  getGameSummary(gameId: string): Promise<GameSummaryRecord | null>;
  /** Loads the stored summaries of several games in one query. */
  listGameSummaries(gameIds: readonly string[]): Promise<Map<string, GameSummaryRecord>>;

  /** Applies a roster import atomically. `dryRun` reads but writes nothing. */
  importRoster(input: RosterImportInput): Promise<RosterImportResult>;

  /**
   * Runs `fn` against a store whose writes commit together or not at all.
   * Callbacks must use the provided store, not the outer instance.
   */
  transaction<T>(
    fn: (store: LeagueStore, context: StoreTransactionContext) => Promise<T>,
  ): Promise<T>;

  /**
   * Serialises imports for one organization until the current transaction
   * ends. The memory store is single-process and does nothing.
   */
  lockImportScope(organizationId: string): Promise<void>;

  /**
   * Locks the shared game row for the rest of the current transaction.
   * Returns false when the row does not exist. The memory store is
   * single-threaded, so its lock is just the existence check.
   */
  lockGame(id: string): Promise<boolean>;

  ping(): Promise<void>;
}

export const LEAGUE_STORE = Symbol("LEAGUE_STORE");
