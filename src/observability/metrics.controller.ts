import {
  Controller,
  Get,
  Headers,
  Inject,
  NotFoundException,
  Res,
  UnauthorizedException,
} from "@nestjs/common";
import type { Response } from "express";
import { timingSafeEqual } from "node:crypto";
import { APP_CONFIG, type AppConfig } from "../config/config.js";
import { SseConnectionsService } from "../games/sse-connections.service.js";
import { MetricsService } from "./metrics.service.js";

function tokenMatches(configured: string, supplied: string | undefined): boolean {
  if (!supplied) return false;
  const expected = Buffer.from(configured);
  const actual = Buffer.from(supplied);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function bearer(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(value.trim());
  return match?.[1];
}

/**
 * Opt-in Prometheus scrape target. Disabled is the default so an upgrade does
 * not publish request counts; a deployment sets `METRICS_ENABLED=1` and may
 * require a bearer token. The endpoint never includes player or user data.
 */
@Controller()
export class MetricsController {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(MetricsService) private readonly metrics: MetricsService,
    @Inject(SseConnectionsService)
    private readonly connections: SseConnectionsService,
  ) {}

  @Get("metrics")
  scrape(
    @Res({ passthrough: true }) response: Response,
    @Headers("authorization") authorization?: string,
    @Headers("x-metrics-token") metricsToken?: string,
  ): string {
    if (!this.config.metricsEnabled) throw new NotFoundException();
    if (
      this.config.metricsToken &&
      !tokenMatches(
        this.config.metricsToken,
        bearer(authorization) ?? metricsToken,
      )
    ) {
      throw new UnauthorizedException();
    }

    response.setHeader("Content-Type", "text/plain; version=0.0.4; charset=utf-8");
    response.setHeader("Cache-Control", "no-store");
    return this.metrics.render(this.connections.snapshot().active);
  }
}
