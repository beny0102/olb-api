import type pg from "pg";

/**
 * Anything that can run a SQL statement: the shared pool, or one checked-out
 * client while a transaction is open. Stores depend on this instead of a
 * `pg.Pool` so a scoped store can run inside `BEGIN ... COMMIT`.
 */
export interface Queryable {
  query<T extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<pg.QueryResult<T>>;
}

/** A pool (or pool-compatible object) that can hand out a client. */
export interface ConnectionSource extends Queryable {
  connect(): Promise<pg.PoolClient>;
}

export function isConnectionSource(db: Queryable): db is ConnectionSource {
  return typeof (db as Partial<ConnectionSource>).connect === "function";
}
