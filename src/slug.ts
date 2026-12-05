import { apiError } from "./errors/api-error.js";

/** Lowercase kebab-case, the same shape used by bundle organization slugs. */
export const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function isSlug(value: string): boolean {
  return SLUG_PATTERN.test(value);
}

export function assertSlug(value: string, label: string): string {
  if (!isSlug(value)) {
    throw apiError(400, "invalid_slug", `${label} must be a lowercase kebab-case slug`);
  }
  return value;
}
