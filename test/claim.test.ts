import { describe, expect, it } from "vitest";
import { claimLegacyGame } from "../src/games/game-claim.js";
import { SEED_ORGANIZATION_ID, SEED_SEASON_ID, seedLeague } from "../src/scripts/league-seed.js";
import { MemoryLeagueStore } from "../src/store/memory-league.store.js";
import { MemoryEventStore } from "../src/store/memory.store.js";

const LEGACY_ID = "0192f3d0-0000-7000-8000-000000000777";

describe("legacy game claim", () => {
  it("assigns an organization once and refuses catalog or claimed games", async () => {
    const events = new MemoryEventStore();
    const league = new MemoryLeagueStore();
    await seedLeague(league);
    await events.createGame({
      id: LEGACY_ID,
      homeTeam: "Marlins",
      awayTeam: "Tiburones",
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    const claimed = await claimLegacyGame({
      gameId: LEGACY_ID,
      organizationId: SEED_ORGANIZATION_ID,
      events,
      league,
    });
    expect(claimed.game.organizationId).toBe(SEED_ORGANIZATION_ID);
    expect(claimed.organization.id).toBe(SEED_ORGANIZATION_ID);
    expect((await events.getGame(LEGACY_ID))?.organizationId).toBe(SEED_ORGANIZATION_ID);

    await expect(
      claimLegacyGame({
        gameId: LEGACY_ID,
        organizationId: SEED_ORGANIZATION_ID,
        events,
        league,
      }),
    ).rejects.toThrow("already has an organization");

    const catalogGame = (await league.listGames(SEED_SEASON_ID))[0]!;
    await expect(
      claimLegacyGame({
        gameId: catalogGame.id,
        organizationId: SEED_ORGANIZATION_ID,
        events,
        league,
      }),
    ).rejects.toThrow("part of the league catalog");
  });
});
