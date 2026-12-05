import {
  BadRequestException,
  Controller,
  ForbiddenException,
  Get,
  Query,
  Res,
  UseGuards,
} from "@nestjs/common";
import type { Response } from "express";
import { AuthGuard, CurrentAuth } from "../auth/auth.guard.js";
import type { AuthContext } from "../auth/auth.service.js";
import { GameAccessService } from "../games/game-access.service.js";
import { AuditLog } from "./audit-log.service.js";

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const MAX_OFFSET = 1_000_000;

@Controller("admin")
@UseGuards(AuthGuard)
export class AuditController {
  constructor(
    private readonly audit: AuditLog,
    private readonly access: GameAccessService,
  ) {}

  /** Newest first, limited to organizations where the caller is org_admin. */
  @Get("audit-log")
  async list(
    @CurrentAuth() auth: AuthContext,
    @Res({ passthrough: true }) response: Response,
    @Query("limit") limitRaw?: string,
    @Query("offset") offsetRaw?: string,
  ) {
    const organizationIds = await this.access.organizationIdsForRole(auth, "org_admin");
    if (organizationIds.length === 0) {
      throw new ForbiddenException("organization admin role required");
    }

    const limit = parseInteger(limitRaw, "limit", DEFAULT_LIMIT, 1, MAX_LIMIT);
    const offset = parseInteger(offsetRaw, "offset", 0, 0, MAX_OFFSET);
    const [entries, total] = await Promise.all([
      this.audit.list(organizationIds, limit, offset),
      this.audit.count(organizationIds),
    ]);
    response.setHeader("X-Total-Count", String(total));
    return { entries, limit, offset };
  }
}

function parseInteger(
  raw: string | undefined,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw)) {
    throw new BadRequestException(`${name} must be an integer`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new BadRequestException(`${name} must be between ${min} and ${max}`);
  }
  return value;
}
