import { describe, expect, it } from "vitest";
import {
  DeletePendingMessageResponseSchema,
  PendingMessageListResponseSchema,
  PendingMessageSchema,
  PostMessageOrPendingResponseSchema,
  PostMessageQueuedResponseSchema,
} from "../src/index.js";

const UUID = "123e4567-e89b-42d3-a456-426614174000";
const PENDING_ID = "223e4567-e89b-42d3-a456-426614174000";
const TURN_ID = "323e4567-e89b-42d3-a456-426614174000";
const RUN_ID = "423e4567-e89b-42d3-a456-426614174000";

const pending = {
  id: PENDING_ID,
  position: 1,
  text: "queued",
  createdAt: 1790000000000,
};

describe("pending message contracts", () => {
  it("accepts a valid pending message and rejects bad fields", () => {
    expect(PendingMessageSchema.parse(pending)).toEqual(pending);
    expect(
      PendingMessageSchema.safeParse({ ...pending, position: 0 }).success,
    ).toBe(false);
    expect(
      PendingMessageSchema.safeParse({ ...pending, text: "" }).success,
    ).toBe(false);
    expect(
      PendingMessageSchema.safeParse({ ...pending, extra: true }).success,
    ).toBe(false);
  });

  it("bounds the pending list at 100 entries", () => {
    expect(
      PendingMessageListResponseSchema.parse({ messages: [pending] }),
    ).toEqual({ messages: [pending] });
    const tooMany = Array.from({ length: 101 }, (_, i) => ({
      ...pending,
      position: i + 1,
    }));
    expect(
      PendingMessageListResponseSchema.safeParse({ messages: tooMany }).success,
    ).toBe(false);
  });

  it("discriminates accepted runs from queued pending responses", () => {
    const accepted = {
      sessionId: UUID,
      turnId: TURN_ID,
      run: { id: RUN_ID, attempt: 1, status: "queued" },
    };
    const queued = { sessionId: UUID, pending };
    expect(PostMessageOrPendingResponseSchema.parse(accepted)).toEqual(
      accepted,
    );
    expect(PostMessageOrPendingResponseSchema.parse(queued)).toEqual(queued);
    expect(PostMessageQueuedResponseSchema.parse(queued)).toEqual(queued);
    expect(
      PostMessageOrPendingResponseSchema.safeParse({
        sessionId: UUID,
        pending: { ...pending, position: 1.5 },
      }).success,
    ).toBe(false);
  });

  it("accepts only the literal-true delete acknowledgement", () => {
    expect(
      DeletePendingMessageResponseSchema.parse({ ok: true, id: PENDING_ID }),
    ).toEqual({ ok: true, id: PENDING_ID });
    expect(
      DeletePendingMessageResponseSchema.safeParse({
        ok: false,
        id: PENDING_ID,
      }).success,
    ).toBe(false);
  });
});
