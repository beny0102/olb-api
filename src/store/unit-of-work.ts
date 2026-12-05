import type pg from "pg";
import {
  PostgresAuthStore,
} from "../auth/postgres-auth.store.js";
import type { AuthStore } from "../auth/auth.store.js";
import { PostgresLeagueStore } from "./postgres-league.store.js";
import type { LeagueStore } from "./league.store.js";

export interface StoreTransaction {
  auth: AuthStore;
  league: LeagueStore;
}

export interface StoreHandles extends StoreTransaction {
  pool: pg.Pool | null;
}

/**
 * True only when both stores are the SQL implementations sharing one pool.
 * In that case a single client can hold one transaction across both; the
 * memory stores have no transaction and keep their in-process behaviour.
 */
export function hasSharedTransaction(handles: StoreHandles): boolean {
  return (
    handles.pool !== null &&
    handles.league instanceof PostgresLeagueStore &&
    handles.auth instanceof PostgresAuthStore
  );
}

/**
 * Runs `fn` against auth and league stores inside one Postgres transaction
 * when both share the pool. Any thrown error rolls both stores back, so a
 * caller never has to compensate half-written rows. The memory path runs the
 * callback directly; callers that need coherence compensate there.
 */
export async function runStoreTransaction<T>(
  handles: StoreHandles,
  fn: (stores: StoreTransaction) => Promise<T>,
): Promise<T> {
  if (!hasSharedTransaction(handles)) {
    return fn({ auth: handles.auth, league: handles.league });
  }

  const client = await handles.pool!.connect();
  try {
    await client.query("BEGIN");
    // The scoped stores answer on the same client, so their writes commit or
    // roll back together. This intentionally mirrors
    // PostgresLeagueStore.transaction() without changing its public shape.
    const stores: StoreTransaction = {
      auth: new PostgresAuthStore(client as unknown as pg.Pool),
      league: new PostgresLeagueStore(client as unknown as pg.Pool),
    };
    const result = await fn(stores);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
