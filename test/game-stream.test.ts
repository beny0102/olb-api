import { filter } from "rxjs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { initialState, type GameState } from "@olb/contract/domain";
import { MemoryGameStreamBus } from "../src/games/game-stream.bus.js";
import { GameStreamService } from "../src/games/game-stream.service.js";

function state(lastSeq: number): GameState {
  return { ...initialState, status: "live", lastSeq };
}

describe("GameStreamService", () => {
  const services: GameStreamService[] = [];

  afterEach(async () => {
    await Promise.all(services.splice(0).map((service) => service.onModuleDestroy()));
  });

  async function setup(): Promise<{
    service: GameStreamService;
    received: GameState[];
  }> {
    const service = new GameStreamService(new MemoryGameStreamBus());
    services.push(service);
    await service.onModuleInit();
    const received: GameState[] = [];
    service.watch("game-1").subscribe((update) => received.push(update.state));
    return { service, received };
  }

  it("delivers monotonically increasing states and drops duplicates", async () => {
    const { service, received } = await setup();

    await service.publish("game-1", state(2));
    await service.publish("game-1", state(1));
    await service.publish("game-1", state(2));
    await service.publish("game-1", state(3));

    expect(received.map((entry) => entry.lastSeq)).toEqual([2, 3]);
  });

  it("uses the snapshot cursor to suppress already-covered states", async () => {
    const { service, received } = await setup();

    service.observe("game-1", 5);
    await service.publish("game-1", state(4));
    await service.publish("game-1", state(5));
    await service.publish("game-1", state(6));

    expect(received.map((entry) => entry.lastSeq)).toEqual([6]);
  });

  it("replays an update published before the snapshot cursor is set", async () => {
    const { service, received } = await setup();

    service.observe("game-2", -1);
    await service.publish("game-2", state(0));
    service.observe("game-2", 0);
    service
      .watch("game-2")
      .pipe(filter((update) => update.state.lastSeq > 0))
      .subscribe((update) => received.push(update.state));
    await service.publish("game-2", state(1));

    expect(received.map((entry) => entry.lastSeq)).toEqual([1]);
  });

  it("forgets a primed stream that never gains a subscriber", async () => {
    vi.useFakeTimers();
    try {
      const { service, received } = await setup();
      service.observe("game-primed", -1);
      await service.publish("game-primed", state(0));
      await vi.advanceTimersByTimeAsync(60_001);
      await service.publish("game-primed", state(1));

      service
        .watch("game-primed")
        .subscribe((update) => received.push(update.state));
      await vi.advanceTimersByTimeAsync(0);

      expect(received).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("delivers the first event at seq 0", async () => {
    const { service, received } = await setup();

    await service.publish("game-1", state(0));

    expect(received.map((entry) => entry.lastSeq)).toEqual([0]);
    expect(service.currentSeq("game-1")).toBe(0);
  });

  it("keeps the current cursor for heartbeats", async () => {
    const { service } = await setup();

    await service.publish("game-1", state(3));
    expect(service.currentSeq("game-1")).toBe(3);

    service.observe("game-1", 2);
    expect(service.currentSeq("game-1")).toBe(3);
  });

  it("evicts a game stream when its last subscriber leaves", async () => {
    const service = new GameStreamService(new MemoryGameStreamBus());
    services.push(service);
    await service.onModuleInit();
    const streams = (service as unknown as { streams: Map<string, unknown> }).streams;

    const first = service.watch("game-1").subscribe();
    const second = service.watch("game-1").subscribe();
    expect(streams.size).toBe(1);

    first.unsubscribe();
    expect(streams.size).toBe(1);
    second.unsubscribe();
    expect(streams.size).toBe(0);

    await service.publish("game-1", state(1));
    expect(streams.size).toBe(0);
  });

  it("reports the bus mode and health", async () => {
    const { service } = await setup();

    expect(service.kind).toBe("memory");
    await expect(service.health()).resolves.toBe(true);
  });
});
