import { readFileSync } from "node:fs";
import type { Hono } from "hono";
import {
  avatarConfig,
  resolveAvatarBrotli,
  resolveAvatarFile,
} from "./avatar_files.js";
import {
  apiError,
  mapDomainError,
  strictQuery,
  validationError,
} from "./http_helpers.js";
import type { AppRouteContext } from "./routes_context.js";

export function registerCharacterRoutes(app: Hono, ctx: AppRouteContext): void {
  const { config, repo, logger, now, dayActivity, monitor, webSearchHealth } =
    ctx;
  /* ---------------- system monitor (read-only host telemetry) ------- */
  // Latest 20 model calls across runs + 24h totals + active run counts.
  // Hardware is sampled lazily by `monitor` (2s cadence, 60-sample ring,
  // idle auto-stop). The payload is scalar-only: no upstream URLs, raw
  // errors, response bodies, prompts, or model output can cross this route.
  /* ---------------- character avatar (local VRM file) ---------------- */
  // The user's model lives outside the repository; the server serves exactly
  // that one directory. Both routes require the normal session gate.
  app.get("/api/character/config", (c) => {
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    return c.json({ version: 1, avatar: avatarConfig(config.avatarDir) }, 200);
  });

  // Today's companion messages / tasks / actions for the character card; the
  // store clips text and never throws, so the route only picks the local day.
  app.get("/api/character/today", (c) => {
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    if (dayActivity === null) {
      return c.json(
        {
          error: {
            code: "character_today_unavailable",
            message: "day activity is disabled",
          },
        },
        404,
      );
    }
    const formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: config.timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    const localDayOf = (at: number): string => {
      const parts = formatter.formatToParts(new Date(at));
      const get = (type: string): string =>
        parts.find((p) => p.type === type)?.value ?? "";
      return `${get("year")}-${get("month")}-${get("day")}`;
    };
    const day = localDayOf(now());
    const { companionMessages, tasks, actions } = dayActivity.read(
      day,
      localDayOf,
    );
    return c.json({ day, companionMessages, tasks, actions }, 200);
  });

  app.get("/avatar/:file", (c) => {
    const name = c.req.param("file");
    const file = resolveAvatarFile(config.avatarDir, name);
    if (file === null) {
      return apiError(c, 404, "not_found", "resource not found");
    }
    // Pre-compressed model files (`<name>.br`) are served when the client
    // accepts brotli; the 17MB FBX shrinks to ~10.6MB on the wire.
    const acceptsBrotli = (c.req.header("accept-encoding") ?? "").includes(
      "br",
    );
    const brotli = acceptsBrotli
      ? resolveAvatarBrotli(config.avatarDir, name)
      : null;
    let body: Uint8Array<ArrayBuffer>;
    try {
      body = new Uint8Array(readFileSync(brotli ?? file.path));
    } catch {
      return apiError(c, 404, "not_found", "resource not found");
    }
    const headers: Record<string, string> = {
      "content-type": file.contentType,
      // The URL carries `?v=<mtime>`, so a week of immutable caching is safe.
      "cache-control": "private, max-age=604800, immutable",
    };
    if (brotli !== null) {
      headers["content-encoding"] = "br";
      headers.vary = "accept-encoding";
    }
    return c.newResponse(body, 200, headers);
  });

  app.get("/api/monitor", async (c) => {
    const started = now();
    if (!strictQuery(c, []).ok) {
      return validationError(c);
    }
    try {
      const at = now();
      const [snapshot, webSearch] = await Promise.all([
        monitor.read(),
        webSearchHealth.check(),
      ]);
      const since = at - 24 * 60 * 60 * 1000;
      const recent = repo.listRecentModelCalls(20);
      const totals = repo.getModelCallTotals(since);
      const counts = repo.countRunsByStatus();
      const [lastCall] = recent;
      // cancel_requested is still an active run until settled.
      const runningRuns = counts.running + counts.cancelRequested;
      const queuedRuns = counts.queued;
      const state =
        runningRuns > 0 ? "generating" : queuedRuns > 0 ? "queued" : "idle";
      const requests = recent.map((call) => {
        const inputTokens = call.usage?.inputTokens ?? null;
        const outputTokens = call.usage?.outputTokens ?? null;
        // Includes prefill: whole-call duration, so this is a lower bound.
        const outputTokS =
          outputTokens !== null && outputTokens > 0 && call.durationMs > 0
            ? outputTokens / (call.durationMs / 1000)
            : null;
        return {
          at: call.createdAt,
          runId: call.runId,
          step: call.step,
          model: call.model,
          outcome: call.outcome,
          errorCode: call.errorCode,
          durationMs: call.durationMs,
          inputTokens,
          outputTokens,
          outputTokS,
        };
      });
      c.header("cache-control", "no-store");
      logger.info("http.monitor", {
        status: 200,
        durationMs: Math.max(now() - started, 0),
      });
      return c.json(
        {
          version: 1,
          time: at,
          live: { state, runningRuns, queuedRuns },
          services: {
            model: {
              configured: config.model !== null,
              model: config.model?.model ?? null,
              lastOutcome: lastCall?.outcome ?? null,
              lastAt: lastCall?.createdAt ?? null,
            },
            webSearch: { status: webSearch },
          },
          requests,
          totals,
          hardware: snapshot.hardware,
          history: snapshot.history,
        },
        200,
      );
    } catch (error) {
      return mapDomainError(c, error);
    }
  });
}
