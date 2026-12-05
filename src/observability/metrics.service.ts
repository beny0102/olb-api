import { Injectable } from "@nestjs/common";

interface RequestKey {
  method: string;
  route: string;
  status: number;
}

function label(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

/**
 * Process-local Prometheus counters. There is no aggregation across replicas:
 * Prometheus scrapes each pod and sums by the pod label, which keeps the API
 * free of shared metric storage.
 */
@Injectable()
export class MetricsService {
  private readonly requests = new Map<string, number>();
  private eventAppends = 0;

  recordRequest(method: string, route: string, status: number): void {
    const key = JSON.stringify({
      method: method.toUpperCase(),
      route,
      status,
    } satisfies RequestKey);
    this.requests.set(key, (this.requests.get(key) ?? 0) + 1);
  }

  recordEventAppend(count = 1): void {
    this.eventAppends += count;
  }

  render(activeStreams: number): string {
    const lines = [
      "# HELP olb_api_http_requests_total HTTP requests handled by the API.",
      "# TYPE olb_api_http_requests_total counter",
    ];
    const entries = [...this.requests.entries()].sort(([left], [right]) =>
      left.localeCompare(right),
    );
    for (const [key, count] of entries) {
      const request = JSON.parse(key) as RequestKey;
      lines.push(
        `olb_api_http_requests_total{method="${label(request.method)}",` +
          `route="${label(request.route)}",status="${request.status}"} ${count}`,
      );
    }

    lines.push(
      "# HELP olb_api_sse_active_streams SSE streams currently open on this process.",
      "# TYPE olb_api_sse_active_streams gauge",
      `olb_api_sse_active_streams ${activeStreams}`,
      "# HELP olb_api_event_appends_total Events appended through the game API.",
      "# TYPE olb_api_event_appends_total counter",
      `olb_api_event_appends_total ${this.eventAppends}`,
      "",
    );
    return lines.join("\n");
  }
}
