import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { PRIVATE_FIELDS, parseEvent } from "@olb/contract";
import type { Event } from "@olb/contract/types";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import { AUTH_STORE, type AuthStore } from "../src/auth/auth.store.js";
import { hashPassword } from "../src/auth/passwords.js";
import { GameNotFoundFilter } from "../src/filters/game-not-found.filter.js";
import {
  freeTextFields,
  isRedactableField,
  REDACTED_TEXT,
} from "../src/privacy/free-text.js";
import { SEED_TEAM_SEASON_IDS, seedLeague } from "../src/scripts/league-seed.js";
import { LEAGUE_STORE, type LeagueStore } from "../src/store/league.store.js";
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  login,
  NORTE_EMAIL,
  NORTE_PASSWORD,
  seedTestAuth,
  TIBURONES_EMAIL,
  TIBURONES_PASSWORD,
  VERIFIER_EMAIL,
  VERIFIER_PASSWORD,
} from "./support/auth.js";

const OUTSIDER_ORGANIZATION_ID = "0192f3d0-0000-7020-8000-000000000001";
const OUTSIDER_USER_ID = "0192f3d0-0000-7020-8000-000000000002";
const OUTSIDER_MEMBERSHIP_ID = "0192f3d0-0000-7020-8000-000000000003";
const OUTSIDER_EMAIL = "outsider@otra-liga.olb";
const OUTSIDER_PASSWORD = "olb-demo-outsider";
const CREATED_AT = "2026-01-01T00:00:00.000Z";

let app: INestApplication;
let adminToken: string;
let norteToken: string;
let tiburonesToken: string;
let verifierToken: string;
let outsiderToken: string;

function bearer(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function createGame(): Promise<string> {
  const response = await request(app.getHttpServer())
    .post("/games")
    .set(bearer(adminToken))
    .send({ homeTeam: "Marlins", awayTeam: "Tiburones" })
    .expect(201);
  return response.body.id as string;
}

async function startGame(
  gameId: string,
  body: Record<string, unknown> = {},
): Promise<void> {
  await request(app.getHttpServer())
    .post(`/games/${gameId}/start`)
    .set(bearer(adminToken))
    .send(body)
    .expect(201);
}

async function append(gameId: string, body: Record<string, unknown>): Promise<Event> {
  const response = await request(app.getHttpServer())
    .post(`/games/${gameId}/events`)
    .set(bearer(adminToken))
    .send(body)
    .expect(201);
  return response.body as Event;
}

async function appendNote(
  gameId: string,
  text: string,
  tags: string[] = [],
): Promise<Event> {
  const response = await request(app.getHttpServer())
    .post(`/games/${gameId}/events`)
    .set(bearer(adminToken))
    .send({
      type: "note",
      source: "human",
      actor: { kind: "user", id: "usr_privacy_test" },
      payload: { text, tags },
    })
    .expect(201);
  return response.body as Event;
}

async function events(gameId: string, token?: string): Promise<Event[]> {
  const call = request(app.getHttpServer()).get(`/games/${gameId}/events`);
  if (token !== undefined) call.set(bearer(token));
  const response = await call.expect(200);
  return response.body as Event[];
}

function noteOf(list: Event[]): Event {
  const note = list.find((event) => event.type === "note");
  if (!note) throw new Error("note event missing");
  return note;
}

beforeAll(async () => {
  delete process.env.DATABASE_URL;

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication();
  app.useGlobalFilters(new GameNotFoundFilter());
  await app.init();

  await seedLeague(app.get<LeagueStore>(LEAGUE_STORE));
  await seedTestAuth(app);

  const auth = app.get<AuthStore>(AUTH_STORE);
  await auth.upsertUser({
    id: OUTSIDER_USER_ID,
    email: OUTSIDER_EMAIL,
    name: "Outsider Admin",
    passwordHash: await hashPassword(OUTSIDER_PASSWORD),
    status: "active",
    createdAt: CREATED_AT,
  });
  await auth.upsertMembership({
    id: OUTSIDER_MEMBERSHIP_ID,
    userId: OUTSIDER_USER_ID,
    scopeType: "organization",
    scopeId: OUTSIDER_ORGANIZATION_ID,
    role: "org_admin",
    createdAt: CREATED_AT,
  });

  adminToken = await login(app, ADMIN_EMAIL, ADMIN_PASSWORD);
  norteToken = await login(app, NORTE_EMAIL, NORTE_PASSWORD);
  tiburonesToken = await login(app, TIBURONES_EMAIL, TIBURONES_PASSWORD);
  verifierToken = await login(app, VERIFIER_EMAIL, VERIFIER_PASSWORD);
  outsiderToken = await login(app, OUTSIDER_EMAIL, OUTSIDER_PASSWORD);
});

afterAll(async () => {
  await app.close();
});

describe("free-text projection", () => {
  it("masks every free-text field for non-members and keeps it for the organization", async () => {
    const gameId = await createGame();
    await startGame(gameId);
    await appendNote(gameId, "Ana Pérez", ["family", "minor"]);

    const anonymous = await events(gameId);
    const publicNote = noteOf(anonymous);
    expect(publicNote.payload).toMatchObject({
      text: REDACTED_TEXT,
      tags: [],
    });
    for (const event of anonymous) expect(() => parseEvent(event)).not.toThrow();

    const outsider = await events(gameId, outsiderToken);
    expect(noteOf(outsider).payload).toMatchObject({
      text: REDACTED_TEXT,
      tags: [],
    });

    const member = await events(gameId, adminToken);
    expect(noteOf(member).payload).toMatchObject({
      text: "Ana Pérez",
      tags: ["family", "minor"],
    });

    const sameOrganization = await events(gameId, norteToken);
    expect(noteOf(sameOrganization).payload).toMatchObject({
      text: "Ana Pérez",
      tags: ["family", "minor"],
    });
  });

  it("masks unknown payload and envelope strings for outside audiences", async () => {
    const gameId = await createGame();
    await startGame(gameId);
    const note = await append(gameId, {
      type: "note",
      source: "human",
      actor: { kind: "user", id: "Ana Pérez" },
      contact: "ana@example.test",
      payload: {
        text: "Ana Pérez",
        tags: ["family"],
        customName: "Ana Pérez",
        customTags: ["family", "minor"],
        customCount: 3,
      },
    });

    const anonymous = await events(gameId);
    const projected = noteOf(anonymous);
    expect(projected).toMatchObject({
      actor: { kind: "user", id: REDACTED_TEXT },
      contact: REDACTED_TEXT,
    });
    expect(projected.payload).toMatchObject({
      text: REDACTED_TEXT,
      tags: [],
      customName: REDACTED_TEXT,
      customTags: [],
      customCount: 3,
    });
    for (const event of anonymous) expect(() => parseEvent(event)).not.toThrow();

    const member = noteOf(await events(gameId, adminToken));
    expect(member).toMatchObject({
      actor: { kind: "user", id: "Ana Pérez" },
      contact: "ana@example.test",
    });
    expect(member.payload).toMatchObject({
      customName: "Ana Pérez",
      customTags: ["family", "minor"],
      customCount: 3,
    });
    expect(member.id).toBe(note.id);
  });

  it("answers 401 for an invalid token and reports the projection header", async () => {
    const gameId = await createGame();
    await startGame(gameId);
    await appendNote(gameId, "Ana Pérez");

    await request(app.getHttpServer())
      .get(`/games/${gameId}/events`)
      .set("authorization", "Bearer not-a-real-token")
      .expect(401);
    await request(app.getHttpServer())
      .get(`/games/${gameId}/events`)
      .set("authorization", "Basic abc")
      .expect(401);

    const anonymous = await request(app.getHttpServer())
      .get(`/games/${gameId}/events`)
      .expect(200);
    expect(anonymous.headers["x-olb-projection"]).toBe("redacted");

    const member = await request(app.getHttpServer())
      .get(`/games/${gameId}/events`)
      .set(bearer(adminToken))
      .expect(200);
    expect(member.headers["x-olb-projection"]).toBe("full");
  });

  it("masks every whitelisted field and still parses as an event", async () => {
    const gameId = await createGame();
    const batter = "0192f3d0-0000-7000-8000-000000009001";
    await startGame(gameId, {
      umpires: [{ name: "Ana Umpire", role: "plate" }],
    });
    const ball = await append(gameId, {
      type: "ball_in_play",
      source: "human",
      actor: { kind: "user", id: "usr_privacy_test" },
      payload: {
        batter,
        code: "S8",
        runsBattedIn: 0,
        description: "Ana single",
        raw: "Ana raw input",
      },
    });
    const amendment = await append(gameId, {
      type: "amendment",
      source: "human",
      actor: { kind: "user", id: "usr_privacy_test" },
      payload: { targetSeq: 1, reason: "other", note: "Ana correction" },
    });
    const discrepancy = await append(gameId, {
      type: "discrepancy",
      source: "human",
      actor: { kind: "user", id: "usr_privacy_test" },
      payload: {
        targetSeq: 1,
        field: "code",
        status: "resolved",
        resolution: "Ana resolution",
      },
    });
    const interference = await append(gameId, {
      type: "interference",
      source: "human",
      actor: { kind: "user", id: "usr_privacy_test" },
      payload: { batter, kind: "catcher", description: "Ana interference" },
    });
    const ejection = await append(gameId, {
      type: "ejection",
      source: "human",
      actor: { kind: "user", id: "usr_privacy_test" },
      payload: { person: batter, role: "player", reason: "Ana ejection" },
    });
    const suspend = await append(gameId, {
      type: "game.suspend",
      source: "human",
      actor: { kind: "user", id: "usr_privacy_test" },
      payload: { reason: "Ana suspension" },
    });
    const note = await appendNote(gameId, "Ana note", ["Ana tag"]);

    const publicEvents = await events(gameId);
    const find = (type: string) => publicEvents.find((event) => event.type === type)!;
    expect(find("game.start").payload).toMatchObject({
      umpires: [{ name: REDACTED_TEXT, role: "plate" }],
    });
    expect(find(ball.type).payload).toMatchObject({
      description: REDACTED_TEXT,
      raw: REDACTED_TEXT,
    });
    expect(find(amendment.type).payload).toMatchObject({ note: REDACTED_TEXT });
    expect(find(discrepancy.type).payload).toMatchObject({
      resolution: REDACTED_TEXT,
    });
    expect(find(interference.type).payload).toMatchObject({
      description: REDACTED_TEXT,
    });
    expect(find(ejection.type).payload).toMatchObject({ reason: REDACTED_TEXT });
    expect(find(suspend.type).payload).toMatchObject({ reason: REDACTED_TEXT });
    expect(find(note.type).payload).toMatchObject({
      text: REDACTED_TEXT,
      tags: [],
    });
    for (const event of publicEvents) expect(() => parseEvent(event)).not.toThrow();

    const asMember = await events(gameId, adminToken);
    expect(asMember.find((event) => event.type === "ejection")!.payload).toMatchObject({
      reason: "Ana ejection",
    });
    expect(asMember.find((event) => event.type === "game.start")!.payload).toMatchObject({
      umpires: [{ name: "Ana Umpire", role: "plate" }],
    });

    for (const [event, fields] of [
      [ejection, ["ejection.reason"]],
      [publicEvents.find((row) => row.type === "game.start")!, ["game.start.umpires[].name"]],
    ] as const) {
      await request(app.getHttpServer())
        .post(`/admin/games/${gameId}/events/${event.id}/redactions`)
        .set(bearer(adminToken))
        .send({ fields, reason: "guardian request" })
        .expect(201);
    }

    const memberAfter = await events(gameId, adminToken);
    expect(memberAfter.find((event) => event.type === "ejection")!.payload).toMatchObject({
      reason: REDACTED_TEXT,
    });
    expect(memberAfter.find((event) => event.type === "game.start")!.payload).toMatchObject({
      umpires: [{ name: REDACTED_TEXT, role: "plate" }],
    });
    // A redaction of one field leaves the rest of the event untouched.
    expect(memberAfter.find((event) => event.type === "interference")!.payload).toMatchObject({
      description: "Ana interference",
    });
    for (const event of memberAfter) expect(() => parseEvent(event)).not.toThrow();
  });

  it("does not change state or box score", async () => {
    const gameId = await createGame();
    await startGame(gameId);
    await appendNote(gameId, "Ana Pérez");

    const stateBefore = await request(app.getHttpServer())
      .get(`/games/${gameId}/state`)
      .expect(200);
    const boxBefore = await request(app.getHttpServer())
      .get(`/games/${gameId}/boxscore`)
      .expect(200);

    await events(gameId);

    const stateAfter = await request(app.getHttpServer())
      .get(`/games/${gameId}/state`)
      .expect(200);
    const boxAfter = await request(app.getHttpServer())
      .get(`/games/${gameId}/boxscore`)
      .expect(200);

    expect(stateAfter.body).toEqual(stateBefore.body);
    expect(boxAfter.body).toEqual(boxBefore.body);
  });
});

describe("free-text field map", () => {
  it("derives every contract private field in the existing API path format", () => {
    for (const [type, paths] of Object.entries(PRIVATE_FIELDS)) {
      for (const path of paths) {
        const fieldPath = path.startsWith("payload.")
          ? `${type}.${path.slice("payload.".length)}`
          : `${type}.${path}`;
        expect(freeTextFields(type)).toContain(fieldPath);
        expect(isRedactableField(type, fieldPath)).toBe(true);
      }
    }

    expect(isRedactableField("note", "note.text")).toBe(true);
    expect(isRedactableField("note", "note.actor.id")).toBe(true);
    expect(isRedactableField("pitch", "note.text")).toBe(false);
    expect(isRedactableField("future.play", "future.play.actor.id")).toBe(true);
  });
});

describe("event redactions", () => {
  it("applies a redaction for members too and cannot be undone", async () => {
    const gameId = await createGame();
    await startGame(gameId);
    const note = await appendNote(gameId, "Ana Pérez", ["family"]);

    const created = await request(app.getHttpServer())
      .post(`/admin/games/${gameId}/events/${note.id}/redactions`)
      .set(bearer(adminToken))
      .send({ fields: ["note.text"], reason: "guardian request" })
      .expect(201);

    expect(created.body.redactions).toHaveLength(1);
    expect(created.body.redactions[0]).toMatchObject({
      gameId,
      eventId: note.id,
      fieldPath: "note.text",
      reason: "guardian request",
    });

    const member = await events(gameId, adminToken);
    expect(noteOf(member).payload).toMatchObject({
      text: REDACTED_TEXT,
      tags: ["family"],
    });

    const anonymous = await events(gameId);
    expect(noteOf(anonymous).payload).toMatchObject({
      text: REDACTED_TEXT,
      tags: [],
    });
    for (const event of anonymous) expect(() => parseEvent(event)).not.toThrow();

    const listed = await request(app.getHttpServer())
      .get(`/admin/games/${gameId}/redactions`)
      .set(bearer(adminToken))
      .expect(200);
    expect(listed.body).toMatchObject({ gameId });
    expect(listed.body.redactions).toHaveLength(1);

    await request(app.getHttpServer())
      .post(`/admin/games/${gameId}/events/${note.id}/redactions`)
      .set(bearer(adminToken))
      .send({ fields: ["note.text"], reason: "duplicate" })
      .expect(409);

    await request(app.getHttpServer())
      .post(`/admin/games/not-a-uuid/events/${note.id}/redactions`)
      .set(bearer(adminToken))
      .send({ fields: ["note.text"], reason: "malformed game" })
      .expect(404);
    await request(app.getHttpServer())
      .post(`/admin/games/${gameId}/events/not-a-uuid/redactions`)
      .set(bearer(adminToken))
      .send({ fields: ["note.text"], reason: "malformed event" })
      .expect(404);
  });

  it("rejects fields that are not free text of the event type", async () => {
    const gameId = await createGame();
    await startGame(gameId);
    const note = await appendNote(gameId, "Ana Pérez");

    await request(app.getHttpServer())
      .post(`/admin/games/${gameId}/events/${note.id}/redactions`)
      .set(bearer(adminToken))
      .send({ fields: ["ejection.reason"], reason: "wrong event type" })
      .expect(400);

    await request(app.getHttpServer())
      .post(`/admin/games/${gameId}/events/${note.id}/redactions`)
      .set(bearer(adminToken))
      .send({ fields: ["note.text"], reason: "   " })
      .expect(400);

    await request(app.getHttpServer())
      .post(`/admin/games/${gameId}/events/${note.id}/redactions`)
      .set(bearer(adminToken))
      .send({ fields: [], reason: "empty" })
      .expect(400);
  });

  it("limits management to the game's organization admin", async () => {
    const gameId = await createGame();
    await startGame(gameId);
    const note = await appendNote(gameId, "Ana Pérez");

    await request(app.getHttpServer())
      .post(`/admin/games/${gameId}/events/${note.id}/redactions`)
      .set(bearer(outsiderToken))
      .send({ fields: ["note.text"], reason: "not my game" })
      .expect(403);

    await request(app.getHttpServer())
      .get(`/admin/games/${gameId}/redactions`)
      .set(bearer(outsiderToken))
      .expect(403);

    await request(app.getHttpServer())
      .get(`/admin/games/${gameId}/redactions`)
      .expect(401);
  });
});

describe("free-text search", () => {
  it("finds text in the caller's games and skips redacted fields", async () => {
    const gameId = await createGame();
    await startGame(gameId);
    const note = await appendNote(gameId, "Zoé Búsqueda", ["family"]);

    const found = await request(app.getHttpServer())
      .get("/admin/free-text?q=zoé")
      .set(bearer(adminToken))
      .expect(200);
    expect(found.body.items).toContainEqual({
      gameId,
      eventId: note.id,
      seq: note.seq,
      type: "note",
      field: "note.text",
      snippet: "Zoé Búsqueda",
    });

    await request(app.getHttpServer())
      .get("/admin/free-text?q=a")
      .set(bearer(adminToken))
      .expect(400);

    const outside = await request(app.getHttpServer())
      .get("/admin/free-text?q=zoé")
      .set(bearer(outsiderToken))
      .expect(200);
    expect(outside.body.items).toEqual([]);

    await request(app.getHttpServer())
      .post(`/admin/games/${gameId}/events/${note.id}/redactions`)
      .set(bearer(adminToken))
      .send({ fields: ["note.text"], reason: "guardian request" })
      .expect(201);

    const after = await request(app.getHttpServer())
      .get("/admin/free-text?q=zoé")
      .set(bearer(adminToken))
      .expect(200);
    expect(after.body.items).toEqual([]);
  });

  it("searches games older than the recent-games cap", async () => {
    const oldestId = await createGame();
    await startGame(oldestId);
    const note = await appendNote(oldestId, "aguja fuera del tope");
    for (let index = 0; index < 100; index += 1) {
      await createGame();
    }

    const found = await request(app.getHttpServer())
      .get("/admin/free-text?q=aguja")
      .set(bearer(adminToken))
      .expect(200);
    expect(found.body.items).toContainEqual({
      gameId: oldestId,
      eventId: note.id,
      seq: note.seq,
      type: "note",
      field: "note.text",
      snippet: "aguja fuera del tope",
    });
  });

  it("finds text inside note tags", async () => {
    const gameId = await createGame();
    await startGame(gameId);
    const note = await appendNote(gameId, "sin nombre", ["Tigre del Norte"]);

    const found = await request(app.getHttpServer())
      .get("/admin/free-text?q=tigre%20del%20norte")
      .set(bearer(adminToken))
      .expect(200);
    expect(found.body.items).toContainEqual({
      gameId,
      eventId: note.id,
      seq: note.seq,
      type: "note",
      field: "note.tags",
      snippet: "Tigre del Norte",
    });
  });

  it("finds text inside array paths such as game.start umpires", async () => {
    const gameId = await createGame();
    await startGame(gameId, {
      umpires: [{ name: "Umpiro Búsqueda", role: "plate" }],
    });

    const found = await request(app.getHttpServer())
      .get("/admin/free-text?q=umpiro")
      .set(bearer(adminToken))
      .expect(200);
    expect(found.body.items).toContainEqual({
      gameId,
      eventId: expect.any(String),
      seq: 0,
      type: "game.start",
      field: "game.start.umpires[].name",
      snippet: "Umpiro Búsqueda",
    });
  });

  it("paginates hits and audits the search without the query text", async () => {
    const gameId = await createGame();
    await startGame(gameId);
    await appendNote(gameId, "paginada primera");
    await appendNote(gameId, "paginada segunda");

    const first = await request(app.getHttpServer())
      .get("/admin/free-text?q=paginada&limit=1&offset=0")
      .set(bearer(adminToken))
      .expect(200);
    const second = await request(app.getHttpServer())
      .get("/admin/free-text?q=paginada&limit=1&offset=1")
      .set(bearer(adminToken))
      .expect(200);
    expect(first.body.items).toHaveLength(1);
    expect(second.body.items).toHaveLength(1);
    expect(first.body.items[0].snippet).not.toBe(second.body.items[0].snippet);

    const audit = await request(app.getHttpServer())
      .get("/admin/audit-log?limit=100")
      .set(bearer(adminToken))
      .expect(200);
    const searches = (audit.body.entries as Array<Record<string, unknown>>).filter(
      (entry) => entry.action === "search.free_text",
    );
    expect(searches.length).toBeGreaterThan(0);
    expect(searches[0]).toMatchObject({
      targetType: "search",
      metadata: { queryLength: 8, hits: expect.any(Number) },
    });
    expect(JSON.stringify(searches[0])).not.toContain("paginada");

    await request(app.getHttpServer())
      .get("/admin/free-text?q=paginada&offset=10001")
      .set(bearer(adminToken))
      .expect(200);
  });

  it("searches and redacts actor.id for organization admins", async () => {
    const gameId = await createGame();
    await startGame(gameId);
    const note = await append(gameId, {
      type: "note",
      source: "human",
      actor: { kind: "user", id: "Ana Operadora" },
      payload: { text: "sin nombre", tags: [] },
    });

    const found = await request(app.getHttpServer())
      .get("/admin/free-text?q=ana%20operadora")
      .set(bearer(adminToken))
      .expect(200);
    expect(found.body.items).toContainEqual({
      gameId,
      eventId: note.id,
      seq: note.seq,
      type: "note",
      field: "note.actor.id",
      snippet: "Ana Operadora",
    });

    await request(app.getHttpServer())
      .post(`/admin/games/${gameId}/events/${note.id}/redactions`)
      .set(bearer(adminToken))
      .send({ fields: ["note.actor.id"], reason: "identity erasure" })
      .expect(201);

    const member = await events(gameId, adminToken);
    expect(noteOf(member)).toMatchObject({
      actor: { id: REDACTED_TEXT },
      payload: { text: "sin nombre" },
    });
    for (const event of member) expect(() => parseEvent(event)).not.toThrow();

    const after = await request(app.getHttpServer())
      .get("/admin/free-text?q=ana%20operadora")
      .set(bearer(adminToken))
      .expect(200);
    expect(after.body.items).toEqual([]);
  });
});

describe("admin roster privacy", () => {
  it("shows full names only to the organization admin and the team's staff", async () => {
    const teamSeasonId = SEED_TEAM_SEASON_IDS[0];

    const admin = await request(app.getHttpServer())
      .get(`/admin/team-seasons/${teamSeasonId}`)
      .set(bearer(adminToken))
      .expect(200);
    expect(admin.body.identified).toBe(true);
    expect(admin.body.roster[0].firstName).not.toBe("");
    expect(admin.body.roster[0].lastName).not.toBe("");

    const team = await request(app.getHttpServer())
      .get(`/admin/team-seasons/${teamSeasonId}`)
      .set(bearer(tiburonesToken))
      .expect(200);
    expect(team.body.identified).toBe(true);
    expect(team.body.roster[0].firstName).not.toBe("");

    for (const token of [norteToken, verifierToken]) {
      const masked = await request(app.getHttpServer())
        .get(`/admin/team-seasons/${teamSeasonId}`)
        .set(bearer(token))
        .expect(200);
      expect(masked.body.identified).toBe(false);
      expect(masked.body.roster[0].firstName).toBe("");
      expect(masked.body.roster[0].lastName).toBe("");
      expect(masked.body.roster[0].displayName).not.toBe("");
    }
  });

  it("keeps public names visible in a mixed roster", async () => {
    const league = app.get<LeagueStore>(LEAGUE_STORE);
    const teamSeasonId = SEED_TEAM_SEASON_IDS[0];
    const roster = await league.listRoster(teamSeasonId);
    const publicEntry = roster[roster.length - 1]!;
    const privateEntry = roster[0]!;
    const player = await league.getPlayer(publicEntry.playerId);
    await league.updatePlayer({ ...player!, namePublic: true });

    const masked = await request(app.getHttpServer())
      .get(`/admin/team-seasons/${teamSeasonId}`)
      .set(bearer(norteToken))
      .expect(200);
    expect(masked.body.identified).toBe(false);

    const visible = masked.body.roster.find(
      (entry: { playerId: string }) => entry.playerId === publicEntry.playerId,
    );
    const hidden = masked.body.roster.find(
      (entry: { playerId: string }) => entry.playerId === privateEntry.playerId,
    );
    expect(visible.firstName).not.toBe("");
    expect(visible.lastName).not.toBe("");
    expect(hidden.firstName).toBe("");
    expect(hidden.lastName).toBe("");

    const admin = await request(app.getHttpServer())
      .get(`/admin/team-seasons/${teamSeasonId}`)
      .set(bearer(adminToken))
      .expect(200);
    expect(admin.body.identified).toBe(true);
  });
});

describe("guardian data erasure", () => {
  it("requires a revoked consent and clears guardian fields", async () => {
    const league = app.get<LeagueStore>(LEAGUE_STORE);
    const roster = await league.listRoster(SEED_TEAM_SEASON_IDS[0]);
    const playerId = roster[0]!.playerId;

    const granted = await request(app.getHttpServer())
      .post(`/admin/players/${playerId}/consent`)
      .set(bearer(adminToken))
      .send({ guardianName: "Ana Pérez", relationship: "mother" })
      .expect(201);
    expect(granted.body.guardianName).toBe("Ana Pérez");

    await request(app.getHttpServer())
      .delete(`/admin/players/${playerId}/consent/guardian`)
      .set(bearer(adminToken))
      .expect(409);

    await request(app.getHttpServer())
      .delete(`/admin/players/${playerId}/consent/guardian`)
      .set(bearer(outsiderToken))
      .expect(403);

    await request(app.getHttpServer())
      .delete(`/admin/players/${playerId}/consent`)
      .set(bearer(adminToken))
      .expect(200);

    const erased = await request(app.getHttpServer())
      .delete(`/admin/players/${playerId}/consent/guardian`)
      .set(bearer(adminToken))
      .expect(200);
    expect(erased.body).toMatchObject({ playerId, cleared: 1, namePublic: false });

    const consents = await league.listNameConsents(playerId);
    const revoked = consents.find((consent) => consent.revokedAt !== null)!;
    expect(revoked).toMatchObject({
      guardianName: "",
      relationship: null,
      scope: "public_name",
    });
    expect(revoked.revokedAt).not.toBeNull();
    expect(revoked.grantedAt).not.toBeNull();
  });
});
