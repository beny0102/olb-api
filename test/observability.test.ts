import type { INestApplication } from "@nestjs/common";
import { ConsoleLogger } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AppModule } from "../src/app.module.js";
import { GameNotFoundFilter } from "../src/filters/game-not-found.filter.js";

let app: INestApplication;

beforeAll(async () => {
  delete process.env.DATABASE_URL;
  delete process.env.REDIS_URL;
  delete process.env.METRICS_ENABLED;
  delete process.env.METRICS_TOKEN;

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication();
  app.useLogger(
    new ConsoleLogger({ json: true, logLevels: ["error", "warn", "log"] }),
  );
  app.useGlobalFilters(new GameNotFoundFilter());
  await app.init();
});

afterAll(async () => {
  await app.close();
});

function captureStdout(): { output: () => string; restore: () => void } {
  let output = "";
  const spy = vi
    .spyOn(process.stdout, "write")
    .mockImplementation(((chunk: string | Uint8Array) => {
      output += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
      return true;
    }) as typeof process.stdout.write);
  return {
    output: () => output,
    restore: () => spy.mockRestore(),
  };
}

describe("structured request logs", () => {
  it("accepts a valid request id and echoes it", async () => {
    const response = await request(app.getHttpServer())
      .get("/health/live")
      .set("x-request-id", "req-abc12345")
      .expect(200);
    expect(response.headers["x-request-id"]).toBe("req-abc12345");
  });

  it("generates a request id when the supplied one is invalid", async () => {
    const response = await request(app.getHttpServer())
      .get("/health/live")
      .set("x-request-id", "not a valid id with spaces")
      .expect(200);
    expect(response.headers["x-request-id"]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it("emits one JSON line per request without bodies, tokens or identity", async () => {
    const captured = captureStdout();
    try {
      await request(app.getHttpServer())
        .get("/health/live")
        .set("x-request-id", "req-log-check-1")
        .set("authorization", "Bearer super-secret-token")
        .send({ email: "player@example.test", name: "Hidden Player" })
        .expect(200);
    } finally {
      captured.restore();
    }

    const parsed = captured
      .output()
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((line) => {
        const message = line.message as Record<string, unknown> | undefined;
        return message?.method === "GET";
      });

    expect(parsed.length).toBeGreaterThan(0);
    const line = parsed.at(-1)!;
    expect(line).toMatchObject({
      level: "log",
      context: "http",
      message: {
        requestId: "req-log-check-1",
        method: "GET",
        path: "/health/live",
        status: 200,
      },
    });
    expect(typeof line.timestamp).toBe("number");
    expect(typeof (line.message as Record<string, unknown>).durationMs).toBe(
      "number",
    );
    expect(captured.output()).not.toContain("super-secret-token");
    expect(captured.output()).not.toContain("player@example.test");
    expect(captured.output()).not.toContain("Hidden Player");
  });
});

describe("metrics are opt-in", () => {
  it("answers 404 while METRICS_ENABLED is unset", async () => {
    await request(app.getHttpServer()).get("/metrics").expect(404);
  });
});
