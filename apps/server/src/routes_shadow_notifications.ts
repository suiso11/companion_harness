import {
  NotificationAckReceiptSchema,
  NotificationForwardQuerySchema,
  NotificationHistoryResponseSchema,
  NotificationListQuerySchema,
  NotificationListResponseSchema,
  NotificationReadQuerySchema,
  NotificationViewSchema,
  ShadowExplicitRequestSchema,
  shadowRequestScope,
} from "@companion/contracts";
import {
  NotificationKeyConflictError,
  NotificationProjectionResetError,
  RepositoryNotFoundError,
} from "@companion/kernel";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { effectiveCursor } from "../../web/src/lib/reducer.js";
import {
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
import {
  createNotificationFeedSseResponse,
  createPolledSseResponse,
  pollCompanionMessageStep,
} from "./sse.js";

export function registerShadowNotificationRoutes(
  app: Hono,
  ctx: AppRouteContext,
): void {
  const { repo, logger, now, isDraining, wakeShadow } = ctx;
  /* ---------------- AV shadow: explicit requests + read-only views ------- */
  // Session-owned explicit deliberation requests plus read-only job views.
  // Strict Zod bodies, UUID ids, Idempotency-Key on every POST, exact query
  // gates, ownership-first 404s, CAS 409s. Claim/complete/fail/lease-owner/
  // model-grant surfaces are TRUSTED runtime-only and are NEVER exposed
  // here (no such route exists). GET list/detail/events/context reads
  // carry NO ack side effect; the context read additionally projects the
  // stored MODEL decision next to the frozen context (both frozen
  // records, never authority). A successful explicit request wakes the
  // worker (same throw-guarded semantics as the autonomy mutations
  // above).

  app.post("/api/sessions/:sessionId/shadow-jobs", async (c) => {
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
    const parsed = await parseJsonBodyFor(c, ShadowExplicitRequestSchema);
    if (!parsed.ok) {
      return parsed.response;
    }
    if (isDraining()) {
      // Draining replay-first (consistent with message/retry admission):
      // an already-ACCEPTED key replays its stored response verbatim; a
      // fresh key is rejected with 503 and persists nothing.
      try {
        const stored = repo.lookupIdempotencyForSession(
          session.id,
          keyed.key,
          shadowRequestScope(session.id),
        );
        if (stored.found) {
          const out = repo.requestShadowDeliberation(session.id, parsed.data, {
            key: keyed.key,
            now: now(),
          });
          return c.json(out.body, out.status as 201);
        }
      } catch {
        // Lookup/replay failure while draining still rejects below.
      }
      return shuttingDown(c);
    }
    try {
      const out = repo.requestShadowDeliberation(session.id, parsed.data, {
        key: keyed.key,
        now: now(),
      });
      logger.info("http.shadow.jobs.request", {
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

  app.get("/api/sessions/:sessionId/shadow-jobs", (c) => {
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
        repo.listShadowJobs(session.id, {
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

  app.get("/api/sessions/:sessionId/shadow-jobs/:jobId", (c) => {
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const job = requireUuid(c, c.req.param("jobId"), "jobId");
    if ("response" in job) {
      return job.response;
    }
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    try {
      return c.json(repo.getShadowJob(session.id, job.id), 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  app.get("/api/sessions/:sessionId/shadow-jobs/:jobId/events", (c) => {
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const job = requireUuid(c, c.req.param("jobId"), "jobId");
    if ("response" in job) {
      return job.response;
    }
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    try {
      return c.json(repo.listShadowJobEvents(session.id, job.id), 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  app.get("/api/sessions/:sessionId/shadow-jobs/:jobId/context", (c) => {
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const job = requireUuid(c, c.req.param("jobId"), "jobId");
    if ("response" in job) {
      return job.response;
    }
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    try {
      // Deliberation envelope: frozen claim-time context + stored MODEL
      // decision (null until fenced completion). Read-only projection of
      // already-stored rows: no ack, no mutation, no authority conferred.
      return c.json(repo.getShadowJobDeliberation(session.id, job.id), 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  /* ---------------- AV05 notifications: durable feed + explicit ack --- */
  // Session-owned durable notification feed (projection reads) plus
  // explicit ack receipts. Reads are pure SELECTs: no ingest, no ack, no
  // model nudge, no authority. An ack records ONLY the receipt: it changes
  // no purpose / task / control / Calendar grant / proposal / hypothesis,
  // and the strict `{}` body carries no job / purpose / task / action /
  // grant / resume selector (an ack can never imply a question answer or a
  // consent). Ownership-first 404s; stable-key replays 200; key drift 409.

  /**
   * App-local notification read queries: the contracts `now` read clock
   * stays kernel-only (deterministic tests inject it there). Production
   * HTTP reads MUST use the trusted server clock (`now()` below), never an
   * untrusted `?now=` override — unknown `now` keys are strict 400 via the
   * query gates. `omit` reuses the exact contract bounds (no duplication);
   * the single-field read schema omits to a strict empty object.
   */
  const NotificationListHttpQuerySchema = NotificationListQuerySchema.omit({
    now: true,
  });
  const NotificationForwardHttpQuerySchema =
    NotificationForwardQuerySchema.omit({ now: true });
  const NotificationReadHttpQuerySchema = NotificationReadQuerySchema.omit({
    now: true,
  });

  /**
   * HTTP cursor/seq safe-integer gate: contracts `.int()` alone admits
   * unsafe magnitudes (SQLite-unfriendly). Reads reject non-safe values
   * with 400; no arbitrary new bounds are introduced.
   */
  function isSafeSeq(value: number | undefined): boolean {
    if (value === undefined) {
      return true;
    }
    return Number.isSafeInteger(value);
  }

  /**
   * Strict ack body: exactly `{}`. Any key (job / purpose / task / action
   * / grant / resume / answer / consent …) is rejected: an ack selects
   * its notification ONLY via the path id + the Idempotency-Key header.
   */
  const NotificationAckRequestSchema = z.strictObject({});

  /**
   * Draining replay for POST acks: read-only. A stored ack under the SAME
   * key replays verbatim (200); a stored ack under a DIFFERENT key replays
   * the fixed 409; anything without a stored ack rejects 503 without
   * persisting. Never writes during drain.
   */
  function tryReplayStoredAck(
    c: Context,
    sessionId: string,
    notificationId: string,
    key: string,
  ): Response | null {
    try {
      const history = NotificationHistoryResponseSchema.parse(
        repo.getNotificationHistory(sessionId, notificationId),
      );
      if (history.ack === null) {
        return null;
      }
      if (history.ack.key !== key) {
        return c.json(
          {
            error: {
              code: "notification_key_conflict",
              message: "notification ack key conflict",
            },
          },
          409,
        );
      }
      const body = NotificationAckReceiptSchema.parse(history.ack);
      return c.json(body, 200);
    } catch (error) {
      if (
        error instanceof RepositoryNotFoundError ||
        error instanceof NotificationKeyConflictError ||
        error instanceof NotificationProjectionResetError
      ) {
        return mapDomainError(c, error);
      }
      return null;
    }
  }

  // Newest-page history (no hidden cap: strict 1..100 `limit` +
  // `beforeSeq` paging with truthful `hasMore`/`nextBefore`). Production
  // reads use the trusted server clock; `?now=` is rejected as unknown.
  app.get("/api/sessions/:sessionId/notifications", (c) => {
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const parsed = parseQuery(
      c,
      ["beforeSeq", "limit"],
      NotificationListHttpQuerySchema,
    );
    if (!parsed.ok) {
      return parsed.response;
    }
    if (!isSafeSeq(parsed.data.beforeSeq) || !isSafeSeq(parsed.data.limit)) {
      return validationError(c);
    }
    try {
      const body = NotificationListResponseSchema.parse(
        repo.listNotifications(session.id, {
          limit: parsed.data.limit,
          ...(parsed.data.beforeSeq !== undefined
            ? { beforeSeq: parsed.data.beforeSeq }
            : {}),
          now: now(),
        }),
      );
      return c.json(body, 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  // Forward read-after page (`seq > after` oldest-first, strict 1..100):
  // the durable counterpart of SSE replay (same SQL paging). Trusted clock.
  app.get("/api/sessions/:sessionId/notifications/forward", (c) => {
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const parsed = parseQuery(
      c,
      ["after", "limit"],
      NotificationForwardHttpQuerySchema,
    );
    if (!parsed.ok) {
      return parsed.response;
    }
    if (!isSafeSeq(parsed.data.after) || !isSafeSeq(parsed.data.limit)) {
      return validationError(c);
    }
    try {
      const body = repo.listNotificationsForward(session.id, {
        after: parsed.data.after,
        limit: parsed.data.limit,
        now: now(),
      });
      return c.json(body, 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  // Pure-read feed cursor (per-source cursors + latest notification seq):
  // strictly a SELECT, never an ack/ingest/baseline.
  app.get("/api/sessions/:sessionId/notifications/feed/cursor", (c) => {
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    try {
      return c.json(repo.getLatestNotificationCursor(session.id), 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  // Durable SSE replay: `seq > cursor ORDER BY seq ASC` in bounded pages,
  // cursor = max(valid ?after, valid Last-Event-ID), strict safe integer,
  // session-owned (foreign sessions 404). Reading never acks; disconnect
  // never touches delivery state. The stream is never terminal by itself:
  // it ends on client disconnect or on the synchronous drain gate (which
  // fires BEFORE the DB close, so an open feed can never throw a
  // closed-DB error).
  app.get("/api/sessions/:sessionId/notifications/feed/stream", (c) => {
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const gated = strictQuery(c, ["after"]);
    if (!gated.ok) {
      return validationError(c);
    }
    const cursor = effectiveCursor(
      gated.values.after,
      c.req.header("last-event-id"),
    );
    try {
      repo.getLatestNotificationCursor(session.id);
      return createNotificationFeedSseResponse(repo, session.id, cursor, {
        isDraining: () => isDraining(),
      });
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  // Companion-initiated chat messages (durable Turn seq feed). Same SSE
  // envelope/loop as the notification feed, session-owned, never terminal.
  // A companion message is written by the companion-message CLI (or an
  // internal caller); the open chat appends it live.
  app.get("/api/sessions/:sessionId/companion-messages/stream", (c) => {
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const gated = strictQuery(c, ["after"]);
    if (!gated.ok) {
      return validationError(c);
    }
    const cursor = effectiveCursor(
      gated.values.after,
      c.req.header("last-event-id"),
    );
    try {
      // Validate session ownership before streaming (foreign/missing 404).
      repo.listCompanionMessagesForward(session.id, {
        after: cursor,
        limit: 1,
      });
      return createPolledSseResponse(
        (next) => pollCompanionMessageStep(repo, session.id, next),
        cursor,
        { isDraining: () => isDraining() },
      );
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  // Single immutable record (pure read, foreign ids 404). Trusted clock.
  app.get("/api/sessions/:sessionId/notifications/:notificationId", (c) => {
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const notification = requireUuid(
      c,
      c.req.param("notificationId"),
      "notificationId",
    );
    if ("response" in notification) {
      return notification.response;
    }
    const gated = parseQuery(c, [], NotificationReadHttpQuerySchema);
    if (!gated.ok) {
      return gated.response;
    }
    try {
      const body = NotificationViewSchema.parse(
        repo.getNotification(session.id, notification.id, { now: now() }),
      );
      return c.json(body, 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  // Record + explicit ack receipt (pure read, foreign ids 404).
  app.get(
    "/api/sessions/:sessionId/notifications/:notificationId/history",
    (c) => {
      const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
      if ("response" in session) {
        return session.response;
      }
      const notification = requireUuid(
        c,
        c.req.param("notificationId"),
        "notificationId",
      );
      if ("response" in notification) {
        return notification.response;
      }
      const gated = parseQuery(c, [], NotificationReadHttpQuerySchema);
      if (!gated.ok) {
        return gated.response;
      }
      try {
        const body = NotificationHistoryResponseSchema.parse(
          repo.getNotificationHistory(session.id, notification.id, {
            now: now(),
          }),
        );
        return c.json(body, 200);
      } catch (error) {
        return mapDomainError(c, error);
      }
    },
  );

  // Explicit ack (keyed): same key replays the stored receipt, key drift
  // is 409, foreign ids 404 — all BEFORE any other dispatch (the kernel
  // asserts ownership first). Strict `{}` body: no job/purpose/task/
  // action/grant/resume/answer/consent selector is accepted here.
  app.post(
    "/api/sessions/:sessionId/notifications/:notificationId/ack",
    async (c) => {
      const started = now();
      // No early draining reject: the admission gate runs after body
      // await/validation so a stored ack replay wins over 503.
      const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
      if ("response" in session) {
        return session.response;
      }
      const notification = requireUuid(
        c,
        c.req.param("notificationId"),
        "notificationId",
      );
      if ("response" in notification) {
        return notification.response;
      }
      const keyed = requireIdempotencyKey(c);
      if ("response" in keyed) {
        return keyed.response;
      }
      const parsed = await parseJsonBodyFor(c, NotificationAckRequestSchema);
      if (!parsed.ok) {
        return parsed.response;
      }
      // Draining admission re-check immediately before the repository
      // call (no await between here and repo.ackNotification, so a drain
      // that begins mid-flight cannot slip a fresh ack into the store).
      // A stored receipt for this exact key replays verbatim instead of
      // 503; anything else is rejected without persisting.
      if (isDraining()) {
        const replayed = tryReplayStoredAck(
          c,
          session.id,
          notification.id,
          keyed.key,
        );
        if (replayed !== null) {
          return replayed;
        }
        return shuttingDown(c);
      }
      try {
        const out = repo.ackNotification(session.id, notification.id, {
          key: keyed.key,
          now: now(),
        });
        const body = NotificationAckReceiptSchema.parse(out.body);
        logger.info("http.notifications.ack", {
          sessionId: session.id,
          status: out.status,
          durationMs: Math.max(now() - started, 0),
        });
        return c.json(body, out.status as 200);
      } catch (error) {
        return mapDomainError(c, error);
      }
    },
  );
}
