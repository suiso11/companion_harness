import { z } from "zod";
import {
  ActionExecutionStatusSchema,
  ActionReceiptViewSchema,
  ActionTargetCitationSchema,
} from "./action.js";
import { LatestRunEventSchema, M0RunEventSchema } from "./events.js";
import {
  IdempotencyScopeSchema,
  Sha256HexSchema,
  UnixMsSchema,
  UuidSchema,
} from "./ids.js";
import { countCodePoints } from "./references.js";
import { RunResultSchema, VoiceRenderPartSchema } from "./run_result.js";
import {
  ActiveStatusSchema,
  RunMemoryStatusSchema,
  RunStatusSchema,
} from "./run_status.js";
import { MAX_USER_TEXT_LENGTH } from "./turn_input.js";

/* ------------------------------------------------------------------ */
/* Path params                                                         */
/* ------------------------------------------------------------------ */

export const SessionParamsSchema = z.strictObject({
  sessionId: UuidSchema,
});
export type SessionParams = z.infer<typeof SessionParamsSchema>;

export const TurnParamsSchema = z.strictObject({
  sessionId: UuidSchema,
  turnId: UuidSchema,
});
export type TurnParams = z.infer<typeof TurnParamsSchema>;

export const RunParamsSchema = z.strictObject({
  sessionId: UuidSchema,
  runId: UuidSchema,
});
export type RunParams = z.infer<typeof RunParamsSchema>;

/* ------------------------------------------------------------------ */
/* Sessions                                                            */
/* ------------------------------------------------------------------ */

/**
 * POST /api/sessions request. Session creation takes no body in M0;
 * the strict empty object rejects unknown keys at the boundary.
 */
export const CreateSessionRequestSchema = z.strictObject({});
export type CreateSessionRequest = z.infer<typeof CreateSessionRequestSchema>;

/**
 * POST /api/sessions response.
 *
 * AMBIGUITY: the plan fixes the Idempotency-Key scope but not the exact
 * status/body. M0 uses `201 Created` with the new id + timestamp; the
 * original status/body is replayed verbatim on key reuse (§9 blocker 4).
 */
export const CreateSessionResponseSchema = z.strictObject({
  sessionId: UuidSchema,
  createdAt: UnixMsSchema,
});
export type CreateSessionResponse = z.infer<typeof CreateSessionResponseSchema>;

/* ------------------------------------------------------------------ */
/* Messages / retries                                                  */
/* ------------------------------------------------------------------ */

/**
 * POST /api/sessions/:sessionId/messages request (§12.2). `text` is
 * normalized into `turns.input_json` (`user_text` variant); `uiContext`
 * seeds the frozen context. Strict: unknown keys rejected.
 */
export const PostMessageRequestSchema = z.strictObject({
  text: z
    .string()
    .min(1)
    .max(MAX_USER_TEXT_LENGTH)
    .refine((t) => t.trim().length > 0, {
      message: "text must not be blank",
    }),
  uiContext: z.record(z.string(), z.json()).optional().default({}),
});
export type PostMessageRequest = z.infer<typeof PostMessageRequestSchema>;

/**
 * POST /api/speech request: spoken rendering of one finished answer.
 *
 * `parts` is exactly the rendered voice projection (`RunResult.voice.parts`):
 * one text per answer part, in order, so the caller never re-derives what to
 * say. The server joins the parts into ONE synthesis call and returns the
 * whole answer as a single WAV. No timing metadata: lip sync is the client's
 * own analyser. The total is bounded — this is a rendering of an already
 * bounded answer, not a general TTS proxy.
 */
export const MAX_SPEECH_PARTS = 64;
export const MAX_SPEECH_CODE_POINTS = 2_000;

export const PostSpeechRequestSchema = z
  .strictObject({
    parts: z.array(VoiceRenderPartSchema).min(1).max(MAX_SPEECH_PARTS),
  })
  .refine(
    (value) =>
      value.parts.reduce((sum, part) => sum + countCodePoints(part.text), 0) <=
      MAX_SPEECH_CODE_POINTS,
    {
      message: `speech text must be at most ${MAX_SPEECH_CODE_POINTS} code points`,
    },
  );
export type PostSpeechRequest = z.infer<typeof PostSpeechRequestSchema>;

/**
 * POST /api/transcribe request: one captured utterance, base64 WAV.
 *
 * The body must be JSON like every other mutation, hence base64. The audio
 * itself is fixed: RIFF/WAVE, mono, 16-bit PCM, 16 kHz (what the local ASR
 * engine accepts) and at most 2 MB decoded (~62 s); the server rejects
 * anything else instead of forwarding it. The client is expected to send one
 * end-of-utterance chunk, never a continuous stream.
 */
export const MAX_TRANSCRIBE_AUDIO_BYTES = 2_000_000;
export const MAX_TRANSCRIBE_AUDIO_BASE64_LENGTH = 2_800_000;

export const PostTranscribeRequestSchema = z.strictObject({
  audioBase64: z
    .string()
    .min(16)
    .max(MAX_TRANSCRIBE_AUDIO_BASE64_LENGTH)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/, {
      message: "audioBase64 must be canonical base64",
    }),
});
export type PostTranscribeRequest = z.infer<typeof PostTranscribeRequestSchema>;

/**
 * POST /api/transcribe response. `text` is the normalized transcript; an
 * empty string means the engine heard nothing usable (silence, noise, or a
 * known non-speech artifact) and the caller should keep listening rather
 * than send a turn.
 */
export const MAX_TRANSCRIPT_CODE_POINTS = 4_000;

export const PostTranscribeResponseSchema = z.strictObject({
  text: z.string().max(MAX_TRANSCRIPT_CODE_POINTS),
});
export type PostTranscribeResponse = z.infer<
  typeof PostTranscribeResponseSchema
>;

/** POST /api/vision: one JPEG (base64, canonical) plus an optional question. */
export const MAX_VISION_IMAGE_BYTES = 2_800_000;
export const MAX_VISION_IMAGE_BASE64_LENGTH = 3_800_000;

export const PostVisionRequestSchema = z.strictObject({
  imageBase64: z
    .string()
    .min(16)
    .max(MAX_VISION_IMAGE_BASE64_LENGTH)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/, {
      message: "imageBase64 must be canonical base64",
    }),
  question: z.string().min(1).max(2000).optional(),
});
export type PostVisionRequest = z.infer<typeof PostVisionRequestSchema>;

export const MAX_VISION_TEXT_LENGTH = 4000;
export const PostVisionResponseSchema = z.strictObject({
  version: z.literal(1),
  text: z.string().min(1).max(MAX_VISION_TEXT_LENGTH),
});
export type PostVisionResponse = z.infer<typeof PostVisionResponseSchema>;

export const AcceptedRunSchema = z.strictObject({
  id: UuidSchema,
  attempt: z.number().int().min(1),
  status: z.literal("queued"),
});
export type AcceptedRun = z.infer<typeof AcceptedRunSchema>;

/** 202 Accepted: generation is async, the Run is queued (§12.2). */
export const PostMessageResponseSchema = z.strictObject({
  sessionId: UuidSchema,
  turnId: UuidSchema,
  run: AcceptedRunSchema,
});
export type PostMessageResponse = z.infer<typeof PostMessageResponseSchema>;

/** Durable pending-message queue entry (FIFO by position). */
export const PendingMessageSchema = z.strictObject({
  id: UuidSchema,
  position: z.number().int().min(1),
  text: z.string().min(1),
  createdAt: UnixMsSchema,
});
export type PendingMessage = z.infer<typeof PendingMessageSchema>;

export const PendingMessageListResponseSchema = z.strictObject({
  messages: z.array(PendingMessageSchema).max(100),
});
export type PendingMessageListResponse = z.infer<
  typeof PendingMessageListResponseSchema
>;

/** 202 Accepted while the session already has an active Run. */
export const PostMessageQueuedResponseSchema = z.strictObject({
  sessionId: UuidSchema,
  pending: PendingMessageSchema,
});
export type PostMessageQueuedResponse = z.infer<
  typeof PostMessageQueuedResponseSchema
>;

export const PostMessageOrPendingResponseSchema = z.union([
  PostMessageResponseSchema,
  PostMessageQueuedResponseSchema,
]);
export type PostMessageOrPendingResponse = z.infer<
  typeof PostMessageOrPendingResponseSchema
>;

export const DeletePendingMessageResponseSchema = z.strictObject({
  ok: z.literal(true),
  id: UuidSchema,
});
export type DeletePendingMessageResponse = z.infer<
  typeof DeletePendingMessageResponseSchema
>;

/**
 * POST /api/sessions/:sessionId/turns/:turnId/retries request. Retry
 * reuses the Turn's frozen input, so the body is empty (strict).
 *
 * Retry is user_text-only (§18.4/§18.6): an `action_approval` /
 * `action_rejection` Turn is rejected with `400 validation_error` and
 * creates no Run, events, execution, or grant.
 */
export const PostRetryRequestSchema = z.strictObject({});
export type PostRetryRequest = z.infer<typeof PostRetryRequestSchema>;

export const PostRetryResponseSchema = PostMessageResponseSchema;
export type PostRetryResponse = z.infer<typeof PostRetryResponseSchema>;

/* ------------------------------------------------------------------ */
/* Cancel                                                              */
/* ------------------------------------------------------------------ */

/**
 * POST /api/sessions/:sessionId/runs/:runId/cancel. Keyless and
 * state-idempotent: terminal Runs return their current state with 200.
 */
export const CancelRunRequestSchema = z.strictObject({});
export type CancelRunRequest = z.infer<typeof CancelRunRequestSchema>;

export const CancelRunResponseSchema = z.strictObject({
  run: z.strictObject({
    id: UuidSchema,
    status: RunStatusSchema,
  }),
});
export type CancelRunResponse = z.infer<typeof CancelRunResponseSchema>;

/* ------------------------------------------------------------------ */
/* Sessions                                                            */
/* ------------------------------------------------------------------ */

/**
 * One human-readable session summary for the selector. Titles/previews are
 * derived server-side from stored turns (bounded code points), never from
 * model output. `lastTurnKind` lets the UI mark an unanswered companion
 * message; no read/ack state is invented.
 */
export const SessionSummarySchema = z.strictObject({
  id: UuidSchema,
  title: z.string().min(1).max(80),
  createdAt: UnixMsSchema,
  lastActiveAt: UnixMsSchema,
  lastUserAt: UnixMsSchema.nullable(),
  lastTurnAt: UnixMsSchema.nullable(),
  lastTurnKind: z.string().min(1).max(64).nullable(),
  preview: z.string().min(1).max(120).nullable(),
});
export type SessionSummary = z.infer<typeof SessionSummarySchema>;

export const SessionsListQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
export type SessionsListQuery = z.infer<typeof SessionsListQuerySchema>;

export const SessionsListResponseSchema = z.strictObject({
  sessions: z.array(SessionSummarySchema).max(50),
});
export type SessionsListResponse = z.infer<typeof SessionsListResponseSchema>;

/* ------------------------------------------------------------------ */
/* History                                                             */
/* ------------------------------------------------------------------ */

/**
 * GET /api/sessions/:sessionId/history query. `beforePosition` is
 * exclusive; `limit` defaults to 50 and caps at 100 (§12.1).
 */
export const HistoryQuerySchema = z.strictObject({
  beforePosition: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type HistoryQuery = z.infer<typeof HistoryQuerySchema>;
export type HistoryQueryInput = z.input<typeof HistoryQuerySchema>;

/**
 * History projection: Turn × selected Run (§11.6). Unselected / failed /
 * cancelled / abandoned Runs never appear; a Turn with no selection shows
 * a null `selectedRun` ("no response").
 *
 * C18 (§18.4): the two M5 decision kinds join the union as exact
 * hash-bound projections:
 * - `action_approval`: the deterministic approval intent plus the ACTUAL
 *   owned Action execution/receipt projection (independent of
 *   `turn_selections`; completed runs additionally carry their persisted
 *   ID-free result with the fresh rN citation).
 * - `action_rejection`: the deterministic rejection intent with no Run
 *   (selectedRun always null; kind is the discriminant).
 */
export const UserTextHistoryItemSchema = z.strictObject({
  turnId: UuidSchema,
  seq: z.number().int().min(1),
  kind: z.literal("user_text"),
  text: z.string().min(1).max(MAX_USER_TEXT_LENGTH),
  createdAt: UnixMsSchema,
  selectedRun: z
    .strictObject({
      runId: UuidSchema,
      attempt: z.number().int().min(1),
      finishedAt: UnixMsSchema,
      result: RunResultSchema,
    })
    .nullable(),
});
export type UserTextHistoryItem = z.infer<typeof UserTextHistoryItemSchema>;

/**
 * Selected Action Run summary carried by decision history items.
 *
 * C22/T1: for `action_approval` this is the ACTUAL owned Action
 * execution + receipt projection INDEPENDENT of `turn_selections`
 * (completed-only selection stays in the table + `user_text` path and is
 * never fabricated here). `result` is present only for completed runs
 * with a persisted `result_json` (verified/unverified/blocked); terminal
 * non-completed runs (failed/unknown/cancelled/abandoned, incl. recovered)
 * carry `result: null` with the actual `receipt`. Active runs carry
 *   `receipt: null` with the live `runStatus`/`executionStatus` (frozen intent
 *  + progress, never a fake failure). No internal IDs appear in rendered
 *  text; IDs live only in these structured fields.
 *  `targetCitation` is the ORIGINAL-only session `rN` label (BEFORE
 *  evidence) resolved from the owning proposal's immutable `target_ref_id`;
 *  it is display metadata, not a verified AFTER claim. `user_text` items
 *  carry no such field (the discriminated union omits it there entirely —
 *  never a null legacy shim). The verified AFTER citation (if any) comes
 *  only from the authoritative `result` via `runResultToAnswerParts` when
 *  the receipt outcome is `succeeded`.
 */
export const ActionRunHistorySelectionSchema = z.strictObject({
  runId: UuidSchema,
  attempt: z.number().int().min(1),
  runStatus: RunStatusSchema,
  finishedAt: UnixMsSchema.nullable(),
  result: RunResultSchema.nullable(),
  receipt: ActionReceiptViewSchema.nullable(),
  executionStatus: ActionExecutionStatusSchema.nullable(),
  /**
   * ORIGINAL-only `rN` label (see `ProposalExecutionView`). Null for
   * targetless `calendar.create` approvals (no source event, never a
   * fabricated label); the verified AFTER citation (if any) comes only
   * from the authoritative `result` when the receipt outcome is
   * `succeeded`.
   */
  targetCitation: ActionTargetCitationSchema.nullable(),
});
export type ActionRunHistorySelection = z.infer<
  typeof ActionRunHistorySelectionSchema
>;

export const ActionApprovalHistoryItemSchema = z.strictObject({
  turnId: UuidSchema,
  seq: z.number().int().min(1),
  kind: z.literal("action_approval"),
  proposalId: UuidSchema,
  proposalHash: Sha256HexSchema,
  createdAt: UnixMsSchema,
  selectedRun: ActionRunHistorySelectionSchema.nullable(),
});
export type ActionApprovalHistoryItem = z.infer<
  typeof ActionApprovalHistoryItemSchema
>;

export const ActionRejectionHistoryItemSchema = z.strictObject({
  turnId: UuidSchema,
  seq: z.number().int().min(1),
  kind: z.literal("action_rejection"),
  proposalId: UuidSchema,
  proposalHash: Sha256HexSchema,
  createdAt: UnixMsSchema,
  selectedRun: ActionRunHistorySelectionSchema.nullable(),
});
export type ActionRejectionHistoryItem = z.infer<
  typeof ActionRejectionHistoryItemSchema
>;

/**
 * Companion-initiated chat message. The companion (server-side) authored
 * the text; no Run is created, so `selectedRun` is always null. Rendered as
 * an assistant message by every chat surface (history and live SSE).
 */
export const CompanionTextHistoryItemSchema = z.strictObject({
  turnId: UuidSchema,
  seq: z.number().int().min(1),
  kind: z.literal("companion_text"),
  text: z.string().min(1).max(MAX_USER_TEXT_LENGTH),
  createdAt: UnixMsSchema,
  selectedRun: z.null(),
});
export type CompanionTextHistoryItem = z.infer<
  typeof CompanionTextHistoryItemSchema
>;

/**
 * Live companion-message feed item (SSE `companion-message` event and the
 * shared forward read). Same durable fields as the history projection minus
 * the history discriminant.
 */
export const CompanionMessageSchema = z.strictObject({
  turnId: UuidSchema,
  seq: z.number().int().min(1),
  text: z.string().min(1).max(MAX_USER_TEXT_LENGTH),
  createdAt: UnixMsSchema,
});
export type CompanionMessage = z.infer<typeof CompanionMessageSchema>;

export const CompanionMessagesForwardQuerySchema = z.strictObject({
  after: z.coerce.number().int().min(0).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(50),
});
export type CompanionMessagesForwardQuery = z.infer<
  typeof CompanionMessagesForwardQuerySchema
>;

export const CompanionMessagesForwardResponseSchema = z.strictObject({
  messages: z.array(CompanionMessageSchema).max(50),
  hasMore: z.boolean(),
});
export type CompanionMessagesForwardResponse = z.infer<
  typeof CompanionMessagesForwardResponseSchema
>;

export const HistoryItemSchema = z.discriminatedUnion("kind", [
  UserTextHistoryItemSchema,
  CompanionTextHistoryItemSchema,
  ActionApprovalHistoryItemSchema,
  ActionRejectionHistoryItemSchema,
]);
export type HistoryItem = z.infer<typeof HistoryItemSchema>;

export const HistoryResponseSchema = z.strictObject({
  items: z.array(HistoryItemSchema).max(100),
  nextBefore: z.number().int().min(1).nullable(),
  hasMore: z.boolean(),
});
export type HistoryResponse = z.infer<typeof HistoryResponseSchema>;

/* ------------------------------------------------------------------ */
/* Events                                                              */
/* ------------------------------------------------------------------ */

/**
 * GET /api/sessions/:sessionId/runs/:runId/events query. `after` is the
 * exclusive per-run seq cursor.
 *
 * AMBIGUITY: the plan fixes `after`/`limit` semantics but no events limit
 * bound (history caps at 100). M0 adopts default 50 / max 200.
 */
export const EventsQuerySchema = z.strictObject({
  after: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type EventsQuery = z.infer<typeof EventsQuerySchema>;
export type EventsQueryInput = z.input<typeof EventsQuerySchema>;

/**
 * Exact M0 events page (§12.2): `nextAfter` is the max returned seq (or the
 * request `after` when empty); `terminal` derives from Run status, never
 * from the event list. Frozen: validates the exact M0 envelope registry
 * only (rejects `reference.presented`, M1 codes, and any M2+ names/rows).
 */
export const M0EventsResponseSchema = z.strictObject({
  events: z.array(M0RunEventSchema),
  nextAfter: z.number().int().min(0),
  hasMore: z.boolean(),
  terminal: z.boolean(),
});
export type M0EventsResponse = z.infer<typeof M0EventsResponseSchema>;

/**
 * Latest (M2) events page (§12.2): same cursor semantics as the exact M0
 * page, but events validate the same `LatestRunEvent` registry returned by
 * `KernelRepository.getEvents` — including `reference.presented`,
 * `model.step.*` (structural metadata only, never raw model content), and
 * V1 historical plus V2 durable `run.completed` rows. The closed 13-type
 * registry still rejects unknown future event names.
 */
export const EventsResponseSchema = z.strictObject({
  events: z.array(LatestRunEventSchema),
  nextAfter: z.number().int().min(0),
  hasMore: z.boolean(),
  terminal: z.boolean(),
});
export type EventsResponse = z.infer<typeof EventsResponseSchema>;

/**
 * GET /api/sessions/:sessionId/runs/:runId/status response (M3, §16.7).
 * Contract-compatible addition: the frozen events pages carry no
 * `eventSeq`, and an empty page echoes the request `after` as `nextAfter`,
 * so an over-large stored cursor on an ACTIVE run is invisible there. This
 * lightweight validated endpoint exposes the authoritative
 * `runs.event_seq` (+ status) for cursor validation. Existing DTOs stay
 * frozen; this schema is additive only.
 */
export const RunStatusResponseSchema = z.strictObject({
  run: z.strictObject({
    id: UuidSchema,
    status: RunStatusSchema,
    eventSeq: z.number().int().min(0),
    // Additive (I01-06): per-run memory status (metadata only, closed set).
    // Absent/null when the run never reached the recall boundary or the
    // row predates the column; the frozen core fields stay unchanged.
    memoryStatus: RunMemoryStatusSchema.nullable().optional(),
    // Additive (PR77 review): durable run timing (epoch ms) so a resuming
    // browser seeds its elapsed timer from the real run start instead of
    // the subscription instant. `startedAt` is null until the run left the
    // queue; `createdAt` is always present on the row.
    startedAt: z.number().int().nullable().optional(),
    createdAt: z.number().int().optional(),
  }),
});
export type RunStatusResponse = z.infer<typeof RunStatusResponseSchema>;

/**
 * GET /api/sessions/:sessionId/active-run response (C06 accepted202 active
 * reload recovery, §16.7): minimal additive projection of the session's
 * single active Run for the recovering browser — `{ id, turnId, status,
 * eventSeq }` under `run` when a Run is queued/running/cancel_requested,
 * else `{ run: null }`. Existing DTOs stay frozen; the recovering client
 * maps the captured id/turnId to the existing status/events/SSE pipeline
 * and never seeds a stream cursor from the discovery `eventSeq` (the
 * stored per-run cursor remains the resume authority).
 */
export const ActiveRunResponseSchema = z.strictObject({
  run: z
    .strictObject({
      id: UuidSchema,
      turnId: UuidSchema,
      status: ActiveStatusSchema,
      eventSeq: z.number().int().min(0),
    })
    .nullable(),
});
export type ActiveRunResponse = z.infer<typeof ActiveRunResponseSchema>;

/* ------------------------------------------------------------------ */
/* Idempotency lookup                                                  */
/* ------------------------------------------------------------------ */

/**
 * GET /api/sessions/:sessionId/idempotency/:key?scope= (§12.1, §16.7).
 * Returns the stored status/body for replay, or a fixed resend-required
 * marker without creating anything. Bodies/snapshots are never stored in
 * the browser.
 */
export const IdempotencyLookupQuerySchema = z.strictObject({
  scope: IdempotencyScopeSchema,
});
export type IdempotencyLookupQuery = z.infer<
  typeof IdempotencyLookupQuerySchema
>;

export const IdempotencyLookupResponseSchema = z.discriminatedUnion("found", [
  z.strictObject({
    found: z.literal(true),
    status: z.number().int().min(200).max(299),
    body: z.json(),
  }),
  z.strictObject({
    found: z.literal(false),
    code: z.literal("resend_required"),
  }),
]);
export type IdempotencyLookupResponse = z.infer<
  typeof IdempotencyLookupResponseSchema
>;

/* ------------------------------------------------------------------ */
/* Errors                                                              */
/* ------------------------------------------------------------------ */

/** Exact M0 API error codes: lowercase fixed codes (§12.3). */
export const ApiErrorCodeSchema = z.enum([
  "validation_error",
  "not_found",
  "idempotency_key_reused",
  "session_busy",
  "server_shutting_down",
  "internal_error",
]);
export type ApiErrorCode = z.infer<typeof ApiErrorCodeSchema>;

export const ApiErrorSchema = z.strictObject({
  error: z.strictObject({
    code: ApiErrorCodeSchema,
    message: z.string().min(1).max(500),
  }),
});
export type ApiError = z.infer<typeof ApiErrorSchema>;

/* ------------------------------------------------------------------ */
/* Health (exact, §12.5)                                               */
/* ------------------------------------------------------------------ */

export const HealthLiveResponseSchema = z.strictObject({
  status: z.literal("live"),
});
export type HealthLiveResponse = z.infer<typeof HealthLiveResponseSchema>;

export const HealthReadyResponseSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("ready") }),
  z.strictObject({
    status: z.literal("not_ready"),
    code: z.literal("server_shutting_down"),
  }),
]);
export type HealthReadyResponse = z.infer<typeof HealthReadyResponseSchema>;
