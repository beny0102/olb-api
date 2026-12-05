import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  SEED_COMPETITION_IDS,
  SEED_ORGANIZATION_ID,
  SEED_SEASON_ID,
  SEED_TEAM_SEASON_IDS,
  seedLeague,
} from "../src/scripts/league-seed.js";
import { LeagueService } from "../src/league/league.service.js";
import { MemoryLeagueStore } from "../src/store/memory-league.store.js";
import type { EventStore } from "../src/store/store.js";

describe("league store (memory)", () => {
  const store = new MemoryLeagueStore();

  beforeAll(async () => {
    await seedLeague(store);
  });

  it("reads the seeded organization and season", async () => {
    const organizations = await store.listOrganizations();
    expect(organizations).toHaveLength(1);
    expect(organizations[0]).toMatchObject({
      id: SEED_ORGANIZATION_ID,
      name: "Liga Metropolitana",
      slug: "liga-metropolitana",
    });

    const season = await store.getSeason(SEED_SEASON_ID);
    expect(season).toMatchObject({
      id: SEED_SEASON_ID,
      organizationId: SEED_ORGANIZATION_ID,
      name: "2026",
      year: 2026,
      status: "active",
      startsOn: "2026-03-01",
      endsOn: "2026-11-30",
    });

    expect(await store.listSeasons(SEED_ORGANIZATION_ID)).toHaveLength(1);
    expect(await store.getSeason("0192f3d0-0000-7000-8000-000000000099")).toBeNull();
  });

  it("reads two divisions in sort order", async () => {
    const competitions = await store.listCompetitions(SEED_SEASON_ID);
    expect(competitions.map((row) => row.name)).toEqual(["Zona Norte", "Zona Sur"]);
    expect(competitions.map((row) => row.id)).toEqual([...SEED_COMPETITION_IDS]);
    expect(competitions.every((row) => row.kind === "division" && row.level === 1)).toBe(true);
  });

  it("reads the four teams grouped by division", async () => {
    const norte = await store.listTeams(SEED_COMPETITION_IDS[0]);
    expect(norte.map((row) => row.name)).toEqual(["Faros", "Tiburones"]);
    expect(norte.every((row) => row.competitionName === "Zona Norte")).toBe(true);
    expect(norte.every((row) => row.teamName === row.name)).toBe(true);

    const sur = await store.listTeams(SEED_COMPETITION_IDS[1]);
    expect(sur.map((row) => row.name)).toEqual(["Corsarios", "Mantarrayos"]);
    expect(sur.every((row) => row.competitionName === "Zona Sur")).toBe(true);
  });

  it("reads one team season with team and competition names", async () => {
    const teamSeason = await store.getTeamSeason(SEED_TEAM_SEASON_IDS[0]);
    expect(teamSeason).toMatchObject({
      id: SEED_TEAM_SEASON_IDS[0],
      name: "Tiburones",
      abbreviation: "TIB",
      teamName: "Tiburones",
      competitionName: "Zona Norte",
    });
    expect(await store.getTeamSeason("0192f3d0-0000-7000-8000-000000000099")).toBeNull();
  });

  it("reads an 18-player roster ordered by jersey", async () => {
    const roster = await store.listRoster(SEED_TEAM_SEASON_IDS[0]);
    expect(roster).toHaveLength(18);
    expect(roster.map((row) => row.jersey)).toEqual([
      "2",
      "7",
      "11",
      "13",
      "17",
      "21",
      "24",
      "27",
      "31",
      "33",
      "38",
      "41",
      "44",
      "48",
      "51",
      "55",
      "59",
      "62",
    ]);
    expect(roster[0]).toMatchObject({
      firstName: "Alejandro",
      lastName: "Aguilar",
      primaryPosition: "C",
      eligibilityStart: "2026-03-01",
      status: "active",
    });
    expect(roster.map((row) => row.primaryPosition).slice(0, 10)).toEqual([
      "C",
      "C",
      "1B",
      "2B",
      "3B",
      "SS",
      "LF",
      "CF",
      "RF",
      "DH",
    ]);

    let total = 0;
    for (const teamSeasonId of SEED_TEAM_SEASON_IDS) {
      const club = await store.listRoster(teamSeasonId);
      total += club.length;
      expect(new Set(club.map((row) => row.lastName)).size).toBeGreaterThanOrEqual(10);
      expect(club.filter((row) => row.primaryPosition === "P")).toHaveLength(4);
    }
    expect(total).toBe(72);
  });

  it("lists the organization catalog by name and surname", async () => {
    const teams = await store.listTeamsByOrganization(SEED_ORGANIZATION_ID);
    expect(teams.map((row) => row.name)).toEqual([
      "Corsarios",
      "Faros",
      "Mantarrayos",
      "Tiburones",
    ]);

    const players = await store.listPlayersByOrganization(SEED_ORGANIZATION_ID);
    expect(players).toHaveLength(72);
    const keys = players.map(
      (row) => `${row.lastName}\u0000${row.firstName}`,
    );
    expect(keys).toEqual(
      [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    );

    expect(
      await store.listPlayersByOrganization("0192f3d0-0000-7009-8000-000000000001"),
    ).toEqual([]);
  });

  it("reads eight games with the two seeded summaries", async () => {
    const games = await store.listGames(SEED_SEASON_ID);
    expect(games).toHaveLength(8);
    expect(games[0]).toMatchObject({
      id: "0192f3d0-0000-7000-8000-000000000200",
      homeTeam: "Tiburones",
      awayTeam: "Faros",
      scheduledStart: "2026-03-07T23:00:00.000Z",
      competitionId: SEED_COMPETITION_IDS[0],
      coverage: "summary",
      dataSource: "import",
      lastSeq: -1,
    });
    expect(games[2]).toMatchObject({
      id: "0192f3d0-0000-7000-8000-000000000202",
      homeTeam: "Mantarrayos",
      awayTeam: "Corsarios",
      competitionId: SEED_COMPETITION_IDS[1],
      coverage: "summary",
    });
    expect(games[1]).toMatchObject({ coverage: "full", dataSource: "official" });
    expect(games[7]!.scheduledStart).toBe("2026-04-25T23:00:00.000Z");
    expect(games.every((row) => row.seasonId === SEED_SEASON_ID)).toBe(true);

    const norte = await store.listGames(SEED_SEASON_ID, SEED_COMPETITION_IDS[0]);
    expect(norte).toHaveLength(4);
    expect(norte.every((row) => row.competitionId === SEED_COMPETITION_IDS[0])).toBe(true);

    const sur = await store.listGames(SEED_SEASON_ID, SEED_COMPETITION_IDS[1]);
    expect(sur).toHaveLength(4);
    expect(sur.every((row) => row.competitionId === SEED_COMPETITION_IDS[1])).toBe(true);
  });

  it("reads one game by id and its stored summary", async () => {
    const game = await store.getGame("0192f3d0-0000-7000-8000-000000000200");
    expect(game).toMatchObject({
      id: "0192f3d0-0000-7000-8000-000000000200",
      homeTeam: "Tiburones",
      awayTeam: "Faros",
      coverage: "summary",
    });

    const summary = await store.getGameSummary(game!.id);
    expect(summary).toMatchObject({
      homeScore: 5,
      awayScore: 3,
      linescore: null,
      teamBox: null,
      source: "seed",
    });

    expect(await store.getGame("0192f3d0-0000-7000-8000-000000000099")).toBeNull();
  });

  it("seeds idempotently", async () => {
    await seedLeague(store);
    await seedLeague(store);

    const organizations = await store.listOrganizations();
    const seasons = await store.listSeasons(SEED_ORGANIZATION_ID);
    const competitions = await store.listCompetitions(SEED_SEASON_ID);
    const teams = (
      await Promise.all(competitions.map((row) => store.listTeams(row.id)))
    ).flat();
    const rosters = await Promise.all(teams.map((row) => store.listRoster(row.id)));
    const games = await store.listGames(SEED_SEASON_ID);
    const roster = rosters.flat();

    expect(organizations).toHaveLength(1);
    expect(seasons).toHaveLength(1);
    expect(competitions).toHaveLength(2);
    expect(teams).toHaveLength(4);
    expect(roster).toHaveLength(72);
    expect(new Set(roster.map((row) => row.playerId)).size).toBe(72);
    for (const rows of rosters) {
      expect(rows).toHaveLength(18);
      expect(new Set(rows.map((row) => row.lastName)).size).toBeGreaterThanOrEqual(10);
      expect(rows.filter((row) => row.primaryPosition === "P")).toHaveLength(4);
    }
    expect(games).toHaveLength(8);
  });

  it("does not rewrite an existing player or duplicate rows on a second run", async () => {
    const players = await store.listPlayersByOrganization(SEED_ORGANIZATION_ID);
    const player = players[0]!;
    await store.updatePlayer({ ...player, namePublic: true });

    const organizationCount = (await store.listOrganizations()).length;
    const playerCount = (
      await store.listPlayersByOrganization(SEED_ORGANIZATION_ID)
    ).length;

    await seedLeague(store);

    expect((await store.getPlayer(player.id))?.namePublic).toBe(true);
    expect(await store.listOrganizations()).toHaveLength(organizationCount);
    expect(await store.listPlayersByOrganization(SEED_ORGANIZATION_ID)).toHaveLength(
      playerCount,
    );
  });
});

describe("season paging", () => {
  it("orders active seasons first and pages in the store", async () => {
    const store = new MemoryLeagueStore();
    const organization = await store.upsertOrganization({
      id: "0192f3d0-0000-7000-8000-000000000501",
      name: "Liga Páginas",
      slug: "liga-paginas",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    const season = (id: string, name: string, year: number, status: "active" | "archived") =>
      store.upsertSeason({
        id,
        organizationId: organization.id,
        name,
        year,
        status,
        startsOn: null,
        endsOn: null,
      });
    await season("0192f3d0-0000-7000-8000-000000000502", "2024", 2024, "active");
    await season("0192f3d0-0000-7000-8000-000000000503", "2026", 2026, "active");
    await season("0192f3d0-0000-7000-8000-000000000504", "2027", 2027, "archived");

    const first = await store.listSeasons(organization.id, { limit: 2 });
    expect(first.map((row) => row.name)).toEqual(["2026", "2024"]);
    const second = await store.listSeasons(organization.id, { limit: 2, offset: 2 });
    expect(second.map((row) => row.name)).toEqual(["2027"]);

    const forwarded = vi.spyOn(store, "listSeasons");
    const service = new LeagueService(store, {} as EventStore);
    await service.listSeasons(organization.id, { limit: 1, offset: 1 });
    expect(forwarded).toHaveBeenCalledWith(organization.id, { limit: 1, offset: 1 });
  });
});
