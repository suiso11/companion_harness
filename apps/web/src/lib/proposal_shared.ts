// AV03 conversation-proposal shared pure state (no DOM): guards and labels
// for the native Svelte ProposalsPanel. Pure guards + labels only — no HTTP,
// no document access.

import { isRecord, readCursor, readHasMore, textOf } from "./view_shared.js";

export { isRecord, readCursor, readHasMore, textOf };

export interface ProposalView {
  readonly id: string;
  readonly sessionId: string;
  readonly scope: string;
  readonly target: "purpose" | "task";
  readonly draftKind: string;
  readonly purposeKind: string | null;
  readonly taskKind: string | null;
  readonly sourceQuote: string;
  readonly interpretation: string;
  readonly sourceKind: "model";
  readonly sourceTurnId: string;
  readonly sourceRunId: string;
  readonly parentPurposeId: string | null;
  readonly expectedParentVersion: number | null;
  readonly status: "pending" | "accepted" | "rejected";
  readonly version: number;
  readonly acceptedTargetId: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export function isProposalView(value: unknown): value is ProposalView {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === "string" &&
    typeof value.sessionId === "string" &&
    typeof value.scope === "string" &&
    (value.target === "purpose" || value.target === "task") &&
    typeof value.draftKind === "string" &&
    (value.purposeKind === null || typeof value.purposeKind === "string") &&
    (value.taskKind === null || typeof value.taskKind === "string") &&
    typeof value.sourceQuote === "string" &&
    typeof value.interpretation === "string" &&
    value.sourceKind === "model" &&
    typeof value.sourceTurnId === "string" &&
    typeof value.sourceRunId === "string" &&
    (value.parentPurposeId === null ||
      typeof value.parentPurposeId === "string") &&
    (value.expectedParentVersion === null ||
      typeof value.expectedParentVersion === "number") &&
    (value.status === "pending" ||
      value.status === "accepted" ||
      value.status === "rejected") &&
    typeof value.version === "number" &&
    (value.acceptedTargetId === null ||
      typeof value.acceptedTargetId === "string") &&
    typeof value.createdAt === "number" &&
    typeof value.updatedAt === "number"
  );
}

export function readItems(body: unknown): ProposalView[] {
  if (!isRecord(body)) return [];
  const items = body.items;
  if (!Array.isArray(items)) return [];
  return items.filter(isProposalView);
}

/** ALL owned pending drafts (never page-limited); -1 when unknown. */
export function readPendingCount(body: unknown): number {
  if (!isRecord(body)) return -1;
  return typeof body.pendingCount === "number" &&
    Number.isInteger(body.pendingCount) &&
    body.pendingCount >= 0
    ? body.pendingCount
    : -1;
}

export const DRAFT_KIND_TEXT: Record<string, string> = {
  casual: "雑談",
  wish: "希望",
  problem: "課題",
  task: "作業",
  deadline: "期限",
};

export const STATUS_TEXT: Record<string, string> = {
  pending: "未採用",
  accepted: "採用済み",
  rejected: "見送り",
};
