// Canonical JSON + domain-separated request hashing (M0 §9 blocker 7.7).
//
// - Canonical form: object keys sorted recursively (UTF-16 code-unit order
//   via direct string comparison), array order preserved, no whitespace.
// - `undefined` values and function/symbol values are dropped from objects
//   (matching JSON.stringify object semantics); a top-level `undefined`
//   behaves like JSON.stringify and yields `undefined`.
// - Request hash input: "<operation>:<schemaVersion>:<canonicalPayload>"
//   (operation/version domain separation), SHA-256 hex.

import { createHash, randomUUID } from "node:crypto";
import type Database from "better-sqlite3";

type JsonObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function canonicalize(value: unknown): unknown {
  if (value === null) {
    return null;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => canonicalize(entry));
  }
  if (isPlainObject(value)) {
    // Null-prototype sink: assigning `sorted["__proto__"] = ...` on a
    // plain `{}` would invoke the Object.prototype setter (mutating the
    // prototype and dropping the key). defineProperty preserves an own
    // enumerable `__proto__` key without side effects.
    const sorted: JsonObject = Object.create(null);
    for (const key of Object.keys(value).sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    )) {
      const entry = (value as JsonObject)[key];
      if (
        entry === undefined ||
        typeof entry === "function" ||
        typeof entry === "symbol"
      ) {
        continue;
      }
      Object.defineProperty(sorted, key, {
        value: canonicalize(entry),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return sorted;
  }
  return value;
}

/**
 * Canonical JSON string for hashing/comparison.
 * Returns `undefined` only when the top-level value is `undefined`
 * (mirroring JSON.stringify).
 */
export function canonicalJson(value: unknown): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  return JSON.stringify(canonicalize(value));
}

/** Canonical JSON that rejects top-level `undefined`. */
export function canonicalJsonString(value: unknown): string {
  const text = canonicalJson(value);
  if (text === undefined) {
    throw new TypeError("cannot canonicalize undefined");
  }
  return text;
}

/** SHA-256 hex digest of a UTF-8 string. */
export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Domain-separated request hash: SHA-256 hex of
 * `<operation>:<schemaVersion>:<canonicalPayload>`.
 */
export function requestHash(
  operation: string,
  schemaVersion: number,
  payload: unknown,
): string {
  if (operation.length === 0) {
    throw new TypeError("operation must not be empty");
  }
  if (!Number.isInteger(schemaVersion) || schemaVersion < 1) {
    throw new TypeError("schemaVersion must be an integer >= 1");
  }
  return sha256Hex(
    `${operation}:${schemaVersion}:${canonicalJsonString(payload)}`,
  );
}

/** Operation ids + schema versions used for idempotency hashing. */
export const IDEMPOTENCY_OPERATIONS = {
  createSession: { operation: "create_session", schemaVersion: 1 },
  postMessage: { operation: "post_message", schemaVersion: 1 },
  postRetry: { operation: "post_retry", schemaVersion: 1 },
  approveProposal: { operation: "approve_proposal", schemaVersion: 1 },
  createPurpose: { operation: "autonomy_create_purpose", schemaVersion: 1 },
  correctPurpose: { operation: "autonomy_correct_purpose", schemaVersion: 2 },
  revokePurpose: { operation: "autonomy_revoke_purpose", schemaVersion: 1 },
  achievePurpose: { operation: "autonomy_achieve_purpose", schemaVersion: 1 },
  confirmPurpose: { operation: "autonomy_confirm_purpose", schemaVersion: 1 },
  createTask: { operation: "autonomy_create_task", schemaVersion: 1 },
  startTask: { operation: "autonomy_start_task", schemaVersion: 1 },
  holdTask: { operation: "autonomy_hold_task", schemaVersion: 1 },
  resumeTask: { operation: "autonomy_resume_task", schemaVersion: 1 },
  completeTask: { operation: "autonomy_complete_task", schemaVersion: 1 },
  cancelTask: { operation: "autonomy_cancel_task", schemaVersion: 1 },
  setAutonomyControl: { operation: "autonomy_set_control", schemaVersion: 1 },
  recordPurposeConflict: {
    operation: "autonomy_record_conflict",
    schemaVersion: 1,
  },
  requestShadowDeliberation: {
    operation: "shadow_request_deliberation",
    schemaVersion: 1,
  },
  stageTrial: { operation: "trial_stage", schemaVersion: 1 },
  approveTrial: { operation: "trial_approve", schemaVersion: 1 },
  claimTrial: { operation: "trial_claim", schemaVersion: 1 },
  stageConversationProposal: {
    operation: "conv_proposal_stage",
    schemaVersion: 1,
  },
  acceptConversationProposal: {
    operation: "conv_proposal_accept",
    schemaVersion: 1,
  },
  rejectConversationProposal: {
    operation: "conv_proposal_reject",
    schemaVersion: 1,
  },
  createLearningHypothesis: {
    operation: "learning_create_hypothesis",
    schemaVersion: 1,
  },
  proposeLearningHypothesis: {
    operation: "learning_propose_hypothesis",
    schemaVersion: 1,
  },
  transitionLearningHypothesis: {
    operation: "learning_transition_hypothesis",
    schemaVersion: 1,
  },
  decideLearningHypothesis: {
    operation: "learning_decide_hypothesis",
    schemaVersion: 1,
  },
  attachLearningEvidence: {
    operation: "learning_attach_evidence",
    schemaVersion: 1,
  },
  createHandoff: { operation: "handoff_create", schemaVersion: 1 },
  dispatchHandoff: { operation: "handoff_dispatch", schemaVersion: 1 },
  reportHandoff: { operation: "handoff_report", schemaVersion: 1 },
  verifyHandoff: { operation: "handoff_verify", schemaVersion: 1 },
  failHandoff: { operation: "handoff_fail", schemaVersion: 1 },
  cancelHandoff: { operation: "handoff_cancel", schemaVersion: 1 },
  abnormalExitHandoff: { operation: "handoff_abnormal_exit", schemaVersion: 1 },
  recordHandoffAttempt: {
    operation: "handoff_record_attempt",
    schemaVersion: 1,
  },
  reaffirmHandoff: { operation: "handoff_reaffirm", schemaVersion: 1 },
  ackNotification: { operation: "notification_ack", schemaVersion: 1 },
} as const;

/** Shared BEGIN IMMEDIATE transaction helper (autonomy + trial + shadow leaf). */
export function withImmediateTx<T>(db: Database.Database, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Best effort: the original error carries the failure.
    }
    throw error;
  }
}

/** Raw idempotency-cache row read (callers parse/validate the body). */
export function readIdempotencyRow(
  db: Database.Database,
  scope: string,
  key: string,
): {
  scope: string;
  key: string;
  requestHash: string;
  responseStatus: number;
  responseBody: string;
  createdAt: number;
} | null {
  const row = db
    .prepare(
      "SELECT scope, key, request_hash, response_status, response_body, created_at FROM api_idempotency WHERE scope = ? AND key = ?",
    )
    .get(scope, key) as
    | {
        scope: string;
        key: string;
        request_hash: string;
        response_status: number;
        response_body: string;
        created_at: number;
      }
    | undefined;
  if (row === undefined) return null;
  return {
    scope: row.scope,
    key: row.key,
    requestHash: row.request_hash,
    responseStatus: row.response_status,
    responseBody: row.response_body,
    createdAt: row.created_at,
  };
}

/** Raw idempotency-cache row write (body must already be a JSON string). */
export function writeIdempotencyRow(
  db: Database.Database,
  scope: string,
  key: string,
  hash: string,
  status: number,
  bodyJson: string,
  now: number,
): void {
  db.prepare(
    "INSERT INTO api_idempotency (scope, key, request_hash, response_status, response_body, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(scope, key, hash, status, bodyJson, now);
}

/** Generate a new UUID v4 harness id. */
export function generateId(): string {
  return randomUUID();
}

const UUID_V4_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** True when `value` is a UUID whose version nibble is 4. */
export function isUuidV4(value: unknown): value is string {
  return typeof value === "string" && UUID_V4_RE.test(value);
}

/** Decode the version nibble of a UUID string, or null when malformed. */
export function uuidVersion(value: string): number | null {
  const match =
    /^[0-9a-f]{8}-[0-9a-f]{4}-([0-9a-f])[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/i.exec(
      value,
    );
  if (match?.[1] === undefined) {
    return null;
  }
  return Number.parseInt(match[1] as string, 16);
}

/** Throw when `value` is not a UUID v4. Returns the value for chaining. */
export function assertUuidV4(value: unknown, what = "id"): string {
  if (!isUuidV4(value)) {
    throw new TypeError(`${what} must be a UUID v4`);
  }
  return value as string;
}
