import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import type { StoredEvent } from "@olb/contract/domain";
import { AuditLog } from "../audit/audit-log.service.js";
import type { AuthContext } from "../auth/auth.service.js";
import { hasOrgAdmin } from "../auth/scopes.js";
import { isUuidV7 } from "../domain/uuid7.js";
import { GameAccessService } from "../games/game-access.service.js";
import {
  EVENT_STORE,
  type EventRedactionRecord,
  type EventStore,
} from "../store/store.js";
import {
  freeTextFields,
  isRedactableField,
  projectEvent,
  readFreeText,
} from "./free-text.js";

const MAX_SEARCH_RESULTS = 100;
const MAX_SEARCH_OFFSET = 10_000;
const MAX_SNIPPET = 160;
const MAX_FIELDS_PER_REQUEST = 50;
const SEARCH_WINDOW_MS = 60_000;
const SEARCH_WINDOW_LIMIT = 30;
const MAX_SEARCH_WINDOWS = 10_000;

export interface CreateRedactionBody {
  fields: string[];
  reason: string;
}

export interface FreeTextHit {
  gameId: string;
  eventId: string;
  seq: number;
  type: string;
  field: string;
  snippet: string;
}

@Injectable()
export class PrivacyService {
  private readonly searchWindows = new Map<string, { count: number; resetAt: number }>();

  constructor(
    @Inject(EVENT_STORE) private readonly events: EventStore,
    private readonly access: GameAccessService,
    private readonly audit: AuditLog,
  ) {}

  async projectEventsForAudience(
    auth: AuthContext | null,
    gameId: string,
    events: readonly StoredEvent[],
  ): Promise<{ events: StoredEvent[]; projection: "full" | "redacted" }> {
    const redactions = await this.events.listRedactions(gameId);
    const byEvent = new Map<string, Set<string>>();
    for (const redaction of redactions) {
      const fields = byEvent.get(redaction.eventId) ?? new Set<string>();
      fields.add(redaction.fieldPath);
      byEvent.set(redaction.eventId, fields);
    }

    const canSee = await this.access.canSeePrivateText(auth, gameId);
    const redacted = !canSee || events.some((event) => byEvent.has(event.id));
    return {
      events: events.map((event) =>
        projectEvent(event, {
          maskAll: !canSee,
          redactedFields: byEvent.get(event.id) ?? new Set<string>(),
        }),
      ),
      projection: redacted ? "redacted" : "full",
    };
  }

  async createRedactions(
    auth: AuthContext,
    gameId: string,
    eventId: string,
    body: unknown,
  ): Promise<EventRedactionRecord[]> {
    const organizationId = await this.assertCanManageGame(auth, gameId);
    if (!isUuidV7(eventId)) {
      throw new NotFoundException("event not found in this game");
    }

    const event = await this.events.findEventById(eventId);
    if (event === null || event.gameId !== gameId) {
      throw new NotFoundException("event not found in this game");
    }

    const { fields, reason } = parseCreateBody(body);
    for (const field of fields) {
      if (!isRedactableField(event.type, field)) {
        throw new BadRequestException(
          `field "${field}" is not free text of event type "${event.type}"`,
        );
      }
    }

    const createdAt = new Date().toISOString();
    try {
      // The redaction rows and their audit entry commit together: a failed
      // audit write must not leave a silently unlogged redaction behind.
      return await this.events.transaction(async (store, context) => {
        const redactions = await store.createRedactions(
          fields.map((fieldPath) => ({
            eventId,
            gameId,
            fieldPath,
            reason,
            actorUserId: auth.user.id,
            createdAt,
          })),
        );
        await this.audit.record(
          {
            actorUserId: auth.user.id,
            organizationId,
            action: "event.redact",
            targetType: "event",
            targetId: eventId,
            metadata: { gameId, fields: fields.join(",") },
          },
          context.audit ?? undefined,
        );
        return redactions;
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException("one of the fields is already redacted");
      }
      throw error;
    }
  }

  async listRedactions(
    auth: AuthContext,
    gameId: string,
  ): Promise<{ gameId: string; redactions: EventRedactionRecord[] }> {
    await this.assertCanManageGame(auth, gameId);
    return {
      gameId,
      redactions: await this.events.listRedactions(gameId),
    };
  }

  async searchFreeText(
    auth: AuthContext,
    query: unknown,
    limit = MAX_SEARCH_RESULTS,
    offset = 0,
  ): Promise<FreeTextHit[]> {
    if (typeof query !== "string") {
      throw new BadRequestException("q must be a string of at least 2 characters");
    }
    const needle = query.trim().toLowerCase();
    if (needle.length < 2) {
      throw new BadRequestException("q must be a string of at least 2 characters");
    }
    const safeLimit = Math.min(MAX_SEARCH_RESULTS, Math.max(1, Math.trunc(limit)));
    const safeOffset = Math.min(
      MAX_SEARCH_OFFSET,
      Math.max(0, Math.trunc(offset)),
    );
    this.consumeSearch(auth.user.id);

    const organizationIds = [
      ...new Set(await this.access.organizationIdsForRole(auth, "org_admin")),
    ];
    if (organizationIds.length === 0) {
      throw new ForbiddenException("organization admin role required");
    }

    const candidateLimit = safeOffset + MAX_SEARCH_RESULTS;
    const matches = await this.events.searchPrivateEvents(
      organizationIds,
      needle,
      candidateLimit,
    );
    const hits: FreeTextHit[] = [];
    for (const match of matches) {
      const redacted = new Set(match.redactedFields);
      for (const field of freeTextFields(match.event.type)) {
        if (redacted.has(field)) continue;
        for (const value of readFreeText(match.event, field)) {
          const index = value.toLowerCase().indexOf(needle);
          if (index < 0) continue;
          hits.push({
            gameId: match.gameId,
            eventId: match.event.id,
            seq: match.event.seq,
            type: match.event.type,
            field,
            snippet: snippet(value, index),
          });
        }
      }
    }

    const page = hits.slice(safeOffset, safeOffset + MAX_SEARCH_RESULTS).slice(0, safeLimit);
    // Query length only: the text itself can contain personal data.
    await Promise.all(
      organizationIds.map((organizationId) =>
        this.audit.record({
          actorUserId: auth.user.id,
          organizationId,
          action: "search.free_text",
          targetType: "search",
          targetId: null,
          metadata: {
            queryLength: needle.length,
            hits: page.length,
            limit: safeLimit,
            offset: safeOffset,
          },
        }),
      ),
    );
    return page;
  }

  private consumeSearch(userId: string): void {
    const now = Date.now();
    this.pruneSearchWindows(now);
    const window = this.searchWindows.get(userId);
    if (window === undefined || window.resetAt <= now) {
      this.searchWindows.set(userId, { count: 1, resetAt: now + SEARCH_WINDOW_MS });
      return;
    }
    if (window.count >= SEARCH_WINDOW_LIMIT) {
      throw new HttpException(
        "too many free-text searches",
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    window.count += 1;
  }

  /** Expired windows are dropped, so the limiter map cannot grow forever. */
  private pruneSearchWindows(now: number): void {
    for (const [userId, window] of this.searchWindows) {
      if (window.resetAt <= now) this.searchWindows.delete(userId);
    }
    while (this.searchWindows.size >= MAX_SEARCH_WINDOWS) {
      const oldest = this.searchWindows.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.searchWindows.delete(oldest);
    }
  }

  private async assertCanManageGame(auth: AuthContext, gameId: string): Promise<string> {
    if (!isUuidV7(gameId)) throw new NotFoundException("game not found");
    const organizationId = await this.access.getGameOrganization(gameId);
    if (organizationId === null) {
      throw new NotFoundException("game not found");
    }
    if (!hasOrgAdmin(auth, organizationId)) {
      throw new ForbiddenException("organization admin role required");
    }
    return organizationId;
  }
}

function parseCreateBody(body: unknown): CreateRedactionBody {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new BadRequestException("body must be an object");
  }
  const input = body as Record<string, unknown>;
  if (!Array.isArray(input.fields)) {
    throw new BadRequestException("fields must be a non-empty array of field paths");
  }
  const fields = [...new Set(input.fields.map((field) => {
    if (typeof field !== "string" || field.trim() === "") {
      throw new BadRequestException("fields must contain non-empty strings");
    }
    return field.trim();
  }))];
  if (fields.length === 0 || fields.length > MAX_FIELDS_PER_REQUEST) {
    throw new BadRequestException(
      `fields must contain between 1 and ${MAX_FIELDS_PER_REQUEST} paths`,
    );
  }
  if (typeof input.reason !== "string" || input.reason.trim() === "") {
    throw new BadRequestException("reason must be a non-empty string");
  }
  const reason = input.reason.trim();
  if (reason.length > 500) {
    throw new BadRequestException("reason must be at most 500 characters");
  }
  return { fields, reason };
}

function snippet(value: string, index: number): string {
  if (value.length <= MAX_SNIPPET) return value;
  const start = Math.max(0, Math.min(index - 40, value.length - MAX_SNIPPET));
  const excerpt = value.slice(start, start + MAX_SNIPPET);
  return `${start > 0 ? "…" : ""}${excerpt}${start + MAX_SNIPPET < value.length ? "…" : ""}`;
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "23505"
  );
}
