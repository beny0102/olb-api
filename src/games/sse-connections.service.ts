import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Optional,
  ServiceUnavailableException,
} from "@nestjs/common";
import { APP_CONFIG, getConfig, type AppConfig } from "../config/config.js";
import { normalizeClientIp } from "./client-ip.js";

const RETRY_AFTER_SECONDS = 5;

/** Thrown when one client address already holds its share of stream slots. */
export class SsePerIpLimitException extends HttpException {
  constructor(readonly retryAfterSeconds: number) {
    super(
      {
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
        code: "rate_limited",
        message: "SSE connection limit reached for this address; use polling",
        error: "Too Many Requests",
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}

/**
 * Per-replica SSE budget. The global cap answers 503; a single address over
 * its own cap answers 429 with `Retry-After`. Both counters are process-local,
 * which is correct for the scaled deployment: each replica gets its own
 * budget behind the gateway.
 */
@Injectable()
export class SseConnectionsService {
  readonly max: number;
  readonly maxPerIp: number;
  private active = 0;
  private readonly activeByIp = new Map<string, number>();

  constructor(
    @Optional() @Inject(APP_CONFIG) config: AppConfig = getConfig(),
  ) {
    this.max = config.sseMaxConnections;
    this.maxPerIp = config.sseMaxPerIp;
  }

  acquire(ip: string): () => void {
    const key = normalizeClientIp(ip);
    if (this.active >= this.max) {
      throw new ServiceUnavailableException(
        "SSE connection limit reached; use polling",
      );
    }

    const current = this.activeByIp.get(key) ?? 0;
    if (current >= this.maxPerIp) {
      throw new SsePerIpLimitException(RETRY_AFTER_SECONDS);
    }

    this.active += 1;
    this.activeByIp.set(key, current + 1);

    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
      const remaining = (this.activeByIp.get(key) ?? 1) - 1;
      if (remaining <= 0) this.activeByIp.delete(key);
      else this.activeByIp.set(key, remaining);
    };
  }

  snapshot(): { active: number; max: number; maxPerIp: number } {
    return { active: this.active, max: this.max, maxPerIp: this.maxPerIp };
  }
}
