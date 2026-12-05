import { Catch, HttpException } from "@nestjs/common";
import { BaseExceptionFilter } from "@nestjs/core";
import { GameNotFoundError } from "../store/errors.js";
import {
  databaseErrorCode,
  errorBody,
  isPayloadTooLarge,
  normalizeHttpError,
} from "../errors/api-error.js";

/**
 * Single exception boundary for the API. It gives every response a stable
 * machine-readable `code`:
 *
 * - HttpExceptions keep their status and body, and gain the generic code for
 *   their status when the throw site did not choose a domain code;
 * - the two SQLSTATE classes that carry meaning become `unique_violation` and
 *   `in_use`;
 * - `GameNotFoundError` becomes a 404 `game_not_found`;
 * - body-parser's oversized-payload error becomes a 413 `payload_too_large`.
 *
 * Everything else goes to Nest's default handler unchanged.
 */
@Catch()
export class ApiExceptionFilter extends BaseExceptionFilter {
  override catch(exception: unknown, host: Parameters<BaseExceptionFilter["catch"]>[1]): void {
    if (exception instanceof GameNotFoundError) {
      this.respond(host, 404, errorBody(404, "game_not_found", exception.message));
      return;
    }

    const databaseCode = databaseErrorCode(exception);
    if (databaseCode !== null) {
      this.respond(
        host,
        409,
        errorBody(
          409,
          databaseCode,
          databaseCode === "unique_violation"
            ? "a record with that unique value already exists"
            : "the record is still in use",
        ),
      );
      return;
    }

    if (exception instanceof HttpException) {
      const body = normalizeHttpError(exception);
      this.respond(host, body.statusCode, body);
      return;
    }

    if (isPayloadTooLarge(exception)) {
      this.respond(
        host,
        413,
        errorBody(413, "payload_too_large", "request body exceeds the configured limit"),
      );
      return;
    }

    super.catch(exception, host);
  }

  private respond(
    host: Parameters<BaseExceptionFilter["catch"]>[1],
    statusCode: number,
    body: unknown,
  ): void {
    const response = host.switchToHttp().getResponse<{
      status(code: number): { json(body: unknown): void };
    }>();
    response.status(statusCode).json(body);
  }
}
