import { describe, expect, it } from "vitest";
import { MemoryEventStore } from "../src/store/memory.store.js";

describe("proposal resolution", () => {
  it("decides an open proposal exactly once", async () => {
    const store = new MemoryEventStore();
    const gameId = "0192f3d0-0000-7000-8000-000000000123";
    await store.createGame({
      id: gameId,
      homeTeam: "Marlins",
      awayTeam: "Tiburones",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    const proposal = await store.createProposal({
      gameId,
      author: "Admin",
      payload: { kind: "pitch", call: "S" },
    });

    const [first, second] = await Promise.all([
      store.resolveProposal(proposal.id, "accepted"),
      store.resolveProposal(proposal.id, "rejected"),
    ]);
    const winners = [first, second].filter((record) => record !== null);
    expect(winners).toHaveLength(1);
    expect(winners[0]!.status).toBe(first ? "accepted" : "rejected");

    const stored = await store.getProposal(proposal.id);
    expect(stored?.status).toBe(winners[0]!.status);
    expect(await store.resolveProposal(proposal.id, "rejected")).toBeNull();
  });

  it("uses UUIDv7 for proposal ids", async () => {
    const store = new MemoryEventStore();
    const proposal = await store.createProposal({
      gameId: "0192f3d0-0000-7000-8000-000000000123",
      author: "Admin",
      payload: { kind: "pitch", call: "S" },
    });
    expect(proposal.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
  });
});
