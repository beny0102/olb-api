import {
  HttpException,
  HttpStatus,
  Injectable,
  ServiceUnavailableException,
} from "@nestjs/common";

const DEFAULT_MAX_CONNECTIONS = 500;
const DEFAULT_MAX_CONNECTIONS_PER_IP = 20;
const RETRY_AFTER_SECONDS = 5;

function configuredPositive(name: string, fallback: number): number {
  const parsed = Number(process.env[name] ?? fallback);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/** Thrown when one client address already holds its share of stream slots. */
export class SsePerIpLimitException extends HttpException {
  constructor(readonly retryAfterSeconds: number) {
    super(
      {
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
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
  readonly max = configuredPositive(
    "SSE_MAX_CONNECTIONS",
    DEFAULT_MAX_CONNECTIONS,
  );
  readonly maxPerIp = configuredPositive(
    "SSE_MAX_PER_IP",
    DEFAULT_MAX_CONNECTIONS_PER_IP,
  );
  private active = 0;
  private readonly activeByIp = new Map<string, number>();

  acquire(ip: string): () => void {
    if (this.active >= this.max) {
      throw new ServiceUnavailableException(
        "SSE connection limit reached; use polling",
      );
    }

    const current = this.activeByIp.get(ip) ?? 0;
    if (current >= this.maxPerIp) {
      throw new SsePerIpLimitException(RETRY_AFTER_SECONDS);
    }

    this.active += 1;
    this.activeByIp.set(ip, current + 1);

    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
      const remaining = (this.activeByIp.get(ip) ?? 1) - 1;
      if (remaining <= 0) this.activeByIp.delete(ip);
      else this.activeByIp.set(ip, remaining);
    };
  }

  snapshot(): { active: number; max: number; maxPerIp: number } {
    return { active: this.active, max: this.max, maxPerIp: this.maxPerIp };
  }
}
