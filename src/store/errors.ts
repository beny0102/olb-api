export class GameNotFoundError extends Error {
  constructor(readonly gameId: string) {
    super(`game not found: ${gameId}`);
    this.name = "GameNotFoundError";
  }
}

/** An event id already belongs to a different game. */
export class EventIdConflictError extends Error {
  constructor(
    readonly eventId: string,
    readonly gameId: string,
  ) {
    super(`event id ${eventId} belongs to another game`);
    this.name = "EventIdConflictError";
  }
}

/**
 * Raised by the in-memory stores for the natural-key conflicts Postgres
 * reports as SQLSTATE 23505, so services see one error shape in both stores.
 */
export class UniqueViolationError extends Error {
  readonly code = "23505";

  constructor(message: string) {
    super(message);
    this.name = "UniqueViolationError";
  }
}

/** In-memory counterpart of foreign key SQLSTATE 23503 ("still in use"). */
export class ForeignKeyViolationError extends Error {
  readonly code = "23503";

  constructor(message: string) {
    super(message);
    this.name = "ForeignKeyViolationError";
  }
}
