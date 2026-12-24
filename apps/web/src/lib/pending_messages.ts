// Durable pending-message queue projections (GET /pending-messages and the
// queued 202 response). Kept DOM-free so the FIFO ordering and defensive
// response parsing are unit-testable.
import { fetchJson } from "./api.js";

export interface PendingMessage {
  id: string;
  position: number;
  text: string;
  createdAt: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null) return null;
  return value as Record<string, unknown>;
}

function parsePending(value: unknown): PendingMessage | null {
  const r = asRecord(value);
  if (r === null) return null;
  if (
    typeof r.id !== "string" ||
    r.id.length === 0 ||
    typeof r.position !== "number" ||
    !Number.isInteger(r.position) ||
    r.position < 1 ||
    typeof r.text !== "string" ||
    r.text.length === 0 ||
    typeof r.createdAt !== "number"
  ) {
    return null;
  }
  return {
    id: r.id,
    position: r.position,
    text: r.text,
    createdAt: r.createdAt,
  };
}

export function parsePendingMessageList(
  body: unknown,
): PendingMessage[] | null {
  const r = asRecord(body);
  if (r === null || !Array.isArray(r.messages)) return null;
  const seen = new Set<string>();
  const items: PendingMessage[] = [];
  for (const value of r.messages) {
    const item = parsePending(value);
    if (item === null || seen.has(item.id)) continue;
    seen.add(item.id);
    items.push(item);
  }
  items.sort((a, b) => a.position - b.position);
  return items;
}

/** Parse the `{pending}` branch of POST /messages (202 queue response). */
export function parseQueuedPending(
  body: unknown,
  fallbackText: string,
  now: number,
): PendingMessage | null {
  const r = asRecord(body);
  if (r === null) return null;
  const parsed = parsePending(r.pending);
  if (parsed !== null) return parsed;
  const pending = asRecord(r.pending);
  if (
    pending === null ||
    typeof pending.id !== "string" ||
    pending.id.length === 0 ||
    typeof pending.position !== "number" ||
    !Number.isInteger(pending.position) ||
    pending.position < 1
  ) {
    return null;
  }
  // A queued response must be durable; fill only the fields the client
  // already knows if a proxy/test fixture omitted them.
  return {
    id: pending.id,
    position: pending.position,
    text:
      typeof pending.text === "string" && pending.text.length > 0
        ? pending.text
        : fallbackText,
    createdAt: typeof pending.createdAt === "number" ? pending.createdAt : now,
  };
}

export function upsertPendingMessage(
  list: PendingMessage[],
  item: PendingMessage,
): PendingMessage[] {
  const next = list.filter((entry) => entry.id !== item.id);
  next.push(item);
  next.sort((a, b) => a.position - b.position);
  return next;
}

export function removePendingMessage(
  list: PendingMessage[],
  id: string,
): PendingMessage[] {
  return list.filter((entry) => entry.id !== id);
}

const ACTIVE_RUN_STATUSES: ReadonlySet<string> = new Set([
  "queued",
  "running",
  "cancel_requested",
]);

export async function fetchActiveRun(
  sessionId: string,
): Promise<{ runId: string; turnId: string | null } | null> {
  try {
    const res = await fetchJson(
      `/api/sessions/${encodeURIComponent(sessionId)}/active-run`,
    );
    if (res.status !== 200) return null;
    const run = (res.body as { run?: unknown } | null)?.run as
      | Record<string, unknown>
      | null
      | undefined;
    if (
      !run ||
      typeof run.id !== "string" ||
      typeof run.status !== "string" ||
      !ACTIVE_RUN_STATUSES.has(run.status)
    ) {
      return null;
    }
    return {
      runId: run.id,
      turnId: typeof run.turnId === "string" ? run.turnId : null,
    };
  } catch {
    return null;
  }
}
