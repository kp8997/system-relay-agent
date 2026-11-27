// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "../../shared/chat.js";
import { ChatWorkspace } from "../ChatWorkspace.js";
import { MessageTurnItem } from "../MessageTurnItem.js";

describe("Chat image attachments UI & MessageTurnItem lightbox", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("renders historical user message image thumbnails and opens MediaLightbox on click", async () => {
    const msg: ChatMessage = {
      id: "msg-user-1",
      sessionId: "sess-1",
      role: "user",
      content: "Check this error screenshot",
      attachments: [
        {
          id: "att-1",
          sessionId: "sess-1",
          messageId: "msg-user-1",
          filename: "stacktrace.png",
          mimeType: "image/png",
          sizeBytes: 4096,
          url: "/api/sessions/sess-1/attachments/att-1",
          createdAt: "2026-11-27T10:00:00Z"
        }
      ],
      createdAt: "2026-11-27T10:00:00Z"
    };

    render(
      <MessageTurnItem
        message={msg}
        turnUsage={null}
        repoName="alpha"
        copied={false}
        onCopy={() => {}}
      />
    );

    const img = screen.getByAltText("stacktrace.png") as HTMLImageElement;
    expect(img.getAttribute("src")).toBe("/api/sessions/sess-1/attachments/att-1");

    const trigger = screen.getByRole("button", { name: "Inspect image stacktrace.png" });
    fireEvent.click(trigger);

    const dialog = await screen.findByRole("dialog", { name: "Image preview: stacktrace.png" });
    expect(dialog).toBeTruthy();
    expect(screen.getByText("stacktrace.png (100%)")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Image preview: stacktrace.png" })).toBeNull();
    });
  });

  it("uploads an image via composer picker, displays fallback notice when vision unsupported, and sends attachmentIds", async () => {
    let sentMessageBody: Record<string, unknown> | null = null;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : "";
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
      if (url === "/api/sessions") {
        return new Response(
          JSON.stringify({
            sessions: [
              {
                id: "sess-img-1",
                repoName: "alpha",
                attachedResources: [],
                providerId: "agy",
                acpConfig: {},
                mode: "plan",
                model: null,
                effort: null,
                title: "Image Session",
                createdAt: "2026-11-27T10:00:00Z",
                updatedAt: "2026-11-27T10:00:00Z"
              }
            ]
          }),
          { status: 200 }
        );
      }
      if (url.startsWith("/api/sessions/sess-img-1?limit=")) {
        return new Response(
          JSON.stringify({
            session: {
              id: "sess-img-1",
              repoName: "alpha",
              attachedResources: [],
              providerId: "agy",
              acpConfig: {},
              mode: "plan",
              model: null,
              effort: null,
              title: "Image Session",
              createdAt: "2026-11-27T10:00:00Z",
              updatedAt: "2026-11-27T10:00:00Z"
            },
            messages: [],
            latestEventId: 0,
            activeTurn: false,
            pendingApprovals: [],
            pendingQuestions: [],
            hasMoreMessages: false,
            totalMessageCount: 0,
            artifactCount: 0
          }),
          { status: 200 }
        );
      }
      if (url === "/api/providers/agy/capabilities") {
        return new Response(
          JSON.stringify({
            providerId: "agy",
            agentInfo: null,
            agentCapabilities: { promptCapabilities: { image: false } },
            supportsImagePrompt: false,
            authMethods: [],
            configOptions: [],
            modes: [],
            currentModeId: null,
            availableCommands: [],
            providerMeta: null,
            fetchedAt: "2026-11-27T10:00:00Z",
            cached: true
          }),
          { status: 200 }
        );
      }
      if (url === "/api/sessions/sess-img-1/attachments" && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            attachment: {
              id: "att-draft-1",
              sessionId: "sess-img-1",
              messageId: null,
              filename: "mockup.png",
              mimeType: "image/png",
              sizeBytes: 2048,
              url: "/api/sessions/sess-img-1/attachments/att-draft-1",
              createdAt: "2026-11-27T10:00:00Z"
            }
          }),
          { status: 201 }
        );
      }
      if (url === "/api/sessions/sess-img-1/messages" && init?.method === "POST") {
        sentMessageBody = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            status: "accepted",
            userMessage: {
              id: "msg-sent-1",
              sessionId: "sess-img-1",
              role: "user",
              content: "",
              attachments: [
                {
                  id: "att-draft-1",
                  sessionId: "sess-img-1",
                  messageId: "msg-sent-1",
                  filename: "mockup.png",
                  mimeType: "image/png",
                  sizeBytes: 2048,
                  url: "/api/sessions/sess-img-1/attachments/att-draft-1",
                  createdAt: "2026-11-27T10:00:00Z"
                }
              ],
              createdAt: "2026-11-27T10:00:00Z"
            }
          }),
          { status: 202 }
        );
      }
      if (url.includes("/git/status") || url.includes("/git/fetch")) {
        return new Response(
          JSON.stringify({
            repoName: "alpha",
            branch: "main",
            upstream: null,
            ahead: 0,
            behind: 0,
            clean: true,
            files: []
          }),
          { status: 200 }
        );
      }
      if (url.includes("/api/sessions/sess-img-1/events")) {
        return new Response(null, { status: 404 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });

    render(<ChatWorkspace />);

    const sessionBtn = await screen.findByText("Image Session");
    fireEvent.click(sessionBtn);

    const fileInput = (await screen.findByLabelText("Upload image files")) as HTMLInputElement;
    const pngFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "mockup.png", {
      type: "image/png"
    });
    fireEvent.change(fileInput, { target: { files: [pngFile] } });

    expect(await screen.findByText("mockup.png")).toBeTruthy();
    expect(
      screen.getByText(
        "Active provider does not advertise native vision input — images will be mounted read-only in sandbox."
      )
    ).toBeTruthy();

    // Send image-only prompt (without typing text) once async upload finishes.
    const sendBtn = screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
    await waitFor(() => {
      expect(sendBtn.disabled).toBe(false);
    });
    fireEvent.click(sendBtn);

    await waitFor(() => {
      expect(sentMessageBody).toEqual({
        content: "",
        attachmentIds: ["att-draft-1"]
      });
    });
  });
});
