// MP6 main-chat pending queue: while a session has an active Run, a new
// message is stored durably (FIFO) and promoted to a normal Turn + queued
// Run once the session is idle. Deterministic in-memory DBs, no network.

import type {
  PendingMessage,
  PostMessageOrPendingResponse,
} from "@companion/contracts";
import { describe, expect, it } from "vitest";
import {
  closeKernelDatabase,
  createKernelRepository,
  type EngineClock,
  type KernelRepository,
  MAX_PENDING_MESSAGES_PER_SESSION,
  migrateKernelDatabase,
  openKernelDatabase,
  PendingQueueFullError,
  RepositoryNotFoundError,
  RunEngine,
  SessionBusyError,
  StrategyRegistry,
} from "../src/index.js";

const T0 = 1790000000000;

async function openRepo() {
  const handle = openKernelDatabase(":memory:");
  await migrateKernelDatabase({ db: handle.raw });
  return { handle, repo: createKernelRepository(handle.raw) };
}

function newSession(repo: KernelRepository, now: number): string {
  return repo.createSession({ key: crypto.randomUUID(), now }).body.sessionId;
}

function expectAccepted(body: PostMessageOrPendingResponse) {
  if (!("run" in body)) {
    throw new Error("expected accepted response");
  }
  return body;
}

function expectPending(body: PostMessageOrPendingResponse): PendingMessage {
  if (!("pending" in body)) {
    throw new Error("expected pending response");
  }
  return body.pending;
}

describe("pending message queue", () => {
  it("queues messages FIFO while a run is active without touching turns/runs", async () => {
    const { handle, repo } = await openRepo();
    try {
      const sessionId = newSession(repo, T0);
      const first = repo.postMessageOrQueue(
        sessionId,
        { text: "first" },
        { key: crypto.randomUUID(), now: T0 },
      );
      expect(first.status).toBe(202);
      expect(first.body).toEqual({
        sessionId,
        turnId: expect.any(String),
        run: { id: expect.any(String), attempt: 1, status: "queued" },
      });

      const second = repo.postMessageOrQueue(
        sessionId,
        { text: "second" },
        { key: crypto.randomUUID(), now: T0 + 1 },
      );
      expect(second.status).toBe(202);
      expect(second.replayed).toBe(false);
      expect(second.body).toEqual({
        sessionId,
        pending: {
          id: expect.any(String),
          position: 1,
          text: "second",
          createdAt: T0 + 1,
        },
      });

      const third = repo.postMessageOrQueue(
        sessionId,
        { text: "third" },
        { key: crypto.randomUUID(), now: T0 + 2 },
      );
      expect(third.body).toMatchObject({
        pending: { position: 2, text: "third" },
      });

      expect(
        repo
          .listPendingMessages(sessionId)
          .messages.map((m) => [m.position, m.text]),
      ).toEqual([
        [1, "second"],
        [2, "third"],
      ]);
      expect(repo.getHistory(sessionId, { limit: 10 }).items).toHaveLength(1);

      // Strict postMessage keeps throwing while a Run is active.
      expect(() =>
        repo.postMessage(
          sessionId,
          { text: "strict" },
          { key: crypto.randomUUID(), now: T0 + 3 },
        ),
      ).toThrow(SessionBusyError);
      expect(repo.listPendingMessages(sessionId).messages).toHaveLength(2);
    } finally {
      closeKernelDatabase(handle);
    }
  });

  it("replays the same pending message for a repeated Idempotency-Key", async () => {
    const { handle, repo } = await openRepo();
    try {
      const sessionId = newSession(repo, T0);
      repo.postMessageOrQueue(
        sessionId,
        { text: "active" },
        { key: crypto.randomUUID(), now: T0 },
      );
      const key = crypto.randomUUID();
      const queued = repo.postMessageOrQueue(
        sessionId,
        { text: "queued" },
        { key, now: T0 + 1 },
      );
      const replay = repo.postMessageOrQueue(
        sessionId,
        { text: "queued" },
        { key, now: T0 + 2 },
      );
      expect(replay.replayed).toBe(true);
      expect(replay.status).toBe(202);
      expect(replay.body).toEqual(queued.body);
      expect(repo.listPendingMessages(sessionId).messages).toHaveLength(1);
    } finally {
      closeKernelDatabase(handle);
    }
  });

  it("deletes pending messages and rejects unknown or foreign ids", async () => {
    const { handle, repo } = await openRepo();
    try {
      const session1 = newSession(repo, T0);
      const session2 = newSession(repo, T0);
      repo.postMessageOrQueue(
        session1,
        { text: "active 1" },
        { key: crypto.randomUUID(), now: T0 },
      );
      repo.postMessageOrQueue(
        session2,
        { text: "active 2" },
        { key: crypto.randomUUID(), now: T0 },
      );
      const one = expectPending(
        repo.postMessageOrQueue(
          session1,
          { text: "one" },
          { key: crypto.randomUUID(), now: T0 + 1 },
        ).body,
      );
      const two = expectPending(
        repo.postMessageOrQueue(
          session1,
          { text: "two" },
          { key: crypto.randomUUID(), now: T0 + 2 },
        ).body,
      );
      const foreign = expectPending(
        repo.postMessageOrQueue(
          session2,
          { text: "foreign" },
          { key: crypto.randomUUID(), now: T0 + 3 },
        ).body,
      );

      expect(repo.deletePendingMessage(session1, one.id)).toEqual({
        ok: true,
        id: one.id,
      });
      expect(repo.listPendingMessages(session1).messages).toEqual([two]);
      expect(() => repo.deletePendingMessage(session1, one.id)).toThrow(
        RepositoryNotFoundError,
      );
      expect(() => repo.deletePendingMessage(session1, foreign.id)).toThrow(
        RepositoryNotFoundError,
      );
      expect(() =>
        repo.deletePendingMessage(crypto.randomUUID(), two.id),
      ).toThrow(RepositoryNotFoundError);
      expect(() => repo.deletePendingMessage(session1, "not-a-uuid")).toThrow();
      expect(repo.listPendingMessages(session2).messages).toEqual([foreign]);
    } finally {
      closeKernelDatabase(handle);
    }
  });

  it("creates a Turn + queued Run when the session is idle", async () => {
    const { handle, repo } = await openRepo();
    try {
      const sessionId = newSession(repo, T0);
      const out = repo.postMessageOrQueue(
        sessionId,
        { text: "idle message" },
        { key: crypto.randomUUID(), now: T0 },
      );
      expect(out.status).toBe(202);
      expect(out.replayed).toBe(false);
      expect(out.body).toEqual({
        sessionId,
        turnId: expect.any(String),
        run: { id: expect.any(String), attempt: 1, status: "queued" },
      });
      expect(repo.listPendingMessages(sessionId).messages).toEqual([]);
    } finally {
      closeKernelDatabase(handle);
    }
  });

  it("promotes the oldest pending message in FIFO order once the session is idle", async () => {
    const { handle, repo } = await openRepo();
    try {
      const sessionId = newSession(repo, T0);
      const active = repo.postMessageOrQueue(
        sessionId,
        { text: "active" },
        { key: crypto.randomUUID(), now: T0 },
      );
      const activeRunId = expectAccepted(active.body).run.id;
      repo.startRun(activeRunId, { now: T0 + 1 });

      const firstQueued = repo.postMessageOrQueue(
        sessionId,
        { text: "queued first", uiContext: { draft: true } },
        {
          key: crypto.randomUUID(),
          now: T0 + 2,
          timeZone: "Asia/Tokyo",
          strategy: "m0-default",
          selectOnSuccess: false,
        },
      );
      const secondQueued = repo.postMessageOrQueue(
        sessionId,
        { text: "queued second" },
        {
          key: crypto.randomUUID(),
          now: T0 + 3,
          strategy: "fake-ok",
          selectOnSuccess: true,
        },
      );
      expect(firstQueued.body).toMatchObject({ pending: { position: 1 } });
      expect(secondQueued.body).toMatchObject({ pending: { position: 2 } });

      // Active run still in flight: nothing promotes.
      expect(repo.promotePendingMessages({ now: T0 + 10 })).toBe(0);
      expect(repo.listPendingMessages(sessionId).messages).toHaveLength(2);

      repo.completeRun(
        activeRunId,
        { version: 1, text: "done" },
        { now: T0 + 4 },
      );
      expect(repo.promotePendingMessages({ now: T0 + 10 })).toBe(1);
      expect(
        repo.listPendingMessages(sessionId).messages.map((m) => m.text),
      ).toEqual(["queued second"]);

      const run = repo.getActiveRun(sessionId);
      if (run === null) {
        throw new Error("expected promoted run");
      }
      expect(run.status).toBe("queued");
      expect(run.attempt).toBe(1);
      expect(run.strategy).toBe("m0-default");
      expect(run.selectOnSuccess).toBe(false);
      expect(run.createdAt).toBe(T0 + 10);
      const turn = repo.getTurn(run.turnId);
      expect(turn.input).toEqual({
        kind: "user_text",
        version: 1,
        text: "queued first",
      });
      expect(turn.frozenContext.temporal).toEqual({
        now: T0 + 2,
        timeZone: "Asia/Tokyo",
      });
      expect(turn.frozenContext.uiContext).toEqual({ draft: true });
      expect(turn.nextRunAttempt).toBe(2);
      const events = handle.raw
        .prepare("SELECT type FROM run_events WHERE run_id = ? ORDER BY seq")
        .all(run.id) as Array<{ type: string }>;
      expect(events.map((event) => event.type)).toEqual(["run.queued"]);

      // The promoted Run blocks the next pending until it is terminal.
      expect(repo.promotePendingMessages({ now: T0 + 11 })).toBe(0);
      repo.startRun(run.id, { now: T0 + 12 });
      repo.completeRun(
        run.id,
        { version: 1, text: "second done" },
        { now: T0 + 13 },
      );
      expect(repo.promotePendingMessages({ now: T0 + 20 })).toBe(1);
      expect(repo.listPendingMessages(sessionId).messages).toEqual([]);
      const history = repo.getHistory(sessionId, { limit: 10 });
      expect(
        history.items.map((item) =>
          item.kind === "user_text" ? item.text : "",
        ),
      ).toEqual(["active", "queued first", "queued second"]);
    } finally {
      closeKernelDatabase(handle);
    }
  });

  it("promotes pending messages through the engine pump once the session is idle", async () => {
    const { handle, repo } = await openRepo();
    // Manual clock: pump() is driven explicitly, no scheduled timer ever fires.
    const clock: EngineClock = {
      now: () => T0 + 100,
      sleep: async () => {},
      setTimeout: () => 1,
      clearTimeout: () => {},
    };
    const engine = new RunEngine({
      db: handle.raw,
      repo,
      registry: new StrategyRegistry(),
      clock,
    });
    try {
      const sessionId = newSession(repo, T0);
      const first = repo.postMessageOrQueue(
        sessionId,
        { text: "first" },
        { key: crypto.randomUUID(), now: T0, strategy: "fake-ok" },
      );
      const queued = repo.postMessageOrQueue(
        sessionId,
        { text: "second" },
        { key: crypto.randomUUID(), now: T0 + 1, strategy: "fake-ok" },
      );
      expect(queued.body).toMatchObject({ pending: { position: 1 } });
      const firstRunId = expectAccepted(first.body).run.id;
      repo.startRun(firstRunId, { now: T0 + 2 });
      repo.completeRun(
        firstRunId,
        { version: 1, text: "done" },
        { now: T0 + 3 },
      );
      expect(repo.listPendingMessages(sessionId).messages).toHaveLength(1);
      engine.start();
      engine.pump();
      expect(repo.listPendingMessages(sessionId).messages).toEqual([]);
      const promoted = repo.getActiveRun(sessionId);
      if (promoted === null) {
        throw new Error("expected promoted run");
      }
      expect(promoted.status).toBe("queued");
      expect(promoted.strategy).toBe("fake-ok");
      expect(repo.getTurn(promoted.turnId).input).toEqual({
        kind: "user_text",
        version: 1,
        text: "second",
      });
    } finally {
      await engine.shutdown({ drainMs: 0 });
      closeKernelDatabase(handle);
    }
  });

  it("rejects a message once the per-session pending queue is full", async () => {
    const { handle, repo } = await openRepo();
    try {
      const sessionId = newSession(repo, T0);
      repo.postMessageOrQueue(
        sessionId,
        { text: "active" },
        { key: crypto.randomUUID(), now: T0 },
      );
      for (let i = 0; i < MAX_PENDING_MESSAGES_PER_SESSION; i += 1) {
        repo.postMessageOrQueue(
          sessionId,
          { text: `pending-${i}` },
          { key: crypto.randomUUID(), now: T0 + i + 1 },
        );
      }
      expect(() =>
        repo.postMessageOrQueue(
          sessionId,
          { text: "overflow" },
          { key: crypto.randomUUID(), now: T0 + 100 },
        ),
      ).toThrow(PendingQueueFullError);
      expect(repo.listPendingMessages(sessionId).messages).toHaveLength(
        MAX_PENDING_MESSAGES_PER_SESSION,
      );
    } finally {
      closeKernelDatabase(handle);
    }
  });
});
