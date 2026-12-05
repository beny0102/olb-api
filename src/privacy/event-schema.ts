import type { StoredEvent } from "@olb/contract/domain";
import eventSchemaJson from "@olb/contract/schema/event.schema.json" with { type: "json" };
import commonSchemaJson from "@olb/contract/schema/common.schema.json" with { type: "json" };
import { REDACTED_TEXT } from "./constants.js";

type JsonObject = Record<string, unknown>;

interface SchemaShape {
  /** Known object properties; null when the schema does not describe an object. */
  children: Map<string, SchemaShape> | null;
  /** Known item shape for an array; null when the schema does not describe one. */
  items: SchemaShape | null;
  /** The schema has no shape of its own, so every descendant is unknown. */
  opaque: boolean;
}

const EVENT_SCHEMA = eventSchemaJson as JsonObject;
const COMMON_SCHEMA = commonSchemaJson as JsonObject;
const EVENT_DEFS = (EVENT_SCHEMA.$defs ?? {}) as JsonObject;
const COMMON_DEFS = (COMMON_SCHEMA.$defs ?? {}) as JsonObject;

const OPAQUE: SchemaShape = { children: null, items: null, opaque: true };
const shapeCache = new Map<string, unknown>();

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveRef(ref: string, seen: ReadonlySet<string>): SchemaShape {
  if (seen.has(ref)) return OPAQUE;
  const prefix = "urn:olb:v1:common#/$defs/";
  const localPrefix = "#/$defs/";
  let definition: unknown;
  if (ref.startsWith(localPrefix)) {
    definition = EVENT_DEFS[ref.slice(localPrefix.length)];
  } else if (ref.startsWith(prefix)) {
    definition = COMMON_DEFS[ref.slice(prefix.length)];
  }
  if (definition === undefined) return OPAQUE;
  return shapeFor(definition, new Set(seen).add(ref));
}

function mergeShapes(shapes: readonly SchemaShape[]): SchemaShape {
  const children = new Map<string, SchemaShape>();
  let items: SchemaShape | null = null;
  let opaque = true;

  for (const shape of shapes) {
    if (!shape.opaque) opaque = false;
    if (shape.children) {
      for (const [key, child] of shape.children) {
        const previous = children.get(key);
        children.set(key, previous ? mergeShapes([previous, child]) : child);
      }
    }
    if (shape.items) {
      items = items ? mergeShapes([items, shape.items]) : shape.items;
    }
  }

  return {
    children: children.size > 0 ? children : null,
    items,
    opaque: opaque && children.size === 0 && items === null,
  };
}

function shapeFor(schema: unknown, seen: ReadonlySet<string>): SchemaShape {
  if (!isObject(schema)) return OPAQUE;

  if (typeof schema.$ref === "string") {
    return resolveRef(schema.$ref, seen);
  }

  for (const combinator of ["allOf", "anyOf", "oneOf"] as const) {
    const branches = schema[combinator];
    if (Array.isArray(branches)) {
      return mergeShapes(branches.map((branch) => shapeFor(branch, seen)));
    }
  }

  if (schema.type === "array" || schema.items !== undefined) {
    return {
      children: null,
      items: schema.items === undefined ? OPAQUE : shapeFor(schema.items, seen),
      opaque: schema.items === undefined,
    };
  }

  if (schema.type === "object" || isObject(schema.properties)) {
    const properties = isObject(schema.properties) ? schema.properties : {};
    const children = new Map<string, SchemaShape>();
    for (const [key, value] of Object.entries(properties)) {
      children.set(key, shapeFor(value, seen));
    }
    return { children, items: null, opaque: false };
  }

  return { children: null, items: null, opaque: false };
}

function cachedShape<T>(key: string, build: () => T): T {
  const hit = shapeCache.get(key);
  if (hit !== undefined) return hit as T;
  const shape = build();
  shapeCache.set(key, shape);
  return shape;
}

function branchFor(type: string): JsonObject | null {
  const branches = EVENT_SCHEMA.oneOf;
  if (!Array.isArray(branches)) return null;
  for (const branch of branches) {
    if (!isObject(branch)) continue;
    const parts = Array.isArray(branch.allOf) ? branch.allOf : [branch];
    for (const part of parts) {
      if (!isObject(part) || !isObject(part.properties)) continue;
      const typeSchema = part.properties.type;
      if (isObject(typeSchema) && typeSchema.const === type) {
        return branch;
      }
    }
  }
  return null;
}

function envelopeShape(): SchemaShape {
  return cachedShape("envelope", () => {
    const definition = EVENT_DEFS.Envelope;
    return definition === undefined ? OPAQUE : shapeFor(definition, new Set());
  });
}

export interface EventMaskShapes {
  root: SchemaShape;
  payload: SchemaShape;
}

export function eventMaskShapes(type: string): EventMaskShapes {
  return cachedShape(`event:${type}`, () => {
    const branch = branchFor(type);
    if (!branch) {
      return { root: envelopeShape(), payload: OPAQUE };
    }
    const root = mergeShapes([envelopeShape(), shapeFor(branch, new Set())]);
    return { root, payload: root.children?.get("payload") ?? OPAQUE };
  });
}

/**
 * Masks every string in an event field that the contract does not declare.
 * Numbers, booleans, nulls and keys are preserved; an unknown array of strings
 * becomes an empty array. Known fields are left alone for the caller to handle.
 */
export function maskUnknownEventFields(event: StoredEvent): void {
  const shapes = eventMaskShapes(event.type);
  const record = event as unknown as JsonObject;
  // `type` is the discriminator that selects the branch; an unknown type has
  // no branch, and masking it would erase the only identity of the event.
  maskUnknownProperties(record, shapes.root, new Set(["payload", "type"]));
  if (isObject(record.payload)) {
    maskUnknownProperties(record.payload, shapes.payload);
  }
}

function maskUnknownProperties(
  record: JsonObject,
  shape: SchemaShape,
  skip: ReadonlySet<string> = new Set(),
): void {
  for (const [key, value] of Object.entries(record)) {
    if (skip.has(key)) continue;
    const child = shape.children?.get(key);
    if (!child || child.opaque) {
      record[key] = redactUnknown(value);
      continue;
    }
    record[key] = projectKnown(value, child);
  }
}

function projectKnown(value: unknown, shape: SchemaShape): unknown {
  if (shape.opaque) return redactUnknown(value);
  if (Array.isArray(value)) {
    if (shape.items === null) return redactUnknown(value);
    return value.map((item) => projectKnown(item, shape.items!));
  }
  if (isObject(value) && shape.children) {
    maskUnknownProperties(value, shape);
    return value;
  }
  return value;
}

function redactUnknown(value: unknown): unknown {
  if (typeof value === "string") return REDACTED_TEXT;
  if (Array.isArray(value)) {
    if (value.every((item) => typeof item === "string")) return [];
    return value.map(redactUnknown);
  }
  if (isObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      value[key] = redactUnknown(child);
    }
    return value;
  }
  return value;
}
