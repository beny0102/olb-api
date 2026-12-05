import { Logger } from "@nestjs/common";
import pg from "pg";

/** DI token for the single process-wide Postgres pool. */
export const PG_POOL = Symbol("PG_POOL");
const logger = new Logger("PostgresPool");

/**
 * Creates the shared pool. The API opens one pool and hands it to every
 * Postgres-backed store so a request never creates its own connections.
 *
 * A pool-level `error` listener is required: an idle client that loses its
 * connection (for example, the database restarting) otherwise emits an
 * unhandled error and terminates the process. The pool discards that client;
 * readiness checks report the outage until Postgres is reachable again.
 */
export function createPool(
  url: string,
  ssl = process.env.PGSSL === "true",
): pg.Pool {
  const pool = new pg.Pool({
    connectionString: url,
    max: 10,
    ssl: ssl ? { rejectUnauthorized: false } : undefined,
  });
  pool.on("error", () => {
    logger.error("Postgres pool discarded an idle client after a connection error");
  });
  return pool;
}
