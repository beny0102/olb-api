import { Inject, Injectable } from "@nestjs/common";
import {
  boxScore,
  seasonStatsFromBoxes,
  type LabelledBox,
} from "@olb/contract/domain";
import type {
  CompetitionRecord,
  RosterEntryRecord,
  TeamSeasonRecord,
} from "../store/league.store.js";
import { EVENT_STORE, type EventStore } from "../store/store.js";
import { LeagueService, type StandingGroup } from "./league.service.js";

export interface PlayerIdentity {
  playerId: string;
  player: string;
  teamSeasonId: string;
  team: string;
  jersey: string | null;
  position: string | null;
}

export interface BattingLeader extends PlayerIdentity {
  pa: number;
  ab: number;
  h: number;
  hr: number;
  rbi: number;
  r: number;
  bb: number;
  so: number;
  hbp: number;
  /** Batting average rounded to three decimals, or null when AB is zero. */
  avg: number | null;
}

export interface PitchingLeader extends PlayerIdentity {
  pitches: number;
  so: number;
  bb: number;
  /** Games in which this pitcher threw at least one pitch. */
  appearances: number;
}

export interface SeasonLeaders {
  seasonId: string;
  batting: BattingLeader[];
  pitching: PitchingLeader[];
}

export interface SeasonStats extends SeasonLeaders {
  groups: StandingGroup[];
}

function publicName(entry: RosterEntryRecord): string {
  return entry.displayName || "Jugador";
}

/**
 * Season leaders are derived from the domain projection of `full` games only.
 * Summary and external games have no play-by-play, so they still count in the
 * standings but cannot contribute a batting or pitching line.
 */
@Injectable()
export class StatsService {
  constructor(
    @Inject(LeagueService) private readonly league: LeagueService,
    @Inject(EVENT_STORE) private readonly events: EventStore,
  ) {}

  async getSeasonStats(seasonId: string, competitionId?: string): Promise<SeasonStats> {
    const [groups, leaders] = await Promise.all([
      this.league.getStandings(seasonId, competitionId),
      this.getLeaders(seasonId, competitionId),
    ]);
    return { seasonId, groups, batting: leaders.batting, pitching: leaders.pitching };
  }

  async getLeaders(seasonId: string, competitionId?: string): Promise<SeasonLeaders> {
    // listGames validates the season and the optional competition, including
    // that the competition belongs to the season in the path.
    const games = await this.league.listGames(seasonId, competitionId);
    const overview = await this.league.getSeason(seasonId);
    const competitions = competitionId
      ? overview.competitions.filter((competition) => competition.id === competitionId)
      : overview.competitions;
    const refs = await this.playerIndex(competitions);

    const boxes: LabelledBox[] = [];
    for (const game of games) {
      if (game.coverage !== "full") continue;
      const events = await this.events.listEvents(game.id, 0);
      boxes.push({
        homeTeam: game.homeTeam,
        awayTeam: game.awayTeam,
        box: boxScore(events),
      });
    }

    // The domain groups by team and player. The public response keeps one
    // row per roster player, with the identity fields clients already know.
    const totals = seasonStatsFromBoxes(boxes);

    const battingLeaders = totals.batting
      .filter((line) => refs.has(line.playerId))
      .map((line): BattingLeader => {
        const ref = refs.get(line.playerId)!;
        return {
          ...ref,
          pa: line.pa,
          ab: line.ab,
          h: line.h,
          hr: line.hr,
          rbi: line.rbi,
          r: line.r,
          bb: line.bb,
          so: line.so,
          hbp: line.hbp,
          // The old projection answered null for a player with no at-bats.
          avg: line.ab === 0 ? null : line.avg,
        };
      })
      .sort(
        (a, b) =>
          (b.avg ?? -1) - (a.avg ?? -1) ||
          b.h - a.h ||
          b.hr - a.hr ||
          b.rbi - a.rbi ||
          a.player.localeCompare(b.player) ||
          a.playerId.localeCompare(b.playerId),
      );

    const pitchingLeaders = totals.pitching
      .filter((line) => refs.has(line.playerId))
      .map((line): PitchingLeader => {
        const ref = refs.get(line.playerId)!;
        return {
          ...ref,
          pitches: line.pitches,
          so: line.so,
          bb: line.bb,
          appearances: line.games,
        };
      })
      .sort(
        (a, b) =>
          b.so - a.so ||
          b.pitches - a.pitches ||
          a.bb - b.bb ||
          a.player.localeCompare(b.player) ||
          a.playerId.localeCompare(b.playerId),
      );

    return { seasonId, batting: battingLeaders, pitching: pitchingLeaders };
  }

  private async playerIndex(
    competitions: readonly CompetitionRecord[],
  ): Promise<Map<string, PlayerIdentity>> {
    const refs = new Map<string, PlayerIdentity>();

    for (const competition of competitions) {
      for (const teamSeason of await this.league.listTeams(competition.id)) {
        const { roster } = await this.league.getTeamSeason(teamSeason.id);
        for (const entry of roster) {
          if (refs.has(entry.playerId)) continue;
          refs.set(entry.playerId, identity(entry, teamSeason));
        }
      }
    }

    return refs;
  }
}

function identity(entry: RosterEntryRecord, teamSeason: TeamSeasonRecord): PlayerIdentity {
  return {
    playerId: entry.playerId,
    player: publicName(entry),
    teamSeasonId: teamSeason.id,
    team: teamSeason.teamName,
    jersey: entry.jersey,
    position: entry.primaryPosition,
  };
}
