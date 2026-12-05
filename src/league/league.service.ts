import { Inject, Injectable, NotFoundException } from "@nestjs/common";
import {
  foldGame,
  type GameStatus,
  type StoredEvent,
} from "@olb/contract/domain";
import { isUuidV7 } from "../domain/uuid7.js";
import {
  LEAGUE_STORE,
  type CompetitionRecord,
  type GameSummaryRecord,
  type LeagueGameRecord,
  type LeagueStore,
  type OrganizationRecord,
  type PageOptions,
  type RosterEntryRecord,
  type SeasonRecord,
  type TeamSeasonRecord,
} from "../store/league.store.js";
import { EVENT_STORE, type EventStore } from "../store/store.js";

export interface LeagueGameView extends LeagueGameRecord {
  status: GameStatus;
  score: { home: number; away: number } | null;
}

export interface SeasonOverview {
  season: SeasonRecord;
  competitions: CompetitionRecord[];
}

export interface TeamSeasonView {
  teamSeason: TeamSeasonRecord;
  roster: RosterEntryRecord[];
}

export interface StandingRow {
  teamSeasonId: string;
  team: string;
  w: number;
  l: number;
  runsFor: number;
  runsAgainst: number;
  pct: number;
  gamesPlayed: number;
}

export interface StandingGroup {
  competitionId: string;
  competitionName: string;
  teams: StandingRow[];
}

export interface LeagueGameDetail {
  game: LeagueGameView;
  summary: GameSummaryRecord | null;
}

function pct(wins: number, losses: number): number {
  const decided = wins + losses;
  if (decided === 0) return 0;
  return Math.round((wins / decided) * 1000) / 1000;
}

/**
 * A path id that is not a UUIDv7 cannot name a stored league row, so it is a
 * 404 instead of a Postgres cast error.
 */
function assertLeagueId(id: string, resource: string): void {
  if (!isUuidV7(id)) throw new NotFoundException(`${resource} ${id} not found`);
}

/**
 * Season reads over the league catalog. A `full` game is projected from its
 * event log; `summary` and `external` games read the stored score, and a game
 * with neither is still scheduled. Standings group by competition and count
 * only terminal results (`final` / `forfeit`).
 */
@Injectable()
export class LeagueService {
  constructor(
    @Inject(LEAGUE_STORE) private readonly league: LeagueStore,
    @Inject(EVENT_STORE) private readonly events: EventStore,
  ) {}

  listOrganizations(page?: PageOptions): Promise<OrganizationRecord[]> {
    return this.league.listOrganizations(page);
  }

  countOrganizations(): Promise<number> {
    return this.league.countOrganizations();
  }

  async listSeasons(
    organizationId?: string,
    page?: PageOptions,
  ): Promise<SeasonRecord[]> {
    const seasons = await this.league.listSeasons(organizationId);
    const sorted = seasons.sort(
      (a, b) =>
        Number(b.status === "active") - Number(a.status === "active") ||
        b.year - a.year ||
        a.name.localeCompare(b.name) ||
        a.id.localeCompare(b.id),
    );
    if (page === undefined) return sorted;
    const offset = page.offset ?? 0;
    return page.limit === undefined
      ? sorted.slice(offset)
      : sorted.slice(offset, offset + page.limit);
  }

  countSeasons(organizationId?: string): Promise<number> {
    return this.league.countSeasons(organizationId);
  }

  async getSeason(id: string): Promise<SeasonOverview> {
    assertLeagueId(id, "season");
    const season = await this.requireSeason(id);
    return { season, competitions: await this.league.listCompetitions(season.id) };
  }

  async listCompetitions(
    seasonId: string,
    page?: PageOptions,
  ): Promise<CompetitionRecord[]> {
    assertLeagueId(seasonId, "season");
    const season = await this.requireSeason(seasonId);
    return this.league.listCompetitions(season.id, page);
  }

  countCompetitions(seasonId: string): Promise<number> {
    return this.league.countCompetitions(seasonId);
  }

  async listTeams(
    competitionId: string,
    page?: PageOptions,
  ): Promise<TeamSeasonRecord[]> {
    assertLeagueId(competitionId, "competition");
    const competition = await this.requireCompetition(competitionId);
    return this.league.listTeams(competition.id, page);
  }

  countTeams(competitionId: string): Promise<number> {
    return this.league.countTeams(competitionId);
  }

  async getTeamSeason(id: string): Promise<TeamSeasonView> {
    assertLeagueId(id, "team season");
    const teamSeason = await this.league.getTeamSeason(id);
    if (!teamSeason) throw new NotFoundException(`team season ${id} not found`);
    const roster = await this.league.listRoster(teamSeason.id);
    return {
      teamSeason,
      roster: roster.map((entry) =>
        entry.namePublic
          ? entry
          : { ...entry, firstName: "", lastName: "", displayName: entry.displayName },
      ),
    };
  }

  async listGames(
    seasonId: string,
    competitionId?: string,
    page?: PageOptions,
  ): Promise<LeagueGameView[]> {
    assertLeagueId(seasonId, "season");
    const season = await this.requireSeason(seasonId);
    await this.optionalCompetition(season.id, competitionId);
    const games = await this.league.listGames(season.id, competitionId, page);
    return this.gameViews(games);
  }

  countGames(seasonId: string, competitionId?: string): Promise<number> {
    return this.league.countGames(seasonId, competitionId);
  }

  async getGame(id: string): Promise<LeagueGameDetail> {
    assertLeagueId(id, "game");
    const game = await this.league.getGame(id);
    if (!game) throw new NotFoundException(`game ${id} not found`);

    const [events, summary] = await Promise.all([
      this.events.listEvents(game.id, 0),
      this.league.getGameSummary(game.id),
    ]);
    return { game: this.gameViewFrom(game, events, summary), summary };
  }

  async getStandings(seasonId: string, competitionId?: string): Promise<StandingGroup[]> {
    assertLeagueId(seasonId, "season");
    const season = await this.requireSeason(seasonId);
    const selected = await this.optionalCompetition(season.id, competitionId);
    const competitions = selected
      ? [selected]
      : await this.league.listCompetitions(season.id);
    const games = await this.league.listGames(season.id, selected?.id);
    const views = await this.gameViews(games);

    const groups: StandingGroup[] = [];
    for (const competition of competitions) {
      const table = new Map<string, StandingRow>();
      for (const teamSeason of await this.league.listTeams(competition.id)) {
        table.set(teamSeason.id, standing(teamSeason.id, teamSeason.teamName));
      }

      for (const game of views) {
        if (game.competitionId !== competition.id) continue;
        if (game.status !== "final" && game.status !== "forfeit") continue;
        if (game.score === null) continue;
        if (game.homeTeamSeasonId === null || game.awayTeamSeasonId === null) continue;

        const home = rowFor(table, game.homeTeamSeasonId, game.homeTeam);
        const away = rowFor(table, game.awayTeamSeasonId, game.awayTeam);
        home.gamesPlayed += 1;
        away.gamesPlayed += 1;
        home.runsFor += game.score.home;
        home.runsAgainst += game.score.away;
        away.runsFor += game.score.away;
        away.runsAgainst += game.score.home;

        if (game.score.home > game.score.away) {
          home.w += 1;
          away.l += 1;
        } else if (game.score.away > game.score.home) {
          away.w += 1;
          home.l += 1;
        }
      }

      const teams = [...table.values()]
        .map((row) => ({ ...row, pct: pct(row.w, row.l) }))
        .sort(
          (a, b) =>
            b.pct - a.pct ||
            b.w - a.w ||
            a.runsAgainst - b.runsAgainst ||
            a.team.localeCompare(b.team) ||
            a.teamSeasonId.localeCompare(b.teamSeasonId),
        );

      groups.push({
        competitionId: competition.id,
        competitionName: competition.name,
        teams,
      });
    }

    return groups;
  }

  /**
   * Builds every row with two batched reads instead of per-game queries. The
   * summary batch only covers games whose log cannot answer on its own.
   */
  private async gameViews(games: readonly LeagueGameRecord[]): Promise<LeagueGameView[]> {
    if (games.length === 0) return [];

    const eventsByGame = await this.events.listEventsForGames(games.map((game) => game.id));
    const summaryIds = games
      .filter((game) => {
        const events = eventsByGame.get(game.id) ?? [];
        return !(game.coverage === "full" && events.length > 0);
      })
      .map((game) => game.id);
    const summaries =
      summaryIds.length > 0
        ? await this.league.listGameSummaries(summaryIds)
        : new Map<string, GameSummaryRecord>();

    return games.map((game) =>
      this.gameViewFrom(
        game,
        eventsByGame.get(game.id) ?? [],
        summaries.get(game.id) ?? null,
      ),
    );
  }

  /**
   * One row per game: `full` coverage prefers the log, `summary` / `external`
   * prefer the stored score, and a game with neither remains scheduled.
   */
  private gameViewFrom(
    game: LeagueGameRecord,
    events: readonly StoredEvent[],
    summary: GameSummaryRecord | null,
  ): LeagueGameView {
    if (game.coverage === "full" && events.length > 0) {
      return this.foldedView(game, events);
    }

    if (summary && summary.homeScore !== null && summary.awayScore !== null) {
      return {
        ...game,
        status: "final",
        score: { home: summary.homeScore, away: summary.awayScore },
      };
    }

    if (events.length > 0) return this.foldedView(game, events);
    return { ...game, status: "scheduled", score: null };
  }

  private foldedView(game: LeagueGameRecord, events: readonly StoredEvent[]): LeagueGameView {
    const state = foldGame(events);
    return {
      ...game,
      status: state.status,
      score: { home: state.score.home, away: state.score.away },
    };
  }

  private async requireSeason(id: string): Promise<SeasonRecord> {
    const season = await this.league.getSeason(id);
    if (!season) throw new NotFoundException(`season ${id} not found`);
    return season;
  }

  private async requireCompetition(id: string): Promise<CompetitionRecord> {
    const competition = await this.league.getCompetition(id);
    if (!competition) throw new NotFoundException(`competition ${id} not found`);
    return competition;
  }

  /** A competition filter must exist and belong to the season in the path. */
  private async optionalCompetition(
    seasonId: string,
    competitionId?: string,
  ): Promise<CompetitionRecord | undefined> {
    if (competitionId === undefined) return undefined;
    assertLeagueId(competitionId, "competition");
    const competition = await this.requireCompetition(competitionId);
    if (competition.seasonId !== seasonId) {
      throw new NotFoundException(`competition ${competitionId} not found in season ${seasonId}`);
    }
    return competition;
  }
}

function standing(teamSeasonId: string, team: string): StandingRow {
  return { teamSeasonId, team, w: 0, l: 0, runsFor: 0, runsAgainst: 0, pct: 0, gamesPlayed: 0 };
}

function rowFor(table: Map<string, StandingRow>, id: string, team: string): StandingRow {
  let row = table.get(id);
  if (!row) {
    row = standing(id, team);
    table.set(id, row);
  }
  return row;
}
