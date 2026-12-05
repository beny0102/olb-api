import { describe, expect, it } from "vitest";
import { AuditLog, sanitizeMetadata } from "../src/audit/audit-log.service.js";
import { MemoryAuditStore } from "../src/audit/audit.store.js";

const ACTOR = "0192f3d0-0000-7000-8000-000000000100";
const ORGANIZATION = "0192f3d0-0000-7000-8000-000000000001";
const OTHER_ORGANIZATION = "0192f3d0-0000-7000-8000-000000000002";

function service(): AuditLog {
  return new AuditLog(new MemoryAuditStore());
}

describe("AuditLog", () => {
  it("stores only scalar, non-identity metadata", async () => {
    const audit = service();
    const entry = await audit.record({
      actorUserId: ACTOR,
      organizationId: ORGANIZATION,
      action: "consent.grant",
      targetType: "player",
      targetId: ACTOR,
      metadata: {
        playerId: ACTOR,
        scope: "public_name",
        guardianName: "Ana Pérez",
        email: "ana@example.test",
        note: "family request",
        token: "super-secret",
        seasonName: "Liga Metropolitana",
        gameCount: 3,
      },
    });

    expect(entry.metadata).toEqual({
      playerId: ACTOR,
      scope: "public_name",
      gameCount: 3,
    });
    expect(JSON.stringify(entry)).not.toContain("Ana Pérez");
    expect(JSON.stringify(entry)).not.toContain("ana@example.test");
  });

  it("rejects unknown actions and malformed identifiers", async () => {
    const audit = service();
    await expect(
      audit.record({
        actorUserId: ACTOR,
        organizationId: ORGANIZATION,
        action: "not.an.action" as never,
        targetType: "player",
        targetId: null,
        metadata: {},
      }),
    ).rejects.toThrow(/unknown audit action/);

    await expect(
      audit.record({
        actorUserId: "not-a-uuid",
        organizationId: ORGANIZATION,
        action: "consent.revoke",
        targetType: "player",
        targetId: null,
        metadata: {},
      }),
    ).rejects.toThrow(/UUIDv7/);
  });

  it("lists newest first and filters by organization", async () => {
    const audit = service();
    const base = {
      actorUserId: ACTOR,
      targetType: "organization",
      targetId: null,
      metadata: {},
    };
    await audit.record({
      ...base,
      organizationId: ORGANIZATION,
      action: "export.identified",
      occurredAt: "2026-01-01T00:00:00.000Z",
    });
    await audit.record({
      ...base,
      organizationId: OTHER_ORGANIZATION,
      action: "export.identified",
      occurredAt: "2026-01-02T00:00:00.000Z",
    });
    await audit.record({
      ...base,
      organizationId: ORGANIZATION,
      action: "consent.grant",
      occurredAt: "2026-01-03T00:00:00.000Z",
    });

    expect((await audit.list([ORGANIZATION])).map((entry) => entry.action)).toEqual([
      "consent.grant",
      "export.identified",
    ]);
    expect(await audit.list([OTHER_ORGANIZATION])).toHaveLength(1);
    expect(await audit.list([])).toEqual([]);

    const page = await audit.list([ORGANIZATION], 1, 1);
    expect(page).toHaveLength(1);
    expect(page[0]?.occurredAt).toBe("2026-01-01T00:00:00.000Z");
  });
});

describe("sanitizeMetadata", () => {
  it("drops nested values and email-like strings", () => {
    expect(
      sanitizeMetadata({
        count: 1,
        enabled: true,
        missing: null,
        nested: { secret: "x" } as never,
        contact: "person@example.test",
        label: "safe",
      }),
    ).toEqual({ count: 1, enabled: true, missing: null, label: "safe" });
  });
});
