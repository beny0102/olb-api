import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import { GamesService } from "../src/games/games.service.js";
import {
  SEED_COMPETITION_IDS,
  SEED_SEASON_ID,
  SEED_TEAM_SEASON_IDS,
  seedLeague,
} from "../src/scripts/league-seed.js";
import { LEAGUE_STORE, type LeagueStore } from "../src/store/league.store.js";
import { EVENT_STORE, type EventStore } from "../src/store/store.js";

const BASELINE_DIR = new URL("./fixtures/domain-regression/", import.meta.url);
const CONTRACT_DIR = new URL("../../olb-contract/fixtures/games/", import.meta.url);

interface Fixture {
  name: string;
  gameId: string;
  homeTeam: string;
  awayTeam: string;
  leagueGame: boolean;
}

const CASES: Fixture[] = [
  {
    name: "pilot-201",
    gameId: "0192f3d0-0000-7000-8000-000000000201",
    homeTeam: "Faros",
    awayTeam: "Tiburones",
    leagueGame: true,
  },
  {
    name: "seedfull",
    gameId: "01a24587-8e59-7774-b606-af1906232359",
    homeTeam: "Tiburones",
    awayTeam: "Faros",
    leagueGame: false,
  },
];

function read<T>(url: URL): T {
  return JSON.parse(readFileSync(fileURLToPath(url), "utf8")) as T;
}

function withoutKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));
}

describe.each(CASES)("real log $name", (fixture) => {
  let app: INestApplication;
  let games: GamesService;

  beforeAll(async () => {
    delete process.env.DATABASE_URL;

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();

    const league = app.get<LeagueStore>(LEAGUE_STORE);
    const events = app.get<EventStore>(EVENT_STORE);
    games = app.get(GamesService);
    await seedLeague(league);

    await events.createGame({
      id: fixture.gameId,
      homeTeam: fixture.homeTeam,
      awayTeam: fixture.awayTeam,
      scheduledStart: null,
      venue: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    if (!fixture.leagueGame) {
      await league.upsertGame({
        id: fixture.gameId,
        seasonId: SEED_SEASON_ID,
        competitionId: SEED_COMPETITION_IDS[0]!,
        homeTeamSeasonId: SEED_TEAM_SEASON_IDS[0]!,
        awayTeamSeasonId: SEED_TEAM_SEASON_IDS[1]!,
        homeTeam: fixture.homeTeam,
        awayTeam: fixture.awayTeam,
        scheduledStart: null,
        venue: "Estadio Metropolitano · seed full",
        coverage: "full",
        dataSource: "official",
        rulesProfile: null,
        createdAt: "2026-01-01T00:00:00.000Z",
      });
    }

    const log = read<{ events: Array<Record<string, unknown>> }>(
      new URL(`${fixture.name}.json`, CONTRACT_DIR),
    );
    for (const event of log.events) {
      await games.appendEvent(fixture.gameId, event);
    }
  });

  afterAll(async () => {
    await app.close();
  });

  it("keeps the state fields the old projection published", async () => {
    const before = read<Record<string, unknown>>(
      new URL(`${fixture.name}.state.before.json`, BASELINE_DIR),
    );
    const after = (await games.getState(fixture.gameId)) as unknown as Record<string, unknown>;
    delete before.batter;

    // batter is the documented fix (it now rotates); the other new fields are
    // additive and are not part of the old contract this test compares.
    const comparable = Object.fromEntries(
      Object.keys(before).map((key) => [key, after[key]]),
    );
    expect(comparable).toEqual(before);
  });

  it("keeps the public box score labels and values", async () => {
    const before = read<Record<string, unknown>>(
      new URL(`${fixture.name}.boxscore.before.json`, BASELINE_DIR),
    );
    const after = (await games.getBoxScore(fixture.gameId)) as unknown as Record<
      string,
      unknown
    >;
    expect(withoutKeys(after, ["unofficial"])).toEqual(before);
  });

  it("derives the same standings", async () => {
    const before = read<Record<string, unknown>>(
      new URL(`${fixture.name === "pilot-201" ? "pilot" : "seedfull"}.standings.before.json`, BASELINE_DIR),
    );
    expect(await games.getStandings()).toEqual(before);
  });

  if (fixture.name === "seedfull") {
    it("keeps season stats, fixing only the credited runs (AUD-DOM-05)", async () => {
      const response = await fetchStats(app);
      const before = read<SeasonStatsBody>(new URL("seedfull.stats.before.json", BASELINE_DIR));

      const expected = structuredClone(before);
      for (const row of expected.batting) {
        // The old aggregation never credited the batter's run on a home run
        // without an explicit advance; the domain does (AUD-DOM-05).
        row.r += row.hr;
      }

      expect(response.groups).toEqual(expected.groups);
      expect(response.batting).toEqual(expected.batting);
      expect(response.pitching).toEqual(expected.pitching);
    });
  }
});

interface SeasonStatsBody {
  seasonId: string;
  groups: unknown;
  batting: Array<{ hr: number; r: number } & Record<string, unknown>>;
  pitching: unknown;
}

async function fetchStats(app: INestApplication): Promise<SeasonStatsBody> {
  // The stats endpoint is public; use the same HTTP JSON a client receives.
  const result = await request(app.getHttpServer())
    .get(`/seasons/${SEED_SEASON_ID}/stats`)
    .expect(200);
  return result.body as SeasonStatsBody;
}
