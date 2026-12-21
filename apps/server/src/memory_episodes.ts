// Episodic reference page helpers (read-only summaries). Parsing and page
// fetches are stateless; the service supplies CLI/scope context explicitly.

import { isCanonicalIsoInstant } from "@companion/kernel";
import type {
  callMemoryCli,
  MemoryCliAddress,
  MemoryCliEnvelope,
} from "./memory_cli.js";
import {
  hasControlCode,
  type MemoryEpisodeItemResult,
  type MemoryEpisodesResult,
  type MemoryEpisodeWindowResult,
  type MemoryEpisodeWindowsResult,
  MemoryManageError,
} from "./memory_parse.js";
import { isRecord } from "./type_guards.js";

/** Explicit service dependencies for episode reads. */
export interface EpisodeContext {
  readonly cliCall: typeof callMemoryCli;
  readonly address: MemoryCliAddress;
  readonly scope: string;
}

async function callEpisodeCli(
  ctx: EpisodeContext,
  op: "episode.list" | "episode.windows",
  params: Record<string, unknown>,
): Promise<MemoryCliEnvelope> {
  try {
    return await ctx.cliCall(ctx.address, op, params, undefined);
  } catch {
    throw new MemoryManageError("service_unavailable");
  }
}

function clampEpisodeLimit(
  value: number | undefined,
  fallback: number,
): number {
  if (value === undefined || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(Math.max(Math.trunc(value), 1), 50);
}

function parseEpisodeCursor(
  value: unknown,
):
  | { readonly ok: true; readonly value: string | null }
  | { readonly ok: false } {
  if (value === undefined || value === null) {
    return { ok: true, value: null };
  }
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > 512 ||
    hasControlCode(value)
  ) {
    return { ok: false };
  }
  return { ok: true, value };
}

function parseEpisodeItem(value: unknown): MemoryEpisodeItemResult | null {
  if (!isRecord(value)) {
    return null;
  }
  const {
    episodeKey,
    startAt,
    endAt,
    eventCount,
    summarySnippet,
    summaryTruncated,
    stale,
  } = value;
  if (
    typeof episodeKey !== "string" ||
    episodeKey.length < 1 ||
    episodeKey.length > 256 ||
    hasControlCode(episodeKey) ||
    !isCanonicalIsoInstant(startAt) ||
    !isCanonicalIsoInstant(endAt) ||
    typeof eventCount !== "number" ||
    !Number.isSafeInteger(eventCount) ||
    eventCount < 0 ||
    typeof summarySnippet !== "string" ||
    typeof summaryTruncated !== "boolean" ||
    typeof stale !== "boolean"
  ) {
    return null;
  }
  return {
    episodeKey,
    startAt,
    endAt,
    eventCount,
    summarySnippet,
    summaryTruncated,
    stale,
  };
}

function parseEpisodeWindow(value: unknown): MemoryEpisodeWindowResult | null {
  if (!isRecord(value) || !isRecord(value.span)) {
    return null;
  }
  const { start, end } = value.span;
  if (
    typeof start !== "number" ||
    !Number.isSafeInteger(start) ||
    start < 0 ||
    typeof end !== "number" ||
    !Number.isSafeInteger(end) ||
    end < 0 ||
    typeof value.snippet !== "string" ||
    typeof value.truncated !== "boolean"
  ) {
    return null;
  }
  return {
    spanStart: start,
    spanEnd: end,
    snippet: value.snippet,
    truncated: value.truncated,
  };
}

function parseEpisodeListPage(
  data: Record<string, unknown> | null,
): MemoryEpisodesResult | null {
  if (data === null || !Array.isArray(data.items)) {
    return null;
  }
  const cursor = parseEpisodeCursor(data.nextCursor);
  if (!cursor.ok) {
    return null;
  }
  const items: MemoryEpisodeItemResult[] = [];
  for (const value of data.items) {
    const item = parseEpisodeItem(value);
    if (item === null) {
      return null;
    }
    items.push(item);
  }
  return { items, nextCursor: cursor.value };
}

function parseEpisodeWindowsPage(
  data: Record<string, unknown> | null,
): MemoryEpisodeWindowsResult | null {
  if (data === null || !Array.isArray(data.items)) {
    return null;
  }
  const cursor = parseEpisodeCursor(data.nextCursor);
  if (!cursor.ok) {
    return null;
  }
  const items: MemoryEpisodeWindowResult[] = [];
  for (const value of data.items) {
    const item = parseEpisodeWindow(value);
    if (item === null) {
      return null;
    }
    items.push(item);
  }
  return { items, nextCursor: cursor.value };
}

export async function fetchMemoryEpisodes(
  ctx: EpisodeContext,
  input: {
    limit?: number;
    cursor?: string;
  },
): Promise<MemoryEpisodesResult> {
  const params: Record<string, unknown> = {
    scope: ctx.scope,
    kind: "session",
    limit: clampEpisodeLimit(input.limit, 20),
  };
  if (input.cursor !== undefined) {
    params.cursor = input.cursor;
  }
  const envelope = await callEpisodeCli(ctx, "episode.list", params);
  if (!envelope.ok) {
    throw new MemoryManageError("service_unavailable");
  }
  const page = parseEpisodeListPage(envelope.data);
  if (page === null) {
    throw new MemoryManageError("service_unavailable");
  }
  return page;
}

export async function fetchMemoryEpisodeWindows(
  ctx: EpisodeContext,
  input: {
    episodeKey: string;
    limit?: number;
    cursor?: string;
  },
): Promise<MemoryEpisodeWindowsResult> {
  const params: Record<string, unknown> = {
    scope: ctx.scope,
    kind: "session",
    episodeKey: input.episodeKey,
    limit: clampEpisodeLimit(input.limit, 50),
  };
  if (input.cursor !== undefined) {
    params.cursor = input.cursor;
  }
  const envelope = await callEpisodeCli(ctx, "episode.windows", params);
  if (!envelope.ok) {
    throw new MemoryManageError("service_unavailable");
  }
  const page = parseEpisodeWindowsPage(envelope.data);
  if (page === null) {
    throw new MemoryManageError("service_unavailable");
  }
  return page;
}
