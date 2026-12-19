// Shared dependency context handed to route registration modules. `app.ts`
// remains the composition root that wires deps, controls, and middleware.

import type {
  AgoraStore,
  KernelRepository,
  LearningStore,
  MainPersonaStore,
  PersonaChatStore,
} from "@companion/kernel";
import type { Context } from "hono";
import type {
  EnginePort,
  MemoryHttpPort,
  RemotePasswordVerifier,
  ServerControls,
} from "./app.js";
import type { RemoteConfig, ServerConfig } from "./config.js";
import type { DayActivityStore } from "./day_activity.js";
import type { DiaryStore } from "./diary_store.js";
import type { ServerLogger } from "./logger.js";
import type { MonitorSampler, WebSearchHealth } from "./monitor.js";
import type { PersonaChatService } from "./persona_chat_service.js";
import type { ProviderKeyStore } from "./provider_keys.js";
import type {
  RemoteLoginRateLimiter,
  RemoteSessionStore,
} from "./remote_session.js";
import type { SessionPresence } from "./session_presence.js";
import type { RunDeltaSource } from "./sse.js";

export interface AppRouteContext {
  config: ServerConfig;
  repo: KernelRepository;
  engine: EnginePort;
  logger: ServerLogger;
  now: () => number;
  actionsEnabled: boolean;
  createEnabled: boolean;
  memory: MemoryHttpPort | null;
  diary: DiaryStore | null;
  dayActivity: DayActivityStore | null;
  learningStore: LearningStore | null;
  personaChat:
    | { store: PersonaChatStore; service: PersonaChatService }
    | undefined;
  providerKeys: ProviderKeyStore | null;
  mainPersona: MainPersonaStore | undefined;
  autodispatchForeground: (() => void) | undefined;
  agora: AgoraStore | null;
  assets: {
    clientCss?: string;
    svelteJs?: string;
    svelteCss?: string;
    svelteChunks?: Record<string, string>;
  };
  modelDeltas: RunDeltaSource | undefined;
  remote: RemoteConfig | null;
  remoteStore: RemoteSessionStore | null;
  remotePassword: RemotePasswordVerifier | null;
  loginLimiter: RemoteLoginRateLimiter | null;
  monitor: MonitorSampler;
  webSearchHealth: WebSearchHealth;
  sessionPresence: SessionPresence | undefined;
  controls: ServerControls;
  isDraining: () => boolean;
  hasSession: (c: Context) => boolean;
  wakeShadow: () => void;
  notifyShadowControl: () => void;
}
