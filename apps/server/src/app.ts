// M0 Hono composition root (plan §3, §9 blockers 4+7, §11-§12, §16.7, §19.5).
//
// The kernel stays HTTP-unaware: this module owns route assembly, security
// middleware, domain-error mapping, and the draining admission gate. All
// domain work (including idempotent persistence/replay of accepted 2xx
// only) is delegated to the kernel repository; cancel goes through the
// engine so the DB transition commits before any abort.

import type {
  AgoraStore,
  KernelRepository,
  LearningStore,
  MainPersonaStore,
  PersonaChatStore,
} from "@companion/kernel";
import type { Context } from "hono";
import { Hono } from "hono";
import type { ServerConfig } from "./config.js";
import { ServerConfigError } from "./config.js";
import type { DayActivityStore } from "./day_activity.js";
import type { DiaryStore } from "./diary_store.js";
import {
  apiError,
  checkHost,
  checkMutationSecurity,
  checkReadSecurity,
  hasValidRemoteSession,
  isFeatureUiPath,
  isMutationMethod,
  mapDomainError,
  remoteConfigOf,
  remoteUnauthenticated,
} from "./http_helpers.js";
import { createStdServerLogger, type ServerLogger } from "./logger.js";
import {
  createMonitorSampler,
  createWebSearchHealth,
  type MonitorSampler,
} from "./monitor.js";
import type { PersonaChatService } from "./persona_chat_service.js";
import type { ProviderKeyStore } from "./provider_keys.js";
import type {
  RemoteLoginRateLimiter,
  RemoteSessionStore,
} from "./remote_session.js";
import { registerAutodispatchRoutes } from "./routes_autodispatch.js";
import { registerAutonomyRoutes } from "./routes_autonomy.js";
import { registerCharacterRoutes } from "./routes_character.js";
import type { AppRouteContext } from "./routes_context.js";
import { registerHealthAuthRoutes } from "./routes_health_auth.js";
import { registerMemoryRoutes } from "./routes_memory.js";
import { registerPersonaRoutes } from "./routes_persona.js";
import { registerReferencesRoutes } from "./routes_references.js";
import { registerRunEventStream } from "./routes_run_stream.js";
import { registerSessionsRoutes } from "./routes_sessions.js";
import { registerShadowNotificationRoutes } from "./routes_shadow_notifications.js";
import { registerTrialRoutes } from "./routes_trial.js";
import { registerUiRoutes } from "./routes_ui.js";
import { registerVoiceRoutes } from "./routes_voice.js";
import type { SessionPresence } from "./session_presence.js";
import type { RunDeltaSource } from "./sse.js";

export {
  DRAIN_RETRY_AFTER_SECONDS,
  hostNameOfHeader,
  MAX_BODY_BYTES,
  MAX_LOGIN_FORM_BYTES,
} from "./http_helpers.js";

/** Minimal engine surface the routes need (RunEngine satisfies this). */
export interface EnginePort {
  cancel(sessionId: string, runId: string): { status: string };
  shutdown(options?: {
    drainMs?: number;
  }): Promise<{ abandoned: number; cancelled: number }>;
}

/**
 * Read-only graph projection returned by MemoryHttpPort. Mirrors the
 * contracts response but keeps arrays readonly (the service's result shape).
 */
export interface MemoryGraphHttpResult {
  readonly searchId: string;
  readonly version: string;
  readonly scope: "global" | "local";
  readonly center: string | null;
  readonly nodes: ReadonlyArray<{
    readonly handle: string;
    readonly label: string;
    readonly status: "active" | "retired";
    readonly kind: string;
    readonly topics?: readonly string[] | undefined;
    readonly createdAt?: string | undefined;
  }>;
  readonly edges: ReadonlyArray<{
    readonly from: string;
    readonly to: string;
    readonly kind: "related" | "consolidation" | "similar";
  }>;
  readonly truncated: boolean;
}

/**
 * Minimal server-owned memory management surface the HTTP routes need.
 * Satisfied by the Companion memory service when COMPANION_MEMORY_JSON
 * is set; null keeps the existing memory-disabled behavior (404).
 */
export interface MemoryHttpPort {
  searchMemories(input: {
    sessionId: string;
    /** Null for a run-less (view-only) search in a session with no Run. */
    runId: string | null;
    query: string;
    limit?: number;
    signal?: AbortSignal;
  }): Promise<{
    searchId: string;
    hits: readonly {
      handle: string;
      snippet: string;
      status: "active" | "retired";
      createdAt?: string;
    }[];
  }>;
  /** Read-only content counts for the configured scope (cached server-side). */
  getMemoryStats(): Promise<{
    byKind: {
      user_fact: number;
      model_inference: number;
      summary: number;
      correction: number;
    };
    byStatus: {
      active: number;
      retired: number;
      superseded: number;
      archived: number;
    };
    importance?: {
      scored: number;
      unscored: number;
      buckets: readonly { lt: number; count: number }[];
    };
    computedAt: number;
    truncated: boolean;
  }>;
  getMemoryDetail(input: {
    sessionId: string;
    searchId: string;
    handle: string;
  }): Promise<{
    snapshot: {
      searchId: string;
      handle: string;
      snippet: string;
      status: "active" | "retired";
    };
    current: {
      body: string;
      kind: string;
      status: string;
      revision: number;
      source: string;
      observedAt: string;
      createdAt: string;
      evidence?: string | null;
    };
    stale: boolean;
  }>;
  /** Global linked-memory graph projection (read-only; never heats). */
  getMemoryGraphGlobal(
    sessionId: string,
    input: {
      includeRetired?: boolean;
      /** Null for a run-less read-only browse (snapshot stays session-scoped). */
      runId: string | null;
      signal?: AbortSignal;
    },
  ): Promise<MemoryGraphHttpResult>;
  /** Local (centre+hops) linked-memory graph projection (read-only). */
  getMemoryGraphLocal(
    sessionId: string,
    input: {
      searchId: string;
      handle: string;
      depth?: 1 | 2;
      runId: string | null;
      signal?: AbortSignal;
    },
  ): Promise<MemoryGraphHttpResult>;
  /** Read-only session episode summaries (no raw record/event ids). */
  getMemoryEpisodes(input: { limit?: number; cursor?: string }): Promise<{
    items: ReadonlyArray<{
      episodeKey: string;
      startAt: string;
      endAt: string;
      eventCount: number;
      summarySnippet: string;
      summaryTruncated: boolean;
      stale: boolean;
    }>;
    nextCursor: string | null;
  }>;
  /** Read-only bounded window summaries for one session episode. */
  getMemoryEpisodeWindows(input: {
    episodeKey: string;
    limit?: number;
    cursor?: string;
  }): Promise<{
    items: ReadonlyArray<{
      spanStart: number;
      spanEnd: number;
      snippet: string;
      truncated: boolean;
    }>;
    nextCursor: string | null;
  }>;
  stageMemoryMutation(input: {
    sessionId: string;
    runId: string;
    kind: "record.correct" | "record.retire" | "record.reactivate";
    searchId: string;
    handle?: string;
    correctionBody?: string;
    idempotencyKey: string;
    signal?: AbortSignal;
    trustedSelection?: boolean;
  }): Promise<
    | {
        ok: true;
        operationId: string;
        status: "pending" | "acked" | "failed";
        deduplicated: boolean;
      }
    | {
        ok: false;
        code:
          | "needs_clarification"
          | "target_not_found"
          | "state_conflict"
          | "validation_error"
          | "service_unavailable"
          | "idempotency_conflict";
        candidates?: readonly {
          handle: string;
          snippet: string;
          status: "active" | "retired";
        }[];
      }
  >;
  getMemoryOperation(
    sessionId: string,
    operationId: string,
  ): {
    operationId: string;
    kind: "record.correct" | "record.retire" | "record.reactivate";
    recordRevision: number | null;
    status: "pending" | "acked" | "failed";
  } | null;
  getMemoryRecallExposure(input: {
    sessionId: string;
    runId: string;
    citation: string;
  }): {
    runId: string;
    citation: string;
    snippet: string;
    revision: number | null;
    kind: "user_fact" | "model_inference" | "summary" | "correction" | null;
  } | null;
  hashDrainingReplay(input: {
    kind: "record.correct" | "record.retire" | "record.reactivate";
    sessionId: string;
    searchId: string;
    handle?: string;
    correctionBody?: string;
  }): { requestHash: string; recordId: string } | null;
}

/**
 * Slice (b) password verifier (server-owned). Production verifies against
 * the scrypt record in the remote config `passwordFile` (re-read per
 * attempt so rotation needs no restart); tests inject a stub. The
 * password itself never crosses this boundary except as the login
 * attempt argument (never logged, never persisted).
 */
export interface RemotePasswordVerifier {
  verify(password: string): boolean;
}

export interface CreateAppDeps {
  config: ServerConfig;
  repo: KernelRepository;
  engine: EnginePort;
  logger?: ServerLogger;
  now?: () => number;
  /**
   * M3 static UI assets (plan §16.1, §16.7) + PR-1 Svelte chat bundle.
   * Populated by bootstrap from `dist/assets` (shared stylesheet) and
   * `dist/svelte` (Vite bundle); tests inject inline. Missing entries
   * serve 404 while the shells keep working.
   */
  assets?: {
    clientCss?: string;
    svelteJs?: string;
    svelteCss?: string;
    svelteChunks?: Record<string, string>;
  };
  /**
   * PR-2 ephemeral model deltas (SSE-only broadcast, never persisted).
   * When present, the run SSE stream multiplexes live `model.reasoning.
   * delta` / `answer.draft.delta` / `model.usage` chunks alongside durable
   * events; absent (default) preserves the exact durable-only stream. The
   * JSON fallback poller reads durable rows only and always ignores deltas.
   */
  modelDeltas?: RunDeltaSource;
  /**
   * C21: true only when the M5 triple gate is open (config opt-in +
   * writeEnabled + a dedicated trusted write binding on the active Calendar
   * instance). While false, decision READS still list existing proposal
   * state, but APPROVE is refused before any state change, so a disabled
   * configuration can never stage or queue an external action. Default
   * false (fail closed).
   */
  actionsEnabled?: boolean;
  /**
   * M6: true only when the explicit create gate is open (config opt-in +
   * writeEnabled + createEnabled + a dedicated trusted create binding on
   * the active Calendar instance). APPROVE admits per proposal tool BEFORE
   * any repository mutation: `calendar.create` rows require this flag,
   * `calendar.reschedule` rows require actionsEnabled; the disabled tool
   * is refused with fixed 409 `action_execution_disabled`. Default false
   * (fail closed).
   */
  createEnabled?: boolean;
  /**
   * Explicit memory management service (server-owned). Null (default)
   * preserves the existing memory-disabled behavior: every
   * `/memory/*` route answers 404 without touching the repository.
   */
  memory?: MemoryHttpPort;
  /**
   * Companion diary store. Null/absent keeps GET /api/diary at a fixed 404;
   * bootstrap supplies it unconditionally so reads work even when
   * spontaneous speech is disabled.
   */
  diary?: DiaryStore | null;
  /**
   * Day-activity store for GET /api/character/today. Null/absent keeps the
   * route at a fixed 404; bootstrap supplies it unconditionally.
   */
  dayActivity?: DayActivityStore | null;
  /** In-memory viewed-session registry for spontaneous speech targeting. */
  sessionPresence?: SessionPresence;
  /**
   * Narrow human-STOP hook for auto-dispatch intake (server-owned). Called
   * after the committed policy revocations so the service aborts only its
   * OWN in-flight planner/gateway work. Absent (default) keeps the route
   * revocation-only and never touches any process.
   */
  autodispatchForeground?: () => void;
  /**
   * Opt-in AGORA store (same durable private store the operator CLI and
   * model tools use). Null/absent keeps every `/agora/*` review route at a
   * fixed 404 and touches no credential. The API can read/list this exact
   * session's proposals, approve/reject by exact payload hash, and send ONE
   * already-approved proposal through the existing host-side primitive.
   * There is deliberately no proposal-create/register route here.
   */
  agora?: AgoraStore | null;
  /**
   * AV shadow worker wake hook (server-owned). Called synchronously AFTER a
   * committed autonomy mutation / control change / explicit shadow request
   * so meaningful new state re-drives the worker. Never throws back into
   * the committed command (the app guards every call); absent (default)
   * keeps the existing no-worker behavior.
   */
  shadowWake?: () => void;
  /**
   * AV shadow worker control hook (server-owned). Called synchronously
   * AFTER a committed control change (pause OR resume, INCLUDING a
   * replayed old resume): the worker reads the ACTUAL current control
   * state and aborts its OWN in-flight call immediately when paused, so a
   * pure STOP aborts model/recall work even with no foreground chat. Never
   * throws back into the committed command (guarded like `shadowWake`);
   * absent (default) keeps wake-only behavior.
   */
  shadowControlChanged?: () => void;
  /**
   * Slice (b) remote session wiring. ALL THREE are REQUIRED when the
   * remote config is enabled (createApp throws fail-closed otherwise) and
   * all are IGNORED when remote mode is disabled (zero behavior change).
   * `remoteStore` persists only SHA-256 token hashes (never tokens);
   * `remotePassword` verifies login attempts in constant time;
   * `remoteLoginLimiter` persists the global failure counter/lockout
   * (migration 0024) so restarts cannot clear a brute-force lockout.
   */
  remoteStore?: RemoteSessionStore;
  remotePassword?: RemotePasswordVerifier;
  remoteLoginLimiter?: RemoteLoginRateLimiter;
  /**
   * Host telemetry sampler (lazy, idle-stopping). Bootstrap owns one and
   * stops it on shutdown; tests may inject a degraded sampler. Absent means
   * a lazily-created default using the repository clock.
   */
  monitor?: MonitorSampler;
  /**
   * Read-only conversation-learning proposal store (the same private store
   * the learning service and operator CLI use). Null/absent keeps both the
   * learning proposal browser read and the activity section's proposal list
   * at a fixed 404; no route can approve/reject here.
   */
  learningStore?: LearningStore | null;
  /**
   * Persona chat (hosted providers). Absent keeps every `/api/personas*` and
   * `/api/chats*` route at a fixed 404. Bootstrap always supplies it; keys
   * only decide whether a provider is `available`.
   */
  personaChat?: { store: PersonaChatStore; service: PersonaChatService };
  /** Main-conversation persona editor; absent keeps both routes 404. */
  mainPersona?: MainPersonaStore;
  /** Settings-page key store; routes register only with `personaChat` too. */
  providerKeys?: ProviderKeyStore;
}

export interface ServerControls {
  readonly draining: boolean;
  markDraining(): void;
  /**
   * Register ONE admitted browser AGORA send handler. Returns an idempotent
   * completion hook the handler MUST call in `finally`. Bootstrap awaits all
   * admitted sends before closing the AGORA store (no post-close finishSend).
   */
  beginAgoraSend(): () => void;
  /** Refuse new AGORA browser sends, then await every admitted one. */
  drainAgoraSends(): Promise<void>;
  /**
   * Register ONE started adoption attempt. Returns an idempotent completion
   * hook the handler MUST call in `finally`. Bootstrap awaits all started
   * attempts before closing the kernel DB (no post-close finishTrialAdoption).
   */
  beginTrialAdoption(): () => void;
  /** Refuse new adoption attempts, then await every started one. */
  drainTrialAdoptions(): Promise<void>;
}

export interface CreatedServerApp {
  app: Hono;
  controls: ServerControls;
}

export function createApp(deps: CreateAppDeps): CreatedServerApp {
  const { config, repo, engine } = deps;
  const actionsEnabled = deps.actionsEnabled === true;
  const createEnabled = deps.createEnabled === true;
  const memory = deps.memory ?? null;
  const diary = deps.diary ?? null;
  const dayActivity = deps.dayActivity ?? null;
  const learningStore = deps.learningStore ?? null;
  const personaChat = deps.personaChat;
  const providerKeys = deps.providerKeys ?? null;
  const mainPersona = deps.mainPersona;
  const autodispatchForeground = deps.autodispatchForeground;
  const agora = deps.agora ?? null;
  const shadowWake = deps.shadowWake;
  const shadowControlChanged = deps.shadowControlChanged;
  const logger = deps.logger ?? createStdServerLogger(config.logLevel);
  const now = deps.now ?? Date.now;
  const assets = deps.assets ?? {};
  // Lazy: constructing the sampler starts no timer and runs no child process.
  const monitor = deps.monitor ?? createMonitorSampler({ now });
  // Cached (10s) fixed-vocabulary SearXNG health; never exposes upstream URLs.
  const webSearchHealth = createWebSearchHealth(config.webSearch, { now });
  /**
   * Slice (b) remote session wiring. Fail closed at composition time:
   * an enabled remote config without BOTH the token-hash store and the
   * password verifier refuses to compose (bootstrap supplies both from
   * the password file + migrated DB). Disabled remote ignores both.
   */
  const remote = remoteConfigOf(config);
  const remoteStore = deps.remoteStore ?? null;
  const remotePassword = deps.remotePassword ?? null;
  const loginLimiter = deps.remoteLoginLimiter ?? null;
  if (
    remote !== null &&
    (remoteStore === null || remotePassword === null || loginLimiter === null)
  ) {
    throw new ServerConfigError("remote mode requires session wiring");
  }
  // Global login failure counter with lockout (design §3). Deliberately
  // NOT keyed by IP: every proxied request arrives from 127.0.0.1, so an
  // IP key would either lock the single operator out behind any failure
  // or never trigger. The injected limiter is SQLite-backed (migration
  // 0024), so the counter/lockout survives a process restart.
  const hasSession = (c: Context): boolean => {
    if (remote === null || remoteStore === null) {
      return false;
    }
    return hasValidRemoteSession(c, config, remoteStore, now);
  };
  let draining = false;
  // Browser-initiated AGORA sends are direct HTTP handlers (not engine runs),
  // so the engine drain never awaits them. Track admitted handlers here and
  // drain them explicitly BEFORE the AGORA SQLite store closes on shutdown.
  const inFlightAgoraSends = new Set<Promise<void>>();
  let admitAgoraSends = true;
  // Trial adoption handlers are direct HTTP handlers too: they finish the
  // adoption row after the push/PR, so the DB must stay open until they end.
  const inFlightTrialAdoptions = new Set<Promise<void>>();
  let admitTrialAdoptions = true;
  const controls: ServerControls = {
    get draining() {
      return draining;
    },
    markDraining: () => {
      draining = true;
    },
    beginAgoraSend: () => {
      if (!admitAgoraSends) {
        // Drain already began; the handler's own `draining` check rejects
        // the request. Nothing to track for this unreachable race.
        return () => undefined;
      }
      let resolveDone!: () => void;
      const done = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      inFlightAgoraSends.add(done);
      return () => {
        if (inFlightAgoraSends.delete(done)) resolveDone();
      };
    },
    drainAgoraSends: async () => {
      admitAgoraSends = false;
      while (inFlightAgoraSends.size > 0) {
        await Promise.all([...inFlightAgoraSends]);
      }
    },
    beginTrialAdoption: () => {
      if (!admitTrialAdoptions) {
        // Drain already began; the route's `draining` check rejects the
        // request. Nothing to track for this unreachable race.
        return () => undefined;
      }
      let resolveDone!: () => void;
      const done = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      inFlightTrialAdoptions.add(done);
      return () => {
        if (inFlightTrialAdoptions.delete(done)) resolveDone();
      };
    },
    drainTrialAdoptions: async () => {
      admitTrialAdoptions = false;
      while (inFlightTrialAdoptions.size > 0) {
        await Promise.all([...inFlightTrialAdoptions]);
      }
    },
  };
  /**
   * Wake the shadow worker after a COMMITTED state change. Synchronous and
   * throw-guarded: a wake failure can never unwind a committed user command
   * (or a committed control/explicit-request write).
   */
  const wakeShadow = (): void => {
    try {
      shadowWake?.();
    } catch {
      // Best effort: the mutation already committed.
    }
  };
  /**
   * Notify the shadow worker of a COMMITTED control change. Synchronous
   * and throw-guarded like `wakeShadow`: the worker reads the ACTUAL
   * current control state (never a stored replay reply) and aborts its OWN
   * in-flight call when paused, so a pure STOP aborts model/recall work
   * with no foreground chat involved.
   */
  const notifyShadowControl = (): void => {
    try {
      shadowControlChanged?.();
    } catch {
      // Best effort: the control change already committed.
    }
  };

  const ctx: AppRouteContext = {
    config,
    repo,
    engine,
    logger,
    now,
    actionsEnabled,
    createEnabled,
    memory,
    diary,
    dayActivity,
    learningStore,
    personaChat,
    providerKeys,
    mainPersona,
    autodispatchForeground,
    agora,
    assets,
    modelDeltas: deps.modelDeltas,
    remote,
    remoteStore,
    remotePassword,
    loginLimiter,
    monitor,
    webSearchHealth,
    sessionPresence: deps.sessionPresence,
    controls,
    isDraining: () => draining,
    hasSession,
    wakeShadow,
    notifyShadowControl,
  };

  const app = new Hono();

  // Strict Host validation for every route (health included).
  app.use(async (c, next) => {
    const rejected = checkHost(c, config);
    if (rejected !== null) {
      return rejected;
    }
    await next();
  });

  // Mutation security for every mutation route; slice (a) read-path
  // security additionally covers GET/HEAD API routes (SSE included) when
  // remote mode is enabled. Disabled remote leaves reads untouched.
  // Slice (b): the login route is exempt here and enforces its own
  // Origin + content-type gate (it must also accept the no-asset HTML
  // login form's urlencoded POST, which the JSON-only gate would refuse).
  app.use(async (c, next) => {
    if (isMutationMethod(c.req.method)) {
      if (
        !(
          remote !== null &&
          c.req.method === "POST" &&
          c.req.path === "/api/remote/login"
        )
      ) {
        const rejected = checkMutationSecurity(c, config);
        if (rejected !== null) {
          return rejected;
        }
      }
    } else if (
      (c.req.method === "GET" || c.req.method === "HEAD") &&
      c.req.path.startsWith("/api/")
    ) {
      const rejected = checkReadSecurity(c, config);
      if (rejected !== null) {
        return rejected;
      }
    }
    await next();
  });

  // Slice (b) session enforcement. Disabled remote: no-op (every route
  // behaves exactly as before). Enabled remote: EVERY API route and the
  // SSE handshake requires a valid session (401 JSON, including SSE —
  // the EventSource handshake carries the HttpOnly cookie automatically).
  // `/health/live` stays unauthenticated (process liveness only);
  // `/health/ready` requires a session (it reflects internal state).
  // The login/logout endpoints, the UI shell path, and the login
  // stylesheet stay reachable so an unauthenticated browser can render
  // the login form styled. Every other asset stays behind the session.
  app.use(async (c, next) => {
    if (remote === null) {
      await next();
      return;
    }
    const path = c.req.path;
    const method = c.req.method;
    if (method === "GET" && path === "/health/live") {
      await next();
      return;
    }
    if (path === "/api/remote/login" || path === "/api/remote/logout") {
      await next();
      return;
    }
    if (
      (method === "GET" || method === "HEAD") &&
      (path === "/" || isFeatureUiPath(path))
    ) {
      await next();
      return;
    }
    if (
      (method === "GET" || method === "HEAD") &&
      (path === "/assets/client.css" ||
        path === "/assets/svelte-app.css" ||
        path === "/assets/svelte-app.js" ||
        /^\/assets\/svelte-app-.+\.js$/.test(path))
    ) {
      await next();
      return;
    }
    if (!hasSession(c)) {
      return remoteUnauthenticated(c);
    }
    await next();
  });

  registerVoiceRoutes(app, ctx);

  app.onError((error, c) => mapDomainError(c, error));

  app.notFound((c) => apiError(c, 404, "not_found", "resource not found"));

  registerHealthAuthRoutes(app, ctx);
  registerSessionsRoutes(app, ctx);
  registerUiRoutes(app, ctx);
  registerRunEventStream(app, ctx);
  registerMemoryRoutes(app, ctx);
  registerReferencesRoutes(app, ctx);
  registerAutonomyRoutes(app, ctx);
  registerCharacterRoutes(app, ctx);
  registerTrialRoutes(app, ctx);
  registerShadowNotificationRoutes(app, ctx);
  registerAutodispatchRoutes(app, ctx);
  registerPersonaRoutes(app, ctx);

  return { app, controls };
}
