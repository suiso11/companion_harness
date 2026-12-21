// Shared HTTP helpers: bounded body/query parsing, idempotent replay,
// request security gates, and fixed domain-error mapping. Kept free of
// route registration so app.ts and route modules share one behavior.

import type { ApiErrorCode } from "@companion/contracts";
import {
  ActionNotCancellableError,
  AgoraPayloadHashMismatchError,
  AgoraProposalNotFoundError,
  AgoraProposalStateConflictError,
  AutonomyStateConflictError,
  AutonomyVersionConflictError,
  HandoffStateConflictError,
  HandoffVersionConflictError,
  IdempotencyConflictError,
  InvalidReferenceError,
  isUuidV4,
  LearningStateConflictError,
  LearningVersionConflictError,
  NotificationKeyConflictError,
  NotificationProjectionResetError,
  ProposalHashMismatchError,
  ProposalStateConflictError,
  PurposeNotConfirmableError,
  PurposeNotGoalError,
  ReferenceNotFoundError,
  ReferenceVersionConflictError,
  RepositoryNotFoundError,
  RepositoryValidationError,
  SessionBusyError,
  ShadowLeaseConflictError,
  ShadowStateConflictError,
  ShadowVersionConflictError,
  TrialStageError,
} from "@companion/kernel";
import type { Context } from "hono";
import type { z } from "zod";
import type { RemoteConfig, ServerConfig } from "./config.js";
import { ServerConfigError } from "./config.js";
import { isDiaryDay } from "./diary_store.js";
import {
  hashRemoteToken,
  type RemoteSessionStore,
  remoteTokenFromCookieHeader,
} from "./remote_session.js";

/**
 * PR-5: non-chat feature pages. Every path returns the SAME Svelte shell as
 * `/` (the client derives the page from `location.pathname`), so refresh and
 * deep-link both work without a catch-all SPA fallback. Kept as a Set so the
 * remote-mode auth middleware allows the shell document while every API and
 * asset below it still requires the session.
 */
export const FEATURE_UI_PATHS: ReadonlySet<string> = new Set([
  "/memory",
  "/tasks",
  "/notifications",
  "/settings",
  "/trials",
  "/learning",
  "/shadow",
  "/proposals",
  "/handoff",
  "/monitor",
  "/character",
  "/pet",
  "/chats",
  "/personas",
  "/diary",
]);

/**
 * A browser may deep-link a feature route WITH a trailing slash
 * (`/memory/`); that must serve the same shell as the canonical path with
 * the same auth treatment, not a 404. Returns the canonical path for both
 * spellings (null when the path is not a feature route).
 */
export function isFeatureUiPath(path: string): boolean {
  const canonical = path.endsWith("/") ? path.slice(0, -1) : path;
  return (
    FEATURE_UI_PATHS.has(path) ||
    FEATURE_UI_PATHS.has(canonical) ||
    (canonical.startsWith("/diary/") && isDiaryDay(canonical.slice(7)))
  );
}
/** Retry-After seconds advertised with 503 drain rejections (§12.3). */
export const DRAIN_RETRY_AFTER_SECONDS = 5;
/** Upper bound for a mutation body (bounded logging/processing). */
export const MAX_BODY_BYTES = 256 * 1024;

export function apiError(
  c: Context,
  status: number,
  code: ApiErrorCode,
  message: string,
): Response {
  return c.json({ error: { code, message } }, status as 400);
}

export function validationError(
  c: Context,
  message = "request validation failed",
): Response {
  return apiError(c, 400, "validation_error", message);
}

export function shuttingDown(c: Context): Response {
  c.header("Retry-After", String(DRAIN_RETRY_AFTER_SECONDS));
  return apiError(c, 503, "server_shutting_down", "server is shutting down");
}

function isLoopbackHostName(name: string): boolean {
  return name === "127.0.0.1" || name === "localhost";
}

/** Extract the hostname from a Host header (loopback names only). */
export function hostNameOfHeader(value: string): string | null {
  if (value.length === 0 || value.length > 256) {
    return null;
  }
  for (const unit of value) {
    const code = unit.codePointAt(0) ?? 0;
    if (code <= 0x20 || code === 0x7f) {
      return null;
    }
  }
  let name = value;
  if (name.startsWith("[")) {
    const end = name.indexOf("]");
    if (end < 0) {
      return null;
    }
    const rest = name.slice(end + 1);
    if (rest.length > 0 && !/^:\d+$/.test(rest)) {
      return null;
    }
    name = name.slice(1, end);
  } else {
    const lastColon = name.lastIndexOf(":");
    if (lastColon >= 0 && /^\d+$/.test(name.slice(lastColon + 1))) {
      name = name.slice(0, lastColon);
    } else if (lastColon >= 0) {
      return null;
    }
  }
  return name.toLowerCase();
}

/**
 * Slice (a) remote mode switch. The config is default-off; when disabled
 * every check below behaves byte-identically to the historical loopback
 * logic. Decisions use only the Host/Origin/Sec-Fetch-Site headers —
 * never remoteAddress or X-Forwarded-* — and no CORS headers are emitted.
 */
export function remoteConfigOf(config: ServerConfig): RemoteConfig | null {
  const remote = (config as { remote?: RemoteConfig }).remote;
  return remote !== undefined && remote.enabled === true ? remote : null;
}

function isRemoteEnabled(config: ServerConfig): boolean {
  return remoteConfigOf(config) !== null;
}

/** Lowercased hostnames of the validated `https://<host>` allowlist. */
function allowedRemoteHosts(config: ServerConfig): Set<string> {
  const hosts = new Set<string>();
  const remote = remoteConfigOf(config);
  if (remote === null) {
    return hosts;
  }
  for (const origin of remote.allowedOrigins) {
    try {
      hosts.add(new URL(origin).hostname.toLowerCase());
    } catch {
      // Entries are validated at startup; a bad entry never opens access.
    }
  }
  return hosts;
}

/**
 * Exact-match allowlist for one request: the configured remote origins
 * plus the loopback same-origin (`http://<host header>`). The loopback
 * exception applies only when the Host is a loopback name
 * (127.0.0.1/localhost, optional port): an allowlisted remote Host with
 * Origin `http://<same-host>` is rejected (remote origins must be
 * explicit https allowlist entries). The Host header value (with port)
 * is used verbatim so a spoofed Host can never widen the entry.
 * Disabled remote keeps the historical behavior: Host is loopback-only
 * there, so the loopback gate is a no-op (byte-identical decisions).
 */
function originAllowedForRequest(c: Context, config: ServerConfig): boolean {
  const origin = c.req.header("origin");
  if (origin === undefined || origin === "null") {
    return false;
  }
  const host = c.req.header("host") ?? "";
  if (origin === `http://${host}`) {
    const hostName = hostNameOfHeader(host);
    if (hostName !== null && isLoopbackHostName(hostName)) {
      return true;
    }
  }
  const remote = remoteConfigOf(config);
  if (remote === null) {
    return false;
  }
  return (remote.allowedOrigins as readonly string[]).includes(origin);
}

/** Strict Host validation: loopback hostnames only, header required. */
export function checkHost(c: Context, config: ServerConfig): Response | null {
  const header = c.req.header("host");
  if (header === undefined) {
    return validationError(c, "missing host header");
  }
  const name = hostNameOfHeader(header);
  if (
    name === null ||
    (!isLoopbackHostName(name) &&
      !(isRemoteEnabled(config) && allowedRemoteHosts(config).has(name)))
  ) {
    return validationError(c, "invalid host header");
  }
  return null;
}

export function isMutationMethod(method: string): boolean {
  return (
    method === "POST" ||
    method === "PUT" ||
    method === "PATCH" ||
    method === "DELETE"
  );
}

/**
 * Mutation security (§16.7): same-origin Origin only (Origin:null
 * rejected), application/json required, no CORS headers ever emitted.
 * A missing Origin is accepted only for local CLI-style requests without
 * any browser Sec-Fetch metadata; a missing-Origin request that carries
 * Sec-Fetch-Site/Mode/Dest/User is treated as browser-like and rejected.
 */
function isBrowserLikeFetch(c: Context): boolean {
  for (const name of [
    "sec-fetch-site",
    "sec-fetch-mode",
    "sec-fetch-dest",
    "sec-fetch-user",
  ]) {
    if (c.req.header(name) !== undefined) {
      return true;
    }
  }
  return false;
}

export function checkMutationSecurity(
  c: Context,
  config: ServerConfig,
): Response | null {
  const contentType = c.req.header("content-type");
  const mediaType =
    contentType === undefined
      ? null
      : (contentType.split(";")[0]?.trim().toLowerCase() ?? null);
  if (mediaType !== "application/json") {
    return validationError(c, "content-type must be application/json");
  }
  const origin = c.req.header("origin");
  if (origin === undefined) {
    if (isBrowserLikeFetch(c)) {
      return apiError(
        c,
        403,
        "validation_error",
        "cross-origin request rejected",
      );
    }
    return null;
  }
  if (origin === "null") {
    return apiError(
      c,
      403,
      "validation_error",
      "cross-origin request rejected",
    );
  }
  if (originAllowedForRequest(c, config)) {
    return null;
  }
  return apiError(c, 403, "validation_error", "cross-origin request rejected");
}

/**
 * Slice (a) read-path security for GET/HEAD API routes (SSE included).
 * Disabled remote behaves as today (no read check at all). Enabled
 * remote: a present Origin (including `null`) must be exactly allowed;
 * an absent Origin is normal for same-origin GETs, so only an explicit
 * `Sec-Fetch-Site: cross-site` is rejected.
 */
export function checkReadSecurity(
  c: Context,
  config: ServerConfig,
): Response | null {
  if (!isRemoteEnabled(config)) {
    return null;
  }
  const origin = c.req.header("origin");
  if (origin !== undefined) {
    if (!originAllowedForRequest(c, config)) {
      return apiError(
        c,
        403,
        "validation_error",
        "cross-origin request rejected",
      );
    }
    return null;
  }
  const site = c.req.header("sec-fetch-site");
  if (site !== undefined && site.trim().toLowerCase() === "cross-site") {
    return apiError(
      c,
      403,
      "validation_error",
      "cross-origin request rejected",
    );
  }
  return null;
}

/**
 * Slice (b) session gate. When remote mode is disabled this is never
 * consulted (zero behavior change). When enabled, a request carries a
 * valid session only when its `companion_remote` cookie holds a 256-bit
 * hex token whose SHA-256 hash is stored, unexpired (absolute timeout)
 * and recently seen (idle timeout). Validation refreshes `last_seen_at`;
 * expired/idle rows are revoked on sight. Only the token HASH is ever
 * compared or stored; the token itself never touches the DB or logs.
 */
export function hasValidRemoteSession(
  c: Context,
  config: ServerConfig,
  store: RemoteSessionStore,
  now: () => number,
): boolean {
  const remote = remoteConfigOf(config);
  if (remote === null) {
    return false;
  }
  const token = remoteTokenFromCookieHeader(c.req.header("cookie"));
  if (token === null) {
    return false;
  }
  const tokenHash = hashRemoteToken(token);
  const row = store.lookup(tokenHash);
  if (row === null) {
    return false;
  }
  const t = now();
  if (t >= row.expiresAt || t - row.lastSeenAt > remote.idleTimeoutMs) {
    try {
      store.revoke(tokenHash);
    } catch {
      // Best effort: the session is rejected regardless.
    }
    return false;
  }
  try {
    store.touch(tokenHash, t);
  } catch {
    // Best effort: the session is still valid for this request.
  }
  return true;
}

export function remoteUnauthenticated(c: Context): Response {
  return c.json(
    { error: { code: "unauthenticated", message: "authentication required" } },
    401,
  );
}

/**
 * Slice (b) login origin gate. The login route is exempt from the global
 * mutation gate (which mandates `application/json`) so the minimal
 * no-asset login form can POST `application/x-www-form-urlencoded`
 * without any script. The Origin rules are identical to the global ones:
 * absent is fine for non-browser callers, present (including `null`)
 * must be exactly allowed.
 */
export function checkLoginOrigin(
  c: Context,
  config: ServerConfig,
): Response | null {
  const origin = c.req.header("origin");
  if (origin === undefined) {
    if (isBrowserLikeFetch(c)) {
      return apiError(
        c,
        403,
        "validation_error",
        "cross-origin request rejected",
      );
    }
    return null;
  }
  if (origin === "null") {
    return apiError(
      c,
      403,
      "validation_error",
      "cross-origin request rejected",
    );
  }
  if (originAllowedForRequest(c, config)) {
    return null;
  }
  return apiError(c, 403, "validation_error", "cross-origin request rejected");
}

/** Upper bound for the urlencoded login form body (bytes on the wire). */
export const MAX_LOGIN_FORM_BYTES = 8192;

/** Bounded `application/x-www-form-urlencoded` parser for the login form. */
export function parseLoginFormBody(
  text: string,
): { ok: true; password: unknown } | { ok: false } {
  if (text.length > 8192) {
    return { ok: false };
  }
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(text);
  } catch {
    return { ok: false };
  }
  const seen = new Set<string>();
  for (const key of params.keys()) {
    seen.add(key);
  }
  if (seen.size !== 1 || !seen.has("password")) {
    return { ok: false };
  }
  return { ok: true, password: params.get("password") };
}

/**
 * Byte-bounded text reader for the urlencoded login form. Mirrors the
 * Content-Length pre-check + streaming byte cap of `readJsonBody` so an
 * unauthenticated client cannot force the server to buffer an unbounded
 * body: oversized declared lengths are rejected without reading, and
 * chunked bodies are cancelled as soon as the cap is crossed. Never
 * calls `req.text()` on an unbounded stream.
 */
export async function readLoginFormBody(
  c: Context,
): Promise<{ ok: true; text: string } | { ok: false }> {
  const lengthHeader = c.req.header("content-length");
  if (lengthHeader !== undefined) {
    const trimmed = lengthHeader.trim();
    if (!/^\d+$/.test(trimmed)) {
      return { ok: false };
    }
    const declared = Number(trimmed);
    if (!Number.isSafeInteger(declared) || declared > MAX_LOGIN_FORM_BYTES) {
      try {
        await c.req.raw.body?.cancel();
      } catch {
        // Best effort: the request is rejected regardless.
      }
      return { ok: false };
    }
  }
  const stream = c.req.raw.body;
  if (stream === null || stream === undefined) {
    return { ok: true, text: "" };
  }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value !== undefined) {
        total += value.byteLength;
        if (total > MAX_LOGIN_FORM_BYTES) {
          try {
            await reader.cancel();
          } catch {
            // Best effort: the request is rejected regardless.
          }
          return { ok: false };
        }
        chunks.push(value);
      }
    }
  } catch {
    return { ok: false };
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Best effort.
    }
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return {
      ok: true,
      text: new TextDecoder("utf-8", { fatal: true }).decode(combined),
    };
  } catch {
    return { ok: false };
  }
}

export function requireIdempotencyKey(
  c: Context,
): { key: string } | { response: Response } {
  const key = c.req.header("idempotency-key");
  if (key === undefined || !isUuidV4(key)) {
    return {
      response: validationError(c, "idempotency-key must be a UUID v4"),
    };
  }
  return { key };
}

export function requireUuid(
  c: Context,
  value: string,
  what: string,
): { id: string } | { response: Response } {
  if (!isUuidV4(value)) {
    return { response: validationError(c, `${what} must be a UUID v4`) };
  }
  return { id: value };
}

export async function readJsonBody(
  c: Context,
  maxBytes = MAX_BODY_BYTES,
): Promise<{ ok: true; value: unknown; bytes: number } | { ok: false }> {
  // Early Content-Length gate: reject without streaming when the declared
  // size already exceeds the byte cap. Malformed lengths fail closed.
  const lengthHeader = c.req.header("content-length");
  if (lengthHeader !== undefined) {
    const trimmed = lengthHeader.trim();
    if (!/^\d+$/.test(trimmed)) {
      return { ok: false };
    }
    const declared = Number(trimmed);
    if (!Number.isSafeInteger(declared) || declared > maxBytes) {
      try {
        await c.req.raw.body?.cancel();
      } catch {
        // Best effort: the request is rejected regardless.
      }
      return { ok: false };
    }
  }
  const stream = c.req.raw.body;
  if (stream === null || stream === undefined) {
    return { ok: true, value: {}, bytes: 0 };
  }
  // Byte-bounded streaming accumulation: count raw UTF-8 bytes per chunk
  // (multibyte sequences count as their encoded length) and stop/cancel
  // as soon as the cap is crossed. Never call req.text()/arrayBuffer().
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value !== undefined) {
        total += value.byteLength;
        if (total > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            // Best effort: the request is rejected regardless.
          }
          return { ok: false };
        }
        chunks.push(value);
      }
    }
  } catch {
    return { ok: false };
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Best effort.
    }
  }
  if (total === 0) {
    return { ok: true, value: {}, bytes: 0 };
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(combined);
    if (text.length === 0) {
      return { ok: true, value: {}, bytes: 0 };
    }
    return { ok: true, value: JSON.parse(text) as unknown, bytes: total };
  } catch {
    return { ok: false };
  }
}

export async function parseJsonBodyFor<S extends z.ZodType>(
  c: Context,
  schema: S,
  maxBytes = MAX_BODY_BYTES,
): Promise<
  | { ok: true; data: z.output<S>; bytes: number }
  | { ok: false; response: Response }
> {
  const raw = await readJsonBody(c, maxBytes);
  if (!raw.ok) {
    return { ok: false, response: validationError(c) };
  }
  const parsed = schema.safeParse(raw.value);
  if (!parsed.success) {
    return { ok: false, response: validationError(c) };
  }
  return { ok: true, data: parsed.data, bytes: raw.bytes };
}

/**
 * Strict query gate: unknown keys and duplicated keys are validation
 * errors. Returns first-value mappings for the exact allowed keys so Zod
 * defaults/coercions keep their agreed behavior.
 */
export function strictQuery(
  c: Context,
  allowed: readonly string[],
): { ok: true; values: Record<string, string | undefined> } | { ok: false } {
  const params = new URL(c.req.url).searchParams;
  const seen = new Map<string, number>();
  for (const key of params.keys()) {
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  for (const count of seen.values()) {
    if (count > 1) {
      return { ok: false };
    }
  }
  for (const key of seen.keys()) {
    if (!allowed.includes(key)) {
      return { ok: false };
    }
  }
  const values: Record<string, string | undefined> = {};
  for (const name of allowed) {
    const value = params.get(name);
    values[name] = value ?? undefined;
  }
  return { ok: true, values };
}

export function parseQuery<S extends z.ZodType>(
  c: Context,
  allowed: readonly string[],
  schema: S,
): { ok: true; data: z.output<S> } | { ok: false; response: Response } {
  const gated = strictQuery(c, allowed);
  if (!gated.ok) {
    return { ok: false, response: validationError(c) };
  }
  const parsed = schema.safeParse(gated.values);
  if (!parsed.success) {
    return { ok: false, response: validationError(c) };
  }
  return { ok: true, data: parsed.data };
}
export type RoutePreflightFailure = { ok: false; response: Response };

export type UuidParamSpec<K extends string = string> = readonly [
  key: K,
  param: string,
  what?: string,
];

export interface RoutePreflightOptions<K extends string> {
  readonly uuids?: readonly UuidParamSpec<K>[];
  readonly strictQuery?: readonly string[];
}

/** Strict query gate mapping failure to the fixed validation response. */
export function requireStrictQuery(
  c: Context,
  allowed: readonly string[],
):
  | { ok: true; values: Record<string, string | undefined> }
  | RoutePreflightFailure {
  const gated = strictQuery(c, allowed);
  if (!gated.ok) {
    return { ok: false, response: validationError(c) };
  }
  return { ok: true, values: gated.values };
}

function resolveStrictQuery(
  c: Context,
  allowed: readonly string[] | undefined,
):
  | { ok: true; values: Record<string, string | undefined> }
  | RoutePreflightFailure {
  if (allowed === undefined) {
    return { ok: true, values: {} };
  }
  return requireStrictQuery(c, allowed);
}

function resolveUuidParams<K extends string>(
  c: Context,
  specs: readonly UuidParamSpec<K>[] | undefined,
): { ok: true; ids: Record<K, string> } | RoutePreflightFailure {
  const ids = {} as Record<K, string>;
  for (const [key, param, what] of specs ?? []) {
    const resolved = requireUuid(c, c.req.param(param) ?? "", what ?? param);
    if ("response" in resolved) {
      return { ok: false, response: resolved.response };
    }
    ids[key] = resolved.id;
  }
  return { ok: true, ids };
}

/** Ordered path UUID + strict query preflight for read/plain routes. */
export function preflightRoute<const K extends string = never>(
  c: Context,
  options: RoutePreflightOptions<K>,
):
  | {
      ok: true;
      ids: Record<K, string>;
      query: Record<string, string | undefined>;
    }
  | RoutePreflightFailure {
  const ids = resolveUuidParams(c, options.uuids);
  if (!ids.ok) return ids;
  const query = resolveStrictQuery(c, options.strictQuery);
  if (!query.ok) return query;
  return { ok: true, ids: ids.ids, query: query.values };
}

/** Ordered UUID + Idempotency-Key + strict query preflight for mutations. */
export function preflightKeyed<const K extends string = never>(
  c: Context,
  options: RoutePreflightOptions<K>,
):
  | {
      ok: true;
      ids: Record<K, string>;
      query: Record<string, string | undefined>;
      key: string;
    }
  | RoutePreflightFailure {
  const ids = resolveUuidParams(c, options.uuids);
  if (!ids.ok) return ids;
  const keyed = requireIdempotencyKey(c);
  if ("response" in keyed) {
    return { ok: false, response: keyed.response };
  }
  const query = resolveStrictQuery(c, options.strictQuery);
  if (!query.ok) return query;
  return { ok: true, ids: ids.ids, query: query.values, key: keyed.key };
}

/** Keyed preflight followed by the route's Zod body parse. */
export async function preflightKeyedJson<
  S extends z.ZodType,
  const K extends string = never,
>(
  c: Context,
  options: RoutePreflightOptions<K> & { readonly schema: S },
): Promise<
  | {
      ok: true;
      ids: Record<K, string>;
      query: Record<string, string | undefined>;
      key: string;
      data: z.output<S>;
      bytes: number;
    }
  | RoutePreflightFailure
> {
  const pre = preflightKeyed(c, options);
  if (!pre.ok) return pre;
  const parsed = await parseJsonBodyFor(c, options.schema);
  if (!parsed.ok) return { ok: false, response: parsed.response };
  return { ...pre, data: parsed.data, bytes: parsed.bytes };
}

/** Keyed preflight followed by the raw bounded JSON body read. */
export async function preflightKeyedRaw<const K extends string = never>(
  c: Context,
  options: RoutePreflightOptions<K>,
): Promise<
  | {
      ok: true;
      ids: Record<K, string>;
      query: Record<string, string | undefined>;
      key: string;
      value: unknown;
      bytes: number;
    }
  | RoutePreflightFailure
> {
  const pre = preflightKeyed(c, options);
  if (!pre.ok) return pre;
  const raw = await readJsonBody(c);
  if (!raw.ok) {
    return { ok: false, response: validationError(c) };
  }
  return { ...pre, value: raw.value, bytes: raw.bytes };
}

/** Bounded raw JSON body read mapping failure to the fixed 400. */
export async function readJsonBodyForRoute(
  c: Context,
): Promise<
  { ok: true; value: unknown; bytes: number } | RoutePreflightFailure
> {
  const raw = await readJsonBody(c);
  if (!raw.ok) {
    return { ok: false, response: validationError(c) };
  }
  return raw;
}

/** Fixed domain-error to HTTP mapping (§12.3). No raw errors leak. */
export function mapDomainError(c: Context, error: unknown): Response {
  // AGORA session review: foreign/operator/unknown rows are indistinguishable
  // 404s; stale hash and invalid state are fixed safe 409s. These subclasses
  // must be checked BEFORE the generic validation mapping.
  if (error instanceof AgoraProposalNotFoundError) {
    return apiError(c, 404, "not_found", "resource not found");
  }
  if (error instanceof AgoraPayloadHashMismatchError) {
    return c.json(
      {
        error: {
          code: "agora_payload_hash_mismatch",
          message: "proposal payload hash mismatch",
        },
      },
      409,
    );
  }
  if (error instanceof AgoraProposalStateConflictError) {
    return c.json(
      {
        error: {
          code: "agora_proposal_state_conflict",
          message: "proposal is not in a state that allows this action",
        },
      },
      409,
    );
  }
  if (error instanceof TrialStageError) {
    return c.json(
      {
        error: {
          code: error.code,
          message: "trial request rejected against the frozen profile",
        },
      },
      400,
    );
  }
  if (
    error instanceof RepositoryValidationError ||
    error instanceof ServerConfigError
  ) {
    return validationError(c);
  }
  if (error instanceof RepositoryNotFoundError) {
    return apiError(c, 404, "not_found", "resource not found");
  }
  if (error instanceof IdempotencyConflictError) {
    return apiError(
      c,
      409,
      "idempotency_key_reused",
      "idempotency key already used",
    );
  }
  if (error instanceof SessionBusyError) {
    return apiError(
      c,
      409,
      "session_busy",
      "session already has an active run",
    );
  }
  // M5 proposal decision mapping (§18.4): both are 409 with fixed
  // lowercase codes and fixed safe messages (same pattern as the M1
  // reference codes; the codes live outside the frozen ApiErrorCode enum).
  if (error instanceof ProposalStateConflictError) {
    return c.json(
      {
        error: {
          code: "proposal_state_conflict",
          message: "proposal state conflict",
        },
      },
      409,
    );
  }
  if (error instanceof ProposalHashMismatchError) {
    return c.json(
      {
        error: {
          code: "proposal_hash_mismatch",
          message: "proposal hash mismatch",
        },
      },
      409,
    );
  }
  // C21 cancellation boundary (§18.5): a committed external-call marker can
  // never be "cancelled after the fact" — fixed 409 with a fixed safe message.
  if (error instanceof ActionNotCancellableError) {
    return c.json(
      {
        error: {
          code: "action_not_cancellable",
          message: "action run is no longer cancellable",
        },
      },
      409,
    );
  }
  // M1 stored-only reference mapping (§14.8): fixed lowercase codes with
  // fixed safe messages. Domain messages/IDs/content never leak.
  if (error instanceof ReferenceNotFoundError) {
    return c.json(
      {
        error: { code: "reference_not_found", message: "reference not found" },
      },
      404,
    );
  }
  if (error instanceof ReferenceVersionConflictError) {
    return c.json(
      {
        error: {
          code: "reference_version_conflict",
          message: "reference version conflict",
        },
      },
      409,
    );
  }
  if (error instanceof InvalidReferenceError) {
    return c.json(
      { error: { code: "invalid_reference", message: "invalid reference" } },
      400,
    );
  }
  // AV autonomy slice: CAS version conflicts and illegal lifecycle
  // transitions map to fixed 409 codes (same shape as the M5 proposal
  // codes above; outside the frozen ApiErrorCode enum).
  if (error instanceof AutonomyVersionConflictError) {
    return c.json(
      {
        error: {
          code: "autonomy_version_conflict",
          message: "autonomy version conflict",
        },
      },
      409,
    );
  }
  if (error instanceof AutonomyStateConflictError) {
    return c.json(
      {
        error: {
          code: "autonomy_state_conflict",
          message: "autonomy state conflict",
        },
      },
      409,
    );
  }
  // Goal confirmation is goal-only and user-sourced-only; both refusals are
  // fixed 409 codes outside the frozen ApiErrorCode enum.
  if (error instanceof PurposeNotGoalError) {
    return c.json(
      {
        error: {
          code: "purpose_not_goal",
          message: "only goal purposes can be confirmed",
        },
      },
      409,
    );
  }
  if (error instanceof PurposeNotConfirmableError) {
    return c.json(
      {
        error: {
          code: "purpose_not_confirmable",
          message: "purpose is not confirmable",
        },
      },
      409,
    );
  }
  // AV04 learning slice: CAS version conflicts and illegal lifecycle
  // transitions / invalid evidence anchors map to fixed 409 codes (same
  // shape as the autonomy codes above; outside the frozen ApiErrorCode
  // enum). Ownership failures stay 404 above.
  if (error instanceof LearningVersionConflictError) {
    return c.json(
      {
        error: {
          code: "learning_version_conflict",
          message: "learning version conflict",
        },
      },
      409,
    );
  }
  if (error instanceof LearningStateConflictError) {
    return c.json(
      {
        error: {
          code: "learning_state_conflict",
          message: "learning state conflict",
        },
      },
      409,
    );
  }
  // AV03 delegation-handoff slice: CAS version conflicts and illegal
  // lifecycle transitions / invalid verification inputs map to fixed 409
  // codes (same shape as the autonomy codes above). Ownership failures
  // stay 404 above.
  if (error instanceof HandoffVersionConflictError) {
    return c.json(
      {
        error: {
          code: "handoff_version_conflict",
          message: "handoff version conflict",
        },
      },
      409,
    );
  }
  if (error instanceof HandoffStateConflictError) {
    return c.json(
      {
        error: {
          code: "handoff_state_conflict",
          message: "handoff state conflict",
        },
      },
      409,
    );
  }
  // AV shadow slice: CAS version conflicts, illegal lifecycle transitions,
  // and lease races map to fixed 409 codes (same shape as the autonomy
  // codes above; outside the frozen ApiErrorCode enum). No 500 swallows a
  // security-relevant conflict; ownership failures stay 404 above.
  if (error instanceof ShadowVersionConflictError) {
    return c.json(
      {
        error: {
          code: "shadow_version_conflict",
          message: "shadow version conflict",
        },
      },
      409,
    );
  }
  if (error instanceof ShadowStateConflictError) {
    return c.json(
      {
        error: {
          code: "shadow_state_conflict",
          message: "shadow state conflict",
        },
      },
      409,
    );
  }
  if (error instanceof ShadowLeaseConflictError) {
    return c.json(
      {
        error: {
          code: "shadow_lease_conflict",
          message: "shadow lease conflict",
        },
      },
      409,
    );
  }
  // AV05 notification slice: an explicit ack under a stable key on a
  // DIFFERENT notification (or a second key on an acked one) is a fixed
  // 409; a renumbered durable source refuses with a fixed 409 (never an
  // auto-reset, never dropped notices). Ownership stays 404 above.
  if (error instanceof NotificationKeyConflictError) {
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
  if (error instanceof NotificationProjectionResetError) {
    return c.json(
      {
        error: {
          code: "notification_projection_reset_required",
          message: "notification projection reset required",
        },
      },
      409,
    );
  }
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "server_shutting_down"
  ) {
    return shuttingDown(c);
  }
  return apiError(c, 500, "internal_error", "internal error");
}

/** Generic draining replay: stored key replays verbatim, else null (→ 503). */
export interface StoredReplayAttempt<S extends z.ZodType> {
  lookup: () => { found: boolean };
  invoke: () => { replayed: boolean; status: number; body: unknown };
  schema: S;
  log: (body: z.output<S>, status: number) => void;
  onError?: (error: unknown) => Response | null;
}

export function isEmptyBody(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length === 0
  );
}

export function tryReplayStored<S extends z.ZodType>(
  c: Context,
  attempt: StoredReplayAttempt<S>,
): Response | null {
  let stored: { found: boolean };
  try {
    stored = attempt.lookup();
  } catch {
    return null;
  }
  if (!stored.found) {
    return null;
  }
  try {
    const out = attempt.invoke();
    if (!out.replayed) {
      return null;
    }
    const body = attempt.schema.parse(out.body);
    attempt.log(body, out.status);
    return c.json(body as never, out.status as 202);
  } catch (error) {
    return attempt.onError?.(error) ?? null;
  }
}
