import {
  ActiveRunResponseSchema,
  AgoraHttpDecisionRequestSchema,
  AgoraHttpDecisionResponseSchema,
  AgoraHttpListResponseSchema,
  AgoraHttpProposalViewSchema,
  AgoraHttpSendRequestSchema,
  AgoraHttpSendResponseSchema,
  AgoraHttpShowResponseSchema,
  CancelRunRequestSchema,
  CancelRunResponseSchema,
  CreateSessionRequestSchema,
  CreateSessionResponseSchema,
  DeletePendingMessageResponseSchema,
  EventsQuerySchema,
  HistoryQuerySchema,
  IDEMPOTENCY_SCOPE_SESSIONS_CREATE,
  IdempotencyLookupQuerySchema,
  messageScope,
  PendingMessageListResponseSchema,
  PostMessageOrPendingResponseSchema,
  PostMessageRequestSchema,
  PostMessageResponseSchema,
  PostRetryRequestSchema,
  ProposalApprove202ResponseSchema,
  ProposalApproveRequestSchema,
  ProposalExecutionViewSchema,
  ProposalRejectRequestSchema,
  ProposalRejectResponseSchema,
  ProposalsListResponseSchema,
  proposalApproveScope,
  RunStatusResponseSchema,
  retryScope,
  SessionsListQuerySchema,
} from "@companion/contracts";
import {
  AGORA_BASE_URL,
  type AgoraProposalRow,
  agoraWritePath,
  IdempotencyConflictError,
  RepositoryNotFoundError,
} from "@companion/kernel";
import type { Context, Hono } from "hono";
import {
  apiError,
  mapDomainError,
  parseJsonBodyFor,
  parseQuery,
  readJsonBody,
  requireIdempotencyKey,
  requireUuid,
  shuttingDown,
  strictQuery,
  tryReplayStored,
  validationError,
} from "./http_helpers.js";
import type { AppRouteContext } from "./routes_context.js";

export function registerSessionsRoutes(app: Hono, ctx: AppRouteContext): void {
  const {
    config,
    repo,
    engine,
    logger,
    now,
    actionsEnabled,
    createEnabled,
    agora,
    sessionPresence,
    controls,
    isDraining,
  } = ctx;

  /**
   * Draining replay helpers: a stored key replays verbatim through the
   * shared `tryReplayStored` helper; everything else maps to null (→ 503).
   */
  function tryReplayStoredMessage(
    c: Context,
    sessionId: string,
    key: string,
    text: string,
    uiContext: Record<string, unknown>,
    started: number,
  ): Response | null {
    return tryReplayStored(c, {
      lookup: () =>
        repo.lookupIdempotencyForSession(
          sessionId,
          key,
          messageScope(sessionId),
        ),
      invoke: () =>
        repo.postMessageOrQueue(
          sessionId,
          { text, uiContext },
          { key, now: now(), timeZone: config.timeZone },
        ),
      schema: PostMessageOrPendingResponseSchema,
      log: (body, status) => {
        logger.info("http.sessions.messages", {
          sessionId,
          ...("turnId" in body
            ? { turnId: body.turnId }
            : { pendingId: body.pending.id }),
          status,
          durationMs: Math.max(now() - started, 0),
        });
      },
    });
  }

  function tryReplayStoredRetry(
    c: Context,
    sessionId: string,
    turnId: string,
    key: string,
    started: number,
  ): Response | null {
    return tryReplayStored(c, {
      lookup: () =>
        repo.lookupIdempotencyForSession(sessionId, key, retryScope(turnId)),
      invoke: () => repo.postRetry(sessionId, turnId, { key, now: now() }),
      schema: PostMessageResponseSchema,
      log: (_body, status) => {
        logger.info("http.sessions.retries", {
          sessionId,
          turnId,
          status,
          durationMs: Math.max(now() - started, 0),
        });
      },
    });
  }

  function tryReplayStoredApprove(
    c: Context,
    sessionId: string,
    proposalId: string,
    proposalHash: string,
    key: string,
    started: number,
  ): Response | null {
    return tryReplayStored(c, {
      lookup: () =>
        repo.lookupIdempotencyForSession(
          sessionId,
          key,
          proposalApproveScope(proposalId),
        ),
      invoke: () =>
        repo.approveProposal(
          sessionId,
          proposalId,
          { proposalHash },
          { key, now: now() },
        ),
      schema: ProposalApprove202ResponseSchema,
      log: (_body, status) => {
        logger.info("http.proposals.approve", {
          sessionId,
          proposalId,
          status,
          durationMs: Math.max(now() - started, 0),
        });
      },
      onError: (error) =>
        error instanceof IdempotencyConflictError ||
        error instanceof RepositoryNotFoundError
          ? mapDomainError(c, error)
          : null,
    });
  }
  /** Project one stored AGORA row into the exact browser review contract. */
  function agoraProposalView(row: AgoraProposalRow): unknown {
    const payload = row.payload as {
      name?: unknown;
      description?: unknown;
      title?: unknown;
      body?: unknown;
      threadId?: unknown;
    };
    return AgoraHttpProposalViewSchema.parse({
      proposalId: row.id,
      operation: row.operation,
      status: row.status,
      // Fixed by operation; never derived from request input.
      destination: `${AGORA_BASE_URL}${agoraWritePath(row.operation, row.payload)}`,
      payloadHash: row.payloadHash,
      name: typeof payload.name === "string" ? payload.name : null,
      description:
        typeof payload.description === "string" ? payload.description : null,
      title: typeof payload.title === "string" ? payload.title : null,
      body: typeof payload.body === "string" ? payload.body : null,
      threadId: typeof payload.threadId === "string" ? payload.threadId : null,
      createdAt: row.createdAt,
      expiresAt: row.expiresAt,
      decidedAt: row.decidedAt,
      consumedAt: row.consumedAt,
      httpStatus: row.httpStatus,
      resultCode: row.resultCode,
      resultThreadId: row.resultThreadId,
      resultUrl: row.resultUrl,
    });
  }
  /* ---------------- sessions ---------------- */

  // Bounded, human-readable session list for the chat selector. Titles and
  // previews are derived from stored turns; no read/ack state is invented.
  app.get("/api/sessions", (c) => {
    const parsed = parseQuery(c, ["limit"], SessionsListQuerySchema);
    if (!parsed.ok) {
      return parsed.response;
    }
    try {
      return c.json(repo.listSessions({ limit: parsed.data.limit }), 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  // Chat-page heartbeat: the spontaneous service targets the session the
  // user is actually looking at when this is fresh. In-memory only.
  app.post("/api/sessions/:sessionId/presence", async (c) => {
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const raw = await readJsonBody(c);
    if (!raw.ok) {
      return validationError(c);
    }
    const body: unknown = raw.value;
    if (
      typeof body !== "object" ||
      body === null ||
      Array.isArray(body) ||
      Object.keys(body).length !== 0
    ) {
      return validationError(c);
    }
    sessionPresence?.touch(session.id, now());
    return c.json({ ok: true }, 200);
  });

  app.post("/api/sessions", async (c) => {
    const started = now();
    const keyed = requireIdempotencyKey(c);
    if ("response" in keyed) {
      return keyed.response;
    }
    const parsed = await parseJsonBodyFor(c, CreateSessionRequestSchema);
    if (!parsed.ok) {
      return parsed.response;
    }
    try {
      const out = repo.createSession({ key: keyed.key, now: now() });
      const body = CreateSessionResponseSchema.parse(out.body);
      logger.info("http.sessions.create", {
        status: out.status,
        durationMs: Math.max(now() - started, 0),
      });
      return c.json(body, out.status as 201);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  /* ---------------- messages ---------------- */

  app.post("/api/sessions/:sessionId/messages", async (c) => {
    const started = now();
    // No early draining reject here: the admission gate runs after body
    // await/validation so a stored idempotency replay wins over 503.
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const keyed = requireIdempotencyKey(c);
    if ("response" in keyed) {
      return keyed.response;
    }
    const parsedBody = await parseJsonBodyFor(c, PostMessageRequestSchema);
    if (!parsedBody.ok) {
      return parsedBody.response;
    }
    // Draining admission re-check immediately before queueing (no await
    // between here and repo.postMessage, so a drain that begins mid-flight
    // cannot slip a fresh mutation into the queue). A stored response for
    // this exact request replays verbatim instead of 503; everything else
    // is rejected without persisting.
    if (isDraining()) {
      const replayed = tryReplayStoredMessage(
        c,
        session.id,
        keyed.key,
        parsedBody.data.text,
        parsedBody.data.uiContext as Record<string, unknown>,
        started,
      );
      if (replayed !== null) {
        return replayed;
      }
      return shuttingDown(c);
    }
    try {
      const out = repo.postMessageOrQueue(
        session.id,
        {
          text: parsedBody.data.text,
          uiContext: parsedBody.data.uiContext as Record<string, unknown>,
        },
        { key: keyed.key, now: now(), timeZone: config.timeZone },
      );
      const body = PostMessageOrPendingResponseSchema.parse(out.body);
      logger.info("http.sessions.messages", {
        sessionId: session.id,
        ...("turnId" in body
          ? { turnId: body.turnId }
          : { pendingId: body.pending.id }),
        status: out.status,
        bytes: parsedBody.bytes,
        durationMs: Math.max(now() - started, 0),
      });
      return c.json(body, out.status as 202);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  app.get("/api/sessions/:sessionId/pending-messages", (c) => {
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    try {
      const body = PendingMessageListResponseSchema.parse(
        repo.listPendingMessages(session.id),
      );
      return c.json(body, 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  app.delete("/api/sessions/:sessionId/pending-messages/:pendingId", (c) => {
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const pending = requireUuid(c, c.req.param("pendingId"), "pendingId");
    if ("response" in pending) {
      return pending.response;
    }
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    try {
      const body = DeletePendingMessageResponseSchema.parse(
        repo.deletePendingMessage(session.id, pending.id),
      );
      return c.json(body, 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  /* ---------------- retries ---------------- */

  app.post("/api/sessions/:sessionId/turns/:turnId/retries", async (c) => {
    const started = now();
    // No early draining reject here: the admission gate runs after body
    // await/validation so a stored idempotency replay wins over 503.
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const turn = requireUuid(c, c.req.param("turnId"), "turnId");
    if ("response" in turn) {
      return turn.response;
    }
    const keyed = requireIdempotencyKey(c);
    if ("response" in keyed) {
      return keyed.response;
    }
    const parsed = await parseJsonBodyFor(c, PostRetryRequestSchema);
    if (!parsed.ok) {
      return parsed.response;
    }
    // Draining admission re-check immediately before queueing (no await
    // between here and repo.postRetry, so a drain that begins mid-flight
    // cannot slip a fresh mutation into the queue). A stored response for
    // this exact request replays verbatim instead of 503; everything else
    // is rejected without persisting.
    if (isDraining()) {
      const replayed = tryReplayStoredRetry(
        c,
        session.id,
        turn.id,
        keyed.key,
        started,
      );
      if (replayed !== null) {
        return replayed;
      }
      return shuttingDown(c);
    }
    try {
      const out = repo.postRetry(session.id, turn.id, {
        key: keyed.key,
        now: now(),
      });
      const body = PostMessageResponseSchema.parse(out.body);
      logger.info("http.sessions.retries", {
        sessionId: session.id,
        turnId: turn.id,
        status: out.status,
        durationMs: Math.max(now() - started, 0),
      });
      return c.json(body, out.status as 202);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  /* ---------------- cancel (keyless, state-idempotent) ---------------- */

  app.post("/api/sessions/:sessionId/runs/:runId/cancel", async (c) => {
    const started = now();
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const run = requireUuid(c, c.req.param("runId"), "runId");
    if ("response" in run) {
      return run.response;
    }
    const parsed = await parseJsonBodyFor(c, CancelRunRequestSchema);
    if (!parsed.ok) {
      return parsed.response;
    }
    try {
      // Engine.cancel commits the DB transition first, then aborts (§11.3).
      const out = engine.cancel(session.id, run.id);
      const body = CancelRunResponseSchema.parse({
        run: { id: run.id, status: out.status },
      });
      logger.info("http.runs.cancel", {
        sessionId: session.id,
        runId: run.id,
        status: out.status,
        durationMs: Math.max(now() - started, 0),
      });
      return c.json(body, 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  /* ---------------- C18 proposals (§18.4) ---------------- */

  // Bounded proposed-action list (session-scoped, ordered newest-first).
  app.get("/api/sessions/:sessionId/proposals", (c) => {
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    try {
      const body = repo.listProposals(session.id);
      ProposalsListResponseSchema.parse(body);
      return c.json(body, 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  // Approve (keyed, exactly-once external write): strict `{ proposalHash }`
  // body. No early draining reject: a stored idempotency replay wins over
  // 503 (same admission pattern as messages/retries).
  app.post(
    "/api/sessions/:sessionId/proposals/:proposalId/approve",
    async (c) => {
      const started = now();
      const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
      if ("response" in session) {
        return session.response;
      }
      const proposal = requireUuid(c, c.req.param("proposalId"), "proposalId");
      if ("response" in proposal) {
        return proposal.response;
      }
      const keyed = requireIdempotencyKey(c);
      if ("response" in keyed) {
        return keyed.response;
      }
      const parsedBody = await parseJsonBodyFor(
        c,
        ProposalApproveRequestSchema,
      );
      if (!parsedBody.ok) {
        return parsedBody.response;
      }
      // Per-tool disabled composition: resolve the proposal FIRST
      // (ownership-safe bounded read, no mutation), then admit ONLY the
      // tool's own surface BEFORE any repository mutation/grant/queue.
      // A pending create staged before restart is refused after
      // createEnabled is turned off even while reschedule stays enabled,
      // and vice versa. Fixed 409 code, no ids or content in the body.
      // Foreign/unknown proposals stay 404; hash/replay semantics live
      // inside repo.approveProposal below and are unchanged here.
      let proposalTool: string;
      try {
        const listed = repo.listProposals(session.id);
        const found = listed.proposals.find(
          (entry) => entry.proposalId === proposal.id,
        );
        if (found === undefined) {
          return apiError(c, 404, "not_found", "resource not found");
        }
        proposalTool = found.tool;
      } catch (error) {
        return mapDomainError(c, error);
      }
      const toolEnabled =
        proposalTool === "calendar.create"
          ? createEnabled === true
          : proposalTool === "calendar.reschedule"
            ? actionsEnabled === true
            : false;
      if (toolEnabled !== true) {
        return c.json(
          {
            error: {
              code: "action_execution_disabled",
              message: "action execution is disabled",
            },
          },
          409,
        );
      }
      // Draining admission re-check immediately before the repository call
      // (no await between here and repo.approveProposal). A stored response
      // for this exact request replays verbatim instead of 503; anything
      // else is rejected without persisting.
      if (isDraining()) {
        const replayed = tryReplayStoredApprove(
          c,
          session.id,
          proposal.id,
          parsedBody.data.proposalHash,
          keyed.key,
          started,
        );
        if (replayed !== null) {
          return replayed;
        }
        return shuttingDown(c);
      }
      try {
        const out = repo.approveProposal(
          session.id,
          proposal.id,
          { proposalHash: parsedBody.data.proposalHash },
          { key: keyed.key, now: now(), timeZone: config.timeZone },
        );
        const body = ProposalApprove202ResponseSchema.parse(out.body);
        logger.info("http.proposals.approve", {
          sessionId: session.id,
          proposalId: proposal.id,
          status: out.status,
          bytes: parsedBody.bytes,
          durationMs: Math.max(now() - started, 0),
        });
        return c.json(body, out.status as 202);
      } catch (error) {
        return mapDomainError(c, error);
      }
    },
  );

  // Execution + receipt read for ONE session-owned proposal (C22): the real
  // persisted execution status, the external-call marker (the exact Stop
  // boundary), and the real receipt once terminal. Bounded read, no writes.
  app.get("/api/sessions/:sessionId/proposals/:proposalId/execution", (c) => {
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const proposal = requireUuid(c, c.req.param("proposalId"), "proposalId");
    if ("response" in proposal) {
      return proposal.response;
    }
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    try {
      const body = ProposalExecutionViewSchema.parse(
        repo.getProposalExecution(session.id, proposal.id),
      );
      return c.json(body, 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  // Reject (KEYLESS, state-idempotent): strict `{ proposalHash }` body;
  // Idempotency-Key is deliberately not used (§18.4). No draining gate: a
  // reject creates no Run and no queued work (same family as Cancel).
  app.post(
    "/api/sessions/:sessionId/proposals/:proposalId/reject",
    async (c) => {
      const started = now();
      const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
      if ("response" in session) {
        return session.response;
      }
      const proposal = requireUuid(c, c.req.param("proposalId"), "proposalId");
      if ("response" in proposal) {
        return proposal.response;
      }
      if (c.req.header("idempotency-key") !== undefined) {
        // Keyless route: carrying a key is not this route's invention.
        return validationError(c, "idempotency-key is not used for reject");
      }
      const parsedBody = await parseJsonBodyFor(c, ProposalRejectRequestSchema);
      if (!parsedBody.ok) {
        return parsedBody.response;
      }
      try {
        const out = repo.rejectProposal(
          session.id,
          proposal.id,
          { proposalHash: parsedBody.data.proposalHash },
          { now: now(), timeZone: config.timeZone },
        );
        const body = ProposalRejectResponseSchema.parse(out.body);
        logger.info("http.proposals.reject", {
          sessionId: session.id,
          proposalId: proposal.id,
          status: out.status,
          bytes: parsedBody.bytes,
          durationMs: Math.max(now() - started, 0),
        });
        return c.json(body, 200);
      } catch (error) {
        return mapDomainError(c, error);
      }
    },
  );

  /* ---------------- AGORA session review (human-only) ---------------- */

  // Read-only, exact-session proposal list. Operator-created (null session)
  // and other-session rows are never returned. Bounded newest-first.
  app.get("/api/sessions/:sessionId/agora/proposals", (c) => {
    if (agora === null) {
      return apiError(c, 404, "not_found", "resource not found");
    }
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) return session.response;
    if (!strictQuery(c, []).ok) return validationError(c);
    try {
      repo.getSession(session.id);
      const proposals = agora
        .listForSession(session.id)
        .slice(0, 100)
        .map((row) => agoraProposalView(row));
      return c.json(AgoraHttpListResponseSchema.parse({ proposals }), 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  // One exact proposal owned by this session (foreign/operator -> fixed 404).
  app.get("/api/sessions/:sessionId/agora/proposals/:proposalId", (c) => {
    if (agora === null) {
      return apiError(c, 404, "not_found", "resource not found");
    }
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) return session.response;
    const proposal = requireUuid(c, c.req.param("proposalId"), "proposalId");
    if ("response" in proposal) return proposal.response;
    if (!strictQuery(c, []).ok) return validationError(c);
    try {
      repo.getSession(session.id);
      const body = AgoraHttpShowResponseSchema.parse({
        proposal: agoraProposalView(
          agora.showForSession(proposal.id, session.id),
        ),
      });
      return c.json(body, 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  // Exact-hash approve. State-idempotent (repeat approve of the same exact
  // bytes returns the already-approved row); wrong hash/state is a fixed
  // 409. This route never sends and never accepts content.
  app.post(
    "/api/sessions/:sessionId/agora/proposals/:proposalId/approve",
    async (c) => {
      if (agora === null) {
        return apiError(c, 404, "not_found", "resource not found");
      }
      const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
      if ("response" in session) return session.response;
      const proposal = requireUuid(c, c.req.param("proposalId"), "proposalId");
      if ("response" in proposal) return proposal.response;
      const parsed = await parseJsonBodyFor(c, AgoraHttpDecisionRequestSchema);
      if (!parsed.ok) return parsed.response;
      try {
        repo.getSession(session.id);
        const row = agora.approveForSession(
          proposal.id,
          parsed.data.payloadHash,
          session.id,
          now(),
        );
        const body = AgoraHttpDecisionResponseSchema.parse({
          proposal: agoraProposalView(row),
        });
        logger.info("http.agora.approve", {
          sessionId: session.id,
          proposalId: proposal.id,
          status: row.status,
        });
        return c.json(body, 200);
      } catch (error) {
        return mapDomainError(c, error);
      }
    },
  );

  // Exact-hash reject. Keyless and state-idempotent (repeat reject of the
  // same exact bytes returns the rejected row). A stale hash never decides.
  app.post(
    "/api/sessions/:sessionId/agora/proposals/:proposalId/reject",
    async (c) => {
      if (agora === null) {
        return apiError(c, 404, "not_found", "resource not found");
      }
      const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
      if ("response" in session) return session.response;
      const proposal = requireUuid(c, c.req.param("proposalId"), "proposalId");
      if ("response" in proposal) return proposal.response;
      const parsed = await parseJsonBodyFor(c, AgoraHttpDecisionRequestSchema);
      if (!parsed.ok) return parsed.response;
      try {
        repo.getSession(session.id);
        const row = agora.rejectForSession(
          proposal.id,
          parsed.data.payloadHash,
          session.id,
          now(),
        );
        const body = AgoraHttpDecisionResponseSchema.parse({
          proposal: agoraProposalView(row),
        });
        logger.info("http.agora.reject", {
          sessionId: session.id,
          proposalId: proposal.id,
          status: row.status,
        });
        return c.json(body, 200);
      } catch (error) {
        return mapDomainError(c, error);
      }
    },
  );

  // Explicit human Send click: exactly one already-approved proposal with
  // this exact hash goes through the SAME host-side store/transport primitive
  // the model tool uses. Never approves first; never a browser->AGORA POST.
  app.post(
    "/api/sessions/:sessionId/agora/proposals/:proposalId/send",
    async (c) => {
      if (agora === null) {
        return apiError(c, 404, "not_found", "resource not found");
      }
      const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
      if ("response" in session) return session.response;
      const proposal = requireUuid(c, c.req.param("proposalId"), "proposalId");
      if ("response" in proposal) return proposal.response;
      const parsed = await parseJsonBodyFor(c, AgoraHttpSendRequestSchema);
      if (!parsed.ok) return parsed.response;
      // No idempotency replay exists for a send; during drain refuse the new
      // external write with the standard 503/Retry-After.
      if (isDraining()) return shuttingDown(c);
      const endAgoraSend = controls.beginAgoraSend();
      try {
        repo.getSession(session.id);
        const result = await agora.send(proposal.id, parsed.data.payloadHash, {
          sessionId: session.id,
          now: now(),
          // Explicit human Send click: may consume a browser approval.
          actor: "human",
        });
        if (result.kind === "throttled") {
          const row = agora.showForSession(proposal.id, session.id);
          c.header(
            "Retry-After",
            String(Math.max(1, Math.ceil(result.retryAfterMs / 1000))),
          );
          return c.json(
            AgoraHttpSendResponseSchema.parse({
              outcome: "throttled",
              proposal: agoraProposalView(row),
              retryAfterMs: result.retryAfterMs,
            }),
            429,
          );
        }
        if (result.kind === "key_missing") {
          const row = agora.showForSession(proposal.id, session.id);
          return c.json(
            AgoraHttpSendResponseSchema.parse({
              outcome: "key_missing",
              proposal: agoraProposalView(row),
              retryAfterMs: null,
            }),
            409,
          );
        }
        logger.info("http.agora.send", {
          sessionId: session.id,
          proposalId: proposal.id,
          status: result.kind,
        });
        return c.json(
          AgoraHttpSendResponseSchema.parse({
            outcome: result.kind,
            proposal: agoraProposalView(result.proposal),
            retryAfterMs: null,
          }),
          200,
        );
      } catch (error) {
        return mapDomainError(c, error);
      } finally {
        endAgoraSend();
      }
    },
  );

  /* ---------------- history ---------------- */

  app.get("/api/sessions/:sessionId/history", (c) => {
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const parsed = parseQuery(
      c,
      ["beforePosition", "limit"],
      HistoryQuerySchema,
    );
    if (!parsed.ok) {
      return parsed.response;
    }
    try {
      const historyQuery: { beforePosition?: number; limit?: number } = {
        limit: parsed.data.limit,
      };
      if (parsed.data.beforePosition !== undefined) {
        historyQuery.beforePosition = parsed.data.beforePosition;
      }
      const body = repo.getHistory(session.id, historyQuery);
      return c.json(body, 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  /* ---------------- events ---------------- */

  app.get("/api/sessions/:sessionId/runs/:runId/events", (c) => {
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const run = requireUuid(c, c.req.param("runId"), "runId");
    if ("response" in run) {
      return run.response;
    }
    const parsed = parseQuery(c, ["after", "limit"], EventsQuerySchema);
    if (!parsed.ok) {
      return parsed.response;
    }
    try {
      const body = repo.getEvents(session.id, run.id, {
        after: parsed.data.after,
        limit: parsed.data.limit,
      });
      return c.json(body, 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  /* ---------------- run status (M3 cursor validation, §16.7) ---------------- */
  // Lightweight validated run status: exposes the authoritative
  // `runs.event_seq` (+ status) so the client can detect an over-large
  // stored cursor on an ACTIVE run. The frozen events pages cannot serve
  // this: an empty page echoes the request `after` as `nextAfter`, making
  // the over-large cursor invisible there. Session ownership enforced
  // (foreign runs are 404, never 403); strict empty query.
  app.get("/api/sessions/:sessionId/runs/:runId/status", (c) => {
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const run = requireUuid(c, c.req.param("runId"), "runId");
    if ("response" in run) {
      return run.response;
    }
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    try {
      const owned = repo.getRun(run.id);
      if (owned.sessionId !== session.id) {
        return apiError(c, 404, "not_found", "resource not found");
      }
      const body = RunStatusResponseSchema.parse({
        run: {
          id: owned.id,
          status: owned.status,
          eventSeq: owned.eventSeq,
          // Additive (I01-06): per-run memory status, metadata only; null
          // stays visible as null (the run reached recall but no marker).
          memoryStatus: owned.memoryStatus,
          // Additive (PR77 review): durable run timing for the resuming
          // browser's elapsed timer (epoch ms; startedAt null while queued).
          startedAt: owned.startedAt,
          createdAt: owned.createdAt,
        },
      });
      return c.json(body, 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  /* ---------------- active run discovery (C06 reload recovery) ---------------- */
  // Minimal additive read (§16.7): the session's single active Run
  // (queued/running/cancel_requested) projected as `{ id, turnId, status,
  // eventSeq }` for the browser's accepted-202 reload resubscription, or
  // `{ run: null }` for a known session without one. Strict empty query,
  // UUID path param; a missing session 404s before any projection read.
  // Session isolation is inherent: getActiveRun is session-scoped.
  app.get("/api/sessions/:sessionId/active-run", (c) => {
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    try {
      repo.getSession(session.id);
      const active = repo.getActiveRun(session.id);
      const body = ActiveRunResponseSchema.parse({
        run:
          active === null
            ? null
            : {
                id: active.id,
                turnId: active.turnId,
                status: active.status,
                eventSeq: active.eventSeq,
              },
      });
      return c.json(body, 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  /* ---------------- idempotency lookup ---------------- */

  app.get("/api/sessions/:sessionId/idempotency/:key", (c) => {
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const key = requireUuid(c, c.req.param("key"), "idempotency key");
    if ("response" in key) {
      return key.response;
    }
    const parsedQuery = parseQuery(c, ["scope"], IdempotencyLookupQuerySchema);
    if (!parsedQuery.ok) {
      return parsedQuery.response;
    }
    // sessions:create lookups require the path session to exist first,
    // even when nothing is stored (fail closed on ghost sessions).
    if (parsedQuery.data.scope === IDEMPOTENCY_SCOPE_SESSIONS_CREATE) {
      try {
        repo.getSession(session.id);
      } catch (error) {
        return mapDomainError(c, error);
      }
    }
    try {
      const found = repo.lookupIdempotencyForSession(
        session.id,
        key.id,
        parsedQuery.data.scope,
      );
      if (
        found.found &&
        parsedQuery.data.scope === IDEMPOTENCY_SCOPE_SESSIONS_CREATE
      ) {
        // Ownership: the stored session must equal the path session.
        const stored = CreateSessionResponseSchema.safeParse(found.body);
        if (!stored.success || stored.data.sessionId !== session.id) {
          return apiError(c, 404, "not_found", "resource not found");
        }
      }
      return c.json(found, 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });
}
