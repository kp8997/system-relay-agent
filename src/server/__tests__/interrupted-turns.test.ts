import { describe, expect, it } from "vitest";
import type { ChatMessage, SessionEvent } from "../../shared/chat.js";
import { placeInterruptedTurns, reconstructTurnActivities } from "../db.js";

let nextId = 1;
const at = (seconds: number) => new Date(Date.UTC(2026, 10, 30, 10, 0, seconds)).toISOString();

function ev<T extends SessionEvent["type"]>(
  type: T,
  seconds: number,
  payload: Extract<SessionEvent, { type: T }>["payload"]
): SessionEvent {
  return { id: nextId++, sessionId: "s1", type, payload, createdAt: at(seconds) } as SessionEvent;
}

const message = (id: string, role: ChatMessage["role"], content: string): ChatMessage => ({
  id,
  sessionId: "s1",
  role,
  content,
  createdAt: at(0)
});

const ALL = { isEarliest: true, isLatest: true };
const RESTART_REASON = "Paused for a relay update. It continues automatically after the restart.";

describe("cut-off turns", () => {
  it("rebuilds a restart-paused turn without a saved reply, after its user message", () => {
    const u1 = message("u1", "user", "deploy it");
    const u2 = message("u2", "user", "The relay restarted while you were working.");
    const a2 = message("a2", "assistant", "Continuing.");
    const events = [
      ev("user_message", 0, { message: u1 }),
      ev("assistant_delta", 1, { delta: "Building " }),
      ev("tool_call", 2, { callId: "t1", title: "Run docker compose", status: "in_progress" }),
      ev("assistant_delta", 3, { delta: "and deploying." }),
      ev("turn_cancelled", 4, { reason: RESTART_REASON }),
      ev("user_message", 10, { message: u2 }),
      ev("turn_done", 12, { message: a2 })
    ];
    const cancelId = events[4]!.id;

    const rebuilt = reconstructTurnActivities(events);
    expect(rebuilt.interruptedTurns).toHaveLength(1);
    const [turn] = rebuilt.interruptedTurns;
    expect(turn?.afterMessageId).toBe("u1");
    expect(turn?.message).toMatchObject({
      id: `interrupted-${cancelId}`,
      role: "assistant",
      content: "Building and deploying.",
      interrupted: "restart"
    });
    expect(rebuilt.turnActivities[`interrupted-${cancelId}`]?.toolCalls.map((call) => call.callId)).toEqual([
      "t1"
    ]);

    const placed = placeInterruptedTurns([u1, u2, a2], rebuilt.interruptedTurns, rebuilt.interruptedMessageIds, ALL);
    expect(placed.map((m) => m.id)).toEqual(["u1", `interrupted-${cancelId}`, "u2", "a2"]);
  });

  it("attaches activity to a saved cut-off reply and marks why it stopped", () => {
    const u1 = message("u1", "user", "hi");
    const saved = message("a1", "assistant", "Half an answer");
    const rebuilt = reconstructTurnActivities([
      ev("user_message", 0, { message: u1 }),
      ev("thought_delta", 1, { delta: "thinking" }),
      ev("assistant_delta", 2, { delta: "Half an answer" }),
      ev("turn_cancelled", 3, { reason: "Cancelled by user", message: saved })
    ]);
    expect(rebuilt.interruptedTurns).toEqual([]);
    expect(rebuilt.interruptedMessageIds.get("a1")).toBe("cancelled");
    expect(rebuilt.turnActivities.a1?.thoughtText).toBe("thinking");

    const placed = placeInterruptedTurns([u1, saved], [], rebuilt.interruptedMessageIds, ALL);
    expect(placed[1]).toMatchObject({ id: "a1", interrupted: "cancelled" });
  });

  it("keeps the partial reply of a failed turn and still reports the error", () => {
    const rebuilt = reconstructTurnActivities([
      ev("user_message", 0, { message: message("u1", "user", "hi") }),
      ev("assistant_delta", 1, { delta: "Partly done" }),
      ev("turn_error", 2, { error: "ACP connection closed" })
    ]);
    expect(rebuilt.interruptedTurns[0]?.message).toMatchObject({ content: "Partly done", interrupted: "error" });
    expect(rebuilt.lastTurnError).toBe("ACP connection closed");
  });

  it("rebuilds a turn the relay never ended once the next message arrives, or when no turn runs", () => {
    const u1 = message("u1", "user", "first");
    const open = [ev("user_message", 0, { message: u1 }), ev("assistant_delta", 1, { delta: "Lost text" })];

    // Still running: it is the live turn, not a cut-off one.
    const running = reconstructTurnActivities(open);
    expect(running.interruptedTurns).toEqual([]);
    expect(running.activeTurnText).toBe("Lost text");

    const idle = reconstructTurnActivities(open, { turnRunning: false });
    expect(idle.interruptedTurns[0]?.message).toMatchObject({ content: "Lost text", interrupted: "restart" });
    expect(idle.activeTurnText).toBe("");

    const next = reconstructTurnActivities([
      ...open,
      ev("user_message", 5, { message: message("u2", "user", "second") })
    ]);
    expect(next.interruptedTurns[0]?.afterMessageId).toBe("u1");
  });

  it("ignores a stop before the agent wrote anything", () => {
    const rebuilt = reconstructTurnActivities([
      ev("user_message", 0, { message: message("u1", "user", "hi") }),
      ev("turn_cancelled", 1, { reason: "Cancelled by user" })
    ]);
    expect(rebuilt.interruptedTurns).toEqual([]);
  });

  it("drops a rebuilt turn when its message is reverted, but keeps it when the message is retried", () => {
    const u1 = message("u1", "user", "hi");
    const base = [
      ev("user_message", 0, { message: u1 }),
      ev("assistant_delta", 1, { delta: "partial" }),
      ev("turn_cancelled", 2, { reason: RESTART_REASON })
    ];
    const reverted = reconstructTurnActivities([
      ...base,
      ev("session_reverted", 3, { removedMessageIds: ["u1"], reason: "revert" })
    ]);
    expect(reverted.interruptedTurns).toEqual([]);

    // Plan 26: a retry adds a new attempt; what the cut-off one did stays visible above it.
    const retried = reconstructTurnActivities([
      ...base,
      ev("session_reverted", 3, { removedMessageIds: [], reason: "retry", retryingMessageId: "u1" })
    ]);
    expect(retried.interruptedTurns).toEqual([
      expect.objectContaining({ afterMessageId: "u1", message: expect.objectContaining({ content: "partial" }) })
    ]);
  });

  it("keeps a saved cut-off reply visible when Retry deletes it", () => {
    const u1 = message("u1", "user", "deploy it");
    const cut = { ...message("a1", "assistant", "Building..."), interrupted: "restart" as const };
    const a2 = message("a2", "assistant", "Deployed.");
    const rebuilt = reconstructTurnActivities([
      ev("user_message", 0, { message: u1 }),
      ev("tool_call", 1, { callId: "t1", title: "Run docker compose", status: "completed" }),
      ev("turn_cancelled", 2, { reason: RESTART_REASON, message: cut }),
      ev("session_reverted", 3, { removedMessageIds: ["a1"], reason: "retry", retryingMessageId: "u1" }),
      ev("turn_done", 4, { message: a2 })
    ]);
    expect(rebuilt.interruptedMessageIds.has("a1")).toBe(false);
    expect(rebuilt.interruptedTurns).toEqual([
      expect.objectContaining({
        afterMessageId: "u1",
        message: expect.objectContaining({ content: "Building...", interrupted: "restart" })
      })
    ]);
    const keptId = rebuilt.interruptedTurns[0]!.message.id;
    expect(rebuilt.turnActivities[keptId]?.toolCalls.map((call) => call.callId)).toEqual(["t1"]);
    expect(rebuilt.turnActivities.a1).toBeUndefined();
  });

  it("keeps a turn a crash left open when its message is retried, with its steps and plan", () => {
    // Production, 2026-12-01: the relay was OOM-killed mid-turn (no end event), then the user
    // pressed Retry. The turn's 7-step plan and tool calls vanished from the chat.
    const u1 = message("u1", "user", "fix the UI");
    const a1 = message("a1", "assistant", "Fixed.");
    const events = [
      ev("user_message", 0, { message: u1 }),
      ev("tool_call", 1, { callId: "t1", title: "Read ChatWorkspace.tsx", status: "completed" }),
      ev("plan_update", 2, { entries: [{ content: "Fix focus border", priority: "high", status: "in_progress" }] }),
      ev("session_reverted", 30, { removedMessageIds: [], reason: "retry", retryingMessageId: "u1" }),
      ev("tool_call", 31, { callId: "t2", title: "Edit index.css", status: "completed" }),
      ev("turn_done", 40, { message: a1 })
    ];
    const rebuilt = reconstructTurnActivities(events);
    expect(rebuilt.interruptedTurns).toHaveLength(1);
    const cutOff = rebuilt.interruptedTurns[0]!;
    expect(cutOff).toMatchObject({ afterMessageId: "u1", message: { interrupted: "restart" } });
    const activity = rebuilt.turnActivities[cutOff.message.id]!;
    expect(activity.toolCalls.map((call) => call.callId)).toEqual(["t1"]);
    expect(activity.planSteps).toHaveLength(1);
    expect(rebuilt.turnActivities.a1?.toolCalls.map((call) => call.callId)).toEqual(["t2"]);
    expect(placeInterruptedTurns([u1, a1], rebuilt.interruptedTurns, rebuilt.interruptedMessageIds, ALL).map((m) => m.id)).toEqual([
      "u1",
      cutOff.message.id,
      "a1"
    ]);
  });

  it("leaves out turns whose message is on another page", () => {
    const placed = placeInterruptedTurns(
      [message("u9", "user", "later")],
      [{ afterMessageId: "u1", message: { ...message("interrupted-1", "assistant", "x"), interrupted: "restart" } }],
      new Map(),
      { isEarliest: false, isLatest: true }
    );
    expect(placed.map((m) => m.id)).toEqual(["u9"]);
  });

  it("places a turn with no known message by its time", () => {
    const early = { ...message("u1", "user", "a"), createdAt: at(0) };
    const late = { ...message("u2", "user", "b"), createdAt: at(20) };
    const orphan = { ...message("interrupted-9", "assistant", "x"), createdAt: at(10), interrupted: "error" as const };
    const turns = [{ afterMessageId: null, message: orphan }];
    expect(placeInterruptedTurns([early, late], turns, new Map(), ALL).map((m) => m.id)).toEqual([
      "u1",
      "interrupted-9",
      "u2"
    ]);
    // Its time is after this older page ends: it belongs to a later page.
    expect(
      placeInterruptedTurns([early], turns, new Map(), { isEarliest: true, isLatest: false }).map((m) => m.id)
    ).toEqual(["u1"]);
  });
});
