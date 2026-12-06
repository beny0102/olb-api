import type { StoredEvent } from "@olb/contract/domain";
import type { StoreTransactionContext } from "./transaction.js";

export interface GameRecord {
  id: string;
  homeTeam: string;
  awayTeam: string;
  scheduledStart: string | null;
  venue: string | null;
  createdAt: string;
  lastSeq: number;
  /** Owning organization for a legacy game; null for unclaimed rows. */
  organizationId: string | null;
}

export interface CreateGameInput {
  id: string;
  homeTeam: string;
  awayTeam: string;
  scheduledStart: string | null;
  venue: string | null;
  createdAt: string;
  organizationId?: string | null;
}

export type ProposalStatus = "open" | "accepted" | "rejected";

export type ProposalPayload =
  | { kind: "pitch"; call: "B" | "C" | "S" | "F" | "T" }
  | { kind: "outcome"; code: "out" | "1B" | "2B" | "3B" | "HR" | "E" | "FC" };

export interface ProposalRecord {
  id: string;
  gameId: string;
  createdAt: string;
  author: string;
  status: ProposalStatus;
  payload: ProposalPayload;
}

export interface CreateProposalInput {
  gameId: string;
  author: string;
  payload: ProposalPayload;
}

/** One free-text field of an event that was irreversibly redacted. */
export interface EventRedactionRecord {
  eventId: string;
  gameId: string;
  fieldPath: string;
  reason: string;
  actorUserId: string | null;
  createdAt: string;
}

export type CreateEventRedactionInput = EventRedactionRecord;

/** One event whose private text matched a search, with its redacted fields. */
export interface PrivateTextMatch {
  gameId: string;
  event: StoredEvent;
  redactedFields: readonly string[];
}

/**
 * The sequence number, contract tag and recording timestamp are always
 * assigned by the store. A client may supply `id` and `occurredAt` so that a
 * retried POST keeps the same identity; an omitted id is generated.
 */
export type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type EventDraft = DistributiveOmit<StoredEvent, "id" | "seq" | "contract" | "recordedAt"> & {
  id?: StoredEvent["id"];
};

export interface EventStore {
  readonly kind: "memory" | "postgres";

  createGame(input: CreateGameInput): Promise<GameRecord>;
  getGame(id: string): Promise<GameRecord | null>;
  /** Assigns an organization to an unclaimed legacy game. */
  claimGame(id: string, organizationId: string): Promise<GameRecord | null>;
  /** Recent games, newest first. No limit means every game. */
  listGames(options?: { limit?: number; offset?: number }): Promise<GameRecord[]>;
  /** Every game, newest first. Used by aggregates that must not be capped. */
  listAllGames(): Promise<GameRecord[]>;
  /**
   * Games owned by any of the organizations, resolved through the league
   * hierarchy (season, competition, team season) as well as the legacy
   * `games.organization_id` column. Used by organization-scoped searches.
   */
  listGamesByOrganizations(
    organizationIds: readonly string[],
  ): Promise<GameRecord[]>;
  countGames(): Promise<number>;
  /** Deletes a game with its events, proposals and summary. */
  deleteGame(id: string): Promise<boolean>;

  /**
   * Appends one event, assigning the next sequence number atomically.
   * The callback runs inside the critical section so `build(seq)` cannot
   * observe a sequence number that another writer later reuses.
   */
  append(
    gameId: string,
    build: (seq: number, events: readonly StoredEvent[]) => StoredEvent | Promise<StoredEvent>,
  ): Promise<StoredEvent>;

  /**
   * Appends one event while honouring a client-generated id.
   *
   * The lookup and the append run in the same critical section, so a retry
   * observes an event stored by an earlier request even when newer events have
   * moved the game state. An id owned by another game is a conflict, never an
   * alias.
   */
  appendIdempotent(
    gameId: string,
    eventId: string | null,
    build: (seq: number, events: readonly StoredEvent[]) => StoredEvent | Promise<StoredEvent>,
  ): Promise<{ event: StoredEvent; created: boolean }>;

  listEvents(gameId: string, fromSeq: number, limit?: number): Promise<StoredEvent[]>;
  countEvents(gameId: string, fromSeq?: number): Promise<number>;

  /**
   * Loads the full event log of several games in one query. The result has an
   * entry (possibly empty) for every requested game id.
   */
  listEventsForGames(gameIds: readonly string[]): Promise<Map<string, StoredEvent[]>>;

  /** Looks up one event by its client-visible id, across every game. */
  findEventById(id: string): Promise<StoredEvent | null>;

  createProposal(input: CreateProposalInput): Promise<ProposalRecord>;
  listProposals(gameId: string, status?: ProposalStatus): Promise<ProposalRecord[]>;
  getProposal(id: string): Promise<ProposalRecord | null>;
  /** Resolves only an open proposal; `null` means it was already decided. */
  resolveProposal(id: string, status: ProposalStatus): Promise<ProposalRecord | null>;

  /** Every explicit redaction of a game, ordered by event and field. */
  listRedactions(gameId: string): Promise<EventRedactionRecord[]>;
  /** Inserts a batch atomically; a duplicate field rejects the whole batch. */
  createRedactions(inputs: readonly CreateEventRedactionInput[]): Promise<EventRedactionRecord[]>;

  /**
   * Events of the caller's organizations whose private fields contain the
   * needle. Postgres filters in SQL; the memory store scans its maps. The
   * caller still applies the field whitelist and redaction rules.
   */
  searchPrivateEvents(
    organizationIds: readonly string[],
    needle: string,
    limit: number,
  ): Promise<PrivateTextMatch[]>;

  /**
   * Runs `fn` with a store whose writes commit together. The context exposes
   * an audit store bound to the same client when the backend supports it.
   */
  transaction<T>(
    fn: (store: EventStore, context: StoreTransactionContext) => Promise<T>,
  ): Promise<T>;

  ping(): Promise<void>;
}

export const EVENT_STORE = Symbol("EVENT_STORE");
