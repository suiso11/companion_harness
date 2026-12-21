// Guarded atomic run-event allocation shared by repository and boundary
// modules. Callers own the enclosing transaction; a stale expected sequence
// (or concurrent bump) fails with the fixed conflict error.
import {
  type LatestRunEventType,
  LatestRunEventTypeSchema,
  type M0RunEventType,
  parseRunEventPayload,
  RUN_EVENT_SCHEMA_VERSION,
} from "@companion/contracts";
import type Database from "better-sqlite3";
import { KernelStorageError, RepositoryValidationError } from "./errors.js";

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

export type RunEventAppender = (
  db: Database.Database,
  runId: string,
  expectedPrevSeq: number,
  type: M0RunEventType | LatestRunEventType,
  payload: unknown,
  now: number,
) => number;

export const appendEventInTx: RunEventAppender = function appendEventInTx(
  db: Database.Database,
  runId: string,
  expectedPrevSeq: number,
  type: M0RunEventType | LatestRunEventType,
  payload: unknown,
  now: number,
): number {
  // Latest (M1) registry: exact M0 nine plus `reference.presented`.
  // M0 callers keep passing M0 types unchanged; they validate here too.
  const validType = parseOrValidation(
    () => LatestRunEventTypeSchema.parse(type),
    "run event type",
  );
  const validPayload = parseOrValidation(
    () => parseRunEventPayload(validType, payload),
    `run event payload for ${validType}`,
  );
  const next = expectedPrevSeq + 1;
  // Guarded atomic increment: caller cannot assign an arbitrary next seq.
  // The UPDATE + INSERT commit in the caller's transaction; a stale
  // expectedPrevSeq (or a concurrent bump) rolls the whole transition back.
  const moved = db
    .prepare("UPDATE runs SET event_seq = ? WHERE id = ? AND event_seq = ?")
    .run(next, runId, expectedPrevSeq);
  if (moved.changes !== 1) {
    throw new KernelStorageError(
      "kernel_concurrent_conflict",
      "concurrent event append conflict; retry the transition",
    );
  }
  db.prepare(
    "INSERT INTO run_events (run_id, seq, schema_version, type, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(
    runId,
    next,
    RUN_EVENT_SCHEMA_VERSION,
    validType,
    JSON.stringify(validPayload),
    now,
  );
  return next;
};
