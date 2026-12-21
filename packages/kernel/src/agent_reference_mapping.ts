import {
  CITATION_ID_REGEX,
  countCodePoints,
  SNAPSHOT_BODY_VERSION,
  type StructuredAnswer,
} from "@companion/contracts";
import type Database from "better-sqlite3";
import {
  AGENT_UNMAPPED_REFERENCE_ID,
  REFERENCE_RN_TOOL_NAMES,
  RN_REGEX,
} from "./agent_tool_definitions.js";
import { isUuidV4 } from "./canonical.js";

/* ------------------------------------------------------------------ */
/* Evidence exposure extraction (delivered model-facing data only)       */
/* ------------------------------------------------------------------ */

interface GrantCandidate {
  readonly referenceId: string;
  readonly exposure: "snippet" | "full";
}

function isDeliveredSnippet(value: unknown): boolean {
  if (typeof value !== "string" || value.length === 0) {
    return false;
  }
  const size = countCodePoints(value);
  return size >= 1 && size <= 512;
}

function isDeliveredFullBody(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  // Strict full-evidence shape: exact SnapshotBody { version: 1, text }.
  // Empty text is valid evidence (empty file); any other version (or a
  // missing/non-numeric version) never grants full exposure.
  return (
    record.version === SNAPSHOT_BODY_VERSION && typeof record.text === "string"
  );
}

/**
 * Collect grant candidates from DELIVERED (accepted) broker model-facing
 * payloads only, using actual M1 output shapes:
 * - full exposure only when an actual full body (`body: { version, text }`)
 *   was delivered (reference.open / reference.refresh);
 * - snippet exposure only when actual snippet content (`snippet` string)
 *   was delivered (markdown.search hits, open/refresh views);
 * - never from referenceId alone: title-only
 *   `reference.related` listings, frozen summaries, active membership, or
 *   prior citations yield nothing. Canonical keys persist in M1 outputs for
 *   grant derivation but never reach model feedback (see sanitizer).
 */
export function extractGrantCandidates(modelFacing: unknown): GrantCandidate[] {
  const out: GrantCandidate[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const entry of value) {
        visit(entry);
      }
      return;
    }
    if (typeof value !== "object" || value === null) {
      return;
    }
    const record = value as Record<string, unknown>;
    const referenceId = record.referenceId;
    if (typeof referenceId === "string" && isUuidV4(referenceId)) {
      if (isDeliveredFullBody(record.body)) {
        out.push({ referenceId, exposure: "full" });
      } else if (isDeliveredSnippet(record.snippet)) {
        out.push({ referenceId, exposure: "snippet" });
      }
    }
    for (const key of ["hits", "references"]) {
      if (Array.isArray(record[key])) {
        visit(record[key]);
      }
    }
  };
  visit(modelFacing);
  return out;
}

/* ------------------------------------------------------------------ */
/* Bounded reference map (r3944854881) + dynamic rN addressability         */
/* ------------------------------------------------------------------ */

/**
 * Max session_reference ids per bounded lookup chunk. Every
 * `session_references` query in the tool-result path carries
 * `session_id = ?` plus at most this many `IN` placeholders
 * (≤51 variables total, far below the SQLite 999 limit).
 */
export const AGENT_REFERENCE_LOOKUP_CHUNK_SIZE = 50;

/** Free-text evidence keys: pass through untouched, never identity-mapped. */
const AGENT_FREE_TEXT_KEYS: ReadonlySet<string> = new Set([
  "snippet",
  "text",
  "title",
  "query",
  "reason",
]);

/**
 * Collect exact structural UUID v4 values present in a delivered broker
 * `modelFacing` payload (r3944854881). Only exact string values in
 * non-free-text positions are collected; UUID-like substrings embedded in
 * free-text evidence (`snippet`/`text`/`title`/`query`/`reason`) are never
 * interpreted as identities and are not collected. Deduped, insertion
 * order preserved. Work scales with the payload, never the session.
 */
export function collectStructuralUuids(value: unknown): string[] {
  const seen = new Set<string>();
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const entry of node) {
        visit(entry);
      }
      return;
    }
    if (typeof node !== "object" || node === null) {
      return;
    }
    const record = node as Record<string, unknown>;
    for (const [key, entry] of Object.entries(record)) {
      if (AGENT_FREE_TEXT_KEYS.has(key)) {
        continue;
      }
      if (typeof entry === "string") {
        if (isUuidV4(entry) && !seen.has(entry)) {
          seen.add(entry);
        }
        continue;
      }
      visit(entry);
    }
  };
  visit(value);
  return [...seen];
}

/**
 * Bounded reverse map UUID -> ordinal for ONLY the given ids
 * (r3944854881). Every chunk queries with current-session ownership
 * (`session_id = ? AND id IN (...)`) in safe bounded chunks; ids that do
 * not belong to this session return nothing. Fail-closed: unreadable
 * chunks contribute nothing (callers redact to a fixed marker).
 */
export function loadBoundedUuidToOrdinal(
  db: Database.Database,
  sessionId: string,
  ids: readonly string[],
): Map<string, number> {
  const map = new Map<string, number>();
  const unique = [...new Set(ids)].filter((id) => isUuidV4(id));
  for (
    let offset = 0;
    offset < unique.length;
    offset += AGENT_REFERENCE_LOOKUP_CHUNK_SIZE
  ) {
    const chunk = unique.slice(
      offset,
      offset + AGENT_REFERENCE_LOOKUP_CHUNK_SIZE,
    );
    if (chunk.length === 0) {
      continue;
    }
    try {
      const placeholders = chunk.map(() => "?").join(",");
      const rows = db
        .prepare(
          `SELECT id, ordinal FROM session_references WHERE session_id = ? AND id IN (${placeholders})`,
        )
        .all(sessionId, ...chunk) as Array<{ id: string; ordinal: number }>;
      for (const row of rows) {
        if (
          typeof row.id === "string" &&
          isUuidV4(row.id) &&
          Number.isInteger(row.ordinal) &&
          row.ordinal >= 1
        ) {
          map.set(row.id, row.ordinal);
          map.set(row.id.toLowerCase(), row.ordinal);
          map.set(row.id.toUpperCase(), row.ordinal);
        }
      }
    } catch {
      // Fail closed for this chunk: covered ids stay redacted.
    }
  }
  return map;
}

/**
 * Bounded forward map ordinal -> UUID for ONLY the given ordinals
 * (r3944854881, r3946377098). Session-owned (`session_id = ? AND ordinal
 * IN (...)` with bound parameters only, never string interpolation),
 * chunked like the reverse map. Fail-closed: unreadable chunks invalidate
 * those citations. Empty input performs no DB query at all.
 */
export function loadBoundedOrdinalMap(
  db: Database.Database,
  sessionId: string,
  ordinals: readonly number[],
): Map<number, string> {
  const map = new Map<number, string>();
  const unique = [...new Set(ordinals)].filter(
    (ordinal) => Number.isInteger(ordinal) && ordinal >= 1,
  );
  if (unique.length === 0) {
    return map;
  }
  for (
    let offset = 0;
    offset < unique.length;
    offset += AGENT_REFERENCE_LOOKUP_CHUNK_SIZE
  ) {
    const chunk = unique.slice(
      offset,
      offset + AGENT_REFERENCE_LOOKUP_CHUNK_SIZE,
    );
    if (chunk.length === 0) {
      continue;
    }
    try {
      const placeholders = chunk.map(() => "?").join(",");
      const rows = db
        .prepare(
          `SELECT ordinal, id FROM session_references WHERE session_id = ? AND ordinal IN (${placeholders})`,
        )
        .all(sessionId, ...chunk) as Array<{ ordinal: number; id: string }>;
      for (const row of rows) {
        if (
          Number.isInteger(row.ordinal) &&
          row.ordinal >= 1 &&
          typeof row.id === "string" &&
          isUuidV4(row.id) &&
          !map.has(row.ordinal)
        ) {
          map.set(row.ordinal, row.id);
        }
      }
    } catch {
      // Fail closed for this chunk.
    }
  }
  return map;
}

/**
 * Record verified delivered addressability into the per-run known ordinal
 * map (r3944854881). Only `{ ordinal, referenceId }` pairs whose UUID is
 * present in the bounded session-verified map AND whose ordinal matches
 * the authoritative DB ordinal are learned; cross-session, forged-ordinal,
 * or unverified pairs teach nothing. Only fills unknown ordinals, never
 * overwrites, never touches EvidenceGrants.
 */
export function learnDeliveredOrdinalMappings(
  target: Map<number, string>,
  modelFacing: unknown,
  verifiedUuidToOrdinal: ReadonlyMap<string, number>,
): void {
  for (const candidate of extractKnownOrdinalMappings(modelFacing)) {
    if (target.has(candidate.ordinal)) {
      continue;
    }
    const authoritative = verifiedUuidToOrdinal.get(candidate.referenceId);
    if (authoritative === undefined || authoritative !== candidate.ordinal) {
      continue;
    }
    target.set(candidate.ordinal, candidate.referenceId);
  }
}

/* ------------------------------------------------------------------ */
/* Dynamic rN addressability (r3943599549) + UUID-free feedback            */
/* ------------------------------------------------------------------ */

/**
 * Collect per-run addressability candidates from DELIVERED (accepted,
 * size-accepted) broker model-facing payloads only: structural
 * `{ ordinal, referenceId }` pairs actually present in the payload
 * (search hits, open/refresh views, related listings). Ordinal must be an
 * integer >= 1 and referenceId a UUID v4 on the SAME object; free-text
 * fields are never inspected and no semantic inference is performed.
 * Learning addressability NEVER creates an EvidenceGrant (see
 * `extractGrantCandidates`): the caller inserts these into the per-run
 * known ordinal map only, and citation still requires a grant.
 */
export function extractKnownOrdinalMappings(
  modelFacing: unknown,
): Array<{ ordinal: number; referenceId: string }> {
  const out: Array<{ ordinal: number; referenceId: string }> = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const entry of value) {
        visit(entry);
      }
      return;
    }
    if (typeof value !== "object" || value === null) {
      return;
    }
    const record = value as Record<string, unknown>;
    const referenceId = record.referenceId;
    const ordinal = record.ordinal;
    if (
      typeof referenceId === "string" &&
      isUuidV4(referenceId) &&
      typeof ordinal === "number" &&
      Number.isInteger(ordinal) &&
      ordinal >= 1
    ) {
      out.push({ ordinal, referenceId });
    }
    for (const key of ["hits", "references"]) {
      if (Array.isArray(record[key])) {
        visit(record[key]);
      }
    }
  };
  visit(modelFacing);
  return out;
}

/**
 * Record delivered addressability into the per-run known ordinal map.
 * Only fills ordinals that are still unknown; never overwrites the frozen
 * seed (or an earlier delivered mapping), never guesses, and never touches
 * EvidenceGrants. Call ONLY for size-accepted delivered payloads: oversized
 * omitted, broker-rejected, or undelivered content must never teach.
 */
export function learnKnownOrdinalMappings(
  target: Map<number, string>,
  modelFacing: unknown,
): void {
  for (const candidate of extractKnownOrdinalMappings(modelFacing)) {
    if (!target.has(candidate.ordinal)) {
      target.set(candidate.ordinal, candidate.referenceId);
    }
  }
}

/* ------------------------------------------------------------------ */
/* rN translation + UUID-free feedback (PR #4 r3943430520)               */
/* ------------------------------------------------------------------ */

/**
 * Load the frozen current-turn ordinal map: ordinal -> SessionReference UUID
 * for ONLY the reference ids frozen into the current turn (`frozenIds`).
 * This is the SOLE translation source for model-supplied `rN` identifiers:
 * no semantic guessing, no vault/DB search, no full-session fallback. An
 * `rN` whose ordinal is absent here (unknown, malformed, or valid in the
 * session but out of the frozen context, including cross-session ordinals)
 * never translates and fails safely through the ordinary broker path.
 */
export function loadFrozenOrdinalMap(
  db: Database.Database,
  sessionId: string,
  frozenIds: readonly string[],
): Map<number, string> {
  const map = new Map<number, string>();
  const unique = [...new Set(frozenIds)].filter((id) => isUuidV4(id));
  if (unique.length === 0) {
    return map;
  }
  for (
    let offset = 0;
    offset < unique.length;
    offset += AGENT_REFERENCE_LOOKUP_CHUNK_SIZE
  ) {
    const chunk = unique.slice(
      offset,
      offset + AGENT_REFERENCE_LOOKUP_CHUNK_SIZE,
    );
    if (chunk.length === 0) {
      continue;
    }
    try {
      const placeholders = chunk.map(() => "?").join(",");
      const rows = db
        .prepare(
          `SELECT ordinal, id FROM session_references WHERE session_id = ? AND id IN (${placeholders})`,
        )
        .all(sessionId, ...chunk) as Array<{
        ordinal: number;
        id: string;
      }>;
      for (const row of rows) {
        if (
          Number.isInteger(row.ordinal) &&
          row.ordinal >= 1 &&
          typeof row.id === "string" &&
          isUuidV4(row.id) &&
          !map.has(row.ordinal)
        ) {
          map.set(row.ordinal, row.id);
        }
      }
    } catch {
      // Fail closed: an unreadable chunk translates nothing.
    }
  }
  return map;
}

/**
 * Translate model-supplied reference-tool arguments from `rN` to UUID
 * immediately before the ToolBroker call. Every model-caused ordinary call
 * (including translation failures) must still traverse ToolBroker so the
 * normal budget is consumed; this function only rewrites the arguments,
 * never skips the broker invocation.
 *
 * - Valid frozen-context `rN` -> `{ ...args, referenceId: <uuid> }`.
 * - Raw UUID `referenceId` (smuggled despite the advertised `rN` schema) ->
 *   substituted with `AGENT_UNMAPPED_REFERENCE_ID` so the attacker UUID
 *   never reaches the broker; the call still consumes budget and fails as
 *   `reference_not_found` through the ordinary path.
 * - Malformed / unknown / out-of-context `rN`, missing/non-object args ->
 *   returned unchanged so the broker rejects them as `invalid_input`
 *   (unknown tool args) through the ordinary path with no UUID leak.
 */
export function translateReferenceArgs(
  tool: string,
  args: unknown,
  frozenOrdinalMap: ReadonlyMap<number, string>,
): unknown {
  if (!REFERENCE_RN_TOOL_NAMES.has(tool)) {
    return args;
  }
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    return args;
  }
  const record = args as Record<string, unknown>;
  const raw = record.referenceId;
  if (typeof raw !== "string") {
    return args;
  }
  if (!RN_REGEX.test(raw)) {
    if (isUuidV4(raw)) {
      return { ...record, referenceId: AGENT_UNMAPPED_REFERENCE_ID };
    }
    return args;
  }
  const ordinal = Number(raw.slice(1));
  const mapped = frozenOrdinalMap.get(ordinal);
  if (mapped === undefined) {
    return args;
  }
  return { ...record, referenceId: mapped };
}

/**
 * Collect cited rN ordinals from an already validated StructuredAnswer
 * (r3946377098). Input is bounded by the contracts schema (at most 20
 * parts x 8 citations = 160 raw ids before dedup), so the returned unique
 * ordinal list is at most 160 entries and the citation map query below
 * never scans the full session. Malformed ids are skipped here; the
 * structural citation gate still rejects them as citation_invalid.
 */
export function collectCitedOrdinals(answer: StructuredAnswer): number[] {
  const out: number[] = [];
  for (const part of answer.parts) {
    for (const citation of part.citations) {
      if (!CITATION_ID_REGEX.test(citation)) {
        continue;
      }
      const ordinal = Number(citation.slice(1));
      if (Number.isInteger(ordinal) && ordinal >= 1) {
        out.push(ordinal);
      }
    }
  }
  return [...new Set(out)];
}

/**
 * Project delivered broker `modelFacing` to identifier-free model feedback.
 * Structural `referenceId` UUIDs become their session `rN` (so the model can
 * cite granted evidence without ever seeing a UUID); `snapshotId` /
 * `resourceId` (either case) are omitted (the model has no use for them);
 * `canonicalKey`/`canonical_key`, `path`, and raw connector identifiers
 * (`connectorInstanceId`, `connector_instance_id`, `connectorId`,
 * `connector_id`) are omitted: the model addresses evidence by rN plus title
 * only, resolved internally via the frozen ordinal map. Titles stay untrusted
 * user-role data (never system instructions); only free-text evidence passes
 * through. Any other structural UUID in a non-free-text position redacts to
 * `[redacted]`. Free-text evidence fields (`snippet`, `text`, `title`,
 * `query`, `reason`) pass through untouched so document content is never
 * corrupted. Grants are always derived from the ORIGINAL delivered payload,
 * never from this projection. No semantic inference or fallback to
 * canonicalKey/path.
 *
 * Per-tool-family allowlist of structural UUIDs the model may see. These
 * are the model's OWN session-scoped handles: ids of records the calling
 * run just read from its own session (purpose/task lists and opens) and
 * ids of proposals it just staged. They are inputs to proposal-only tools
 * (`purpose.open`, `task.propose` with `parentPurposeId`,
 * `trial.propose` with `taskId`) which re-check ownership, scope, explicit
 * user goal, and version CAS server-side, so seeing them grants no
 * capability: staging still grants nothing and human adoption/approval
 * remains the only path. Keys not listed stay on the ordinary rN /
 * `[redacted]` path (e.g. `sourceTurnId`, `supersededBy`, `goalId` are not
 * accepted as input by any model tool). Matched by tool-name prefix.
 */
const TOOL_VISIBLE_UUID_KEYS: ReadonlyArray<
  readonly [prefix: string, keys: ReadonlySet<string>]
> = [
  ["agora.", new Set(["proposalId"])],
  ["purpose.", new Set(["purposeId", "proposalId"])],
  ["task.", new Set(["taskId", "parentPurposeId", "proposalId"])],
  ["trial.", new Set(["proposalId", "taskId"])],
];

/** Allowlisted structural UUID keys for a tool, or undefined to redact all. */
export function visibleUuidKeysForTool(
  toolName: string,
): ReadonlySet<string> | undefined {
  for (const [prefix, keys] of TOOL_VISIBLE_UUID_KEYS) {
    if (toolName.startsWith(prefix)) {
      return keys;
    }
  }
  return undefined;
}

export function sanitizeModelFacingForFeedback(
  value: unknown,
  uuidToOrdinal: ReadonlyMap<string, number>,
  allowedUuidKeys: ReadonlySet<string> = new Set(),
): unknown {
  const FREE_TEXT_KEYS: ReadonlySet<string> = new Set([
    "snippet",
    "text",
    "title",
    "query",
    "reason",
  ]);
  const visit = (node: unknown): unknown => {
    if (Array.isArray(node)) {
      return node.map(visit);
    }
    if (typeof node !== "object" || node === null) {
      return node;
    }
    const record = node as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(record)) {
      if (
        key === "snapshotId" ||
        key === "snapshot_id" ||
        key === "resourceId" ||
        key === "resource_id" ||
        key === "canonicalKey" ||
        key === "canonical_key" ||
        key === "path" ||
        key === "connectorInstanceId" ||
        key === "connector_instance_id" ||
        key === "connectorId" ||
        key === "connector_id"
      ) {
        continue;
      }
      if (key === "referenceId" && typeof entry === "string") {
        if (isUuidV4(entry)) {
          const ordinal = uuidToOrdinal.get(entry);
          out[key] = ordinal === undefined ? "withheld" : `r${ordinal}`;
        } else {
          out[key] = entry;
        }
        continue;
      }
      if (FREE_TEXT_KEYS.has(key) || allowedUuidKeys.has(key)) {
        out[key] = entry;
        continue;
      }
      if (typeof entry === "string" && isUuidV4(entry)) {
        const ordinal = uuidToOrdinal.get(entry);
        out[key] = ordinal === undefined ? "[redacted]" : `r${ordinal}`;
        continue;
      }
      out[key] = visit(entry);
    }
    return out;
  };
  return visit(value);
}
