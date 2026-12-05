import { Controller, Get, Inject, Res } from "@nestjs/common";
import type { Response } from "express";
import { GameStreamService } from "./games/game-stream.service.js";
import { SseConnectionsService } from "./games/sse-connections.service.js";
import { ReadinessService } from "./health/readiness.service.js";
import { EVENT_STORE, type EventStore } from "./store/store.js";

/**
 * `/health/live` answers while the process is running. `/health/ready` adds
 * database, migration and realtime checks. `/health` keeps the shape older
 * deployments and the web viewer expect, but its status code follows readiness
 * so the Docker and compose healthchecks stop routing to a broken replica.
 */
@Controller("health")
export class HealthController {
  constructor(
    @Inject(EVENT_STORE) private readonly store: EventStore,
    @Inject(GameStreamService) private readonly stream: GameStreamService,
    @Inject(SseConnectionsService)
    private readonly connections: SseConnectionsService,
    @Inject(ReadinessService) private readonly readiness: ReadinessService,
  ) {}

  @Get("live")
  live(): { status: "ok" } {
    return { status: "ok" };
  }

  @Get("ready")
  async ready(@Res({ passthrough: true }) response: Response) {
    const report = await this.readiness.check();
    response.status(report.ready ? 200 : 503);
    return report.ready
      ? { status: "ok" }
      : { status: "unavailable", reason: report.reasons.join("; ") };
  }

  @Get()
  async check(@Res({ passthrough: true }) response: Response) {
    const report = await this.readiness.check();
    response.status(report.ready ? 200 : 503);
    return {
      status: report.ready ? "ok" : "unavailable",
      ...(report.ready ? {} : { reason: report.reasons.join("; ") }),
      contract: "olb.event/1",
      storage: this.store.kind,
      realtime: {
        mode: this.stream.kind,
        connected: report.realtime,
        sse: this.connections.snapshot(),
      },
      time: new Date().toISOString(),
    };
  }
}
