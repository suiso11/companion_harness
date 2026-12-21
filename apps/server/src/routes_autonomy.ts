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
  parseQuery,
  preflightKeyedJson,
  preflightKeyedRaw,
  preflightRoute,
  shuttingDown,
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
    const pre = await preflightKeyedJson(c, {
      uuids: [["session", "sessionId"]],
      strictQuery: [],
      schema: PurposeCreateRequestSchema,
    });
    if (!pre.ok) return pre.response;
    if (isDraining()) {
      return shuttingDown(c);
    }
    try {
      const out = repo.createAutonomyPurpose(pre.ids.session, pre.data, {
        key: pre.key,
        now: now(),
      });
      logger.info("http.autonomy.purposes.create", {
        sessionId: pre.ids.session,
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
    const pre = preflightRoute(c, {
      uuids: [["session", "sessionId"]],
      strictQuery: ["limit"],
    });
    if (!pre.ok) return pre.response;
    try {
      return c.json(
        repo.listAutonomyPurposes(pre.ids.session, {
          ...(pre.query.limit !== undefined ? { limit: pre.query.limit } : {}),
        }),
        200,
      );
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  app.get("/api/sessions/:sessionId/purposes/:purposeId", (c) => {
    const pre = preflightRoute(c, {
      uuids: [
        ["session", "sessionId"],
        ["purpose", "purposeId"],
      ],
      strictQuery: [],
    });
    if (!pre.ok) return pre.response;
    try {
      return c.json(
        repo.getAutonomyPurpose(pre.ids.session, pre.ids.purpose),
        200,
      );
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  app.get("/api/sessions/:sessionId/purposes/:purposeId/history", (c) => {
    const pre = preflightRoute(c, {
      uuids: [
        ["session", "sessionId"],
        ["purpose", "purposeId"],
      ],
    });
    if (!pre.ok) return pre.response;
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
        repo.getAutonomyPurposeHistory(pre.ids.session, pre.ids.purpose, {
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
      const pre = await preflightKeyedRaw(c, {
        uuids: [
          ["session", "sessionId"],
          ["purpose", "purposeId"],
        ],
        strictQuery: [],
      });
      if (!pre.ok) return pre.response;
      // The path id is authoritative: the body carries the new statement but
      // never selects a different record (no latest-wins rebinding).
      const withId =
        typeof pre.value === "object" && pre.value !== null
          ? {
              ...(pre.value as Record<string, unknown>),
              purposeId: pre.ids.purpose,
            }
          : pre.value;
      if (PurposeCorrectRequestSchema.safeParse(withId).success !== true) {
        return validationError(c);
      }
      if (isDraining()) {
        return shuttingDown(c);
      }
      try {
        const out = repo.correctAutonomyPurpose(pre.ids.session, withId, {
          key: pre.key,
          now: now(),
        });
        logger.info("http.autonomy.purposes.correct", {
          sessionId: pre.ids.session,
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
    const pre = await preflightKeyedJson(c, {
      uuids: [
        ["session", "sessionId"],
        ["purpose", "purposeId"],
      ],
      strictQuery: [],
      schema: PurposeTransitionRequestSchema,
    });
    if (!pre.ok) return pre.response;
    if (isDraining()) {
      return shuttingDown(c);
    }
    try {
      const out = repo.revokeAutonomyPurpose(
        pre.ids.session,
        pre.ids.purpose,
        pre.data,
        { key: pre.key, now: now() },
      );
      logger.info("http.autonomy.purposes.revoke", {
        sessionId: pre.ids.session,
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
      const pre = await preflightKeyedJson(c, {
        uuids: [
          ["session", "sessionId"],
          ["purpose", "purposeId"],
        ],
        strictQuery: [],
        schema: PurposeTransitionRequestSchema,
      });
      if (!pre.ok) return pre.response;
      if (isDraining()) {
        return shuttingDown(c);
      }
      try {
        const out = repo.achieveAutonomyPurpose(
          pre.ids.session,
          pre.ids.purpose,
          pre.data,
          { key: pre.key, now: now() },
        );
        logger.info("http.autonomy.purposes.achieve", {
          sessionId: pre.ids.session,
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
    const pre = await preflightKeyedJson(c, {
      uuids: [
        ["session", "sessionId"],
        ["goal", "goalId"],
      ],
      strictQuery: [],
      schema: PurposeTransitionRequestSchema,
    });
    if (!pre.ok) return pre.response;
    if (isDraining()) {
      return shuttingDown(c);
    }
    try {
      const out = repo.confirmAutonomyPurpose(
        pre.ids.session,
        pre.ids.goal,
        pre.data,
        { key: pre.key, now: now() },
      );
      logger.info("http.autonomy.goals.confirm", {
        sessionId: pre.ids.session,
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
    const pre = preflightRoute(c, {
      uuids: [["session", "sessionId"]],
      strictQuery: [],
    });
    if (!pre.ok) return pre.response;
    try {
      return c.json(repo.listAutonomyPurposeConflicts(pre.ids.session), 200);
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
    const pre = await preflightKeyedJson(c, {
      uuids: [["session", "sessionId"]],
      strictQuery: [],
      schema: PurposeConflictRecordRequestSchema,
    });
    if (!pre.ok) return pre.response;
    if (isDraining()) {
      return shuttingDown(c);
    }
    try {
      const out = repo.recordAutonomyPurposeConflict(
        pre.ids.session,
        pre.data,
        {
          key: pre.key,
          now: now(),
        },
      );
      logger.info("http.autonomy.purposes.conflict.record", {
        sessionId: pre.ids.session,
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
    const pre = await preflightKeyedJson(c, {
      uuids: [["session", "sessionId"]],
      strictQuery: [],
      schema: TaskCreateRequestSchema,
    });
    if (!pre.ok) return pre.response;
    if (isDraining()) {
      return shuttingDown(c);
    }
    try {
      const out = repo.createAutonomyTask(pre.ids.session, pre.data, {
        key: pre.key,
        now: now(),
      });
      logger.info("http.autonomy.tasks.create", {
        sessionId: pre.ids.session,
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
    const pre = preflightRoute(c, { uuids: [["session", "sessionId"]] });
    if (!pre.ok) return pre.response;
    const parsed = parseQuery(
      c,
      ["limit", "status", "kind"],
      AutonomyTaskListQuerySchema,
    );
    if (!parsed.ok) {
      return parsed.response;
    }
    try {
      return c.json(repo.listAutonomyTasks(pre.ids.session, parsed.data), 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  app.get("/api/sessions/:sessionId/tasks/:taskId", (c) => {
    const pre = preflightRoute(c, {
      uuids: [
        ["session", "sessionId"],
        ["task", "taskId"],
      ],
      strictQuery: [],
    });
    if (!pre.ok) return pre.response;
    try {
      return c.json(repo.getAutonomyTask(pre.ids.session, pre.ids.task), 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  app.get("/api/sessions/:sessionId/tasks/:taskId/history", (c) => {
    const pre = preflightRoute(c, {
      uuids: [
        ["session", "sessionId"],
        ["task", "taskId"],
      ],
    });
    if (!pre.ok) return pre.response;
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
        repo.getAutonomyTaskHistory(pre.ids.session, pre.ids.task, {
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
      const pre = await preflightKeyedJson(c, {
        uuids: [
          ["session", "sessionId"],
          ["task", "taskId"],
        ],
        strictQuery: [],
        schema,
      });
      if (!pre.ok) return pre.response;
      if (isDraining()) {
        return shuttingDown(c);
      }
      try {
        const options = { key: pre.key, now: now() };
        const out =
          op === "start"
            ? repo.startAutonomyTask(
                pre.ids.session,
                pre.ids.task,
                pre.data,
                options,
              )
            : op === "hold"
              ? repo.holdAutonomyTask(
                  pre.ids.session,
                  pre.ids.task,
                  pre.data,
                  options,
                )
              : op === "resume"
                ? repo.resumeAutonomyTask(
                    pre.ids.session,
                    pre.ids.task,
                    pre.data,
                    options,
                  )
                : op === "complete"
                  ? repo.completeAutonomyTask(
                      pre.ids.session,
                      pre.ids.task,
                      pre.data,
                      options,
                    )
                  : repo.cancelAutonomyTask(
                      pre.ids.session,
                      pre.ids.task,
                      pre.data,
                      options,
                    );
        logger.info("http.autonomy.tasks.transition", {
          sessionId: pre.ids.session,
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
    const pre = preflightRoute(c, {
      uuids: [["session", "sessionId"]],
      strictQuery: ["limit", "cursor", "status"],
    });
    if (!pre.ok) return pre.response;
    try {
      return c.json(
        repo.listConversationProposals(pre.ids.session, {
          ...(pre.query.limit !== undefined ? { limit: pre.query.limit } : {}),
          ...(pre.query.cursor !== undefined
            ? { cursor: pre.query.cursor }
            : {}),
          ...(pre.query.status !== undefined
            ? { status: pre.query.status }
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
      const pre = preflightRoute(c, {
        uuids: [
          ["session", "sessionId"],
          ["proposal", "proposalId"],
        ],
        strictQuery: [],
      });
      if (!pre.ok) return pre.response;
      try {
        return c.json(
          repo.getConversationProposal(pre.ids.session, pre.ids.proposal),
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
      const pre = await preflightKeyedJson(c, {
        uuids: [
          ["session", "sessionId"],
          ["proposal", "proposalId"],
        ],
        strictQuery: [],
        schema: ConversationProposalAcceptRequestSchema,
      });
      if (!pre.ok) return pre.response;
      if (isDraining()) {
        return shuttingDown(c);
      }
      try {
        const out = repo.acceptConversationProposal(
          pre.ids.session,
          pre.ids.proposal,
          pre.data,
          { key: pre.key, now: now() },
        );
        logger.info("http.proposals.conversation.accept", {
          sessionId: pre.ids.session,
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
      const pre = await preflightKeyedJson(c, {
        uuids: [
          ["session", "sessionId"],
          ["proposal", "proposalId"],
        ],
        strictQuery: [],
        schema: ConversationProposalRejectRequestSchema,
      });
      if (!pre.ok) return pre.response;
      if (isDraining()) {
        return shuttingDown(c);
      }
      try {
        const out = repo.rejectConversationProposal(
          pre.ids.session,
          pre.ids.proposal,
          pre.data,
          { key: pre.key, now: now() },
        );
        logger.info("http.proposals.conversation.reject", {
          sessionId: pre.ids.session,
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
    const pre = preflightRoute(c, {
      uuids: [["session", "sessionId"]],
      strictQuery: ["limit", "cursor", "scope", "status", "kind"],
    });
    if (!pre.ok) return pre.response;
    try {
      return c.json(
        repo.listLearningHypotheses(pre.ids.session, {
          ...(pre.query.limit !== undefined ? { limit: pre.query.limit } : {}),
          ...(pre.query.cursor !== undefined
            ? { cursor: pre.query.cursor }
            : {}),
          ...(pre.query.scope !== undefined ? { scope: pre.query.scope } : {}),
          ...(pre.query.status !== undefined
            ? { status: pre.query.status }
            : {}),
          ...(pre.query.kind !== undefined ? { kind: pre.query.kind } : {}),
        }),
        200,
      );
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  app.post("/api/sessions/:sessionId/learning/hypotheses", async (c) => {
    const started = now();
    const pre = await preflightKeyedJson(c, {
      uuids: [["session", "sessionId"]],
      strictQuery: [],
      schema: LearningHypothesisCreateRequestSchema,
    });
    if (!pre.ok) return pre.response;
    if (isDraining()) {
      return shuttingDown(c);
    }
    try {
      const out = repo.createLearningHypothesis(pre.ids.session, pre.data, {
        key: pre.key,
        now: now(),
      });
      logger.info("http.learning.hypotheses.create", {
        sessionId: pre.ids.session,
        status: out.status,
        durationMs: Math.max(now() - started, 0),
      });
      return c.json(out.body, out.status as 201);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  app.get("/api/sessions/:sessionId/learning/hypotheses/:hypothesisId", (c) => {
    const pre = preflightRoute(c, {
      uuids: [
        ["session", "sessionId"],
        ["hypothesis", "hypothesisId"],
      ],
      strictQuery: [],
    });
    if (!pre.ok) return pre.response;
    try {
      return c.json(
        repo.getLearningHypothesis(pre.ids.session, pre.ids.hypothesis),
        200,
      );
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  app.get(
    "/api/sessions/:sessionId/learning/hypotheses/:hypothesisId/evidence",
    (c) => {
      const pre = preflightRoute(c, {
        uuids: [
          ["session", "sessionId"],
          ["hypothesis", "hypothesisId"],
        ],
        strictQuery: ["limit", "cursor"],
      });
      if (!pre.ok) return pre.response;
      try {
        return c.json(
          repo.listLearningHypothesisEvidence(
            pre.ids.session,
            pre.ids.hypothesis,
            {
              ...(pre.query.limit !== undefined
                ? { limit: pre.query.limit }
                : {}),
              ...(pre.query.cursor !== undefined
                ? { cursor: pre.query.cursor }
                : {}),
            },
          ),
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
        const schema =
          schemaName === "transition"
            ? LearningHypothesisTransitionRequestSchema
            : schemaName === "evidence"
              ? LearningEvidenceAttachRequestSchema
              : LearningHypothesisDecisionRequestSchema;
        const pre = await preflightKeyedJson(c, {
          uuids: [
            ["session", "sessionId"],
            ["hypothesis", "hypothesisId"],
          ],
          strictQuery: [],
          schema,
        });
        if (!pre.ok) return pre.response;
        if (isDraining()) {
          return shuttingDown(c);
        }
        try {
          const out = apply(pre.ids.session, pre.ids.hypothesis, pre.data, {
            key: pre.key,
            now: now(),
          });
          logger.info(logName, {
            sessionId: pre.ids.session,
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
    const pre = preflightRoute(c, {
      uuids: [["session", "sessionId"]],
      strictQuery: ["limit", "cursor", "status"],
    });
    if (!pre.ok) return pre.response;
    try {
      return c.json(
        repo.listHandoffs(pre.ids.session, {
          ...(pre.query.limit !== undefined ? { limit: pre.query.limit } : {}),
          ...(pre.query.cursor !== undefined
            ? { cursor: pre.query.cursor }
            : {}),
          ...(pre.query.status !== undefined
            ? { status: pre.query.status }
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
    const pre = await preflightKeyedJson(c, {
      uuids: [["session", "sessionId"]],
      strictQuery: [],
      schema: HandoffCreateRequestSchema,
    });
    if (!pre.ok) return pre.response;
    if (isDraining()) {
      return shuttingDown(c);
    }
    try {
      const out = repo.createHandoff(pre.ids.session, pre.data, {
        key: pre.key,
        now: now(),
      });
      logger.info("http.handoffs.create", {
        sessionId: pre.ids.session,
        status: out.status,
        durationMs: Math.max(now() - started, 0),
      });
      return c.json(out.body, out.status as 201);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  app.get("/api/sessions/:sessionId/handoffs/:handoffId", (c) => {
    const pre = preflightRoute(c, {
      uuids: [
        ["session", "sessionId"],
        ["handoff", "handoffId"],
      ],
      strictQuery: [],
    });
    if (!pre.ok) return pre.response;
    try {
      return c.json(repo.getHandoff(pre.ids.session, pre.ids.handoff), 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  // Deterministic plain-text handoff spec for manual paste into pi-orch.
  // Execution is NOT automated by this export: the human hands the task
  // over and records verified outcomes back through the routes above.
  app.get("/api/sessions/:sessionId/handoffs/:handoffId/spec", (c) => {
    const pre = preflightRoute(c, {
      uuids: [
        ["session", "sessionId"],
        ["handoff", "handoffId"],
      ],
      strictQuery: [],
    });
    if (!pre.ok) return pre.response;
    try {
      return c.text(repo.getHandoffSpec(pre.ids.session, pre.ids.handoff), 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  app.get("/api/sessions/:sessionId/handoffs/:handoffId/events", (c) => {
    const pre = preflightRoute(c, {
      uuids: [
        ["session", "sessionId"],
        ["handoff", "handoffId"],
      ],
      strictQuery: [],
    });
    if (!pre.ok) return pre.response;
    try {
      return c.json(
        repo.listHandoffEvents(pre.ids.session, pre.ids.handoff),
        200,
      );
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  app.get("/api/sessions/:sessionId/handoffs/:handoffId/attempts", (c) => {
    const pre = preflightRoute(c, {
      uuids: [
        ["session", "sessionId"],
        ["handoff", "handoffId"],
      ],
      strictQuery: [],
    });
    if (!pre.ok) return pre.response;
    try {
      return c.json(
        repo.listHandoffAttempts(pre.ids.session, pre.ids.handoff),
        200,
      );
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
        const pre = await preflightKeyedJson(c, {
          uuids: [
            ["session", "sessionId"],
            ["handoff", "handoffId"],
          ],
          strictQuery: [],
          schema,
        });
        if (!pre.ok) return pre.response;
        if (isDraining()) {
          return shuttingDown(c);
        }
        try {
          const out = apply(pre.ids.session, pre.ids.handoff, pre.data, {
            key: pre.key,
            now: now(),
          });
          logger.info(logName, {
            sessionId: pre.ids.session,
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
    const pre = preflightRoute(c, { strictQuery: [] });
    if (!pre.ok) return pre.response;
    try {
      return c.json(repo.getAutonomyControlState(), 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  app.post("/api/autonomy/control", async (c) => {
    const started = now();
    const pre = await preflightKeyedJson(c, {
      strictQuery: [],
      schema: AutonomyControlSetRequestSchema,
    });
    if (!pre.ok) return pre.response;
    if (isDraining()) {
      return shuttingDown(c);
    }
    try {
      const out = repo.setAutonomyControlState(pre.data, {
        key: pre.key,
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
    const pre = preflightRoute(c, { strictQuery: ["limit"] });
    if (!pre.ok) return pre.response;
    try {
      return c.json(
        repo.listAutonomyActivityLog({
          ...(pre.query.limit !== undefined ? { limit: pre.query.limit } : {}),
        }),
        200,
      );
    } catch (error) {
      return mapDomainError(c, error);
    }
  });
}
