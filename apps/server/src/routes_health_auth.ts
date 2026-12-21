import type { Hono } from "hono";
import {
  apiError,
  checkLoginOrigin,
  parseLoginFormBody,
  readJsonBody,
  readLoginFormBody,
  remoteUnauthenticated,
  strictQuery,
  validationError,
} from "./http_helpers.js";
import {
  hashRemoteToken,
  issueRemoteToken,
  remoteSessionClearCookie,
  remoteSessionSetCookie,
  remoteTokenFromCookieHeader,
} from "./remote_session.js";
import type { AppRouteContext } from "./routes_context.js";

export function registerHealthAuthRoutes(
  app: Hono,
  ctx: AppRouteContext,
): void {
  const {
    config,
    logger,
    now,
    remote,
    remoteStore,
    remotePassword,
    loginLimiter,
    isDraining,
    hasSession,
  } = ctx;
  /* ---------------- health (exact, §12.5) ---------------- */

  app.get("/health/live", (c) => c.json({ status: "live" }, 200));

  app.get("/health/ready", (c) => {
    // Slice (b): readiness reflects internal state, so remote mode
    // requires a session here (liveness stays open above). Disabled
    // remote keeps the historical open behavior.
    if (remote !== null && !hasSession(c)) {
      return remoteUnauthenticated(c);
    }
    if (isDraining()) {
      return c.json({ status: "not_ready", code: "server_shutting_down" }, 503);
    }
    return c.json({ status: "ready" }, 200);
  });

  /* ---------------- slice (b) remote login/logout ---------------- */
  //
  // Single-user password login issuing the opaque session cookie.
  // Uniform failure message (no user enumeration): a wrong password and
  // a missing account state are indistinguishable. The global lockout
  // answers 429 only while a lockout is already in force; the attempt
  // that TRIGGERS the lockout still answers the uniform 401.

  app.post("/api/remote/login", async (c) => {
    if (remote === null || remoteStore === null || remotePassword === null) {
      return apiError(c, 404, "not_found", "resource not found");
    }
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    const originRejected = checkLoginOrigin(c, config);
    if (originRejected !== null) {
      return originRejected;
    }
    const contentType = c.req.header("content-type");
    const mediaType =
      contentType === undefined
        ? null
        : (contentType.split(";")[0]?.trim().toLowerCase() ?? null);
    let password: unknown;
    if (mediaType === "application/json") {
      const raw = await readJsonBody(c);
      if (!raw.ok || typeof raw.value !== "object" || raw.value === null) {
        return validationError(c);
      }
      const keys = Object.keys(raw.value as Record<string, unknown>);
      if (keys.length !== 1 || keys[0] !== "password") {
        return validationError(c);
      }
      password = (raw.value as { password?: unknown }).password;
    } else if (mediaType === "application/x-www-form-urlencoded") {
      const formRaw = await readLoginFormBody(c);
      if (!formRaw.ok) {
        return validationError(c);
      }
      const form = parseLoginFormBody(formRaw.text);
      if (!form.ok) {
        return validationError(c);
      }
      password = form.password;
    } else {
      return validationError(c, "content-type must be application/json");
    }
    if (typeof password !== "string") {
      return validationError(c);
    }
    const t = now();
    if (loginLimiter?.isLocked(t) === true) {
      return c.json(
        { error: { code: "rate_limited", message: "too many attempts" } },
        429,
      );
    }
    let ok = false;
    try {
      ok = remotePassword.verify(password);
    } catch {
      ok = false;
    }
    if (!ok) {
      loginLimiter?.recordFailure(t);
      return c.json(
        {
          error: {
            code: "invalid_credentials",
            message: "invalid credentials",
          },
        },
        401,
      );
    }
    loginLimiter?.reset(t);
    const token = issueRemoteToken();
    try {
      remoteStore.create(
        hashRemoteToken(token),
        t,
        t + remote.absoluteTimeoutMs,
      );
    } catch {
      return apiError(c, 500, "internal_error", "internal error");
    }
    logger.info("http.remote.login", {
      status: 200,
      durationMs: Math.max(now() - t, 0),
    });
    c.header(
      "Set-Cookie",
      remoteSessionSetCookie(
        token,
        Math.max(Math.floor(remote.absoluteTimeoutMs / 1000), 1),
      ),
    );
    c.header("cache-control", "no-store");
    if (mediaType === "application/x-www-form-urlencoded") {
      // No-script browser form: redirect into the app shell so the login
      // lands on the conversation UI. API (JSON) clients keep the JSON
      // response below; the session cookie is already set above.
      return c.redirect("/", 303);
    }
    return c.json({ ok: true }, 200);
  });

  app.post("/api/remote/logout", async (c) => {
    if (remote === null || remoteStore === null) {
      return apiError(c, 404, "not_found", "resource not found");
    }
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    const token = remoteTokenFromCookieHeader(c.req.header("cookie"));
    if (token !== null) {
      try {
        remoteStore.revoke(hashRemoteToken(token));
      } catch {
        // Best effort: the cookie is cleared regardless.
      }
    }
    logger.info("http.remote.logout", { status: 200 });
    c.header("Set-Cookie", remoteSessionClearCookie());
    c.header("cache-control", "no-store");
    return c.json({ ok: true }, 200);
  });
}
