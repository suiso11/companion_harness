// Server bootstrap: exact startup order + graceful shutdown.
//
// Startup order (§9 blocker 7.8, §19.4):
//   config -> single DB/PRAGMA/version -> pre-migration backup +
//   quick_check/migrate -> RunEngine recovery/start -> listen.
// Recovery completes before the scheduler or HTTP accept anything.
//
// C14 Calendar/MCP composition: the strict opt-in
// COMPANION_CALENDAR_JSON config hint, TOGETHER with host-trusted
// read-only binding definitions injected as options (never env/config),
// makes the server OWN one MCP connector + one Calendar adapter:
// exact metadata-only instance registration before any connection,
// lazy (never startup-blocking) connect, bounded outer shutdown bound.
// Disabled (no config) and unavailable (dead upstream) never block
// server start; Calendar is usable without any Markdown root.
//
// Graceful shutdown (§11.5, §19.4): mark draining (ready 503 / live 200,
// new message/retry rejected with Retry-After and no idempotency
// persistence), engine 10s drain, DB close, listener close last.
//
// Symlink TOCTOU note: better-sqlite3 opens by filesystem path with no
// portable O_NOFOLLOW/no-follow open option, so a symlink swap between the
// pre-open check and open() cannot be fully eliminated on this stack. The
// bootstrap narrows the window with an immediate post-open recheck of the
// configured DB path (fail closed) before any migration writes.

import { chmodSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createCalendarConnector,
  createCreateWritePort,
  createRescheduleWritePort,
  DEFAULT_CALENDAR_ADAPTER_TOOLS,
  isSourceEtagBasis,
} from "@companion/connector-calendar";
import { createMarkdownConnector } from "@companion/connector-markdown";
import {
  assertStdioEnvClosed,
  type McpBindingDefinition,
  McpConnector,
  type McpConnectorConfig,
  startupEnvTransportFactory,
  type TransportFactory,
} from "@companion/connector-mcp";
import type { KernelRepository } from "@companion/kernel";
import {
  type ActionCreateReadPort,
  type ActionProposalStager,
  type AgentModelDelta,
  type AgentVoiceLayer,
  type AgoraStore,
  type AgoraTransport,
  applyAutonomyRestartFence,
  BUNDLED_SCHEMA_VERSION,
  CalendarActionWriteCapabilitySchema,
  type CalendarActionWritePort,
  type CalendarConnectorBinding,
  type CalendarConnectorPort,
  CalendarCreateWriteCapabilitySchema,
  type CalendarCreateWritePort,
  type CalendarTargetStore,
  closeKernelDatabase,
  createActionExecutionService,
  createActionStrategy,
  createAgentStrategy,
  createAgoraHttpTransport,
  createAgoraStore,
  createAgoraToolRegistrations,
  createAutonomyReadRegistrations,
  createCalendarActionReadPort,
  createCalendarActionTargetResolver,
  createCalendarCreateProposalRegistration,
  createCalendarRescheduleProposalRegistration,
  createConversationProposalRegistrations,
  createDurableCalendarTargetStore,
  createExecutionRecordStore,
  createHandoffRegistrations,
  createKernelRepository,
  createLearningRegistrations,
  createM1ToolRegistrations,
  createMainPersonaStore,
  createMemorySearchRegistration,
  createMemoryStageRegistrations,
  createPersonaChatStore,
  createReferenceManager,
  createToolBroker,
  createTrialProposalRegistrations,
  createVoiceRenderer,
  createWebSearchRegistration,
  getSchemaVersion,
  type KernelDatabaseHandle,
  loadBundledVoiceProfile,
  type MarkdownConnectorBinding,
  type MemoryManagePort,
  type MemoryManageStageResult,
  migrateKernelDatabase,
  NewerDatabaseError,
  openKernelDatabase,
  quickCheck,
  RunEngine,
  reconcileShadowRestartInTx,
  StrategyRegistry,
  type ToolBroker,
  ToolError,
  type ToolRegistration,
  toCalendarObservation,
  voiceProfileFingerprint,
} from "@companion/kernel";
import {
  type ChatRole,
  createOllamaGateway,
  createOpenAICompatibleGateway,
  type FetchImpl,
  type ModelGateway,
} from "@companion/model-local";
import { serve } from "@hono/node-server";
import { createApp, type EnginePort, type ServerControls } from "./app.js";
import { resolveAutodispatchMaterialization } from "./autodispatch_materializer.js";
import {
  type AutodispatchService,
  createAutodispatchService,
} from "./autodispatch_service.js";
import {
  BACKGROUND_OWNER_AUTOTALK,
  createBackgroundResourceGate,
} from "./background_resource.js";
import {
  assertGoogleReadonlyHintCompatible,
  CALENDAR_PROFILE_ENV,
  GOOGLE_READONLY_CONNECTOR_DISPLAY_NAME,
  getGoogleReadonlyDefinitions,
  parseCalendarProfileName,
} from "./calendarReadonlyProfile.js";
import {
  AGORA_API_KEY_ENV,
  assertDbPathHasNoSymlink,
  type CalendarConfig,
  DEFAULT_LOG_LEVEL,
  loadServerConfig,
  type MemoryConfig,
  type ModelConfig,
  parseAgoraApiKey,
  type ServerConfig,
  ServerConfigError,
} from "./config.js";
import {
  assertCreateWriteAccountCompatible,
  assertCreateWriteHintCompatible,
  assertCreateWriteReadonlyPathVisible,
  buildCreateWriteConnectorConfig,
  CREATE_WRITE_CONNECTOR_ENV,
  CREATE_WRITE_PROFILE_ENV,
  type CreateWriteConnectorHint,
  getCreateWriteDefinitions,
  parseCreateWriteConnectorHint,
  parseCreateWriteProfileName,
} from "./createWriteProfile.js";
import { createDayActivityStore } from "./day_activity.js";
import { createDiaryStore } from "./diary_store.js";
import {
  createLearningService,
  type LearningService,
} from "./learning_service.js";
import { createStdServerLogger, type ServerLogger } from "./logger.js";
import { createMainAgentChat } from "./main_agent_chat.js";
import {
  measureStoreSize,
  type StatFn,
  shouldWarnStoreSize,
} from "./maintenance.js";
import { createMemoryService, type MemoryService } from "./memory_service.js";
import { ModelDeltaBus } from "./model_deltas.js";
import { createMonitorSampler, type MonitorSampler } from "./monitor.js";
import {
  createNotificationService,
  type NotificationService,
  wrapRepoWithNotifications,
} from "./notification_service.js";
import { createPersonaChatService } from "./persona_chat_service.js";
import {
  createProviderKeyStore,
  PROVIDER_KEYS_FILE_NAME,
} from "./provider_keys.js";
import {
  createReflectService,
  type ReflectService,
} from "./reflect_service.js";
import {
  loadRemotePasswordRecordSync,
  verifyPasswordAgainstRecord,
} from "./remote_password.js";
import {
  createSqliteRemoteLoginRateLimiter,
  createSqliteRemoteSessionStore,
} from "./remote_session.js";
import {
  assertRescheduleWriteAccountCompatible,
  assertRescheduleWriteHintCompatible,
  assertRescheduleWriteReadonlyPathVisible,
  buildRescheduleWriteConnectorConfig,
  getRescheduleWriteDefinitions,
  parseRescheduleWriteConnectorHint,
  parseRescheduleWriteProfileName,
  RESCHEDULE_WRITE_CONNECTOR_ENV,
  RESCHEDULE_WRITE_PROFILE_ENV,
  type RescheduleWriteConnectorHint,
} from "./rescheduleWriteProfile.js";
import { createSessionPresence } from "./session_presence.js";
import { createShadowService, type ShadowService } from "./shadow_service.js";
import {
  createSpontaneousService,
  type SpontaneousService,
} from "./spontaneous_service.js";
import { childFailedStatusForError } from "./supervisor.js";
import { createThoughtStore } from "./thought_store.js";
import { pruneTrialAdoptionWorktrees } from "./trial_adoption.js";
import {
  narrowTrialModelRelayCaps,
  TrialModelRelay,
} from "./trial_model_relay.js";
import { TrialRunner } from "./trial_runner.js";

/** Graceful-drain natural-completion budget (§11.5: max 10s). */
export const SHUTDOWN_DRAIN_MS = 10_000;

/**
 * C14: outer bound for the ONE owned Calendar MCP connector's shutdown wait
 * during server shutdown. The connector already enforces its own bounded
 * stdio cleanup (config shutdownWaitMs + fixed force-kill window); this
 * outer race only guarantees the NORMAL server shutdown path cannot hang on
 * a pathological transport beyond this budget. Purely a backstop, never a
 * truncation of the connector's own guarantees.
 */
export const MCP_SHUTDOWN_BOUND_MS = 10_000;

/**
 * Fixed path-free display name for the single C14 owned Calendar MCP
 * connector instance (`connector_instances.kind = 'calendar'`). No path /
 * separator characters: the kernel displayName rules reject them.
 */
export const CALENDAR_CONNECTOR_DISPLAY_NAME = "calendar-mcp";

export interface StartServerOptions {
  env?: NodeJS.ProcessEnv;
  /** Drain budget override (tests). Defaults to 10s. */
  drainMs?: number;
  logger?: ServerLogger;
  now?: () => number;
  /** Injectable stat for the DB+WAL size warning (tests). */
  stat?: StatFn;
  /** Injectable platform override (tests). Defaults to process.platform. */
  platform?: string;
  /** Injectable chmod for the app-dir mode (tests). Defaults to chmodSync. */
  chmod?: (path: string, mode: number) => void;
  /**
   * Injectable model gateway (tests). `undefined` (default) builds the
   * gateway from `config.model` via {@link createModelGateway}; an explicit
   * `null` disables the agent even when `config.model` is set. Production
   * never passes this field.
   */
  modelGateway?: ModelGateway | null;
  /**
   * Injectable fetch for gateway construction (tests). Only used when
   * `modelGateway` is `undefined` and `config.model` is set. Production
   * never passes this field (global fetch is used).
   */
  modelFetch?: FetchImpl;
  /**
   * Injectable Calendar composition seam (C12). Supplying an
   * already-constructed adapter over a trusted/validated MCP binding wires
   * `calendar.search` plus kind-dispatched `reference.refresh` over the DB's
   * durable private target store. `null`/absent keeps the production registry
   * network-disabled (no Calendar binding). The caller owns the MCP transport
   * and the stored `connector_instances` row for `connectorInstanceId`.
   */
  calendarBinding?: CalendarServerBinding | null;
  /**
   * Tests only: replace the fixed-host AGORA transport. Production never
   * passes this (the kernel `createAgoraHttpTransport` remains the only
   * default), so no arbitrary destination is introduced into the surface.
   */
  agoraTransport?: AgoraTransport;
  /**
   * C14: host-trusted MCP read-only binding definitions for the OWNED
   * Calendar composition. These come ONLY from trusted host code — NEVER
   * from env/config (no category flags as trusted authorization, no
   * provider adoption/profile shipped with this codebase). When
   * `config.calendar` is set, these definitions are REQUIRED (fail closed
   * otherwise) and act as the enable gate on top of the config hint: a
   * binding is compatible only when its configured name has exactly one
   * non-ambiguous definition, category `read`, whose canonical schema hash
   * links to the config hint hash AND the live tools/list hash (the latter
   * enforced internally by the connector). Absent definitions keep the
   * produced registry network-disabled only when Calendar is entirely
   * unconfigured/uninjected; a set config without them is an incomplete
   * opt-in and fails closed BEFORE listen.
   */
  mcpDefinitions?: readonly McpBindingDefinition[];
  /**
   * C14 (tests / fake E2E): injectable MCP transport factory used when
   * constructing the owned Calendar connector. Production never passes this
   * field (the real default stdio/loopback-HTTP factory is used).
   */
  mcpTransportFactory?: TransportFactory;
  /**
   * C14 (tests): outer bound override for the owned connector shutdown
   * wait. Production uses {@link MCP_SHUTDOWN_BOUND_MS}.
   */
  mcpShutdownMs?: number;
  /**
   * M5 (tests / trusted harness): injectable DEDICATED write MCP transport
   * factory used ONLY when the host-owned reschedule write profile
   * (`M5_RESCHEDULE_WRITE_PROFILE`) is selected. Production never passes
   * this field (the real default stdio factory spawns the pinned fork CLI).
   * This is the explicit trusted test seam: fixture transports arrive only
   * through this option, never through production endpoint env bypass.
   */
  writeMcpTransportFactory?: TransportFactory;
  /**
   * M5 (tests only): explicit trusted test-seam wire identity override for
   * the dedicated write connector (e.g. the tracked fixture server name/
   * version). Options-injected only, never env. Production never passes
   * this field (the pinned fork identity always applies).
   */
  writeTestIdentity?: {
    readonly expectedServerName: string;
    readonly version: string;
  };
  /**
   * Trial runner seam (tests): `undefined` (default) constructs the real
   * TrialRunner when trials are enabled and no runner when disabled;
   * an explicit instance (usually a fake) is used as-is and exposed on
   * `StartedServer.trialRunner`. Production never passes this field.
   */
  trialRunner?: TrialRunner | null;
  /**
   * Auto-dispatch intake seam (tests): `undefined` constructs the real
   * service only when COMPANION_AUTODISPATCH_JSON is enabled; `null`
   * disables it. Production never passes this field.
   */
  autodispatch?: AutodispatchService | null;
  /**
   * M6: the DEDICATED trusted create MCP transport
   * factory used ONLY when the host-owned create profile
   * (`M6_CALENDAR_CREATE_PROFILE`) is selected. Production never passes
   * this field. Fixture transports arrive only through this option, never
   * through production endpoint env bypass.
   */
  createMcpTransportFactory?: TransportFactory;
  /**
   * M6 (tests only): explicit trusted test-seam wire identity override for
   * the dedicated create connector. Options-injected only, never env.
   * Production never passes this field.
   */
  createTestIdentity?: {
    readonly expectedServerName: string;
    readonly version: string;
  };
  /**
   * C21: the DEDICATED trusted CalendarActionWritePort seam, injected ONLY by
   * trusted host code — NEVER from env/config, which cannot carry a capability,
   * a category or a connector instance id. It becomes live ONLY when
   * `config.actions.optIn` AND `config.actions.writeEnabled` are both true AND
   * its enabled capability names the EXACT active Calendar instance.
   *
   * There is no other production write binding in this codebase beyond the
   * host-owned write profile (`M5_RESCHEDULE_WRITE_PROFILE`, composed by the
   * server itself with no injection); tests and the C22 fake browser harness
   * inject their own deterministic fake ports here (mutually exclusive with
   * the profile).
   */
  actionWriteBinding?: ActionWriteBinding | null;
  /**
   * M6: the DEDICATED trusted CalendarCreateWritePort seam, injected ONLY by
   * trusted host code — NEVER from env/config. It becomes live ONLY when
   * `config.actions.optIn` AND `config.actions.writeEnabled` AND the
   * explicit `config.actions.createEnabled` are all true AND its enabled
   * capability names the EXACT active Calendar instance AND an active
   * Calendar composition exists. Old reschedule-only compositions (no
   * `createEnabled`, no binding here) never autocreate: without this seam
   * no `calendar.create` registration, strategy seam, or external insert
   * exists. Tests and harnesses inject their own deterministic fake ports
   * here; the env-profile transport (`M6_CALENDAR_CREATE_PROFILE`, fork
   * `google-calendar-create` entrypoint) composes separately once the fork
   * CLI + wire pin land.
   */
  actionCreateBinding?: ActionCreateBinding | null;
}

/**
 * One injected dedicated write binding plus its EXPLICIT lifecycle
 * ownership. A caller-owned port is never shut down by the server: shutdown
 * happens only when `owned === true` and a `shutdown` function is supplied.
 */
export interface ActionWriteBinding {
  /**
   * The exact trusted port (enabled capability, start/end fields only).
   * Mutually exclusive with {@link ActionWriteBinding.derivePort}; exactly one
   * of the two must be supplied.
   */
  readonly port?: CalendarActionWritePort;
  /**
   * C22 seam: derive the trusted port from the EXACT Calendar instance the
   * server itself just registered, so a host that cannot know the stored
   * `connector_instances.id` before `startServer` (the owned-composition
   * case) can still bind hostside without weakening the match rule: the
   * derived port's capability MUST name the id the server registered, and the
   * existing exact-identity check below still fails closed on any mismatch.
   * Invoked ONLY when a Calendar composition is active (owned config OR
   * injected binding) and exactly once.
   */
  readonly derivePort?: (active: {
    readonly connectorInstanceId: string;
    readonly calendarId: string;
    readonly account?: string;
  }) => CalendarActionWritePort;
  /** Optional close hook; used only together with `owned === true`. */
  readonly shutdown?: () => Promise<void>;
  /**
   * Explicit ownership transfer to the server. Default FALSE: the caller
   * keeps ownership and the server never closes this port. Extra
   * caller-owned ports passed alongside it are never closed arbitrarily.
   */
  readonly owned?: boolean;
}

/**
 * One injected dedicated create binding plus its EXPLICIT lifecycle
 * ownership. Mirrors {@link ActionWriteBinding}: a caller-owned port is
 * never shut down by the server; shutdown happens only when `owned === true`
 * and a `shutdown` function is supplied. Exactly one of `port` /
 * `derivePort` must be supplied; both/neither stays unusable and fails
 * closed when the create gate is open (never a silently half-enabled
 * surface).
 */
export interface ActionCreateBinding {
  /** The exact trusted port (enabled capability, title/start/end only). */
  readonly port?: CalendarCreateWritePort;
  /**
   * Derive the trusted port from the EXACT Calendar instance the server
   * itself just registered (owned-composition hosts that cannot know the
   * stored `connector_instances.id` beforehand). Invoked ONLY when a
   * Calendar composition is active and exactly once. The derived capability
   * MUST name the registered id; the exact-identity check still fails
   * closed on any mismatch.
   */
  readonly derivePort?: (active: {
    readonly connectorInstanceId: string;
    readonly calendarId: string;
    readonly account?: string;
  }) => CalendarCreateWritePort;
  /** Optional close hook; used only together with `owned === true`. */
  readonly shutdown?: () => Promise<void>;
  /**
   * Explicit ownership transfer to the server. Default FALSE: the caller
   * keeps ownership and the server never closes this port.
   */
  readonly owned?: boolean;
}

/** One trusted, already-validated Calendar binding injected by composition. */
export interface CalendarServerBinding {
  /** Stored `connector_instances.id` (kind `calendar`) the port is bound to. */
  readonly connectorInstanceId: string;
  /** Already-constructed, policy-validated Calendar adapter. */
  readonly connector: CalendarConnectorPort;
  /** Trusted single-calendar HOST selection (never model-controlled). */
  readonly selection: {
    readonly calendarId: string;
    readonly account?: string;
  };
}

export interface StartedServer {
  config: ServerConfig;
  controls: ServerControls;
  engine: EnginePort;
  port: number;
  shutdown: (reason?: string) => Promise<void>;
  /** M1 ToolBroker when Markdown roots are configured, else null (M2 hook). */
  toolBroker: ToolBroker | null;
  /** Conversation-memory service when COMPANION_MEMORY_JSON is set, else null. */
  memory: MemoryService | null;
  /** Conversation-learning service when COMPANION_LEARNING_JSON is set, else null. */
  learning: LearningService | null;
  /** Shadow-deliberation worker when a model gateway resolved, else null. */
  shadow: ShadowService | null;
  /** Root-side trial runner when trials are enabled, else null. */
  trialRunner: TrialRunner | null;
  /** Conversation->plan->policy intake service when enabled, else null. */
  autodispatch: AutodispatchService | null;
  /** Notification projector (always on: durable feed + deadline alerts). */
  notifications: NotificationService | null;
}

/** Fixed path-free display name for the single M1 Markdown connector. */
export const MARKDOWN_CONNECTOR_DISPLAY_NAME = "markdown-vault";

/**
 * Engine strategy name the M2 agent registers under. Runs default to this
 * strategy (repository default), so without a registration they fail
 * closed with a fixed code instead of producing fake LLM output.
 */
export const AGENT_STRATEGY_NAME = "m0-default";

/**
 * C21: the M5 Action Run strategy name approved proposals are dispatched
 * under. Registered ONLY when the triple gate is open; without it an
 * approved proposal can never be queued, and a queued row would fail closed
 * on the missing strategy instead of running anything.
 */
export const ACTION_STRATEGY_NAME = "m5-action";

/**
 * Build the loopback-only model gateway for a validated model config.
 * `ollama` targets `{base}/api/chat`; `openai-compatible` targets
 * `{base}/v1/chat/completions` (or `{base}/chat/completions` when the base
 * already ends in `/v1`). An optional fetch override exists for tests only;
 * production uses the global fetch. Never logs its inputs.
 *
 * PR-2 streaming is opt-in (default off, additive): pass
 * `{ streamingEnabled: true }` (production wires
 * `COMPANION_MODEL_STREAMING=1`) to send `stream:true` with
 * `stream_options:{include_usage:true}` on the OpenAI-compatible adapter.
 */
export function createModelGateway(
  model: ModelConfig,
  fetchImpl?: FetchImpl,
  opts: { streamingEnabled?: boolean } = {},
): ModelGateway {
  const options = {
    baseUrl: model.baseUrl,
    ...(model.apiKey !== undefined ? { apiKey: model.apiKey } : {}),
    ...(fetchImpl !== undefined ? { fetchImpl } : {}),
    ...(opts.streamingEnabled === true ? { streamingEnabled: true } : {}),
    ...(model.toolChoice !== undefined ? { toolChoice: model.toolChoice } : {}),
  };
  if (model.adapter === "ollama") {
    return createOllamaGateway(options);
  }
  return createOpenAICompatibleGateway(options);
}

/**
 * PR-2 streaming opt-in flag (default off, additive). Exact `1` enables;
 * every other value (including unset) keeps `stream:false`. Separate from
 * the strict `COMPANION_MODEL_JSON` object so existing configs are
 * untouched.
 */
export function isModelStreamingEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.COMPANION_MODEL_STREAMING === "1";
}

function ensureDbDir(
  dbPath: string,
  deps: {
    platform?: string;
    chmod?: (path: string, mode: number) => void;
  } = {},
): void {
  // Re-check fail-closed guards, then create missing parents.
  assertDbPathHasNoSymlink(dbPath);
  mkdirSync(dirname(dbPath), { recursive: true });
  // Private POSIX permissions (0700) for the app dir. Windows: current-user
  // ACL reliance, no chmod guarantee. POSIX chmod failure is fail-closed:
  // startup aborts with a fixed safe error (no path in the message).
  const platform = deps.platform ?? process.platform;
  if (platform !== "win32") {
    const chmod = deps.chmod ?? chmodSync;
    try {
      chmod(dirname(dbPath), 0o700);
    } catch (error) {
      throw new ServerConfigError("database directory permissions failed", {
        cause: error,
      });
    }
  }
  assertDbPathHasNoSymlink(dbPath);
}

/**
 * Fail-closed check that a Calendar connector instance owns an existing
 * `connector_instances` row of kind `calendar` whose metadata-only selection
 * matches the trusted selection. Never logs or returns provider ids.
 * When `expectedDisplayName` is supplied the stored `display_name` must
 * equal it exactly: a legacy/mismatched row (e.g. a generic `calendar-mcp`
 * row reused by the google-readonly profile, or vice versa) fails closed
 * instead of being rebound.
 */
function verifyCalendarBinding(
  db: KernelDatabaseHandle["raw"],
  binding: Pick<CalendarServerBinding, "connectorInstanceId" | "selection">,
  expectedDisplayName?: string,
): void {
  const row = db
    .prepare(
      "SELECT kind, display_name, config_json FROM connector_instances WHERE id = ?",
    )
    .get(binding.connectorInstanceId) as
    | { kind: string; display_name: string; config_json: string }
    | undefined;
  if (row === undefined || row.kind !== "calendar") {
    throw new ServerConfigError("calendar connector binding not provisioned");
  }
  if (
    expectedDisplayName !== undefined &&
    row.display_name !== expectedDisplayName
  ) {
    throw new ServerConfigError("calendar connector binding invalid");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.config_json);
  } catch {
    throw new ServerConfigError("calendar connector binding invalid");
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    (parsed as { version?: unknown }).version !== 1 ||
    typeof (parsed as { calendarId?: unknown }).calendarId !== "string"
  ) {
    throw new ServerConfigError("calendar connector binding invalid");
  }
  const stored = parsed as { calendarId: string; account?: unknown };
  if (stored.calendarId !== binding.selection.calendarId) {
    throw new ServerConfigError("calendar connector selection mismatch");
  }
  if (
    (stored.account ?? undefined) !== (binding.selection.account ?? undefined)
  ) {
    throw new ServerConfigError("calendar connector selection mismatch");
  }
}

interface ListenerHandle {
  address(): unknown;
  close(callback?: (error?: unknown) => void): void;
  on(event: "error", listener: (error: unknown) => void): void;
  /** http.Server only: destroy connections a plain close() would wait on. */
  closeAllConnections?: () => void;
}

/**
 * C14 fail-closed preflight for a COMPATIBLE configured binding: every exact
 * upstream tool the Calendar adapter calls (`list-events`/`search-events`/
 * `get-event` defaults) must be present in the config hint bindings AND
 * linked to exactly one non-ambiguous host-trusted definition of category
 * `read` whose canonical schema hash equals the config binding hash. This
 * mirrors — and remains strictly narrower than — the connector's own
 * connect-time policy (config/definition hash link + live tools/list schema
 * hash + default-deny): it can only RESPOND to definitions the host already
 * injected; it never authorizes anything by itself. No I/O, no registration,
 * fixed path-free messages only.
 */
function assertCalendarMcpCompatibility(
  calendar: CalendarConfig,
  definitions: readonly McpBindingDefinition[],
): void {
  const names = Object.values(DEFAULT_CALENDAR_ADAPTER_TOOLS);
  for (const name of names) {
    const binding = calendar.connector.bindings.find(
      (entry) => entry.upstreamTool === name,
    );
    if (binding === undefined) {
      throw new ServerConfigError(
        "calendar MCP config misses a required read binding",
      );
    }
    const matching = definitions.filter(
      (definition) => definition.upstreamTool === name,
    );
    if (matching.length !== 1) {
      throw new ServerConfigError(
        "calendar MCP binding has no exact trusted read definition",
      );
    }
    const definition = matching[0] as McpBindingDefinition;
    if (
      definition.category !== "read" ||
      definition.canonicalSchemaHash !== binding.canonicalSchemaHash
    ) {
      throw new ServerConfigError(
        "calendar MCP binding is not linked to a trusted read definition",
      );
    }
  }
}

/** Resolve the outer MCP shutdown bound (tests may shrink/raise within 60s). */
function resolveMcpShutdownMs(value: number | undefined): number {
  if (
    value !== undefined &&
    Number.isInteger(value) &&
    value > 0 &&
    value <= 60000
  ) {
    return value;
  }
  return MCP_SHUTDOWN_BOUND_MS;
}

/**
 * Race the owned connector's already-bounded shutdown against the outer
 * backstop budget. The connector's cleanup continues in the background when
 * the budget loses; the server-shutdown path never hangs on it. Returns true
 * only when the connector shutdown completed inside the budget.
 */
export async function boundedMcpShutdown(
  connector: McpConnector,
  ms: number,
): Promise<boolean> {
  let completed = false;
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    });
    await Promise.race([
      connector.shutdown().then(() => {
        completed = true;
      }),
      timeout,
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
  return completed;
}

/**
 * Race an adopted owned write-port close hook against the outer backstop
 * budget (C21). The hook continues in the background when the budget loses;
 * the server-shutdown path never hangs on it. Returns true only when the
 * hook completed inside the budget. An absent hook trivially completes.
 */
export async function boundedActionShutdown(
  hook: (() => Promise<void>) | undefined,
  ms: number,
): Promise<boolean> {
  if (hook === undefined) return true;
  let completed = false;
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    });
    await Promise.race([
      hook().then(() => {
        completed = true;
      }),
      timeout,
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
  return completed;
}

/** Fixed shutdown-reason vocabulary: arbitrary caller reasons never enter
 * logs verbatim (logger also enforces a pattern + "unknown" fallback).
 */
export function sanitizeShutdownReason(reason: string): string {
  const lowered = reason.toLowerCase();
  if (lowered === "sigint" || lowered === "sigterm" || lowered === "signal") {
    return lowered;
  }
  return "unknown";
}

/**
 * AV07 supervisor IPC (best-effort, fixed codes only). Active ONLY when the
 * server was spawned by the opt-in supervisor, which sets the fixed
 * `COMPANION_SUPERVISED=1` marker in the child's environment (never accepted
 * from any other parent: test workers and embedders that happen to own an
 * IPC channel never receive supervisor traffic). When active, the child
 * reports genuine lifecycle events: `companion-ready` ONLY after listen
 * succeeds, `companion-failed` on startup failure, `companion-drained` /
 * `companion-drain-failed` after a supervisor-requested graceful shutdown.
 * Never carries paths, secrets, or model content.
 */
function isSupervisorManaged(): boolean {
  return process.env.COMPANION_SUPERVISED === "1";
}

function notifySupervisor(message: Record<string, unknown>): void {
  if (!isSupervisorManaged()) {
    return;
  }
  try {
    if (typeof process.send === "function") {
      process.send(message);
    }
  } catch {
    // Best effort: the supervisor treats silence as not-ready/failed.
  }
}

/**
 * M3 static UI assets (plan §16.1, §16.7) + PR-1 Svelte chat bundle.
 * Best-effort load of the esbuild bundle (`scripts/build-ui.mjs` output,
 * `dist/assets/`) and the Svelte bundle (`apps/web` Vite output,
 * `dist/svelte/`): missing files only mean the asset routes serve 404,
 * never a startup failure. Never logs paths or file contents — only the
 * loaded count.
 */
export function loadUiAssets(fromDir?: string): {
  clientJs?: string;
  clientCss?: string;
  svelteJs?: string;
  svelteCss?: string;
  svelteChunks?: Record<string, string>;
} {
  const dir =
    fromDir ??
    join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "assets");
  const assets: {
    clientJs?: string;
    clientCss?: string;
    svelteJs?: string;
    svelteCss?: string;
    svelteChunks?: Record<string, string>;
  } = {};
  try {
    assets.clientJs = readFileSync(join(dir, "client.js"), "utf-8");
  } catch {
    // Best effort: the route serves 404 when the bundle was not built.
  }
  try {
    assets.clientCss = readFileSync(join(dir, "client.css"), "utf-8");
  } catch {
    // Best effort: the route serves 404 when the bundle was not built.
  }
  // PR-1 Svelte bundle lives next to `dist/assets` in `dist/svelte`.
  const svelteDir = join(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "dist",
    "svelte",
  );
  try {
    assets.svelteJs = readFileSync(join(svelteDir, "svelte-app.js"), "utf-8");
  } catch {
    // Best effort: the route serves 404 when the bundle was not built.
  }
  try {
    assets.svelteCss = readFileSync(join(svelteDir, "svelte-app.css"), "utf-8");
  } catch {
    // Best effort: the route serves 404 when the bundle was not built.
  }
  // PR-5 route chunks (dynamic imports such as the feature page). Fixed
  // names, self-hosted: no CDN and no inline script. Missing directory is
  // the same best-effort 404 as the entry bundle.
  try {
    const chunks: Record<string, string> = {};
    for (const name of readdirSync(svelteDir)) {
      if (/^svelte-app-.+\.js$/.test(name)) {
        chunks[name] = readFileSync(join(svelteDir, name), "utf-8");
      }
    }
    assets.svelteChunks = chunks;
  } catch {
    // Best effort: the route serves 404 when the bundle was not built.
  }
  return assets;
}

/** Closed startup-error vocabulary: only known M0 codes pass, else "unknown". */
const STARTUP_STATUS_ALLOWLIST: ReadonlySet<string> = new Set([
  "newer_database",
  "unknown",
  "server_config_invalid",
  "kernel_pragmas_invalid",
  "kernel_quick_check_failed",
  "kernel_backup_failed",
  "kernel_database_newer_than_bundle",
  "kernel_migration_missing",
  "kernel_migration_failed",
  "kernel_backup_required",
]);

/** Fixed startup-error vocabulary: error names never enter logs verbatim. */
export function sanitizeStartupErrorStatus(error: unknown): string {
  if (error instanceof NewerDatabaseError) {
    return "newer_database";
  }
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string") {
      const lowered = code.toLowerCase();
      if (STARTUP_STATUS_ALLOWLIST.has(lowered)) {
        return lowered;
      }
    }
  }
  return "unknown";
}

export async function startServer(
  options: StartServerOptions = {},
): Promise<StartedServer> {
  // Ownership: this function is the single owner of the sanitized
  // `server.start_failed` log (exactly once per failure, fixed safe fields
  // only). The `index.ts` top-level handler stays silent and only sets the
  // exit code, so CLI and programmatic callers never double-log.
  // Early config load: failures have no valid logLevel, so log exactly once
  // through the injected logger or a safe default. Only the sanitized fixed
  // status is emitted (never paths or raw values). Later startup failures
  // are logged exactly once by the post-config catch below, which this
  // early throw never reaches, so no double logging occurs.
  let config: ServerConfig;
  // C14 profile selector freeze: capture the raw opt-in selector
  // synchronously with the initial frozen startup config, BEFORE the first
  // await below. `options.env` / `process.env` stay mutable, so a later
  // read could observe a different decision; the captured const is the
  // single decision used later. The M5 dedicated write selector + connector
  // hints freeze the same way (same rationale, same single decision).
  let frozenCalendarProfile: string | undefined;
  let frozenWriteProfile: string | undefined;
  let frozenWriteConnectorHint: string | undefined;
  let frozenCreateProfile: string | undefined;
  let frozenCreateConnectorHint: string | undefined;
  // M5 write-child env fix: freeze the WHOLE startup environment snapshot
  // synchronously with the selectors above (same rationale — `options.env` /
  // `process.env` stay mutable). The lazy dedicated write child is spawned
  // from THIS snapshot (never a later live read), so an embedding that
  // passes `M5_RESCHEDULE_*` credentials via `startServer({ env })` runs the
  // first approved execution under the same account it configured.
  let frozenStartupEnv: Readonly<Record<string, string | undefined>>;
  /** Captured once with config: AGORA credential (never logged). */
  let agoraApiKey: string | null = null;
  try {
    config = loadServerConfig(options.env);
    frozenStartupEnv = Object.freeze({ ...(options.env ?? process.env) });
    if (config.agora !== null) {
      agoraApiKey = parseAgoraApiKey(frozenStartupEnv[AGORA_API_KEY_ENV]);
    }
    frozenCalendarProfile = (options.env ?? process.env)[CALENDAR_PROFILE_ENV];
    frozenWriteProfile = (options.env ?? process.env)[
      RESCHEDULE_WRITE_PROFILE_ENV
    ];
    frozenWriteConnectorHint = (options.env ?? process.env)[
      RESCHEDULE_WRITE_CONNECTOR_ENV
    ];
    frozenCreateProfile = (options.env ?? process.env)[
      CREATE_WRITE_PROFILE_ENV
    ];
    frozenCreateConnectorHint = (options.env ?? process.env)[
      CREATE_WRITE_CONNECTOR_ENV
    ];
  } catch (error) {
    const earlyLogger =
      options.logger ?? createStdServerLogger(DEFAULT_LOG_LEVEL);
    earlyLogger.error("server.start_failed", {
      status: sanitizeStartupErrorStatus(error),
    });
    // AV07: early (pre-config) startup failure still reported when a
    // supervisor channel exists; otherwise the non-zero exit alone marks
    // the crash on the supervisor side.
    notifySupervisor({
      type: "companion-failed",
      status: childFailedStatusForError(error),
    });
    throw error;
  }
  const logger = options.logger ?? createStdServerLogger(config.logLevel);
  const now = options.now ?? Date.now;
  const drainMs = options.drainMs ?? SHUTDOWN_DRAIN_MS;
  const mcpShutdownMs = resolveMcpShutdownMs(options.mcpShutdownMs);

  logger.info("server.starting", { port: config.port });

  let handle: KernelDatabaseHandle | undefined;
  let engine: RunEngine | undefined;
  let startedListener: ListenerHandle | undefined;
  /** C14: the ONE server-owned Calendar MCP connector (undefined = none). */
  let ownedMcp: McpConnector | undefined;
  /**
   * M5: the ONE server-owned DEDICATED reschedule write MCP connector
   * (undefined = none). Separate transport identity from the readonly
   * connector above; shares the active Calendar instance id in its
   * capability only. Constructed lazily (no I/O); shut down bounded exactly
   * like the owned read connector on every startup/shutdown path, and only
   * when adopted (actions triple gate open with the write profile selected).
   */
  let ownedWriteMcp: McpConnector | undefined;
  /**
   * M6: the ONE server-owned DEDICATED create MCP connector (undefined =
   * none). Separate transport identity (`google-calendar-create` /
   * `1.0.0-create.1`, tool `create-event` only); shares the active Calendar
   * instance id in its capability only. Old reschedule-only compositions
   * never construct it.
   */
  let ownedCreateMcp: McpConnector | undefined;
  /** C21: EXPLICITLY owned injected write-port close hook (see gate below). */
  let ownedActionShutdown: (() => Promise<void>) | undefined;
  let onSigint: (() => void) | undefined;
  let onSigterm: (() => void) | undefined;
  /** Conversation-memory service (null = memoryless; set inside try). */
  let memory: MemoryService | null = null;
  let spontaneous: SpontaneousService | null = null;
  /** Conversation-learning service (null = disabled; set inside try). */
  let learning: LearningService | null = null;
  let reflect: ReflectService | null = null;
  /**
   * Opt-in AGORA store. Independently config-enabled (never gated by Web or
   * memory) and always closed on shutdown/failure. No HTTP route is added.
   */
  let agoraStore: AgoraStore | undefined;
  let agoraClosed = false;
  const closeAgora = (): void => {
    if (agoraStore === undefined || agoraClosed) return;
    agoraClosed = true;
    try {
      agoraStore.close();
    } catch {
      // Best effort: the surrounding failure/shutdown result is authoritative.
    }
  };
  /** Shadow-deliberation worker (null = no gateway; set inside try). */
  let shadow: ShadowService | null = null;
  /** Root-side trial runner (null = trials disabled; set inside try). */
  let trialRunner: TrialRunner | null = null;
  let autodispatch: AutodispatchService | null = null;
  let trialTimer: NodeJS.Timeout | undefined;
  const clearTrialTimer = (): void => {
    if (trialTimer !== undefined) {
      clearInterval(trialTimer);
      trialTimer = undefined;
    }
  };
  let autotalkTimer: NodeJS.Timeout | undefined;
  const clearAutotalkTimer = (): void => {
    if (autotalkTimer !== undefined) {
      clearInterval(autotalkTimer);
      autotalkTimer = undefined;
    }
  };
  /** Notification projector (always on; set inside try). */
  let notifications: NotificationService | null = null;
  /** Lazy host sampler; no timer/process until the first /api/monitor read. */
  let monitor: MonitorSampler | null = null;
  // Shared background admission (bootstrap-owned, created up front so every
  // teardown path — including the outer startup-failure catch — can shut it
  // down; construction never throws and touches no I/O).
  const backgroundResource = createBackgroundResourceGate();
  const sessionPresence = createSessionPresence();
  const removeSignalHandlers = (): void => {
    if (onSigint !== undefined) {
      try {
        process.off("SIGINT", onSigint);
      } catch {
        // Best effort.
      }
      onSigint = undefined;
    }
    if (onSigterm !== undefined) {
      try {
        process.off("SIGTERM", onSigterm);
      } catch {
        // Best effort.
      }
      onSigterm = undefined;
    }
  };
  // C21: an adopted owned write-port hook is single-use. It is CONSUMED
  // (cleared) BEFORE invoke, so a sync throw or a rejected promise still
  // counts as used and the listen-failure path (inner catch) plus the
  // outer startup-failure catch can never close it twice. The injected
  // hook itself is never required to be idempotent.
  const takeOwnedActionShutdown = (): (() => Promise<void>) | undefined => {
    const hook = ownedActionShutdown;
    ownedActionShutdown = undefined;
    return hook;
  };
  try {
    // Initial synchronous Calendar composition preflight: frozen selector,
    // config completeness, injected binding/definitions conflicts, and exact
    // profile compatibility — ALL before ensureDbDir/open/migrations or any
    // DB side effect. Still synchronous (before the first await below), so
    // the frozen selector decision cannot be mutated mid-flight. Failures
    // carry fixed path-free ServerConfigError messages and are logged
    // exactly once by the single startup-failure catch below.
    const calendarBinding = options.calendarBinding ?? null;
    // C14 owned composition: the exact opt-in calendar config (with the
    // separate host-trusted definitions) makes the SERVER itself own the
    // MCP connector + adapter lifecycle. Mutually exclusive with the C12
    // injected-adapter seam (fail closed on a conflicting composition).
    let calendarConfig: CalendarConfig | null = null;
    if (calendarBinding === null) {
      calendarConfig = config.calendar;
    } else if (config.calendar !== null) {
      throw new ServerConfigError(
        "calendar config and an injected calendar binding are mutually exclusive",
      );
    }
    // Host-owned pinned readonly profile (normal `pnpm start` selection):
    // COMPANION_CALENDAR_PROFILE=google-readonly supplies the exact
    // reviewed definitions from trusted host code (never env/config). It
    // requires the JSON hint to describe exactly the adopted candidate
    // (identity + stdio + 3 pinned live-wire hashes + profile account
    // grammar); any deviation fails closed. Unset profile keeps the
    // previous behavior: explicit `mcpDefinitions` injection or an
    // INCOMPLETE-opt-in failure. Uses the selector captured synchronously
    // at startup (see above): later mutations of options.env/process.env
    // cannot change the decision.
    const calendarProfile = parseCalendarProfileName(frozenCalendarProfile);
    let effectiveMcpDefinitions: readonly McpBindingDefinition[] | undefined =
      options.mcpDefinitions;
    if (calendarProfile !== null) {
      if (calendarBinding !== null) {
        throw new ServerConfigError(
          "calendar profile and an injected calendar binding are mutually exclusive",
        );
      }
      if (calendarConfig === null) {
        throw new ServerConfigError(
          "calendar profile requires calendar config",
        );
      }
      if (options.mcpDefinitions !== undefined) {
        throw new ServerConfigError(
          "calendar profile and explicit binding definitions are mutually exclusive",
        );
      }
      assertGoogleReadonlyHintCompatible(calendarConfig);
      effectiveMcpDefinitions = getGoogleReadonlyDefinitions();
    }
    if (calendarConfig !== null && effectiveMcpDefinitions === undefined) {
      // An opt-in config without the separate host-trusted definitions is an
      // INCOMPLETE opt-in: fail closed (never a silent disable and never a
      // discovered/model-defined registration) BEFORE any DB side effect.
      throw new ServerConfigError(
        "calendar config requires host trusted binding definitions",
      );
    }
    // M5 host-owned dedicated write profile (normal `pnpm start`
    // selection): `M5_RESCHEDULE_WRITE_PROFILE=google-reschedule` together
    // with `M5_RESCHEDULE_CONNECTOR_JSON` stdio hints composes the SEPARATE
    // write entrypoint hostside. Unset profile keeps the previous behavior
    // unchanged (injected `actionWriteBinding` seam or fail-closed
    // incomplete opt-in). Selected profile requires: no competing injected
    // write binding, an active Calendar composition (owned config or
    // injected binding — the capability names that exact instance), the
    // existing actions opt-in + writeEnabled pair, and strict valid hints.
    // Identity/schema/category authority stays host-pinned (never the
    // hint); TEST-namespace env names are rejected. ALL fail closed here,
    // BEFORE ensureDbDir/open/migrations or any DB side effect. Uses the
    // frozen values captured synchronously at startup (see above).
    const writeProfile = parseRescheduleWriteProfileName(frozenWriteProfile);
    let writeConnectorHint: RescheduleWriteConnectorHint | null = null;
    if (writeProfile !== null) {
      if ((options.actionWriteBinding ?? null) !== null) {
        throw new ServerConfigError(
          "reschedule write profile and an injected write binding are mutually exclusive",
        );
      }
      if (calendarConfig === null && calendarBinding === null) {
        throw new ServerConfigError(
          "reschedule write profile requires calendar config",
        );
      }
      if (
        config.actions.optIn !== true ||
        config.actions.writeEnabled !== true
      ) {
        throw new ServerConfigError(
          "reschedule write profile requires action write opt-in",
        );
      }
      writeConnectorHint = parseRescheduleWriteConnectorHint(
        frozenWriteConnectorHint,
      );
      assertRescheduleWriteHintCompatible(writeConnectorHint);
      // Canonical write-connector validation BEFORE any DB side effect. The
      // build below is pure (no I/O) and owns the EXACT identity rules
      // (non-empty serverName <= 128 / version <= 64 — the same validation
      // the normal composition runs at line ~1043, never a second divergent
      // rule), so an overlong TEST identity fails here regardless of the
      // transport factory. The production env-allowlist gate
      // (`assertStdioEnvClosed`, which rejects before spawn) additionally
      // runs ONLY for the default factory: explicit inert-transport test
      // seams (`writeMcpTransportFactory` injected) need no OS env and
      // production is never weakened for them. Fixed redacted messages only
      // (no env values).
      let preflightWriteConfig: ReturnType<
        typeof buildRescheduleWriteConnectorConfig
      >;
      try {
        preflightWriteConfig = buildRescheduleWriteConnectorConfig({
          connectorInstanceId: "preflight",
          hint: writeConnectorHint,
          ...(options.writeTestIdentity !== undefined
            ? { testIdentity: options.writeTestIdentity }
            : {}),
        });
      } catch (error) {
        if (error instanceof ServerConfigError) {
          throw error;
        }
        throw new ServerConfigError(
          "reschedule write connector hints are invalid",
        );
      }
      // P1: the production default stdio factory deterministically requires
      // every platform SDK implicit env name (`STDIO_IMPLICIT_ENV_VARS`) in
      // the hint allowlist (`assertStdioEnvClosed` rejects before spawn, and
      // the first approved action would otherwise commit a grant then land a
      // deterministic `unknown` with no write dispatched). Reject the unusable
      // production configuration here, BEFORE any DB side effect or write
      // adoption. Explicit inert-transport test seams
      // (`writeMcpTransportFactory` injected) skip this: fixtures need no OS
      // env and production is never weakened for them. Fixed redacted message
      // only (no env values).
      if (options.writeMcpTransportFactory === undefined) {
        try {
          assertStdioEnvClosed(preflightWriteConfig);
        } catch (error) {
          if (error instanceof ServerConfigError) {
            throw error;
          }
          throw new ServerConfigError(
            "reschedule write connector env allowlist is invalid",
          );
        }
      }
      // Fail-closed write-account/selection consistency + custom
      // readonly-path visibility, BEFORE any DB side effect. Pure string
      // checks over the frozen startup snapshot and the active selection
      // (owned config or injected binding): no grant/token file is loaded,
      // no credential value is inspected, and the manual-env-credential
      // fork mode needs no new wiring. A mismatch or an invisible custom
      // readonly path would otherwise surface only as a late per-action
      // refusal (or a missed collision) behind green readiness.
      {
        const writeSelection =
          calendarConfig !== null
            ? calendarConfig.selection
            : calendarBinding?.selection;
        assertRescheduleWriteAccountCompatible(
          frozenStartupEnv.M5_RESCHEDULE_ACCOUNT,
          writeSelection?.account,
        );
        assertRescheduleWriteReadonlyPathVisible(
          writeConnectorHint,
          frozenStartupEnv,
        );
      }
    } else if (frozenWriteConnectorHint !== undefined) {
      // Hints without the profile selector are never silently adopted or
      // ignored: fail closed (no connection, no credential read).
      throw new ServerConfigError(
        "reschedule write connector hints require a write profile",
      );
    }
    // M6 host-owned dedicated create profile (normal `pnpm start`
    // selection): `M6_CALENDAR_CREATE_PROFILE=google-create` together with
    // `M6_CREATE_CONNECTOR_JSON` stdio hints composes the SEPARATE create
    // entrypoint hostside. Unset profile keeps previous behavior unchanged
    // (injected `actionCreateBinding` seam or fail-closed incomplete
    // opt-in). Selected profile requires: no competing injected create
    // binding, an active Calendar composition, and the explicit config
    // triple (optIn + writeEnabled + createEnabled). Old reschedule-only
    // compositions (no createEnabled, no binding) never reach here. ALL
    // fail closed BEFORE any DB side effect.
    const createProfile = parseCreateWriteProfileName(frozenCreateProfile);
    let createConnectorHint: CreateWriteConnectorHint | null = null;
    if (createProfile !== null) {
      if ((options.actionCreateBinding ?? null) !== null) {
        throw new ServerConfigError(
          "create write profile and an injected create binding are mutually exclusive",
        );
      }
      if (calendarConfig === null && calendarBinding === null) {
        throw new ServerConfigError(
          "create write profile requires calendar config",
        );
      }
      if (
        config.actions.optIn !== true ||
        config.actions.writeEnabled !== true ||
        config.actions.createEnabled !== true
      ) {
        throw new ServerConfigError(
          "create write profile requires action create opt-in",
        );
      }
      createConnectorHint = parseCreateWriteConnectorHint(
        frozenCreateConnectorHint,
      );
      assertCreateWriteHintCompatible(createConnectorHint);
      try {
        buildCreateWriteConnectorConfig({
          connectorInstanceId: "preflight",
          hint: createConnectorHint,
          ...(options.createTestIdentity !== undefined
            ? { testIdentity: options.createTestIdentity }
            : {}),
        });
      } catch (error) {
        if (error instanceof ServerConfigError) {
          throw error;
        }
        throw new ServerConfigError("create write connector hints are invalid");
      }
      if (options.createMcpTransportFactory === undefined) {
        try {
          assertStdioEnvClosed(
            buildCreateWriteConnectorConfig({
              connectorInstanceId: "preflight",
              hint: createConnectorHint,
              ...(options.createTestIdentity !== undefined
                ? { testIdentity: options.createTestIdentity }
                : {}),
            }),
          );
        } catch (error) {
          if (error instanceof ServerConfigError) {
            throw error;
          }
          throw new ServerConfigError(
            "create write connector env allowlist is invalid",
          );
        }
      }
      {
        const createSelection =
          calendarConfig !== null
            ? calendarConfig.selection
            : calendarBinding?.selection;
        assertCreateWriteAccountCompatible(
          frozenStartupEnv.M5_RESCHEDULE_ACCOUNT,
          createSelection?.account,
        );
        assertCreateWriteReadonlyPathVisible(
          createConnectorHint,
          frozenStartupEnv,
        );
      }
    } else if (frozenCreateConnectorHint !== undefined) {
      throw new ServerConfigError(
        "create write connector hints require a create profile",
      );
    }
    // M6 injected create-binding static shape preflight: when the explicit
    // config triple (optIn + writeEnabled + createEnabled) is on, a
    // non-null `actionCreateBinding` must supply EXACTLY ONE of a `port` or
    // a function `derivePort` — both/neither (or a non-function derive) is
    // never intent and fails closed here, BEFORE ensureDbDir/open/
    // migrations or any DB side effect (the shape is validatable from the
    // options object alone; no instance id is needed). When the triple is
    // off the binding is ignored entirely (existing disabled-composition
    // policy: no derive call, no capability read, no new opt requirement).
    // A missing binding stays on the existing post-DB incomplete-opt-in
    // path (same as reschedule); a derive that resolves to null is
    // rejected post-DB before listen (same contract).
    {
      const injectedCreateBinding = options.actionCreateBinding ?? null;
      if (
        config.actions.optIn === true &&
        config.actions.writeEnabled === true &&
        config.actions.createEnabled === true &&
        injectedCreateBinding !== null
      ) {
        const hasPort = injectedCreateBinding.port !== undefined;
        const hasDerive =
          typeof injectedCreateBinding.derivePort === "function";
        if (hasPort === hasDerive) {
          throw new ServerConfigError(
            "action create binding does not match the active calendar binding",
          );
        }
      }
    }
    // Boring profile-specific persisted identity: the profile registers
    // under its own display name so a previously host-injected generic
    // `calendar-mcp` row with the same selection can never be reused.
    const calendarDisplayName =
      calendarProfile !== null
        ? GOOGLE_READONLY_CONNECTOR_DISPLAY_NAME
        : CALENDAR_CONNECTOR_DISPLAY_NAME;
    // Slice (b): validate the remote password file BEFORE ensureDbDir/
    // open/migrations or any DB side effect. Missing, unreadable,
    // world-readable (POSIX group/other bits) or malformed files fail
    // startup fail-closed with fixed path-free messages (logged exactly
    // once by the single startup-failure catch below). The password hash
    // itself stays outside SQLite; only the path comes from config.
    if (config.remote.enabled) {
      const passwordFile = config.remote.passwordFile;
      if (passwordFile === null) {
        throw new ServerConfigError(
          "remote mode requires a password file (set one with the set-password command)",
        );
      }
      loadRemotePasswordRecordSync(passwordFile);
    }
    ensureDbDir(config.dbPath, {
      ...(options.platform !== undefined ? { platform: options.platform } : {}),
      ...(options.chmod !== undefined ? { chmod: options.chmod } : {}),
    });
    handle = openKernelDatabase(config.dbPath);
    // Immediate post-open symlink recheck before any migration writes.
    // Residual TOCTOU: better-sqlite3 has no portable no-follow open, so a
    // concurrent path swap in the narrow open->recheck window is still
    // theoretically possible; the recheck only narrows, not eliminates it.
    assertDbPathHasNoSymlink(config.dbPath);
    const version = getSchemaVersion(handle.raw);
    if (version > BUNDLED_SCHEMA_VERSION) {
      throw new NewerDatabaseError(version, BUNDLED_SCHEMA_VERSION);
    }
    quickCheck(handle.raw);
    // DB+WAL combined size warning (§19.1): warning only above exactly
    // 1 GiB. No vacuum/delete. Never logs the DB path.
    try {
      const size =
        options.stat !== undefined
          ? measureStoreSize(config.dbPath, options.stat)
          : measureStoreSize(config.dbPath);
      if (shouldWarnStoreSize(size.totalBytes)) {
        logger.warn("server.store_size_warning", { bytes: size.totalBytes });
      }
    } catch {
      // Best effort: sizing never blocks startup.
    }
    const migrated = await migrateKernelDatabase({
      db: handle.raw,
      backupDir: join(dirname(config.dbPath), "backups"),
    });
    logger.info("server.migrated", { status: migrated.toVersion });
    // Main-conversation persona (append-only instruction block). Reads the
    // row per run, so a /personas edit applies to the next request.
    const mainPersona = createMainPersonaStore({ db: handle.raw });
    // Companion diary: created unconditionally so GET /api/diary still reads
    // entries when spontaneous speech is disabled.
    const diaryStore = createDiaryStore(handle.raw);
    // One day-activity store shared by spontaneous speech and the
    // /api/character/today route.
    const dayActivity = createDayActivityStore(handle.raw);

    // Opt-in private execution records (COMPANION_EXECUTION_RECORDS_JSON).
    // Construction validates/creates the absolute private root fail-closed
    // (0700, no symlinks) and startup retention pruning is explicit. The
    // store holds no file handles: lifecycle teardown is the process exit;
    // records are deliberately NOT deleted on shutdown. A recorder write
    // failure propagates out of the model/tool boundary and fails that
    // invocation instead of implying it was captured.
    const executionRecorder =
      config.executionRecords === null
        ? undefined
        : createExecutionRecordStore({
            directory: config.executionRecords.directory,
            clock: { now },
          });
    if (executionRecorder !== undefined && config.executionRecords !== null) {
      const pruned = executionRecorder.prune(
        config.executionRecords.retentionDays,
      );
      logger.info("server.execution_records_ready", {
        // Numeric status is the pruned count; only whitelisted scalar
        // fields may reach the logger (never paths or record data).
        status: pruned,
      });
    }

    // AV autonomy restart fence: runs on every start AFTER migration. When
    // the control was left UNPAUSED it flips back to PAUSED with a version
    // advance and appends `restart_fence` + `interrupted_note` activity rows
    // recording that background intent does NOT resume implicitly; an
    // already-paused control stays untouched. Migration 0015 (the latest
    // committed migration) REQUIRES the autonomy + shadow tables: a missing
    // slice fails closed here (a partially-migrated database must never
    // start unsafe). Shadow restart reconciliation then holds every
    // pending/claimed job (`restart_interrupted`, terminal for those jobs):
    // a restart never resumes or replays old work, and the paused control
    // admits no new claims until meaningful new state arrives. Best-effort
    // only on pre-0011 databases (which never had the autonomy slice): a
    // missing slice there must never block startup.
    try {
      applyAutonomyRestartFence(handle.raw, now());
      reconcileShadowRestartInTx(handle.raw, now());
    } catch (error) {
      if (!(error instanceof Error) || !/no such table/i.test(error.message)) {
        throw error;
      }
      // Post-migration the schema version is BUNDLED_SCHEMA_VERSION (>= the
      // 0011 autonomy migration), so every autonomy/shadow table must exist:
      // a missing table means the durable stop fence was NOT applied and
      // startup must fail instead of running unprotected. Only a pre-0011
      // database (which never had the slice) may proceed best-effort.
      let version = 0;
      try {
        version = getSchemaVersion(handle.raw);
      } catch {
        throw error;
      }
      if (version >= BUNDLED_SCHEMA_VERSION) {
        throw error;
      }
    }

    // Autonomy pause deliberately does NOT close background admission
    // (I03-09): memory writes (`event.append`, `record.remember`,
    // feedback) and cultivation (idle `maintain.distill`) are autonomous,
    // no-approval work that keeps running while autonomy is PAUSED — the
    // pause gates only autonomous work (tasks/shadow/proposals). Shadow
    // admissions stay fenced by the kernel itself (`claimShadowJob`
    // refuses claims while paused; a pause holds every pending job with
    // `control_paused`). The shared gate's `closed` flag is owned by
    // shutdown only.

    // Bound-roots guard: removing every Markdown root while a Markdown
    // connector instance remains bound must fail closed before the engine
    // or listener starts. Fixed path-free ServerConfigError, no DB writes.
    if (config.markdownRoots.length === 0) {
      const bound = handle.raw
        .prepare(
          "SELECT COUNT(*) AS n FROM connector_instances WHERE kind = 'markdown'",
        )
        .get() as { n: number };
      if (bound.n > 0) {
        throw new ServerConfigError(
          "markdown roots must not be removed while bound",
        );
      }
    }

    const baseRepo = createKernelRepository(handle.raw);
    // M2 gateway resolution first (opt-in): the memory service reuses the
    // SAME loopback gateway for structured extraction (no new service, no
    // provisioning). Null here means extraction conservatively yields no
    // memory; recall/outbox still function.
    let modelGateway: ModelGateway | null = null;
    let modelName = "memory-extraction";
    if (config.model !== null) {
      const built =
        options.modelGateway !== undefined
          ? options.modelGateway
          : createModelGateway(config.model, options.modelFetch, {
              // Same frozen startup snapshot as every other selector: an
              // embedding's `startServer({ env })` decides streaming, never
              // the ambient process.env (mutable after startup).
              streamingEnabled: isModelStreamingEnabled(frozenStartupEnv),
            });
      if (built !== null) {
        modelGateway = built;
        modelName = config.model.model;
      }
    }
    // Strict opt-in voice layer: only when BOTH the voice config and the
    // model gateway are present. The renderer reuses the same gateway/model
    // (one auxiliary call per accepted answer) and the private execution
    // recorder when enabled. Logs a scalar marker only: no profile text,
    // prompt, or voiced content.
    let voiceLayer: AgentVoiceLayer | undefined;
    if (config.voice !== null && modelGateway !== null) {
      const profile = loadBundledVoiceProfile(config.voice.profile);
      voiceLayer = {
        render: createVoiceRenderer({
          gateway: modelGateway,
          model: modelName,
          profile,
          timeoutMs: config.voice.timeoutMs,
          ...(executionRecorder === undefined
            ? {}
            : { recorder: executionRecorder }),
        }),
        profileId: profile.id,
        profileVersion: voiceProfileFingerprint(profile),
        profile: {
          displayName: profile.displayName,
          description: profile.description,
        },
      };
      logger.info("server.voice_ready", { status: 1 });
    }
    // Conversation memory (strict opt-in, default memoryless): when
    // COMPANION_MEMORY_JSON is set, create the service BEFORE the engine
    // and agent so every consumer shares one wrapped repo. The wrapper is
    // the intake hook: fresh intakes and cancels preempt idle cultivation,
    // and durably completed runs trigger authoritative cultivation. Without
    // memory config the raw repo is shared unchanged (old behavior).
    let repo: KernelRepository = baseRepo;
    // (Service instance assigned to the outer `memory` binding so every
    // post-start failure path can stop/await it before the DB close.)
    // Intake-hook wrapper (shared by the pre-gate memory setup below and
    // the post-gate repository rebuild, so the memory hooks always wrap the
    // final gated repo and never a stale pre-gate instance).
    const wrapRepoWithMemoryIntake = (
      inner: KernelRepository,
      service: MemoryService,
    ): KernelRepository => ({
      ...inner,
      postMessage: (...args) => {
        const out = inner.postMessage(...args);
        service.notifyForeground();
        return out;
      },
      postRetry: (...args) => {
        const out = inner.postRetry(...args);
        service.notifyForeground();
        return out;
      },
      completeRun: (...args) => {
        const out = inner.completeRun(...args);
        if (out.applied) {
          service.onRunCompleted(args[0]);
        }
        return out;
      },
      cancelRun: (...args) => {
        const out = inner.cancelRun(...args);
        service.notifyForeground();
        return out;
      },
    });
    // Conversation learning is independent of remind. It wraps the final
    // gated repo so durable completion triggers reflection even when no
    // memory config exists. It only observes `applied` completion.
    const wrapRepoWithLearningIntake = (
      inner: KernelRepository,
      service: LearningService,
    ): KernelRepository => ({
      ...inner,
      completeRun: (...args) => {
        const out = inner.completeRun(...args);
        if (out.applied) {
          service.onRunCompleted(args[0]);
        }
        return out;
      },
    });
    /**
     * Auto-dispatch intake wrapper: observes the SAME durable completion as
     * memory/learning and runs strictly AFTER all foreground wrappers. It
     * holds the shared background gate and never blocks chat.
     */
    const wrapRepoWithAutodispatchIntake = (
      inner: KernelRepository,
      service: AutodispatchService,
    ): KernelRepository => ({
      ...inner,
      postMessage: (...args) => {
        const out = inner.postMessage(...args);
        try {
          service.notifyForeground();
        } catch {
          // Best effort: the message already committed.
        }
        return out;
      },
      postRetry: (...args) => {
        const out = inner.postRetry(...args);
        try {
          service.notifyForeground();
        } catch {
          // Best effort: the retry already committed.
        }
        return out;
      },
      cancelRun: (...args) => {
        const out = inner.cancelRun(...args);
        try {
          service.notifyForeground();
        } catch {
          // Best effort: the cancel already committed.
        }
        return out;
      },
      completeRun: (...args) => {
        const out = inner.completeRun(...args);
        if (out.applied) {
          service.onRunCompleted(args[0]);
        }
        return out;
      },
    });
    /**
     * Shadow priority wrapper (server-owned): accepted foreground work
     * (userMessage/retry/cancel) aborts the shadow's OWN call
     * synchronously; actual run settlement (any terminal outcome) re-wakes
     * eligible pending shadow jobs. Every hook is throw-guarded: a shadow
     * wake/abort can never unwind a committed user command. Composes OUTSIDE
     * the memory wrapper so both observe every call.
     */
    /** Reflect observer wrapper: a failed run wakes the loop's observer. */
    const wrapRepoWithReflect = (
      inner: KernelRepository,
      service: ReflectService,
    ): KernelRepository => ({
      ...inner,
      failRun: (...args) => {
        const out = inner.failRun(...args);
        try {
          service.onRunSettled(args[0]);
        } catch {
          // Best effort: the failure already committed.
        }
        return out;
      },
    });

    const wrapRepoWithShadowPriority = (
      inner: KernelRepository,
      service: ShadowService,
    ): KernelRepository => ({
      ...inner,
      postMessage: (...args) => {
        const out = inner.postMessage(...args);
        try {
          service.notifyForeground();
        } catch {
          // Best effort: the message already committed.
        }
        return out;
      },
      postRetry: (...args) => {
        const out = inner.postRetry(...args);
        try {
          service.notifyForeground();
        } catch {
          // Best effort: the retry already committed.
        }
        return out;
      },
      cancelRun: (...args) => {
        const out = inner.cancelRun(...args);
        try {
          service.notifyForeground();
        } catch {
          // Best effort: the cancel already committed.
        }
        return out;
      },
      completeRun: (...args) => {
        const out = inner.completeRun(...args);
        try {
          service.onRunSettled();
        } catch {
          // Best effort: the completion already committed.
        }
        return out;
      },
      failRun: (...args) => {
        const out = inner.failRun(...args);
        try {
          service.onRunSettled();
        } catch {
          // Best effort: the failure already committed.
        }
        return out;
      },
      finalizeCancelRequested: (...args) => {
        const out = inner.finalizeCancelRequested(...args);
        try {
          service.onRunSettled();
        } catch {
          // Best effort: the settlement already committed.
        }
        return out;
      },
    });
    // Shared background admission (bootstrap-owned, repo-independent so the
    // gated repository rebuild below can never drop it): at most ONE
    // model-heavy background unit — memory extraction, shadow deliberation,
    // idle distill — runs at a time. Foreground work and notifications never
    // acquire it. Created once above with the other service bindings.
    if (config.memory !== null) {
      const memoryConfig: MemoryConfig = config.memory;
      memory = createMemoryService({
        address: {
          executable: memoryConfig.executable,
          entry: memoryConfig.entry,
          config: memoryConfig.config,
          timeoutMs: memoryConfig.timeoutMs,
          maxResponseBytes: memoryConfig.maxResponseBytes,
        },
        scope: memoryConfig.scope,
        recallLimit: memoryConfig.recallLimit,
        idleMs: memoryConfig.idleMs,
        // remind#41 evidence quote; false is the older-remind escape hatch.
        sendEvidence: memoryConfig.sendEvidence,
        // SEPARATE extraction model-call budget (never the CLI timeoutMs).
        extractTimeoutMs: memoryConfig.extractTimeoutMs,
        repo: baseRepo,
        gateway: modelGateway,
        model: modelName,
        logger,
        // Configured IANA zone: extraction's fallback when a Turn has no
        // frozen temporal snapshot.
        timeZone: config.timeZone,
        // Shared background admission (bootstrap-owned): post-completion
        // extraction and idle-distill drains admit ONE unit at a time
        // against the shadow worker below. Foreground memory paths
        // (recall/search/stage) never consult it.
        background: backgroundResource,
      });
      repo = wrapRepoWithMemoryIntake(baseRepo, memory);
      logger.info("server.memory_ready", { status: 1 });
      if (config.speech !== null) {
        spontaneous = createSpontaneousService({
          repo: baseRepo,
          store: createThoughtStore(handle.raw),
          diary: diaryStore,
          activity: dayActivity,
          personaInstructions: () => mainPersona.get()?.instructions ?? null,
          config: config.speech,
          memory: {
            executable: memoryConfig.executable,
            entry: memoryConfig.entry,
            config: memoryConfig.config,
            timeoutMs: memoryConfig.timeoutMs,
            maxResponseBytes: memoryConfig.maxResponseBytes,
          },
          scope: memoryConfig.scope,
          webSearch: config.webSearch,
          gateway: modelGateway,
          model: modelName,
          background: backgroundResource,
          presence: sessionPresence,
          timeZone: config.timeZone,
          logger,
          now,
        });
        logger.info("server.speech_ready", {
          enabled: config.speech.enabled,
          mode: config.speech.mode,
        });
      }
    }
    // AV05 notification projector (always on, no config gate): durable
    // background projection AFTER committed sources — never inside the M5
    // receipt writer, so a projection failure can never lose a Calendar
    // receipt. The wrapper composes here (outside memory intake) so the
    // shadow worker's creation-time repo already wakes on settlement; the
    // gated rebuild below re-applies it on the final repo the engine and
    // app share (same rule as the memory intake + shadow priority
    // wrappers — none of them is dropped by the recovery rebuild).
    notifications = createNotificationService({
      db: handle.raw,
      repo,
      logger,
      now,
    });
    {
      const activeNotifications = notifications;
      repo = wrapRepoWithNotifications(repo, activeNotifications);
      logger.info("server.notifications_ready", { status: 1 });
    }
    // AV shadow worker (model-gated): uses the EXACT SAME configured
    // gateway/modelName as the ordinary agent above (no model selection,
    // download, provider, or fake response) plus the SAME bounded memory
    // recall scope when memory is configured (recall only: no feedback,
    // heat, or mutation from shadow). Null gateway (or null model config)
    // means NO worker: pending jobs honestly wait (claim fences paused
    // work; completions fail closed) instead of producing fake output.
    if (modelGateway !== null) {
      shadow = createShadowService({
        repo,
        gateway: modelGateway,
        model: modelName,
        recall: memory !== null ? memory.recallHook : null,
        logger,
        now,
        // Same shared gate: each shadow job admits BEFORE claim and defers
        // untouched while another background unit holds it.
        background: backgroundResource,
      });
      // Priority composition OUTSIDE the memory intake wrapper: accepted
      // foreground work aborts shadow's OWN call; run settlement re-wakes.
      repo = wrapRepoWithShadowPriority(repo, shadow);
      logger.info("server.shadow_ready", { status: 1 });
    }
    // M1 (plan 14.1/14.5-14.6): after migration and before engine
    // recovery/listen, when roots are configured create one connector
    // owning all roots, ensure one fingerprint-bound instance, then the
    // four M1 registrations and a ToolBroker on the same db/repo. No
    // invocation endpoint here. No roots => toolBroker stays null (M0).
    let toolBroker: ToolBroker | null = null;
    // Agent base registrations captured from the composition above (empty
    // without roots/memory). The agent broker always appends the four
    // strictly-readonly autonomy tools below.
    const agentBaseRegistrations: ToolRegistration[] = [];
    // Calendar composition was fully resolved synchronously BEFORE any DB
    // side effect above (frozen selector, completeness, conflicts, exact
    // profile compatibility); reuse it here without re-reading env.
    // C21: the binding resolution runs BEFORE the repository is constructed,
    // because the M5 triple gate depends on the ACTIVE Calendar instance id
    // while the repository owns the shared proposal stager.
    const referenceManager = createReferenceManager(handle.raw);
    const markdownBindings: MarkdownConnectorBinding[] = [];
    let kernelCalendarBinding: CalendarConnectorBinding | undefined;
    let calendarTargetStore: CalendarTargetStore | undefined;
    if (
      config.markdownRoots.length > 0 ||
      calendarBinding !== null ||
      calendarConfig !== null
    ) {
      if (config.markdownRoots.length > 0) {
        const connector = await createMarkdownConnector(
          config.markdownRoots.map((root) =>
            root.alias === undefined
              ? { path: root.path }
              : { path: root.path, alias: root.alias },
          ),
        );
        const instance = referenceManager.ensureMarkdownConnectorInstance(
          MARKDOWN_CONNECTOR_DISPLAY_NAME,
          config.markdownRoots.length,
          { configFingerprint: connector.identityFingerprint },
        );
        markdownBindings.push({
          connectorInstanceId: instance.id,
          connector,
        });
      }
      if (calendarBinding !== null) {
        // Fail closed: the injected binding must own an existing `calendar`
        // instance whose private selection matches. The adapter itself is
        // already policy-validated; only its stored identity is re-checked.
        // The injected seam keeps its existing contract (any display name):
        // narrowing it would break unprofiled composition callers, and the
        // reuse isolation is enforced on the OWNED path below via the
        // profile-specific display name.
        verifyCalendarBinding(handle.raw, calendarBinding);
        kernelCalendarBinding = {
          connectorInstanceId: calendarBinding.connectorInstanceId,
          connector: calendarBinding.connector,
        };
        // Durable private get-target store: survives restart, never a public
        // DTO. The kernel default in-memory store is NEVER used in production.
        calendarTargetStore = createDurableCalendarTargetStore(handle.raw);
      } else if (
        calendarConfig !== null &&
        effectiveMcpDefinitions !== undefined
      ) {
        // C14 OWNED Calendar MCP lifecycle. Fail-closed preflight first (no
        // DB write for an incompatible, never-authorizable configuration).
        assertCalendarMcpCompatibility(calendarConfig, effectiveMcpDefinitions);
        // Exact persisted registration: ONE metadata-only `calendar` instance
        // (kind/display-name/version/selection checked and reconciled by
        // the kernel; a changed selection or a legacy/mismatched display
        // name fails closed). No provider ids beyond the
        // host-selected calendar id/account labels; no discovered or
        // model-defined registration exists.
        const calendarInstance =
          referenceManager.ensureCalendarConnectorInstance(
            calendarDisplayName,
            calendarConfig.selection.calendarId,
            calendarConfig.selection.account === undefined
              ? {}
              : { account: calendarConfig.selection.account },
          );
        const ownedConnectorConfig = Object.freeze({
          ...calendarConfig.connector,
          // The server fills the exact id IT registered: an env hint can
          // never claim a stored instance id it does not own.
          connectorInstanceId: calendarInstance.id,
        }) as McpConnectorConfig;
        // Constructor does NO I/O: an unavailable upstream can never block
        // startup (lazy connect, per-call fixed `mcp_unavailable`).
        ownedMcp = new McpConnector(
          ownedConnectorConfig,
          effectiveMcpDefinitions,
          options.mcpTransportFactory,
        );
        // Defense-in-depth exact-identity re-check of the stored row AFTER
        // registration (read-only; the adapter is then bound to the same id).
        // The expected display name pins the profile/generic identity so a
        // legacy row with the same selection but the other name fails closed.
        verifyCalendarBinding(
          handle.raw,
          {
            connectorInstanceId: calendarInstance.id,
            selection: calendarConfig.selection,
          },
          calendarDisplayName,
        );
        const calendarAdapter = createCalendarConnector({
          connectorInstanceId: calendarInstance.id,
          connector: ownedMcp,
          selection: calendarConfig.selection,
        });
        kernelCalendarBinding = {
          connectorInstanceId: calendarInstance.id,
          connector: calendarAdapter,
        };
        calendarTargetStore = createDurableCalendarTargetStore(handle.raw);
      }
      // M5 host-owned dedicated write MCP lifecycle (normal startup). Built
      // ONLY when the write profile is selected (validated pre-DB above):
      // a SEPARATE stdio transport to the pinned dedicated entrypoint under
      // the exact `["write"]` category gate with the host-pinned `write`
      // definition, bound to the SAME active Calendar instance id as the
      // read binding above. Constructor does NO I/O (lazy connect, per-call
      // fixed errors, no resend); the readonly connector/profile above is
      // never widened, rebound, or replaced.
      if (writeProfile !== null && writeConnectorHint !== null) {
        if (
          kernelCalendarBinding === undefined ||
          calendarTargetStore === undefined
        ) {
          throw new ServerConfigError(
            "action write binding does not match the active calendar binding",
          );
        }
        ownedWriteMcp = new McpConnector(
          buildRescheduleWriteConnectorConfig({
            connectorInstanceId: kernelCalendarBinding.connectorInstanceId,
            hint: writeConnectorHint,
            ...(options.writeTestIdentity !== undefined
              ? { testIdentity: options.writeTestIdentity }
              : {}),
          }),
          getRescheduleWriteDefinitions(),
          // Default write transport reads child env from the FROZEN startup
          // snapshot captured above — never the live `process.env` — so the
          // write child always inherits the same environment the profile and
          // hints were selected from. An explicitly injected
          // `writeMcpTransportFactory` (trusted test seam) still wins.
          options.writeMcpTransportFactory ??
            startupEnvTransportFactory(frozenStartupEnv),
          { permittedCategories: ["write"] },
        );
      }
      // M6 host-owned dedicated create MCP lifecycle (normal startup). Built
      // ONLY when the create profile is selected (validated pre-DB above):
      // a SEPARATE stdio transport to the pinned dedicated create
      // entrypoint under the exact `["write"]` category gate with the
      // host-pinned `write` definition, bound to the SAME active Calendar
      // instance id as the read binding above. Never widens/rebinds the
      // readonly or reschedule connectors.
      if (createProfile !== null && createConnectorHint !== null) {
        if (
          kernelCalendarBinding === undefined ||
          calendarTargetStore === undefined
        ) {
          throw new ServerConfigError(
            "action create binding does not match the active calendar binding",
          );
        }
        ownedCreateMcp = new McpConnector(
          buildCreateWriteConnectorConfig({
            connectorInstanceId: kernelCalendarBinding.connectorInstanceId,
            hint: createConnectorHint,
            ...(options.createTestIdentity !== undefined
              ? { testIdentity: options.createTestIdentity }
              : {}),
          }),
          getCreateWriteDefinitions(),
          options.createMcpTransportFactory ??
            startupEnvTransportFactory(frozenStartupEnv),
          { permittedCategories: ["write"] },
        );
      }
    }

    // C21 M5 composition: TRIPLE gate. `m5-action` and the proposal-only
    // `calendar.reschedule` registration exist ONLY when ALL of these hold:
    //   1. config.actions.optIn        (strict env opt-in, default false),
    //   2. config.actions.writeEnabled (staging + approval opt-in),
    //   3. a DEDICATED trusted CalendarActionWritePort — either injected by
    //      host code (never env/config) whose enabled capability binds the
    //      EXACT same active Calendar instance as the read binding, or the
    //      host-owned write profile (`M5_RESCHEDULE_WRITE_PROFILE`, composed
    //      below from the pinned provider + the repository-immutable
    //      committed-grant resolver, capability on the same active
    //      instance).
    // There is deliberately NO caller-supplied production write binding in
    // this codebase beyond these two seams: an injected port whose
    // capability does not match the active instance is a fail-closed startup
    // error (never a silently half-enabled surface).
    const actionWrite = options.actionWriteBinding ?? null;
    const actionConfigEnabled =
      config.actions.optIn === true && config.actions.writeEnabled === true;
    // C22 seam: a host that cannot know the owned instance id beforehand
    // derives the trusted port from the identity the server just registered.
    // Exactly one of `port` / `derivePort` is accepted; a binding supplying
    // both or neither stays unusable and fails closed when the config opted
    // in (never a silently half-enabled surface). When the config is
    // disabled the binding is never adopted: no derive call, no capability
    // read, no use, no owned shutdown.
    let actionWritePort: CalendarActionWritePort | null = null;
    if (actionConfigEnabled && actionWrite !== null) {
      const suppliedPort = actionWrite.port !== undefined;
      const deriveFn = actionWrite.derivePort;
      // Exactly ONE of the two: supplying BOTH or NEITHER is an incomplete
      // binding and stays unusable (fail closed below when config opted in).
      if (suppliedPort === (deriveFn !== undefined)) {
        actionWritePort = null;
      } else if (suppliedPort) {
        actionWritePort = actionWrite.port ?? null;
      } else if (
        deriveFn !== undefined &&
        kernelCalendarBinding !== undefined &&
        (calendarConfig !== null || calendarBinding !== null)
      ) {
        // Owned AND injected compositions both expose the active selection:
        // the owned config selection or the injected binding selection. The
        // derived capability MUST name the server-registered instance id
        // (`kernelCalendarBinding`, verified above for injected bindings and
        // registered here for owned ones); the exact-identity check below
        // still fails closed on any mismatch.
        const selection =
          calendarConfig !== null
            ? calendarConfig.selection
            : calendarBinding?.selection;
        if (selection !== undefined) {
          actionWritePort = deriveFn({
            connectorInstanceId: kernelCalendarBinding.connectorInstanceId,
            calendarId: selection.calendarId,
            ...(selection.account === undefined
              ? {}
              : { account: selection.account }),
          });
        }
      }
    }
    let actionsEnabled = false;
    // M6 create-only normal start: a genuinely configured create path (the
    // selected host-owned create profile, validated above, or an injected
    // create binding together with the explicit config triple) satisfies
    // the write opt-in WITHOUT a separate reschedule binding. A bare
    // createEnabled flag with no usable binding is not intent and keeps the
    // old fail-closed behavior below; reschedule-only compositions without
    // any create intent are unchanged.
    const createIntent =
      createProfile !== null ||
      (config.actions.optIn === true &&
        config.actions.writeEnabled === true &&
        config.actions.createEnabled === true &&
        (options.actionCreateBinding ?? null) !== null);
    if (
      actionConfigEnabled &&
      actionWritePort === null &&
      writeProfile === null &&
      !createIntent
    ) {
      // Config opted in without a usable write binding (absent binding, or
      // a binding supplying both/neither of port/derivePort): an incomplete
      // opt-in and fails closed BEFORE listen (never a silent disable).
      throw new ServerConfigError(
        "action write binding does not match the active calendar binding",
      );
    }
    if (actionWritePort !== null) {
      const capability = CalendarActionWriteCapabilitySchema.safeParse(
        actionWritePort.capability,
      );
      const matchesActiveCalendar =
        kernelCalendarBinding !== undefined &&
        calendarTargetStore !== undefined &&
        capability.success &&
        capability.data.connectorInstanceId ===
          kernelCalendarBinding.connectorInstanceId;
      if (actionConfigEnabled) {
        // Config opted in: an unusable/mismatched binding is an incomplete
        // opt-in and fails closed BEFORE listen (never a silent disable).
        if (!matchesActiveCalendar) {
          throw new ServerConfigError(
            "action write binding does not match the active calendar binding",
          );
        }
        actionsEnabled = true;
      }
      // Config disabled: any injected port is simply never used (no staging,
      // no approval, no strategy, no external write).
    }

    // M6 create gate (explicit `createEnabled` AND the reschedule pair AND
    // a trusted create binding on the active Calendar instance — never
    // implied by the old flags). Disabled compositions never adopt the
    // binding below: no derive call, no capability read, no use.
    const actionCreate = options.actionCreateBinding ?? null;
    const createConfigAllowed =
      config.actions.optIn === true &&
      config.actions.writeEnabled === true &&
      config.actions.createEnabled === true;
    let actionCreatePort: CalendarCreateWritePort | null = null;
    if (createConfigAllowed && actionCreate !== null) {
      const suppliedCreatePort = actionCreate.port !== undefined;
      const deriveCreateFn =
        typeof actionCreate.derivePort === "function"
          ? actionCreate.derivePort
          : undefined;
      // Exactly ONE of the two: supplying BOTH or NEITHER stays unusable
      // (NEITHER/BOTH already fail closed in the pre-DB preflight above;
      // this keeps the post-DB gate total under the same rule).
      if (suppliedCreatePort === (deriveCreateFn !== undefined)) {
        actionCreatePort = null;
      } else if (suppliedCreatePort) {
        actionCreatePort = actionCreate.port ?? null;
      } else if (
        deriveCreateFn !== undefined &&
        kernelCalendarBinding !== undefined &&
        (calendarConfig !== null || calendarBinding !== null)
      ) {
        const selection =
          calendarConfig !== null
            ? calendarConfig.selection
            : calendarBinding?.selection;
        if (selection !== undefined) {
          actionCreatePort = deriveCreateFn({
            connectorInstanceId: kernelCalendarBinding.connectorInstanceId,
            calendarId: selection.calendarId,
            ...(selection.account === undefined
              ? {}
              : { account: selection.account }),
          });
        }
      }
    }
    let createEnabled = false;
    if (actionCreatePort !== null) {
      const createCapability = CalendarCreateWriteCapabilitySchema.safeParse(
        actionCreatePort.capability,
      );
      const createMatchesActiveCalendar =
        kernelCalendarBinding !== undefined &&
        calendarTargetStore !== undefined &&
        createCapability.success &&
        createCapability.data.connectorInstanceId ===
          kernelCalendarBinding.connectorInstanceId;
      if (createConfigAllowed) {
        // Create opted in: an unusable/mismatched binding is an incomplete
        // opt-in and fails closed BEFORE listen (never a silent disable,
        // never a fallback to the reschedule binding).
        if (!createMatchesActiveCalendar) {
          throw new ServerConfigError(
            "action create binding does not match the active calendar binding",
          );
        }
        createEnabled = true;
      }
      // Create disabled: any injected create port is simply never used (no
      // staging, no approval, no strategy, no external insert).
    }
    if (
      createConfigAllowed &&
      actionCreate !== null &&
      actionCreatePort === null
    ) {
      // Create opted in with an injected binding that resolved to no usable
      // port (a `derivePort` that returned null, or an explicit null port):
      // an incomplete opt-in — fail closed BEFORE listen, never a silently
      // disabled create surface. A non-null port with a null/invalid
      // capability already fails closed above.
      throw new ServerConfigError(
        "action create binding does not match the active calendar binding",
      );
    }

    // M6 host-owned dedicated create port (normal startup, no injection).
    // Composes the DEDICATED create port from the owned create connector
    // above (single `create-event` call per consumed grant, no retry). The
    // readonly and reschedule connectors are never widened or rebound.
    if (createProfile !== null) {
      const createConnector = ownedCreateMcp;
      if (
        createConnector === undefined ||
        kernelCalendarBinding === undefined ||
        calendarTargetStore === undefined
      ) {
        throw new ServerConfigError(
          "action create binding does not match the active calendar binding",
        );
      }
      if (!createConfigAllowed) {
        throw new ServerConfigError(
          "create write profile requires action create opt-in",
        );
      }
      const activeInstanceId = kernelCalendarBinding.connectorInstanceId;
      const hostCreatePort = createCreateWritePort({
        connectorInstanceId: activeInstanceId,
        caller: {
          callTool: (
            upstreamTool: string,
            args: unknown,
            signal?: AbortSignal,
          ) => createConnector.callTool(upstreamTool, args, signal),
        },
        upstreamTool: "create-event",
      });
      const hostCreateCapability =
        CalendarCreateWriteCapabilitySchema.safeParse(
          hostCreatePort.capability,
        );
      if (
        !hostCreateCapability.success ||
        hostCreateCapability.data.connectorInstanceId !== activeInstanceId
      ) {
        throw new ServerConfigError(
          "action create binding does not match the active calendar binding",
        );
      }
      actionCreatePort = hostCreatePort as unknown as CalendarCreateWritePort;
      createEnabled = true;
    }

    // Repository (with its SINGLE shared proposal stager) is constructed here
    // so `writeEnabled` is exactly the triple-gated value above and
    // `createEnabled` is exactly the M6 create-gated value above. When memory
    // is configured the intake hooks re-wrap THIS gated repo (the pre-gate
    // baseRepo wrapper above is superseded here, never shared onward). A
    // selected host-owned write profile implies the config pair already
    // (enforced in the pre-DB preflight), so the stager is enabled for it
    // here; the dedicated port itself is composed immutably from this
    // repository below.
    const gatedRepo = createKernelRepository(
      handle.raw,
      actionsEnabled || writeProfile !== null || createEnabled
        ? {
            actionProposals: {
              ...(actionsEnabled || writeProfile !== null
                ? { writeEnabled: true }
                : {}),
              ...(createEnabled
                ? { writeEnabled: true, createEnabled: true }
                : {}),
            },
          }
        : {},
    );
    if (memory !== null) {
      repo = wrapRepoWithMemoryIntake(gatedRepo, memory);
    } else {
      repo = gatedRepo;
    }
    // AV shadow priority composition (server-owned): the gated rebuild above
    // supersedes the pre-gate repo object, so re-apply the foreground-abort
    // + settlement-wake wrapper HERE, outside the memory intake wrapper, on
    // the repo the app/engine actually share. Without this, accepted
    // foreground work never aborts the shadow's OWN call and run settlement
    // never re-wakes eligible pending jobs (the worker only wakes on explicit
    // requests). The shadow service itself keeps operating on the same
    // database through its creation-time repo reference.
    if (shadow !== null) {
      const activeShadow = shadow;
      repo = wrapRepoWithShadowPriority(repo, activeShadow);
    }
    // AV05 recovery-rebuild rule (PR42 pattern preserved): the gated repo
    // above supersedes the pre-gate object, so re-apply the notification
    // wake wrapper OUTSIDE the memory/shadow wrappers on the repo the app
    // and engine actually share. Without this, HTTP-committed mutations
    // and engine run settlement never re-drive the projector.
    if (notifications !== null) {
      const activeNotifications = notifications;
      repo = wrapRepoWithNotifications(repo, activeNotifications);
    }
    // Conversation learning: independent opt-in (COMPANION_LEARNING_JSON).
    // Reflection hooks observe the final repo; approved-lesson recall is
    // injected into the agent below. The store is private and closed on
    // every shutdown/failure path.
    if (config.learning !== null) {
      learning = createLearningService({
        storePath: config.learning.dbPath,
        repo,
        gateway: modelGateway,
        model: modelName,
        logger,
        now,
        // Same shared background slot as memory extraction and shadow: a
        // busy/closed gate (or an admitted foreground run) skips this
        // optional reflection instead of competing for the local model.
        background: backgroundResource,
      });
      learning.start();
      repo = wrapRepoWithLearningIntake(repo, learning);
      logger.info("server.learning_ready", { status: 1 });
    }

    // Self-improvement loop observer (P2): independent of the learning
    // service. One bounded call per failed run, gated by the shared
    // background slot, the global pause and `learning_frozen`.
    reflect = createReflectService({
      repo,
      gateway: modelGateway,
      model: modelName,
      logger,
      now,
      background: backgroundResource,
      selfLoop: config.selfLoop,
      trialProfile:
        config.trial === null
          ? null
          : {
              available: config.trial.available,
              enabled: config.trial.enabled,
              mandatoryChecks: [...config.trial.mandatoryChecks],
              configFingerprint: config.trial.configFingerprint,
              sourceRevision: config.trial.sourceRevision,
              currentModel: config.trial.currentModel,
              disclosedWholeRepoRead: config.trial.disclosedWholeRepoRead,
              timeoutMs: config.trial.timeoutMs,
              maxOutputBytes: config.trial.maxOutputBytes,
              allowedPaths: [...config.trial.allowedPaths],
              modelRoute: config.trial.modelRoute,
            },
      workspaceAlias: config.trial?.workspaceAlias ?? null,
      timeZone: config.timeZone,
    });
    reflect.start();
    repo = wrapRepoWithReflect(repo, reflect);

    // Opt-in AGORA composition (COMPANION_AGORA_JSON). The store exists
    // whenever the config is present, independent of Web/Markdown/memory.
    // Read tools plus session-bound proposal/status/send tools share the
    // SAME durable private store the operator CLI uses; no register/approve/
    // reject model surface is added and the host stays fixed.
    let agoraRegistrations: readonly ToolRegistration[] = [];
    if (config.agora !== null) {
      const agoraConfig = config.agora;
      agoraStore = createAgoraStore({
        path: agoraConfig.dbPath,
        minWriteIntervalMs: agoraConfig.minWriteIntervalMs,
        hostApiKey: agoraApiKey,
        transport:
          options.agoraTransport ??
          createAgoraHttpTransport({
            timeoutMs: agoraConfig.timeoutMs,
            maxResponseBytes: agoraConfig.maxResponseBytes,
          }),
      });
      agoraRegistrations = createAgoraToolRegistrations({
        store: agoraStore,
        repo,
        clock: { now },
        ...(executionRecorder === undefined
          ? {}
          : { recorder: executionRecorder }),
      });
      logger.info("server.agora_ready", {
        status: agoraRegistrations.length,
      });
    }

    // M5 host-owned dedicated port (normal startup, no injection). The
    // conditional etag resolves concretely from the REPOSITORY-immutable
    // committed grant (execution/proposal/hash -> `expected_revision` read
    // back here, never the latest resource and never a host-prepared map):
    // the stored triple must equal the grant triple exactly and the stored
    // revision must carry a real source-etag basis, otherwise null — a safe
    // definite rejection with NO dispatch. Single owned write MCP lifecycle
    // (lazy, no resend, `["write"]` only); the readonly connector/profile
    // above is never widened or rebound.
    if (writeProfile !== null) {
      const writeConnector = ownedWriteMcp;
      if (
        writeConnector === undefined ||
        kernelCalendarBinding === undefined ||
        calendarTargetStore === undefined
      ) {
        throw new ServerConfigError(
          "action write binding does not match the active calendar binding",
        );
      }
      const activeInstanceId = kernelCalendarBinding.connectorInstanceId;
      const resolveExpectedEtag = (grant: {
        readonly executionId: string;
        readonly proposalId: string;
        readonly proposalHash: string;
        readonly expectedRevision: string;
      }): string | null => {
        let stored: {
          proposalHash: string;
          expectedRevision: string;
        } | null;
        try {
          stored = repo.readCommittedGrantRevision(
            grant.executionId,
            grant.proposalId,
          );
        } catch {
          return null;
        }
        if (stored === null) {
          return null;
        }
        if (stored.proposalHash !== grant.proposalHash) {
          return null;
        }
        if (stored.expectedRevision !== grant.expectedRevision) {
          return null;
        }
        if (!isSourceEtagBasis(stored.expectedRevision)) {
          return null;
        }
        return stored.expectedRevision;
      };
      const hostPort = createRescheduleWritePort({
        connectorInstanceId: activeInstanceId,
        caller: {
          callTool: (
            upstreamTool: string,
            args: unknown,
            signal?: AbortSignal,
          ) => writeConnector.callTool(upstreamTool, args, signal),
        },
        upstreamTool: "reschedule-event",
        resolveExpectedEtag,
      });
      const hostCapability = CalendarActionWriteCapabilitySchema.safeParse(
        hostPort.capability,
      );
      if (
        !hostCapability.success ||
        hostCapability.data.connectorInstanceId !== activeInstanceId
      ) {
        throw new ServerConfigError(
          "action write binding does not match the active calendar binding",
        );
      }
      actionWritePort = hostPort as unknown as CalendarActionWritePort;
      actionsEnabled = true;
    }

    const needsMarkdownTools =
      config.markdownRoots.length > 0 ||
      calendarBinding !== null ||
      calendarConfig !== null ||
      actionsEnabled ||
      createEnabled;
    // Strict opt-in web search (SearXNG): registered only when the parsed
    // config is explicitly enabled with a base URL; disabled (unset) never
    // constructs the registration, so the model-facing tool list never
    // advertises `web.search`.
    const webSearchEnabled =
      config.webSearch.enabled === true &&
      config.webSearch.searxng_base_url !== undefined;
    if (
      needsMarkdownTools ||
      memory !== null ||
      webSearchEnabled ||
      agoraRegistrations.length > 0
    ) {
      // Agent-visible base: the M1/M6/memory registrations below are ALSO
      // the agent's base toolset. Captured here so the agent broker (built
      // later) reuses the exact same registrations plus the always-on
      // readonly autonomy tools, while `toolBroker` keeps its exact
      // existing composition.
      const registrations = needsMarkdownTools
        ? [
            ...createM1ToolRegistrations({
              db: handle.raw,
              repo,
              referenceManager,
              bindings: markdownBindings,
              ...(kernelCalendarBinding !== undefined
                ? { calendarBinding: kernelCalendarBinding }
                : {}),
              ...(calendarTargetStore !== undefined
                ? { calendarTargetStore }
                : {}),
            }),
          ]
        : [];
      if (actionsEnabled) {
        // Proposal-only: stages a proposal, never executes an external write.
        registrations.push(
          createCalendarRescheduleProposalRegistration({
            stager: repo.actionProposalsStager as ActionProposalStager,
          }),
        );
      }
      if (createEnabled) {
        // M6 proposal-only `calendar.create`: stages a targetless creation
        // on the host-owned active Calendar instance (never model input),
        // never executes an external insert. Requires the explicit
        // `createEnabled` gate above; reschedule-only hosts never reach here.
        const createSelection =
          calendarConfig !== null
            ? calendarConfig.selection
            : calendarBinding?.selection;
        if (
          kernelCalendarBinding !== undefined &&
          createSelection !== undefined
        ) {
          registrations.push(
            createCalendarCreateProposalRegistration({
              stager: repo.actionProposalsStager as ActionProposalStager,
              connectorInstanceId: kernelCalendarBinding.connectorInstanceId,
            }),
          );
        }
      }
      if (memory !== null) {
        // Explicit memory management tools (staging-only, no external-write
        // widening): the shared broker keeps the existing budgets; the
        // server-owned port stages mutations ONLY as durable outbox +
        // operation rows (the broker handler never performs a CLI mutation).
        const activeMemory = memory;
        const port: MemoryManagePort = {
          search: (input, options) =>
            activeMemory.searchMemories({
              sessionId: input.sessionId,
              runId: input.runId,
              query: input.query,
              limit: input.limit,
              ...(options?.signal !== undefined
                ? { signal: options.signal }
                : {}),
            }),
          stage: async (input, options): Promise<MemoryManageStageResult> => {
            let out: Awaited<
              ReturnType<typeof activeMemory.stageMemoryMutation>
            >;
            try {
              out = await activeMemory.stageMemoryMutation({
                sessionId: input.sessionId,
                runId: input.runId,
                kind: input.kind,
                searchId: input.searchId,
                ...(input.handle !== undefined ? { handle: input.handle } : {}),
                ...(input.correctionBody !== undefined
                  ? { correctionBody: input.correctionBody }
                  : {}),
                idempotencyKey: input.idempotencyKey,
                // Server-known model origin: the kernel handler hardcodes
                // false and model args carry no such field, so this can
                // never be smuggled to true from the model side.
                trustedSelection: false,
                ...(options?.signal !== undefined
                  ? { signal: options.signal }
                  : {}),
              });
            } catch (error) {
              if (
                typeof error === "object" &&
                error !== null &&
                (error as { name?: unknown }).name === "MemoryManageCancelled"
              ) {
                throw new ToolError("execution_cancelled");
              }
              throw error;
            }
            if (out.ok) {
              return {
                status: "staged",
                operationId: out.operationId,
                operationStatus: out.status,
              };
            }
            if (
              out.code === "needs_clarification" ||
              out.code === "target_not_found" ||
              out.code === "state_conflict"
            ) {
              return {
                status: out.code,
                candidates: [...(out.candidates ?? [])],
              };
            }
            if (out.code === "validation_error") {
              throw new ToolError("execution_failed");
            }
            if (out.code === "service_unavailable") {
              throw new ToolError("execution_failed");
            }
            throw new ToolError("execution_failed");
          },
        };
        registrations.push(createMemorySearchRegistration({ repo, port }));
        registrations.push(...createMemoryStageRegistrations({ repo, port }));
      }
      if (webSearchEnabled) {
        // Metadata-only `kind='web'` connector instance the registration is
        // bound to; the SearXNG endpoint itself never persists to the store.
        const webInstance = referenceManager.ensureWebConnectorInstance("web", {
          now: Date.now(),
        });
        registrations.push(
          createWebSearchRegistration({
            db: handle.raw,
            repo,
            referenceManager,
            connectorInstanceId: webInstance.id,
            config: config.webSearch,
          }),
        );
        logger.info("server.web_search_ready", { status: 1 });
      }
      // AGORA tools are configuration-gated exactly like Web search; they
      // reuse the same broker, budgets, audit and grant conventions.
      registrations.push(...agoraRegistrations);
      toolBroker = createToolBroker({
        db: handle.raw,
        repo,
        registrations,
        ...(executionRecorder === undefined ? {} : { executionRecorder }),
      });
      agentBaseRegistrations.push(...registrations);
      logger.info("server.markdown_ready", {
        status: registrations.length,
      });
      if (kernelCalendarBinding !== undefined) {
        // Counts only: never an upstream URL, calendar id or account label.
        logger.info("server.calendar_ready", { status: 1 });
      }
    }
    if (actionsEnabled) {
      // Counts only: no provider id, capability or connector detail is logged.
      logger.info("server.actions_ready", { status: 1 });
    }

    // C21 lifecycle: ONLY an adopted (actionsEnabled) EXPLICITLY owned
    // injected write port is shut down (after the engine drain, before the
    // DB close). A caller-owned port (default) is never closed by the
    // server, and a disabled composition never adopts the port at all.
    if (
      actionsEnabled &&
      actionWrite?.owned === true &&
      actionWrite.shutdown !== undefined
    ) {
      const shutdownFn = actionWrite.shutdown;
      ownedActionShutdown = async (): Promise<void> => {
        try {
          await shutdownFn();
        } catch {
          // The port's own cleanup is the caller's; never fail shutdown.
        }
      };
    }
    // M6 lifecycle: ONLY an adopted (createEnabled) EXPLICITLY owned
    // injected create port is shut down, same single-use semantics as the
    // write hook above. Caller-owned (default) or disabled compositions
    // are never closed by the server.
    if (
      createEnabled &&
      actionCreate?.owned === true &&
      actionCreate.shutdown !== undefined
    ) {
      const shutdownFn = actionCreate.shutdown;
      const prevHook = ownedActionShutdown;
      ownedActionShutdown = async (): Promise<void> => {
        try {
          if (prevHook !== undefined) {
            await prevHook();
          }
        } catch {
          // Best effort; continue with the create hook below.
        }
        try {
          await shutdownFn();
        } catch {
          // The port's own cleanup is the caller's; never fail shutdown.
        }
      };
    }
    // M2 (opt-in): when a gateway resolved above, register the agent under
    // m0-default before engine.start/listen. The agent reuses the M1
    // ToolBroker composition (or a private broker when no Markdown roots
    // exist and toolBroker stays null) PLUS the four strictly-readonly
    // autonomy tools (`purpose.list` / `purpose.open` / `task.list` /
    // `task.open`), registered regardless of Markdown roots or memory
    // configuration: without roots the agent broker contains exactly
    // those four. With memory configured the agent additionally gets the
    // bounded pre-answer recall hook (fail-open memoryless otherwise).
    // No model gateway => empty registry: runs fail closed with a fixed
    // code instead of producing fake LLM output. No direct model endpoint
    // is added; only counts are logged (never URLs/keys).
    //
    // PR-2 ephemeral deltas: one process-wide bus carries provisional
    // model progress (reasoning/draft/usage) from the agent strategy to
    // open run SSE streams. SSE-only, never persisted, never replayed.
    const modelDeltaBus = new ModelDeltaBus();
    const registry = new StrategyRegistry();
    if (modelGateway !== null) {
      // AV autonomy read tools: SELECT-only over the runtime session's
      // owned records (session derived from the calling run, never model
      // input). Same existing broker budgets, no widening, no mutations.
      // AV03 proposal tools: proposal-only staging of inferred drafts
      // (purpose.propose / task.propose); the model stages but never
      // creates, and approval lives outside it. Same budgets, no new step.
      // AV04 learning tools: read-only list/open plus proposal-only
      // learning.propose (staged pending, human accept/reject outside).
      // AV03 handoff tools: read-only handoff.list/open only (NO model
      // write tool exists anywhere; create/dispatch/verify/attempts are
      // human HTTP only).
      // trial.propose exists only when the frozen trial profile exists; it
      // stages a DATA-only trial through the same repository stager the
      // human HTTP route uses (approval stays human-only).
      const trialProposalRegistrations =
        config.trial === null
          ? []
          : createTrialProposalRegistrations({
              repo,
              profile: {
                available: config.trial.available,
                enabled: config.trial.enabled,
                mandatoryChecks: [...config.trial.mandatoryChecks],
                configFingerprint: config.trial.configFingerprint,
                sourceRevision: config.trial.sourceRevision,
                currentModel: config.trial.currentModel,
                disclosedWholeRepoRead: config.trial.disclosedWholeRepoRead,
                timeoutMs: config.trial.timeoutMs,
                maxOutputBytes: config.trial.maxOutputBytes,
                allowedPaths: [...config.trial.allowedPaths],
                modelRoute: config.trial.modelRoute,
              },
              workspaceAlias: config.trial.workspaceAlias,
              now,
            });
      const agentBroker = createToolBroker({
        db: handle.raw,
        repo,
        registrations: [
          ...agentBaseRegistrations,
          ...createAutonomyReadRegistrations({ repo }),
          ...createConversationProposalRegistrations({ repo }),
          ...createLearningRegistrations({ repo }),
          ...createHandoffRegistrations({ repo }),
          ...trialProposalRegistrations,
        ],
        ...(executionRecorder === undefined ? {} : { executionRecorder }),
      });
      registry.register(
        AGENT_STRATEGY_NAME,
        createAgentStrategy({
          db: handle.raw,
          repo,
          broker: agentBroker,
          gateway: modelGateway,
          model: modelName,
          systemPrompt: () => mainPersona.get()?.instructions ?? null,
          // MAIN conversation only: the configured provider-side thinking
          // budget is forwarded on every agent step/repair request. Auxiliary
          // memory/voice/learning calls keep their own reasoning-off requests.
          ...(config.model !== null &&
          config.model.reasoningBudgetTokens !== undefined
            ? { reasoningBudgetTokens: config.model.reasoningBudgetTokens }
            : {}),
          ...(memory !== null ? { memory: memory.recallHook } : {}),
          ...(learning !== null ? { learning: learning.recallHook } : {}),
          ...(executionRecorder === undefined ? {} : { executionRecorder }),
          ...(voiceLayer === undefined ? {} : { voice: voiceLayer }),
          // PR-2: forward provisional step deltas to the ephemeral bus.
          // `content` pieces are intentionally dropped: free text is never
          // an answer (answer.submit terminal protocol), and no contract
          // type exists for it. Reasoning/draft/usage map to the additive
          // delta events; invalid pieces drop inside the bus (never throw
          // here, never logged with content).
          onModelDelta: (delta: AgentModelDelta): void => {
            try {
              const piece = delta.delta;
              if (piece.kind === "reasoning") {
                modelDeltaBus.publishPiece({
                  runId: delta.runId,
                  step: delta.step,
                  kind: "reasoning",
                  text: piece.text,
                  now: now(),
                });
              } else if (piece.kind === "draft") {
                modelDeltaBus.publishPiece({
                  runId: delta.runId,
                  step: delta.step,
                  kind: "draft",
                  text: piece.text,
                  now: now(),
                });
              } else if (piece.kind === "usage") {
                modelDeltaBus.publishUsage({
                  runId: delta.runId,
                  step: delta.step,
                  promptTokens: piece.inputTokens,
                  completionTokens: piece.outputTokens,
                  elapsedMs: delta.elapsedMs,
                  now: now(),
                });
              }
            } catch {
              // Best effort: progress routing never fails the strategy.
            }
          },
          // Safe model-step failure observability: fixed M2/answer reason
          // codes plus optional gateway code/cause and numeric HTTP status
          // (never model text, args, bodies, headers, prompts, reasoning).
          onModelStepFailed: (failure): void => {
            try {
              logger.warn("model.step.failed", {
                runId: failure.runId,
                step: failure.step,
                ...(failure.durationMs === undefined
                  ? {}
                  : { durationMs: failure.durationMs }),
                ...(failure.reason === undefined
                  ? {}
                  : { reason: failure.reason }),
                ...(failure.gatewayErrorCode === undefined
                  ? {}
                  : { gatewayErrorCode: failure.gatewayErrorCode }),
                ...(failure.invalidResponseCause === undefined
                  ? {}
                  : { invalidResponseCause: failure.invalidResponseCause }),
                ...(failure.httpStatus === undefined
                  ? {}
                  : { httpStatus: failure.httpStatus }),
              });
            } catch {
              // Best effort: observability never fails the strategy.
            }
          },
          // One transient retry audit: fixed step/delay plus either the
          // numeric HTTP status or the fixed connection cause. Never model
          // text, bodies, headers, prompts, or reasoning.
          onModelStepRetried: (retry): void => {
            try {
              logger.warn("model.step.retried", {
                runId: retry.runId,
                step: retry.step,
                delayMs: retry.delayMs,
                ...(retry.invalidResponseCause === undefined
                  ? {}
                  : { invalidResponseCause: retry.invalidResponseCause }),
                ...(retry.httpStatus === undefined
                  ? {}
                  : { httpStatus: retry.httpStatus }),
              });
            } catch {
              // Best effort: observability never fails the strategy.
            }
          },
          // Tolerant citation handling: fixed count + reason codes only,
          // never citation ids or model text. The accepted answer is
          // unchanged apart from the dropped (reduced) evidence claims.
          onCitationsDropped: (dropped): void => {
            try {
              logger.warn("answer.citations_dropped", {
                runId: dropped.runId,
                step: dropped.step,
                dropped: dropped.dropped,
                reasons: dropped.reasons.join(","),
              });
            } catch {
              // Best effort: observability never fails the strategy.
            }
          },
        }),
      );
      logger.info("server.model_ready", {
        status: agentBroker.toolNames().length + 1,
      });
    }
    // C21: the deterministic M5 Action strategy over the SAME database:
    // existing ReferenceManager + ActionExecutionService, the authoritative
    // read port derived from the ACTIVE Calendar read binding + durable
    // private target store, the injected dedicated write port, and the
    // durable private target resolver. No model path, no placeholder port.
    // Registered when the reschedule triple gate opened above OR when the
    // M6 create gate opened (create-only normal start has no reschedule
    // binding: reschedule runs then fail closed through the real
    // preflight-failure terminal while create runs take the dedicated
    // flow), so an approval can never queue a Run with no strategy behind
    // it.
    const activeActionBindings =
      actionsEnabled &&
      actionWritePort !== null &&
      kernelCalendarBinding !== undefined &&
      calendarTargetStore !== undefined
        ? {
            port: actionWritePort,
            binding: kernelCalendarBinding,
            targetStore: calendarTargetStore,
          }
        : null;
    // M6 create seams: live ONLY when the explicit create gate opened
    // above (config triple + trusted create binding on the active
    // instance). The authoritative create read-back is a GET by the
    // stable insert id through the ACTIVE read binding (never a POST
    // fallback, never a resend); the selection is the host-owned active
    // calendar/account (never model input). Reschedule-only compositions
    // pass no create seams and create runs fail closed.
    const activeCreateSelection =
      calendarConfig !== null
        ? calendarConfig.selection
        : calendarBinding?.selection;
    const activeCreateBindings =
      createEnabled &&
      actionCreatePort !== null &&
      activeCreateSelection !== undefined &&
      kernelCalendarBinding !== undefined &&
      calendarTargetStore !== undefined
        ? {
            createPort: actionCreatePort,
            selection: {
              calendarId: activeCreateSelection.calendarId,
              ...(activeCreateSelection.account !== undefined
                ? { account: activeCreateSelection.account }
                : {}),
            },
          }
        : null;
    if (
      (activeActionBindings !== null || activeCreateBindings !== null) &&
      kernelCalendarBinding !== undefined &&
      calendarTargetStore !== undefined
    ) {
      const activeBinding = kernelCalendarBinding;
      const targetStore = calendarTargetStore;
      const readPort = createCalendarActionReadPort({
        db: handle.raw,
        binding: activeBinding.connector,
        targetStore,
        now,
      });
      const actionService = createActionExecutionService({
        db: handle.raw,
        referenceManager,
        preflightRead: readPort,
        targetStore,
        clock: now,
      });
      // AV05 P1: action receipts settle asynchronously inside the action
      // service (never through the repo wrapper). Wake the projector after
      // every receipt-settling terminal so urgent commitment notices
      // project without waiting for an unrelated mutation.
      if (notifications !== null) {
        const activeNotifications = notifications;
        const wakeAction = (): void => {
          try {
            activeNotifications.onActionSettled();
          } catch {
            // Best effort: the receipt already committed.
          }
        };
        const actionTerminalKeys = [
          "recordActionPreflightFailure",
          "recordActionPreflightBlocked",
          "cancelActionRun",
          "finishActionExecution",
          "finishCreateExecution",
          "recoverAbandonedActionRun",
          "validateAndRecoverActionRuns",
        ] as const;
        for (const key of actionTerminalKeys) {
          const fn = (actionService as unknown as Record<string, unknown>)[key];
          if (typeof fn !== "function") continue;
          const bound = (fn as (...a: never[]) => unknown).bind(actionService);
          (actionService as unknown as Record<string, unknown>)[key] = (
            ...args: never[]
          ) => {
            const out = bound(...args) as unknown;
            if (out !== null && typeof out === "object") {
              const applied = (out as { applied?: unknown }).applied;
              if (applied === false) return out;
            }
            wakeAction();
            return out;
          };
        }
      }
      const createRead: ActionCreateReadPort | undefined =
        activeCreateBindings === null
          ? undefined
          : {
              read: async (request, signal) => {
                if (signal?.aborted === true) {
                  throw new Error("calendar create read aborted");
                }
                if (
                  request.connectorInstanceId !==
                  activeBinding.connectorInstanceId
                ) {
                  return { status: "schema_invalid" };
                }
                let getResult: Awaited<
                  ReturnType<typeof activeBinding.connector.get>
                >;
                try {
                  getResult = await activeBinding.connector.get(
                    {
                      calendarId: request.calendarId,
                      eventId: request.stableEventId,
                      ...(request.account !== undefined
                        ? { account: request.account }
                        : {}),
                    },
                    signal === undefined ? undefined : { signal },
                  );
                } catch {
                  return { status: "unavailable" };
                }
                if (!getResult.ok) {
                  const code = getResult.code;
                  if (
                    code === "mcp_schema_mismatch" ||
                    code === "calendar_response_invalid" ||
                    code === "calendar_range_invalid"
                  ) {
                    return { status: "schema_invalid" };
                  }
                  return { status: "unavailable" };
                }
                const observation = toCalendarObservation(
                  getResult.event,
                  activeBinding.connectorInstanceId,
                  now(),
                );
                const title = observation.title;
                return {
                  status: "ok",
                  observation: {
                    connectorInstanceId: activeBinding.connectorInstanceId,
                    resourceCanonicalKey: getResult.event.canonicalKey,
                    title: title === null ? null : title.slice(0, 128),
                    text: observation.text.normalize("NFC"),
                    sourceRevision: observation.sourceRevision ?? null,
                    eventStatus: getResult.event.status,
                    observedAt: observation.observedAt,
                  },
                };
              },
            };
      registry.register(
        ACTION_STRATEGY_NAME,
        createActionStrategy({
          db: handle.raw,
          service: actionService,
          preflightRead: readPort,
          ...(activeActionBindings !== null
            ? {
                writePort: activeActionBindings.port,
                resolveTarget: createCalendarActionTargetResolver({
                  db: handle.raw,
                  targetStore,
                }),
              }
            : {}),
          ...(activeCreateBindings !== null && createRead !== undefined
            ? {
                createWritePort: activeCreateBindings.createPort,
                createRead,
                createSelection: activeCreateBindings.selection,
              }
            : {}),
        }),
      );
      if (activeCreateBindings !== null) {
        // Counts only: no provider id, capability or connector detail logged.
        logger.info("server.create_ready", { status: 1 });
      }
    }

    // Conversation -> plan -> standing-policy auto dispatch intake. Strict
    // opt-in (COMPANION_AUTODISPATCH_JSON) and default disabled. The service
    // only OBSERVES durable completions; it never spawns. A queued grant is
    // consumed by the existing TrialRunner poll loop below. Compose it on the
    // final repo BEFORE RunEngine so the engine's completeRun is observed.
    if (options.autodispatch !== undefined) {
      autodispatch = options.autodispatch;
    } else if (config.autodispatch?.enabled === true && config.trial !== null) {
      const adTrial = config.trial;
      const adProfile = {
        available: adTrial.available,
        enabled: adTrial.enabled,
        mandatoryChecks: [...adTrial.mandatoryChecks],
        configFingerprint: adTrial.configFingerprint,
        sourceRevision: adTrial.sourceRevision,
        currentModel: adTrial.currentModel,
        disclosedWholeRepoRead: adTrial.disclosedWholeRepoRead,
        timeoutMs: adTrial.timeoutMs,
        maxOutputBytes: adTrial.maxOutputBytes,
        allowedPaths: [...adTrial.allowedPaths],
        modelRoute: adTrial.modelRoute,
      };
      autodispatch = createAutodispatchService({
        repo,
        config: config.autodispatch,
        runtimeDir: adTrial.runner.xdgRuntimeDir,
        profile: adProfile,
        background: backgroundResource,
        ...(modelGateway !== null && modelName !== null
          ? { gateway: modelGateway, model: modelName }
          : {}),
        maxOutputTokens: config.autodispatch.caps.maxOutputTokens,
        logger,
        now,
      });
    }
    if (autodispatch !== null) {
      repo = wrapRepoWithAutodispatchIntake(repo, autodispatch);
      logger.info("server.autodispatch_ready", { status: 1 });
    }

    engine = new RunEngine({
      db: handle.raw,
      repo,
      registry,
    });
    const recovery = engine.start();
    logger.info("server.recovered", {
      status: recovery.abandoned + recovery.cancelled,
    });
    // Memory service starts after engine recovery: crash-recovered pending
    // jobs drain with stable keys before the idle timer arms.
    if (memory !== null) {
      memory.start();
    }
    if (spontaneous !== null) {
      spontaneous.start();
    }
    // Shadow worker starts after engine recovery (reconciled restart state
    // is already paused + held above): NO automatic job pickup — only
    // meaningful new state (or a new explicit request) wakes it.
    if (shadow !== null) {
      shadow.start();
    }
    // Notification projector starts after engine recovery: startup ingest
    // from the migration-14 baselines + derived deadline rebuild (no
    // old-deadline catchup, no mass-notify of history), then armed on
    // committed writes + the single deadline timer.
    if (notifications !== null) {
      notifications.start();
    }

    const activeShadowWake = shadow;
    // Root-side trial runner (trials enabled only): constructed with the
    // SAME model gateway instance + model name the agent uses
    // (createModelGateway above), the repo facade, and the engine
    // liveness signal `engine.inflightCount() > 0` as isForegroundBusy
    // (the actual foreground/engine activity signal: RunEngine owns the
    // in-flight strategy set the agent runs under). Boot recovery settles
    // claimed grants from a previous process (never kills). An injected
    // `options.trialRunner` (tests) wins over construction.
    // grant-approve event hook on the app controls object, so the timer is
    // the only scheduler (no second trigger exists to double-schedule).
    if (options.trialRunner !== undefined) {
      trialRunner = options.trialRunner;
    } else if (config.trial !== null) {
      if (config.model === null || modelGateway === null) {
        throw new ServerConfigError("trial config requires model config");
      }
      const trialConfig = config.trial;
      // The trial profile freezes currentModel at approval/claim time while
      // the relay executes fixedModel from COMPANION_MODEL_JSON: a mismatch
      // would run an approved trial against a different model. Fail closed.
      if (trialConfig.currentModel !== modelName) {
        throw new ServerConfigError(
          "trial currentModel must match model config",
        );
      }
      const runnerGateway = modelGateway;
      const runnerModel = modelName;
      const runnerProfile = {
        available: trialConfig.available,
        enabled: trialConfig.enabled,
        mandatoryChecks: [...trialConfig.mandatoryChecks],
        configFingerprint: trialConfig.configFingerprint,
        sourceRevision: trialConfig.sourceRevision,
        currentModel: trialConfig.currentModel,
        disclosedWholeRepoRead: trialConfig.disclosedWholeRepoRead,
        timeoutMs: trialConfig.timeoutMs,
        maxOutputBytes: trialConfig.maxOutputBytes,
        allowedPaths: [...trialConfig.allowedPaths],
        modelRoute: trialConfig.modelRoute,
      };
      const runnerEngine = engine;
      const autodispatchConfig = config.autodispatch;
      trialRunner = new TrialRunner({
        repo,
        config: {
          nodeRealpath: trialConfig.runner.nodeRealpath,
          bridgeScriptPath: trialConfig.runner.bridgeScriptPath,
          bridgeConfigTemplatePath: trialConfig.runner.bridgeConfigTemplatePath,
          sourceRepoPath: trialConfig.sourceRepoPath,
          systemctlRealpath: trialConfig.runner.systemctlRealpath,
          xdgRuntimeDir: trialConfig.runner.xdgRuntimeDir,
          workspaceAlias: trialConfig.workspaceAlias,
          profile: runnerProfile,
          relayCaps: { ...trialConfig.runner.relay },
          fixedModel: runnerModel,
          gateway: runnerGateway,
          observe: { ...trialConfig.runner.observe },
          timeZone: config.timeZone,
          ...(autodispatchConfig !== null
            ? {
                resolveMaterialization: (input: {
                  sessionId: string;
                  executionId: string;
                  proposalId: string;
                }) =>
                  resolveAutodispatchMaterialization(
                    repo,
                    {
                      workspaceAlias: autodispatchConfig.workspaceAlias,
                      sourceRoot: autodispatchConfig.sourceRoot,
                      dependencyRoot: autodispatchConfig.dependencyRoot,
                      checks: autodispatchConfig.checks,
                      runtimeDir: trialConfig.runner.xdgRuntimeDir,
                    },
                    input,
                  ),
              }
            : {}),
        },
        isForegroundBusy: () => runnerEngine.inflightCount() > 0,
        logger,
        createRelay: (sockPath: string, caps) =>
          new TrialModelRelay({
            sockPath,
            gateway: runnerGateway,
            fixedModel: runnerModel,
            // Enforce the host runner static ceiling over the execution
            // budget; the intersection never widens the granted policy.
            caps: narrowTrialModelRelayCaps(trialConfig.runner.relay, caps),
            logger,
          }),
      });
    }
    if (trialRunner !== null) {
      await trialRunner.recoverOnBoot();
      // Foreground preemption: when a user chat run starts (repo intake),
      // revoke the runner relay — hooked at the same place foreground
      // activity is signalled (the repo postMessage/postRetry intake hook,
      // cf. the memory intake wrapper above). The runner's own run loop
      // additionally revokes on every FG-busy poll.
      const activeRunner = trialRunner;
      const innerRepo = repo;
      const notifyTrialForeground = (): void => {
        try {
          activeRunner.revokeForForeground();
        } catch {
          // Best effort: intake never fails on the revoke.
        }
      };
      repo = {
        ...innerRepo,
        postMessage: ((...args: never[]) => {
          notifyTrialForeground();
          return (innerRepo.postMessage as (...a: never[]) => unknown)(...args);
        }) as KernelRepository["postMessage"],
        postRetry: ((...args: never[]) => {
          notifyTrialForeground();
          return (innerRepo.postRetry as (...a: never[]) => unknown)(...args);
        }) as KernelRepository["postRetry"],
      };
    }

    // Adoption crash recovery: this process owns no adoption attempt, so any
    // row still 'pending' was orphaned by a previous process (its temp
    // worktree is gone with the OS tmp cleanup). Settle it as a fixed
    // 'interrupted' failure and prune leftover worktree metadata. Best
    // effort: recovery never blocks or fails startup.
    const adoptionConfig = config.trial?.adoption ?? null;
    if (adoptionConfig !== null) {
      try {
        const interrupted = repo.recoverInterruptedTrialAdoptions(now());
        if (interrupted > 0) {
          logger.warn("trial.adoption.recovered", {});
        }
      } catch {
        logger.warn("trial.adoption.recover_failed", {});
      }
      await pruneTrialAdoptionWorktrees(adoptionConfig.repoPath);
    }

    // Slice (b) remote session wiring (enabled only): the SHA-256 token
    // store lives in the migrated kernel DB (table `remote_sessions`,
    // migration 0023 — tokens themselves are never stored); the verifier
    // re-reads the password file per attempt so rotation needs no
    // restart, and any unreadable file answers a uniform login failure
    // (never a distinct error). The global failure/lockout counter is
    // SQLite-backed too (`remote_login_lockout`, migration 0024) so an
    // auto-deploy restart cannot clear a brute-force lockout. Disabled
    // remote wires nothing.
    const remotePasswordFile =
      config.remote.enabled === true ? config.remote.passwordFile : null;
    const remoteStore =
      remotePasswordFile !== null && handle !== undefined
        ? createSqliteRemoteSessionStore(handle.raw)
        : null;
    const remotePassword =
      remotePasswordFile !== null
        ? {
            verify: (password: string): boolean => {
              try {
                const record = loadRemotePasswordRecordSync(remotePasswordFile);
                return verifyPasswordAgainstRecord(password, record);
              } catch {
                return false;
              }
            },
          }
        : null;
    const remoteLoginLimiter =
      remotePasswordFile !== null && handle !== undefined
        ? createSqliteRemoteLoginRateLimiter(handle.raw, {
            maxFailures: config.remote.maxFailures,
            lockoutMs: config.remote.lockoutMs,
          })
        : null;
    const personaChatStore = createPersonaChatStore({ db: handle.raw });
    // Autotalk's local side: the same configured gateway/model as the agent.
    const personaGateway = modelGateway;
    const providerKeys = createProviderKeyStore({
      filePath: join(dirname(config.dbPath), PROVIDER_KEYS_FILE_NAME),
      env: config.personaProviders,
    });
    const mainChat =
      engine === undefined || modelGateway === null
        ? undefined
        : createMainAgentChat({ repo, engine, now });
    const personaChat = {
      store: personaChatStore,
      service: createPersonaChatService({
        store: personaChatStore,
        keys: providerKeys.keys,
        ...(mainChat !== undefined ? { mainChat } : {}),
        now,
        acquireLocal: () => {
          const reservation = backgroundResource.tryAcquire(
            BACKGROUND_OWNER_AUTOTALK,
          );
          return reservation === null
            ? null
            : () => backgroundResource.release(reservation);
        },
        ...(personaGateway !== null
          ? {
              localChat: async (
                messages: readonly { role: ChatRole; content: string }[],
                maxOutputTokens: number,
              ) =>
                (
                  await personaGateway.chat(
                    {
                      model: modelName,
                      messages: [...messages],
                      tools: [],
                      maxOutputTokens,
                      reasoning: "off",
                    },
                    { signal: AbortSignal.timeout(60_000) },
                  )
                ).text,
            }
          : {}),
      }),
    };
    monitor = createMonitorSampler({ now });
    const { app, controls } = createApp({
      config,
      repo,
      engine,
      logger,
      now,
      monitor,
      assets: loadUiAssets(),
      actionsEnabled,
      createEnabled,
      // Same durable opt-in store as the model tools; absent config means
      // every AGORA review route stays a fixed 404.
      ...(agoraStore !== undefined ? { agora: agoraStore } : {}),
      // PR-2 ephemeral deltas: multiplexed on run SSE streams only (never
      // persisted, never replayed, polling ignores them).
      modelDeltas: modelDeltaBus,
      diary: diaryStore,
      dayActivity,
      ...(memory !== null ? { memory } : {}),
      sessionPresence,
      ...(learning !== null ? { learningStore: learning.store } : {}),
      personaChat,
      providerKeys,
      mainPersona,
      // Human STOP aborts only this service's owned in-flight intake; the
      // narrow app port never kills a worker/global process.
      ...(autodispatch !== null
        ? {
            autodispatchForeground: (): void => {
              autodispatch?.notifyForeground();
            },
          }
        : {}),
      ...(remoteStore !== null &&
      remotePassword !== null &&
      remoteLoginLimiter !== null
        ? { remoteStore, remotePassword, remoteLoginLimiter }
        : {}),
      ...(activeShadowWake !== null
        ? {
            shadowWake: (): void => {
              try {
                activeShadowWake.wake();
              } catch {
                // Best effort: wake never throws into the caller.
              }
            },
          }
        : {}),
      // Committed control changes (pause OR resume, including a
      // replayed old resume): the worker reads the ACTUAL control
      // state and aborts its OWN in-flight call when paused, so a
      // pure STOP aborts model/recall work with no foreground chat.
      // The memory service is deliberately NOT hooked here (I03-09):
      // memory writes and cultivation keep running while paused — the
      // shared background gate is closed by shutdown only. The worker's
      // read is live-state and never throws into the committed command.
      ...(activeShadowWake !== null
        ? {
            shadowControlChanged: (): void => {
              try {
                activeShadowWake?.notifyControl();
              } catch {
                // Best effort: notify never throws into the caller.
              }
            },
          }
        : {}),
    });
    const activeEngine = engine;
    const activeHandle = handle;
    let server: ListenerHandle;
    try {
      server = await new Promise<ListenerHandle>(
        (resolvePromise, rejectPromise) => {
          let settled = false;
          let listener: ListenerHandle | undefined;
          try {
            listener = serve(
              { fetch: app.fetch, port: config.port, hostname: config.host },
              (info) => {
                if (!settled) {
                  settled = true;
                  logger.info("server.listening", { port: info.port });
                  notifySupervisor({
                    type: "companion-ready",
                    port: info.port,
                  });
                  if (listener !== undefined) {
                    resolvePromise(listener);
                  } else {
                    rejectPromise(new Error("listener unavailable"));
                  }
                }
              },
            ) as unknown as ListenerHandle;
            if (listener !== undefined) {
              startedListener = listener;
            }
          } catch (error) {
            rejectPromise(error);
            return;
          }
          listener?.on("error", (error: unknown) => {
            if (!settled) {
              settled = true;
              rejectPromise(error);
            }
          });
        },
      );
    } catch (listenError) {
      // AV07: genuine failure signal BEFORE any cleanup, so the supervisor
      // never mistakes silence for readiness. A port collision
      // (`address_in_use`) degrades to bounded retry on the supervisor side —
      // the foreign listener is never touched.
      notifySupervisor({
        type: "companion-failed",
        status: childFailedStatusForError(listenError),
      });
      // Listen failed: stop the shadow worker FIRST (its in-flight gateway
      // call aborts and is awaited: no orphan model calls), then the trial
      // runner (revoke + close + bounded bridge-exit await), then the memory
      // service (its crash-recovered CLI children and timer must not outlive
      // the rejected startup or touch the repo/DB after close), then drain
      // the started engine, stop the owned Calendar connector, close any
      // created listener, and finally close the DB (in that order). Handlers
      // were not yet registered, but remove defensively before rethrowing.
      // Every step is best-effort: the listen error carries the startup
      // failure even when a cleanup step also fails.
      clearTrialTimer();
      clearAutotalkTimer();
      try {
        if (shadow !== null) {
          await shadow.stop();
        }
      } catch {
        // Best effort: the listen error carries the startup failure.
      }
      try {
        if (autodispatch !== null) {
          await autodispatch.stop();
        }
      } catch {
        // Best effort: the listen error carries the startup failure.
      }
      if (trialRunner !== null) {
        try {
          await trialRunner.shutdown(drainMs);
        } catch {
          // Best effort: the listen error carries the startup failure.
        }
      }
      try {
        if (spontaneous !== null) {
          await spontaneous.stop();
        }
      } catch {
        // Best effort: the listen error carries the startup failure.
      }
      try {
        if (memory !== null) {
          await memory.stop();
        }
      } catch {
        // Best effort: the listen error carries the startup failure.
      }
      try {
        if (learning !== null) {
          await learning.stop();
        }
        if (reflect !== null) {
          await reflect.stop();
        }
      } catch {
        // Best effort: the listen error carries the startup failure.
      }
      try {
        if (notifications !== null) {
          await notifications.stop();
        }
      } catch {
        // Best effort: the listen error carries the startup failure.
      }
      try {
        if (monitor !== null) {
          await monitor.stop();
        }
      } catch {
        // Best effort: the listen error carries the startup failure.
      }
      // Shared background admission: closed by both service stops above;
      // clear deferred wakes here so nothing fires after the DB close.
      try {
        backgroundResource.shutdown();
      } catch {
        // Best effort: the listen error carries the startup failure.
      }
      try {
        if (engine !== undefined) {
          await engine.shutdown({ drainMs });
        }
      } catch {
        // Best effort: the listen error carries the startup failure.
      }
      try {
        if (ownedMcp !== undefined) {
          await boundedMcpShutdown(ownedMcp, mcpShutdownMs);
        }
      } catch {
        // Best effort: the listen error carries the startup failure.
      }
      try {
        if (ownedWriteMcp !== undefined) {
          await boundedMcpShutdown(ownedWriteMcp, mcpShutdownMs);
        }
      } catch {
        // Best effort: the listen error carries the startup failure.
      }
      try {
        if (ownedCreateMcp !== undefined) {
          await boundedMcpShutdown(ownedCreateMcp, mcpShutdownMs);
        }
      } catch {
        // Best effort: the listen error carries the startup failure.
      }
      const ownedListenShutdown = takeOwnedActionShutdown();
      try {
        await boundedActionShutdown(ownedListenShutdown, mcpShutdownMs);
      } catch {
        // Best effort.
      }
      try {
        if (startedListener !== undefined) {
          await new Promise<void>((resolveClose) => {
            try {
              startedListener?.close(() => resolveClose());
            } catch {
              resolveClose();
            }
          });
        }
      } catch {
        // Best effort.
      }
      closeAgora();
      throw listenError;
    }
    startedListener = server;

    const address = server.address() as { port?: unknown } | string | null;
    const port =
      typeof address === "object" &&
      address !== null &&
      typeof address.port === "number"
        ? address.port
        : config.port;

    let shutdownPromise: Promise<void> | undefined;
    const shutdown = async (reason = "signal"): Promise<void> => {
      if (shutdownPromise !== undefined) {
        await shutdownPromise;
        return;
      }
      shutdownPromise = (async (): Promise<void> => {
        controls.markDraining();
        // The trial poll timer never runs while draining (checked every
        // tick below and cleared here first).
        clearTrialTimer();
        clearAutotalkTimer();
        const safeReason = sanitizeShutdownReason(reason);
        logger.info("server.draining", { status: safeReason });
        // Stop shadow first: the in-flight gateway call aborts and is
        // awaited (no orphan model calls) before memory/engine/DB teardown.
        if (shadow !== null) {
          try {
            await shadow.stop();
          } catch {
            // Best effort: the engine drain below still runs.
          }
        }
        // Trial runner shuts down BEFORE the engine drain: relay revoke +
        // close fd3 + await bridge exit bounded by the drain budget — never
        // leaves a bridge orphaned, records nothing as authorized. The
        // engine drain below then sweeps residual runs.
        // Stop auto-dispatch intake BEFORE the trial runner/DB teardown:
        // abort the planner and await every owned intake task so no plan or
        // grant write can race the engine drain or land after DB close.
        if (autodispatch !== null) {
          try {
            await autodispatch.stop();
          } catch {
            // Best effort: the engine drain below still runs.
          }
        }
        if (trialRunner !== null) {
          try {
            await trialRunner.shutdown(drainMs);
          } catch {
            // Best effort: the engine drain below still runs.
          }
        }
        if (spontaneous !== null) {
          try {
            await spontaneous.stop();
          } catch {
            // Best effort: the engine drain below still runs.
          }
        }
        // Stop memory third: the idle timer is cancelled, in-flight CLI
        // children are hard-killed and awaited (no orphans), and no new
        // cultivation starts while the engine drains.
        if (memory !== null) {
          try {
            await memory.stop();
          } catch {
            // Best effort: the engine drain below still runs.
          }
        }
        // Stop conversation learning: abort/await in-flight reflection calls
        // and close its private store before the DB close below.
        if (learning !== null) {
          try {
            await learning.stop();
          } catch {
            // Best effort: the engine drain below still runs.
          }
        }
        if (reflect !== null) {
          try {
            await reflect.stop();
          } catch {
            // Best effort: the engine drain below still runs.
          }
        }
        // Stop notifications third: the single deadline timer is cleared
        // and the in-flight drain awaited (no post-close DB reads), before
        // the engine drain and the DB close below.
        if (notifications !== null) {
          try {
            await notifications.stop();
          } catch {
            // Best effort: the engine drain below still runs.
          }
        }
        // Stop the host sampler: clear its timer and await any in-flight
        // nvidia-smi/proc sample before the listener and DB close below.
        if (monitor !== null) {
          try {
            await monitor.stop();
          } catch {
            // Best effort: the engine drain below still runs.
          }
        }
        // Shared background admission: closed by both service stops above;
        // clear deferred wakes here (no DB-after-close) before the engine
        // drain and the DB close below.
        try {
          backgroundResource.shutdown();
        } catch {
          // Best effort: the engine drain below still runs.
        }
        try {
          await activeEngine.shutdown({ drainMs });
        } catch {
          // Fail closed: leave DB + listener open and stay draining
          // (ready remains not_ready); do not report stopped so a later
          // shutdown retry can still drain. Reset the memo to permit retry.
          logger.error("server.drain_failed", { status: safeReason });
          shutdownPromise = undefined;
          throw new Error("server drain failed");
        }
        // C14 bounded owned MCP shutdown: after the engine drain (no more
        // incoming calendar calls), stop the owned connector inside the
        // backstop budget before the DB close. A budget loss never blocks
        // the shutdown path; the connector's own cleanup remains bounded.
        if (ownedMcp !== undefined) {
          let mcpStopped = false;
          try {
            mcpStopped = await boundedMcpShutdown(ownedMcp, mcpShutdownMs);
          } catch {
            // The connector's own cleanup is bounded; proceed with close.
          }
          if (!mcpStopped) {
            logger.warn("server.calendar_mcp_shutdown_timeout", {
              status: safeReason,
            });
          }
        }
        // M5: the adopted owned dedicated write connector shuts down
        // bounded exactly like the read connector above (after the engine
        // drain, before the DB close). A budget loss never blocks shutdown.
        // Unadopted/disabled compositions never construct it, so there is
        // nothing to own or close for them.
        if (ownedWriteMcp !== undefined) {
          let writeStopped = false;
          try {
            writeStopped = await boundedMcpShutdown(
              ownedWriteMcp,
              mcpShutdownMs,
            );
          } catch {
            // The connector's own cleanup is bounded; proceed with close.
          }
          if (!writeStopped) {
            logger.warn("server.reschedule_write_shutdown_timeout", {
              status: safeReason,
            });
          }
        }
        if (ownedCreateMcp !== undefined) {
          let createStopped = false;
          try {
            createStopped = await boundedMcpShutdown(
              ownedCreateMcp,
              mcpShutdownMs,
            );
          } catch {
            // The connector's own cleanup is bounded; proceed with close.
          }
          if (!createStopped) {
            logger.warn("server.create_write_shutdown_timeout", {
              status: safeReason,
            });
          }
        }
        // C21: the adopted hook is consumed before invoke (single-use even
        // across a drain-failure retry: the retry re-enters shutdown only
        // after the memo reset above, and the first pass never reached here).
        // Bounded like the owned MCP connector: a hanging hook never stalls
        // the shutdown path past the backstop budget.
        const ownedNormalShutdown = takeOwnedActionShutdown();
        let actionStopped = true;
        try {
          actionStopped = await boundedActionShutdown(
            ownedNormalShutdown,
            mcpShutdownMs,
          );
        } catch {
          // The adopted wrapper never throws; proceed with close.
        }
        if (!actionStopped) {
          logger.warn("server.action_write_shutdown_timeout", {
            status: safeReason,
          });
        }
        // Browser-initiated AGORA sends are direct HTTP handlers, so the
        // engine drain above never awaited them. Refuse new sends and await
        // every admitted one BEFORE the AGORA store closes; a transport
        // completion after close would otherwise fail and strand the row in
        // `sending` until lease recovery. Bounded by the transport timeout.
        try {
          await controls.drainAgoraSends();
        } catch {
          // Best effort: never block the graceful shutdown report.
        }
        // Started adoptions finish their DB write after the push/PR; await
        // them for the same reason as AGORA sends.
        try {
          await controls.drainTrialAdoptions();
        } catch {
          // Best effort: never block the graceful shutdown report.
        }
        // Close the opt-in AGORA private store before the main DB; a failure
        // is best-effort and never blocks the graceful shutdown report.
        closeAgora();
        try {
          closeKernelDatabase(activeHandle);
        } catch {
          logger.error("server.db_close_failed", { status: safeReason });
        }
        // SSE/event streams never end on their own, and close() waits for
        // every active connection (2026-12-10: an open UI stream stalled the
        // shutdown past the supervisor's planned-restart budget). Idle
        // keep-alives already close with close() on Node >= 19; destroy the
        // rest after a short bound so shutdown stays inside that budget.
        const closeForceMs = 2_000;
        await new Promise<void>((resolveClose) => {
          let settled = false;
          const finish = (): void => {
            if (settled) return;
            settled = true;
            resolveClose();
          };
          const force = setTimeout(() => {
            logger.warn("server.close_forced", { status: safeReason });
            try {
              server.closeAllConnections?.();
            } catch {
              // Best effort: resolve below regardless.
            }
            finish();
          }, closeForceMs);
          force.unref?.();
          try {
            server.close(() => {
              clearTimeout(force);
              finish();
            });
          } catch {
            clearTimeout(force);
            finish();
          }
        });
        logger.info("server.stopped", { status: safeReason });
        removeSignalHandlers();
      })();
      await shutdownPromise;
    };

    onSigint = () => {
      void shutdown("SIGINT").catch(() => undefined);
    };
    onSigterm = () => {
      void shutdown("SIGTERM").catch(() => undefined);
    };
    process.on("SIGINT", onSigint);
    process.on("SIGTERM", onSigterm);

    // Trial poll timer: runNext on a pollMs cadence AFTER listen. The tick
    // never runs while draining (controls.draining checked every tick and
    // the timer cleared first in shutdown). There is no control-resume /
    // grant-approve event hook on the app controls object, so the timer is
    // the only scheduler (no second trigger exists to double-schedule).
    if (trialRunner !== null && config.trial !== null) {
      const activeRunner = trialRunner;
      const pollMs = config.trial.runner.pollMs;
      trialTimer = setInterval(() => {
        if (controls.draining) return;
        if (activeEngine?.isDraining()) return;
        void activeRunner.runNext().catch(() => undefined);
      }, pollMs);
      trialTimer.unref?.();
    }

    // Autotalk: every 10 minutes the persona chat service continues due
    // conversations (about hourly each). Single-flight; skipped while
    // draining; the service never rejects, the catch is belt and braces.
    let autotalkRunning = false;
    autotalkTimer = setInterval(() => {
      if (autotalkRunning) return;
      if (controls.draining) return;
      if (activeEngine?.isDraining()) return;
      autotalkRunning = true;
      void personaChat.service
        .autotalk(now())
        .catch(() => undefined)
        .finally(() => {
          autotalkRunning = false;
        });
    }, 600_000);
    autotalkTimer.unref?.();

    // AV07 supervisor handshake: an EXPLICIT operator request relayed by the
    // supervisor (`stop` or `planned-restart`) runs the EXISTING graceful
    // shutdown (mark draining -> shadow/memory/notifications stop -> engine
    // drain -> bounded connector shutdown -> DB close -> listener close).
    // That drain IS the safe boundary: queued/running work either completes
    // inside SHUTDOWN_DRAIN_MS or shutdown throws and stays draining (never
    // a forced immediate kill for a normal planned restart). Unknown-commit
    // rows are durable and allow restart but are NEVER retried (unchanged
    // engine recovery rule). On success the child reports `companion-drained`
    // and exits so the supervisor can respawn (planned restart) or hold
    // (operator stop); on drain failure it reports `companion-drain-failed`
    // and stays alive so the supervisor HOLDS instead of forcing unsafe
    // work. Registered ONLY for supervisor-managed children (fixed marker in
    // the supervisor-set environment): test workers, embedders, and any
    // other IPC parent never see this channel. Only messages from the
    // supervisor IPC channel are honored — never model output, HTTP input,
    // or any untrusted channel.
    if (isSupervisorManaged()) {
      // Parent-death cleanup: if the supervisor crashes or is killed before
      // its own signal handler runs, the IPC channel disconnects while this
      // child still holds the DB and the listening port. Without this the
      // orphan stays alive and a replacement supervisor's child gets
      // EADDRINUSE until manual cleanup. Shut down gracefully (EXISTING
      // shutdown path, idempotent) and exit so the port/DB are released.
      process.on("disconnect", () => {
        void (async (): Promise<void> => {
          try {
            await shutdown("signal");
          } catch {
            // Best effort: exit below still releases the port/DB.
          }
          process.exit(1);
        })();
      });
      process.on("message", (message: unknown) => {
        if (
          typeof message !== "object" ||
          message === null ||
          (message as { type?: unknown }).type !== "supervisor-shutdown"
        ) {
          return;
        }
        const mode = (message as { mode?: unknown }).mode;
        if (mode !== "stop" && mode !== "planned-restart") {
          return;
        }
        void (async (): Promise<void> => {
          try {
            await shutdown("signal");
          } catch {
            notifySupervisor({ type: "companion-drain-failed" });
            return;
          }
          notifySupervisor({ type: "companion-drained" });
          process.exit(0);
        })();
      });
    }

    return {
      config,
      controls,
      engine: activeEngine,
      port,
      shutdown,
      toolBroker,
      memory,
      learning,
      shadow,
      trialRunner,
      autodispatch,
      notifications,
    };
  } catch (error) {
    removeSignalHandlers();
    clearTrialTimer();
    clearAutotalkTimer();
    // Any post-start failure path stops the shadow worker FIRST (abort +
    // await in-flight gateway work: no orphan model calls), then the trial
    // runner (bounded by the drain budget), then the memory
    // service (crash-recovery CLI/timer must not outlive startup), BEFORE
    // the DB close below. The original error still carries the failure.
    if (shadow !== null) {
      try {
        await shadow.stop();
      } catch {
        // Best effort: the original startup error carries the failure.
      }
    }
    // Settle owned auto-dispatch intake before the DB close below: a planner
    // or gateway that ignores abort is settled by the service deadline.
    if (autodispatch !== null) {
      try {
        await autodispatch.stop();
      } catch {
        // Best effort: the original startup error carries the failure.
      }
    }
    if (trialRunner !== null) {
      try {
        await trialRunner.shutdown(drainMs);
      } catch {
        // Best effort: the original startup error carries the failure.
      }
    }
    // Any post-start failure path (including memory started above) stops
    // and awaits the memory service BEFORE the DB close below: a rejected
    // startup must never leave its crash-recovery CLI/timer alive. The
    // original error still carries the failure.
    if (memory !== null) {
      try {
        await memory.stop();
      } catch {
        // Best effort: the original startup error carries the failure.
      }
    }
    if (learning !== null) {
      try {
        await learning.stop();
      } catch {
        // Best effort: the original startup error carries the failure.
      }
    }
    if (reflect !== null) {
      try {
        await reflect.stop();
      } catch {
        // Best effort: the original startup error carries the failure.
      }
    }
    // Same rule for the notification projector: clear the deadline timer
    // and await the in-flight drain BEFORE the DB close below.
    if (notifications !== null) {
      try {
        await notifications.stop();
      } catch {
        // Best effort: the original startup error carries the failure.
      }
    }
    if (monitor !== null) {
      try {
        await monitor.stop();
      } catch {
        // Best effort: the original startup error carries the failure.
      }
    }
    // Shared background admission: clear deferred wakes BEFORE the DB close
    // below (both services already stopped and closed above).
    try {
      backgroundResource.shutdown();
    } catch {
      // Best effort: the original startup error carries the failure.
    }
    if (ownedMcp !== undefined) {
      try {
        await boundedMcpShutdown(ownedMcp, mcpShutdownMs);
      } catch {
        // Best effort: the original startup error carries the failure.
      }
    }
    if (ownedWriteMcp !== undefined) {
      try {
        await boundedMcpShutdown(ownedWriteMcp, mcpShutdownMs);
      } catch {
        // Best effort: the original startup error carries the failure.
      }
    }
    if (ownedCreateMcp !== undefined) {
      try {
        await boundedMcpShutdown(ownedCreateMcp, mcpShutdownMs);
      } catch {
        // Best effort: the original startup error carries the failure.
      }
    }
    const ownedStartupShutdown = takeOwnedActionShutdown();
    try {
      await boundedActionShutdown(ownedStartupShutdown, mcpShutdownMs);
    } catch {
      // Best effort: the original startup error carries the failure.
    }
    closeAgora();
    if (handle !== undefined) {
      try {
        closeKernelDatabase(handle);
      } catch {
        // Best effort: the original startup error carries the failure.
      }
    }
    const code = sanitizeStartupErrorStatus(error);
    logger.error("server.start_failed", { status: code });
    // AV07: report startup failure to the supervisor (when present) with the
    // fixed status vocabulary. `newer_database` holds with the DB preserved
    // (never restore an old backup); `address_in_use` degrades to bounded
    // retry (never kill any listener).
    notifySupervisor({
      type: "companion-failed",
      status: childFailedStatusForError(error),
    });
    throw error;
  }
}

export async function startServerFromEnv(): Promise<StartedServer> {
  return startServer({});
}
