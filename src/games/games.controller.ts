import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Inject,
  Ip,
  Param,
  Post,
  Query,
  Req,
  Res,
  Sse,
  UnauthorizedException,
  UseGuards,
  type MessageEvent,
} from "@nestjs/common";
import type { Response } from "express";
import { finalize, map, type Observable } from "rxjs";
import { AuthGuard, CurrentAuth, type AuthenticatedRequest } from "../auth/auth.guard.js";
import { AuthService, type AuthContext } from "../auth/auth.service.js";
import { GameAccessService } from "./game-access.service.js";
import {
  DEFAULT_EVENT_LIMIT,
  MAX_EVENT_LIMIT,
  GamesService,
} from "./games.service.js";
import {
  SseConnectionsService,
  SsePerIpLimitException,
} from "./sse-connections.service.js";

function parseFromSeq(value: string | undefined): number {
  if (value === undefined) return 0;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) return 0;
  return parsed;
}

const RECENT_GAMES_LIMIT = 100;
const MAX_RECENT_GAMES_LIMIT = 500;

function parseNonNegativeInt(
  value: string | undefined,
  fallback: number,
  name: string,
  max?: number,
): number {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new BadRequestException(`${name} must be a non-negative integer`);
  }
  if (max !== undefined && parsed > max) {
    throw new BadRequestException(`${name} must be at most ${max}`);
  }
  return parsed;
}

function bearerToken(header: string | undefined): string | null {
  if (typeof header !== "string") return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() || null;
}

@Controller("games")
export class GamesController {
  constructor(
    @Inject(GamesService) private readonly games: GamesService,
    @Inject(GameAccessService) private readonly access: GameAccessService,
    @Inject(SseConnectionsService)
    private readonly connections: SseConnectionsService,
    @Inject(AuthService) private readonly auth: AuthService,
  ) {}

  @Post()
  @UseGuards(AuthGuard)
  async create(@CurrentAuth() auth: AuthContext, @Body() body: unknown) {
    this.access.assertCanCreate(auth);
    return this.games.createGame(auth, body);
  }

  @Get()
  async list(
    @Res({ passthrough: true }) response: Response,
    @Query("limit") limit?: string,
    @Query("offset") offset?: string,
  ) {
    const page = {
      limit: parseNonNegativeInt(limit, RECENT_GAMES_LIMIT, "limit", MAX_RECENT_GAMES_LIMIT),
      offset: parseNonNegativeInt(offset, 0, "offset"),
    };
    const [games, total] = await Promise.all([
      this.games.listGames(page),
      this.games.countGames(),
    ]);
    response.setHeader("X-Total-Count", String(total));
    return games;
  }

  @Post(":id/start")
  @UseGuards(AuthGuard)
  async start(
    @CurrentAuth() auth: AuthContext,
    @Param("id") id: string,
    @Body() body: unknown,
  ) {
    await this.access.assertCanScore(auth, id);
    return this.games.startGame(id, body);
  }

  @Post(":id/finish")
  @UseGuards(AuthGuard)
  async finish(
    @CurrentAuth() auth: AuthContext,
    @Param("id") id: string,
    @Body() body: unknown,
  ) {
    await this.access.assertCanScore(auth, id);
    return this.games.finishGame(id, body);
  }

  @Get(":id/boxscore")
  boxscore(@Param("id") id: string) {
    return this.games.getBoxScore(id);
  }

  @Get(":id/state")
  state(@Param("id") id: string) {
    return this.games.getState(id);
  }

  @Get(":id/events")
  async events(
    @Req() request: AuthenticatedRequest,
    @Res({ passthrough: true }) response: Response,
    @Param("id") id: string,
    @Query("fromSeq") fromSeq?: string,
    @Query("limit") limit?: string,
  ) {
    let auth: AuthContext | null = null;
    if (request.headers.authorization !== undefined) {
      const token = bearerToken(request.headers.authorization);
      if (token === null) throw new UnauthorizedException("invalid bearer token");
      auth = await this.auth.authenticate(token);
      if (auth === null) throw new UnauthorizedException("invalid bearer token");
    }

    const start = parseFromSeq(fromSeq);
    const pageSize = parseNonNegativeInt(
      limit,
      DEFAULT_EVENT_LIMIT,
      "limit",
      MAX_EVENT_LIMIT,
    );
    if (pageSize === 0) throw new BadRequestException("limit must be positive");
    const [result, total] = await Promise.all([
      this.games.listEventsForViewer(auth, id, start, pageSize),
      this.games.countEvents(id, start),
    ]);
    response.setHeader("X-OLB-Projection", result.projection);
    response.setHeader("X-Total-Count", String(total));
    return result.events;
  }

  @Sse(":id/stream")
  async stream(
    @Param("id") id: string,
    @Ip() ip: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<Observable<MessageEvent>> {
    let release: () => void;
    try {
      release = this.connections.acquire(ip);
    } catch (error) {
      if (error instanceof SsePerIpLimitException) {
        response.setHeader("Retry-After", String(error.retryAfterSeconds));
      }
      throw error;
    }

    try {
      const messages = await this.games.streamGame(id);
      return messages.pipe(
        finalize(release),
        map((data): MessageEvent => ({ data })),
      );
    } catch (error) {
      release();
      throw error;
    }
  }

  @Get(":id")
  get(@Param("id") id: string) {
    return this.games.getGame(id);
  }

  @Post(":id/events")
  @UseGuards(AuthGuard)
  async append(
    @CurrentAuth() auth: AuthContext,
    @Param("id") id: string,
    @Body() body: unknown,
  ) {
    await this.access.assertCanScore(auth, id);
    return this.games.appendEvent(id, body);
  }
}
