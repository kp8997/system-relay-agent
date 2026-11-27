// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NotificationRecord } from "../../shared/chat.js";
import { ChatWorkspace } from "../ChatWorkspace.js";
import { getCursorStore, resetCursorStoreForTests } from "../cursorStore.js";
import { NotificationCenter } from "../NotificationCenter.js";

function makeTierNotification(
  tier: 1 | 2,
  overrides: Partial<NotificationRecord> = {}
): NotificationRecord {
  const approvalId = tier === 1 ? "appr-tier1" : "appr-tier2";
  return {
    id: `notif-${approvalId}`,
    sessionId: "sess-bg",
    sessionTitle: "Background Session",
    repoName: "alpha",
    providerId: "agy",
    kind: "approval_required",
    title: tier === 1 ? "Run lint command" : "Push git branch",
    body: tier === 1 ? "pnpm lint" : "git push origin feature",
    status: "unread",
    createdAt: "2026-11-27T10:00:00Z",
    readAt: null,
    resolvedAt: null,
    approval: {
      id: approvalId,
      sessionId: "sess-bg",
      toolName: tier === 1 ? "run_command" : "git_push",
      tier,
      title: tier === 1 ? "Run lint command" : "Push git branch",
      detail: { command: tier === 1 ? "pnpm lint" : "git push origin feature" },
      status: "pending",
      decision: null,
      createdAt: "2026-11-27T10:00:00Z",
      resolvedAt: null
    },
    ...overrides
  };
}

describe("NotificationCenter & hover/tap permission dropdown", () => {
  afterEach(() => {
    cleanup();
    resetCursorStoreForTests();
    vi.restoreAllMocks();
    window.localStorage?.clear();
  });

  it("opens inline Approve / Always Approve / Deny menu on hover for Tier 1 and disables Always Approve on Tier 2", () => {
    const onResolveApproval = vi.fn();
    const tier1 = makeTierNotification(1);
    const tier2 = makeTierNotification(2);
    const resultNotif: NotificationRecord = {
      id: "notif-res-1",
      sessionId: "sess-other",
      sessionTitle: "Docs Audit",
      repoName: "beta",
      providerId: "agy",
      kind: "turn_done",
      title: "Session result ready",
      body: "Updated docs cleanly.",
      status: "unread",
      createdAt: "2026-11-27T10:01:00Z",
      readAt: null,
      resolvedAt: null
    };

    const { container } = render(
      <NotificationCenter
        open
        notifications={[tier1, tier2, resultNotif]}
        unreadCount={3}
        pendingApprovalCount={2}
        resolvingIds={{}}
        browserAlertsEnabled={false}
        onClose={() => {}}
        onSelectSession={() => {}}
        onMarkRead={() => {}}
        onMarkAllRead={() => {}}
        onDismiss={() => {}}
        onClearResolved={() => {}}
        onResolveApproval={onResolveApproval}
        onToggleBrowserAlerts={() => {}}
      />
    );

    // Filter tabs work cleanly
    fireEvent.click(screen.getByRole("tab", { name: "Results" }));
    expect(screen.getByText("Session result ready")).toBeTruthy();
    expect(screen.queryByText("Run lint command")).toBeNull();

    fireEvent.click(screen.getByRole("tab", { name: "Approvals" }));
    expect(screen.getByText("Run lint command")).toBeTruthy();
    expect(screen.getByText("Push git branch")).toBeTruthy();

    // Hover on Tier 1 card opens inline menu and invokes approve_session
    const tier1Card = container.querySelector('[data-notification-id="notif-appr-tier1"]')!;
    fireEvent.mouseEnter(tier1Card);

    const alwaysApproveBtn = screen.getByRole("menuitem", { name: /Always Approve/i });
    expect(alwaysApproveBtn).not.toBeDisabled();
    fireEvent.click(alwaysApproveBtn);
    expect(onResolveApproval).toHaveBeenCalledWith("sess-bg", "appr-tier1", "approve_session");

    // Tap Respond button on Tier 2 card: Always Approve is disabled with guard tooltip
    fireEvent.click(screen.getByRole("button", { name: /Respond to approval: Push git branch/i }));
    const disabledAlways = screen.getByRole("menuitem", { name: /Always Approve/i });
    expect(disabledAlways).toBeDisabled();
    expect(disabledAlways.getAttribute("title")).toMatch(/Tier 2 actions require explicit/i);

    fireEvent.click(screen.getByRole("menuitem", { name: /^Approve/i }));
    expect(onResolveApproval).toHaveBeenCalledWith("sess-bg", "appr-tier2", "approve");
  });

  it("shows live badge in ChatWorkspace header and resolves another session approval cross-session", async () => {
    let resolvedPayload: unknown = null;
    const bgNotif = makeTierNotification(1, {
      id: "notif-bg-1",
      approval: {
        id: "appr-bg-1",
        sessionId: "sess-bg",
        toolName: "run_command",
        tier: 1,
        title: "Run unit tests",
        detail: { command: "pnpm test" },
        status: "pending",
        decision: null,
        createdAt: "2026-11-27T10:00:00Z",
        resolvedAt: null
      },
      title: "Run unit tests",
      body: "pnpm test"
    });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input instanceof Request
              ? input.url
              : "";
      if (url === "/api/repos") {
        return new Response(JSON.stringify({ repos: [{ name: "alpha" }] }), { status: 200 });
      }
      if (url === "/api/providers") {
        return new Response(
          JSON.stringify({
            defaultProviderId: "agy",
            providers: [
              {
                id: "agy",
                displayName: "Antigravity",
                transport: "acp",
                isDefault: true,
                supportsSettings: false,
                supportsSlashCommands: true
              }
            ]
          }),
          { status: 200 }
        );
      }
      if (url === "/api/skills") {
        return new Response(JSON.stringify({ skills: [] }), { status: 200 });
      }
      if (url === "/api/notifications?limit=50" || url === "/api/notifications") {
        return new Response(
          JSON.stringify({
            notifications: resolvedPayload ? [] : [bgNotif],
            unreadCount: resolvedPayload ? 0 : 1,
            pendingApprovalCount: resolvedPayload ? 0 : 1
          }),
          { status: 200 }
        );
      }
      if (url === "/api/notifications/stream") {
        return new Response("", {
          status: 200,
          headers: { "Content-Type": "text/event-stream" }
        });
      }
      if (url === "/api/sessions") {
        return new Response(
          JSON.stringify({
            sessions: [
              {
                id: "sess-active",
                repoName: "alpha",
                attachedResources: [],
                providerId: "agy",
                acpConfig: {},
                mode: "execute",
                model: null,
                effort: null,
                title: "Active Session",
                createdAt: "2026-11-27T10:00:00Z",
                updatedAt: "2026-11-27T10:00:00Z"
              },
              {
                id: "sess-bg",
                repoName: "alpha",
                attachedResources: [],
                providerId: "agy",
                acpConfig: {},
                mode: "execute",
                model: null,
                effort: null,
                title: "Background Session",
                createdAt: "2026-11-27T09:50:00Z",
                updatedAt: "2026-11-27T09:50:00Z"
              }
            ]
          }),
          { status: 200 }
        );
      }
      if (url.startsWith("/api/sessions/sess-active?limit=")) {
        return new Response(
          JSON.stringify({
            session: {
              id: "sess-active",
              repoName: "alpha",
              attachedResources: [],
              providerId: "agy",
              acpConfig: {},
              mode: "execute",
              model: null,
              effort: null,
              title: "Active Session",
              createdAt: "2026-11-27T10:00:00Z",
              updatedAt: "2026-11-27T10:00:00Z"
            },
            messages: [],
            latestEventId: 0,
            activeTurn: false,
            pendingApprovals: [],
            pendingQuestions: []
          }),
          { status: 200 }
        );
      }
      if (url.includes("/api/sessions/sess-active/events")) {
        return new Response("", {
          status: 200,
          headers: { "Content-Type": "text/event-stream" }
        });
      }
      if (url === "/api/sessions/sess-bg/approvals/appr-bg-1" && init?.method === "POST") {
        resolvedPayload = JSON.parse(String(init.body));
        return new Response(
          JSON.stringify({
            approval: {
              ...bgNotif.approval!,
              status: "approved_session",
              decision: "approve_session",
              resolvedAt: "2026-11-27T10:02:00Z"
            }
          }),
          { status: 200 }
        );
      }
      if (url.includes("/git/status") || url.includes("/git/fetch")) {
        const status = {
          repoName: "alpha",
          branch: "main",
          upstream: null,
          ahead: 0,
          behind: 0,
          clean: true,
          files: []
        };
        return new Response(
          JSON.stringify(url.includes("/git/fetch") ? { fetched: true, status } : status),
          { status: 200 }
        );
      }
      return new Response("{}", { status: 200 });
    });

    await getCursorStore().setActiveSessionId("sess-active");
    render(<ChatWorkspace />);

    await waitFor(() => {
      expect(screen.getByLabelText("1 pending approvals")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Notifications" }));

    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: "Notification Center" })).toBeTruthy();
    });

    const card = document.querySelector('[data-notification-id="notif-bg-1"]')!;
    fireEvent.mouseEnter(card);

    fireEvent.click(screen.getByRole("menuitem", { name: /Always Approve/i }));

    await waitFor(() => {
      expect(resolvedPayload).toEqual({ decision: "approve_session" });
    });
  });
});
