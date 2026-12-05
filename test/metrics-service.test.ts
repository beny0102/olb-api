import { describe, expect, it } from "vitest";
import { MetricsService } from "../src/observability/metrics.service.js";

describe("Prometheus metrics", () => {
  it("renders request counts, stream gauge and event appends", () => {
    const metrics = new MetricsService();
    metrics.recordRequest("GET", "/health", 200);
    metrics.recordRequest("GET", "/health", 200);
    metrics.recordRequest("GET", "/games/:id", 404);
    metrics.recordEventAppend(3);

    const output = metrics.render(2);
    expect(output).toContain(
      'olb_api_http_requests_total{method="GET",route="/health",status="200"} 2',
    );
    expect(output).toContain(
      'olb_api_http_requests_total{method="GET",route="/games/:id",status="404"} 1',
    );
    expect(output).toContain("olb_api_sse_active_streams 2");
    expect(output).toContain("olb_api_event_appends_total 3");
    expect(output.endsWith("\n")).toBe(true);
  });

  it("escapes label values", () => {
    const metrics = new MetricsService();
    metrics.recordRequest("GET", '/odd"route', 200);
    expect(metrics.render(0)).toContain('route="/odd\\"route"');
  });
});
