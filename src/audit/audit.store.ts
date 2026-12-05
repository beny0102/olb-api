import { uuidv7 } from "../domain/uuid7.js";
import type { Queryable } from "../store/queryable.js";

export const AUDIT_STORE = Symbol("AUDIT_STORE");

/**
 * Security-relevant actions are a closed set so a typo cannot silently create
 * an entry nobody queries. Add a value here when a new audited action ships.
 */
export const AUDIT_ACTIONS = [
  "consent.grant",
  "consent.revoke",
  "event.purge",
  "event.redact",
  "export.identified",
  "game.delete",
  "league.import",
  "search.free_text",
  "guardian.erase",
  "player.delete",
  "player.force_delete",
  "user.unlock",
] as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[number];

/** Scalar metadata only; names, emails and free text never belong here. */
export type AuditMetadata = Record<string, string | number | boolean | null>;

export interface AuditEntryInput {
  actorUserId: string | null;
  organizationId: string | null;
  action: AuditAction;
  targetType: string;
  targetId: string | null;
  metadata: AuditMetadata;
  occurredAt: string;
}

export interface AuditEntryRecord extends AuditEntryInput {
  id: string;
}

export interface AuditLogStore {
  append(entry: AuditEntryRecord): Promise<void>;
  /**
   * Newest first. Organizations are always intersected by the caller, so a
   * store never has to know about roles or memberships.
   */
  list(organizationIds: readonly string[], limit: number, offset: number): Promise<AuditEntryRecord[]>;
  count(organizationIds: readonly string[]): Promise<number>;
}

export function isAuditAction(value: unknown): value is AuditAction {
  return typeof value === "string" && (AUDIT_ACTIONS as readonly string[]).includes(value);
}

export class MemoryAuditStore implements AuditLogStore {
  private readonly entries: AuditEntryRecord[] = [];

  async append(entry: AuditEntryRecord): Promise<void> {
    this.entries.push(cloneEntry(entry));
  }

  async list(
    organizationIds: readonly string[],
    limit: number,
    offset: number,
  ): Promise<AuditEntryRecord[]> {
    if (organizationIds.length === 0) return [];
    const allowed = new Set(organizationIds);
    return this.entries
      .filter((entry) => entry.organizationId !== null && allowed.has(entry.organizationId))
      .sort(compareEntries)
      .slice(offset, offset + limit)
      .map(cloneEntry);
  }

  async count(organizationIds: readonly string[]): Promise<number> {
    if (organizationIds.length === 0) return 0;
    const allowed = new Set(organizationIds);
    return this.entries.filter(
      (entry) => entry.organizationId !== null && allowed.has(entry.organizationId),
    ).length;
  }
}

export class PostgresAuditStore implements AuditLogStore {
  constructor(private readonly db: Queryable) {}

  async append(entry: AuditEntryRecord): Promise<void> {
    await this.db.query(
      `INSERT INTO audit_log
         (id, occurred_at, actor_user_id, organization_id, action, target_type, target_id, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
      [
        entry.id,
        entry.occurredAt,
        entry.actorUserId,
        entry.organizationId,
        entry.action,
        entry.targetType,
        entry.targetId,
        JSON.stringify(entry.metadata),
      ],
    );
  }

  async list(
    organizationIds: readonly string[],
    limit: number,
    offset: number,
  ): Promise<AuditEntryRecord[]> {
    if (organizationIds.length === 0) return [];
    const { rows } = await this.db.query<{
      id: string;
      occurred_at: Date | string;
      actor_user_id: string | null;
      organization_id: string | null;
      action: AuditAction;
      target_type: string;
      target_id: string | null;
      metadata: AuditMetadata;
    }>(
      `SELECT id, occurred_at, actor_user_id, organization_id, action,
              target_type, target_id, metadata
         FROM audit_log
        WHERE organization_id = ANY($1::uuid[])
        ORDER BY occurred_at DESC, id DESC
        LIMIT $2 OFFSET $3`,
      [organizationIds, limit, offset],
    );
    return rows.map((row) => ({
      id: row.id,
      occurredAt: toIsoString(row.occurred_at),
      actorUserId: row.actor_user_id,
      organizationId: row.organization_id,
      action: row.action,
      targetType: row.target_type,
      targetId: row.target_id,
      metadata: row.metadata,
    }));
  }

  async count(organizationIds: readonly string[]): Promise<number> {
    if (organizationIds.length === 0) return 0;
    const { rows } = await this.db.query<{ total: string }>(
      `SELECT COUNT(*)::text AS total
         FROM audit_log
        WHERE organization_id = ANY($1::uuid[])`,
      [organizationIds],
    );
    return Number(rows[0]?.total ?? 0);
  }
}

function compareEntries(left: AuditEntryRecord, right: AuditEntryRecord): number {
  if (left.occurredAt !== right.occurredAt) {
    return left.occurredAt < right.occurredAt ? 1 : -1;
  }
  return left.id < right.id ? 1 : left.id > right.id ? -1 : 0;
}

function cloneEntry(entry: AuditEntryRecord): AuditEntryRecord {
  return { ...entry, metadata: { ...entry.metadata } };
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function newAuditId(): string {
  return uuidv7();
}
