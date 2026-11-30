import { describe, expect, it } from "vitest";
import type { ChatMessage, TurnUsageRecord } from "../../shared/chat.js";
import { pairTurnUsages } from "../turnUsagePairing.js";

const msg = (id: string, role: ChatMessage["role"], extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id,
  sessionId: "s1",
  role,
  content: id,
  createdAt: "2026-11-30T10:00:00.000Z",
  ...extra
});

const usage = (id: string, messageId: string | null): TurnUsageRecord =>
  ({ id, sessionId: "s1", messageId, providerId: "claude", modelId: null, createdAt: "" }) as TurnUsageRecord;

describe("pairTurnUsages", () => {
  it("matches by message ID, so a cut-off reply doesn't shift later usage", () => {
    const messages = [
      msg("u1", "user"),
      msg("a1", "assistant", { interrupted: "restart" }),
      msg("u2", "user"),
      msg("a2", "assistant")
    ];
    const paired = pairTurnUsages(messages, [usage("x2", "a2")]);
    expect(paired.get("a1")).toBeUndefined();
    expect(paired.get("a2")?.id).toBe("x2");
  });

  it("gives old usage rows without an ID to finished replies in order", () => {
    const messages = [
      msg("a1", "assistant"),
      msg("a2", "assistant", { interrupted: "cancelled" }),
      msg("a3", "assistant")
    ];
    const paired = pairTurnUsages(messages, [usage("old1", null), usage("old2", null)]);
    expect(paired.get("a1")?.id).toBe("old1");
    expect(paired.get("a2")).toBeUndefined();
    expect(paired.get("a3")?.id).toBe("old2");
  });
});
