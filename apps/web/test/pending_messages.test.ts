import { describe, expect, test } from "vitest";
import {
  type PendingMessage,
  parsePendingMessageList,
  parseQueuedPending,
  removePendingMessage,
  upsertPendingMessage,
} from "../src/lib/pending_messages.js";

const one: PendingMessage = {
  id: "p1",
  position: 2,
  text: "second",
  createdAt: 10,
};
const two: PendingMessage = {
  id: "p2",
  position: 1,
  text: "first",
  createdAt: 20,
};

describe("pending message queue projections", () => {
  test("list parses FIFO by position and drops invalid/duplicate rows", () => {
    const parsed = parsePendingMessageList({
      messages: [
        one,
        two,
        { ...two, position: 3 },
        { id: "bad", position: 0, text: "x", createdAt: 1 },
        null,
      ],
    });
    expect(parsed).toEqual([two, one]);
    expect(parsePendingMessageList({ messages: "nope" })).toBeNull();
    expect(parsePendingMessageList(null)).toBeNull();
  });

  test("queued response parses pending, falling back to local text/time", () => {
    expect(
      parseQueuedPending({ sessionId: "s", pending: one }, "fallback", 99),
    ).toEqual(one);
    expect(
      parseQueuedPending(
        { sessionId: "s", pending: { id: "p3", position: 4 } },
        "local text",
        99,
      ),
    ).toEqual({ id: "p3", position: 4, text: "local text", createdAt: 99 });
    expect(
      parseQueuedPending({ turnId: "t", run: { id: "r" } }, "x", 1),
    ).toBeNull();
    expect(
      parseQueuedPending({ pending: { id: "p", position: "1" } }, "x", 1),
    ).toBeNull();
  });

  test("upsert reorders by position and remove drops by id", () => {
    expect(upsertPendingMessage([one], two)).toEqual([two, one]);
    const edited = { ...one, text: "edited" };
    expect(upsertPendingMessage([one], edited)).toEqual([edited]);
    expect(removePendingMessage([two, one], "p1")).toEqual([two]);
    expect(removePendingMessage([two, one], "missing")).toEqual([two, one]);
  });
});
