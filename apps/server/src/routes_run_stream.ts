import type { Hono } from "hono";
import { effectiveCursor } from "../../web/src/lib/reducer.js";
import {
  apiError,
  mapDomainError,
  requireUuid,
  strictQuery,
  validationError,
} from "./http_helpers.js";
import type { AppRouteContext } from "./routes_context.js";
import { createSseResponse } from "./sse.js";

export function registerRunEventStream(app: Hono, ctx: AppRouteContext): void {
  const { repo, modelDeltas } = ctx;
  // SSE delivery (§16.4 exact): session ownership enforced (foreign runs are
  // 404), effective cursor = max(valid ?after, valid Last-Event-ID), wire via
  // sse.ts (id = seq, event = run-event, full DTO data, 250ms poll, 15s
  // heartbeat, 5s backpressure grace, terminal + cursor >= event_seq close).
  // Disconnect never cancels the Run (no engine call here).

  app.get("/api/sessions/:sessionId/runs/:runId/events/stream", (c) => {
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const run = requireUuid(c, c.req.param("runId"), "runId");
    if ("response" in run) {
      return run.response;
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
      const owned = repo.getRun(run.id);
      if (owned.sessionId !== session.id) {
        return apiError(c, 404, "not_found", "resource not found");
      }
      return createSseResponse(
        repo,
        session.id,
        run.id,
        cursor,
        undefined,
        modelDeltas,
      );
    } catch (error) {
      return mapDomainError(c, error);
    }
  });
}
