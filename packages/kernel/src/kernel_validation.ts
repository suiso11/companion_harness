// Shared kernel boundary validation and code-point bound helpers. Kept
// dependency-light (canonical + errors only) so every kernel module can
// import it without creating an import cycle.

import { countCodePoints } from "@companion/contracts";
import { isUuidV4 } from "./canonical.js";
import { RepositoryValidationError } from "./errors.js";

/** Validate a UUID v4 id or throw the standard validation error. */
export function requireUuidV4(value: unknown, what: string): string {
  if (!isUuidV4(value)) {
    throw new RepositoryValidationError(`${what} must be a UUID v4`);
  }
  return value;
}

/** Validate and lowercase an Idempotency-Key (UUID v4). */
export function requireIdempotencyKey(value: unknown): string {
  if (!isUuidV4(value)) {
    throw new RepositoryValidationError("Idempotency-Key must be a UUID v4");
  }
  // Canonical form: lowercase. isUuidV4 accepts mixed case, so without this
  // the same logical key in different cases would store/lookup distinct rows.
  return value.toLowerCase();
}

/** Predicate for Zod refinements: at most `maxCp` Unicode code points. */
export function codePointsMax(maxCp: number): (value: string) => boolean {
  return (value: string): boolean => countCodePoints(value) <= maxCp;
}

/** Truncate to at most `maxCp` Unicode code points. */
export function truncateCodePoints(text: string, maxCp: number): string {
  const points = Array.from(text);
  return points.length <= maxCp ? text : points.slice(0, maxCp).join("");
}

/** Truncate to `maxCp` code points with an explicit truncation flag. */
export function snippetOf(
  text: string,
  maxCp: number,
): { snippet: string; truncated: boolean } {
  const points = Array.from(text);
  if (points.length <= maxCp) {
    return { snippet: text, truncated: false };
  }
  return { snippet: points.slice(0, maxCp).join(""), truncated: true };
}
