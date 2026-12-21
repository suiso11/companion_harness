import {
  ReferenceContextGetResponseSchema,
  ReferenceContextPutRequestSchema,
  ReferenceContextPutResponseSchema,
  ReferenceDetailResponseSchema,
  ReferenceListResponseSchema,
  ReferenceSetDetailResponseSchema,
} from "@companion/contracts";
import type { Hono } from "hono";
import {
  mapDomainError,
  parseJsonBodyFor,
  requireUuid,
  strictQuery,
  validationError,
} from "./http_helpers.js";
import type { AppRouteContext } from "./routes_context.js";

export function registerReferencesRoutes(
  app: Hono,
  ctx: AppRouteContext,
): void {
  const { repo, now } = ctx;
  /* ---------------- M1 stored-only references (§14.8) ---------------- */
  // Session-scoped stored-only GETs + reference-context GET/PUT. No direct
  // POST search/open/refresh/related routes exist. GETs never create
  // events/grants (repository reads are stored-only, no connector read).

  app.get("/api/sessions/:sessionId/references", (c) => {
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    try {
      const body = ReferenceListResponseSchema.parse(
        repo.listReferences(session.id),
      );
      return c.json(body, 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  app.get("/api/sessions/:sessionId/references/:referenceId", (c) => {
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const reference = requireUuid(c, c.req.param("referenceId"), "referenceId");
    if ("response" in reference) {
      return reference.response;
    }
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    try {
      // Stored-only: returns the saved normalized full body, no read.
      const body = ReferenceDetailResponseSchema.parse(
        repo.getReferenceDetail(session.id, reference.id),
      );
      return c.json(body, 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  app.get("/api/sessions/:sessionId/reference-sets/:setId", (c) => {
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    const set = requireUuid(c, c.req.param("setId"), "setId");
    if ("response" in set) {
      return set.response;
    }
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    try {
      const body = ReferenceSetDetailResponseSchema.parse(
        repo.getReferenceSet(session.id, set.id),
      );
      return c.json(body, 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  app.get("/api/sessions/:sessionId/reference-context", (c) => {
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    try {
      const body = ReferenceContextGetResponseSchema.parse(
        repo.getReferenceContext(session.id),
      );
      return c.json(body, 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });

  app.put("/api/sessions/:sessionId/reference-context", async (c) => {
    const session = requireUuid(c, c.req.param("sessionId"), "sessionId");
    if ("response" in session) {
      return session.response;
    }
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    const parsed = await parseJsonBodyFor(c, ReferenceContextPutRequestSchema);
    if (!parsed.ok) {
      return parsed.response;
    }
    try {
      const body = ReferenceContextPutResponseSchema.parse(
        repo.putReferenceContext(
          session.id,
          { version: parsed.data.version, items: [...parsed.data.items] },
          { now: now() },
        ),
      );
      return c.json(body, 200);
    } catch (error) {
      return mapDomainError(c, error);
    }
  });
}
