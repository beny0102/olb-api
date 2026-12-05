import type { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import { GameNotFoundFilter } from "../src/filters/game-not-found.filter.js";
import { configureSecurity } from "../src/security-headers.js";

let app: NestExpressApplication;

beforeAll(async () => {
  delete process.env.DATABASE_URL;
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication<NestExpressApplication>();
  app.useGlobalFilters(new GameNotFoundFilter());
  configureSecurity(app);
  await app.init();
});

afterAll(async () => {
  await app.close();
});

describe("security headers", () => {
  it("adds Vary: Authorization everywhere and hides the framework header", async () => {
    const response = await request(app.getHttpServer()).get("/health").expect(200);
    expect(response.headers.vary).toContain("Authorization");
    expect(response.headers["x-powered-by"]).toBeUndefined();
    expect(response.headers["cache-control"]).toBeUndefined();
  });

  it.each(["/setup/status", "/admin/users", "/auth/me"])(
    "marks %s as no-store",
    async (path) => {
      const response = await request(app.getHttpServer()).get(path);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.headers.vary).toContain("Authorization");
    },
  );

  it("marks any authenticated public request as no-store", async () => {
    const response = await request(app.getHttpServer())
      .get("/games")
      .set("authorization", "Bearer any-token");
    expect(response.headers["cache-control"]).toBe("no-store");
  });

  it("marks a failed login as no-store", async () => {
    const response = await request(app.getHttpServer())
      .post("/auth/login")
      .send({ email: "missing@liga-metropolitana.olb", password: "wrong-password" });
    expect(response.headers["cache-control"]).toBe("no-store");
  });
});
