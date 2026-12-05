import { PRIVATE_FIELDS, type KnownEventType } from "@olb/contract";
import type { StoredEvent } from "@olb/contract/domain";
import { REDACTED_TEXT } from "./constants.js";
import { maskUnknownEventFields } from "./event-schema.js";

export { REDACTED_TEXT } from "./constants.js";

/** The envelope path every event type carries. */
const ACTOR_FIELD = "actor.id";

/**
 * Contract paths that may carry person-level free text for one event type,
 * relative to the event. Derived from the contract's generated
 * `PRIVATE_FIELDS`; an unknown event type still exposes `actor.id`.
 */
function contractFields(type: string): readonly string[] {
  if (Object.prototype.hasOwnProperty.call(PRIVATE_FIELDS, type)) {
    return PRIVATE_FIELDS[type as KnownEventType] ?? [ACTOR_FIELD];
  }
  return [ACTOR_FIELD];
}

/**
 * The public field paths of an event type, in the API's existing format:
 * `<type>.<contract path without the payload prefix>`. A stored redaction
 * therefore reads as `note.text` or `game.start.umpires[].name`, and the
 * envelope path as `note.actor.id`. Legacy redaction rows keep working; no
 * data migration is needed.
 */
export function freeTextFields(type: string): readonly string[] {
  return contractFields(type).map((path) =>
    path.startsWith("payload.")
      ? `${type}.${path.slice("payload.".length)}`
      : `${type}.${path}`,
  );
}

/** Maps an API field path back to its path in the contract's event. */
function contractPath(type: string, fieldPath: string): string | null {
  const prefix = `${type}.`;
  if (!fieldPath.startsWith(prefix)) return null;
  const relative = fieldPath.slice(prefix.length);
  if (relative === ACTOR_FIELD) return ACTOR_FIELD;
  if (relative.length === 0) return null;
  return `payload.${relative}`;
}

export function isRedactableField(type: string, fieldPath: string): boolean {
  const path = contractPath(type, fieldPath);
  return path !== null && contractFields(type).includes(path);
}

export interface ProjectionOptions {
  /** Replace every free-text field of the event, not only explicit redactions. */
  maskAll: boolean;
  /** Explicit redactions stored for this event. */
  redactedFields?: ReadonlySet<string>;
}

/**
 * Returns a redacted copy of an event. The stored event is never mutated and
 * the result still parses against the contract: strings become
 * `REDACTED_TEXT` and arrays become `[]`.
 */
export function projectEvent(event: StoredEvent, options: ProjectionOptions): StoredEvent {
  if (!options.maskAll && (options.redactedFields?.size ?? 0) === 0) {
    return event;
  }

  const projected = structuredClone(event) as unknown as Record<string, unknown>;
  if (options.maskAll) {
    maskUnknownEventFields(projected as unknown as StoredEvent);
  }
  const explicit = options.redactedFields ?? new Set<string>();
  for (const fieldPath of freeTextFields(event.type)) {
    if (!options.maskAll && !explicit.has(fieldPath)) continue;
    const path = contractPath(event.type, fieldPath);
    if (path !== null) walk(projected, tokenize(path));
  }
  return projected as unknown as StoredEvent;
}

/**
 * Returns a copy with the given free-text fields replaced by `[redacted]`.
 * Used by the operator purge; the stored event is never mutated in place.
 * Unknown field paths are ignored, matching the read-time projection.
 */
export function redactEventFields(
  event: StoredEvent,
  fieldPaths: readonly string[],
): StoredEvent {
  const projected = structuredClone(event) as unknown as Record<string, unknown>;
  for (const fieldPath of fieldPaths) {
    if (!isRedactableField(event.type, fieldPath)) continue;
    const path = contractPath(event.type, fieldPath);
    if (path !== null) walk(projected, tokenize(path));
  }
  return projected as unknown as StoredEvent;
}

/** Reads every value of a free-text path; arrays yield one value per item. */
export function readFreeText(event: StoredEvent, fieldPath: string): string[] {
  const path = contractPath(event.type, fieldPath);
  if (path === null) return [];
  const values: string[] = [];
  collectValues(event as unknown, tokenize(path), values);
  return values;
}

function tokenize(path: string): string[] {
  const tokens: string[] = [];
  for (const segment of path.split(".")) {
    if (segment.endsWith("[]")) {
      tokens.push(segment.slice(0, -2), "*");
    } else {
      tokens.push(segment);
    }
  }
  return tokens;
}

function walk(node: unknown, tokens: readonly string[]): void {
  if (node === null || typeof node !== "object") return;
  const [head, ...rest] = tokens;
  if (head === undefined) return;

  if (head === "*") {
    if (!Array.isArray(node)) return;
    for (const item of node) walk(item, rest);
    return;
  }

  const record = node as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(record, head)) return;

  if (rest.length === 0) {
    const value = record[head];
    if (typeof value === "string") record[head] = REDACTED_TEXT;
    else if (Array.isArray(value)) record[head] = [];
    return;
  }
  walk(record[head], rest);
}

function collectValues(node: unknown, tokens: readonly string[], values: string[]): void {
  const [head, ...rest] = tokens;
  if (head === undefined) {
    if (typeof node === "string") values.push(node);
    else if (Array.isArray(node)) {
      for (const item of node) {
        if (typeof item === "string") values.push(item);
      }
    }
    return;
  }
  if (node === null || typeof node !== "object") return;
  if (head === "*") {
    if (!Array.isArray(node)) return;
    for (const item of node) collectValues(item, rest, values);
    return;
  }
  const record = node as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(record, head)) return;
  collectValues(record[head], rest, values);
}
