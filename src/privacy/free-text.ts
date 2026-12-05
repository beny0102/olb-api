import type { Event } from "@olb/contract/types";
import { REDACTED_TEXT } from "./constants.js";
import { maskUnknownEventFields } from "./event-schema.js";

export { REDACTED_TEXT } from "./constants.js";

/**
 * Fields that may carry person-level free text, keyed by event type. Paths are
 * prefixed with the event type and use `[]` for arrays, so a stored redaction
 * reads as `note.text` or `game.start.umpires[].name`.
 */
export const FREE_TEXT_FIELDS: Readonly<Record<string, readonly string[]>> = {
  note: ["note.text", "note.tags"],
  "ball_in_play": ["ball_in_play.description", "ball_in_play.raw"],
  amendment: ["amendment.note"],
  discrepancy: ["discrepancy.resolution"],
  interference: ["interference.description"],
  ejection: ["ejection.reason"],
  "game.suspend": ["game.suspend.reason"],
  "game.start": ["game.start.umpires[].name"],
};

export function freeTextFields(type: string): readonly string[] {
  return FREE_TEXT_FIELDS[type] ?? [];
}

export function isRedactableField(type: string, fieldPath: string): boolean {
  return freeTextFields(type).includes(fieldPath);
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
export function projectEvent(event: Event, options: ProjectionOptions): Event {
  if (!options.maskAll && (options.redactedFields?.size ?? 0) === 0) {
    return event;
  }

  const projected = structuredClone(event) as unknown as Record<string, unknown>;
  if (options.maskAll) {
    maskUnknownEventFields(projected as unknown as Event);
    const actor = projected.actor;
    if (typeof actor === "object" && actor !== null) {
      (actor as Record<string, unknown>).id = REDACTED_TEXT;
    }
  }
  const explicit = options.redactedFields ?? new Set<string>();
  for (const fieldPath of freeTextFields(event.type)) {
    if (!options.maskAll && !explicit.has(fieldPath)) continue;
    applyRedaction(projected, fieldPath, event.type);
  }
  return projected as unknown as Event;
}

/** Reads every value of a free-text path; arrays yield one value per item. */
export function readFreeText(event: Event, fieldPath: string): string[] {
  const relative = fieldPath.slice(event.type.length + 1);
  const tokens = tokenize(relative);
  const values: string[] = [];
  collectValues(event as unknown, ["payload", ...tokens], values);
  return values;
}

function applyRedaction(
  event: Record<string, unknown>,
  fieldPath: string,
  type: string,
): void {
  const relative = fieldPath.slice(type.length + 1);
  walk(event, ["payload", ...tokenize(relative)]);
}

function tokenize(relative: string): string[] {
  const tokens: string[] = [];
  for (const segment of relative.split(".")) {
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
