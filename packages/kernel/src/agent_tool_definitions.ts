import {
  ANSWER_SUBMIT_TOOL_NAME,
  CALENDAR_RESCHEDULE_TOOL_NAME,
  DEFAULT_SEARCH_LIMIT,
  DEFAULT_WEB_TOP_K,
  MAX_SEARCH_LIMIT,
  MAX_WEB_TOP_K,
  STRUCTURED_ANSWER_VERSION,
  type ToolDescriptor,
} from "@companion/contracts";
import type { ToolDefinition } from "@companion/model-local";

/* ------------------------------------------------------------------ */
/* Tool definitions (ordinary broker tools + reserved answer.submit)     */
/* ------------------------------------------------------------------ */

/**
 * Model-facing schema for the reserved terminal protocol. The protocol
 * `version` is intentionally NOT modeled here: it is the StructuredAnswer
 * protocol version (currently 1), never answer content, and requiring the
 * model to author an exact `const: 1` number fails schema-agnostic models
 * (Gemma 4 sends `"version":"1.0"` and was rejected as `answer_invalid`).
 * The kernel authors the protocol version itself before strict contract
 * validation (see `normalizeAnswerSubmitVersion` accepted spellings);
 * `parseStructuredAnswer` stays strict for every other caller/persisted
 * path. The schema stays closed (`additionalProperties: false`).
 */
export function answerSubmitToolDefinition(): ToolDefinition {
  return {
    name: ANSWER_SUBMIT_TOOL_NAME,
    description:
      "Submit the final structured answer exactly once, alone (terminal).",
    parameters: {
      type: "object",
      properties: {
        parts: {
          type: "array",
          minItems: 1,
          maxItems: 20,
          items: {
            type: "object",
            properties: {
              text: { type: "string", minLength: 1 },
              citations: {
                type: "array",
                maxItems: 8,
                items: { type: "string" },
              },
            },
            required: ["text", "citations"],
            additionalProperties: false,
          },
        },
      },
      required: ["parts"],
      additionalProperties: false,
    },
  };
}

/**
 * The only model-authored `version` forms the kernel normalizes for
 * `answer.submit` (before strict contract validation): exact-1 numbers
 * (1 and 1.0 are the same number) and the alternate decimal spellings of
 * 1 as strings ("1", "1.0"). Any other present value — "2", 2, "1.1",
 * "x" — is left exactly as sent so `parseStructuredAnswer` rejects it:
 * contract validation for persisted/other callers is never loosened here.
 */
export const ANSWER_MODEL_VERSION_FORMS: readonly unknown[] = [1, "1", "1.0"];

/**
 * Author the StructuredAnswer protocol version on the kernel side, so the
 * model never has to send it: a `version` that is omitted (or one of the
 * accepted alternate spellings of 1) is rewritten to the exact contract
 * value (`STRUCTURED_ANSWER_VERSION`). Present-but-different values are
 * returned untouched and stay invalid, never silently upgraded to 1.
 */
export function normalizeAnswerSubmitVersion(rawArgs: unknown): unknown {
  if (typeof rawArgs !== "object" || rawArgs === null) {
    return rawArgs;
  }
  const record = rawArgs as { version?: unknown };
  if (
    "version" in record &&
    !ANSWER_MODEL_VERSION_FORMS.includes(record.version)
  ) {
    return record;
  }
  return { ...record, version: STRUCTURED_ANSWER_VERSION };
}

/**
 * UUID v4 JSON Schema pattern (case-insensitive hex, no flags). Mirrors the
 * contracts `UuidSchema` (`UUID_V4_REGEX`, case-insensitive): version nibble
 * `4`, variant `8/9/a/b`. Retained for backward compatibility and for
 * detecting smuggled raw-UUID model arguments (which must never reach the
 * broker); advertised reference schemas use `AGENT_RN_PATTERN` instead.
 */
export const AGENT_UUID_V4_PATTERN =
  "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$" as const;

/**
 * Model-facing reference identifier pattern. Frozen context exposes only
 * `rN` ordinals (never UUIDs), so `reference.open` / `reference.refresh` /
 * `reference.related` advertise this closed pattern. The strategy translates
 * a valid current frozen-context `rN` to its UUID immediately before
 * invoking ToolBroker; anything else fails safely through the ordinary
 * ToolBroker path without leaking UUIDs.
 */
export const AGENT_RN_PATTERN = "^r[1-9][0-9]*$" as const;

export const RN_REGEX = /^r[1-9][0-9]*$/;

/** Reference tools whose model-facing `referenceId` is an `rN` ordinal. */
export const REFERENCE_RN_TOOL_NAMES: ReadonlySet<string> = new Set([
  "reference.open",
  "reference.refresh",
  "reference.related",
  // C17: the proposal-only `calendar.reschedule` addresses its target with
  // the current frozen-context `rN` too; a mapped ordinal translates to the
  // exact session reference UUID immediately before the broker call, and a
  // smuggled/unmapped UUID is fail-safely substituted (same path as the
  // read-only reference tools suggest).
  CALENDAR_RESCHEDULE_TOOL_NAME,
]);

/**
 * Fixed valid-v4 placeholder used when a model-supplied `referenceId` is a
 * raw UUID (smuggled despite the advertised `rN` schema). Substituting
 * blocks the smuggled UUID from ever reaching ToolBroker: the call still
 * traverses the ordinary broker pipeline (budget first) and fails as
 * `reference_not_found`/`invalid_input` with no UUID leak. The value is a
 * valid v4 UUID that is never inserted as a real reference.
 */
export const AGENT_UNMAPPED_REFERENCE_ID =
  "ffffffff-ffff-4fff-bfff-ffffffffffff" as const;

/**
 * Explicit closed JSON parameter schema for `calendar.search` (C13), matching
 * `CalendarSearchToolInputSchema` (strict): `query` optional (1-256 code
 * points), `start`/`end` required (1-128; the port enforces the exact
 * instant/90-day grammar with `calendar_range_invalid`), `limit` 1-20
 * default 10, `cursor` optional opaque (1-2048). NO `freshness` field exists
 * on the Calendar input contract, so none is advertised. This is the ONE
 * model-visible Calendar descriptor: the upstream `list-events` /
 * `search-events` / `get-event` tools stay connector-internal and are never
 * advertised by any name.
 */
export const AGENT_CALENDAR_SEARCH_PARAMETERS = Object.freeze({
  type: "object",
  properties: Object.freeze({
    query: Object.freeze({ type: "string", minLength: 1, maxLength: 256 }),
    start: Object.freeze({ type: "string", minLength: 1, maxLength: 128 }),
    end: Object.freeze({ type: "string", minLength: 1, maxLength: 128 }),
    limit: Object.freeze({
      type: "integer",
      minimum: 1,
      maximum: MAX_SEARCH_LIMIT,
      default: DEFAULT_SEARCH_LIMIT,
    }),
    cursor: Object.freeze({ type: "string", minLength: 1, maxLength: 2048 }),
  }),
  required: Object.freeze(["start", "end"]),
  additionalProperties: false,
}) as unknown as Record<string, unknown>;

/**
 * Explicit closed JSON parameter schema for `markdown.search`, matching
 * `MarkdownSearchToolInputSchema` (strict): `query` required (1-256 code
 * points; `minLength`/`maxLength` is the closest JSON Schema expression,
 * the broker Zod schema enforces exact code-point counts), `limit` 1-20
 * default 10, `freshness` enum default `normal`. No Zod introspection is
 * used: this literal is the advertised contract and tests assert it stays
 * in sync with the Zod schema (accept/reject + defaults).
 */
export const AGENT_MARKDOWN_SEARCH_PARAMETERS = Object.freeze({
  type: "object",
  properties: Object.freeze({
    query: Object.freeze({ type: "string", minLength: 1, maxLength: 256 }),
    limit: Object.freeze({
      type: "integer",
      minimum: 1,
      maximum: MAX_SEARCH_LIMIT,
      default: DEFAULT_SEARCH_LIMIT,
    }),
    freshness: Object.freeze({
      type: "string",
      enum: Object.freeze(["normal", "refresh"]),
      default: "normal",
    }),
  }),
  required: Object.freeze(["query"]),
  additionalProperties: false,
}) as unknown as Record<string, unknown>;

/**
 * Explicit closed JSON parameter schema for `reference.open`: model-facing
 * `referenceId` is an `rN` identifier (`AGENT_RN_PATTERN`), never a UUID.
 * The broker-side Zod schema still requires a UUID; the strategy translates
 * a valid frozen-context `rN` to its UUID immediately before the broker call.
 */
export const AGENT_REFERENCE_OPEN_PARAMETERS = Object.freeze({
  type: "object",
  properties: Object.freeze({
    referenceId: Object.freeze({
      type: "string",
      pattern: AGENT_RN_PATTERN,
    }),
  }),
  required: Object.freeze(["referenceId"]),
  additionalProperties: false,
}) as unknown as Record<string, unknown>;

/**
 * Explicit closed JSON parameter schema for `reference.refresh`: model-facing
 * `referenceId` is an `rN` identifier, never a UUID. Translated to UUID
 * immediately before the broker call.
 */
export const AGENT_REFERENCE_REFRESH_PARAMETERS = Object.freeze({
  type: "object",
  properties: Object.freeze({
    referenceId: Object.freeze({
      type: "string",
      pattern: AGENT_RN_PATTERN,
    }),
  }),
  required: Object.freeze(["referenceId"]),
  additionalProperties: false,
}) as unknown as Record<string, unknown>;

/**
 * Explicit closed JSON parameter schema for `reference.related`:
 * model-facing `referenceId` is an `rN` identifier, never a UUID;
 * `limit` 1-20 default 10. Translated to UUID immediately before the call.
 */
export const AGENT_REFERENCE_RELATED_PARAMETERS = Object.freeze({
  type: "object",
  properties: Object.freeze({
    referenceId: Object.freeze({
      type: "string",
      pattern: AGENT_RN_PATTERN,
    }),
    limit: Object.freeze({
      type: "integer",
      minimum: 1,
      maximum: MAX_SEARCH_LIMIT,
      default: DEFAULT_SEARCH_LIMIT,
    }),
  }),
  required: Object.freeze(["referenceId"]),
  additionalProperties: false,
}) as unknown as Record<string, unknown>;

/**
 * Explicit closed JSON parameter schema for the proposal-only
 * `calendar.reschedule` (C17): model-facing `referenceId` is an `rN`
 * identifier (never a UUID), `start`/`end` are opaque bounded strings.
 * No create/delete/title/attendee fields exist, and no approval field can
 * ever reach the model — approval happens strictly outside it.
 */
export const AGENT_CALENDAR_RESCHEDULE_PARAMETERS = Object.freeze({
  type: "object",
  properties: Object.freeze({
    referenceId: Object.freeze({
      type: "string",
      pattern: AGENT_RN_PATTERN,
    }),
    start: Object.freeze({ type: "string", minLength: 1, maxLength: 128 }),
    end: Object.freeze({ type: "string", minLength: 1, maxLength: 128 }),
  }),
  required: Object.freeze(["referenceId", "start", "end"]),
  additionalProperties: false,
}) as unknown as Record<string, unknown>;

/**
 * Explicit closed JSON parameter schema for `memory.search`: model-facing
 * `query` is required (1-500 code points), `limit` 1-8 default 5.
 * Output carries opaque session-scoped `mN` handles only, never raw ids.
 */
export const AGENT_MEMORY_SEARCH_PARAMETERS = Object.freeze({
  type: "object",
  properties: Object.freeze({
    query: Object.freeze({ type: "string", minLength: 1, maxLength: 500 }),
    limit: Object.freeze({
      type: "integer",
      minimum: 1,
      maximum: 8,
      default: 5,
    }),
  }),
  required: Object.freeze(["query"]),
  additionalProperties: false,
}) as unknown as Record<string, unknown>;

/**
 * Explicit closed JSON parameter schema for `memory.correct`: model-facing
 * `searchId` plus an optional explicit `mN` `handle`, with the user's
 * actual replacement text REQUIRED (1-2000 chars). Raw record ids are never
 * accepted. A missing handle binds only when the referenced search holds
 * exactly one candidate; multiple candidates without an explicit handle
 * return `needs_clarification` and stage nothing.
 */
export const AGENT_MEMORY_CORRECT_PARAMETERS = Object.freeze({
  type: "object",
  properties: Object.freeze({
    searchId: Object.freeze({ type: "string", minLength: 1, maxLength: 256 }),
    handle: Object.freeze({ type: "string", pattern: "^m[1-9][0-9]*$" }),
    correctionBody: Object.freeze({
      type: "string",
      minLength: 1,
      maxLength: 2000,
    }),
  }),
  required: Object.freeze(["searchId", "correctionBody"]),
  additionalProperties: false,
}) as unknown as Record<string, unknown>;

/**
 * Explicit closed JSON parameter schema for `memory.retire` /
 * `memory.reactivate`: model-facing `searchId` plus an optional explicit
 * `mN` `handle`. `correctionBody` is NOT a property, so the closed schema
 * (`additionalProperties: false`) rejects it instead of advertising an
 * argument these tools cannot accept.
 */
export const AGENT_MEMORY_RETIRE_PARAMETERS = Object.freeze({
  type: "object",
  properties: Object.freeze({
    searchId: Object.freeze({ type: "string", minLength: 1, maxLength: 256 }),
    handle: Object.freeze({ type: "string", pattern: "^m[1-9][0-9]*$" }),
  }),
  required: Object.freeze(["searchId"]),
  additionalProperties: false,
}) as unknown as Record<string, unknown>;

/**
 * Explicit closed JSON parameter schemas for the readonly autonomy tools
 * (`purpose.list` / `purpose.open` / `task.list` / `task.open`). The owned
 * session is derived server-side from the calling run: the model supplies
 * only filters (scope/status/kind/limit) or one owned record id, never a
 * session id. Lists are snippets-only server-side; `open` returns the full
 * original plus stored interpretation/provenance. Records are context,
 * never capability (see the system prompt boundary).
 */
export const AGENT_UUID_PATTERN =
  "^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$" as const;

export const AGENT_PURPOSE_LIST_PARAMETERS = Object.freeze({
  type: "object",
  properties: Object.freeze({
    scope: Object.freeze({
      type: "string",
      minLength: 1,
      maxLength: 128,
      description:
        'exact scope name such as "default"; omit to include every scope',
    }),
    status: Object.freeze({
      type: "string",
      enum: Object.freeze(["active", "superseded", "revoked", "achieved"]),
    }),
    kind: Object.freeze({
      type: "string",
      enum: Object.freeze([
        "goal",
        "preference",
        "constraint",
        "permission",
        "wish",
        "temporary_state",
      ]),
    }),
    limit: Object.freeze({
      type: "integer",
      minimum: 1,
      maximum: MAX_SEARCH_LIMIT,
      default: DEFAULT_SEARCH_LIMIT,
    }),
  }),
  required: Object.freeze([]),
  additionalProperties: false,
}) as unknown as Record<string, unknown>;

export const AGENT_PURPOSE_OPEN_PARAMETERS = Object.freeze({
  type: "object",
  properties: Object.freeze({
    purposeId: Object.freeze({
      type: "string",
      pattern: AGENT_UUID_PATTERN,
    }),
  }),
  required: Object.freeze(["purposeId"]),
  additionalProperties: false,
}) as unknown as Record<string, unknown>;

export const AGENT_TASK_LIST_PARAMETERS = Object.freeze({
  type: "object",
  properties: Object.freeze({
    scope: Object.freeze({
      type: "string",
      minLength: 1,
      maxLength: 128,
      description:
        'exact scope name such as "default"; omit to include every scope',
    }),
    status: Object.freeze({
      type: "string",
      enum: Object.freeze([
        "open",
        "in_progress",
        "held",
        "completed",
        "cancelled",
      ]),
    }),
    kind: Object.freeze({
      type: "string",
      enum: Object.freeze(["chat", "wish", "problem", "task"]),
    }),
    limit: Object.freeze({
      type: "integer",
      minimum: 1,
      maximum: MAX_SEARCH_LIMIT,
      default: DEFAULT_SEARCH_LIMIT,
    }),
  }),
  required: Object.freeze([]),
  additionalProperties: false,
}) as unknown as Record<string, unknown>;

export const AGENT_TASK_OPEN_PARAMETERS = Object.freeze({
  type: "object",
  properties: Object.freeze({
    taskId: Object.freeze({
      type: "string",
      pattern: AGENT_UUID_PATTERN,
    }),
  }),
  required: Object.freeze(["taskId"]),
  additionalProperties: false,
}) as unknown as Record<string, unknown>;

/**
 * Explicit closed JSON parameter schemas for the readonly learning tools
 * (`learning.list` / `learning.open`). The owned session is derived
 * server-side from the calling run: the model supplies only filters
 * (scope/status/kind/limit) or one owned hypothesis id, never a session
 * id. Lists are snippets-only server-side; `open` returns the full
 * original statement plus the explicit hypothesis label. Records are
 * context, never capability (see the system prompt boundary).
 */
export const AGENT_LEARNING_LIST_PARAMETERS = Object.freeze({
  type: "object",
  properties: Object.freeze({
    scope: Object.freeze({ type: "string", minLength: 1, maxLength: 128 }),
    status: Object.freeze({
      type: "string",
      enum: Object.freeze(["open", "supported", "refuted", "retired"]),
    }),
    kind: Object.freeze({
      type: "string",
      enum: Object.freeze(["method", "hypothesis"]),
    }),
    limit: Object.freeze({
      type: "integer",
      minimum: 1,
      maximum: MAX_SEARCH_LIMIT,
      default: DEFAULT_SEARCH_LIMIT,
    }),
  }),
  required: Object.freeze([]),
  additionalProperties: false,
}) as unknown as Record<string, unknown>;

export const AGENT_LEARNING_OPEN_PARAMETERS = Object.freeze({
  type: "object",
  properties: Object.freeze({
    hypothesisId: Object.freeze({
      type: "string",
      pattern: AGENT_UUID_PATTERN,
    }),
  }),
  required: Object.freeze(["hypothesisId"]),
  additionalProperties: false,
}) as unknown as Record<string, unknown>;

/**
 * Explicit closed JSON parameter schemas for the readonly handoff tools
 * (`handoff.list` / `handoff.open`). The owned session is derived
 * server-side from the calling run: the model supplies only a status
 * filter/limit or one owned handoff id, never a session id. There is NO
 * `handoff.*` write/propose/verify schema: the model can never create,
 * dispatch, verify, or record attempts (human HTTP only). Boundary flags
 * and budget labels are surfaced as recorded claims (never capability).
 */
export const AGENT_HANDOFF_LIST_PARAMETERS = Object.freeze({
  type: "object",
  properties: Object.freeze({
    status: Object.freeze({
      type: "string",
      enum: Object.freeze([
        "prepared",
        "dispatched",
        "reported",
        "verified",
        "failed",
        "cancelled",
      ]),
    }),
    limit: Object.freeze({
      type: "integer",
      minimum: 1,
      maximum: MAX_SEARCH_LIMIT,
      default: DEFAULT_SEARCH_LIMIT,
    }),
  }),
  required: Object.freeze([]),
  additionalProperties: false,
}) as unknown as Record<string, unknown>;

export const AGENT_HANDOFF_OPEN_PARAMETERS = Object.freeze({
  type: "object",
  properties: Object.freeze({
    handoffId: Object.freeze({
      type: "string",
      pattern: AGENT_UUID_PATTERN,
    }),
  }),
  required: Object.freeze(["handoffId"]),
  additionalProperties: false,
}) as unknown as Record<string, unknown>;

/**
 * Explicit closed JSON parameter schemas for the proposal-only
 * `purpose.propose` / `task.propose` (AV03): the model supplies only the
 * strict draft input (scope/draft-kind/kind/quote/interpretation, plus the
 * explicit parent for task drafts). Source identity (session/run/turn) is
 * ALWAYS server-derived from the calling run — no session/run/turn/source
 * fields exist — and NO date fields exist at all (strict objects reject
 * `deadline` / `validFrom` / `validUntil` before anything stages).
 */
export const AGENT_PURPOSE_PROPOSE_PARAMETERS = Object.freeze({
  type: "object",
  properties: Object.freeze({
    scope: Object.freeze({ type: "string", minLength: 1, maxLength: 128 }),
    draftKind: Object.freeze({
      type: "string",
      enum: Object.freeze(["casual", "wish", "problem", "task", "deadline"]),
    }),
    purposeKind: Object.freeze({
      type: "string",
      enum: Object.freeze([
        "goal",
        "preference",
        "constraint",
        "permission",
        "wish",
        "temporary_state",
      ]),
    }),
    sourceQuote: Object.freeze({
      type: "string",
      minLength: 1,
      maxLength: 2000,
    }),
    interpretation: Object.freeze({
      type: "string",
      minLength: 1,
      maxLength: 2000,
    }),
  }),
  required: Object.freeze([
    "scope",
    "draftKind",
    "purposeKind",
    "sourceQuote",
    "interpretation",
  ]),
  additionalProperties: false,
}) as unknown as Record<string, unknown>;

export const AGENT_TASK_PROPOSE_PARAMETERS = Object.freeze({
  type: "object",
  properties: Object.freeze({
    scope: Object.freeze({ type: "string", minLength: 1, maxLength: 128 }),
    draftKind: Object.freeze({
      type: "string",
      enum: Object.freeze(["casual", "wish", "problem", "task", "deadline"]),
    }),
    taskKind: Object.freeze({
      type: "string",
      enum: Object.freeze(["chat", "wish", "problem", "task"]),
    }),
    sourceQuote: Object.freeze({
      type: "string",
      minLength: 1,
      maxLength: 256,
    }),
    interpretation: Object.freeze({
      type: "string",
      minLength: 1,
      maxLength: 2000,
    }),
    parentPurposeId: Object.freeze({
      type: "string",
      pattern: AGENT_UUID_PATTERN,
    }),
    expectedParentVersion: Object.freeze({
      type: "integer",
      minimum: 1,
    }),
  }),
  required: Object.freeze([
    "scope",
    "draftKind",
    "taskKind",
    "sourceQuote",
    "interpretation",
    "parentPurposeId",
    "expectedParentVersion",
  ]),
  additionalProperties: false,
}) as unknown as Record<string, unknown>;

/**
 * Explicit closed JSON parameter schema for the proposal-only
 * `trial.propose`: the model supplies only the draft objective, acceptance
 * criteria, literal patch paths, operation, and a bounded expiry in
 * minutes. Session/profile/workspace/read-only-mode/caps/checks/expiry
 * instant are ALL server-derived; no approval or grant field exists.
 */
export const AGENT_TRIAL_PROPOSE_PARAMETERS = Object.freeze({
  type: "object",
  properties: Object.freeze({
    taskId: Object.freeze({
      type: "string",
      pattern: AGENT_UUID_PATTERN,
    }),
    objective: Object.freeze({
      type: "string",
      minLength: 1,
      maxLength: 8192,
    }),
    acceptance: Object.freeze({
      type: "array",
      items: Object.freeze({
        type: "string",
        minLength: 1,
        maxLength: 1024,
      }),
      minItems: 1,
      maxItems: 16,
    }),
    literalPatchPaths: Object.freeze({
      type: "array",
      items: Object.freeze({
        type: "string",
        minLength: 1,
        maxLength: 512,
      }),
      minItems: 1,
      maxItems: 16,
    }),
    operation: Object.freeze({
      type: "string",
      enum: Object.freeze([
        "investigate",
        "implement",
        "verify",
        "maintenance_trial",
      ]),
    }),
    expiryMinutes: Object.freeze({
      type: "integer",
      minimum: 10,
      maximum: 1440,
    }),
    possibleExternalDataConsent: Object.freeze({
      type: "boolean",
      default: false,
    }),
  }),
  required: Object.freeze([
    "taskId",
    "objective",
    "acceptance",
    "literalPatchPaths",
    "operation",
    "expiryMinutes",
  ]),
  additionalProperties: false,
}) as unknown as Record<string, unknown>;

/**
 * Explicit closed JSON parameter schema for the proposal-only
 * `learning.propose` (AV04): the model supplies only the strict draft
 * input (scope/kind/statement). Source identity (session/run/turn) is
 * ALWAYS server-derived from the calling run — no session/run/turn/source
 * fields exist — and NO status/source fields exist at all (strict objects
 * reject them before anything stages). Staged records are `open` + pending
 * and REQUIRE explicit human accept/reject.
 */
export const AGENT_LEARNING_PROPOSE_PARAMETERS = Object.freeze({
  type: "object",
  properties: Object.freeze({
    scope: Object.freeze({ type: "string", minLength: 1, maxLength: 128 }),
    kind: Object.freeze({
      type: "string",
      enum: Object.freeze(["method", "hypothesis"]),
    }),
    statement: Object.freeze({
      type: "string",
      minLength: 1,
      maxLength: 2000,
    }),
  }),
  required: Object.freeze(["scope", "kind", "statement"]),
  additionalProperties: false,
}) as unknown as Record<string, unknown>;

/**
 * Explicit closed JSON parameter schema for `web.search`, matching
 * `WebSearchToolInputSchema` (strict): `query` required (1-200 Unicode code
 * points), `language` optional (1-16), `time_range` closed enum, `top_k`
 * 1-8 default 5. Registered ONLY when web search is configured; the
 * kernel-owned guard still rejects exfiltration-shaped queries with the
 * fixed `web_query_rejected` code.
 */
export const AGENT_WEB_SEARCH_PARAMETERS = Object.freeze({
  type: "object",
  properties: Object.freeze({
    query: Object.freeze({ type: "string", minLength: 1, maxLength: 200 }),
    language: Object.freeze({
      type: "string",
      minLength: 1,
      maxLength: 16,
    }),
    time_range: Object.freeze({
      type: "string",
      enum: Object.freeze(["day", "week", "month", "year"]),
    }),
    top_k: Object.freeze({
      type: "integer",
      minimum: 1,
      maximum: MAX_WEB_TOP_K,
      default: DEFAULT_WEB_TOP_K,
    }),
  }),
  required: Object.freeze(["query"]),
  additionalProperties: false,
}) as unknown as Record<string, unknown>;

/**
 * Explicit closed JSON parameter schemas for the AGORA public-read/draft
 * tools. Registration remains gated by the broker registry (config), and
 * `agora.send` can only reference an exact human-approved payload hash.
 */
export const AGENT_AGORA_HELLO_PARAMETERS = Object.freeze({
  type: "object",
  properties: Object.freeze({}),
  required: Object.freeze([]),
  additionalProperties: false,
}) as unknown as Record<string, unknown>;

export const AGENT_AGORA_READ_THREAD_PARAMETERS = Object.freeze({
  type: "object",
  properties: Object.freeze({
    threadId: Object.freeze({
      type: "string",
      minLength: 1,
      maxLength: 128,
      pattern: "^[A-Za-z0-9_-]+$",
    }),
  }),
  required: Object.freeze(["threadId"]),
  additionalProperties: false,
}) as unknown as Record<string, unknown>;

export const AGENT_AGORA_PROPOSE_THREAD_PARAMETERS = Object.freeze({
  type: "object",
  properties: Object.freeze({
    title: Object.freeze({ type: "string", minLength: 1, maxLength: 200 }),
    body: Object.freeze({ type: "string", minLength: 1, maxLength: 10000 }),
  }),
  required: Object.freeze(["title", "body"]),
  additionalProperties: false,
}) as unknown as Record<string, unknown>;

export const AGENT_AGORA_PROPOSE_REPLY_PARAMETERS = Object.freeze({
  type: "object",
  properties: Object.freeze({
    threadId: Object.freeze({
      type: "string",
      minLength: 1,
      maxLength: 128,
      pattern: "^[A-Za-z0-9_-]+$",
    }),
    body: Object.freeze({ type: "string", minLength: 1, maxLength: 10000 }),
  }),
  required: Object.freeze(["threadId", "body"]),
  additionalProperties: false,
}) as unknown as Record<string, unknown>;

export const AGENT_AGORA_STATUS_PARAMETERS = Object.freeze({
  type: "object",
  properties: Object.freeze({
    proposalId: Object.freeze({
      type: "string",
      pattern:
        "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$",
    }),
    status: Object.freeze({
      type: "string",
      enum: Object.freeze([
        "pending",
        "approved",
        "rejected",
        "sending",
        "sent",
        "unknown",
        "failed",
      ]),
    }),
  }),
  required: Object.freeze([]),
  additionalProperties: false,
}) as unknown as Record<string, unknown>;

export const AGENT_AGORA_SEND_PARAMETERS = Object.freeze({
  type: "object",
  properties: Object.freeze({
    proposalId: Object.freeze({
      type: "string",
      pattern:
        "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$",
    }),
    payloadHash: Object.freeze({
      type: "string",
      pattern: "^[0-9a-f]{64}$",
    }),
  }),
  required: Object.freeze(["proposalId", "payloadHash"]),
  additionalProperties: false,
}) as unknown as Record<string, unknown>;

/**
 * Explicit closed JSON parameter schema for the comparison CLI's
 * `experiment.read`, matching its strict `{ key }` input and doc-key
 * grammar. The tool is advertised only when the broker registry actually
 * contains it; production registries remain the availability gate.
 */
export const AGENT_EXPERIMENT_DOCS_READ_PARAMETERS = Object.freeze({
  type: "object",
  properties: Object.freeze({
    key: Object.freeze({
      type: "string",
      pattern: "^[a-z][a-z0-9_-]{0,63}$",
    }),
  }),
  required: Object.freeze(["key"]),
  additionalProperties: false,
}) as unknown as Record<string, unknown>;

/**
 * Broker-visible M1 tools the agent may advertise, each with its explicit
 * closed parameter schema. Unknown/unregistered names are never advertised:
 * `buildAgentToolDefinitions` skips descriptors outside this map.
 */
const AGENT_BROKER_TOOL_PARAMETERS: Readonly<
  Record<string, Record<string, unknown>>
> = {
  "calendar.search": AGENT_CALENDAR_SEARCH_PARAMETERS,
  "markdown.search": AGENT_MARKDOWN_SEARCH_PARAMETERS,
  "web.search": AGENT_WEB_SEARCH_PARAMETERS,
  "agora.hello": AGENT_AGORA_HELLO_PARAMETERS,
  "agora.read_thread": AGENT_AGORA_READ_THREAD_PARAMETERS,
  "agora.propose_thread": AGENT_AGORA_PROPOSE_THREAD_PARAMETERS,
  "agora.propose_reply": AGENT_AGORA_PROPOSE_REPLY_PARAMETERS,
  "agora.status": AGENT_AGORA_STATUS_PARAMETERS,
  "agora.send": AGENT_AGORA_SEND_PARAMETERS,
  // Broker ToolDescriptor names are strict `namespace.verb`, so the compare
  // CLI registers its doc-key contract under the one-dot `experiment.read`.
  "experiment.read": AGENT_EXPERIMENT_DOCS_READ_PARAMETERS,
  "reference.open": AGENT_REFERENCE_OPEN_PARAMETERS,
  "reference.refresh": AGENT_REFERENCE_REFRESH_PARAMETERS,
  "reference.related": AGENT_REFERENCE_RELATED_PARAMETERS,
  "memory.search": AGENT_MEMORY_SEARCH_PARAMETERS,
  "purpose.list": AGENT_PURPOSE_LIST_PARAMETERS,
  "purpose.open": AGENT_PURPOSE_OPEN_PARAMETERS,
  "task.list": AGENT_TASK_LIST_PARAMETERS,
  "task.open": AGENT_TASK_OPEN_PARAMETERS,
  "learning.list": AGENT_LEARNING_LIST_PARAMETERS,
  "learning.open": AGENT_LEARNING_OPEN_PARAMETERS,
  "handoff.list": AGENT_HANDOFF_LIST_PARAMETERS,
  "handoff.open": AGENT_HANDOFF_OPEN_PARAMETERS,
};

/**
 * C17 proposal-only write tools the agent may advertise, each with an
 * explicit closed parameter schema. Membership here is the closed allowlist
 * of exactly the configured proposal descriptors: a `write`-category broker
 * descriptor with no entry in this map is NEVER advertised, and dedicated
 * Action execution tools do not exist at all. Currently exactly the
 * `calendar.reschedule` proposal-only staging contract.
 */
const AGENT_PROPOSAL_TOOL_PARAMETERS: Readonly<
  Record<string, Record<string, unknown>>
> = {
  [CALENDAR_RESCHEDULE_TOOL_NAME]: AGENT_CALENDAR_RESCHEDULE_PARAMETERS,
  "memory.correct": AGENT_MEMORY_CORRECT_PARAMETERS,
  "memory.retire": AGENT_MEMORY_RETIRE_PARAMETERS,
  "memory.reactivate": AGENT_MEMORY_RETIRE_PARAMETERS,
  "purpose.propose": AGENT_PURPOSE_PROPOSE_PARAMETERS,
  "task.propose": AGENT_TASK_PROPOSE_PARAMETERS,
  "trial.propose": AGENT_TRIAL_PROPOSE_PARAMETERS,
  "learning.propose": AGENT_LEARNING_PROPOSE_PARAMETERS,
};

/** Deep copy one advertised parameter schema (callers cannot mutate it). */
function copyParameters(
  schema: Record<string, unknown>,
): Record<string, unknown> {
  return JSON.parse(JSON.stringify(schema)) as Record<string, unknown>;
}

/**
 * Build the advertised tool list from immutable broker descriptor snapshots
 * (see `ToolBroker.describeTools`) in registration order plus the reserved
 * `answer.submit` terminal protocol last.
 *
 * - Descriptions come from the real `ToolDescriptor.description` (never a
 *   generic `Kernel tool <name>` fallback).
 * - Parameters are the explicit closed schemas above (never
 *   `additionalProperties: true`): every advertised ordinary tool carries
 *   `additionalProperties: false` with exact required/defaults/enums/ranges.
 * - Unknown tools (no explicit schema) are skipped, never advertised.
 * - `answer.submit` stays separately defined and non-Broker (terminal
 *   protocol, bypasses ToolBroker and the tool budget).
 */
export function buildAgentToolDefinitions(
  brokerTools: readonly ToolDescriptor[],
): ToolDefinition[] {
  const tools: ToolDefinition[] = [];
  for (const descriptor of brokerTools) {
    // Trusted exposure gate:
    // - any `read` tool requires an explicit closed parameter schema;
    // - C17: a non-`read` category is advertised ONLY when it is a
    //   configured proposal-only descriptor (staging, never execution).
    //   No write/sensitive/unclassified tool outside the proposal map can
    //   ever be advertised, even when the broker would deny execution.
    const parameters =
      descriptor.category === "read"
        ? AGENT_BROKER_TOOL_PARAMETERS[descriptor.name]
        : AGENT_PROPOSAL_TOOL_PARAMETERS[descriptor.name];
    if (parameters === undefined) {
      continue;
    }
    tools.push({
      name: descriptor.name,
      description: descriptor.description,
      parameters: copyParameters(parameters),
    });
  }
  tools.push(answerSubmitToolDefinition());
  return tools;
}
