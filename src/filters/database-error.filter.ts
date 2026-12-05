import { Catch } from "@nestjs/common";
import { BaseExceptionFilter } from "@nestjs/core";

/**
 * Translates the two SQLSTATE classes that carry a user-facing meaning into
 * HTTP responses. Nest's `ConflictException` is still the normal path for
 * explicit domain conflicts; this catches the ones only the database can see
 * (a lost race on a unique index, a delete blocked by a foreign key).
 *
 * 23505 unique_violation -> 409 Conflict
 * 23503 foreign_key_violation -> 409 Conflict ("still in use")
 *
 * Everything else goes to Nest's default exception handler unchanged.
 */
@Catch()
export class DatabaseErrorFilter extends BaseExceptionFilter {
  override catch(exception: unknown, host: Parameters<BaseExceptionFilter["catch"]>[1]): void {
    const code = databaseCode(exception);
    if (code === "23505" || code === "23503") {
      const response = host.switchToHttp().getResponse<{
        status(code: number): { json(body: unknown): void };
      }>();
      response.status(409).json({
        statusCode: 409,
        error: "Conflict",
        message:
          code === "23505"
            ? "a record with that unique value already exists"
            : "the record is still in use",
      });
      return;
    }
    super.catch(exception, host);
  }
}

function databaseCode(exception: unknown): string | undefined {
  if (typeof exception !== "object" || exception === null) return undefined;
  const code = (exception as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}
