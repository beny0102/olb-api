import {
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
import { GamesService } from "./games.service.js";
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
  list() {
    return this.games.listGames();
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
  ) {
    let auth: AuthContext | null = null;
    if (request.headers.authorization !== undefined) {
      const token = bearerToken(request.headers.authorization);
      if (token === null) throw new UnauthorizedException("invalid bearer token");
      auth = await this.auth.authenticate(token);
      if (auth === null) throw new UnauthorizedException("invalid bearer token");
    }

    const result = await this.games.listEventsForViewer(auth, id, parseFromSeq(fromSeq));
    response.setHeader("X-OLB-Projection", result.projection);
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
