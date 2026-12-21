import {
  AutonomyListQuerySchema,
  TrialOperationSchema,
  type TrialProfileSnapshot,
  TrialProposalViewSchema,
  TrialStageRequestSchema,
  trialOperationIsReadOnly,
} from "@companion/contracts";
import type { Context, Hono } from "hono";
import type { ServerConfig } from "./config.js";
import {
  apiError,
  isEmptyBody,
  mapDomainError,
  parseQuery,
  preflightKeyedJson,
  preflightKeyedRaw,
  preflightRoute,
  readJsonBodyForRoute,
  shuttingDown,
  strictQuery,
  validationError,
} from "./http_helpers.js";
import type { AppRouteContext } from "./routes_context.js";
import {
  executeTrialAdoption,
  findOversightTouches,
  TrialAdoptionError,
  type TrialAdoptionErrorCode,
} from "./trial_adoption.js";
import {
  loadTrialAdoptionFiles,
  loadTrialCandidate,
  TrialCandidateError,
  type TrialCandidateErrorCode,
} from "./trial_candidate.js";

export function registerTrialRoutes(app: Hono, ctx: AppRouteContext): void {
  const { config, repo, logger, now, controls, isDraining } = ctx;
  /* ---------------- trial proposals/approvals (opt-in, config profile) --- */
  // Human-facing trial proposal/approval surface. The trusted profile
  // snapshot + workspace alias come ONLY from the frozen server config
  // (COMPANION_AUTONOMY_JSON); request bodies can never supply them (the
  // strict stage schema rejects unknown keys, and approve/expire take an
  // exactly-empty body). Worker launch, scope observation, permit issuance
  // and result recording stay internal and are never exposed here. Pure
  // reads never expire or mutate; expiry is an explicit POST only.

  /** Fixed disabled response: GETs 404, POSTs 409, never touching the DB. */
  function trialsDisabled(c: Context, mutation: boolean): Response {
    return c.json(
      { error: { code: "trials_disabled", message: "trials are disabled" } },
      (mutation ? 409 : 404) as 404,
    );
  }

  /** Frozen config profile snapshot + workspace alias (never body flags). */
  function trialProfileOf(cfg: ServerConfig): {
    profile: TrialProfileSnapshot;
    workspaceAlias: string;
  } | null {
    const trial = cfg.trial;
    if (trial === null) {
      return null;
    }
    return {
      profile: {
        available: trial.available,
        enabled: trial.enabled,
        mandatoryChecks: [...trial.mandatoryChecks],
        configFingerprint: trial.configFingerprint,
        sourceRevision: trial.sourceRevision,
        currentModel: trial.currentModel,
        disclosedWholeRepoRead: trial.disclosedWholeRepoRead,
        timeoutMs: trial.timeoutMs,
        maxOutputBytes: trial.maxOutputBytes,
        allowedPaths: [...trial.allowedPaths],
        modelRoute: trial.modelRoute,
      },
      workspaceAlias: trial.workspaceAlias,
    };
  }

  // Frozen operator profile facts for the UI staging form (pure read: no DB
  // access, no expiry/mutation). Same UUID/query gate and fixed disabled
  // 404 as the other trial GETs; the body carries ONLY what the form needs
  // (alias, mandatory checks, resource ceilings, operations + derived
  // read-only mode) so no body field can ever override them.
  app.get("/api/sessions/:sessionId/trial-profile", (c) => {
    const pre = preflightRoute(c, {
      uuids: [["session", "sessionId"]],
      strictQuery: [],
    });
    if (!pre.ok) return pre.response;
    const frozen = trialProfileOf(config);
    if (frozen === null) {
      return trialsDisabled(c, false);
    }
    return c.json(
      {
        workspaceAlias: frozen.workspaceAlias,
        mandatoryChecks: [...frozen.profile.mandatoryChecks],
        allowedPaths: [...frozen.profile.allowedPaths],
        modelRoute: frozen.profile.modelRoute,
        ceilings: {
          timeoutMs: frozen.profile.timeoutMs,
          maxOutputBytes: frozen.profile.maxOutputBytes,
        },
        operations: TrialOperationSchema.options.map((operation) => ({
          operation,
          readOnlyMode: trialOperationIsReadOnly(operation),
        })),
      },
      200,
    );
  });

  /**
   * Strict approve body: `{}` keeps the staged mode, `{allowWrite:true}`
   * lets a staged read-only trial edit its frozen paths. Any other key or
   * type is rejected (unknown fields never reach the kernel).
   */
  function parseApproveBody(value: unknown): { allowWrite: boolean } | null {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return null;
    }
    const keys = Object.keys(value);
    if (keys.length === 0) {
      return { allowWrite: false };
    }
    if (keys.length !== 1 || keys[0] !== "allowWrite") {
      return null;
    }
    if (!("allowWrite" in value) || typeof value.allowWrite !== "boolean") {
      return null;
    }
    return { allowWrite: value.allowWrite };
  }

  // Stage a DATA-only trial proposal (keyed, exactly-once): strict
  // `TrialStageRequestSchema` body (unknown keys rejected, so no
  // profile/alias override is possible).
  app.post("/api/sessions/:sessionId/trials", async (c) => {
    const started = now();
    const pre = await preflightKeyedJson(c, {
      uuids: [["session", "sessionId"]],
      strictQuery: [],
      schema: TrialStageRequestSchema,
    });
    if (!pre.ok) return pre.response;
    const frozen = trialProfileOf(config);
    if (frozen === null) {
      return trialsDisabled(c, true);
    }
    if (isDraining()) {
      return shuttingDown(c);
    }
    try {
      const out = repo.stageTrial(pre.ids.session, pre.data, {
        key: pre.key,
        now: now(),
        profile: frozen.profile,
        workspaceAlias: frozen.workspaceAlias,
      });
      const body = TrialProposalViewSchema.parse(out.body);
      logger.info("http.trials.stage", {
        sessionId: pre.ids.session,
        proposalId: body.id,
        status: out.status,
        bytes: pre.bytes,
        durationMs: Math.max(now() - started, 0),
      });
      return c.json(body, out.status as 201);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  // Approve a staged proposal (keyed, one grant): the frozen config
  // profile/alias are re-checked against the staged snapshot inside the
  // kernel (drift is a 409 re-stage).
  app.post("/api/sessions/:sessionId/trials/:proposalId/approve", async (c) => {
    const started = now();
    const pre = await preflightKeyedRaw(c, {
      uuids: [
        ["session", "sessionId"],
        ["proposal", "proposalId"],
      ],
      strictQuery: [],
    });
    if (!pre.ok) return pre.response;
    // Strict body: `{}` (keep the staged mode) or `{allowWrite:true}` (the
    // human lets a staged read-only trial edit its frozen paths).
    const approveBody = parseApproveBody(pre.value);
    if (approveBody === null) {
      return validationError(c);
    }
    const frozen = trialProfileOf(config);
    if (frozen === null) {
      return trialsDisabled(c, true);
    }
    if (isDraining()) {
      return shuttingDown(c);
    }
    try {
      const out = repo.approveTrial(pre.ids.session, pre.ids.proposal, {
        key: pre.key,
        now: now(),
        profile: frozen.profile,
        workspaceAlias: frozen.workspaceAlias,
        ...(approveBody.allowWrite ? { allowWrite: true } : {}),
      });
      logger.info("http.trials.approve", {
        sessionId: pre.ids.session,
        proposalId: pre.ids.proposal,
        status: out.status,
        allowWrite: approveBody.allowWrite,
        durationMs: Math.max(now() - started, 0),
      });
      return c.json(out.body, out.status as 201);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  // List proposals for a session (pure read, never expires/mutates).
  app.get("/api/sessions/:sessionId/trials", (c) => {
    const pre = preflightRoute(c, { uuids: [["session", "sessionId"]] });
    if (!pre.ok) return pre.response;
    const parsed = parseQuery(c, ["limit"], AutonomyListQuerySchema);
    if (!parsed.ok) {
      return parsed.response;
    }
    if (trialProfileOf(config) === null) {
      return trialsDisabled(c, false);
    }
    try {
      const body = repo.listTrials(pre.ids.session, {
        limit: parsed.data.limit,
      });
      const items = body.items.map((item) => {
        const report = repo.readTrialWorkerReportByProposal(
          pre.ids.session,
          item.id,
        );
        return {
          ...item,
          outcome: repo.readTrialWorkerOutcomeByProposal(
            pre.ids.session,
            item.id,
          ),
          // One-line chat card summary only (the bounded matrix stays on GET).
          reportSummary: report === null ? null : report.summary,
        };
      });
      return c.json({ ...body, items }, 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  // Read one session-owned proposal (pure read, never expires/mutates).
  // Carries the grant outcome alongside (null until granted) so the UI
  // trial section renders consumed/interrupted/revoked + authorized.
  app.get("/api/sessions/:sessionId/trials/:proposalId", (c) => {
    const pre = preflightRoute(c, {
      uuids: [
        ["session", "sessionId"],
        ["proposal", "proposalId"],
      ],
      strictQuery: [],
    });
    if (!pre.ok) return pre.response;
    if (trialProfileOf(config) === null) {
      return trialsDisabled(c, false);
    }
    try {
      // Read by id directly: paging the list would 404 proposals that fall
      // outside the default list limit (pure read, never expires/mutates).
      const found = repo.readTrial(pre.ids.session, pre.ids.proposal);
      const outcome = repo.readTrialWorkerOutcomeByProposal(
        pre.ids.session,
        pre.ids.proposal,
      );
      // Bounded sealed-trial report (null until the bridge result landed).
      // Guest text is presentation-only; checks/artifact are host-checked.
      const report = repo.readTrialWorkerReportByProposal(
        pre.ids.session,
        pre.ids.proposal,
      );
      const adoption = repo.readTrialAdoption(
        pre.ids.session,
        pre.ids.proposal,
      );
      return c.json({ ...found, outcome, report, adoption }, 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  // Read-only review of the retained candidate. Same ownership/auth/host
  // checks as the trial detail GET; 404 when no host-checked artifact exists.
  app.get("/api/sessions/:sessionId/trials/:proposalId/candidate", (c) => {
    const pre = preflightRoute(c, {
      uuids: [
        ["session", "sessionId"],
        ["proposal", "proposalId"],
      ],
      strictQuery: [],
    });
    if (!pre.ok) return pre.response;
    if (trialProfileOf(config) === null) {
      return trialsDisabled(c, false);
    }
    const trial = config.trial;
    if (trial === null) {
      return trialsDisabled(c, false);
    }
    try {
      const found = repo.readTrial(pre.ids.session, pre.ids.proposal);
      const report = repo.readTrialWorkerReportByProposal(
        pre.ids.session,
        pre.ids.proposal,
      );
      if (report === null || report.artifact === null) {
        return c.json(
          {
            error: {
              code: "candidate_unavailable",
              message: "no host-checked candidate artifact",
            },
          },
          404,
        );
      }
      const executionId = repo.readTrialExecutionIdByProposal(
        pre.ids.session,
        pre.ids.proposal,
      );
      if (executionId === null) {
        return c.json(
          {
            error: {
              code: "candidate_unavailable",
              message: "no host-checked candidate artifact",
            },
          },
          404,
        );
      }
      const literalPatchPaths = Array.isArray(found.literalPatchPaths)
        ? found.literalPatchPaths.filter(
            (entry): entry is string => typeof entry === "string",
          )
        : [];
      const roots = repo.readTrialCandidateRoots(pre.ids.session, executionId);
      const view = loadTrialCandidate({
        executionId,
        trial,
        expectedArtifactSha256: report.artifact.sha256,
        literalPatchPaths,
        ...(roots.stateDir !== null ? { frozenStateDir: roots.stateDir } : {}),
        ...(roots.sourceDir !== null
          ? { frozenSourceRepoPath: roots.sourceDir }
          : {}),
        ...(roots.sourceRevision !== null
          ? { frozenSourceRevision: roots.sourceRevision }
          : {}),
        ...(roots.frozenAllowedPaths !== null
          ? { frozenAllowedPaths: roots.frozenAllowedPaths }
          : {}),
      });
      return c.json({ available: true, ...view }, 200);
    } catch (error) {
      if (error instanceof TrialCandidateError) {
        const code: TrialCandidateErrorCode = error.code;
        return c.json({ available: false, code }, 200);
      }
      return mapDomainError(c, error);
    }
  });

  // Human-only adoption of a verified write-trial candidate into a DRAFT PR.
  // Same UUID/idempotency gates as approve; the body binds the reviewed
  // artifact digest. Adoption config is optional: absent => 409 disabled.
  // Nothing here runs on a timer, and the base branch is never pushed.
  app.post("/api/sessions/:sessionId/trials/:proposalId/adopt", async (c) => {
    const started = now();
    const pre = await preflightKeyedRaw(c, {
      uuids: [
        ["session", "sessionId"],
        ["proposal", "proposalId"],
      ],
      strictQuery: [],
    });
    if (!pre.ok) return pre.response;
    const body = pre.value as Record<string, unknown> | null;
    if (
      typeof body !== "object" ||
      body === null ||
      Array.isArray(body) ||
      Object.keys(body).some(
        (key) => key !== "artifactSha256" && key !== "localOnly",
      ) ||
      !("artifactSha256" in body) ||
      typeof body.artifactSha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(body.artifactSha256) ||
      ("localOnly" in body && typeof body.localOnly !== "boolean")
    ) {
      return validationError(c);
    }
    // localOnly=true keeps the candidate on a LOCAL branch (no push, no PR);
    // a later adopt click upgrades the same ledger row to a draft PR.
    const localOnly = "localOnly" in body && body.localOnly === true;
    const trial = config.trial;
    const adoption = trial?.adoption ?? null;
    if (trial === null || adoption === null) {
      return c.json(
        {
          error: {
            code: "adoption_disabled",
            message: "trial adoption is disabled",
          },
        },
        409,
      );
    }
    if (isDraining()) return shuttingDown(c);
    const adoptionError = (
      code: TrialAdoptionErrorCode | "not_verified" | "artifact_mismatch",
    ): Response =>
      c.json(
        {
          error: { code, message: `trial adoption failed: ${code}` },
        },
        409,
      );
    const endAdoption = controls.beginTrialAdoption();
    try {
      const found = repo.readTrial(pre.ids.session, pre.ids.proposal);
      const report = repo.readTrialWorkerReportByProposal(
        pre.ids.session,
        pre.ids.proposal,
      );
      const outcome = repo.readTrialWorkerOutcomeByProposal(
        pre.ids.session,
        pre.ids.proposal,
      );
      if (
        report === null ||
        report.artifact === null ||
        report.verified !== true ||
        outcome === null ||
        outcome.status !== "consumed"
      ) {
        return adoptionError("not_verified");
      }
      if (report.artifact.sha256 !== body.artifactSha256) {
        return adoptionError("artifact_mismatch");
      }
      // Replay a durable terminal adoption BEFORE requiring the retained
      // candidate files: retention may already have pruned them, but the
      // stored branch/PR result must stay replayable.
      const durable = repo.readTrialAdoption(pre.ids.session, pre.ids.proposal);
      const upgradeFromLocal =
        durable !== null &&
        durable.status === "done" &&
        durable.prUrl === null &&
        !localOnly;
      if (durable !== null && durable.status === "done" && !upgradeFromLocal) {
        return c.json(durable, 200);
      }
      const executionId = repo.readTrialExecutionIdByProposal(
        pre.ids.session,
        pre.ids.proposal,
      );
      if (executionId === null) return adoptionError("not_verified");
      const literalPatchPaths = Array.isArray(found.literalPatchPaths)
        ? found.literalPatchPaths.filter(
            (entry): entry is string => typeof entry === "string",
          )
        : [];
      const roots = repo.readTrialCandidateRoots(pre.ids.session, executionId);
      let files: Awaited<ReturnType<typeof loadTrialAdoptionFiles>>["files"];
      try {
        files = loadTrialAdoptionFiles({
          executionId,
          trial,
          expectedArtifactSha256: report.artifact.sha256,
          literalPatchPaths,
          ...(roots.stateDir !== null
            ? { frozenStateDir: roots.stateDir }
            : {}),
          ...(roots.sourceDir !== null
            ? { frozenSourceRepoPath: roots.sourceDir }
            : {}),
          ...(roots.sourceRevision !== null
            ? { frozenSourceRevision: roots.sourceRevision }
            : {}),
          ...(roots.frozenAllowedPaths !== null
            ? { frozenAllowedPaths: roots.frozenAllowedPaths }
            : {}),
        }).files;
      } catch (error) {
        if (error instanceof TrialCandidateError) {
          return adoptionError(
            error.code === "candidate_digest_mismatch"
              ? "artifact_mismatch"
              : error.code === "base_mismatch"
                ? "base_changed"
                : "not_verified",
          );
        }
        throw error;
      }
      // Oversight surfaces (checks, eval fixtures, prompts, budgets,
      // migrations) and test files are flagged for a separate review. The
      // human still decides; this never blocks or mutates.
      const oversightTouches = findOversightTouches(
        files,
        config.selfLoop?.oversightPaths ?? [],
      );
      if (oversightTouches.length > 0) {
        logger.warn("http.trials.adopt_oversight", {
          sessionId: pre.ids.session,
          proposalId: pre.ids.proposal,
          count: oversightTouches.length,
        });
      }
      const claim = repo.beginTrialAdoption(
        pre.ids.session,
        pre.ids.proposal,
        executionId,
        report.artifact.sha256,
        now(),
        upgradeFromLocal ? { upgradeFromLocal: true } : {},
      );
      if (claim === null) {
        return apiError(c, 404, "not_found", "resource not found");
      }
      if (claim.state === "done") {
        return c.json(claim.adoption, 200);
      }
      if (claim.state === "pending") {
        // Another click is already running; never start a second push.
        return c.json(claim.adoption, 202);
      }
      try {
        const result = await executeTrialAdoption({
          config: adoption,
          executionId,
          artifactSha256: report.artifact.sha256,
          objective: found.objective,
          files,
          baseSha: claim.baseSha,
          push: !localOnly,
          onBaseSha: (baseSha) => {
            repo.recordTrialAdoptionBaseSha(pre.ids.proposal, baseSha, now());
          },
        });
        const saved = repo.finishTrialAdoption(
          pre.ids.proposal,
          {
            status: "done",
            branch: result.branch,
            prUrl: result.prUrl,
            commitSha: result.commitSha,
            errorCode: null,
          },
          now(),
        );
        // Tell the user in their own chat: a worker's candidate became a PR.
        // Best effort — the adoption is already durable, so a message
        // failure only loses the notice, never the PR.
        try {
          const warning =
            oversightTouches.length > 0
              ? `（注意: チェック/テストを変更しています ${oversightTouches.length} 件。別途レビューが必要）`
              : "";
          repo.postCompanionMessage(
            pre.ids.session,
            `worker の成果を PR にした。${result.prUrl}（${result.branch}）${warning}`,
            { timeZone: config.timeZone },
          );
        } catch {
          logger.warn("http.trials.adopt_message_failed", {
            sessionId: pre.ids.session,
            proposalId: pre.ids.proposal,
          });
        }
        logger.info("http.trials.adopt", {
          sessionId: pre.ids.session,
          proposalId: pre.ids.proposal,
          status: "done",
          durationMs: Math.max(now() - started, 0),
        });
        return c.json(saved, 201);
      } catch (error) {
        const code: TrialAdoptionErrorCode =
          error instanceof TrialAdoptionError ? error.code : "git_failed";
        const saved = repo.finishTrialAdoption(
          pre.ids.proposal,
          {
            status: "failed",
            branch: null,
            prUrl: null,
            commitSha: null,
            errorCode: code,
          },
          now(),
        );
        logger.info("http.trials.adopt", {
          sessionId: pre.ids.session,
          proposalId: pre.ids.proposal,
          status: "failed",
          reason: code,
          durationMs: Math.max(now() - started, 0),
        });
        return c.json(
          {
            error: {
              code,
              message: `trial adoption failed: ${code}`,
            },
            adoption: saved,
          },
          code === "git_failed" || code === "gh_failed" ? 502 : 409,
        );
      }
    } catch (error) {
      return mapDomainError(c, error);
    } finally {
      endAdoption();
    }
  });

  // Read the grant + frozen launch intent for one session-owned execution
  // (pure read, never expires/mutates/claims). The durable worker outcome
  // (grant status + authorized flag + fixed observed summary) rides along
  // so the UI can render consumed/interrupted/revoked without a second
  // read. The summary is fixed vocabulary (bridge-exit code or fixed
  // fence/invalid reasons), never free text.
  app.get("/api/sessions/:sessionId/trial-grants/:executionId", (c) => {
    const pre = preflightRoute(c, {
      uuids: [
        ["session", "sessionId"],
        ["execution", "executionId"],
      ],
      strictQuery: [],
    });
    if (!pre.ok) return pre.response;
    if (trialProfileOf(config) === null) {
      return trialsDisabled(c, false);
    }
    try {
      const body = repo.readTrialLaunchIntent(
        pre.ids.session,
        pre.ids.execution,
      );
      const outcome = repo.readTrialWorkerOutcome(
        pre.ids.session,
        pre.ids.execution,
      );
      return c.json({ ...body, outcome }, 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  // Read one session-owned proposal WITH its grant outcome (pure read).
  // The outcome (grant status + authorized + fixed summary) renders in the
  // trial section; absent when no grant exists yet (staged proposals).

  // Explicit expire/cancel of a staged proposal (KEYLESS, state-idempotent):
  // Idempotency-Key is deliberately not used (same family as reject). No
  // draining gate: expiring creates no Run and no queued work.
  app.post("/api/sessions/:sessionId/trials/:proposalId/expire", async (c) => {
    const started = now();
    const pre = preflightRoute(c, {
      uuids: [
        ["session", "sessionId"],
        ["proposal", "proposalId"],
      ],
    });
    if (!pre.ok) return pre.response;
    if (c.req.header("idempotency-key") !== undefined) {
      return validationError(c, "idempotency-key is not used for expire");
    }
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    const raw = await readJsonBodyForRoute(c);
    if (!raw.ok) return raw.response;
    if (!isEmptyBody(raw.value)) {
      return validationError(c);
    }
    if (trialProfileOf(config) === null) {
      return trialsDisabled(c, true);
    }
    try {
      repo.expireTrial(pre.ids.session, pre.ids.proposal, now());
      // Read by id directly: paging the list would 404 proposals that fall
      // outside the default list limit even though expire succeeded.
      const found = repo.readTrial(pre.ids.session, pre.ids.proposal);
      const body = TrialProposalViewSchema.parse(found);
      logger.info("http.trials.expire", {
        sessionId: pre.ids.session,
        proposalId: pre.ids.proposal,
        status: body.status,
        durationMs: Math.max(now() - started, 0),
      });
      return c.json(body, 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });
}
