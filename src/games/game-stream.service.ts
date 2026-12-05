import { Inject, Injectable, Optional, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import type {
  HeartbeatMessage,
  SnapshotMessage,
  StateMessage,
} from "@olb/contract/types/realtime";
import { ReplaySubject, defer, finalize, type Observable } from "rxjs";
import type { GameState } from "@olb/contract/domain";
import { APP_CONFIG, getConfig, type AppConfig } from "../config/config.js";
import { GAME_STREAM_BUS, type GameStreamBus, type GameStreamBusMessage } from "./game-stream.bus.js";

/**
 * SSE payloads, typed by the contract's realtime schema. The snapshot is the
 * contract's `snapshot` frame; later messages carry the same projection after
 * an append. `seq` and `lastSeq` are both present so a client can resume by the
 * same cursor the log exposes.
 */
export type GameStreamSnapshot = SnapshotMessage | StateMessage;

/** Keeps proxies and idle TCP paths alive without inventing a game state. */
export type GameStreamHeartbeat = HeartbeatMessage;

export type GameStreamMessage = GameStreamSnapshot | GameStreamHeartbeat;

export interface GameStreamUpdate {
  state: GameState;
}

const PRIMED_STREAM_TTL_MS = 60_000;

interface Stream {
  subject: ReplaySubject<GameStreamUpdate>;
  /** Highest lastSeq delivered locally; -1 means no state has been observed. */
  latestSeq: number;
  /** Local subscribers; the map entry is dropped when this returns to zero. */
  subscribers: number;
  /** Drops a snapshot-primed stream that never acquires a subscriber. */
  primedTimer: NodeJS.Timeout;
}

/**
 * Per-game fan-out on top of a bus. The local replay buffer of one closes the
 * gap between reading the initial snapshot and subscribing, and `lastSeq` is
 * the ordering key across API replicas.
 */
@Injectable()
export class GameStreamService implements OnModuleInit, OnModuleDestroy {
  private readonly instanceId: string;
  private readonly streams = new Map<string, Stream>();

  constructor(
    @Inject(GAME_STREAM_BUS) private readonly bus: GameStreamBus,
    @Optional() @Inject(APP_CONFIG) config: AppConfig = getConfig(),
  ) {
    this.instanceId = config.instanceId;
  }

  async onModuleInit(): Promise<void> {
    await this.bus.start((message) => this.accept(message));
  }

  async onModuleDestroy(): Promise<void> {
    // End every SSE stream before the HTTP server drains. Completing the
    // subjects lets clients reconnect to another replica and resume from
    // Postgres instead of holding the old process open.
    for (const stream of this.streams.values()) stream.subject.complete();
    this.streams.clear();
    await this.bus.stop();
  }

  get kind(): GameStreamBus["kind"] {
    return this.bus.kind;
  }

  health(): Promise<boolean> {
    return this.bus.health();
  }

  async publish(gameId: string, state: GameState): Promise<void> {
    const message: GameStreamBusMessage = {
      origin: this.instanceId,
      gameId,
      state,
    };
    await this.bus.publish(message);
  }

  watch(gameId: string): Observable<GameStreamUpdate> {
    return defer(() => {
      const stream = this.stream(gameId);
      stream.subscribers += 1;
      clearTimeout(stream.primedTimer);
      return stream.subject
        .asObservable()
        .pipe(finalize(() => this.release(gameId, stream)));
    });
  }

  /**
   * Teach the buffer the snapshot's cursor. A publish that happened before the
   * snapshot was read must not be delivered on top of a newer state.
   */
  observe(gameId: string, lastSeq: number): void {
    const stream = this.stream(gameId);
    stream.latestSeq = Math.max(stream.latestSeq, lastSeq);
  }

  /** Drops a primed stream when its snapshot failed before any subscriber. */
  forget(gameId: string): void {
    const stream = this.streams.get(gameId);
    if (stream !== undefined && stream.subscribers === 0) {
      clearTimeout(stream.primedTimer);
      this.streams.delete(gameId);
      stream.subject.complete();
    }
  }

  /** Current cursor for a game, or 0 when nothing has been observed locally. */
  currentSeq(gameId: string): number {
    return this.streams.get(gameId)?.latestSeq ?? 0;
  }

  private accept(message: GameStreamBusMessage): void {
    // State at seq 0 is a real append: an empty log and the first event both
    // fold to lastSeq 0, so zero must not be treated as "no message".
    if (message.state.lastSeq < 0) return;

    // No local subscriber and no snapshot cursor: replaying this state would
    // only allocate a per-game subject for a game nobody is watching.
    const stream = this.streams.get(message.gameId);
    if (stream === undefined) return;
    if (message.state.lastSeq <= stream.latestSeq) return;

    stream.latestSeq = message.state.lastSeq;
    stream.subject.next({ state: message.state });
  }

  private release(gameId: string, stream: Stream): void {
    if (this.streams.get(gameId) !== stream) return;
    stream.subscribers = Math.max(0, stream.subscribers - 1);
    if (stream.subscribers > 0) return;
    clearTimeout(stream.primedTimer);
    this.streams.delete(gameId);
    stream.subject.complete();
  }

  private stream(gameId: string): Stream {
    let stream = this.streams.get(gameId);
    if (!stream) {
      stream = {
        subject: new ReplaySubject<GameStreamUpdate>(1),
        latestSeq: -1,
        subscribers: 0,
        primedTimer: setTimeout(() => this.forget(gameId), PRIMED_STREAM_TTL_MS),
      };
      stream.primedTimer.unref();
      this.streams.set(gameId, stream);
    }
    return stream;
  }
}
