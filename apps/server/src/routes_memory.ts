import {
  MemoryDetailResponseSchema,
  MemoryEpisodesQuerySchema,
  MemoryEpisodesResponseSchema,
  MemoryEpisodeWindowsQuerySchema,
  MemoryEpisodeWindowsResponseSchema,
  MemoryGraphGlobalQuerySchema,
  MemoryGraphLocalQuerySchema,
  MemoryGraphResponseSchema,
  MemoryMutationRequestSchema,
  MemoryMutationResponseSchema,
  MemoryOperationResponseSchema,
  MemoryRecallExposureResponseSchema,
  MemorySearchRequestSchema,
  MemorySearchResponseSchema,
  MemoryStatsResponseSchema,
} from "@companion/contracts";
import type { Context, Hono } from "hono";
import { isDiaryDay } from "./diary_store.js";
import {
  apiError,
  mapDomainError,
  parseJsonBodyFor,
  parseQuery,
  requireIdempotencyKey,
  requireUuid,
  shuttingDown,
  strictQuery,
  validationError,
} from "./http_helpers.js";
import type { AppRouteContext } from "./routes_context.js";

export function registerMemoryRoutes(app: Hono, ctx: AppRouteContext): void {
  const { repo, logger, now, memory, diary, learningStore, isDraining } = ctx;
  /* ---------------- explicit memory management (opt-in) ---------------- */
  // Closed explicit management surface over active+retired (archived /
  // superseded excluded by remind `record.search`). Reads never heat,
  // reactivate, or grant feedback; mutations stage EXACTLY ONE durable
  // outbox operation (queued 202, never applied here) for a single
  // explicit mN target (or exactly one same-scope search candidate).
  // Raw canonical ids never cross this boundary; historical mN snapshots
  // are never rebound. While `memory` is null every route 404s (existing
  // memory-disabled behavior preserved).

  function memoryUnavailable(c: Context): Response {
    return c.json(
      { error: { code: "memory_unavailable", message: "memory is disabled" } },
      404,
    );
  }

  function memoryRouteError(
    c: Context,
    code:
      | "needs_clarification"
      | "target_not_found"
      | "state_conflict"
      | "idempotency_conflict"
      | "validation_error"
      | "service_unavailable"
      | "memory_graph_unavailable",
    candidates?: readonly { handle: string; snippet: string; status: string }[],
  ): Response {
    switch (code) {
      case "needs_clarification":
        return c.json(
          {
            error: {
              code: "needs_clarification",
              message: "ambiguous memory target",
            },
            candidates: (candidates ?? []).map((hit) => ({
              handle: hit.handle,
              snippet: hit.snippet,
              status: hit.status,
            })),
          },
          409,
        );
      case "target_not_found":
        return c.json(
          { error: { code: "target_not_found", message: "memory not found" } },
          404,
        );
      case "state_conflict":
        return c.json(
          {
            error: { code: "state_conflict", message: "memory state conflict" },
          },
          409,
        );
      case "idempotency_conflict":
        return apiError(
          c,
          409,
          "idempotency_key_reused",
          "idempotency key already used",
        );
      case "service_unavailable":
        return c.json(
          {
            error: {
              code: "memory_unavailable",
              message: "memory unavailable",
            },
          },
          503,
        );
      case "memory_graph_unavailable":
        // The configured remind build predates the graph ops (BAD_REQUEST):
        // a distinct, fixed 503 so clients can disable graph UI only.
        return c.json(
          {
            error: {
              code: "memory_graph_unavailable",
              message: "memory graph unavailable",
            },
          },
          503,
        );
      default:
        return validationError(c);
    }
  }

  /** Originating run+session binding: the run must belong to the session. */
  function requireOwnedRun(
    c: Context,
    sessionId: string,
    runId: string,
  ): { ok: true } | { ok: false; response: Response } {
    let run: { sessionId: string };
    try {
      run = repo.getRun(runId);
    } catch {
      return { ok: false, response: memoryRouteError(c, "target_not_found") };
    }
    if (run.sessionId !== sessionId) {
      return { ok: false, response: memoryRouteError(c, "target_not_found") };
    }
    return { ok: true };
  }

  function validSearchId(value: string): boolean {
    return value.length >= 1 && value.length <= 256;
  }

  function validHandle(value: string): boolean {
    return /^m[1-9][0-9]*$/.test(value);
  }

  /** Manual episode page limit: default when omitted, null when 1..50 fails. */
  function episodeLimit(
    raw: string | undefined,
    fallback: number,
  ): number | null {
    if (raw === undefined) {
      return fallback;
    }
    const value = Number(raw);
    return Number.isSafeInteger(value) && value >= 1 && value <= 50
      ? value
      : null;
  }

  /** Fixed graph failure mapping (never raw errors). */
  function memoryGraphErrorCode(
    error: unknown,
  ):
    | "target_not_found"
    | "memory_graph_unavailable"
    | "service_unavailable"
    | "validation_error" {
    if (
      error !== null &&
      typeof error === "object" &&
      "name" in error &&
      (error as { name?: unknown }).name === "MemoryManageError" &&
      "code" in error &&
      typeof (error as { code?: unknown }).code === "string"
    ) {
      const code = (error as { code: string }).code;
      if (code === "target_not_found") {
        return "target_not_found";
      }
      if (code === "validation_error") {
        return "validation_error";
      }
      if (code === "memory_graph_unavailable") {
        return "memory_graph_unavailable";
      }
    }
    return "service_unavailable";
  }

  // Companion diary: exactly one entry per local calendar day, newest day
  // first. Bounded read only; writes happen in the background service.
  app.get("/api/diary", (c) => {
    if (diary === null) {
      return c.json(
        {
          error: { code: "diary_unavailable", message: "diary is disabled" },
        },
        404,
      );
    }
    const query = strictQuery(c, ["limit", "month"]);
    if (!query.ok) {
      return validationError(c);
    }
    const rawLimit = query.values.limit;
    const rawMonth = query.values.month;
    if (rawMonth !== undefined) {
      if (rawLimit !== undefined || !/^\d{4}-(0[1-9]|1[0-2])$/.test(rawMonth)) {
        return validationError(c);
      }
      return c.json({ items: diary.listMonth(rawMonth) }, 200);
    }
    const limit = rawLimit === undefined ? 30 : Number(rawLimit);
    if (
      (rawLimit !== undefined && !/^[0-9]+$/.test(rawLimit)) ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 100
    ) {
      return validationError(c);
    }
    return c.json({ items: diary.list(limit) }, 200);
  });

  app.get("/api/diary/:day", (c) => {
    if (diary === null) {
      return c.json(
        {
          error: { code: "diary_unavailable", message: "diary is disabled" },
        },
        404,
      );
    }
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    const day = c.req.param("day");
    if (!isDiaryDay(day)) {
      return validationError(c);
    }
    return c.json({ entry: diary.get(day) }, 200);
  });

  /* ---------------- background memory activity (read-only) ---------- */
  // Browser view of the idle maintenance passes the memory service already
  // runs. Counts are fixed numeric summaries only; no memory bodies/text are
  // stored or returned. Newest-first keyset pages are bounded to 100.
  app.get("/api/memory/activity", (c) => {
    const query = strictQuery(c, ["limit", "cursor"]);
    if (!query.ok) {
      return validationError(c);
    }
    const rawLimit = query.values.limit;
    const limit = rawLimit === undefined ? 50 : Number(rawLimit);
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 100 ||
      (rawLimit !== undefined && !/^[0-9]+$/.test(rawLimit))
    ) {
      return validationError(c);
    }
    try {
      return c.json(
        repo.listMemoryMaintenanceRuns({
          limit,
          ...(query.values.cursor !== undefined
            ? { cursor: query.values.cursor }
            : {}),
        }),
        200,
      );
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  app.get("/api/memory/activity/summary", (c) => {
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    try {
      return c.json(repo.memoryMaintenanceSummary(now()), 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  // Read-only memory-content counts (active by kind, all statuses, and the
  // importance distribution from `record.stats` when remind supports it).
  // The service caches for five minutes with single-flight and returns
  // numbers only: no bodies, ids, or scopes.
  app.get("/api/memory/stats", async (c) => {
    if (memory === null) {
      return memoryUnavailable(c);
    }
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    try {
      const out = await memory.getMemoryStats();
      const body = MemoryStatsResponseSchema.parse({
        byKind: { ...out.byKind },
        byStatus: { ...out.byStatus },
        ...(out.importance !== undefined
          ? {
              importance: {
                scored: out.importance.scored,
                unscored: out.importance.unscored,
                buckets: out.importance.buckets.map((bucket) => ({
                  lt: bucket.lt,
                  count: bucket.count,
                })),
              },
            }
          : {}),
        computedAt: out.computedAt,
        truncated: out.truncated,
      });
      return c.json(body, 200);
    } catch {
      return memoryRouteError(c, "service_unavailable");
    }
  });

  // Read-only learning proposals from the SAME private store the learning
  // service/operator CLI use. No approve/reject route is added: the model
  // and browser can only inspect pending/approved/rejected lessons.
  app.get("/api/learning/proposals", (c) => {
    const query = strictQuery(c, ["limit", "status"]);
    if (!query.ok) {
      return validationError(c);
    }
    const rawLimit = query.values.limit;
    const limit = rawLimit === undefined ? 50 : Number(rawLimit);
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 100 ||
      (rawLimit !== undefined && !/^[0-9]+$/.test(rawLimit))
    ) {
      return validationError(c);
    }
    const status = query.values.status;
    if (
      status !== undefined &&
      status !== "pending" &&
      status !== "approved" &&
      status !== "rejected"
    ) {
      return validationError(c);
    }
    if (learningStore === null) {
      return apiError(c, 404, "not_found", "learning proposals unavailable");
    }
    try {
      const items = learningStore
        .listRecentProposals(status === undefined ? undefined : status, limit)
        .map((row) => ({
          id: row.id,
          kind: row.kind,
          lesson: row.lesson,
          evidence: row.evidence,
          applicability: row.applicability,
          status: row.status,
          createdAt: row.createdAt,
          decidedAt: row.decidedAt,
        }));
      return c.json({ items }, 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  // Global linked-memory graph (read-only, never heats/feedback). Strict
  // closed query: `includeRetired` is exactly true|false; `runId`, when
  // present, must be an owned run of this session, and when omitted the
  // snapshot is minted run-less (session-scoped, view-only). Opaque mN
  // handles only; raw ids never cross the boundary.
  app.get("/api/sessions/:sessionId/memory/graph", async (c) => {
    if (memory === null) {
      return memoryUnavailable(c);
    }
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const parsed = parseQuery(
      c,
      ["includeRetired", "runId"],
      MemoryGraphGlobalQuerySchema,
    );
    if (!parsed.ok) {
      return parsed.response;
    }
    const owned =
      parsed.data.runId === undefined
        ? { ok: true as const }
        : requireOwnedRun(c, session.id, parsed.data.runId);
    if (!owned.ok) {
      return owned.response;
    }
    try {
      repo.getSession(session.id);
    } catch (error) {
      return mapDomainError(c, error);
    }
    try {
      const out = await memory.getMemoryGraphGlobal(session.id, {
        includeRetired: parsed.data.includeRetired === "true",
        runId: parsed.data.runId ?? null,
      });
      const body = MemoryGraphResponseSchema.parse({
        searchId: out.searchId,
        version: out.version,
        scope: out.scope,
        center: out.center,
        nodes: out.nodes.map((node) => ({ ...node })),
        edges: out.edges.map((edge) => ({ ...edge })),
        truncated: out.truncated,
      });
      return c.json(body, 200);
    } catch (error) {
      return memoryRouteError(c, memoryGraphErrorCode(error));
    }
  });

  // Local graph around one already-bound search handle: `searchId`+`handle`
  // resolve through the SAME durable snapshot path as detail (historical,
  // session-bound, never rebound to latest memory). Strict query only.
  app.get("/api/sessions/:sessionId/memory/graph/local", async (c) => {
    if (memory === null) {
      return memoryUnavailable(c);
    }
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const parsed = parseQuery(
      c,
      ["searchId", "handle", "depth", "runId"],
      MemoryGraphLocalQuerySchema,
    );
    if (!parsed.ok) {
      return parsed.response;
    }
    const owned =
      parsed.data.runId === undefined
        ? { ok: true as const }
        : requireOwnedRun(c, session.id, parsed.data.runId);
    if (!owned.ok) {
      return owned.response;
    }
    try {
      repo.getSession(session.id);
    } catch (error) {
      return mapDomainError(c, error);
    }
    try {
      const out = await memory.getMemoryGraphLocal(session.id, {
        searchId: parsed.data.searchId,
        handle: parsed.data.handle,
        ...(parsed.data.depth !== undefined
          ? { depth: parsed.data.depth === "2" ? (2 as const) : (1 as const) }
          : {}),
        runId: parsed.data.runId ?? null,
      });
      const body = MemoryGraphResponseSchema.parse({
        searchId: out.searchId,
        version: out.version,
        scope: out.scope,
        center: out.center,
        nodes: out.nodes.map((node) => ({ ...node })),
        edges: out.edges.map((edge) => ({ ...edge })),
        truncated: out.truncated,
      });
      return c.json(body, 200);
    } catch (error) {
      return memoryRouteError(c, memoryGraphErrorCode(error));
    }
  });

  // Session episode list (read-only reference layer): bounded summaries
  // from remind `episode.list`. Raw record/event ids never cross; the
  // opaque episode key is the only identifier. Strict query only.
  app.get("/api/sessions/:sessionId/memory/episodes", async (c) => {
    if (memory === null) {
      return memoryUnavailable(c);
    }
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const parsed = parseQuery(
      c,
      ["limit", "cursor"],
      MemoryEpisodesQuerySchema,
    );
    if (!parsed.ok) {
      return parsed.response;
    }
    const limit = episodeLimit(parsed.data.limit, 20);
    if (limit === null) {
      return validationError(c);
    }
    try {
      repo.getSession(session.id);
    } catch (error) {
      return mapDomainError(c, error);
    }
    try {
      const out = await memory.getMemoryEpisodes({
        limit,
        ...(parsed.data.cursor !== undefined
          ? { cursor: parsed.data.cursor }
          : {}),
      });
      const body = MemoryEpisodesResponseSchema.parse({
        items: out.items.map((item) => ({ ...item })),
        nextCursor: out.nextCursor,
      });
      return c.json(body, 200);
    } catch (error) {
      return memoryRouteError(c, memoryGraphErrorCode(error));
    }
  });

  // One episode's bounded window summaries (read-only): span ranges and
  // snippets only, never the underlying record/event ids. Strict query.
  app.get("/api/sessions/:sessionId/memory/episodes/windows", async (c) => {
    if (memory === null) {
      return memoryUnavailable(c);
    }
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const parsed = parseQuery(
      c,
      ["episodeKey", "limit", "cursor"],
      MemoryEpisodeWindowsQuerySchema,
    );
    if (!parsed.ok) {
      return parsed.response;
    }
    const limit = episodeLimit(parsed.data.limit, 50);
    if (limit === null) {
      return validationError(c);
    }
    try {
      repo.getSession(session.id);
    } catch (error) {
      return mapDomainError(c, error);
    }
    try {
      const out = await memory.getMemoryEpisodeWindows({
        episodeKey: parsed.data.episodeKey,
        limit,
        ...(parsed.data.cursor !== undefined
          ? { cursor: parsed.data.cursor }
          : {}),
      });
      const body = MemoryEpisodeWindowsResponseSchema.parse({
        items: out.items.map((item) => ({ ...item })),
        nextCursor: out.nextCursor,
      });
      return c.json(body, 200);
    } catch (error) {
      return memoryRouteError(c, memoryGraphErrorCode(error));
    }
  });

  // Explicit search (read, no idempotency key, allowed while draining:
  // reads never stage and never heat). `runId` is optional: when supplied it
  // must be an owned Run of this session; when omitted (a fresh session with
  // no completed Run) the snapshot is minted run-less and stays view-only.
  app.post("/api/sessions/:sessionId/memory/search", async (c) => {
    if (memory === null) {
      return memoryUnavailable(c);
    }
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const parsed = await parseJsonBodyFor(c, MemorySearchRequestSchema);
    if (!parsed.ok) {
      return parsed.response;
    }
    const runId = parsed.data.runId ?? null;
    if (runId !== null) {
      const owned = requireOwnedRun(c, session.id, runId);
      if (!owned.ok) {
        return owned.response;
      }
    }
    try {
      repo.getSession(session.id);
    } catch (error) {
      return mapDomainError(c, error);
    }
    try {
      const out = await memory.searchMemories({
        sessionId: session.id,
        runId,
        query: parsed.data.query,
        limit: parsed.data.limit,
      });
      const body = MemorySearchResponseSchema.parse({
        searchId: out.searchId,
        hits: out.hits.map((hit) => ({ ...hit })),
      });
      return c.json(body, 200);
    } catch (error) {
      const code =
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        typeof (error as { code?: unknown }).code === "string"
          ? ((error as { code: string }).code as
              | "validation_error"
              | "service_unavailable")
          : "service_unavailable";
      if (
        error !== null &&
        typeof error === "object" &&
        "name" in error &&
        (error as { name?: unknown }).name === "MemoryManageError"
      ) {
        return memoryRouteError(
          c,
          code === "validation_error"
            ? "validation_error"
            : "service_unavailable",
        );
      }
      return memoryRouteError(c, "service_unavailable");
    }
  });

  // Confirmation detail: immutable cited snapshot vs live current record.
  app.get(
    "/api/sessions/:sessionId/memory/searches/:searchId/items/:handle",
    async (c) => {
      if (memory === null) {
        return memoryUnavailable(c);
      }
      const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
      if ("response" in session) {
        return session.response;
      }
      const searchId = c.req.param("searchId");
      const handle = c.req.param("handle");
      if (!validSearchId(searchId) || !validHandle(handle)) {
        return validationError(c);
      }
      if (!strictQuery(c, []).ok) {
        return validationError(c);
      }
      try {
        repo.getSession(session.id);
      } catch (error) {
        return mapDomainError(c, error);
      }
      try {
        const out = await memory.getMemoryDetail({
          sessionId: session.id,
          searchId,
          handle,
        });
        const body = MemoryDetailResponseSchema.parse({
          snapshot: { ...out.snapshot },
          current: { ...out.current },
          stale: out.stale,
        });
        return c.json(body, 200);
      } catch (error) {
        if (
          error !== null &&
          typeof error === "object" &&
          "name" in error &&
          (error as { name?: unknown }).name === "MemoryManageError"
        ) {
          const code =
            "code" in error &&
            typeof (error as { code?: unknown }).code === "string"
              ? ((error as { code: string }).code as
                  | "target_not_found"
                  | "service_unavailable"
                  | "validation_error")
              : "service_unavailable";
          if (code === "target_not_found") {
            return memoryRouteError(c, "target_not_found");
          }
          if (code === "validation_error") {
            return memoryRouteError(c, "validation_error");
          }
          return memoryRouteError(c, "service_unavailable");
        }
        return memoryRouteError(c, "service_unavailable");
      }
    },
  );

  // Per-run recall exposure for answer citations (read-only, allowed
  // while draining): returns the exact snippet the model saw as `mN`
  // during ONE run. Answer citations bind to their own run's recall
  // exposure, never to the latest explicit management search.
  app.get(
    "/api/sessions/:sessionId/memory/recall/:runId/items/:citation",
    async (c) => {
      if (memory === null) {
        return memoryUnavailable(c);
      }
      const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
      if ("response" in session) {
        return session.response;
      }
      const runId = c.req.param("runId");
      const citation = c.req.param("citation");
      if (!validHandle(citation)) {
        return validationError(c);
      }
      if (!strictQuery(c, []).ok) {
        return validationError(c);
      }
      const owned = requireOwnedRun(c, session.id, runId);
      if (!owned.ok) {
        return owned.response;
      }
      try {
        repo.getSession(session.id);
      } catch (error) {
        return mapDomainError(c, error);
      }
      const out = memory.getMemoryRecallExposure({
        sessionId: session.id,
        runId,
        citation,
      });
      if (out === null) {
        return memoryRouteError(c, "target_not_found");
      }
      const body = MemoryRecallExposureResponseSchema.parse({
        runId: out.runId,
        citation: out.citation,
        snippet: out.snippet,
        revision: out.revision,
        kind: out.kind,
      });
      return c.json(body, 200);
    },
  );

  // Stage one mutation (keyed 202, draining-aware: a stored operation for
  // the same key replays verbatim instead of 503; fresh keys get 503
  // without staging anything).
  app.post("/api/sessions/:sessionId/memory/mutations", async (c) => {
    const started = now();
    if (memory === null) {
      return memoryUnavailable(c);
    }
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const keyed = requireIdempotencyKey(c);
    if ("response" in keyed) {
      return keyed.response;
    }
    const parsed = await parseJsonBodyFor(c, MemoryMutationRequestSchema);
    if (!parsed.ok) {
      return parsed.response;
    }
    if (
      parsed.data.kind === "record.correct" &&
      parsed.data.correctionBody === undefined
    ) {
      return validationError(c);
    }
    if (
      parsed.data.kind !== "record.correct" &&
      parsed.data.correctionBody !== undefined
    ) {
      return validationError(c);
    }
    const owned = requireOwnedRun(c, session.id, parsed.data.runId);
    if (!owned.ok) {
      return owned.response;
    }
    try {
      repo.getSession(session.id);
    } catch (error) {
      return mapDomainError(c, error);
    }
    if (isDraining()) {
      // No staging while draining: replay the stored operation for this
      // exact key (same frozen request/key retry wins over 503), else 503
      // without persisting anything. The immutable request hash is
      // recomputed for the incoming (kind/body/target): a same-key request
      // with drifted content is a 409 `idempotency_key_reused` here exactly
      // as on the normal path, never a silent "deduplicated" replay of a
      // different mutation.
      try {
        const existing = repo.getMemoryOperationByKey(keyed.key.toLowerCase());
        if (existing !== null && existing.sessionId === session.id) {
          const replay = memory.hashDrainingReplay({
            kind: parsed.data.kind,
            sessionId: session.id,
            searchId: parsed.data.searchId,
            ...(parsed.data.handle !== undefined
              ? { handle: parsed.data.handle }
              : {}),
            ...(parsed.data.correctionBody !== undefined
              ? { correctionBody: parsed.data.correctionBody }
              : {}),
          });
          if (replay === null) {
            return shuttingDown(c);
          }
          if (
            replay.requestHash !== existing.requestHash ||
            existing.kind !== parsed.data.kind ||
            existing.recordId !== replay.recordId
          ) {
            return memoryRouteError(c, "idempotency_conflict");
          }
          const body = MemoryMutationResponseSchema.parse({
            operationId: existing.id,
            status: existing.status,
            deduplicated: true,
          });
          logger.info("http.memory.mutations", {
            sessionId: session.id,
            status: 202,
            durationMs: Math.max(now() - started, 0),
          });
          return c.json(body, 202);
        }
      } catch {
        // Fall through to 503 below.
      }
      return shuttingDown(c);
    }
    try {
      const out = await memory.stageMemoryMutation({
        sessionId: session.id,
        runId: parsed.data.runId,
        kind: parsed.data.kind,
        searchId: parsed.data.searchId,
        ...(parsed.data.handle !== undefined
          ? { handle: parsed.data.handle }
          : {}),
        ...(parsed.data.correctionBody !== undefined
          ? { correctionBody: parsed.data.correctionBody }
          : {}),
        idempotencyKey: keyed.key,
        // Trusted USER UI selection: hardcoded server-side for the HTTP
        // user path only. The model tool path hardcodes false instead.
        trustedSelection: true,
      });
      if (!out.ok) {
        return memoryRouteError(c, out.code, out.candidates);
      }
      const body = MemoryMutationResponseSchema.parse({
        operationId: out.operationId,
        status: out.status,
        deduplicated: out.deduplicated,
      });
      logger.info("http.memory.mutations", {
        sessionId: session.id,
        status: 202,
        durationMs: Math.max(now() - started, 0),
      });
      return c.json(body, 202);
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "name" in error &&
        (error as { name?: unknown }).name === "MemoryManageCancelled"
      ) {
        return shuttingDown(c);
      }
      return memoryRouteError(c, "service_unavailable");
    }
  });

  // Durable operation status (queued vs acked/error; session-guarded).
  app.get("/api/sessions/:sessionId/memory/operations/:operationId", (c) => {
    if (memory === null) {
      return memoryUnavailable(c);
    }
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const operation = requireUuid(c, c.req.param("operationId"), "operationId");
    if ("response" in operation) {
      return operation.response;
    }
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    try {
      repo.getSession(session.id);
    } catch (error) {
      return mapDomainError(c, error);
    }
    const out = memory.getMemoryOperation(session.id, operation.id);
    if (out === null) {
      return apiError(c, 404, "not_found", "resource not found");
    }
    const body = MemoryOperationResponseSchema.parse({
      operationId: out.operationId,
      kind: out.kind,
      recordRevision: out.recordRevision,
      status: out.status,
    });
    return c.json(body, 200);
  });
}
