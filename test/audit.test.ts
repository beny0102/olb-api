import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import { GameNotFoundFilter } from "../src/filters/game-not-found.filter.js";
import {
  SEED_ORGANIZATION_ID,
  SEED_SEASON_ID,
  seedLeague,
} from "../src/scripts/league-seed.js";
import { LEAGUE_STORE, type LeagueStore } from "../src/store/league.store.js";
import {
  login,
  seedTestAuth,
  TIBURONES_EMAIL,
  TIBURONES_PASSWORD,
} from "./support/auth.js";

let app: INestApplication;
let token: string;
let teamToken: string;

beforeAll(async () => {
  delete process.env.DATABASE_URL;

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication();
  app.useGlobalFilters(new GameNotFoundFilter());
  await app.init();

  await seedLeague(app.get<LeagueStore>(LEAGUE_STORE));
  await seedTestAuth(app);
  token = await login(app);
  teamToken = await login(app, TIBURONES_EMAIL, TIBURONES_PASSWORD);
});

afterAll(async () => {
  await app?.close();
});

function auth(call: request.Test): request.Test {
  return call.set("authorization", `Bearer ${token}`);
}

async function createPlayer(): Promise<string> {
  const response = await auth(request(app.getHttpServer()).post("/admin/players"))
    .send({ organizationId: SEED_ORGANIZATION_ID, firstName: "Ana", lastName: "Pérez" })
    .expect(201);
  return response.body.id as string;
}

describe("GET /admin/audit-log", () => {
  it("records consent, guardian erasure, force deletion, redaction and identified export", async () => {
    const playerId = await createPlayer();

    await auth(
      request(app.getHttpServer()).post(`/admin/players/${playerId}/consent`),
    )
      .send({ guardianName: "Madre de Ana", relationship: "mother" })
      .expect(201);
    await auth(
      request(app.getHttpServer()).delete(`/admin/players/${playerId}/consent`),
    ).expect(200);
    await auth(
      request(app.getHttpServer()).delete(`/admin/players/${playerId}/consent/guardian`),
    ).expect(200);
    await auth(
      request(app.getHttpServer()).delete(`/admin/players/${playerId}?force=true`),
    ).expect(200);

    const created = await auth(request(app.getHttpServer()).post("/games"))
      .send({ homeTeam: "Marlins", awayTeam: "Tiburones" })
      .expect(201);
    const gameId = created.body.id as string;
    await auth(request(app.getHttpServer()).post(`/games/${gameId}/start`))
      .send({})
      .expect(201);
    const note = await auth(
      request(app.getHttpServer()).post(`/games/${gameId}/events`),
    )
      .send({
        type: "note",
        source: "human",
        actor: { kind: "user", id: "usr_01HX" },
        payload: { text: "Ana Pérez", tags: ["family"] },
      })
      .expect(201);
    await auth(
      request(app.getHttpServer()).post(
        `/admin/games/${gameId}/events/${note.body.id}/redactions`,
      ),
    )
      .send({ fields: ["note.text"], reason: "guardian request" })
      .expect(201);

    await auth(
      request(app.getHttpServer()).get(
        `/admin/export?seasonId=${SEED_SEASON_ID}&identified=true`,
      ),
    ).expect(200);

    const response = await auth(
      request(app.getHttpServer()).get("/admin/audit-log?limit=50"),
    ).expect(200);
    const entries = response.body.entries as Array<{
      occurredAt: string;
      organizationId: string;
      action: string;
      targetType: string;
      targetId: string | null;
      metadata: Record<string, unknown>;
    }>;

    expect(entries.some((entry) => entry.action === "consent.grant")).toBe(true);
    expect(entries.some((entry) => entry.action === "consent.revoke")).toBe(true);
    expect(entries.some((entry) => entry.action === "guardian.erase")).toBe(true);
    expect(entries.some((entry) => entry.action === "player.force_delete")).toBe(true);
    expect(entries.some((entry) => entry.action === "event.redact")).toBe(true);
    expect(entries.some((entry) => entry.action === "export.identified")).toBe(true);
    expect(entries.every((entry) => entry.organizationId === SEED_ORGANIZATION_ID)).toBe(
      true,
    );
    expect(entries[0]?.action).toBe("export.identified");

    for (let index = 1; index < entries.length; index += 1) {
      expect(entries[index - 1]!.occurredAt >= entries[index]!.occurredAt).toBe(true);
    }

    const serialized = JSON.stringify(entries);
    expect(serialized).not.toContain("Madre de Ana");
    expect(serialized).not.toContain("guardianName");
    expect(serialized).not.toContain("guardian request");
    expect(serialized).not.toContain("Ana Pérez");
    expect(serialized).not.toContain("family");
  });

  it("paginates and rejects callers without an organization-admin role", async () => {
    const first = await auth(
      request(app.getHttpServer()).get("/admin/audit-log?limit=2&offset=0"),
    ).expect(200);
    expect(first.body.entries).toHaveLength(2);
    expect(first.body).toMatchObject({ limit: 2, offset: 0 });
    expect(Number(first.headers["x-total-count"])).toBeGreaterThanOrEqual(2);

    const second = await auth(
      request(app.getHttpServer()).get("/admin/audit-log?limit=2&offset=2"),
    ).expect(200);
    expect(second.body.entries).toHaveLength(2);
    expect(second.body.entries[0].id).not.toBe(first.body.entries[0].id);

    await request(app.getHttpServer())
      .get("/admin/audit-log")
      .set("authorization", `Bearer ${teamToken}`)
      .expect(403);

    await auth(
      request(app.getHttpServer()).get("/admin/audit-log?limit=0"),
    ).expect(400);
    await auth(
      request(app.getHttpServer()).get("/admin/audit-log?offset=abc"),
    ).expect(400);
  });
});
