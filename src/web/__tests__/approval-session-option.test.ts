import { describe, expect, it } from "vitest";
import type { ApprovalRecord } from "../../shared/chat.js";
import { approvalSessionOption } from "../InteractiveCards.js";

const approval = (tier: 1 | 2, detail: Record<string, unknown> = {}): ApprovalRecord => ({
  id: "a1",
  sessionId: "s1",
  toolName: "run_command",
  tier,
  title: "t",
  detail,
  status: "pending",
  decision: null,
  createdAt: "2026-11-30T00:00:00.000Z",
  resolvedAt: null
});

describe("approvalSessionOption (plan 23)", () => {
  it("offers the tool-wide session option at tier 1 only", () => {
    expect(approvalSessionOption(approval(1))).toEqual({ allowed: true, label: "Approve for Session" });
    expect(approvalSessionOption(approval(2)).allowed).toBe(false);
  });

  it("offers 'Allow installs for Session' on new-dependency prompts, even at tier 2", () => {
    const install = approval(2, { newDependency: true, sessionGrant: "@new-dependency" });
    expect(approvalSessionOption(install)).toEqual({ allowed: true, label: "Allow installs for Session" });
  });

  it("host prompts always offer the session option", () => {
    const host = approval(1, { kind: "network_host", host: "docs.example.dev", sessionGrant: "host:docs.example.dev" });
    expect(approvalSessionOption(host)).toEqual({ allowed: true, label: "Allow for Session" });
  });

  it("relay broker prompts offer 'Allow for Session' even at tier 2 (plan 28 C)", () => {
    const broker = approval(2, { kind: "relay_broker", scope: "admin_read", sessionGrant: "broker:admin_read" });
    expect(approvalSessionOption(broker)).toEqual({ allowed: true, label: "Allow for Session" });
  });

  it("task autonomy escalation requires explicit per-call approval (plan 28 D)", () => {
    const escalation = approval(2, { kind: "relay_broker_escalation", taskId: "t1", taskAutonomy: "full" });
    expect(approvalSessionOption(escalation).allowed).toBe(false);
  });
});
