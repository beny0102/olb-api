import { Injectable, ServiceUnavailableException } from "@nestjs/common";

const DEFAULT_MAX_CONNECTIONS = 500;

function configuredMax(): number {
  const parsed = Number(process.env.SSE_MAX_CONNECTIONS ?? DEFAULT_MAX_CONNECTIONS);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_CONNECTIONS;
}

/**
 * Per-replica SSE budget. When the cap is reached the endpoint answers 503;
 * the viewer treats that like any stream failure and falls back to polling.
 * The counter is process-local, which is correct for the scaled deployment:
 * each replica gets its own `SSE_MAX_CONNECTIONS` budget behind the gateway.
 */
@Injectable()
export class SseConnectionsService {
  readonly max = configuredMax();
  private active = 0;

  acquire(): () => void {
    if (this.active >= this.max) {
      throw new ServiceUnavailableException(
        "SSE connection limit reached; use polling",
      );
    }

    this.active += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
    };
  }

  snapshot(): { active: number; max: number } {
    return { active: this.active, max: this.max };
  }
}
