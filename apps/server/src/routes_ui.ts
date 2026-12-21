import type { Context, Hono } from "hono";
import { isDiaryDay } from "./diary_store.js";
import {
  apiError,
  FEATURE_UI_PATHS,
  strictQuery,
  validationError,
} from "./http_helpers.js";
import type { AppRouteContext } from "./routes_context.js";
import { renderRemoteLogin, renderSvelteShell, STRICT_CSP } from "./ui/page.js";

export function registerUiRoutes(app: Hono, ctx: AppRouteContext): void {
  const { assets, remote, hasSession } = ctx;
  /* ---------------- M3 conversation UI + SSE (§16) ---------------- */
  // SSR shell (Hono JSX, §16.1) with the strict CSP (§16.7 exact). The shell
  // references only the self-hosted Svelte bundle; no inline scripts.

  app.get("/", (c) => {
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    c.header("Content-Security-Policy", STRICT_CSP);
    c.header("cache-control", "no-store");
    // Slice (b): an unauthenticated browser in remote mode gets the
    // minimal script-free login form (plain HTML form, no script, no
    // external assets; only the shared self-hosted stylesheet for the
    // slice (c) smartphone rules) instead of the app shell. Disabled
    // remote always serves the shell as before.
    if (remote !== null && !hasSession(c)) {
      return c.html(renderRemoteLogin().toString(), 200);
    }
    // PR-1 cutover: the Svelte chat shell is the default route.
    return c.html(renderSvelteShell().toString(), 200);
  });

  // PR-5 feature pages: same Svelte shell/auth as `/`. The client mounts the
  // matching surface from the route; unknown paths still 404 (no catch-all).
  // Trailing-slash variants (`/memory/`) are registered too: identical
  // handler + auth so refresh/deep-link with a trailing slash works.
  const featureShellHandler = (c: Context): Response => {
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    c.header("Content-Security-Policy", STRICT_CSP);
    c.header("cache-control", "no-store");
    if (remote !== null && !hasSession(c)) {
      return c.html(renderRemoteLogin().toString(), 200);
    }
    return c.html(renderSvelteShell().toString(), 200);
  };
  for (const path of FEATURE_UI_PATHS) {
    app.get(path, featureShellHandler);
    app.get(`${path}/`, featureShellHandler);
  }
  // Diary day page: only a real YYYY-MM-DD serves the shell; junk stays 404.
  const diaryDayShellHandler = (c: Context): Response =>
    isDiaryDay(c.req.param("day") ?? "")
      ? featureShellHandler(c)
      : apiError(c, 404, "not_found", "resource not found");
  app.get("/diary/:day", diaryDayShellHandler);
  app.get("/diary/:day/", diaryDayShellHandler);

  app.get("/assets/svelte-app.js", (c) => {
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    if (assets.svelteJs === undefined) {
      return apiError(c, 404, "not_found", "resource not found");
    }
    c.header("content-type", "text/javascript; charset=utf-8");
    c.header("cache-control", "no-cache");
    return c.body(assets.svelteJs, 200);
  });

  app.get("/assets/svelte-app.css", (c) => {
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    if (assets.svelteCss === undefined) {
      return apiError(c, 404, "not_found", "resource not found");
    }
    c.header("content-type", "text/css; charset=utf-8");
    c.header("cache-control", "no-cache");
    return c.body(assets.svelteCss, 200);
  });

  // The shared stylesheet (used by the remote login form) is a fixed name,
  // so it MUST be registered before the dynamic
  // `/assets/:chunk` route below — otherwise the param route shadows it and
  // fails its `svelte-app-*.js` name check with a 404.
  app.get("/assets/client.css", (c) => {
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    if (assets.clientCss === undefined) {
      return apiError(c, 404, "not_found", "resource not found");
    }
    c.header("content-type", "text/css; charset=utf-8");
    c.header("cache-control", "no-cache");
    return c.body(assets.clientCss, 200);
  });

  // PR-5 dynamic route chunks (e.g. svelte-app-FeaturePage.js). Only the
  // fixed self-hosted names loaded from dist/svelte are served; anything
  // else stays 404 (no catch-all static server).
  app.get("/assets/:chunk", (c) => {
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    // Hono path params match a whole segment, so the fixed-name check happens
    // here: only the exact bundle names loaded from dist/svelte are served.
    const name = c.req.param("chunk");
    if (!/^svelte-app-.+\.js$/.test(name)) {
      return apiError(c, 404, "not_found", "resource not found");
    }
    const chunk = assets.svelteChunks?.[name];
    if (chunk === undefined) {
      return apiError(c, 404, "not_found", "resource not found");
    }
    c.header("content-type", "text/javascript; charset=utf-8");
    c.header("cache-control", "no-cache");
    return c.body(chunk, 200);
  });
}
