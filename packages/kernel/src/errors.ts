// Kernel storage error taxonomy. All errors thrown by connection,
// backup, and migration helpers extend KernelStorageError so callers can
// narrow storage failures without matching on message text.

export class KernelStorageError extends Error {
  readonly code: string;

  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = this.constructor.name;
    this.code = code;
  }
}

/** PRAGMA application/verification failed on the single connection. */
export class PragmasError extends KernelStorageError {
  constructor(message: string, options?: ErrorOptions) {
    super("kernel_pragmas_invalid", message, options);
  }
}

/** PRAGMA quick_check reported corruption or could not run. */
export class QuickCheckError extends KernelStorageError {
  readonly details: readonly string[];

  constructor(details: readonly string[]) {
    // Keep raw native output out of the outward message; details stay
    // available programmatically on the field.
    super("kernel_quick_check_failed", "quick_check failed");
    this.details = details;
  }
}

/** Backup (.partial -> quick_check -> atomic rename) failed. */
export class BackupError extends KernelStorageError {
  constructor(message: string, options?: ErrorOptions) {
    super("kernel_backup_failed", message, options);
  }
}

/** Database schema/user_version is newer than the bundled migrations. */
export class NewerDatabaseError extends KernelStorageError {
  readonly currentVersion: number;
  readonly bundledVersion: number;

  constructor(currentVersion: number, bundledVersion: number) {
    super(
      "kernel_database_newer_than_bundle",
      `database schema version ${currentVersion} exceeds bundled version ${bundledVersion}; refusing to migrate or open for writes`,
    );
    this.currentVersion = currentVersion;
    this.bundledVersion = bundledVersion;
  }
}

/** An upgrade was requested but no migration SQL covers the gap. */
export class MigrationMissingError extends KernelStorageError {
  readonly fromVersion: number;
  readonly toVersion: number;

  constructor(fromVersion: number, toVersion: number) {
    super(
      "kernel_migration_missing",
      `no committed migration covers schema version ${fromVersion} -> ${toVersion}`,
    );
    this.fromVersion = fromVersion;
    this.toVersion = toVersion;
  }
}

/** Applying committed migration SQL failed. The pre-upgrade backup is kept. */
export class MigrationFailedError extends KernelStorageError {
  constructor(message: string, options?: ErrorOptions) {
    super("kernel_migration_failed", message, options);
  }
}

/** An upgrade needs a backup but no backup directory was provided. */
export class BackupRequiredError extends KernelStorageError {
  constructor() {
    super(
      "kernel_backup_required",
      "a pre-upgrade backup is required before migration but no backup directory was provided",
    );
  }
}

/* ------------------------------------------------------------------ */
/* Repository / domain errors (M0 §9 blockers 2-4, §12.3).             */
/*                                                                     */
/* Only raw-code-free, fixed lowercase API codes are exposed. No raw   */
/* error text, message bodies, or paths are ever persisted.            */
/* ------------------------------------------------------------------ */

/** Request failed Zod/contract validation (HTTP 400 `validation_error`). */
export class RepositoryValidationError extends KernelStorageError {
  readonly details: string;

  constructor(message: string, options?: ErrorOptions) {
    super("validation_error", message, options);
    this.details = message;
  }
}

/** Dedicated stage-time rejection against the frozen operator profile. */
export type TrialStageErrorCode =
  | "trial_path_outside_profile"
  | "trial_external_consent_unavailable"
  | "purpose_not_confirmed";

/** Frozen-profile stage rejection; extends RepositoryValidationError so
 * existing callers still narrow it, but carries a dedicated safe API code. */
export class TrialStageError extends RepositoryValidationError {
  override readonly code: TrialStageErrorCode;

  constructor(code: TrialStageErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** Session / turn / run (or scoped ownership) not found (404 `not_found`). */
export class RepositoryNotFoundError extends KernelStorageError {
  constructor(message: string, options?: ErrorOptions) {
    super("not_found", message, options);
  }
}

/** Same idempotency key reused with a different request (409). */
export class IdempotencyConflictError extends KernelStorageError {
  readonly scope: string;

  constructor(
    scope: string,
    message = "idempotency key already used for a different request",
  ) {
    super("idempotency_key_reused", `${message} (scope ${scope})`);
    this.scope = scope;
  }
}

/** Session already holds an active run (409 `session_busy`). */
export class SessionBusyError extends KernelStorageError {
  readonly sessionId: string;

  constructor(sessionId: string) {
    super("session_busy", `session ${sessionId} already has an active run`);
    this.sessionId = sessionId;
  }
}

/** Pending-message queue for a session is full (409 `pending_queue_full`). */
export class PendingQueueFullError extends KernelStorageError {
  readonly sessionId: string;

  constructor(sessionId: string) {
    super(
      "pending_queue_full",
      `session ${sessionId} pending message queue is full`,
    );
    this.sessionId = sessionId;
  }
}

/* ------------------------------------------------------------------ */
/* M1 reference errors (§14.8, fixed lowercase codes).                  */
/*                                                                     */
/* Transport status mapping (404 / 409 / 400) is a server concern;      */
/* kernel exposes the closed M1 vocabulary from contracts               */
/* (`reference_not_found` / `reference_version_conflict` /              */
/* `invalid_reference`) as typed errors.                                */
/* ------------------------------------------------------------------ */

/** Unknown reference/set id in this session (404 `reference_not_found`). */
export class ReferenceNotFoundError extends KernelStorageError {
  constructor(message: string, options?: ErrorOptions) {
    super("reference_not_found", message, options);
  }
}

/** CAS version mismatch on reference-context PUT (409). */
export class ReferenceVersionConflictError extends KernelStorageError {
  readonly expectedVersion: number;
  readonly currentVersion: number;

  constructor(expectedVersion: number, currentVersion: number) {
    super(
      "reference_version_conflict",
      `reference context version conflict: expected ${expectedVersion}, current ${currentVersion}`,
    );
    this.expectedVersion = expectedVersion;
    this.currentVersion = currentVersion;
  }
}

/** Context items fail membership/duplication rules (400). */
export class InvalidReferenceError extends KernelStorageError {
  constructor(message: string, options?: ErrorOptions) {
    super("invalid_reference", message, options);
  }
}

/**
 * Expanded link graph exceeds the agreed 256KiB per-call budget
 * (fixed code `output_too_large`, never truncation/partial persistence).
 * Thrown by ReferenceManager preflight before any normalization copy or
 * DB transaction; M1 tool adapters map it (and the connector's
 * `output_too_large`) to `ToolError("output_too_large")` with no raw
 * args/errors/paths in outputs or audit.
 */
export class LinkGraphTooLargeError extends KernelStorageError {
  constructor(
    message = "expanded link graph exceeds 256KiB per-call budget",
    options?: ErrorOptions,
  ) {
    super("output_too_large", message, options);
  }
}

/**
 * Required reference-context row is missing (M1 invariant violation).
 * Fresh sessions gain the row in `createSession`; pre-M1 sessions gain it
 * via the 0002 backfill. A missing row is corrupt DB state, never healed
 * on a stored-only read: fail closed with this fixed safe code.
 */
export class DatabaseStateInvalidError extends KernelStorageError {
  constructor(message: string, options?: ErrorOptions) {
    super("database_state_invalid", message, options);
  }
}

/* ------------------------------------------------------------------ */
/* M5 proposal decision errors (§18.4, fixed lowercase codes).          */
/* Transport mapping is a server concern (both map to 409).             */
/* ------------------------------------------------------------------ */

/**
 * The proposal cannot be decided in its current state: a repeat decide of
 * an already-approved proposal, a decide of rejected/expired, or a decide
 * arriving after the safe pending-expired resolution has committed.
 * Fixed code `proposal_state_conflict` (409 `proposal_state_conflict`).
 */
export class ProposalStateConflictError extends KernelStorageError {
  constructor(message: string, options?: ErrorOptions) {
    super("proposal_state_conflict", message, options);
  }
}

/**
 * The Action Run can no longer be cancelled safely: its
 * `external_call_started_at` marker is committed, so the external write may
 * already have started and nothing local may be pretended to be "stopped".
 * Fixed code `action_not_cancellable` (409 `action_not_cancellable`).
 */
export class ActionNotCancellableError extends KernelStorageError {
  readonly runId: string;

  constructor(runId: string, options?: ErrorOptions) {
    super(
      "action_not_cancellable",
      "action run is no longer cancellable (external call already started)",
      options,
    );
    this.runId = runId;
  }
}

/**
 * The request hash does not match the stored immutable proposal content
 * hash: a decision is always bound to the exact hash the UI button was
 * rendered with (§18.2). Fixed code `proposal_hash_mismatch` (409).
 */
export class ProposalHashMismatchError extends KernelStorageError {
  constructor(options?: ErrorOptions) {
    super(
      "proposal_hash_mismatch",
      "proposal hash does not match the stored proposal",
      options,
    );
  }
}

/**
 * AV05 notification stable-key drift: the same ack key was used with a
 * different notification (or a second key targets an already-acked
 * notification). Fixed code `notification_key_conflict` (409, no state
 * change, no silent rewrite).
 */
export class NotificationKeyConflictError extends KernelStorageError {
  constructor(message = "notification ack key conflict") {
    super("notification_key_conflict", message);
  }
}

/**
 * AV05 notification source renumber/rebuild detected: the durable source's
 * current MAX(rowid) sits BELOW the stored cursor, so advancing would
 * silently skip rows. Fixed code
 * `notification_projection_reset_required` (409, no cursor advance, no
 * notification insert). An explicit operator-driven rebuild is required;
 * the projection never invents a new baseline on its own.
 */
export class NotificationProjectionResetError extends KernelStorageError {
  constructor(
    message = "notification source renumbered; projection reset required",
  ) {
    super("notification_projection_reset_required", message);
  }
}

/* ------------------------------------------------------------------ */
/* AGORA session review errors.                                        */
/*                                                                     */
/* These extend RepositoryValidationError so existing kernel callers   */
/* that only distinguish validation failures keep working; the server  */
/* maps the specific subclasses to fixed 404/409 API codes.            */
/* ------------------------------------------------------------------ */

/** Unknown proposal or one owned by another session/operator (404). */
export class AgoraProposalNotFoundError extends RepositoryValidationError {
  constructor() {
    super("agora proposal not found");
  }
}

/** The supplied exact payload hash does not match stored content (409). */
export class AgoraPayloadHashMismatchError extends RepositoryValidationError {
  constructor() {
    super("agora payload hash does not match");
  }
}

/** The proposal is not in a state that permits this decision/send (409). */
export class AgoraProposalStateConflictError extends RepositoryValidationError {
  constructor(message = "agora proposal state conflict") {
    super(message);
  }
}
