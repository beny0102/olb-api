import {
  BadRequestException,
  Controller,
  Get,
  Inject,
  Param,
  Query,
  Res,
} from "@nestjs/common";
import type { Response } from "express";
import type { PageOptions } from "../store/league.store.js";
import { LeagueService } from "./league.service.js";
import { StatsService } from "./stats.service.js";

function optional(value: string | undefined): string | undefined {
  return value === undefined || value === "" ? undefined : value;
}

const MAX_PAGE_SIZE = 1000;

function parsePage(limit: string | undefined, offset: string | undefined): PageOptions {
  const page: PageOptions = {};
  if (limit !== undefined && limit !== "") {
    const parsed = Number(limit);
    if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > MAX_PAGE_SIZE) {
      throw new BadRequestException(`limit must be an integer between 1 and ${MAX_PAGE_SIZE}`);
    }
    page.limit = parsed;
  }
  if (offset !== undefined && offset !== "") {
    const parsed = Number(offset);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      throw new BadRequestException("offset must be a safe non-negative integer");
    }
    page.offset = parsed;
  }
  return page;
}

function setTotal(response: Response, total: number): void {
  response.setHeader("X-Total-Count", String(total));
}

@Controller()
export class LeagueController {
  constructor(
    @Inject(LeagueService) private readonly league: LeagueService,
    @Inject(StatsService) private readonly stats: StatsService,
  ) {}

  @Get("organizations")
  async organizations(
    @Res({ passthrough: true }) response: Response,
    @Query("limit") limit?: string,
    @Query("offset") offset?: string,
  ) {
    const page = parsePage(limit, offset);
    const [rows, total] = await Promise.all([
      this.league.listOrganizations(page),
      this.league.countOrganizations(),
    ]);
    setTotal(response, total);
    return rows;
  }

  @Get("seasons")
  async seasons(
    @Res({ passthrough: true }) response: Response,
    @Query("organizationId") organizationId?: string,
    @Query("limit") limit?: string,
    @Query("offset") offset?: string,
  ) {
    const page = parsePage(limit, offset);
    const scopedId = optional(organizationId);
    const [rows, total] = await Promise.all([
      this.league.listSeasons(scopedId, page),
      this.league.countSeasons(scopedId),
    ]);
    setTotal(response, total);
    return rows;
  }

  @Get("seasons/:id")
  season(@Param("id") id: string) {
    return this.league.getSeason(id);
  }

  @Get("seasons/:id/competitions")
  async competitions(
    @Res({ passthrough: true }) response: Response,
    @Param("id") id: string,
    @Query("limit") limit?: string,
    @Query("offset") offset?: string,
  ) {
    const page = parsePage(limit, offset);
    const [rows, total] = await Promise.all([
      this.league.listCompetitions(id, page),
      this.league.countCompetitions(id),
    ]);
    setTotal(response, total);
    return rows;
  }

  @Get("competitions/:id/teams")
  async teams(
    @Res({ passthrough: true }) response: Response,
    @Param("id") id: string,
    @Query("limit") limit?: string,
    @Query("offset") offset?: string,
  ) {
    const page = parsePage(limit, offset);
    const [rows, total] = await Promise.all([
      this.league.listTeams(id, page),
      this.league.countTeams(id),
    ]);
    setTotal(response, total);
    return rows;
  }

  @Get("team-seasons/:id")
  teamSeason(@Param("id") id: string) {
    return this.league.getTeamSeason(id);
  }

  @Get("seasons/:id/games")
  async games(
    @Res({ passthrough: true }) response: Response,
    @Param("id") id: string,
    @Query("competitionId") competitionId?: string,
    @Query("limit") limit?: string,
    @Query("offset") offset?: string,
  ) {
    const page = parsePage(limit, offset);
    const scopedId = optional(competitionId);
    const [rows, total] = await Promise.all([
      this.league.listGames(id, scopedId, page),
      this.league.countGames(id, scopedId),
    ]);
    setTotal(response, total);
    return rows;
  }

  @Get("seasons/:id/standings")
  standings(@Param("id") id: string, @Query("competitionId") competitionId?: string) {
    return this.league.getStandings(id, optional(competitionId));
  }

  @Get("seasons/:id/leaders")
  leaders(@Param("id") id: string, @Query("competitionId") competitionId?: string) {
    return this.stats.getLeaders(id, optional(competitionId));
  }

  @Get("seasons/:id/stats")
  statsForSeason(@Param("id") id: string, @Query("competitionId") competitionId?: string) {
    return this.stats.getSeasonStats(id, optional(competitionId));
  }

  @Get("league-games/:id")
  leagueGame(@Param("id") id: string) {
    return this.league.getGame(id);
  }
}
