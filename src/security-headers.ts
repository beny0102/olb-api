import type { NestExpressApplication } from "@nestjs/platform-express";
import type { NextFunction, Request, Response } from "express";

const SENSITIVE_PREFIXES = ["/admin", "/auth", "/setup"];

function isSensitivePath(path: string): boolean {
  return SENSITIVE_PREFIXES.some(
    (prefix) => path === prefix || path.startsWith(`${prefix}/`),
  );
}

/**
 * Every response advertises that its representation depends on the caller's
 * Authorization header. Authenticated and account-management responses are
 * never cacheable, including errors and redirects.
 */
export function securityHeaders(
  request: Request,
  response: Response,
  next: NextFunction,
): void {
  response.vary("Authorization");
  if (
    request.headers.authorization !== undefined ||
    isSensitivePath(request.path)
  ) {
    response.setHeader("Cache-Control", "no-store");
  }
  next();
}

/** Applies the middleware and removes the framework fingerprint. */
export function configureSecurity(app: NestExpressApplication): void {
  app.disable("x-powered-by");
  app.use(securityHeaders);
}
