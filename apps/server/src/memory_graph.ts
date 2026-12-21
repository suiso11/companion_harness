// Conversation-memory graph projection helpers: bounded raw graph parsing,
// version-cached global paging, and handle minting. The graph cache map is
// owned by memory_service.ts and passed in explicitly; no module state
// lives here.

import { randomUUID } from "node:crypto";
import { isCanonicalIsoInstant } from "@companion/kernel";
import type { MemoryCliEnvelope } from "./memory_cli.js";
import {
  type ManagementContext,
  resolveManagementTarget,
} from "./memory_management.js";
import {
  countCodePoints,
  hasControlCode,
  MEMORY_GRAPH_EDGE_MAX,
  MEMORY_GRAPH_LABEL_MAX_CP,
  MEMORY_GRAPH_NODE_MAX,
  MEMORY_GRAPH_PAGE_MAX,
  MEMORY_GRAPH_VERSION_ATTEMPTS,
  type MemoryGraphEdgeResult,
  type MemoryGraphNodeResult,
  type MemoryGraphResult,
  MemoryManageError,
  normalizeTopics,
  type RawGraphEdge,
  type RawGraphNode,
} from "./memory_parse.js";
import { isRecord } from "./type_guards.js";

export type GraphLog = (
  level: "info" | "warn" | "error",
  code: string,
  fields?: { attempt?: number },
) => void;

export interface GraphCacheEntry {
  version: string;
  nodes: RawGraphNode[];
  edges: RawGraphEdge[];
  truncated: boolean;
}

export interface GraphContext extends ManagementContext {
  readonly pageLimit: number;
  readonly cache: Map<string, GraphCacheEntry>;
  readonly log: GraphLog;
}

interface RawGraph {
  readonly version: string;
  readonly nodes: RawGraphNode[];
  readonly edges: RawGraphEdge[];
  readonly truncated: boolean;
}

interface MintedGraphItem {
  handle: string;
  recordId: string;
  status: string;
  snippet: string;
}

function parseGraphVersion(
  data: Record<string, unknown> | null,
): string | null {
  if (data === null) {
    return null;
  }
  const version = data.version;
  // Real remind `graph.version` is an OPAQUE STRING token (e.g.
  // `o12:r40.7:a91:e3.2.2026-10-21...`). Companion must never parse its
  // internals: it only compares it for cache freshness and passes it
  // through. Malformed/oversized/control-bearing tokens fail closed.
  if (
    typeof version !== "string" ||
    version.length < 1 ||
    version.length > 256 ||
    hasControlCode(version)
  ) {
    return null;
  }
  return version;
}

function parseRawGraphNode(value: unknown): RawGraphNode | null {
  if (!isRecord(value)) {
    return null;
  }
  const { id, label, status, kind } = value;
  if (
    typeof id !== "string" ||
    id.length < 1 ||
    id.length > 256 ||
    hasControlCode(id) ||
    typeof label !== "string" ||
    label.length < 1 ||
    countCodePoints(label) > MEMORY_GRAPH_LABEL_MAX_CP ||
    (status !== "active" && status !== "retired") ||
    typeof kind !== "string" ||
    kind.length < 1 ||
    kind.length > 64 ||
    hasControlCode(kind)
  ) {
    return null;
  }
  const createdAt = value.createdAt;
  return {
    id,
    label,
    status,
    kind,
    // Topics are additive metadata: invalid entries are dropped one by
    // one; an invalid/absent list leaves the node valid with no topics.
    topics: normalizeTopics(value.topics),
    // Created-at is display metadata only: a non-canonical value is
    // omitted rather than re-rendered (same rule as recall items).
    ...(isCanonicalIsoInstant(createdAt) ? { createdAt } : {}),
  };
}

function parseRawGraphEdge(value: unknown): RawGraphEdge | null {
  if (!isRecord(value)) {
    return null;
  }
  const { from, to, kind } = value;
  if (
    typeof from !== "string" ||
    from.length < 1 ||
    from.length > 256 ||
    hasControlCode(from) ||
    typeof to !== "string" ||
    to.length < 1 ||
    to.length > 256 ||
    hasControlCode(to) ||
    (kind !== "related" && kind !== "consolidation" && kind !== "similar")
  ) {
    return null;
  }
  return { from, to, kind };
}

function dedupeRawGraphNodes(nodes: RawGraphNode[]): {
  nodes: RawGraphNode[];
  truncated: boolean;
} {
  const out: RawGraphNode[] = [];
  const seen = new Set<string>();
  let truncated = false;
  for (const node of nodes) {
    if (seen.has(node.id)) {
      continue;
    }
    if (out.length >= MEMORY_GRAPH_NODE_MAX) {
      truncated = true;
      break;
    }
    seen.add(node.id);
    out.push(node);
  }
  return { nodes: out, truncated };
}

function boundRawGraphEdges(
  edges: RawGraphEdge[],
  nodeIds: ReadonlySet<string>,
): { edges: RawGraphEdge[]; truncated: boolean } {
  const out: RawGraphEdge[] = [];
  const seen = new Set<string>();
  let truncated = false;
  for (const edge of edges) {
    if (!nodeIds.has(edge.from) || !nodeIds.has(edge.to)) {
      continue;
    }
    // Similar edges are semantically undirected: dedupe the pair
    // regardless of which endpoint listed it (graph.page lists only the
    // smaller endpoint, local graph may emit either direction).
    const key =
      edge.kind === "similar"
        ? `similar\u0000${[edge.from, edge.to].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).join("\u0000")}`
        : `${edge.from}\u0000${edge.to}\u0000${edge.kind}`;
    if (seen.has(key)) {
      continue;
    }
    if (out.length >= MEMORY_GRAPH_EDGE_MAX) {
      truncated = true;
      break;
    }
    seen.add(key);
    out.push(edge);
  }
  return { edges: out, truncated };
}

function parseGraphPage(data: Record<string, unknown> | null): {
  nodes: RawGraphNode[];
  edges: RawGraphEdge[];
  nextCursor: string | null;
  version: string;
} | null {
  if (data === null || !Array.isArray(data.nodes)) {
    return null;
  }
  const version = parseGraphVersion(data);
  if (version === null) {
    return null;
  }
  const rawCursor = data.nextCursor;
  let nextCursor: string | null = null;
  if (rawCursor !== undefined && rawCursor !== null) {
    if (
      typeof rawCursor !== "string" ||
      rawCursor.length < 1 ||
      rawCursor.length > 512 ||
      hasControlCode(rawCursor)
    ) {
      return null;
    }
    nextCursor = rawCursor;
  }
  const nodes: RawGraphNode[] = [];
  const edges: RawGraphEdge[] = [];
  for (const value of data.nodes) {
    const node = parseRawGraphNode(value);
    if (node === null) {
      // Fail closed per node: one malformed node is skipped whole (it
      // never contributes a node or edges), the page still parses.
      continue;
    }
    nodes.push(node);
    const rawOut = isRecord(value) ? value.out : undefined;
    if (Array.isArray(rawOut)) {
      for (const out of rawOut) {
        // Real `graph.page` emits adjacency edges as `{to, kind}` (the
        // source is the containing node), never raw `{from,to}` pairs.
        const edge = parseRawGraphEdge(
          isRecord(out) ? { ...out, from: node.id } : out,
        );
        if (edge !== null) {
          edges.push(edge);
        }
      }
    }
  }
  return { nodes, edges, nextCursor, version };
}

function parseGraphLocal(data: Record<string, unknown> | null): {
  center: string | null;
  nodes: RawGraphNode[];
  edges: RawGraphEdge[];
  version: string;
  truncated: boolean;
} | null {
  if (data === null || !Array.isArray(data.nodes)) {
    return null;
  }
  const version = parseGraphVersion(data);
  if (version === null) {
    return null;
  }
  let center: string | null = null;
  if (data.center !== undefined && data.center !== null) {
    if (
      typeof data.center !== "string" ||
      data.center.length < 1 ||
      data.center.length > 256 ||
      hasControlCode(data.center)
    ) {
      return null;
    }
    center = data.center;
  }
  const nodes: RawGraphNode[] = [];
  for (const value of data.nodes) {
    const node = parseRawGraphNode(value);
    if (node !== null) {
      nodes.push(node);
    }
  }
  const edges: RawGraphEdge[] = [];
  if (Array.isArray(data.edges)) {
    for (const value of data.edges) {
      const edge = parseRawGraphEdge(value);
      if (edge !== null) {
        edges.push(edge);
      }
    }
  }
  return {
    center,
    nodes,
    edges,
    version,
    truncated: data.truncated === true,
  };
}

async function callGraphCli(
  ctx: GraphContext,
  op: "graph.local" | "graph.page" | "graph.version",
  params: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<MemoryCliEnvelope> {
  try {
    return await ctx.cliCall(ctx.address, op, params, undefined, {
      ...(signal !== undefined ? { signal } : {}),
    });
  } catch {
    throw new MemoryManageError("service_unavailable");
  }
}

/**
 * Fixed graph failure mapping: an old remind that does not know the graph
 * ops answers BAD_REQUEST -> distinct `memory_graph_unavailable` (routes
 * render 503); transient store/timeout failures stay service_unavailable;
 * other local failures fail closed as target_not_found.
 */
function graphFailure(
  log: GraphLog,
  envelope: MemoryCliEnvelope,
  fallback: "target_not_found" | "service_unavailable",
): never {
  if (envelope.code === "BAD_REQUEST") {
    throw new MemoryManageError("memory_graph_unavailable");
  }
  if (envelope.code === "TIMEOUT") {
    log("warn", "memory_graph_cli_timeout");
    throw new MemoryManageError("service_unavailable");
  }
  if (envelope.code === "STORE_UNAVAILABLE") {
    log("warn", "memory_graph_store_unavailable");
    throw new MemoryManageError("service_unavailable");
  }
  throw new MemoryManageError(fallback);
}

async function fetchGlobalGraph(
  ctx: GraphContext,
  input: {
    includeRetired: boolean;
    signal?: AbortSignal;
  },
): Promise<RawGraph> {
  for (let attempt = 1; ; attempt += 1) {
    const out = await readGlobalGraph(ctx, input);
    if (out !== null) {
      return out;
    }
    ctx.log("warn", "memory_graph_version_drift", { attempt });
    if (attempt >= MEMORY_GRAPH_VERSION_ATTEMPTS) {
      throw new MemoryManageError("service_unavailable");
    }
  }
}

/**
 * One global read. Returns null when the store changed between the
 * version probe and a page (caller re-reads instead of surfacing 503).
 */
async function readGlobalGraph(
  ctx: GraphContext,
  input: {
    includeRetired: boolean;
    signal?: AbortSignal;
  },
): Promise<RawGraph | null> {
  const versionEnvelope = await callGraphCli(
    ctx,
    "graph.version",
    { scope: ctx.scope },
    input.signal,
  );
  if (!versionEnvelope.ok) {
    graphFailure(ctx.log, versionEnvelope, "service_unavailable");
  }
  const version = parseGraphVersion(versionEnvelope.data);
  if (version === null) {
    throw new MemoryManageError("service_unavailable");
  }
  const cacheKey = `${ctx.scope}\u0000${input.includeRetired ? "1" : "0"}`;
  const cached = ctx.cache.get(cacheKey);
  if (cached !== undefined && cached.version === version) {
    return cached;
  }

  const nodes: RawGraphNode[] = [];
  const rawEdges: RawGraphEdge[] = [];
  const nodeIds = new Set<string>();
  let cursor: string | undefined;
  let truncated = false;
  let pages = 0;
  for (;;) {
    ctx.ensureActive(input.signal);
    pages += 1;
    if (pages > MEMORY_GRAPH_PAGE_MAX) {
      throw new MemoryManageError("service_unavailable");
    }
    const params: Record<string, unknown> = {
      scope: ctx.scope,
      includeRetired: input.includeRetired,
      limit: ctx.pageLimit,
    };
    if (cursor !== undefined) {
      params.cursor = cursor;
    }
    const envelope = await callGraphCli(
      ctx,
      "graph.page",
      params,
      input.signal,
    );
    if (!envelope.ok) {
      graphFailure(ctx.log, envelope, "service_unavailable");
    }
    const page = parseGraphPage(envelope.data);
    if (page === null) {
      throw new MemoryManageError("service_unavailable");
    }
    if (page.version !== version) {
      return null;
    }
    for (const node of page.nodes) {
      if (nodeIds.has(node.id)) {
        continue;
      }
      if (nodes.length >= MEMORY_GRAPH_NODE_MAX) {
        truncated = true;
        break;
      }
      nodeIds.add(node.id);
      nodes.push(node);
    }
    rawEdges.push(...page.edges);
    if (truncated) {
      break;
    }
    if (nodes.length >= MEMORY_GRAPH_NODE_MAX) {
      if (page.nextCursor !== null) {
        truncated = true;
      }
      break;
    }
    if (page.nextCursor === null) {
      break;
    }
    if (page.nextCursor === cursor) {
      throw new MemoryManageError("service_unavailable");
    }
    cursor = page.nextCursor;
  }
  ctx.ensureActive(input.signal);
  const boundedEdges = boundRawGraphEdges(rawEdges, nodeIds);
  truncated = truncated || boundedEdges.truncated;
  const entry = {
    version,
    nodes,
    edges: boundedEdges.edges,
    truncated,
  };
  ctx.cache.set(cacheKey, entry);
  return entry;
}

function mintGraphProjection(
  ctx: GraphContext,
  input: {
    sessionId: string;
    runId: string | null;
    scope: "global" | "local";
    version: string;
    center: string | null;
    nodes: RawGraphNode[];
    edges: RawGraphEdge[];
    truncated: boolean;
  },
): MemoryGraphResult {
  let searchId: string;
  let minted: MintedGraphItem[];
  try {
    searchId = ctx.repo.getOrCreateMemoryGraphSearch(
      {
        searchId: randomUUID(),
        sessionId: input.sessionId,
        runId: input.runId,
        scope: ctx.scope,
      },
      { now: ctx.now() },
    );
    minted = ctx.repo.mintMemoryGraphItems(
      {
        searchId,
        items: input.nodes.map((node) => ({
          recordId: node.id,
          status: node.status,
          snippet: node.label,
        })),
      },
      { now: ctx.now() },
    );
  } catch {
    throw new MemoryManageError("service_unavailable");
  }
  const handleByRecordId = new Map<string, string>();
  for (const item of minted) {
    handleByRecordId.set(item.recordId, item.handle);
  }
  const nodes: MemoryGraphNodeResult[] = input.nodes.map((node, index) => {
    const mintedItem = minted[index];
    const handle = mintedItem?.handle ?? handleByRecordId.get(node.id) ?? "";
    return {
      handle,
      label: node.label,
      status: node.status,
      kind: node.kind,
      ...(node.topics.length > 0 ? { topics: node.topics } : {}),
      ...(node.createdAt !== undefined ? { createdAt: node.createdAt } : {}),
    };
  });
  const edges: MemoryGraphEdgeResult[] = [];
  for (const edge of input.edges) {
    const from = handleByRecordId.get(edge.from);
    const to = handleByRecordId.get(edge.to);
    if (from === undefined || to === undefined) {
      continue;
    }
    edges.push({ from, to, kind: edge.kind });
  }
  const center =
    input.center === null ? null : (handleByRecordId.get(input.center) ?? null);
  return {
    searchId,
    version: input.version,
    scope: input.scope,
    center,
    nodes,
    edges: edges.slice(0, MEMORY_GRAPH_EDGE_MAX),
    truncated: input.truncated,
  };
}

export async function readMemoryGraphGlobal(
  ctx: GraphContext,
  sessionId: string,
  input: {
    includeRetired: boolean;
    runId: string | null;
    signal: AbortSignal;
  },
): Promise<MemoryGraphResult> {
  const raw = await fetchGlobalGraph(ctx, {
    includeRetired: input.includeRetired,
    signal: input.signal,
  });
  ctx.ensureActive(input.signal);
  return mintGraphProjection(ctx, {
    sessionId,
    runId: input.runId,
    scope: "global",
    version: raw.version,
    center: null,
    nodes: raw.nodes,
    edges: raw.edges,
    truncated: raw.truncated,
  });
}

export async function readMemoryGraphLocal(
  ctx: GraphContext,
  sessionId: string,
  input: {
    searchId: string;
    handle: string;
    depth: 1 | 2;
    runId: string | null;
    signal: AbortSignal;
  },
): Promise<MemoryGraphResult> {
  ctx.ensureActive(input.signal);
  // Resolve through the SAME session-bound snapshot path as detail:
  // a handle is valid only in the session whose search created it, and
  // the record id is the historical snapshot target (never rebound).
  const resolved = resolveManagementTarget(
    ctx,
    sessionId,
    input.searchId,
    input.handle,
    true,
  );
  if ("refused" in resolved) {
    throw new MemoryManageError("target_not_found");
  }
  const envelope = await callGraphCli(
    ctx,
    "graph.local",
    { scope: ctx.scope, id: resolved.bound.recordId, depth: input.depth },
    input.signal,
  );
  if (!envelope.ok) {
    graphFailure(ctx.log, envelope, "target_not_found");
  }
  const parsed = parseGraphLocal(envelope.data);
  if (parsed === null) {
    throw new MemoryManageError("service_unavailable");
  }
  const bounded = dedupeRawGraphNodes(parsed.nodes);
  const nodeIds = new Set(bounded.nodes.map((node) => node.id));
  const boundedEdges = boundRawGraphEdges(parsed.edges, nodeIds);
  ctx.ensureActive(input.signal);
  return mintGraphProjection(ctx, {
    sessionId,
    runId: input.runId,
    scope: "local",
    version: parsed.version,
    center: parsed.center,
    nodes: bounded.nodes,
    edges: boundedEdges.edges,
    truncated: parsed.truncated || bounded.truncated || boundedEdges.truncated,
  });
}
