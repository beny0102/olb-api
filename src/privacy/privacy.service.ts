import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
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
const MAX_SNIPPET = 160;
const MAX_FIELDS_PER_REQUEST = 50;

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

    const existing = await this.events.listRedactions(gameId);
    const alreadyRedacted = new Set(
      existing
        .filter((record) => record.eventId === eventId)
        .map((record) => record.fieldPath),
    );
    for (const field of fields) {
      if (alreadyRedacted.has(field)) {
        throw new ConflictException(`field "${field}" is already redacted`);
      }
    }

    const createdAt = new Date().toISOString();
    try {
      const redactions = await this.events.createRedactions(
        fields.map((fieldPath) => ({
          eventId,
          gameId,
          fieldPath,
          reason,
          actorUserId: auth.user.id,
          createdAt,
        })),
      );
      await this.audit.record({
        actorUserId: auth.user.id,
        organizationId,
        action: "event.redact",
        targetType: "event",
        targetId: eventId,
        metadata: { gameId, fields: fields.join(",") },
      });
      return redactions;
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

  async searchFreeText(auth: AuthContext, query: unknown): Promise<FreeTextHit[]> {
    if (typeof query !== "string") {
      throw new BadRequestException("q must be a string of at least 2 characters");
    }
    const needle = query.trim().toLowerCase();
    if (needle.length < 2) {
      throw new BadRequestException("q must be a string of at least 2 characters");
    }

    const organizationIds = new Set(
      await this.access.organizationIdsForRole(auth, "org_admin"),
    );
    if (organizationIds.size === 0) {
      throw new ForbiddenException("organization admin role required");
    }

    const hits: FreeTextHit[] = [];
    for (const game of await this.events.listGames()) {
      if (hits.length >= MAX_SEARCH_RESULTS) break;
      const organizationId = await this.access.getGameOrganization(game.id);
      if (organizationId === null || !organizationIds.has(organizationId)) continue;

      const [events, redactions] = await Promise.all([
        this.events.listEvents(game.id, 0),
        this.events.listRedactions(game.id),
      ]);
      const redacted = new Set(
        redactions.map((record) => `${record.eventId}\u0000${record.fieldPath}`),
      );

      for (const event of events) {
        for (const field of freeTextFields(event.type)) {
          if (redacted.has(`${event.id}\u0000${field}`)) continue;
          for (const value of readFreeText(event, field)) {
            const index = value.toLowerCase().indexOf(needle);
            if (index < 0) continue;
            hits.push({
              gameId: game.id,
              eventId: event.id,
              seq: event.seq,
              type: event.type,
              field,
              snippet: snippet(value, index),
            });
            if (hits.length >= MAX_SEARCH_RESULTS) break;
          }
          if (hits.length >= MAX_SEARCH_RESULTS) break;
        }
        if (hits.length >= MAX_SEARCH_RESULTS) break;
      }
    }
    return hits;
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
