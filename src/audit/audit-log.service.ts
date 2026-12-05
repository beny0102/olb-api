import { Inject, Injectable } from "@nestjs/common";
import { isUuidV7 } from "../domain/uuid7.js";
import {
  AUDIT_STORE,
  isAuditAction,
  newAuditId,
  type AuditAction,
  type AuditEntryInput,
  type AuditEntryRecord,
  type AuditLogStore,
  type AuditMetadata,
} from "./audit.store.js";

export type AuditRecordInput = Omit<AuditEntryInput, "occurredAt"> & {
  occurredAt?: string;
};

const MAX_LIMIT = 200;
const DEFAULT_LIMIT = 50;
/** Keys that would carry identity or free text are never persisted. */
const FORBIDDEN_METADATA_KEY =
  /(name|email|phone|address|token|password|secret|authorization|guardian|relationship|reason|note|description|free.?text|body|payload)/i;
const METADATA_KEY = /^[a-z][a-zA-Z0-9_]{0,63}$/;

/**
 * Append-only security trail. Call `record` after a sensitive action succeeds;
 * the method awaits the write so a failed audit insert is visible to the
 * caller instead of disappearing in a background task.
 *
 * Metadata is deliberately scalar and filtered: never pass bodies, names,
 * emails, tokens, guardian details or free-text reasons. `targetId` may be a
 * UUID, which is the stable reference the admin console needs.
 */
@Injectable()
export class AuditLog {
  constructor(@Inject(AUDIT_STORE) private readonly store: AuditLogStore) {}

  async record(
    input: AuditRecordInput,
    store: AuditLogStore = this.store,
  ): Promise<AuditEntryRecord> {
    if (!isAuditAction(input.action)) {
      throw new Error(`unknown audit action: ${String(input.action)}`);
    }
    for (const [field, value] of [
      ["actorUserId", input.actorUserId],
      ["organizationId", input.organizationId],
    ] as const) {
      if (value !== null && !isUuidV7(value)) {
        throw new Error(`${field} must be a lowercase UUIDv7`);
      }
    }
    const targetType = input.targetType.trim();
    if (targetType === "" || targetType.length > 64) {
      throw new Error("targetType must be a non-empty string of at most 64 characters");
    }
    if (input.targetId !== null && input.targetId.length > 200) {
      throw new Error("targetId must be at most 200 characters");
    }

    const occurredAt = input.occurredAt ?? new Date().toISOString();
    if (Number.isNaN(Date.parse(occurredAt))) {
      throw new Error("occurredAt must be an ISO timestamp");
    }

    const entry: AuditEntryRecord = {
      id: newAuditId(),
      occurredAt,
      actorUserId: input.actorUserId,
      organizationId: input.organizationId,
      action: input.action,
      targetType,
      targetId: input.targetId,
      metadata: sanitizeMetadata(input.metadata),
    };
    await store.append(entry);
    return entry;
  }

  async list(
    organizationIds: readonly string[],
    limit = DEFAULT_LIMIT,
    offset = 0,
  ): Promise<AuditEntryRecord[]> {
    const safeLimit = Math.min(MAX_LIMIT, Math.max(1, Math.trunc(limit)));
    const safeOffset = Math.max(0, Math.trunc(offset));
    return this.store.list(organizationIds, safeLimit, safeOffset);
  }

  async count(organizationIds: readonly string[]): Promise<number> {
    return this.store.count(organizationIds);
  }
}

export function sanitizeMetadata(metadata: AuditMetadata | undefined): AuditMetadata {
  const clean: AuditMetadata = {};
  for (const [key, value] of Object.entries(metadata ?? {})) {
    if (!METADATA_KEY.test(key) || FORBIDDEN_METADATA_KEY.test(key)) continue;
    if (
      typeof value !== "string" &&
      typeof value !== "number" &&
      typeof value !== "boolean" &&
      value !== null
    ) {
      continue;
    }
    if (typeof value === "number" && !Number.isFinite(value)) continue;
    if (typeof value === "string") {
      if (value.length > 200 || value.includes("@")) continue;
      clean[key] = value;
      continue;
    }
    clean[key] = value;
  }
  return clean;
}

export type { AuditAction, AuditEntryRecord };
