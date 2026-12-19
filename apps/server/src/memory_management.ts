// Explicit memory-management helpers: search/detail validation, session-
// bound target resolution, immutable request hashing, and staged mutation
// persistence. Mutable service state stays in memory_service.ts; every
// function receives its repository/scope/CLI/cancellation context
// explicitly.

import { createHash } from "node:crypto";
import {
  isCanonicalIsoInstant,
  type KernelRepository,
  type MemoryExposureRow,
  type MemoryOperationRow,
  type MemorySearchItemRow,
} from "@companion/kernel";
import type {
  callMemoryCli,
  MemoryCliAddress,
  MemoryCliEnvelope,
} from "./memory_cli.js";
import {
  countCodePoints,
  hasControlCode,
  MEMORY_CORRECTION_BODY_MAX_CP,
  MEMORY_EVENT_BODY_MAX_CP,
  MEMORY_PRIVACY_ORIGIN_CONVERSATION,
  MEMORY_PRIVACY_SENSITIVITY_SENSITIVE,
  MEMORY_PROVENANCE_SOURCE,
  MEMORY_REACTIVATE_REASON,
  MEMORY_RETIRE_REASON,
  MEMORY_SEARCH_LIMIT_MAX,
  MemoryManageCancelled,
  type MemoryOperationStatus,
  type MemorySearchHit,
  type MemoryStageOutcome,
  normalizeRecalledEvidence,
  sliceCodePoints,
  stableMemoryJobKey,
} from "./memory_parse.js";
import { isRecord } from "./type_guards.js";

/** Explicit service dependencies for management operations. */
export interface ManagementContext {
  readonly repo: KernelRepository;
  readonly scope: string;
  readonly address: MemoryCliAddress;
  readonly cliCall: typeof callMemoryCli;
  readonly now: () => number;
  readonly ensureActive: (signal?: AbortSignal) => void;
}

interface MemorySearchHeader {
  searchId: string;
  sessionId: string;
  runId: string | null;
  scope: string;
  query: string;
  createdAt: number;
}

/** Validated `record.get` record (closed shape, bounded). */
export interface ParsedRecordDetail {
  id: string;
  body: string;
  kind: string;
  status: string;
  revision: number;
  source: string;
  observedAt: string;
  createdAt: string;
  scope: string;
  evidence: string | null;
}

export type FreshRecordForStagingResult =
  | { readonly current: ParsedRecordDetail }
  | { readonly failed: "target_not_found" | "service_unavailable" };

/** Validate one explicit-search response item (fail-closed per item). */
export function parseSearchItems(data: Record<string, unknown> | null): {
  searchId: string;
  items: Array<{
    id: string;
    snippet: string;
    status: string;
    revision: number | null;
    createdAt?: string;
  }>;
} | null {
  if (data === null || typeof data.searchId !== "string") {
    return null;
  }
  const searchId = data.searchId;
  if (
    searchId.length < 1 ||
    searchId.length > 256 ||
    hasControlCode(searchId)
  ) {
    return null;
  }
  const rawItems = data.items;
  if (!Array.isArray(rawItems)) {
    return null;
  }
  const items: Array<{
    id: string;
    snippet: string;
    status: string;
    revision: number | null;
    createdAt?: string;
  }> = [];
  for (const item of rawItems.slice(0, MEMORY_SEARCH_LIMIT_MAX)) {
    if (!isRecord(item)) {
      continue;
    }
    const { id, snippet, status, revision, createdAt } = item;
    if (
      typeof id !== "string" ||
      id.length < 1 ||
      id.length > 256 ||
      hasControlCode(id) ||
      typeof snippet !== "string" ||
      snippet.length < 1 ||
      countCodePoints(snippet) > 512 ||
      (status !== "active" && status !== "retired")
    ) {
      continue;
    }
    // Real per-record version snapshot when the CLI supplies it; null is
    // a valid unknown that later stages safely upgrade from the fresh
    // `record.get` (never guessed, never rebound silently).
    let snapshotRevision: number | null = null;
    if (revision !== undefined && revision !== null) {
      if (
        typeof revision !== "number" ||
        !Number.isInteger(revision) ||
        revision < 1 ||
        revision > 1_000_000
      ) {
        continue;
      }
      snapshotRevision = revision;
    }
    items.push({
      id,
      snippet,
      status,
      revision: snapshotRevision,
      ...(isCanonicalIsoInstant(createdAt) ? { createdAt } : {}),
    });
  }
  return { searchId, items };
}

/** Validate one `record.get` response record (closed shape, bounded). */
function parseRecordDetail(
  data: Record<string, unknown> | null,
): ParsedRecordDetail | null {
  if (data === null) {
    return null;
  }
  const record = data.record;
  if (!isRecord(record)) {
    return null;
  }
  const { id, body, kind, status, revision, createdAt, scope, evidence } =
    record;
  const provenance = record.provenance;
  // Remind nests provenance as { source, observedAt } in remember/correct
  // but flattens get responses to `source`/`observedAt` top-level fields
  // (see live probe): accept both shapes, never reject a real record.
  let source: unknown;
  let observedAt: unknown;
  if (isRecord(provenance)) {
    source = provenance.source;
    observedAt = provenance.observedAt;
  } else {
    source = record.source;
    observedAt = record.observedAt;
  }
  if (
    typeof id !== "string" ||
    id.length < 1 ||
    id.length > 256 ||
    hasControlCode(id) ||
    typeof body !== "string" ||
    countCodePoints(body) < 1 ||
    countCodePoints(body) > MEMORY_EVENT_BODY_MAX_CP ||
    typeof kind !== "string" ||
    kind.length < 1 ||
    kind.length > 64 ||
    typeof status !== "string" ||
    typeof revision !== "number" ||
    !Number.isInteger(revision) ||
    revision < 1 ||
    typeof source !== "string" ||
    source.length < 1 ||
    source.length > 512 ||
    typeof observedAt !== "string" ||
    observedAt.length < 1 ||
    observedAt.length > 128 ||
    typeof createdAt !== "string" ||
    createdAt.length < 1 ||
    typeof scope !== "string" ||
    scope.length < 1
  ) {
    return null;
  }
  return {
    id,
    body,
    kind,
    status,
    revision,
    source,
    observedAt,
    createdAt,
    scope,
    evidence: normalizeRecalledEvidence(evidence),
  };
}

function requestHashForManagement(parts: Record<string, unknown>): string {
  const digest = createHash("sha256")
    .update(`memory-manage:${JSON.stringify(parts)}`)
    .digest("hex");
  return digest;
}

function isUuidLike(value: string): boolean {
  return /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(
    value,
  );
}

function isIdempotencyConflictError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    Reflect.get(error, "name") === "IdempotencyConflictError"
  );
}

/**
 * Resolve a management target server-side. Returns the bound snapshot
 * (fixed record id, never rebound) or a fail-closed outcome.
 *
 * Caller origin is server-known (`trustedSelection`): true ONLY for the
 * trusted USER UI selection path (HTTP route hardcodes it). The model
 * tool path always passes false (hardcoded in bootstrap, never derived
 * from model args — a model-controlled flag can never set trusted).
 * - Trusted UI: an exact `handle` binds that snapshot; a missing handle
 *   binds ONLY a single-candidate search, else `needs_clarification`.
 * - Model (untrusted): a missing handle binds ONLY a single-candidate
 *   search (with a fresh `record.get` validation by the caller); ANY
 *   multi-candidate search returns `needs_clarification` and stages
 *   NOTHING — even when the model supplied an explicit `m1`.
 */
export function resolveManagementTarget(
  ctx: ManagementContext,
  sessionId: string,
  searchId: string,
  handle: string | undefined,
  trustedSelection: boolean,
):
  | { readonly bound: { recordId: string; status: string; snippet: string } }
  | {
      readonly refused: "needs_clarification" | "target_not_found";
      readonly candidates?: readonly MemorySearchHit[];
    } {
  let header: MemorySearchHeader | null;
  try {
    header = ctx.repo.getMemorySearch(searchId);
  } catch {
    return { refused: "target_not_found" };
  }
  // Session binding: a handle is valid only within the session whose
  // search created it. Cross-session/scope smuggling fails closed with
  // the same fixed code (no existence oracle across sessions).
  if (header === null || header.sessionId !== sessionId) {
    return { refused: "target_not_found" };
  }
  if (header.scope !== ctx.scope) {
    return { refused: "target_not_found" };
  }
  let items: MemorySearchItemRow[];
  try {
    items = ctx.repo.listMemorySearchItems(searchId);
  } catch {
    return { refused: "target_not_found" };
  }
  if (items.length === 0) {
    return { refused: "target_not_found" };
  }
  // Untrusted (model) origin: multi-candidate searches NEVER bind — not
  // even with an explicit model-supplied handle. The model must ask the
  // user for clarification; only an exactly-one-candidate search binds
  // (fresh-validated by the caller afterwards).
  if (!trustedSelection && items.length > 1) {
    return {
      refused: "needs_clarification",
      candidates: items.map((entry) => ({
        handle: entry.handle,
        snippet: entry.snippet,
        status: entry.status as "active" | "retired",
      })),
    };
  }
  if (handle !== undefined) {
    const item = items.find((entry) => entry.handle === handle) ?? null;
    if (item === null) {
      return { refused: "target_not_found" };
    }
    return {
      bound: {
        recordId: item.recordId,
        status: item.status,
        snippet: item.snippet,
      },
    };
  }
  if (items.length === 1 && items[0] !== undefined) {
    const only = items[0];
    return {
      bound: {
        recordId: only.recordId,
        status: only.status,
        snippet: only.snippet,
      },
    };
  }
  return {
    refused: "needs_clarification",
    candidates: items.map((entry) => ({
      handle: entry.handle,
      snippet: entry.snippet,
      status: entry.status as "active" | "retired",
    })),
  };
}

/** Fresh `record.get` before staging (rejects superseded/stale targets). */
export async function freshRecordForStaging(
  ctx: ManagementContext,
  recordId: string,
  signal?: AbortSignal,
): Promise<FreshRecordForStagingResult> {
  let envelope: MemoryCliEnvelope;
  try {
    envelope = await ctx.cliCall(
      ctx.address,
      "record.get",
      { id: recordId, scope: ctx.scope },
      undefined,
      { ...(signal !== undefined ? { signal } : {}) },
    );
  } catch {
    return { failed: "service_unavailable" };
  }
  if (!envelope.ok) {
    // NOT_FOUND / FORBIDDEN_SCOPE / BAD_REQUEST: the target cannot be
    // managed (never guessed, never rebound). TIMEOUT/STORE_UNAVAILABLE
    // are transient: surface unavailable so the caller retries same-key.
    if (envelope.code === "TIMEOUT" || envelope.code === "STORE_UNAVAILABLE") {
      return { failed: "service_unavailable" };
    }
    return { failed: "target_not_found" };
  }
  const parsed = parseRecordDetail(envelope.data);
  if (parsed === null || parsed.scope !== ctx.scope) {
    return { failed: "target_not_found" };
  }
  return { current: parsed };
}

/**
 * Shared request-identity prefix for staging AND draining replays: body
 * validation + trusted snapshot resolution + the immutable request hash
 * (session/scope/action/target/body, no mutable live fields). The
 * draining path reuses this exact computation so a same-key request with
 * drifted content is a 409 there too, never a silent "deduplicated"
 * replay of a different mutation.
 */
function resolveStagingIdentity(
  ctx: ManagementContext,
  input: {
    kind: "record.correct" | "record.retire" | "record.reactivate";
    sessionId: string;
    searchId: string;
    handle?: string;
    correctionBody?: string;
    trustedSelection?: boolean;
  },
):
  | {
      readonly ok: true;
      readonly recordId: string;
      readonly requestHash: string;
    }
  | {
      readonly ok: false;
      readonly code:
        | "validation_error"
        | "needs_clarification"
        | "target_not_found";
      readonly candidates?: readonly MemorySearchHit[];
    } {
  if (
    input.kind === "record.correct" &&
    (input.correctionBody === undefined ||
      countCodePoints(input.correctionBody) < 1 ||
      countCodePoints(input.correctionBody) > MEMORY_CORRECTION_BODY_MAX_CP)
  ) {
    return { ok: false, code: "validation_error" };
  }
  if (input.kind !== "record.correct" && input.correctionBody !== undefined) {
    return { ok: false, code: "validation_error" };
  }
  const resolved = resolveManagementTarget(
    ctx,
    input.sessionId,
    input.searchId,
    input.handle,
    input.trustedSelection === true,
  );
  if ("refused" in resolved) {
    return resolved.refused === "needs_clarification"
      ? {
          ok: false,
          code: "needs_clarification",
          candidates: resolved.candidates ?? [],
        }
      : { ok: false, code: "target_not_found" };
  }
  const reasonCode =
    input.kind === "record.retire"
      ? MEMORY_RETIRE_REASON
      : input.kind === "record.reactivate"
        ? MEMORY_REACTIVATE_REASON
        : undefined;
  return {
    ok: true,
    recordId: resolved.bound.recordId,
    requestHash: requestHashForManagement({
      kind: input.kind,
      sessionId: input.sessionId,
      scope: ctx.scope,
      recordId: resolved.bound.recordId,
      ...(input.correctionBody !== undefined
        ? { body: input.correctionBody }
        : {}),
      ...(reasonCode !== undefined ? { reasonCode } : {}),
    }),
  };
}

export async function stageMemoryMutation(
  ctx: ManagementContext,
  input: {
    sessionId: string;
    runId: string;
    kind: "record.correct" | "record.retire" | "record.reactivate";
    searchId: string;
    handle?: string;
    correctionBody?: string;
    idempotencyKey: string;
    signal?: AbortSignal;
    trustedSelection?: boolean;
  },
): Promise<MemoryStageOutcome> {
  const trusted = input.trustedSelection === true;
  ctx.ensureActive(input.signal);
  if (!isUuidLike(input.idempotencyKey)) {
    return { ok: false, code: "validation_error" };
  }
  const key = input.idempotencyKey.toLowerCase();
  const identity = resolveStagingIdentity(ctx, {
    kind: input.kind,
    sessionId: input.sessionId,
    searchId: input.searchId,
    ...(input.handle !== undefined ? { handle: input.handle } : {}),
    ...(input.correctionBody !== undefined
      ? { correctionBody: input.correctionBody }
      : {}),
    trustedSelection: trusted,
  });
  if (!identity.ok) {
    return identity.code === "needs_clarification"
      ? {
          ok: false,
          code: identity.code,
          candidates: identity.candidates ?? [],
        }
      : { ok: false, code: identity.code };
  }
  // Immutable request identity (session/scope/action/target/body — NO
  // mutable live fields such as the fresh revision): the same key with
  // the same body replays the ORIGINAL stored status even after the
  // target state moved on; a drifted body is a 409. This lookup runs
  // BEFORE the live `record.get` + actionability gate so an exact
  // replay after a successful correct can never fail as superseded.
  const requestHash = identity.requestHash;
  try {
    const existing = ctx.repo.getMemoryOperationByKey(key);
    if (existing !== null) {
      if (existing.requestHash !== requestHash) {
        return { ok: false, code: "idempotency_conflict" };
      }
      if (
        existing.sessionId !== input.sessionId ||
        existing.kind !== input.kind ||
        existing.recordId !== identity.recordId
      ) {
        return { ok: false, code: "idempotency_conflict" };
      }
      return {
        ok: true,
        operationId: existing.id,
        status: existing.status,
        deduplicated: true,
      };
    }
  } catch {
    return { ok: false, code: "service_unavailable" };
  }
  // Live freshness gate AFTER the replay lookup: the fresh `record.get`
  // (with the caller's AbortSignal forwarded) rejects superseded/stale
  // targets for NEW keys only; replays above already returned.
  let fresh: FreshRecordForStagingResult;
  try {
    fresh = await freshRecordForStaging(ctx, identity.recordId, input.signal);
  } catch {
    return { ok: false, code: "service_unavailable" };
  }
  // Cooperative cancellation: recheck aborted/stopped immediately after
  // the awaited read and again right before the atomic stage — never
  // stage post-stop or post-abort work.
  try {
    ctx.ensureActive(input.signal);
  } catch {
    throw new MemoryManageCancelled();
  }
  if ("failed" in fresh) {
    return { ok: false, code: fresh.failed };
  }
  const current = fresh.current;
  // Authoritative run recheck for the model (untrusted) path: the
  // staging run must still exist in this session after the awaited
  // read; a vanished/foreign run fails closed with no staging.
  try {
    const stagingRun = ctx.repo.getRun(input.runId);
    if (stagingRun.sessionId !== input.sessionId) {
      return { ok: false, code: "target_not_found" };
    }
    if (!trusted) {
      const status = stagingRun.status;
      if (
        status !== "queued" &&
        status !== "running" &&
        status !== "cancel_requested" &&
        status !== "completed"
      ) {
        throw new MemoryManageCancelled();
      }
    }
  } catch (error) {
    if (error instanceof MemoryManageCancelled) {
      throw error;
    }
    return { ok: false, code: "target_not_found" };
  }
  // Actionable-state gate (fresh read, never the snapshot): corrections
  // require a live `active` record (a retired/superseded/archived base is
  // a state conflict, never silently rebound); retire requires `active`
  // (already-retired replays stay idempotent through the CLI); reactivate
  // requires `retired` (already-active replays stay idempotent).
  if (input.kind === "record.correct" && current.status !== "active") {
    return { ok: false, code: "state_conflict" };
  }
  if (
    input.kind === "record.retire" &&
    current.status !== "active" &&
    current.status !== "retired"
  ) {
    return { ok: false, code: "state_conflict" };
  }
  if (
    input.kind === "record.reactivate" &&
    current.status !== "retired" &&
    current.status !== "active"
  ) {
    return { ok: false, code: "state_conflict" };
  }
  // Final pre-stage gate: no post-stop/post-abort writes — the atomic
  // repository stage below is synchronous, so this check stands
  // immediately before it.
  try {
    ctx.ensureActive(input.signal);
  } catch {
    throw new MemoryManageCancelled();
  }
  const at = ctx.now();
  try {
    if (input.kind === "record.correct") {
      return await stageCorrection(ctx, {
        sessionId: input.sessionId,
        runId: input.runId,
        recordId: identity.recordId,
        body: input.correctionBody as string,
        revision: current.revision,
        key,
        requestHash,
        searchId: input.searchId,
        handle: input.handle ?? null,
        at,
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      });
    }
    const reasonCode =
      input.kind === "record.retire"
        ? MEMORY_RETIRE_REASON
        : MEMORY_REACTIVATE_REASON;
    const jobKey =
      input.kind === "record.retire"
        ? stableMemoryJobKey("retire", key)
        : stableMemoryJobKey("reactivate", key);
    const params =
      input.kind === "record.retire"
        ? { id: identity.recordId, scope: ctx.scope, reasonCode }
        : { id: identity.recordId, scope: ctx.scope, reasonCode };
    const requestJson = JSON.stringify({ op: input.kind, params });
    const staged = ctx.repo.stageMemoryMutationAtomic(
      {
        jobKind: input.kind,
        jobSessionId: input.sessionId,
        jobRunId: input.runId,
        jobScope: ctx.scope,
        jobKey,
        requestJson,
        operation: {
          kind: input.kind,
          sessionId: input.sessionId,
          runId: input.runId,
          searchId: input.searchId,
          handle: input.handle ?? null,
          recordId: identity.recordId,
          revision: current.revision,
          idempotencyKey: key,
          requestHash,
        },
      },
      { now: at },
    );
    return {
      ok: true,
      operationId: staged.operation.id,
      status: staged.operation.status,
      deduplicated: staged.deduplicated,
    };
  } catch (error) {
    if (error instanceof MemoryManageCancelled) {
      throw error;
    }
    // IdempotencyConflictError carries request-specific state, so detect
    // by its fixed class name (no values): same key + drifted body, or
    // a preexisting outbox payload with a different body.
    if (isIdempotencyConflictError(error)) {
      return { ok: false, code: "idempotency_conflict" };
    }
    return { ok: false, code: "service_unavailable" };
  }
}

/**
 * Stage a correction as a NEW raw source event first (the user's actual
 * replacement, stable provenance + stable event id), chained to the real
 * `record.correct`. The operation row starts bound to the event job and
 * is rebound to the correct job when the event acks.
 */
async function stageCorrection(
  ctx: ManagementContext,
  input: {
    sessionId: string;
    runId: string;
    recordId: string;
    body: string;
    revision: number;
    key: string;
    requestHash: string;
    searchId: string;
    handle: string | null;
    at: number;
    signal?: AbortSignal;
  },
): Promise<MemoryStageOutcome> {
  ctx.ensureActive(input.signal);
  let turnId: string;
  try {
    const run = ctx.repo.getRun(input.runId);
    if (run.sessionId !== input.sessionId) {
      return { ok: false, code: "target_not_found" };
    }
    turnId = run.turnId;
  } catch {
    return { ok: false, code: "target_not_found" };
  }
  const compactKey = input.key.replace(/-/g, "");
  const sourceEventId = `evt-${compactKey}`;
  const eventJobKey = stableMemoryJobKey("correct-event", input.key);
  const correctJobKey = stableMemoryJobKey("correct", input.key);
  const observedAt = new Date(input.at).toISOString();
  const provenance = {
    source: MEMORY_PROVENANCE_SOURCE,
    observedAt,
  };
  const eventBody = sliceCodePoints(input.body, MEMORY_EVENT_BODY_MAX_CP);
  try {
    ctx.ensureActive(input.signal);
    // Single atomic transaction: the source event job + the operation
    // row commit together with payload-identity validation, so a crash
    // can never leave a runnable write with no operation, and a drifted
    // retry can never bind a new-body operation to an old payload.
    const staged = ctx.repo.stageMemoryMutationAtomic(
      {
        jobKind: "event.append",
        jobSessionId: input.sessionId,
        jobRunId: input.runId,
        jobScope: ctx.scope,
        jobKey: eventJobKey,
        requestJson: JSON.stringify({
          op: "event.append",
          params: {
            eventId: sourceEventId,
            sessionId: input.sessionId,
            turnId,
            body: eventBody,
            provenance,
            privacy: {
              sensitivity: MEMORY_PRIVACY_SENSITIVITY_SENSITIVE,
              origin: MEMORY_PRIVACY_ORIGIN_CONVERSATION,
            },
            scope: ctx.scope,
            runId: input.runId,
            speaker: "user",
          },
          chain: {
            correct: {
              recordId: input.recordId,
              body: input.body,
              provenance,
              sourceEventId,
              correctJobKey,
              clientKey: input.key,
              sessionId: input.sessionId,
              runId: input.runId,
              turnId,
            },
          },
        }),
        jobTurnId: turnId,
        operation: {
          kind: "record.correct",
          sessionId: input.sessionId,
          runId: input.runId,
          searchId: input.searchId,
          handle: input.handle,
          recordId: input.recordId,
          revision: input.revision,
          idempotencyKey: input.key,
          requestHash: input.requestHash,
        },
      },
      { now: input.at },
    );
    return {
      ok: true,
      operationId: staged.operation.id,
      status: staged.operation.status,
      deduplicated: staged.deduplicated,
    };
  } catch (error) {
    if (error instanceof MemoryManageCancelled) {
      throw error;
    }
    if (isIdempotencyConflictError(error)) {
      return { ok: false, code: "idempotency_conflict" };
    }
    return { ok: false, code: "service_unavailable" };
  }
}

export function getMemoryOperation(
  ctx: ManagementContext,
  sessionId: string,
  operationId: string,
): MemoryOperationStatus | null {
  let row: MemoryOperationRow | null;
  try {
    row = ctx.repo.getMemoryOperation(operationId);
  } catch {
    return null;
  }
  if (row === null || row.sessionId !== sessionId) {
    return null;
  }
  return {
    operationId: row.id,
    kind: row.kind,
    recordRevision: row.revision,
    status: row.status,
  };
}

/**
 * Per-run recall exposure for answer citations (`mN`): the exact snippet
 * the model saw during ONE run. Session-bound (the exposure's session
 * must match the request); cross-run/cross-session citations resolve to
 * null so the UI fails closed instead of opening an unrelated explicit
 * search's snapshot. Raw record/recall ids never leave this boundary.
 */
export function getMemoryRecallExposure(
  ctx: ManagementContext,
  input: {
    sessionId: string;
    runId: string;
    citation: string;
  },
): {
  runId: string;
  citation: string;
  snippet: string;
  revision: number | null;
  kind: "user_fact" | "model_inference" | "summary" | "correction" | null;
} | null {
  if (!/^m[1-9][0-9]*$/.test(input.citation)) {
    return null;
  }
  let exposures: MemoryExposureRow[];
  try {
    exposures = ctx.repo.listMemoryExposures(input.runId);
  } catch {
    return null;
  }
  const match = exposures.find(
    (entry) =>
      entry.citation === input.citation && entry.sessionId === input.sessionId,
  );
  if (match === undefined) {
    return null;
  }
  return {
    runId: input.runId,
    citation: match.citation,
    snippet: match.snippet,
    // I04: provenance pinned at exposure time — a later correction is a
    // new revision and never rewrites this cited snapshot.
    revision: match.revision,
    kind: match.kind,
  };
}

/**
 * Draining replay identity for one stored idempotency key: recompute the
 * immutable request hash for the incoming (kind/body/target) with NO
 * live read and NO staging, so the route replays only an exact match and
 * answers 409 `idempotency_key_reused` on drifted content. Null when the
 * request cannot be verified (validation/target failure): the route
 * falls back to 503 without persisting anything.
 */
export function hashDrainingReplay(
  ctx: ManagementContext,
  input: {
    kind: "record.correct" | "record.retire" | "record.reactivate";
    sessionId: string;
    searchId: string;
    handle?: string;
    correctionBody?: string;
  },
): { requestHash: string; recordId: string } | null {
  try {
    const identity = resolveStagingIdentity(ctx, {
      kind: input.kind,
      sessionId: input.sessionId,
      searchId: input.searchId,
      ...(input.handle !== undefined ? { handle: input.handle } : {}),
      ...(input.correctionBody !== undefined
        ? { correctionBody: input.correctionBody }
        : {}),
      trustedSelection: true,
    });
    if (!identity.ok) {
      return null;
    }
    return {
      requestHash: identity.requestHash,
      recordId: identity.recordId,
    };
  } catch {
    return null;
  }
}
