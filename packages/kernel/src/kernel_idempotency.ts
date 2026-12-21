// Typed idempotency-response read/parse/write wrappers around the raw
// canonical row helpers. The raw stored body is always parsed with the
// fixed `stored idempotency body` validation prefix.
import type Database from "better-sqlite3";
import { readIdempotencyRow, writeIdempotencyRow } from "./canonical.js";
import { KernelStorageError, RepositoryValidationError } from "./errors.js";

export interface StoredIdempotencyRecord {
  scope: string;
  key: string;
  requestHash: string;
  responseStatus: number;
  responseBody: unknown;
  createdAt: number;
}

function parseOrValidation<T>(fn: () => T, what: string): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof KernelStorageError) {
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new RepositoryValidationError(`${what}: ${message}`, {
      cause: error,
    });
  }
}

export function readStoredIdempotency(
  db: Database.Database,
  scope: string,
  key: string,
): StoredIdempotencyRecord | null {
  const row = readIdempotencyRow(db, scope, key);
  if (row === null) return null;
  return {
    scope: row.scope,
    key: row.key,
    requestHash: row.requestHash,
    responseStatus: row.responseStatus,
    responseBody: parseOrValidation(
      () => JSON.parse(row.responseBody),
      "stored idempotency body",
    ),
    createdAt: row.createdAt,
  };
}

export function writeStoredIdempotency(
  db: Database.Database,
  scope: string,
  key: string,
  hash: string,
  status: number,
  body: unknown,
  now: number,
): void {
  writeIdempotencyRow(db, scope, key, hash, status, JSON.stringify(body), now);
}
