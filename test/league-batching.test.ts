import { afterEach, describe, expect, it, vi } from "vitest";
import { LeagueService } from "../src/league/league.service.js";
import { SEED_SEASON_ID, seedLeague } from "../src/scripts/league-seed.js";
import { MemoryLeagueStore } from "../src/store/memory-league.store.js";
import { MemoryEventStore } from "../src/store/memory.store.js";

describe("LeagueService batched reads", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function setup(): Promise<{
    service: LeagueService;
    league: MemoryLeagueStore;
    events: MemoryEventStore;
  }> {
    const league = new MemoryLeagueStore();
    const events = new MemoryEventStore();
    await seedLeague(league);
    return { service: new LeagueService(league, events), league, events };
  }

  it("lists games with one event batch and one summary batch", async () => {
    const { service, league, events } = await setup();
    const perGameEvents = vi.spyOn(events, "listEvents");
    const eventBatch = vi.spyOn(events, "listEventsForGames");
    const perGameSummary = vi.spyOn(league, "getGameSummary");
    const summaryBatch = vi.spyOn(league, "listGameSummaries");

    const games = await service.listGames(SEED_SEASON_ID);

    expect(games).toHaveLength(8);
    expect(perGameEvents).not.toHaveBeenCalled();
    expect(eventBatch).toHaveBeenCalledOnce();
    expect(perGameSummary).not.toHaveBeenCalled();
    expect(summaryBatch).toHaveBeenCalledOnce();
  });

  it("builds standings from the same batched rows", async () => {
    const { service, league, events } = await setup();
    const perGameEvents = vi.spyOn(events, "listEvents");
    const eventBatch = vi.spyOn(events, "listEventsForGames");
    const perGameSummary = vi.spyOn(league, "getGameSummary");
    const summaryBatch = vi.spyOn(league, "listGameSummaries");

    const groups = await service.getStandings(SEED_SEASON_ID);

    expect(groups).toHaveLength(2);
    expect(perGameEvents).not.toHaveBeenCalled();
    expect(eventBatch).toHaveBeenCalledOnce();
    expect(perGameSummary).not.toHaveBeenCalled();
    expect(summaryBatch).toHaveBeenCalledOnce();
  });

  it("keeps the single-game read on the existing per-game methods", async () => {
    const { service, league, events } = await setup();
    const game = (await league.listGames(SEED_SEASON_ID))[0]!;
    const eventRead = vi.spyOn(events, "listEvents");
    const summaryRead = vi.spyOn(league, "getGameSummary");

    const detail = await service.getGame(game.id);

    expect(detail.game.id).toBe(game.id);
    expect(eventRead).toHaveBeenCalledOnce();
    expect(summaryRead).toHaveBeenCalledOnce();
  });
});
