import type { ArgumentsHost } from "@nestjs/common";
import { HttpException } from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";
import {
  API_ERROR_CODES,
  apiError,
  normalizeHttpError,
  type ApiErrorCode,
} from "../src/errors/api-error.js";
import { ApiExceptionFilter } from "../src/filters/api-exception.filter.js";
import { ProposalsService } from "../src/games/proposals.service.js";
import type { EventStore, ProposalRecord } from "../src/store/store.js";

const STATUS: Record<ApiErrorCode, number> = {
  event_id_conflict: 409,
  game_already_started: 409,
  game_terminal: 409,
  game_finish_conflict: 409,
  game_end_score_mismatch: 400,
  proposal_changed: 409,
  legacy_game_unclaimed: 403,
  game_identity_locked: 409,
  game_has_events: 409,
  import_conflict: 409,
  amendment_target_invalid: 400,
  amendment_target_other_game: 409,
  inning_end_inconsistent: 400,
  resume_not_suspended: 400,
  rate_limited: 429,
  payload_too_large: 413,
  setup_unavailable: 503,
  unique_violation: 409,
  in_use: 409,
  invalid_slug: 400,
  game_not_found: 404,
  bad_request: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  internal_error: 500,
  service_unavailable: 503,
  organization_mismatch: 409,
};

function fakeHost() {
  const json = vi.fn();
  const status = vi.fn(() => ({ json }));
  const host = {
    switchToHttp: () => ({ getResponse: () => ({ status, json }) }),
  } as unknown as ArgumentsHost;
  return { host, status, json };
}

describe("stable error codes", () => {
  it("covers the documented table", () => {
    expect(Object.keys(STATUS).sort()).toEqual([...API_ERROR_CODES].sort());
  });

  it.each(Object.entries(STATUS))("carries %s through the filter with status %i", (code, expected) => {
    const exception = apiError(expected, code as ApiErrorCode, `message for ${code}`);
    const body = normalizeHttpError(exception);
    expect(exception.getStatus()).toBe(expected);
    expect(body).toMatchObject({ statusCode: expected, code });
    expect(typeof body.error).toBe("string");
    expect(typeof body.message).toBe("string");
  });

  it("adds a generic code to an exception thrown without one", () => {
    const body = normalizeHttpError(new HttpException("plain failure", 400));
    expect(body).toMatchObject({ statusCode: 400, code: "bad_request", message: "plain failure" });
  });

  it("keeps extra fields such as import conflicts", () => {
    const exception = apiError(409, "import_conflict", "import conflicts", {
      conflicts: [{ entity: "team" }],
    });
    expect(normalizeHttpError(exception)).toMatchObject({
      code: "import_conflict",
      conflicts: [{ entity: "team" }],
    });
  });

  it("maps a unique violation and a foreign key violation", () => {
    const unique = fakeHost();
    new ApiExceptionFilter().catch({ code: "23505" }, unique.host);
    expect(unique.status).toHaveBeenCalledWith(409);
    expect(unique.json).toHaveBeenCalledWith(
      expect.objectContaining({ code: "unique_violation" }),
    );

    const foreignKey = fakeHost();
    new ApiExceptionFilter().catch({ code: "23503" }, foreignKey.host);
    expect(foreignKey.status).toHaveBeenCalledWith(409);
    expect(foreignKey.json).toHaveBeenCalledWith(expect.objectContaining({ code: "in_use" }));
  });

  it("maps an oversized payload produced before routing", () => {
    const oversized = fakeHost();
    new ApiExceptionFilter().catch({ type: "entity.too.large", status: 413 }, oversized.host);
    expect(oversized.status).toHaveBeenCalledWith(413);
    expect(oversized.json).toHaveBeenCalledWith(
      expect.objectContaining({ code: "payload_too_large" }),
    );
  });

  it("reports a changed proposal when the conditional resolve loses without a winner", async () => {
    const proposal: ProposalRecord = {
      id: "0192f3d0-0000-7000-8000-000000000321",
      gameId: "0192f3d0-0000-7000-8000-000000000322",
      createdAt: "2026-01-01T00:00:00.000Z",
      author: "Admin",
      status: "open",
      payload: { kind: "pitch", call: "S" },
    };
    const store = {
      getProposal: vi.fn(async () => proposal),
      resolveProposal: vi.fn(async () => null),
    } as unknown as EventStore;

    const error = await new ProposalsService(store)
      .resolveProposal(proposal.gameId, proposal.id, { status: "accepted" })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(409);
    expect((error as HttpException).getResponse()).toMatchObject({ code: "proposal_changed" });
  });
});
