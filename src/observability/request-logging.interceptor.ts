import { Injectable, type NestInterceptor, type ExecutionContext, type CallHandler } from "@nestjs/common";
import { Logger } from "@nestjs/common";
import type { Request, Response } from "express";
import { randomUUID } from "node:crypto";
import type { Observable } from "rxjs";
import { MetricsService } from "./metrics.service.js";

const REQUEST_ID_HEADER = "x-request-id";
const REQUEST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;

export function requestId(value: string | string[] | undefined): string {
  if (typeof value === "string" && REQUEST_ID_PATTERN.test(value)) return value;
  return randomUUID();
}

/**
 * Low-cardinality route label. Query strings, bodies and headers never enter a
 * log line: the first can carry free-text search, the others credentials.
 */
export function routeLabel(request: Request): string {
  const routePath = request.route?.path;
  if (typeof routePath !== "string") return "unmatched";
  const joined = `${request.baseUrl ?? ""}${routePath}`.replace(/\/+/g, "/");
  return joined.length > 1 ? joined.replace(/\/$/, "") : joined;
}

@Injectable()
export class RequestLoggingInterceptor implements NestInterceptor {
  private readonly logger = new Logger("http");

  constructor(private readonly metrics: MetricsService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== "http") return next.handle();

    const http = context.switchToHttp();
    const request = http.getRequest<Request>();
    const response = http.getResponse<Response>();
    const id = requestId(request.headers[REQUEST_ID_HEADER]);
    const startedAt = performance.now();

    response.setHeader("X-Request-Id", id);
    response.locals.requestId = id;

    let emitted = false;
    const finish = (): void => {
      if (emitted) return;
      emitted = true;
      const durationMs = Math.round((performance.now() - startedAt) * 10) / 10;
      const route = routeLabel(request);
      this.metrics.recordRequest(request.method, route, response.statusCode);
      this.logger.log({
        requestId: id,
        method: request.method,
        path: route,
        status: response.statusCode,
        durationMs,
      });
    };
    response.once("finish", finish);
    response.once("close", finish);

    return next.handle();
  }
}
