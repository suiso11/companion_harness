/**
 * Boring calendar time primitives shared by the input mapper and the event
 * normalizer. No I/O, no clock, no locale/timezone reconstruction.
 *
 * Explicit-offset RFC3339 timestamps are the only accepted timed form
 * (timezone-naive strings are rejected here, never resolved against a host or
 * frozen zone). All-day DATE values stay DATE strings. Calendar-component
 * validation is explicit (leap years, month lengths, hour/minute/second
 * bounds, offset bounds) and does NOT rely on `Date.parse` permissiveness.
 */

import { daysInStrictMonth, strictUtcMs } from "@companion/contracts";

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * IANA shape copied from the existing server/contracts convention
 * (`UTC` or `Area/Location`), NOT a dependency on the server package.
 * Numeric/offset-only identifiers (e.g. `+09:00`) are rejected by shape.
 */
const IANA_SHAPE = /^(UTC|[A-Za-z_][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)+)$/;

export { daysInStrictMonth as daysInMonth };

/** Real all-day DATE (YYYY-MM-DD) to midnight UTC ms, or undefined. */
export function parseDateOnly(value: string): number | undefined {
  const m = DATE_ONLY.exec(value);
  if (m === null) return undefined;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12) return undefined;
  if (day < 1 || day > daysInStrictMonth(year, month)) return undefined;
  return strictUtcMs(year, month, day, 0, 0, 0, 0);
}

/**
 * Explicit-offset RFC3339 instants (timed seconds/minute forms) are parsed
 * by the SHARED strict contract (`parseStrictCalendarInstantMs` /
 * `isStrictCalendarInstant` in `@companion/contracts`): whole seconds and
 * millisecond-expressible fractions accept, genuine sub-millisecond
 * precision rejects (never silently truncated), impossible calendar values,
 * all-day/naive/missing-offset strings and overlong strings fail closed.
 * This module keeps only the calendar-time helpers that are NOT instants.
 */

/** Canonical UTC ISO representation of a validated instant. */
export function canonicalUtcIso(epochMs: number): string {
  return new Date(epochMs).toISOString();
}

/**
 * True when `value` is an IANA-shaped name AND a real `Intl` membership.
 * `UTC` is accepted by shape; numeric/offset identifiers are not.
 */
export function isIanaTimeZone(value: string): boolean {
  if (value.length === 0 || value.length > 128) return false;
  if (!IANA_SHAPE.test(value)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}
