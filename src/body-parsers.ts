import type { NestExpressApplication } from "@nestjs/platform-express";
import type { NextFunction, Request, Response } from "express";
import { json as jsonBody } from "express";
import { AuthService } from "./auth/auth.service.js";
import type { AuthenticatedRequest } from "./auth/auth.guard.js";

const IMPORT_WINDOW_MS = 60_000;
const IMPORT_LIMIT_PER_IP = 10;
const importWindows = new Map<string, number[]>();

function importRateLimited(ip: string, now = Date.now()): boolean {
  const cutoff = now - IMPORT_WINDOW_MS;
  const recent = (importWindows.get(ip) ?? []).filter((at) => at > cutoff);
  if (recent.length >= IMPORT_LIMIT_PER_IP) {
    importWindows.set(ip, recent);
    return true;
  }
  recent.push(now);
  importWindows.set(ip, recent);
  return false;
}

/**
 * Rejects unauthenticated and over-budget imports before the 10 MB parser
 * reads the body. The controller still runs AuthGuard; this only protects the
 * socket and the parser from anonymous large uploads.
 */
function guardImport(auth: AuthService) {
  return async (request: Request, response: Response, next: NextFunction): Promise<void> => {
    if (importRateLimited(request.ip ?? request.socket.remoteAddress ?? "unknown")) {
      response.status(429).json({ statusCode: 429, message: "too many import attempts" });
      return;
    }
    const match = /^Bearer\s+(.+)$/i.exec(request.headers.authorization?.trim() ?? "");
    const token = match?.[1]?.trim() || null;
    if (token === null) {
      response.status(401).json({ statusCode: 401, message: "bearer token required" });
      return;
    }
    const context = await auth.authenticate(token);
    if (context === null) {
      response.status(401).json({ statusCode: 401, message: "invalid or expired token" });
      return;
    }
    (request as AuthenticatedRequest).auth = context;
    next();
  };
}

/**
 * Installs the request limits in order: import authentication, the one route
 * that may carry a 10 MB league bundle, then a 1 MB JSON default everywhere.
 */
export function configureBodyParsers(app: NestExpressApplication): void {
  const auth = app.get(AuthService);
  app.use("/admin/import", guardImport(auth));
  app.use("/admin/import", jsonBody({ limit: "10mb" }));
  app.useBodyParser("json", { limit: "1mb" });
}
