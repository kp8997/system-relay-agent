// @vitest-environment jsdom

import { cleanup, createEvent, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "../../shared/chat.js";
import { ChatWorkspace } from "../ChatWorkspace.js";
import { resetCursorStoreForTests } from "../cursorStore.js";
import { extractPastedImageFiles } from "../imageMeta.js";
import { MessageTurnItem } from "../MessageTurnItem.js";

describe("Chat image attachments UI & MessageTurnItem lightbox", () => {
  afterEach(() => {
    cleanup();
    resetCursorStoreForTests();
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

  it("uploads 6 images at once into a scrollable pending strip and sends all 6 attachmentIds", async () => {
    const sentBodies: Array<{ content?: string; attachmentIds?: string[] }> = [];
    let uploadCounter = 0;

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
                id: "sess-img-6",
                repoName: "alpha",
                attachedResources: [],
                providerId: "agy",
                acpConfig: {},
                mode: "plan",
                model: null,
                effort: null,
                title: "Multi Image Session",
                createdAt: "2026-12-01T08:00:00Z",
                updatedAt: "2026-12-01T08:00:00Z"
              }
            ]
          }),
          { status: 200 }
        );
      }
      if (url.startsWith("/api/sessions/sess-img-6?limit=")) {
        return new Response(
          JSON.stringify({
            session: {
              id: "sess-img-6",
              repoName: "alpha",
              attachedResources: [],
              providerId: "agy",
              acpConfig: {},
              mode: "plan",
              model: null,
              effort: null,
              title: "Multi Image Session",
              createdAt: "2026-12-01T08:00:00Z",
              updatedAt: "2026-12-01T08:00:00Z"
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
            agentCapabilities: { promptCapabilities: { image: true } },
            supportsImagePrompt: true,
            authMethods: [],
            configOptions: [],
            modes: [],
            currentModeId: null,
            availableCommands: [],
            providerMeta: null,
            fetchedAt: "2026-12-01T08:00:00Z",
            cached: true
          }),
          { status: 200 }
        );
      }
      if (url === "/api/sessions/sess-img-6/attachments" && init?.method === "POST") {
        uploadCounter += 1;
        const idx = uploadCounter;
        const form = init.body instanceof FormData ? init.body : null;
        const fileEntry = form?.get("file");
        const filename = fileEntry instanceof File && fileEntry.name ? fileEntry.name : `shot-${idx}.png`;
        return new Response(
          JSON.stringify({
            attachment: {
              id: `att-batch-${idx}`,
              sessionId: "sess-img-6",
              messageId: null,
              filename,
              mimeType: "image/png",
              sizeBytes: 1024,
              url: `/api/sessions/sess-img-6/attachments/att-batch-${idx}`,
              createdAt: "2026-12-01T08:00:00Z"
            }
          }),
          { status: 201 }
        );
      }
      if (url === "/api/sessions/sess-img-6/messages" && init?.method === "POST") {
        sentBodies.push(
          JSON.parse(String(init.body ?? "{}")) as { content?: string; attachmentIds?: string[] }
        );
        return new Response(
          JSON.stringify({
            status: "accepted",
            userMessage: {
              id: "msg-sent-6",
              sessionId: "sess-img-6",
              role: "user",
              content: "Compare all six",
              attachments: [],
              createdAt: "2026-12-01T08:00:00Z"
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
      if (url.includes("/api/sessions/sess-img-6/events")) {
        return new Response(null, { status: 404 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });

    render(<ChatWorkspace />);

    fireEvent.click(await screen.findByText("Multi Image Session"));

    const fileInput = (await screen.findByLabelText("Upload image files")) as HTMLInputElement;
    const files = Array.from({ length: 6 }, (_, i) =>
      new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, i])], `shot-${i + 1}.png`, {
        type: "image/png"
      })
    );
    fireEvent.change(fileInput, { target: { files } });

    const strip = await screen.findByLabelText("Pending image attachments");
    expect(strip.className).toContain("overflow-y-auto");
    for (let i = 1; i <= 6; i += 1) {
      expect(await screen.findByText(`shot-${i}.png`)).toBeTruthy();
    }

    const promptInput = screen.getByLabelText("Prompt");
    promptInput.textContent = "Compare all six";
    fireEvent.input(promptInput);

    const sendBtn = screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
    await waitFor(() => {
      expect(sendBtn.disabled).toBe(false);
    });
    fireEvent.click(sendBtn);

    await waitFor(() => {
      expect(sentBodies).toHaveLength(1);
    });
    const sentIds = sentBodies[0]?.attachmentIds ?? [];
    expect(sentIds).toHaveLength(6);
    expect(new Set(sentIds).size).toBe(6);
  });

  it("clears Optimizing… state, surfaces error, and unblocks Send when image optimization fails", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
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
                id: "sess-img-err",
                repoName: "alpha",
                attachedResources: [],
                providerId: "agy",
                acpConfig: {},
                mode: "plan",
                model: null,
                effort: null,
                title: "Failed Image Session",
                createdAt: "2026-12-01T08:00:00Z",
                updatedAt: "2026-12-01T08:00:00Z"
              }
            ]
          }),
          { status: 200 }
        );
      }
      if (url.startsWith("/api/sessions/sess-img-err?limit=")) {
        return new Response(
          JSON.stringify({
            session: {
              id: "sess-img-err",
              repoName: "alpha",
              attachedResources: [],
              providerId: "agy",
              acpConfig: {},
              mode: "plan",
              model: null,
              effort: null,
              title: "Failed Image Session",
              createdAt: "2026-12-01T08:00:00Z",
              updatedAt: "2026-12-01T08:00:00Z"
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
            agentCapabilities: { promptCapabilities: { image: true } },
            supportsImagePrompt: true,
            authMethods: [],
            configOptions: [],
            modes: [],
            currentModeId: null,
            availableCommands: [],
            providerMeta: null,
            fetchedAt: "2026-12-01T08:00:00Z",
            cached: true
          }),
          { status: 200 }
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
      if (url.includes("/api/sessions/sess-img-err/events")) {
        return new Response(null, { status: 404 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });

    render(<ChatWorkspace />);

    fireEvent.click(await screen.findByText("Failed Image Session"));

    const fileInput = (await screen.findByLabelText("Upload image files")) as HTMLInputElement;
    const emptyPng = new File([], "empty.png", { type: "image/png" });
    fireEvent.change(fileInput, { target: { files: [emptyPng] } });

    expect(await screen.findByText("empty.png")).toBeTruthy();
    const errors = await screen.findAllByText('Image "empty.png" is empty.');
    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText("Optimizing…")).toBeNull();

    const promptInput = screen.getByLabelText("Prompt");
    promptInput.textContent = "Prompt without image";
    fireEvent.input(promptInput);

    const sendBtn = screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(false);
  });

  it("extractPastedImageFiles filters supported images and names unnamed clipboard blobs", () => {
    const unnamedPng = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "", {
      type: "image/png"
    });
    const textBlob = new File(["hello"], "note.txt", { type: "text/plain" });
    const clipboardData = {
      items: [
        { kind: "string", getAsFile: () => null },
        { kind: "file", getAsFile: () => textBlob },
        { kind: "file", getAsFile: () => unnamedPng }
      ],
      files: []
    } as unknown as DataTransfer;

    const extracted = extractPastedImageFiles(clipboardData);
    expect(extracted).toHaveLength(1);
    expect(extracted[0]?.name).toBe("pasted-image-1.png");
    expect(extracted[0]?.type).toBe("image/png");
  });

  it("uploads images pasted natively into the contenteditable Prompt via paste and beforeinput without a dedicated Paste button", async () => {
    let uploadCount = 0;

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
      if (url === "/api/skills" || url.startsWith("/api/notifications")) {
        if (url === "/api/notifications/stream") {
          return new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } });
        }
        return new Response(
          JSON.stringify({ skills: [], notifications: [], unreadCount: 0, pendingApprovalCount: 0 }),
          { status: 200 }
        );
      }
      if (url === "/api/sessions") {
        return new Response(
          JSON.stringify({
            sessions: [
              {
                id: "sess-clip-1",
                repoName: "alpha",
                attachedResources: [],
                providerId: "agy",
                acpConfig: {},
                mode: "plan",
                model: null,
                effort: null,
                title: "Native Paste Session",
                createdAt: "2026-12-01T08:00:00Z",
                updatedAt: "2026-12-01T08:00:00Z"
              }
            ]
          }),
          { status: 200 }
        );
      }
      if (url.startsWith("/api/sessions/sess-clip-1?limit=")) {
        return new Response(
          JSON.stringify({
            session: {
              id: "sess-clip-1",
              repoName: "alpha",
              attachedResources: [],
              providerId: "agy",
              acpConfig: {},
              mode: "plan",
              model: null,
              effort: null,
              title: "Native Paste Session",
              createdAt: "2026-12-01T08:00:00Z",
              updatedAt: "2026-12-01T08:00:00Z"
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
            agentCapabilities: { promptCapabilities: { image: true } },
            supportsImagePrompt: true,
            authMethods: [],
            configOptions: [],
            modes: [],
            currentModeId: null,
            availableCommands: [],
            providerMeta: null,
            fetchedAt: "2026-12-01T08:00:00Z",
            cached: true
          }),
          { status: 200 }
        );
      }
      if (url === "/api/sessions/sess-clip-1/attachments" && init?.method === "POST") {
        uploadCount += 1;
        return new Response(
          JSON.stringify({
            attachment: {
              id: `att-native-${uploadCount}`,
              sessionId: "sess-clip-1",
              messageId: null,
              filename: `native-shot-${uploadCount}.png`,
              mimeType: "image/png",
              sizeBytes: 4,
              url: `/api/sessions/sess-clip-1/attachments/att-native-${uploadCount}`,
              createdAt: "2026-12-01T08:00:00Z"
            }
          }),
          { status: 201 }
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
      if (url.includes("/events")) {
        return new Response(null, { status: 404 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });

    render(<ChatWorkspace />);
    fireEvent.click(await screen.findByText("Native Paste Session"));

    const promptInput = await screen.findByRole("textbox", { name: "Prompt" });
    expect(promptInput.getAttribute("contenteditable")).toBe("true");
    expect(screen.queryByRole("button", { name: "Paste image" })).toBeNull();

    // 1. Native paste event with unnamed screenshot blob
    const png1 = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "", { type: "image/png" });
    const pasteEv = createEvent.paste(promptInput, {
      clipboardData: {
        types: ["Files"],
        items: [{ kind: "file", getAsFile: () => png1 }],
        files: [png1],
        getData: () => ""
      }
    });
    fireEvent(promptInput, pasteEv);
    expect(await screen.findByText("native-shot-1.png")).toBeTruthy();

    // 2. Deferred beforeinput insertFromPaste event after dedup window (> 100ms)
    await new Promise((resolve) => setTimeout(resolve, 120));
    const png2 = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "", { type: "image/png" });
    const beforeInputEv = new Event("beforeinput", { bubbles: true, cancelable: true }) as Event & {
      inputType: string;
      dataTransfer: unknown;
    };
    beforeInputEv.inputType = "insertFromPaste";
    beforeInputEv.dataTransfer = {
      items: [{ kind: "file", getAsFile: () => png2 }],
      files: [png2],
      getData: () => ""
    };
    promptInput.dispatchEvent(beforeInputEv);
    expect(await screen.findByText("native-shot-2.png")).toBeTruthy();
  });
});
