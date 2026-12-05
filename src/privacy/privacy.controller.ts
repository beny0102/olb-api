import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  UseGuards,
} from "@nestjs/common";
import { AuthGuard, CurrentAuth } from "../auth/auth.guard.js";
import type { AuthContext } from "../auth/auth.service.js";
import { PrivacyService } from "./privacy.service.js";

@Controller("admin")
@UseGuards(AuthGuard)
export class PrivacyController {
  constructor(private readonly privacy: PrivacyService) {}

  @Post("games/:gameId/events/:eventId/redactions")
  createRedactions(
    @CurrentAuth() auth: AuthContext,
    @Param("gameId") gameId: string,
    @Param("eventId") eventId: string,
    @Body() body: unknown,
  ) {
    return this.privacy
      .createRedactions(auth, gameId, eventId, body)
      .then((redactions) => ({ redactions }));
  }

  @Get("games/:gameId/redactions")
  listRedactions(@CurrentAuth() auth: AuthContext, @Param("gameId") gameId: string) {
    return this.privacy.listRedactions(auth, gameId);
  }

  @Get("free-text")
  searchFreeText(
    @CurrentAuth() auth: AuthContext,
    @Query("q") q: string | undefined,
    @Query("limit") limit?: string,
    @Query("offset") offset?: string,
  ) {
    return this.privacy
      .searchFreeText(auth, q, parseSearchPage(limit, 100), parseSearchPage(offset, 0))
      .then((items) => ({ items }));
  }
}

function parseSearchPage(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw)) {
    throw new BadRequestException("limit and offset must be non-negative integers");
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new BadRequestException("limit and offset must be safe integers");
  }
  return value;
}
