import { describe, expect, it } from "vitest";
import type { ChatMessage, SessionEvent } from "../../shared/chat.js";
import { reconstructTurnActivities } from "../db.js";

let nextId = 1;
const at = (seconds: number) => new Date(Date.UTC(2026, 10, 29, 10, 0, seconds)).toISOString();

function ev<T extends SessionEvent["type"]>(
  type: T,
  seconds: number,
  payload: Extract<SessionEvent, { type: T }>["payload"]
): SessionEvent {
  return { id: nextId++, sessionId: "s1", type, payload, createdAt: at(seconds) } as SessionEvent;
}

const userMessage: ChatMessage = { id: "u1", sessionId: "s1", role: "user", content: "hi", createdAt: at(0) };
const assistantMessage: ChatMessage = {
  id: "a1",
  sessionId: "s1",
  role: "assistant",
  content: "done",
  createdAt: at(40)
};

describe("thinking duration reconstruction", () => {
  it("sums thinking segments, each ending at the next non-thought event", () => {
    const { turnActivities } = reconstructTurnActivities([
      ev("user_message", 0, { message: userMessage }),
      ev("thought_delta", 1, { delta: "Let me" }),
      ev("usage_update", 3, { used: 1, size: 10 } as never),
      ev("thought_delta", 5, { delta: " look" }),
      ev("tool_call", 11, { callId: "t1", title: "Read", status: "completed" }),
      ev("thought_delta", 20, { delta: " again" }),
      ev("assistant_delta", 24, { delta: "done" }),
      ev("turn_done", 40, { message: assistantMessage })
    ]);
    // 1s → 11s (usage_update doesn't end a segment) + 20s → 24s
    expect(turnActivities.a1?.thoughtDurationMs).toBe(14_000);
  });

  it("exposes the open segment of a live turn for the client timer", () => {
    const { activeTurnActivity } = reconstructTurnActivities([
      ev("user_message", 0, { message: userMessage }),
      ev("thought_delta", 2, { delta: "a" }),
      ev("tool_call", 6, { callId: "t1", title: "Read", status: "completed" }),
      ev("thought_delta", 9, { delta: "b" })
    ]);
    expect(activeTurnActivity?.thoughtDurationMs).toBe(4_000);
    expect(activeTurnActivity?.thoughtSegmentStartedAt).toBe(Date.parse(at(9)));
  });

  it("omits the duration when the turn had no reasoning", () => {
    const { turnActivities } = reconstructTurnActivities([
      ev("user_message", 0, { message: userMessage }),
      ev("tool_call", 3, { callId: "t1", title: "Read", status: "completed" }),
      ev("turn_done", 40, { message: assistantMessage })
    ]);
    expect(turnActivities.a1?.thoughtDurationMs).toBeUndefined();
  });
});
