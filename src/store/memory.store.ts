import { Injectable } from "@nestjs/common";
import type { StoredEvent } from "@olb/contract/domain";
import { uuidv7 } from "../domain/uuid7.js";
import { EventIdConflictError, GameNotFoundError, UniqueViolationError } from "./errors.js";
import type {
  CreateEventRedactionInput,
  CreateGameInput,
  CreateProposalInput,
  EventRedactionRecord,
  EventStore,
  GameRecord,
  PrivateTextMatch,
  ProposalRecord,
  ProposalStatus,
} from "./store.js";
import type { StoreTransactionContext } from "./transaction.js";

/**
 * Development and test store. Single process only: the in-process tail chain
 * gives one writer per game, which is the same guarantee Postgres provides
 * with a row lock.
 */
@Injectable()
export class MemoryEventStore implements EventStore {
  readonly kind = "memory" as const;

  private readonly games = new Map<string, GameRecord>();
  private readonly events = new Map<string, StoredEvent[]>();
  private readonly eventsById = new Map<string, StoredEvent>();
  private readonly tails = new Map<string, Promise<unknown>>();
  private readonly eventTails = new Map<string, Promise<unknown>>();
  private readonly proposals = new Map<string, ProposalRecord>();
  private readonly proposalsByGame = new Map<string, string[]>();
  private readonly redactions = new Map<string, EventRedactionRecord>();

  async createGame(input: CreateGameInput): Promise<GameRecord> {
    if (this.games.has(input.id)) {
      throw new UniqueViolationError(`game ${input.id} already exists`);
    }
    const record: GameRecord = {
      ...input,
      organizationId: input.organizationId ?? null,
      lastSeq: -1,
    };
    this.games.set(record.id, record);
    this.events.set(record.id, []);
    return { ...record };
  }

  async getGame(id: string): Promise<GameRecord | null> {
    const record = this.games.get(id);
    return record ? { ...record } : null;
  }

  async claimGame(id: string, organizationId: string): Promise<GameRecord | null> {
    const record = this.games.get(id);
    if (!record || record.organizationId !== null) return null;
    record.organizationId = organizationId;
    return { ...record };
  }

  async listGames(
    options: { limit?: number; offset?: number } = {},
  ): Promise<GameRecord[]> {
    const offset = options.offset ?? 0;
    const all = [...this.games.values()]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
      .map((record) => ({ ...record }));
    return options.limit === undefined
      ? all.slice(offset)
      : all.slice(offset, offset + options.limit);
  }

  async listAllGames(): Promise<GameRecord[]> {
    return this.listGames();
  }

  async listGamesByOrganizations(
    organizationIds: readonly string[],
  ): Promise<GameRecord[]> {
    const ids = new Set(organizationIds);
    return (await this.listGames()).filter(
      (game) => game.organizationId !== null && ids.has(game.organizationId),
    );
  }

  async countGames(): Promise<number> {
    return this.games.size;
  }

  async deleteGame(id: string): Promise<boolean> {
    if (!this.games.delete(id)) return false;

    for (const event of this.events.get(id) ?? []) {
      this.eventsById.delete(event.id);
    }
    this.events.delete(id);
    this.tails.delete(id);

    for (const proposalId of this.proposalsByGame.get(id) ?? []) {
      this.proposals.delete(proposalId);
    }
    this.proposalsByGame.delete(id);

    for (const [key, redaction] of this.redactions) {
      if (redaction.gameId === id) this.redactions.delete(key);
    }
    return true;
  }

  async append(
    gameId: string,
    build: (seq: number, events: readonly StoredEvent[]) => StoredEvent | Promise<StoredEvent>,
  ): Promise<StoredEvent> {
    return (await this.appendIdempotent(gameId, null, build)).event;
  }

  async appendIdempotent(
    gameId: string,
    eventId: string | null,
    build: (seq: number, events: readonly StoredEvent[]) => StoredEvent | Promise<StoredEvent>,
  ): Promise<{ event: StoredEvent; created: boolean }> {
    const waits = [
      this.tails.get(gameId) ?? Promise.resolve(),
      eventId === null ? Promise.resolve() : (this.eventTails.get(eventId) ?? Promise.resolve()),
    ];
    const run = Promise.all(waits).then(() => this.appendNow(gameId, eventId, build));
    this.tails.set(
      gameId,
      run.catch(() => undefined),
    );
    if (eventId !== null) {
      this.eventTails.set(
        eventId,
        run.catch(() => undefined),
      );
    }
    return run;
  }

  async listEvents(
    gameId: string,
    fromSeq: number,
    limit?: number,
  ): Promise<StoredEvent[]> {
    const events = (this.events.get(gameId) ?? []).filter((event) => event.seq >= fromSeq);
    return limit === undefined ? events : events.slice(0, limit);
  }

  async countEvents(gameId: string, fromSeq = 0): Promise<number> {
    return (this.events.get(gameId) ?? []).filter((event) => event.seq >= fromSeq).length;
  }

  async listEventsForGames(
    gameIds: readonly string[],
  ): Promise<Map<string, StoredEvent[]>> {
    return new Map(gameIds.map((gameId) => [gameId, [...(this.events.get(gameId) ?? [])]]));
  }

  async findEventById(id: string): Promise<StoredEvent | null> {
    return this.eventsById.get(id) ?? null;
  }

  async createProposal(input: CreateProposalInput): Promise<ProposalRecord> {
    const record: ProposalRecord = {
      id: uuidv7(),
      gameId: input.gameId,
      createdAt: new Date().toISOString(),
      author: input.author,
      status: "open",
      payload: input.payload,
    };
    this.proposals.set(record.id, record);
    const index = this.proposalsByGame.get(record.gameId) ?? [];
    index.push(record.id);
    this.proposalsByGame.set(record.gameId, index);
    return { ...record };
  }

  async listProposals(gameId: string, status?: ProposalStatus): Promise<ProposalRecord[]> {
    const ids = this.proposalsByGame.get(gameId) ?? [];
    return ids
      .map((id) => this.proposals.get(id))
      .filter((record): record is ProposalRecord => record !== undefined)
      .filter((record) => status === undefined || record.status === status)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      .map((record) => ({ ...record }));
  }

  async getProposal(id: string): Promise<ProposalRecord | null> {
    const record = this.proposals.get(id);
    return record ? { ...record } : null;
  }

  async resolveProposal(id: string, status: ProposalStatus): Promise<ProposalRecord | null> {
    const record = this.proposals.get(id);
    if (!record || record.status !== "open") return null;
    const updated: ProposalRecord = { ...record, status };
    this.proposals.set(id, updated);
    return { ...updated };
  }

  async listRedactions(gameId: string): Promise<EventRedactionRecord[]> {
    return [...this.redactions.values()]
      .filter((record) => record.gameId === gameId)
      .sort(
        (a, b) =>
          a.eventId.localeCompare(b.eventId) || a.fieldPath.localeCompare(b.fieldPath),
      )
      .map((record) => ({ ...record }));
  }

  async createRedactions(
    inputs: readonly CreateEventRedactionInput[],
  ): Promise<EventRedactionRecord[]> {
    const created: EventRedactionRecord[] = [];
    const keys = new Set<string>();
    for (const input of inputs) {
      const key = `${input.eventId}\u0000${input.fieldPath}`;
      if (this.redactions.has(key) || keys.has(key)) {
        throw Object.assign(new Error("redaction already exists"), { code: "23505" });
      }
      keys.add(key);
      created.push({ ...input });
    }
    for (const record of created) {
      this.redactions.set(`${record.eventId}\u0000${record.fieldPath}`, record);
    }
    return created.map((record) => ({ ...record }));
  }

  async searchPrivateEvents(
    organizationIds: readonly string[],
    needle: string,
    limit: number,
  ): Promise<PrivateTextMatch[]> {
    const matches: PrivateTextMatch[] = [];
    const wanted = needle.toLowerCase();
    for (const game of await this.listGamesByOrganizations(organizationIds)) {
      const redactedFields = [...this.redactions.values()]
        .filter((row) => row.gameId === game.id)
        .map((row) => row.fieldPath);
      for (const event of this.events.get(game.id) ?? []) {
        if (!JSON.stringify(event).toLowerCase().includes(wanted)) continue;
        matches.push({
          gameId: game.id,
          event,
          redactedFields,
        });
        if (matches.length >= limit) return matches;
      }
    }
    return matches;
  }

  async transaction<T>(
    fn: (store: EventStore, context: StoreTransactionContext) => Promise<T>,
  ): Promise<T> {
    return fn(this, { audit: null });
  }

  async ping(): Promise<void> {
    return;
  }

  private async appendNow(
    gameId: string,
    eventId: string | null,
    build: (seq: number, events: readonly StoredEvent[]) => StoredEvent | Promise<StoredEvent>,
  ): Promise<{ event: StoredEvent; created: boolean }> {
    const game = this.games.get(gameId);
    const log = this.events.get(gameId);
    if (!game || !log) throw new GameNotFoundError(gameId);

    if (eventId !== null) {
      const stored = this.eventsById.get(eventId);
      if (stored !== undefined) {
        if (stored.gameId === gameId) return { event: stored, created: false };
        throw new EventIdConflictError(eventId, stored.gameId);
      }
    }

    const seq = game.lastSeq + 1;
    const event = await build(seq, log);
    log.push(event);
    this.eventsById.set(event.id, event);
    game.lastSeq = seq;
    return { event, created: true };
  }
}
