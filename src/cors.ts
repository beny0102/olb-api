const LOCAL_ORIGINS = ["http://localhost:3000", "http://127.0.0.1:3000"] as const;

/** Response headers that browser clients may read across origins. */
export const CORS_EXPOSED_HEADERS = [
  "X-OLB-Projection",
  "X-Total-Count",
  "Retry-After",
  "X-Request-Id",
] as const;

/**
 * Resolves the CORS allowlist. A wildcard would reflect any origin, so the
 * API only accepts explicit origins and fails closed when production starts
 * without configuration.
 */
export function resolveCorsOrigins(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const configured = env.CORS_ORIGIN?.trim();
  if (!configured) {
    if (env.NODE_ENV === "production") {
      throw new Error(
        "CORS_ORIGIN is required in production: set a comma-separated allowlist of origins",
      );
    }
    return [...LOCAL_ORIGINS];
  }

  const origins = configured
    .split(",")
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);

  if (origins.length === 0) {
    throw new Error("CORS_ORIGIN must contain at least one origin");
  }
  if (origins.includes("*")) {
    throw new Error("CORS_ORIGIN does not accept '*': list explicit origins");
  }

  return origins;
}
