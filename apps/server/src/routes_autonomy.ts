import {
  AutonomyControlSetRequestSchema,
  AutonomyHistoryQuerySchema,
  AutonomyTaskListQuerySchema,
  ConversationProposalAcceptRequestSchema,
  ConversationProposalRejectRequestSchema,
  HandoffAttemptRequestSchema,
  HandoffCreateRequestSchema,
  HandoffDispatchRequestSchema,
  HandoffReportRequestSchema,
  HandoffTransitionRequestSchema,
  HandoffVerifyRequestSchema,
  LearningEvidenceAttachRequestSchema,
  LearningHypothesisCreateRequestSchema,
  LearningHypothesisDecisionRequestSchema,
  LearningHypothesisTransitionRequestSchema,
  PurposeConflictRecordRequestSchema,
  PurposeCorrectRequestSchema,
  PurposeCreateRequestSchema,
  PurposeTransitionRequestSchema,
  TaskCreateRequestSchema,
  TaskHoldRequestSchema,
  TaskResumeRequestSchema,
  TaskTransitionRequestSchema,
} from "@companion/contracts";
import type { Context, Hono } from "hono";
import {
  mapDomainError,
  parseJsonBodyFor,
  parseQuery,
  readJsonBody,
  requireIdempotencyKey,
  requireUuid,
  shuttingDown,
  strictQuery,
  validationError,
} from "./http_helpers.js";
import type { AppRouteContext } from "./routes_context.js";

export function registerAutonomyRoutes(app: Hono, ctx: AppRouteContext): void {
  const { repo, logger, now, isDraining, wakeShadow, notifyShadowControl } =
    ctx;
  /* ---------------- AV autonomy: purposes + tasks + stop control -------- */
  // Session-owned durable purpose/task records plus the global stop
  // control. Strict Zod bodies, UUID ids, Idempotency-Key on every
  // mutation, exact query gates, ownership-first 404s, CAS 409s. Recorded
  // `permission` purposes are claims only: no route here creates a grant,
  // a capability write, or an external action. Histories are immutable
  // append-only trails (original / correction / lifecycle all visible).

  app.post("/api/sessions/:sessionId/purposes", async (c) => {
    const started = now();
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const keyed = requireIdempotencyKey(c);
    if ("response" in keyed) {
      return keyed.response;
    }
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    const parsed = await parseJsonBodyFor(c, PurposeCreateRequestSchema);
    if (!parsed.ok) {
      return parsed.response;
    }
    if (isDraining()) {
      return shuttingDown(c);
    }
    try {
      const out = repo.createAutonomyPurpose(session.id, parsed.data, {
        key: keyed.key,
        now: now(),
      });
      logger.info("http.autonomy.purposes.create", {
        sessionId: session.id,
        status: out.status,
        durationMs: Math.max(now() - started, 0),
      });
      wakeShadow();
      return c.json(out.body, out.status as 200 | 201);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  app.get("/api/sessions/:sessionId/purposes", (c) => {
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const query = strictQuery(c, ["limit"]);
    if (!query.ok) {
      return validationError(c);
    }
    try {
      return c.json(
        repo.listAutonomyPurposes(session.id, {
          ...(query.values.limit !== undefined
            ? { limit: query.values.limit }
            : {}),
        }),
        200,
      );
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  app.get("/api/sessions/:sessionId/purposes/:purposeId", (c) => {
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const purpose = requireUuid(c, c.req.param("purposeId"), "purposeId");
    if ("response" in purpose) {
      return purpose.response;
    }
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    try {
      return c.json(repo.getAutonomyPurpose(session.id, purpose.id), 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  app.get("/api/sessions/:sessionId/purposes/:purposeId/history", (c) => {
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const purpose = requireUuid(c, c.req.param("purposeId"), "purposeId");
    if ("response" in purpose) {
      return purpose.response;
    }
    const parsed = parseQuery(
      c,
      ["afterSeq", "limit"],
      AutonomyHistoryQuerySchema,
    );
    if (!parsed.ok) {
      return parsed.response;
    }
    try {
      return c.json(
        repo.getAutonomyPurposeHistory(session.id, purpose.id, {
          afterSeq: parsed.data.afterSeq,
          limit: parsed.data.limit,
        }),
        200,
      );
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  app.post(
    "/api/sessions/:sessionId/purposes/:purposeId/correct",
    async (c) => {
      const started = now();
      const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
      if ("response" in session) {
        return session.response;
      }
      const purpose = requireUuid(c, c.req.param("purposeId"), "purposeId");
      if ("response" in purpose) {
        return purpose.response;
      }
      const keyed = requireIdempotencyKey(c);
      if ("response" in keyed) {
        return keyed.response;
      }
      if (!strictQuery(c, []).ok) {
        return validationError(c);
      }
      const raw = await readJsonBody(c);
      if (!raw.ok) {
        return validationError(c);
      }
      // The path id is authoritative: the body carries the new statement but
      // never selects a different record (no latest-wins rebinding).
      const withId =
        typeof raw.value === "object" && raw.value !== null
          ? { ...(raw.value as Record<string, unknown>), purposeId: purpose.id }
          : raw.value;
      if (PurposeCorrectRequestSchema.safeParse(withId).success !== true) {
        return validationError(c);
      }
      if (isDraining()) {
        return shuttingDown(c);
      }
      try {
        const out = repo.correctAutonomyPurpose(session.id, withId, {
          key: keyed.key,
          now: now(),
        });
        logger.info("http.autonomy.purposes.correct", {
          sessionId: session.id,
          status: out.status,
          durationMs: Math.max(now() - started, 0),
        });
        wakeShadow();
        return c.json(out.body, out.status as 201);
      } catch (error) {
        return mapDomainError(c, error);
      }
    },
  );

  app.post("/api/sessions/:sessionId/purposes/:purposeId/revoke", async (c) => {
    const started = now();
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const purpose = requireUuid(c, c.req.param("purposeId"), "purposeId");
    if ("response" in purpose) {
      return purpose.response;
    }
    const keyed = requireIdempotencyKey(c);
    if ("response" in keyed) {
      return keyed.response;
    }
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    const parsed = await parseJsonBodyFor(c, PurposeTransitionRequestSchema);
    if (!parsed.ok) {
      return parsed.response;
    }
    if (isDraining()) {
      return shuttingDown(c);
    }
    try {
      const out = repo.revokeAutonomyPurpose(
        session.id,
        purpose.id,
        parsed.data,
        { key: keyed.key, now: now() },
      );
      logger.info("http.autonomy.purposes.revoke", {
        sessionId: session.id,
        status: out.status,
        durationMs: Math.max(now() - started, 0),
      });
      wakeShadow();
      return c.json(out.body, out.status as 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  app.post(
    "/api/sessions/:sessionId/purposes/:purposeId/achieve",
    async (c) => {
      const started = now();
      const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
      if ("response" in session) {
        return session.response;
      }
      const purpose = requireUuid(c, c.req.param("purposeId"), "purposeId");
      if ("response" in purpose) {
        return purpose.response;
      }
      const keyed = requireIdempotencyKey(c);
      if ("response" in keyed) {
        return keyed.response;
      }
      if (!strictQuery(c, []).ok) {
        return validationError(c);
      }
      const parsed = await parseJsonBodyFor(c, PurposeTransitionRequestSchema);
      if (!parsed.ok) {
        return parsed.response;
      }
      if (isDraining()) {
        return shuttingDown(c);
      }
      try {
        const out = repo.achieveAutonomyPurpose(
          session.id,
          purpose.id,
          parsed.data,
          { key: keyed.key, now: now() },
        );
        logger.info("http.autonomy.purposes.achieve", {
          sessionId: session.id,
          status: out.status,
          durationMs: Math.max(now() - started, 0),
        });
        wakeShadow();
        return c.json(out.body, out.status as 200);
      } catch (error) {
        return mapDomainError(c, error);
      }
    },
  );

  // Human-only promotion of a goal adopted from a chat proposal. There is
  // deliberately NO model tool and no autonomy path for this route: an
  // adopted goal stays non-explicit (and thus cannot authorize a trial)
  // until a person presses the confirmation button here.
  app.post("/api/sessions/:sessionId/goals/:goalId/confirm", async (c) => {
    const started = now();
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const goal = requireUuid(c, c.req.param("goalId"), "goalId");
    if ("response" in goal) {
      return goal.response;
    }
    const keyed = requireIdempotencyKey(c);
    if ("response" in keyed) {
      return keyed.response;
    }
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    const parsed = await parseJsonBodyFor(c, PurposeTransitionRequestSchema);
    if (!parsed.ok) {
      return parsed.response;
    }
    if (isDraining()) {
      return shuttingDown(c);
    }
    try {
      const out = repo.confirmAutonomyPurpose(
        session.id,
        goal.id,
        parsed.data,
        { key: keyed.key, now: now() },
      );
      logger.info("http.autonomy.goals.confirm", {
        sessionId: session.id,
        status: out.status,
        durationMs: Math.max(now() - started, 0),
      });
      wakeShadow();
      return c.json(out.body, out.status as 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  app.get("/api/sessions/:sessionId/purpose-conflicts", (c) => {
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    try {
      return c.json(repo.listAutonomyPurposeConflicts(session.id), 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  // Explicit conflict record (idempotent, versioned via CAS on members at
  // use time, never derived): same-session/scope owned active pair only.
  // Cross-session ids are 404; scope mismatch / inactive members are 400 /
  // 409; recording grants no authority and never auto-resolves anything.
  app.post("/api/sessions/:sessionId/purpose-conflicts", async (c) => {
    const started = now();
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const keyed = requireIdempotencyKey(c);
    if ("response" in keyed) {
      return keyed.response;
    }
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    const parsed = await parseJsonBodyFor(
      c,
      PurposeConflictRecordRequestSchema,
    );
    if (!parsed.ok) {
      return parsed.response;
    }
    if (isDraining()) {
      return shuttingDown(c);
    }
    try {
      const out = repo.recordAutonomyPurposeConflict(session.id, parsed.data, {
        key: keyed.key,
        now: now(),
      });
      logger.info("http.autonomy.purposes.conflict.record", {
        sessionId: session.id,
        status: out.status,
        durationMs: Math.max(now() - started, 0),
      });
      wakeShadow();
      return c.json(out.body, out.status as 200 | 201);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  app.post("/api/sessions/:sessionId/tasks", async (c) => {
    const started = now();
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const keyed = requireIdempotencyKey(c);
    if ("response" in keyed) {
      return keyed.response;
    }
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    const parsed = await parseJsonBodyFor(c, TaskCreateRequestSchema);
    if (!parsed.ok) {
      return parsed.response;
    }
    if (isDraining()) {
      return shuttingDown(c);
    }
    try {
      const out = repo.createAutonomyTask(session.id, parsed.data, {
        key: keyed.key,
        now: now(),
      });
      logger.info("http.autonomy.tasks.create", {
        sessionId: session.id,
        status: out.status,
        durationMs: Math.max(now() - started, 0),
      });
      wakeShadow();
      return c.json(out.body, out.status as 200 | 201);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  app.get("/api/sessions/:sessionId/tasks", (c) => {
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const parsed = parseQuery(
      c,
      ["limit", "status", "kind"],
      AutonomyTaskListQuerySchema,
    );
    if (!parsed.ok) {
      return parsed.response;
    }
    try {
      return c.json(repo.listAutonomyTasks(session.id, parsed.data), 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  app.get("/api/sessions/:sessionId/tasks/:taskId", (c) => {
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const task = requireUuid(c, c.req.param("taskId"), "taskId");
    if ("response" in task) {
      return task.response;
    }
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    try {
      return c.json(repo.getAutonomyTask(session.id, task.id), 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  app.get("/api/sessions/:sessionId/tasks/:taskId/history", (c) => {
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const task = requireUuid(c, c.req.param("taskId"), "taskId");
    if ("response" in task) {
      return task.response;
    }
    const parsed = parseQuery(
      c,
      ["afterSeq", "limit"],
      AutonomyHistoryQuerySchema,
    );
    if (!parsed.ok) {
      return parsed.response;
    }
    try {
      return c.json(
        repo.getAutonomyTaskHistory(session.id, task.id, {
          afterSeq: parsed.data.afterSeq,
          limit: parsed.data.limit,
        }),
        200,
      );
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  function autonomyTaskTransition(
    op: "start" | "hold" | "resume" | "complete" | "cancel",
  ): (c: Context) => Promise<Response> {
    const schema =
      op === "hold"
        ? TaskHoldRequestSchema
        : op === "resume"
          ? TaskResumeRequestSchema
          : TaskTransitionRequestSchema;
    return async (c) => {
      const started = now();
      const session = requireUuid(
        c,
        c.req.param("sessionId") ?? "",
        "sessionId",
      );
      if ("response" in session) {
        return session.response;
      }
      const task = requireUuid(c, c.req.param("taskId") ?? "", "taskId");
      if ("response" in task) {
        return task.response;
      }
      const keyed = requireIdempotencyKey(c);
      if ("response" in keyed) {
        return keyed.response;
      }
      if (!strictQuery(c, []).ok) {
        return validationError(c);
      }
      const parsed = await parseJsonBodyFor(c, schema);
      if (!parsed.ok) {
        return parsed.response;
      }
      if (isDraining()) {
        return shuttingDown(c);
      }
      try {
        const options = { key: keyed.key, now: now() };
        const out =
          op === "start"
            ? repo.startAutonomyTask(session.id, task.id, parsed.data, options)
            : op === "hold"
              ? repo.holdAutonomyTask(session.id, task.id, parsed.data, options)
              : op === "resume"
                ? repo.resumeAutonomyTask(
                    session.id,
                    task.id,
                    parsed.data,
                    options,
                  )
                : op === "complete"
                  ? repo.completeAutonomyTask(
                      session.id,
                      task.id,
                      parsed.data,
                      options,
                    )
                  : repo.cancelAutonomyTask(
                      session.id,
                      task.id,
                      parsed.data,
                      options,
                    );
        logger.info("http.autonomy.tasks.transition", {
          sessionId: session.id,
          status: out.status,
          durationMs: Math.max(now() - started, 0),
        });
        wakeShadow();
        return c.json(out.body, out.status as 200);
      } catch (error) {
        return mapDomainError(c, error);
      }
    };
  }

  app.post(
    "/api/sessions/:sessionId/tasks/:taskId/start",
    autonomyTaskTransition("start"),
  );
  app.post(
    "/api/sessions/:sessionId/tasks/:taskId/hold",
    autonomyTaskTransition("hold"),
  );
  app.post(
    "/api/sessions/:sessionId/tasks/:taskId/resume",
    autonomyTaskTransition("resume"),
  );
  app.post(
    "/api/sessions/:sessionId/tasks/:taskId/complete",
    autonomyTaskTransition("complete"),
  );
  app.post(
    "/api/sessions/:sessionId/tasks/:taskId/cancel",
    autonomyTaskTransition("cancel"),
  );

  /* ---------------- AV03 conversation proposals: review + adopt ------- */
  // Session-owned durable INFERRED drafts staged ONLY by the model-only
  // tools `purpose.propose` / `task.propose` (no staging route exists).
  // Strict Zod bodies, UUID ids, Idempotency-Key on every POST, exact query
  // gates, ownership-first 404s, CAS 409s. The accept decision atomically
  // creates the actual purpose/task (+ accepted-target link); reject
  // creates nothing. Human date args only (strict RFC3339, explicit
  // offset); model dates never exist. Draining rejects fresh keys with 503
  // without persisting (same admission as the autonomy mutations above:
  // no lookup replay — the frozen client key retries after drain).
  // Recorded `permission` adoptions stay claims only (no grant anywhere).

  app.get("/api/sessions/:sessionId/conversation-proposals", (c) => {
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const query = strictQuery(c, ["limit", "cursor", "status"]);
    if (!query.ok) {
      return validationError(c);
    }
    try {
      return c.json(
        repo.listConversationProposals(session.id, {
          ...(query.values.limit !== undefined
            ? { limit: query.values.limit }
            : {}),
          ...(query.values.cursor !== undefined
            ? { cursor: query.values.cursor }
            : {}),
          ...(query.values.status !== undefined
            ? { status: query.values.status }
            : {}),
        }),
        200,
      );
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  app.get(
    "/api/sessions/:sessionId/conversation-proposals/:proposalId",
    (c) => {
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
        return c.json(
          repo.getConversationProposal(session.id, proposal.id),
          200,
        );
      } catch (error) {
        return mapDomainError(c, error);
      }
    },
  );

  app.post(
    "/api/sessions/:sessionId/conversation-proposals/:proposalId/accept",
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
      if (!strictQuery(c, []).ok) {
        return validationError(c);
      }
      const parsed = await parseJsonBodyFor(
        c,
        ConversationProposalAcceptRequestSchema,
      );
      if (!parsed.ok) {
        return parsed.response;
      }
      if (isDraining()) {
        return shuttingDown(c);
      }
      try {
        const out = repo.acceptConversationProposal(
          session.id,
          proposal.id,
          parsed.data,
          { key: keyed.key, now: now() },
        );
        logger.info("http.proposals.conversation.accept", {
          sessionId: session.id,
          status: out.status,
          durationMs: Math.max(now() - started, 0),
        });
        wakeShadow();
        return c.json(out.body, out.status as 201);
      } catch (error) {
        return mapDomainError(c, error);
      }
    },
  );

  app.post(
    "/api/sessions/:sessionId/conversation-proposals/:proposalId/reject",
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
      if (!strictQuery(c, []).ok) {
        return validationError(c);
      }
      const parsed = await parseJsonBodyFor(
        c,
        ConversationProposalRejectRequestSchema,
      );
      if (!parsed.ok) {
        return parsed.response;
      }
      if (isDraining()) {
        return shuttingDown(c);
      }
      try {
        const out = repo.rejectConversationProposal(
          session.id,
          proposal.id,
          parsed.data,
          { key: keyed.key, now: now() },
        );
        logger.info("http.proposals.conversation.reject", {
          sessionId: session.id,
          status: out.status,
          durationMs: Math.max(now() - started, 0),
        });
        return c.json(out.body, out.status as 200);
      } catch (error) {
        return mapDomainError(c, error);
      }
    },
  );

  /* ---------------- AV04 learning: hypotheses + evidence ------------- */
  // Session-owned durable METHODS / HYPOTHESES plus append-only EVIDENCE
  // anchored to existing durable sources only. Human-explicit CRUD:
  // create / transition (support/refute/retire, CAS) / evidence attach /
  // staged accept-reject. Model tools are proposal-only + read-only (no
  // staging route exists). Strict Zod bodies, UUID ids, Idempotency-Key on
  // every POST, exact query gates, ownership-first 404s, CAS 409s. Every
  // read DTO carries the explicit hypothesis label (kind + status +
  // evidence counts); refuted is never surfaced as fact. Routine learning
  // writes NO notifications and never touches control/grants/budget.
  app.get("/api/sessions/:sessionId/learning/hypotheses", (c) => {
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const query = strictQuery(c, [
      "limit",
      "cursor",
      "scope",
      "status",
      "kind",
    ]);
    if (!query.ok) {
      return validationError(c);
    }
    try {
      return c.json(
        repo.listLearningHypotheses(session.id, {
          ...(query.values.limit !== undefined
            ? { limit: query.values.limit }
            : {}),
          ...(query.values.cursor !== undefined
            ? { cursor: query.values.cursor }
            : {}),
          ...(query.values.scope !== undefined
            ? { scope: query.values.scope }
            : {}),
          ...(query.values.status !== undefined
            ? { status: query.values.status }
            : {}),
          ...(query.values.kind !== undefined
            ? { kind: query.values.kind }
            : {}),
        }),
        200,
      );
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  app.post("/api/sessions/:sessionId/learning/hypotheses", async (c) => {
    const started = now();
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const keyed = requireIdempotencyKey(c);
    if ("response" in keyed) {
      return keyed.response;
    }
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    const parsed = await parseJsonBodyFor(
      c,
      LearningHypothesisCreateRequestSchema,
    );
    if (!parsed.ok) {
      return parsed.response;
    }
    if (isDraining()) {
      return shuttingDown(c);
    }
    try {
      const out = repo.createLearningHypothesis(session.id, parsed.data, {
        key: keyed.key,
        now: now(),
      });
      logger.info("http.learning.hypotheses.create", {
        sessionId: session.id,
        status: out.status,
        durationMs: Math.max(now() - started, 0),
      });
      return c.json(out.body, out.status as 201);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  app.get("/api/sessions/:sessionId/learning/hypotheses/:hypothesisId", (c) => {
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const hypothesis = requireUuid(
      c,
      c.req.param("hypothesisId"),
      "hypothesisId",
    );
    if ("response" in hypothesis) {
      return hypothesis.response;
    }
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    try {
      return c.json(repo.getLearningHypothesis(session.id, hypothesis.id), 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  app.get(
    "/api/sessions/:sessionId/learning/hypotheses/:hypothesisId/evidence",
    (c) => {
      const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
      if ("response" in session) {
        return session.response;
      }
      const hypothesis = requireUuid(
        c,
        c.req.param("hypothesisId"),
        "hypothesisId",
      );
      if ("response" in hypothesis) {
        return hypothesis.response;
      }
      const listQuery = strictQuery(c, ["limit", "cursor"]);
      if (!listQuery.ok) {
        return validationError(c);
      }
      try {
        return c.json(
          repo.listLearningHypothesisEvidence(session.id, hypothesis.id, {
            ...(listQuery.values.limit !== undefined
              ? { limit: listQuery.values.limit }
              : {}),
            ...(listQuery.values.cursor !== undefined
              ? { cursor: listQuery.values.cursor }
              : {}),
          }),
          200,
        );
      } catch (error) {
        return mapDomainError(c, error);
      }
    },
  );

  function learningHypothesisMutation(
    suffix: string,
    logName: string,
    schemaName: "transition" | "evidence" | "decision",
    apply: (
      sessionId: string,
      hypothesisId: string,
      body: unknown,
      options: { key: string; now: number },
    ) => { status: number; body: unknown; replayed: boolean },
  ): void {
    app.post(
      `/api/sessions/:sessionId/learning/hypotheses/:hypothesisId/${suffix}`,
      async (c) => {
        const started = now();
        const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
        if ("response" in session) {
          return session.response;
        }
        const hypothesis = requireUuid(
          c,
          c.req.param("hypothesisId"),
          "hypothesisId",
        );
        if ("response" in hypothesis) {
          return hypothesis.response;
        }
        const keyed = requireIdempotencyKey(c);
        if ("response" in keyed) {
          return keyed.response;
        }
        if (!strictQuery(c, []).ok) {
          return validationError(c);
        }
        const schema =
          schemaName === "transition"
            ? LearningHypothesisTransitionRequestSchema
            : schemaName === "evidence"
              ? LearningEvidenceAttachRequestSchema
              : LearningHypothesisDecisionRequestSchema;
        const parsed = await parseJsonBodyFor(c, schema);
        if (!parsed.ok) {
          return parsed.response;
        }
        if (isDraining()) {
          return shuttingDown(c);
        }
        try {
          const out = apply(session.id, hypothesis.id, parsed.data, {
            key: keyed.key,
            now: now(),
          });
          logger.info(logName, {
            sessionId: session.id,
            status: out.status,
            durationMs: Math.max(now() - started, 0),
          });
          return c.json(out.body, out.status as 200);
        } catch (error) {
          return mapDomainError(c, error);
        }
      },
    );
  }

  learningHypothesisMutation(
    "transition",
    "http.learning.hypotheses.transition",
    "transition",
    (sessionId, hypothesisId, body, options) =>
      repo.transitionLearningHypothesis(sessionId, hypothesisId, body, options),
  );
  // Explicit human reaffirm: keeps the status, clears a pending
  // `needs_reevaluation` notice (CAS on the expected version, allowed only
  // while the notice is set). Decision-shaped body (no status fields).
  learningHypothesisMutation(
    "reaffirm",
    "http.learning.hypotheses.reaffirm",
    "decision",
    (sessionId, hypothesisId, body, options) =>
      repo.reaffirmLearningHypothesis(sessionId, hypothesisId, body, options),
  );
  learningHypothesisMutation(
    "evidence",
    "http.learning.hypotheses.evidence",
    "evidence",
    (sessionId, hypothesisId, body, options) =>
      repo.attachLearningEvidence(sessionId, hypothesisId, body, options),
  );
  learningHypothesisMutation(
    "accept",
    "http.learning.hypotheses.accept",
    "decision",
    (sessionId, hypothesisId, body, options) =>
      repo.acceptLearningHypothesis(sessionId, hypothesisId, body, options),
  );
  learningHypothesisMutation(
    "reject",
    "http.learning.hypotheses.reject",
    "decision",
    (sessionId, hypothesisId, body, options) =>
      repo.rejectLearningHypothesis(sessionId, hypothesisId, body, options),
  );

  /* ----------------- AV03 delegation handoffs (human-driven) --------- */
  // Session-owned handoffs bound to an existing task (+ frozen parent
  // purpose snapshot). Human-explicit CRUD: create (prepared) / dispatch /
  // report / verify / fail / cancel / abnormal-exit / attempt / reaffirm.
  // No execution, no spawning, no grants, no numeric budgets (budget text
  // labels only), no task auto-complete. Strict Zod bodies, UUID ids,
  // Idempotency-Key on every POST, exact query gates, ownership-first
  // 404s, CAS 409s. Sandbox claims never imply production; boundary flags
  // are recorded claims requiring separate authorization.
  app.get("/api/sessions/:sessionId/handoffs", (c) => {
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const query = strictQuery(c, ["limit", "cursor", "status"]);
    if (!query.ok) {
      return validationError(c);
    }
    try {
      return c.json(
        repo.listHandoffs(session.id, {
          ...(query.values.limit !== undefined
            ? { limit: query.values.limit }
            : {}),
          ...(query.values.cursor !== undefined
            ? { cursor: query.values.cursor }
            : {}),
          ...(query.values.status !== undefined
            ? { status: query.values.status }
            : {}),
        }),
        200,
      );
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  app.post("/api/sessions/:sessionId/handoffs", async (c) => {
    const started = now();
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const keyed = requireIdempotencyKey(c);
    if ("response" in keyed) {
      return keyed.response;
    }
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    const parsed = await parseJsonBodyFor(c, HandoffCreateRequestSchema);
    if (!parsed.ok) {
      return parsed.response;
    }
    if (isDraining()) {
      return shuttingDown(c);
    }
    try {
      const out = repo.createHandoff(session.id, parsed.data, {
        key: keyed.key,
        now: now(),
      });
      logger.info("http.handoffs.create", {
        sessionId: session.id,
        status: out.status,
        durationMs: Math.max(now() - started, 0),
      });
      return c.json(out.body, out.status as 201);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  app.get("/api/sessions/:sessionId/handoffs/:handoffId", (c) => {
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const handoff = requireUuid(c, c.req.param("handoffId"), "handoffId");
    if ("response" in handoff) {
      return handoff.response;
    }
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    try {
      return c.json(repo.getHandoff(session.id, handoff.id), 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  // Deterministic plain-text handoff spec for manual paste into pi-orch.
  // Execution is NOT automated by this export: the human hands the task
  // over and records verified outcomes back through the routes above.
  app.get("/api/sessions/:sessionId/handoffs/:handoffId/spec", (c) => {
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const handoff = requireUuid(c, c.req.param("handoffId"), "handoffId");
    if ("response" in handoff) {
      return handoff.response;
    }
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    try {
      return c.text(repo.getHandoffSpec(session.id, handoff.id), 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  app.get("/api/sessions/:sessionId/handoffs/:handoffId/events", (c) => {
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const handoff = requireUuid(c, c.req.param("handoffId"), "handoffId");
    if ("response" in handoff) {
      return handoff.response;
    }
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    try {
      return c.json(repo.listHandoffEvents(session.id, handoff.id), 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  app.get("/api/sessions/:sessionId/handoffs/:handoffId/attempts", (c) => {
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const handoff = requireUuid(c, c.req.param("handoffId"), "handoffId");
    if ("response" in handoff) {
      return handoff.response;
    }
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    try {
      return c.json(repo.listHandoffAttempts(session.id, handoff.id), 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  function handoffMutation(
    suffix: string,
    logName: string,
    schemaName: "transition" | "dispatch" | "report" | "verify" | "attempt",
    apply: (
      sessionId: string,
      handoffId: string,
      body: unknown,
      options: { key: string; now: number },
    ) => { status: number; body: unknown; replayed: boolean },
  ): void {
    app.post(
      `/api/sessions/:sessionId/handoffs/:handoffId/${suffix}`,
      async (c) => {
        const started = now();
        const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
        if ("response" in session) {
          return session.response;
        }
        const handoff = requireUuid(c, c.req.param("handoffId"), "handoffId");
        if ("response" in handoff) {
          return handoff.response;
        }
        const keyed = requireIdempotencyKey(c);
        if ("response" in keyed) {
          return keyed.response;
        }
        if (!strictQuery(c, []).ok) {
          return validationError(c);
        }
        const schema =
          schemaName === "dispatch"
            ? HandoffDispatchRequestSchema
            : schemaName === "report"
              ? HandoffReportRequestSchema
              : schemaName === "verify"
                ? HandoffVerifyRequestSchema
                : schemaName === "attempt"
                  ? HandoffAttemptRequestSchema
                  : HandoffTransitionRequestSchema;
        const parsed = await parseJsonBodyFor(c, schema);
        if (!parsed.ok) {
          return parsed.response;
        }
        if (isDraining()) {
          return shuttingDown(c);
        }
        try {
          const out = apply(session.id, handoff.id, parsed.data, {
            key: keyed.key,
            now: now(),
          });
          logger.info(logName, {
            sessionId: session.id,
            status: out.status,
            durationMs: Math.max(now() - started, 0),
          });
          return c.json(out.body, out.status as 200);
        } catch (error) {
          return mapDomainError(c, error);
        }
      },
    );
  }

  handoffMutation(
    "dispatch",
    "http.handoffs.dispatch",
    "dispatch",
    (sessionId, handoffId, body, options) =>
      repo.dispatchHandoff(sessionId, handoffId, body, options),
  );
  handoffMutation(
    "report",
    "http.handoffs.report",
    "report",
    (sessionId, handoffId, body, options) =>
      repo.reportHandoff(sessionId, handoffId, body, options),
  );
  handoffMutation(
    "verify",
    "http.handoffs.verify",
    "verify",
    (sessionId, handoffId, body, options) =>
      repo.verifyHandoff(sessionId, handoffId, body, options),
  );
  handoffMutation(
    "fail",
    "http.handoffs.fail",
    "transition",
    (sessionId, handoffId, body, options) =>
      repo.failHandoff(sessionId, handoffId, body, options),
  );
  handoffMutation(
    "cancel",
    "http.handoffs.cancel",
    "transition",
    (sessionId, handoffId, body, options) =>
      repo.cancelHandoff(sessionId, handoffId, body, options),
  );
  handoffMutation(
    "abnormal-exit",
    "http.handoffs.abnormal-exit",
    "transition",
    (sessionId, handoffId, body, options) =>
      repo.abnormalExitHandoff(sessionId, handoffId, body, options),
  );
  handoffMutation(
    "attempt",
    "http.handoffs.attempt",
    "attempt",
    (sessionId, handoffId, body, options) =>
      repo.recordHandoffAttempt(sessionId, handoffId, body, options),
  );
  handoffMutation(
    "reaffirm",
    "http.handoffs.reaffirm",
    "transition",
    (sessionId, handoffId, body, options) =>
      repo.reaffirmHandoff(sessionId, handoffId, body, options),
  );

  app.get("/api/autonomy/control", (c) => {
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    try {
      return c.json(repo.getAutonomyControlState(), 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  app.post("/api/autonomy/control", async (c) => {
    const started = now();
    const keyed = requireIdempotencyKey(c);
    if ("response" in keyed) {
      return keyed.response;
    }
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    const parsed = await parseJsonBodyFor(c, AutonomyControlSetRequestSchema);
    if (!parsed.ok) {
      return parsed.response;
    }
    if (isDraining()) {
      return shuttingDown(c);
    }
    try {
      const out = repo.setAutonomyControlState(parsed.data, {
        key: keyed.key,
        now: now(),
      });
      logger.info("http.autonomy.control", {
        status: out.status,
        durationMs: Math.max(now() - started, 0),
      });
      // Committed control change: abort the shadow's OWN in-flight call
      // FIRST when the actual state is paused (pure STOP aborts model /
      // recall work with no foreground chat), then wake for new state.
      // Both hooks read live state and never throw into the command.
      notifyShadowControl();
      wakeShadow();
      return c.json(out.body, out.status as 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  app.get("/api/autonomy/activity", (c) => {
    const query = strictQuery(c, ["limit"]);
    if (!query.ok) {
      return validationError(c);
    }
    try {
      return c.json(
        repo.listAutonomyActivityLog({
          ...(query.values.limit !== undefined
            ? { limit: query.values.limit }
            : {}),
        }),
        200,
      );
    } catch (error) {
      return mapDomainError(c, error);
    }
  });
}
