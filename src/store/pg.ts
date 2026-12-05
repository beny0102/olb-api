import { readFileSync } from "node:fs";
import pg from "pg";

/** DI token for the single process-wide Postgres pool. */
export const PG_POOL = Symbol("PG_POOL");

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
 */
export function createPool(url: string, env: NodeJS.ProcessEnv = process.env): pg.Pool {
  return new pg.Pool({
    connectionString: url,
    max: 10,
    ssl: pgSsl(env),
  });
}

/** Exposed for the configuration tests; the pool builder uses the same value. */
export function poolSslOptions(env: NodeJS.ProcessEnv = process.env): pg.PoolConfig["ssl"] {
  return pgSsl(env);
}
