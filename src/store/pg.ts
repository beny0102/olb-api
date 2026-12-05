import { readFileSync } from "node:fs";
import { Logger } from "@nestjs/common";
import pg from "pg";

/** DI token for the single process-wide Postgres pool. */
export const PG_POOL = Symbol("PG_POOL");
const logger = new Logger("PostgresPool");

function pgSsl(env: NodeJS.ProcessEnv): pg.PoolConfig["ssl"] {
  if (env.PGSSL !== "true") return undefined;

  // TLS without certificate verification invites a machine-in-the-middle on
  // the database link. Verification is the default; the explicit opt-out
  // exists only for throwaway deployments that cannot present a CA.
  const rejectUnauthorized = env.PGSSL_REJECT_UNAUTHORIZED !== "false";
  const caPath = env.PGSSL_CA;
  if (caPath) return { rejectUnauthorized, ca: readFileSync(caPath, "utf8") };
  return { rejectUnauthorized };
}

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
  ssl: pg.PoolConfig["ssl"] = pgSsl(process.env),
): pg.Pool {
  const pool = new pg.Pool({
    connectionString: url,
    max: 10,
    ssl,
  });
  pool.on("error", () => {
    logger.error("Postgres pool discarded an idle client after a connection error");
  });
  return pool;
}

/** Exposed for CLI helpers and configuration tests. */
export function poolSslOptions(env: NodeJS.ProcessEnv = process.env): pg.PoolConfig["ssl"] {
  return pgSsl(env);
}
