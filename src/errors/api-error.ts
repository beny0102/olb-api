import { HttpException } from "@nestjs/common";

/**
 * Machine-readable error codes. Clients switch on `code`; the English
 * `message` stays human-facing and may change. Additive only: a code is never
 * renamed or reused for a different meaning.
 */
export const API_ERROR_CODES = [
  "event_id_conflict",
  "game_already_started",
  "game_terminal",
  "game_finish_conflict",
  "game_end_score_mismatch",
  "proposal_changed",
  "legacy_game_unclaimed",
  "game_identity_locked",
  "game_has_events",
  "import_conflict",
  "amendment_target_invalid",
  "amendment_target_other_game",
  "inning_end_inconsistent",
  "resume_not_suspended",
  "rate_limited",
  "payload_too_large",
  "setup_unavailable",
  "unique_violation",
  "in_use",
  "invalid_slug",
  "organization_mismatch",
  "game_not_found",
  "bad_request",
  "unauthorized",
  "forbidden",
  "not_found",
  "conflict",
  "internal_error",
  "service_unavailable",
] as const;

export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

const REASONS: Record<number, string> = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  409: "Conflict",
  413: "Payload Too Large",
  429: "Too Many Requests",
  500: "Internal Server Error",
  503: "Service Unavailable",
};

const STATUS_CODES: Record<number, ApiErrorCode> = {
  400: "bad_request",
  401: "unauthorized",
  403: "forbidden",
  404: "not_found",
  409: "conflict",
  413: "payload_too_large",
  429: "rate_limited",
  500: "internal_error",
  503: "service_unavailable",
};

export interface ApiErrorBody {
  statusCode: number;
  code: ApiErrorCode;
  message: string | string[];
  error: string;
  [key: string]: unknown;
}

export function isApiErrorCode(value: unknown): value is ApiErrorCode {
  return typeof value === "string" && (API_ERROR_CODES as readonly string[]).includes(value);
}

/** Fallback code for errors raised without an explicit domain code. */
export function fallbackCode(statusCode: number): ApiErrorCode {
  return STATUS_CODES[statusCode] ?? "internal_error";
}

export function errorBody(
  statusCode: number,
  code: ApiErrorCode,
  message: string,
  extra: Record<string, unknown> = {},
): ApiErrorBody {
  return {
    ...extra,
    statusCode,
    code,
    message,
    error: REASONS[statusCode] ?? "Error",
  };
}

/** Builds an HttpException whose body carries a stable `code`. */
export function apiError(
  statusCode: number,
  code: ApiErrorCode,
  message: string,
  extra: Record<string, unknown> = {},
): HttpException {
  return new HttpException(errorBody(statusCode, code, message, extra), statusCode);
}

/**
 * Normalises any HttpException into the public error shape. A coded body keeps
 * its extra fields (for example import conflicts); a plain Nest exception
 * gains the generic code for its status.
 */
export function normalizeHttpError(exception: HttpException): ApiErrorBody {
  const statusCode = exception.getStatus();
  const response = exception.getResponse();
  if (typeof response === "string") {
    return errorBody(statusCode, fallbackCode(statusCode), response);
  }
  const record = response as Record<string, unknown>;
  const message =
    typeof record.message === "string" || Array.isArray(record.message)
      ? (record.message as string | string[])
      : exception.message;
  const code = isApiErrorCode(record.code) ? record.code : fallbackCode(statusCode);
  return {
    ...record,
    statusCode,
    code,
    message,
    error: typeof record.error === "string" ? record.error : (REASONS[statusCode] ?? "Error"),
  };
}

/** Maps the SQLSTATE classes that carry a user-facing meaning. */
export function databaseErrorCode(exception: unknown): ApiErrorCode | null {
  if (typeof exception !== "object" || exception === null) return null;
  const code = (exception as { code?: unknown }).code;
  if (code === "23505") return "unique_violation";
  if (code === "23503") return "in_use";
  return null;
}

/** Body-parser rejects an oversized payload before the controller runs. */
export function isPayloadTooLarge(exception: unknown): boolean {
  if (typeof exception !== "object" || exception === null) return false;
  const record = exception as { type?: unknown; status?: unknown; statusCode?: unknown };
  return (
    record.type === "entity.too.large" ||
    record.status === 413 ||
    record.statusCode === 413
  );
}
