import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import type { StoredEvent } from "@olb/contract/domain";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LeagueService } from "../src/league/league.service.js";
import { SEED_SEASON_ID, seedLeague } from "../src/scripts/league-seed.js";
import { LEAGUE_STORE, type LeagueStore } from "../src/store/league.store.js";
import { PG_POOL } from "../src/store/pg.js";
import { EVENT_STORE, type EventStore } from "../src/store/store.js";
import { AppModule } from "../src/app.module.js";

const enabled = Boolean(process.env.TEST_DATABASE_URL);
const schema = `olb_league_batch_${process.pid}`;

describe.skipIf(!enabled)("seeded league query counts", () => {
  let app: INestApplication;
  let admin: Pool;
  let previousDatabaseUrl: string | undefined;
  let league: LeagueStore;
  let events: EventStore;
  let service: LeagueService;
  let queryCount = 0;

  beforeAll(async () => {
    const databaseUrl = process.env.TEST_DATABASE_URL!;
    previousDatabaseUrl = process.env.DATABASE_URL;

    admin = new Pool({ connectionString: databaseUrl });
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.query(`CREATE SCHEMA "${schema}"`);

    const scoped = new URL(databaseUrl);
    scoped.searchParams.set("options", `-c search_path=${schema}`);
    process.env.DATABASE_URL = scoped.toString();

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();

    league = app.get<LeagueStore>(LEAGUE_STORE);
    events = app.get<EventStore>(EVENT_STORE);
    service = new LeagueService(league, events);
    await seedLeague(league);

    const pool = app.get<Pool>(PG_POOL);
    const originalQuery = pool.query.bind(pool);
    pool.query = ((...args: Parameters<typeof originalQuery>) => {
      queryCount += 1;
      return originalQuery(...args);
    }) as typeof pool.query;
  });

  afterAll(async () => {
    await app?.close();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
  });

  /** The shape of the old `gameView` loop, used only to count its queries. */
  async function oldListView(): Promise<void> {
    await league.getSeason(SEED_SEASON_ID);
    const games = await league.listGames(SEED_SEASON_ID);
    await Promise.all(
      games.map(async (game) => {
        const log: StoredEvent[] = await events.listEvents(game.id, 0);
        if (game.coverage === "full" && log.length > 0) return;
        await league.getGameSummary(game.id);
      }),
    );
  }

  it("reduces listGames from O(games) queries to a fixed batch", async () => {
    queryCount = 0;
    await oldListView();
    const before = queryCount;

    queryCount = 0;
    const views = await service.listGames(SEED_SEASON_ID);
    const after = queryCount;

    expect(views).toHaveLength(8);
    expect(before).toBeGreaterThan(10);
    expect(after).toBeLessThanOrEqual(4);
    process.stdout.write(
      `league listGames queries: before=${before} after=${after}\n`,
    );
  });

  it("reduces getStandings the same way", async () => {
    queryCount = 0;
    await oldListView();
    await Promise.all(
      (await league.listCompetitions(SEED_SEASON_ID)).map((competition) =>
        league.listTeams(competition.id),
      ),
    );
    const before = queryCount;

    queryCount = 0;
    const groups = await service.getStandings(SEED_SEASON_ID);
    const after = queryCount;

    expect(groups).toHaveLength(2);
    expect(before).toBeGreaterThan(15);
    expect(after).toBeLessThanOrEqual(8);
    process.stdout.write(
      `league getStandings queries: before=${before} after=${after}\n`,
    );
  });
});
