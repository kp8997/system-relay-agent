// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, RevertMessageResponse } from "../../shared/chat.js";
import { ChatWorkspace } from "../ChatWorkspace.js";
import { getCursorStore, resetCursorStoreForTests } from "../cursorStore.js";
import { isAssistantErrorReply, MessageTurnItem } from "../MessageTurnItem.js";

describe("Message retry & revert controls", () => {
  afterEach(() => {
    cleanup();
    resetCursorStoreForTests();
    vi.restoreAllMocks();
    window.localStorage?.clear();
  });

  it("detects soft quota/error assistant replies and supports 1-click latest vs 2-click earlier revert", () => {
    const quotaReply: ChatMessage = {
      id: "msg-a1",
      sessionId: "sess-1",
      role: "assistant",
      content: "⚠ Individual quota reached. Please upgrade your subscription.",
      createdAt: "2026-11-27T10:01:00Z"
    };
    const normalReply: ChatMessage = {
      id: "msg-a2",
      sessionId: "sess-1",
      role: "assistant",
      content: "Everything built cleanly.",
      createdAt: "2026-11-27T10:02:00Z"
    };
    expect(isAssistantErrorReply(quotaReply, null)).toBe(true);
    expect(isAssistantErrorReply(normalReply, null)).toBe(false);
    expect(
      isAssistantErrorReply(normalReply, {
        id: "u-1",
        sessionId: "sess-1",
        providerId: "agy",
        modelId: null,
        inputTokens: 10,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        thoughtTokens: 0,
        outputTokens: 5,
        totalTokens: 15,
        contextUsed: null,
        contextSize: null,
        durationMs: 120,
        stopReason: "error",
        createdAt: "2026-11-27T10:02:00Z"
      })
    ).toBe(true);

    const onRetry = vi.fn();
    const onRevert = vi.fn();
    render(
      <MessageTurnItem
        message={quotaReply}
        turnUsage={null}
        repoName="alpha"
        copied={false}
        onCopy={() => {}}
        isLatestAssistantTurn
        pairedUserMessageId="msg-u1"
        onRetry={onRetry}
        onRevert={onRevert}
      />
    );

    expect(screen.getByRole("button", { name: "Copy response" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry message" }));
    expect(onRetry).toHaveBeenCalledWith("msg-u1");

    fireEvent.click(screen.getByRole("button", { name: "Revert to input" }));
    expect(onRevert).toHaveBeenCalledWith("msg-u1");

    cleanup();

    const earlierUser: ChatMessage = {
      id: "msg-u0",
      sessionId: "sess-1",
      role: "user",
      content: "Earlier question",
      createdAt: "2026-11-27T09:59:00Z"
    };
    const onEarlierRevert = vi.fn();
    render(
      <MessageTurnItem
        message={earlierUser}
        turnUsage={null}
        repoName="alpha"
        copied={false}
        onCopy={() => {}}
        laterMessageCount={2}
        onRevert={onEarlierRevert}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Revert message to input" }));
    expect(onEarlierRevert).not.toHaveBeenCalled();
    expect(screen.getByText(/Discard 2 later messages and revert to input/i)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Revert" }));
    expect(onEarlierRevert).toHaveBeenCalledWith("msg-u0");
  });

  it("restores reverted content and pending attachments into composer without re-uploading, and retries from Turn Error banner", async () => {
    let attachmentUploadCount = 0;
    let retryCalledFor: string | null = null;
    let sentAttachmentIds: unknown = null;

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
      if (url === "/api/skills" || url === "/api/notifications" || url.startsWith("/api/notifications?")) {
        return new Response(JSON.stringify({ skills: [], notifications: [], unreadCount: 0, pendingApprovalCount: 0 }), {
          status: 200
        });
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
                id: "sess-rr-1",
                repoName: "alpha",
                attachedResources: [],
                providerId: "agy",
                acpConfig: {},
                mode: "execute",
                model: null,
                effort: null,
                title: "Retry Revert Session",
                createdAt: "2026-11-27T10:00:00Z",
                updatedAt: "2026-11-27T10:00:00Z"
              }
            ]
          }),
          { status: 200 }
        );
      }
      if (url.startsWith("/api/sessions/sess-rr-1?limit=")) {
        return new Response(
          JSON.stringify({
            session: {
              id: "sess-rr-1",
              repoName: "alpha",
              attachedResources: [],
              providerId: "agy",
              acpConfig: {},
              mode: "execute",
              model: null,
              effort: null,
              title: "Retry Revert Session",
              createdAt: "2026-11-27T10:00:00Z",
              updatedAt: "2026-11-27T10:00:00Z"
            },
            messages: [
              {
                id: "msg-u1",
                sessionId: "sess-rr-1",
                role: "user",
                content: "Fix bug in screenshot",
                attachments: [
                  {
                    id: "att-1",
                    sessionId: "sess-rr-1",
                    messageId: "msg-u1",
                    filename: "ipad-shot.png",
                    mimeType: "image/png",
                    sizeBytes: 2048,
                    url: "/api/sessions/sess-rr-1/attachments/att-1",
                    createdAt: "2026-11-27T10:00:00Z"
                  }
                ],
                createdAt: "2026-11-27T10:00:00Z"
              }
            ],
            latestEventId: 2,
            activeTurn: false,
            pendingApprovals: [],
            pendingQuestions: [],
            lastTurnError: "ACP process failed with exit code 1",
            pendingAttachments: []
          }),
          { status: 200 }
        );
      }
      if (url.includes("/api/sessions/sess-rr-1/events")) {
        return new Response("", {
          status: 200,
          headers: { "Content-Type": "text/event-stream" }
        });
      }
      if (url === "/api/sessions/sess-rr-1/attachments") {
        attachmentUploadCount += 1;
        return new Response("unexpected", { status: 500 });
      }
      if (url === "/api/sessions/sess-rr-1/messages/msg-u1/retry") {
        retryCalledFor = "msg-u1";
        return new Response(
          JSON.stringify({
            status: "accepted",
            userMessage: {
              id: "msg-u1",
              sessionId: "sess-rr-1",
              role: "user",
              content: "Fix bug in screenshot",
              createdAt: "2026-11-27T10:00:00Z"
            },
            removedMessageIds: []
          }),
          { status: 202 }
        );
      }
      if (url === "/api/sessions/sess-rr-1/messages/msg-u1/revert") {
        const body: RevertMessageResponse = {
          revertedMessageId: "msg-u1",
          removedMessageIds: ["msg-u1"],
          restoredContent: "Fix bug in screenshot",
          restoredAttachments: [
            {
              id: "att-1",
              sessionId: "sess-rr-1",
              messageId: null,
              filename: "ipad-shot.png",
              mimeType: "image/png",
              sizeBytes: 2048,
              url: "/api/sessions/sess-rr-1/attachments/att-1",
              createdAt: "2026-11-27T10:00:00Z"
            }
          ]
        };
        return new Response(JSON.stringify(body), { status: 200 });
      }
      if (url === "/api/sessions/sess-rr-1/messages" && init?.method === "POST") {
        const parsed = JSON.parse(String(init.body)) as { attachmentIds?: string[]; content: string };
        sentAttachmentIds = parsed.attachmentIds;
        return new Response(
          JSON.stringify({
            status: "accepted",
            userMessage: {
              id: "msg-u2",
              sessionId: "sess-rr-1",
              role: "user",
              content: parsed.content,
              createdAt: "2026-11-27T10:05:00Z"
            }
          }),
          { status: 202 }
        );
      }
      if (url.includes("/capabilities")) {
        return new Response(
          JSON.stringify({ providerId: "agy", supportsImagePrompt: true }),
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

    await getCursorStore().setActiveSessionId("sess-rr-1");
    render(<ChatWorkspace />);

    await waitFor(() => {
      expect(screen.getByText(/ACP process failed with exit code 1/)).toBeTruthy();
    });

    // Turn Error banner has Revert to input & Retry
    fireEvent.click(screen.getByRole("button", { name: "Revert failed turn to input" }));

    await waitFor(() => {
      const textarea = screen.getByLabelText("Prompt") as HTMLTextAreaElement;
      expect(textarea.value).toBe("Fix bug in screenshot");
    });

    expect(screen.getByAltText("ipad-shot.png")).toBeTruthy();
    expect(attachmentUploadCount).toBe(0);

    // Resend reuses restored attachmentId without uploading again
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => {
      expect(sentAttachmentIds).toEqual(["att-1"]);
    });
    expect(attachmentUploadCount).toBe(0);
    expect(retryCalledFor).toBeNull();
  });

  it("keeps user-turn revert action visible without hover on large screens for both earlier and latest turns", () => {
    const earlierUser: ChatMessage = {
      id: "msg-u1",
      sessionId: "sess-1",
      role: "user",
      content: "First question",
      createdAt: "2026-11-27T10:00:00Z"
    };
    const latestUser: ChatMessage = {
      id: "msg-u2",
      sessionId: "sess-1",
      role: "user",
      content: "Follow-up question",
      createdAt: "2026-11-27T10:02:00Z"
    };
    const onRevert = vi.fn();

    render(
      <>
        <MessageTurnItem
          message={earlierUser}
          turnUsage={null}
          repoName="alpha"
          copied={false}
          onCopy={() => {}}
          hasFollowingAssistantReply
          laterMessageCount={3}
          onRevert={onRevert}
        />
        <MessageTurnItem
          message={latestUser}
          turnUsage={null}
          repoName="alpha"
          copied={false}
          onCopy={() => {}}
          isLatestUserTurn
          hasFollowingAssistantReply
          laterMessageCount={1}
          onRevert={onRevert}
        />
      </>
    );

    const actionBars = screen.getAllByTestId("user-turn-actions");
    expect(actionBars).toHaveLength(2);
    for (const bar of actionBars) {
      expect(bar.className).not.toContain("opacity-0");
      expect(bar.className).not.toContain("sm:opacity-0");
    }
    expect(screen.getAllByRole("button", { name: "Revert message to input" })).toHaveLength(2);
  });
});
