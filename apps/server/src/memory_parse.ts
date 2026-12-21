// Pure memory helpers: constants, exported types, error classes, and
// parsing/normalization helpers shared by memory service and other modules.
// No runtime state or service factory lives here.

import { createHash } from "node:crypto";
import {
  isCanonicalIsoInstant,
  type KernelRepository,
} from "@companion/kernel";
import type { ModelGateway } from "@companion/model-local";
import type { BackgroundResourceGate } from "./background_resource.js";
import {
  type ExtractionBodyDowngrade,
  extractionBodyDowngrade,
  isGroundedExtractionQuote,
  unescapeExtractionDelimiters,
} from "./extraction_grounding.js";
import type { ServerLogger } from "./logger.js";
import type {
  callMemoryCli,
  MemoryCliAddress,
  MemoryCliFailureCode,
} from "./memory_cli.js";
import { isRecord } from "./type_guards.js";

/** Long-budget deadline for one idle distill CLI call (bounded, abortable). */
export const MEMORY_DISTILL_TIMEOUT_MS = 120_000;
/**
 * SEPARATE budget for the post-completion extraction MODEL call (bounded,
 * abortable). Never the CLI `timeoutMs`: a local reasoning model (e.g.
 * Gemma with reasoning enabled) routinely exceeds one CLI-call deadline,
 * and bounding the extraction by the CLI timeout aborted every attempt.
 * Default equals the existing distill step budget; configurable via
 * `COMPANION_MEMORY_JSON` `extractTimeoutMs` (bounds 5000..300000).
 */
export const MEMORY_EXTRACT_TIMEOUT_MS = 120_000;
export const MIN_MEMORY_EXTRACT_TIMEOUT_MS = 5000;
export const MAX_MEMORY_EXTRACT_TIMEOUT_MS = 300_000;
/** Max outbox jobs executed per drain tick (bounded work). */
export const MEMORY_DRAIN_BATCH = 5;
/**
 * Decision (I) "store every turn": bounded idle-window re-cultivation for a
 * run whose extraction was PREEMPTED by foreground activity. After this many
 * retried-then-re-aborted attempts the run gives up with an honest
 * diagnostic (never an infinite loop, never a reset counter); STOP/shutdown
 * aborts never re-schedule at all (no late writes).
 */
export const MEMORY_EXTRACT_RETRY_MAX_ATTEMPTS = 5;
/** Max CLI attempts per outbox job before it stays failed (no infinite retry). */
export const MEMORY_JOB_MAX_ATTEMPTS = 8;
/** Bounds for extraction inputs/outputs (code points). */
export const MEMORY_EXTRACT_INPUT_MAX_CP = 2000;
export const MEMORY_EXTRACT_BODY_MAX_CP = 2000;
export const MEMORY_EXTRACT_MAX_ITEMS = 16;
/**
 * Max length of the verbatim `evidence` quote a model may attach to a
 * `user_fact` item (code points). Longer/missing/invalid evidence is not a
 * hard parse error: the item is kept and downgraded to `model_inference`.
 */
export const MEMORY_EXTRACT_EVIDENCE_MAX_CP = 500;
/**
 * Max length of the persisted `evidence` quote on a `user_fact` item
 * (code points). Remind#41 stores this next to the record; longer grounding
 * quotes are truncated at a code-point boundary before they are sent.
 */
export const MEMORY_EVIDENCE_MAX_CP = 400;
/**
 * Derived topic bounds (remind PR #29): each memory may carry 0..3 short
 * general-category nouns (1..12 code points after NFKC+trim). Remind's
 * record tags are bounded by `tagsMax` (default 5), so extraction topics
 * are sliced before they ride `record.remember` as tags.
 */
export const MEMORY_TOPIC_MAX = 3;
export const MEMORY_TOPIC_MAX_CP = 12;
export const MEMORY_REMIND_TAGS_MAX = 5;
/** Bounded topic backfill page per idle tick (topic.pending limit). */
export const MEMORY_TOPIC_BACKFILL_LIMIT = 8;
/**
 * Bounded activation preview page per idle tick (remind cap is 200).
 * Consolidation does NOT send a limit: remind's `consolidate.batchMax`
 * (default 5) rejects a larger limit with LIMIT_EXCEEDED, so the CLI
 * applies its configured batch size.
 */
export const MEMORY_ACTIVATION_LIMIT = 20;
export const MEMORY_EVENT_BODY_MAX_CP = 4000;
/**
 * Code-point chunk size for raw originals. Remind's default rawBodyMaxCp is
 * 8000; 7000 leaves JSON/protocol headroom while avoiding ANY silent
 * truncation of a user turn or assistant answer. Longer text is stored as
 * ordered chunks (docId + seq), never sliced away.
 */
export const MEMORY_RAW_CHUNK_CP = 7000;
export const MEMORY_RECALL_QUERY_MAX_CP = 500;
/** Split a raw original into ordered non-empty code-point chunks. */
export function splitRawChunks(text: string): string[] {
  const chars = Array.from(text);
  const chunks: string[] = [];
  for (let i = 0; i < chars.length; i += MEMORY_RAW_CHUNK_CP) {
    chunks.push(chars.slice(i, i + MEMORY_RAW_CHUNK_CP).join(""));
  }
  return chunks;
}

/** Fixed provenance source stamped on Companion-written events/records. */
export const MEMORY_PROVENANCE_SOURCE = "companion:conversation";
/** Fixed audit runId marker for pre-answer recall calls (never a real run). */
export const MEMORY_RECALL_RUN_MARKER = "companion-recall";

/** Fixed privacy origin stamped on Companion-written events/records. */
export const MEMORY_PRIVACY_ORIGIN_CONVERSATION = "conversation";
/** Raw originals may contain sensitive content; fail closed by default. */
export const MEMORY_PRIVACY_SENSITIVITY_SENSITIVE = "sensitive" as const;
export type MemoryPrivacySensitivity = "normal" | "sensitive";

/**
 * Provenance kind on recalled items (F-I01-04). Additive remind field: the
 * extraction kinds are carried as facts/inferences, and `correction`
 * (remind#16) is carried as its own kind and inference-framed downstream —
 * never presented as a fact (F-I01-01/F-I01-04).
 */
export type MemoryRecallItemKind =
  | "user_fact"
  | "model_inference"
  | "summary"
  | "correction";

/** Recall `vector` mode (remind#16, metadata only, never content). */
export type MemoryRecallVector = "disabled" | "used" | "unavailable";

/**
 * One recalled item passed through the recall hook to the agent (kernel
 * `AgentMemorySnippet` shape with additive provenance fields).
 */
export interface MemoryRecallItem {
  readonly recordId: string;
  /** Remind recall id binding this exposure (server-side only). */
  readonly recallId: string;
  readonly snippet: string;
  /** Provenance kind, or undefined when absent or an unknown value. */
  readonly kind?: MemoryRecallItemKind;
  /** Positive safe-integer revision, or undefined when absent/invalid. */
  readonly revision?: number;
  /** Remind record creation instant (ISO-8601), when present and valid. */
  readonly createdAt?: string;
  /** Persisted verbatim quote for a user_fact (remind#41), when present. */
  readonly evidence?: string;
}

/**
 * Explicit management bounds (closed, deterministic).
 *
 * - Search returns at most 8 opaque handles (`m1..mN` in CLI order);
 *   queries are 1..500 code points; correction replacements are 1..2000.
 * - Handles are valid only within the (sessionId, searchId) that created
 *   them: cross-session/cross-scope use fails closed, and historical
 *   snapshots are never rebound to latest memory.
 * - Fixed remind reason codes for explicit user actions: retire stages
 *   `NO_LONGER_USEFUL`, reactivate stages `USER_REQUESTED`. Corrections
 *   always use `kind: "correction"` (never faked as remember/link, never
 *   retired via feedback).
 */
export const MEMORY_SEARCH_LIMIT_MAX = 8;
export const MEMORY_SEARCH_QUERY_MAX_CP = 500;
export const MEMORY_CORRECTION_BODY_MAX_CP = 2000;
export const MEMORY_RETIRE_REASON = "NO_LONGER_USEFUL";
export const MEMORY_REACTIVATE_REASON = "USER_REQUESTED";
export const MEMORY_CORRECT_KIND = "correction";
/**
 * Graph projection bounds (explicit read-only view; never heats):
 * 500 nodes / 4000 edges per response, `graph.page` fetched with a bounded
 * page limit until done or the node cap is reached.
 */
export const MEMORY_GRAPH_NODE_MAX = 500;
export const MEMORY_GRAPH_EDGE_MAX = 4000;
/**
 * `graph.page` default page size. remind's `graphLimitMax` defaults to
 * `rangeLimitMax` (50); a larger limit is LIMIT_EXCEEDED, so the default
 * must stay within that bound. The service still stops at the node cap.
 */
export const MEMORY_GRAPH_PAGE_LIMIT_DEFAULT = 50;
/** Hard stop for a misbehaving remind cursor loop (fixed failure). */
export const MEMORY_GRAPH_PAGE_MAX = 100;
/**
 * Global reads allowed when a concurrent store write flips graph.version
 * between the version probe and a page. Two attempts absorb the write
 * without ever looping unbounded.
 */
export const MEMORY_GRAPH_VERSION_ATTEMPTS = 2;
export const MEMORY_GRAPH_LABEL_MAX_CP = 512;
/**
 * Memory-content statistics (read-only panel). `record.stats` (remind#42) is
 * the preferred source: one read-only aggregate call with active kind/status
 * counts plus the active importance distribution. Older remind versions
 * reject the unknown op with BAD_REQUEST; the service then latches
 * "stats unsupported" for the process and falls back to bounded
 * `record.list` pages (no importance) with no further stats attempts.
 * `record.list` has no cursor (only `until`), so each status walks
 * newest -> oldest with a fixed row cap; reaching the cap sets `truncated`.
 * The result is cached server-side for five minutes with single-flight so
 * auto-refreshing views do not spawn a CLI child per request.
 */
export const MEMORY_STATS_CACHE_TTL_MS = 300_000;
export const MEMORY_STATS_ACTIVE_ROW_CAP = 300;
export const MEMORY_STATS_STATUS_ROW_CAP = 100;
/** First requested page size; remind may answer LIMIT_EXCEEDED. */
export const MEMORY_STATS_PAGE_LIMIT_CANDIDATES: readonly number[] = [
  100, 25, 10, 5, 1,
];
/** Closed extraction kinds (remind RECORD_KINDS subset we ever write). */
export const EXTRACT_KINDS: ReadonlySet<string> = new Set([
  "user_fact",
  "model_inference",
  "summary",
]);
/**
 * Closed recall kinds (remind#16): everything extraction may write, plus
 * `correction`, which extraction never emits but recall may deliver. Only
 * `user_fact` is ever presented as a fact; `correction` is stored with its
 * own kind and inference-framed downstream.
 */
const RECALL_KINDS: ReadonlySet<string> = new Set([
  "user_fact",
  "model_inference",
  "summary",
  "correction",
]);

/** Closed extraction sensitivities (F-I01-05 P5; undecidable -> sensitive). */
export const EXTRACT_SENSITIVITIES: ReadonlySet<string> = new Set([
  "normal",
  "sensitive",
]);

/** Closed recall vector modes (remind#16; invalid -> absent, metadata only). */
const RECALL_VECTORS: ReadonlySet<string> = new Set([
  "disabled",
  "used",
  "unavailable",
]);

/**
 * Fixed extraction system instruction (deterministic, no conversation).
 * Store-everything policy (decision 2026-10-20: selection happens only at
 * recall time): EVERY turn with non-empty user content yields EXACTLY one
 * `summary` item (concise Japanese digest of the turn — topic, what the
 * user said/asked, what was answered; no judgement of importance) PLUS
 * every user-stated detail as its own `user_fact` (no importance filter:
 * preferences, things mentioned, question topics, events, opinions) PLUS
 * turn-grounded tendencies as `model_inference`. Closed policy kept:
 * user-stated -> user_fact, turn-grounded tendencies -> model_inference,
 * nothing ever phrased as a durable trait from a momentary feeling, no
 * secrets, fail-closed sensitivity.
 */
export const MEMORY_EXTRACT_SYSTEM_PROMPT =
  "Extract memories from the conversation as strict JSON only. " +
  "Respond with exactly one JSON object of the form " +
  '{"memories":[{"body":"...","kind":"...","sensitivity":"...",' +
  '"evidence":"...","topics":["..."]}]} where kind ' +
  "is one of user_fact, model_inference, summary and sensitivity is one of " +
  'normal, sensitive. Each user_fact item MUST also include "evidence": ' +
  "an exact, verbatim, contiguous quote copied from inside the " +
  "<user_message> element that directly supports the body (at most 500 " +
  "characters). Do not paraphrase, translate, correct, or quote from the " +
  "<assistant_message>; omit evidence (or use an empty string) for " +
  "summary and model_inference items. " +
  "Speaker rule: user_fact is ONLY for facts, preferences, plans, " +
  "experiences, or question topics that the USER explicitly stated in " +
  "<user_message>. Anything that appears only in <assistant_message> " +
  "(suggestions, examples, assumptions, interpretations, or the " +
  "assistant's own claims) is NOT a user fact: either omit it or label it " +
  "model_inference. Never restate an assistant claim as a user preference " +
  "or user fact, and never infer evidence for the user from assistant " +
  'wording. Each item MAY also include optional "topics": ' +
  "an array of 0-3 short general-category nouns in the conversation " +
  "language. Topics are categories, not names: replace product, brand, " +
  "person, and place names with the general category they belong to " +
  "(e.g. 「iPhone 15のカメラ」 -> 「スマートフォン」「カメラ」). " +
  "Each topic is 1-12 characters, no sentences; omit topics when none " +
  "apply. " +
  "The conversation is usually Japanese: write each body as a short, " +
  "self-contained Japanese sentence starting with the subject (e.g. " +
  "ユーザーは…) that makes sense on its own. " +
  "Resolve every relative date or time (今日, 明日, 昨日, 一昨日, " +
  "今週の金曜日, 来月, 来週, 先月…) against the current date/time given " +
  "in the user message, and write the resulting ABSOLUTE date " +
  "(YYYY-MM-DD, with the weekday when useful) into the body. " +
  "For any dated event, plan, or schedule include its absolute date. " +
  "Never store a bare relative date without the resolved absolute date. " +
  "ALWAYS include EXACTLY ONE kind=summary item first: a concise Japanese " +
  "summary of THIS turn — the topic, what the user said or asked, and what " +
  "was answered. No judgement of importance: even greetings, small talk " +
  "and one-line questions get a summary. " +
  "Then add ONE user_fact item for EVERY detail the USER explicitly " +
  "stated or asked about in this turn, with no filter of usefulness: " +
  "stated likes, dislikes and preferences (e.g. 好きなバイクの車種・メーカー), " +
  "interests and hobbies, things the user owns or uses, habits and " +
  "routines, plans and goals, events that happened, opinions, momentary " +
  "conditions or feelings the user reported (phrased as what the user " +
  "said today, never as a durable personality trait), and the topics of " +
  "the user's questions. One fact per item: split a multi-part turn into " +
  "separate items. " +
  "Then add at most a few model_inference items: a tendency YOU infer " +
  "from what the user said in THIS turn (e.g. ネイキッド系のバイクを好む傾向が" +
  "ある) — phrase it as a tendency, not certainty, grounded only in this " +
  "turn's words. " +
  "Never store secrets, credentials, or passwords. " +
  "Decide sensitivity at the same step that decides kind: mark sensitive " +
  "anything personal, identifying, credential-like, or touching health, " +
  "finance, relationships, or precise location, or otherwise non-public; " +
  "when undecidable, use sensitive. " +
  "At most 16 items total. No prose, no markdown, JSON only.";

/**
 * Fixed idle topic-backfill system instruction (remind PR #29). Same
 * general-category naming rule as extraction: product/brand/person/place
 * names become the category they belong to, never the name itself. The
 * examples are deliberately generic (no corpus-specific vocabulary). Strict
 * JSON only: `{"topics":[...]}` with 1..3 topics.
 */
export const MEMORY_TOPIC_SYSTEM_PROMPT =
  "Assign 1-3 short general-category topic nouns to the memory. " +
  'Respond with strict JSON only: {"topics":["..."]} with no other ' +
  "keys, no prose, and no markdown. Write topics in the conversation " +
  "language (usually Japanese). Replace product, brand, person, and place " +
  "names with the general category they belong to; for example " +
  "「iPhone 15のカメラ」 -> 「スマートフォン」「カメラ」. Each topic is " +
  "1-12 characters; use common category nouns only, never sentences.";

export interface MemoryServiceOptions {
  readonly address: MemoryCliAddress;
  readonly scope: string;
  readonly recallLimit: number;
  readonly idleMs: number;
  readonly repo: KernelRepository;
  /** Existing LOCAL gateway for structured extraction; null means no extraction. */
  readonly gateway: ModelGateway | null;
  /** Model identifier sent with extraction chat requests (1..256 chars). */
  readonly model: string;
  readonly logger?: ServerLogger;
  readonly now?: () => number;
  /** Injectable CLI call (tests). Defaults to the real bounded client. */
  readonly cliCall?: typeof callMemoryCli;
  /** Injectable distill deadline (tests). Defaults to MEMORY_DISTILL_TIMEOUT_MS. */
  readonly distillTimeoutMs?: number;
  /**
   * SEPARATE extraction model-call budget in ms (tests/bootstrap).
   * Defaults to MEMORY_EXTRACT_TIMEOUT_MS; bounds 5000..300000. Never
   * applied to the CLI `timeoutMs` (address.timeoutMs stays untouched).
   */
  readonly extractTimeoutMs?: number;
  /**
   * `graph.page` page size for the global projection (bounded, tests).
   * Defaults to MEMORY_GRAPH_PAGE_LIMIT_DEFAULT; the service still stops at
   * MEMORY_GRAPH_NODE_MAX regardless.
   */
  readonly graphPageLimit?: number;
  /**
   * Configured IANA time zone (COMPANION_TIME_ZONE). Used as the extraction
   * fallback when a Turn has no frozen temporal; the Turn's frozen temporal
   * wins whenever present.
   */
  readonly timeZone?: string;
  /**
   * Shared background admission (server-owned, bootstrap-injected). When
   * present, post-completion extraction admits ONE unit at a time against
   * the shadow worker, and each automatic `maintain.distill` execution
   * admits the same unit at its own boundary inside `drainOnce` — whatever
   * tick launched it (completion, recovery, idle). Busy/closed skips ONLY
   * the automatic execution with an honest fixed diagnostic (durable
   * pending, attempts unchanged); explicit user-authorized manage work
   * always drains. Absent (default) preserves the legacy ungated behavior.
   * Foreground paths (recall/search/stage) never consult this gate.
   */
  readonly background?: BackgroundResourceGate | null;
  /**
   * Send the optional `evidence` quote on `record.remember` (remind#41).
   * Defaults to true: the pinned remind CLI supports it. Set false to skip
   * the quote up front while running a remind build older than remind#41,
   * whose strict `record.remember` params reject the unknown key with
   * BAD_REQUEST. An older build is also handled at runtime: a BAD_REQUEST
   * on a remember that carried evidence is retried once without it, and the
   * unsupported state is latched for the process (so later remembers omit
   * the quote). Either way a user fact is still stored, just without the
   * original words.
   */
  readonly sendEvidence?: boolean;
}

/** Closed kind counts for ACTIVE records (the only kinds extracted/written). */
export interface MemoryStatsByKind {
  readonly user_fact: number;
  readonly model_inference: number;
  readonly summary: number;
  readonly correction: number;
}

/** Closed status counts (remind record statuses). */
export interface MemoryStatsByStatus {
  readonly active: number;
  readonly retired: number;
  readonly superseded: number;
  readonly archived: number;
}

/** One importance histogram bucket from `record.stats` (`lt` exclusive). */
export interface MemoryStatsImportanceBucket {
  readonly lt: number;
  readonly count: number;
}

/**
 * Active-record importance distribution from `record.stats`. `scored` counts
 * records whose stored importance matches the CURRENT bodyHash; `unscored`
 * counts active records with no fresh score. Bucket counts sum to `scored`.
 */
export interface MemoryStatsImportance {
  readonly scored: number;
  readonly unscored: number;
  readonly buckets: readonly MemoryStatsImportanceBucket[];
}

/**
 * Aggregated memory-content statistics. Numbers only: no snippets, ids, or
 * scopes ever leave the service. `truncated` is true when any status row cap
 * was reached, so `byKind` is a lower bound for active records. `importance`
 * is absent when the older paged `record.list` fallback was used.
 */
export interface MemoryStats {
  readonly byKind: MemoryStatsByKind;
  readonly byStatus: MemoryStatsByStatus;
  readonly importance?: MemoryStatsImportance;
  /** Epoch ms when this snapshot was collected. */
  readonly computedAt: number;
  readonly truncated: boolean;
}

export interface MemoryService {
  /** Pre-answer recall hook for the agent (fail-open: never throws). */
  readonly recallHook: {
    readonly scope: string;
    recall(
      query: string,
      signal: AbortSignal,
      /**
       * Additive (I01-06): optional kernel status sink. When provided, the
       * hook reports the fixed CLI failure code (metadata only, closed set)
       * before resolving memoryless; success reports nothing.
       */
      onFailure?: (code: MemoryCliFailureCode) => void,
    ): Promise<ReadonlyArray<MemoryRecallItem>>;
  };
  /** Foreground activity: preempts an in-flight idle drain. */
  notifyForeground(): void;
  /**
  /** Post-settlement hook: only completed + currently-selected runs cultivate. */
  onRunCompleted(runId: string): void;
  start(): void;
  stop(): Promise<void>;
  /** Execute one bounded drain tick (startup recovery + tests). */
  drainOnce(): Promise<{ executed: number }>;
  /**
   * Explicit user-directed search over active+retired (archived/superseded
   * excluded by remind `record.search`). Persists an immutable per-handle
   * snapshot and returns opaque session-scoped `mN` handles, never raw
   * canonical ids. Search never heats, reactivates, or grants feedback:
   * explicit search/open/mere UI display never calls `record.feedback`.
   * `runId` is an optional originating binding: null mints a run-less
   * read-only snapshot (mutations still require an owned Run).
   */
  searchMemories(input: {
    sessionId: string;
    runId: string | null;
    query: string;
    limit?: number;
    signal?: AbortSignal;
  }): Promise<MemorySearchResult>;
  /**
   * Read-only content statistics for the configured scope: active counts by
   * kind, counts by status, cached for five minutes (single-flight). Never
   * returns record bodies, ids, or scopes.
   */
  getMemoryStats(): Promise<MemoryStats>;
  /**
   * Confirmation detail for one bound handle: the immutable cited snapshot
   * (what the user/model saw) kept DISTINCT from the CURRENT
   * content/provenance/status re-read live via `record.get`. Never heats.
   */
  getMemoryDetail(input: {
    sessionId: string;
    searchId: string;
    handle: string;
  }): Promise<MemoryDetailResult>;
  /**
   * Global graph projection (`graph.version` + `graph.page`): bounded
   * paging (≤500 nodes), version-cached raw traversal, edges restricted to
   * returned nodes, and opaque handles minted into one durable graph search
   * per (session, scope). Read-only: never feedback/heat. `runId` is the
   * originating run when the session has one; null mints a run-less browse
   * snapshot (still session-scoped).
   */
  getMemoryGraphGlobal(
    sessionId: string,
    input: {
      includeRetired?: boolean;
      runId: string | null;
      signal?: AbortSignal;
    },
  ): Promise<MemoryGraphResult>;
  /**
   * Local graph projection (`graph.local`): `searchId`+`handle` resolve to
   * the exact historical snapshot record (session-bound, never rebound),
   * then depth 1|2 traversal is mapped to graph handles with `center` set.
   */
  getMemoryGraphLocal(
    sessionId: string,
    input: {
      searchId: string;
      handle: string;
      depth?: 1 | 2;
      runId: string | null;
      signal?: AbortSignal;
    },
  ): Promise<MemoryGraphResult>;
  /**
   * Episodic reference layer (read-only, summaries only): bounded session
   * episode list and one episode's bounded window summaries. Never heats.
   */
  getMemoryEpisodes(input: {
    limit?: number;
    cursor?: string;
  }): Promise<MemoryEpisodesResult>;
  getMemoryEpisodeWindows(input: {
    episodeKey: string;
    limit?: number;
    cursor?: string;
  }): Promise<MemoryEpisodeWindowsResult>;
  /**
   * Stage one management mutation through the durable outbox (queued, never
   * applied here). Corrections chain a NEW raw source `event.append`
   * carrying the user's actual replacement, then a real `record.correct`
   * preserving old history (replay recovers the event first, never
   * duplicate revisions). Ambiguous targets stage NOTHING.
   */
  stageMemoryMutation(input: {
    sessionId: string;
    runId: string;
    kind: "record.correct" | "record.retire" | "record.reactivate";
    searchId: string;
    handle?: string;
    correctionBody?: string;
    idempotencyKey: string;
    signal?: AbortSignal;
    /**
     * Server-known caller origin. True ONLY for the trusted USER UI
     * selection path (HTTP route hardcodes it); the model tool path always
     * passes false (hardcoded in bootstrap, never read from model args).
     * A model-controlled flag must never set this.
     */
    trustedSelection?: boolean;
  }): Promise<MemoryStageOutcome>;
  /** Durable 202-ack operation status read (session-ownership enforced). */
  getMemoryOperation(
    sessionId: string,
    operationId: string,
  ): MemoryOperationStatus | null;
  /**
   * Per-run recall exposure for answer citations (`mN`): the exact snippet
   * the model saw during ONE run, or null when the citation is not bound
   * to that run's exposure in this session. I04: the pinned revision and
   * provenance kind are included (null = unknown/pre-I04).
   */
  getMemoryRecallExposure(input: {
    sessionId: string;
    runId: string;
    citation: string;
  }): {
    runId: string;
    citation: string;
    snippet: string;
    revision: number | null;
    kind: "user_fact" | "model_inference" | "summary" | "correction" | null;
  } | null;
  /**
   * Draining replay identity: recompute the immutable request hash for an
   * incoming same-key mutation without staging, or null when unverifiable.
   */
  hashDrainingReplay(input: {
    kind: "record.correct" | "record.retire" | "record.reactivate";
    sessionId: string;
    searchId: string;
    handle?: string;
    correctionBody?: string;
  }): { requestHash: string; recordId: string } | null;
}

/** One opaque search hit: handle + snippet + status (no raw ids). */
export interface MemorySearchHit {
  readonly handle: string;
  readonly snippet: string;
  readonly status: "active" | "retired";
  /** Record creation instant (canonical ISO), when remind returned it. */
  readonly createdAt?: string;
}

export interface MemorySearchResult {
  readonly searchId: string;
  readonly hits: readonly MemorySearchHit[];
}

/** One graph node with an opaque session-scoped handle (never a raw id). */
export interface MemoryGraphNodeResult {
  readonly handle: string;
  readonly label: string;
  readonly status: "active" | "retired";
  readonly kind: string;
  /** Derived general-category topics (≤3, each ≤12 cp); omitted when empty. */
  readonly topics?: readonly string[];
  /** Remind record creation instant (canonical ISO), when present. */
  readonly createdAt?: string;
}

export interface MemoryGraphEdgeResult {
  readonly from: string;
  readonly to: string;
  readonly kind: "related" | "consolidation" | "similar";
}

/** Raw remind graph node (record id is server-only, never serialized). */
export interface RawGraphNode {
  id: string;
  label: string;
  status: "active" | "retired";
  kind: string;
  /** Canonical topics; empty when remind omits/returns nothing valid. */
  topics: string[];
  createdAt?: string;
}

export interface RawGraphEdge {
  from: string;
  to: string;
  kind: "related" | "consolidation" | "similar";
}

/**
 * Explicit graph projection. `searchId` is the durable `query='graph'`
 * snapshot holding the minted handles, so the existing detail/mutation
 * item routes resolve them without a new snapshot kind.
 */
export interface MemoryGraphResult {
  readonly searchId: string;
  /** Opaque remind `graph.version` token (string; never interpreted). */
  readonly version: string;
  readonly scope: "global" | "local";
  readonly center: string | null;
  readonly nodes: readonly MemoryGraphNodeResult[];
  readonly edges: readonly MemoryGraphEdgeResult[];
  readonly truncated: boolean;
}

/** One session episode summary (opaque key + snippet only; no raw ids). */
export interface MemoryEpisodeItemResult {
  readonly episodeKey: string;
  readonly startAt: string;
  readonly endAt: string;
  readonly eventCount: number;
  readonly summarySnippet: string;
  readonly summaryTruncated: boolean;
  readonly stale: boolean;
}

/** One bounded episode window summary (code-point span, no record/event id). */
export interface MemoryEpisodeWindowResult {
  readonly spanStart: number;
  readonly spanEnd: number;
  readonly snippet: string;
  readonly truncated: boolean;
}

export interface MemoryEpisodesResult {
  readonly items: readonly MemoryEpisodeItemResult[];
  readonly nextCursor: string | null;
}

export interface MemoryEpisodeWindowsResult {
  readonly items: readonly MemoryEpisodeWindowResult[];
  readonly nextCursor: string | null;
}

/** Immutable cited snapshot kept distinct from the live current record. */
export interface MemoryDetailResult {
  readonly snapshot: MemorySearchHit & { readonly searchId: string };
  readonly current: {
    readonly body: string;
    readonly kind: string;
    readonly status: string;
    readonly revision: number;
    readonly source: string;
    readonly observedAt: string;
    readonly createdAt: string;
    /** Persisted verbatim quote (remind#41), or null when none. */
    readonly evidence?: string | null;
  };
  /** True when the live status moved since the snapshot was cited. */
  readonly stale: boolean;
}

export type MemoryStageOutcome =
  | {
      readonly ok: true;
      readonly operationId: string;
      readonly status: "pending" | "acked" | "failed";
      readonly deduplicated: boolean;
    }
  | {
      readonly ok: false;
      readonly code:
        | "needs_clarification"
        | "target_not_found"
        | "state_conflict"
        | "validation_error"
        | "service_unavailable"
        | "idempotency_conflict";
      readonly candidates?: readonly MemorySearchHit[];
    };

export interface MemoryOperationStatus {
  readonly operationId: string;
  readonly kind: "record.correct" | "record.retire" | "record.reactivate";
  readonly recordRevision: number | null;
  readonly status: "pending" | "acked" | "failed";
}

/** Fixed management failure (code only, never values). */
export class MemoryManageError extends Error {
  readonly code:
    | "needs_clarification"
    | "target_not_found"
    | "state_conflict"
    | "validation_error"
    | "service_unavailable"
    | "idempotency_conflict"
    | "memory_graph_unavailable";

  constructor(code: MemoryManageError["code"]) {
    super(code);
    this.name = "MemoryManageError";
    this.code = code;
  }
}

/** Fixed management cancellation (cooperative abort, preemption/shutdown). */
export class MemoryManageCancelled extends Error {
  constructor() {
    super("cancelled");
    this.name = "MemoryManageCancelled";
  }
}

interface ExtractedMemory {
  readonly body: string;
  readonly kind: string;
  readonly sensitivity: MemoryPrivacySensitivity;
  /** Optional derived general-category topics (1..3, each 1..12 cp). */
  readonly topics?: readonly string[];
  /**
   * Optional persisted quote (remind#41) for grounded `user_fact` only:
   * the user's own words, NFC-normalized, trimmed, control-free, <= 400 cp.
   */
  readonly evidence?: string;
}

export function countCodePoints(text: string): number {
  return Array.from(text).length;
}

export function sliceCodePoints(text: string, max: number): string {
  if (max < 0) {
    return "";
  }
  return Array.from(text).slice(0, max).join("");
}

/**
 * Fail-safe provenance resolution for extracted items. `user_fact` is
 * accepted ONLY when the model supplied a bounded verbatim `evidence`
 * quote that is a substring of the user's own turn text (after grounding
 * normalization; see extraction_grounding.ts) AND the body itself is covered
 * by the user's own words. Missing/invalid/ungrounded evidence OR an
 * unrelated/embellished body DOWNGRADES the item to `model_inference` — the
 * memory is kept, never silently dropped, and never presented as something
 * the user stated. Without turn text (legacy direct parser callers) no
 * grounding verdict is possible; the caller must supply the user turn for
 * production extraction.
 */
function resolveExtractedKind(
  kind: string,
  body: string,
  evidence: string | undefined,
  userText: string | null | undefined,
  assistantText: string | null | undefined,
): { kind: string; downgrade: ExtractionBodyDowngrade | null } {
  if (kind !== "user_fact" || typeof userText !== "string") {
    return { kind, downgrade: null };
  }
  if (
    evidence === undefined ||
    !isGroundedExtractionQuote(evidence, userText)
  ) {
    return { kind: "model_inference", downgrade: null };
  }
  const downgrade = extractionBodyDowngrade(body, userText, assistantText);
  return downgrade === null
    ? { kind: "user_fact", downgrade: null }
    : { kind: "model_inference", downgrade };
}

/**
 * Stable v4-shaped UUID for one logical outbox write, derived from
 * SHA-256 over a domain-separated key. Passes `isUuidV4` (version and
 * variant nibbles forced) and the remind key charset, so the SAME logical
 * write always reuses the SAME outbox + CLI idempotency key across crash
 * replays and follow-up re-enqueues: never a duplicate write.
 */
export function stableMemoryJobKey(...parts: Array<string | number>): string {
  const digest = createHash("sha256")
    .update(`memory-job:${parts.join(":")}`)
    .digest("hex");
  const chars = digest.split("");
  chars[12] = "4";
  const variant = Number.parseInt(chars[16] as string, 16) & 0x3;
  chars[16] = (["8", "9", "a", "b"] as const)[variant] ?? "8";
  const hex = chars.join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function isAborted(signal?: AbortSignal): boolean {
  return signal?.aborted ?? false;
}

export function hasControlCode(text: string): boolean {
  for (const unit of text) {
    const code = unit.codePointAt(0) ?? 0;
    if ((code >= 0x00 && code <= 0x1f) || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

/**
 * Normalize a model-grounded user quote for remind#41 persistence:
 * unescape the extraction delimiters (the model sees entity-escaped turn
 * text), NFC-normalize (remind's contract; never NFKC/casefold), replace
 * control characters with spaces, trim, and cap at
 * MEMORY_EVIDENCE_MAX_CP code points. Returns null when nothing is left
 * (the caller then omits `evidence` rather than sending an invalid value).
 * The value is only ever attached to an already-grounded `user_fact`.
 */
export function normalizeStoredEvidence(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const normalized = unescapeExtractionDelimiters(raw).normalize("NFC");
  let cleaned = "";
  for (const unit of normalized) {
    const code = unit.codePointAt(0) ?? 0;
    cleaned +=
      (code >= 0x00 && code <= 0x1f) || (code >= 0x7f && code <= 0x9f)
        ? " "
        : unit;
  }
  const trimmed = cleaned.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const capped = sliceCodePoints(trimmed, MEMORY_EVIDENCE_MAX_CP).trim();
  return capped.length > 0 ? capped : null;
}

/**
 * Validate an `evidence` value already stored by remind (recall/detail):
 * a string of 1..MEMORY_EVIDENCE_MAX_CP code points without control
 * characters. `null`, absent, and invalid values are omitted (never a
 * fabricated quote).
 */
export function normalizeRecalledEvidence(raw: unknown): string | null {
  if (typeof raw !== "string" || hasControlCode(raw)) {
    return null;
  }
  const trimmed = raw.normalize("NFC").trim();
  const size = countCodePoints(trimmed);
  if (size < 1 || size > MEMORY_EVIDENCE_MAX_CP) {
    return null;
  }
  return trimmed;
}

/**
 * Canonicalize ONE topic (remind PR #29 `canonicalizeTopic` shape): NFKC,
 * trim surrounding whitespace, 1..12 code points, no control characters.
 * Returns null for anything invalid (the caller drops only that topic).
 */
export function canonicalizeTopic(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.normalize("NFKC").trim();
  const size = countCodePoints(trimmed);
  if (size < 1 || size > MEMORY_TOPIC_MAX_CP || hasControlCode(trimmed)) {
    return null;
  }
  return trimmed;
}

/**
 * Strict topic-list normalization: every entry must canonicalize; dedupe by
 * case-insensitive canonical form; at most MEMORY_TOPIC_MAX entries. An
 * invalid/absent list yields [] (never throws, so a bad topics field can
 * never drop the memory itself).
 */
export function normalizeTopics(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of raw) {
    if (out.length >= MEMORY_TOPIC_MAX) {
      break;
    }
    const topic = canonicalizeTopic(value);
    if (topic === null) {
      continue;
    }
    const key = topic.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push(topic);
  }
  return out;
}

/**
 * Strip exactly ONE surrounding markdown code fence (``` or ```json) plus
 * surrounding whitespace. This is NOT a free-text fallback: the content
 * inside must still be a single strict-JSON object accepted by
 * `parseExtractionOutput`. Anything that is not one fence-wrapped payload
 * (leading prose, multiple fences, trailing text after the closing fence)
 * is returned as the trimmed input and rejected by the strict parser.
 */
export function stripOneJsonFence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith("```")) {
    return trimmed;
  }
  let inner = trimmed.slice(3);
  const close = inner.lastIndexOf("```");
  if (close !== -1) {
    inner = inner.slice(0, close);
  }
  const newlineIdx = inner.indexOf("\n");
  if (newlineIdx === -1) {
    // No body line: either a bare language tag or raw JSON glued to the
    // fence. Only a plain language tag ("json") is strip-able; otherwise
    // hand the raw text to the strict parser unchanged.
    return /^[A-Za-z0-9_-]+$/.test(inner.trim())
      ? inner.trim()
      : trimmed
          .slice(3)
          .trim()
          .replace(/^json\b/, "")
          .trim();
  }
  const firstLine = inner.slice(0, newlineIdx).trim();
  if (firstLine !== "" && !/^[A-Za-z0-9_-]+$/.test(firstLine)) {
    // The first line is JSON content, not a language tag: keep it.
    return inner.trim();
  }
  return inner.slice(newlineIdx + 1).trim();
}

export type ExtractionParseStatus = "ok" | "none" | "invalid" | "aborted";

export interface ExtractionParseResult {
  readonly items: ExtractedMemory[];
  /**
   * "ok": at least one valid memory parsed. "none": valid strict-JSON
   * `{memories: []}` shape with zero items (genuine nothing-to-remember).
   * "invalid": unparseable, wrong shape, or items present but ALL rejected
   * (model output shape problem — never conflated with a valid empty).
   * "aborted": OUR OWN call was aborted (foreground preemption, its own
   * `timeoutMs` bound, or shutdown) — never a payload verdict; the caller
   * lands NO memory write for the run (no late writes after STOP).
   */
  readonly status: ExtractionParseStatus;
  /**
   * Fixed body-grounding counters (no content). Present on a completed
   * parse; absent on early aborts/invalid shapes. Tell the operator how
   * many would-be user_facts the body check downgraded and why.
   */
  readonly downgradedByCoverage?: number;
  readonly downgradedByAssistantTerms?: number;
}

/**
 * Strict extraction-output validation: exact `{ memories: [...] }` shape,
 * at most MEMORY_EXTRACT_MAX_ITEMS items. Each item must carry exactly
 * `{ body, kind }` plus optional `sensitivity` (F-I01-05 P5), `topics`
 * (remind#29), and `evidence` (speaker grounding): no other keys are
 * allowed. Body/kind stay strict (invalid drops the item); a
 * missing/invalid/undecidable sensitivity fails closed to `sensitive`
 * (the item is kept, never upgraded to `normal`). `evidence` is optional for
 * `summary`/`model_inference`; for `user_fact` it must be a bounded verbatim
 * quote from the supplied `userText`, otherwise the item is downgraded to
 * `model_inference` (kept, never dropped). A grounded user_fact keeps the
 * normalized (NFC/trim, control-free, <= 400 code points) quote as
 * `evidence` for remind#41; downgraded items never carry it.
 * Zero valid items yields no memory.
 *
 * `userText` is the user's own turn. Production extraction always passes it;
 * omitting it (legacy direct parser calls) skips grounding because there is
 * no user turn to verify against.
 */
export function parseExtractionOutput(
  text: string,
  userText?: string | null,
  assistantText?: string | null,
): ExtractedMemory[] {
  return parseExtractionOutcome(text, userText, assistantText).items;
}

/** Strict parse plus tri-state outcome (ok / valid-empty / invalid). */
export function parseExtractionOutcome(
  text: string,
  userText?: string | null,
  assistantText?: string | null,
): ExtractionParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripOneJsonFence(text));
  } catch {
    return { items: [], status: "invalid" };
  }
  if (!isRecord(parsed)) {
    return { items: [], status: "invalid" };
  }
  const keys = Object.keys(parsed);
  if (keys.length !== 1 || keys[0] !== "memories") {
    return { items: [], status: "invalid" };
  }
  const list = parsed.memories;
  if (!Array.isArray(list)) {
    return { items: [], status: "invalid" };
  }
  const out: ExtractedMemory[] = [];
  let downgradedByCoverage = 0;
  let downgradedByAssistantTerms = 0;
  for (const item of list.slice(0, MEMORY_EXTRACT_MAX_ITEMS)) {
    if (!isRecord(item)) {
      continue;
    }
    const itemKeys = Object.keys(item);
    const hasBody = itemKeys.includes("body");
    const hasKind = itemKeys.includes("kind");
    const hasSensitivity = itemKeys.includes("sensitivity");
    const hasTopics = itemKeys.includes("topics");
    const hasEvidence = itemKeys.includes("evidence");
    if (!hasBody || !hasKind) {
      continue;
    }
    // Exact-key discipline: only body/kind plus additive sensitivity,
    // topics (remind PR #29), and evidence (speaker grounding). Unknown
    // keys still reject the whole item.
    if (
      itemKeys.length !==
        2 +
          (hasSensitivity ? 1 : 0) +
          (hasTopics ? 1 : 0) +
          (hasEvidence ? 1 : 0) ||
      itemKeys.some(
        (key) =>
          key !== "body" &&
          key !== "kind" &&
          key !== "sensitivity" &&
          key !== "topics" &&
          key !== "evidence",
      )
    ) {
      continue;
    }
    const { body, kind, sensitivity, topics, evidence } = item as {
      body?: unknown;
      kind?: unknown;
      sensitivity?: unknown;
      topics?: unknown;
      evidence?: unknown;
    };
    if (
      typeof body !== "string" ||
      typeof kind !== "string" ||
      !EXTRACT_KINDS.has(kind)
    ) {
      continue;
    }
    const resolvedSensitivity: MemoryPrivacySensitivity =
      typeof sensitivity === "string" && EXTRACT_SENSITIVITIES.has(sensitivity)
        ? (sensitivity as MemoryPrivacySensitivity)
        : "sensitive";
    const size = countCodePoints(body);
    if (size < 1 || size > MEMORY_EXTRACT_BODY_MAX_CP) {
      continue;
    }
    let clean = true;
    for (const unit of body) {
      const code = unit.codePointAt(0) ?? 0;
      if (
        (code >= 0x00 && code <= 0x1f && code !== 0x09 && code !== 0x0a) ||
        (code >= 0x7f && code <= 0x9f)
      ) {
        clean = false;
        break;
      }
    }
    if (!clean) {
      continue;
    }
    // Topics are additive and fail-open PER FIELD: an invalid list is
    // dropped while the memory itself is kept (never rejected).
    const validTopics = normalizeTopics(topics);
    // Evidence validates the speaker first: a bounded non-empty string can
    // ground a user_fact; anything else is treated as absent, which
    // downgrades user_fact to model_inference via `resolveExtractedKind`.
    // Only the grounded kind keeps the (normalized, 400-cp) quote.
    const evidenceText: string | undefined =
      typeof evidence === "string" &&
      countCodePoints(evidence) >= 1 &&
      countCodePoints(evidence) <= MEMORY_EXTRACT_EVIDENCE_MAX_CP
        ? evidence
        : undefined;
    const grounded = resolveExtractedKind(
      kind,
      body,
      evidenceText,
      userText,
      assistantText,
    );
    if (grounded.downgrade === "coverage") downgradedByCoverage += 1;
    if (grounded.downgrade === "assistant_terms") {
      downgradedByAssistantTerms += 1;
    }
    // Persist the quote ONLY when the item is still a grounded user_fact.
    // A downgraded item never carries evidence (it is model inference), and
    // the stored value is normalized/truncated to remind#41's contract.
    const storedEvidence =
      grounded.kind === "user_fact" && typeof userText === "string"
        ? normalizeStoredEvidence(evidenceText)
        : null;
    out.push({
      body,
      kind: grounded.kind,
      sensitivity: resolvedSensitivity,
      ...(validTopics.length > 0 ? { topics: validTopics } : {}),
      ...(storedEvidence !== null ? { evidence: storedEvidence } : {}),
    });
  }
  // Tri-state outcome: raw items were present but every one was rejected —
  // an output-shape problem, never a valid "nothing to remember".
  // Store-everything decision (2026-10-20): when ANY valid items parsed,
  // the output MUST also carry at least one `summary` item (the
  // per-turn digest the raw event is recallable through). Valid items
  // missing that summary are an output-shape problem -> invalid.
  if (out.length > 0 && !out.some((item) => item.kind === "summary")) {
    return { items: [], status: "invalid" };
  }
  return {
    items: out,
    status: out.length > 0 ? "ok" : list.length > 0 ? "invalid" : "none",
    downgradedByCoverage,
    downgradedByAssistantTerms,
  };
}

/**
 * Validate recall response data: closed shape, bounded items. Exported for
 * contract tests (F-I01-04): callers always go through the recall hook.
 */
export interface ParsedRecallItem {
  id: string;
  snippet: string;
  /** Provenance kind, or undefined when absent or an unknown value. */
  kind?: MemoryRecallItemKind;
  /** Positive safe-integer revision, or undefined when absent/invalid. */
  revision?: number;
  /** Record creation instant, or undefined when absent/invalid. */
  createdAt?: string;
  /** Persisted verbatim quote for a user_fact (remind#41), when present. */
  evidence?: string;
}

/**
 * Validate recall response data: closed shape, bounded items. Additive
 * item fields (`kind`, `revision` from remind#16) are read tolerantly:
 * absent fields are allowed, a kind outside the closed set (including a
 * missing field) becomes an unknown kind, and a non-positive-safe-integer
 * revision is treated as absent (F-I01-01, F-I01-04). The top-level
 * `vector` mode (disabled/used/unavailable) is metadata only and likewise
 * treated as absent when invalid (F-I01-05). Everything else keeps the
 * strict shape. Grant pinning prefers this recall `revision` (exposure
 * carries it; grants copy the exposure) with the existing unknown fallback.
 */
export function parseRecallData(data: Record<string, unknown> | null): {
  recallId: string;
  items: ParsedRecallItem[];
  vector?: MemoryRecallVector;
} | null {
  if (data === null || typeof data.recallId !== "string") {
    return null;
  }
  const recallId = data.recallId;
  if (
    recallId.length < 1 ||
    recallId.length > 256 ||
    hasControlCode(recallId)
  ) {
    return null;
  }
  const rawItems = data.items;
  if (!Array.isArray(rawItems)) {
    return null;
  }
  const items: ParsedRecallItem[] = [];
  for (const item of rawItems.slice(0, 8)) {
    if (!isRecord(item)) {
      continue;
    }
    const { id, snippet, kind, revision, createdAt, evidence } = item as {
      id?: unknown;
      snippet?: unknown;
      kind?: unknown;
      revision?: unknown;
      createdAt?: unknown;
      evidence?: unknown;
    };
    if (
      typeof id !== "string" ||
      id.length < 1 ||
      id.length > 256 ||
      typeof snippet !== "string" ||
      snippet.length < 1 ||
      countCodePoints(snippet) > 512
    ) {
      continue;
    }
    // Additive provenance fields (F-I01-04/F-I04-07, remind#16): the
    // closed recall kind set is carried (`correction` included, mapped to
    // itself and stored as such); any other value (including a missing
    // field) stays unknown and is never presented as a user fact (kernel
    // inference framing covers model_inference/summary/correction plus
    // unknown). Revision must be
    // a positive safe integer; absent/invalid means unknown revision
    // (grant keeps the existing exposure-copy fallback, preferring the
    // recall revision when available).
    const itemKind: MemoryRecallItemKind | undefined =
      typeof kind === "string" && RECALL_KINDS.has(kind)
        ? (kind as MemoryRecallItemKind)
        : undefined;
    const itemRevision: number | undefined =
      typeof revision === "number" &&
      Number.isSafeInteger(revision) &&
      revision > 0
        ? revision
        : undefined;
    // Additive createdAt: only a strict canonical ISO instant is carried;
    // anything else (absent, offset form, invalid) is omitted.
    const itemCreatedAt: string | undefined = isCanonicalIsoInstant(createdAt)
      ? createdAt
      : undefined;
    // Additive (remind#41): a bounded verbatim quote on user_fact items.
    // `null`, absent, over-limit, or control-bearing values are omitted;
    // a quote on any other kind is never surfaced as the user's words.
    const itemEvidence =
      itemKind === "user_fact" ? normalizeRecalledEvidence(evidence) : null;
    items.push({
      id,
      snippet,
      ...(itemKind !== undefined ? { kind: itemKind } : {}),
      ...(itemRevision !== undefined ? { revision: itemRevision } : {}),
      ...(itemCreatedAt !== undefined ? { createdAt: itemCreatedAt } : {}),
      ...(itemEvidence !== null ? { evidence: itemEvidence } : {}),
    });
  }
  const rawVector: unknown = (data as Record<string, unknown>).vector;
  const vector: MemoryRecallVector | undefined =
    typeof rawVector === "string" && RECALL_VECTORS.has(rawVector)
      ? (rawVector as MemoryRecallVector)
      : undefined;
  return {
    recallId,
    items,
    ...(vector !== undefined ? { vector } : {}),
  };
}
