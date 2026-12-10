// @vitest-environment jsdom

import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../App.js";
import { resetCursorStoreForTests } from "../cursorStore.js";
import { createRelayAppHandle } from "../../server/app.js";
import { createDatabase } from "../../server/db.js";
import type { ServerConfig } from "../../server/config.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function testConfig(reposRoot: string): ServerConfig {
  return {
    host: "127.0.0.1",
    port: 8787,
    dbPath: ":memory:",
    reposRoot,
    auth: {
      allowedTailscaleUser: "owner@example.com",
      isProduction: false,
      devAuthBypass: false,
      devAuthUser: "dev@local.tailnet"
    },
    runtimeMode: "fake-acp"
  };
}

describe("Post-turn autonomous wakeups in ChatWorkspace", () => {
  afterEach(() => {
    cleanup();
    resetCursorStoreForTests();
    vi.restoreAllMocks();
    window.localStorage?.clear();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("activates live sending UI on autonomous assistant_delta/tool_call without user_message and commits turn_done", async () => {
    const reposRoot = makeTempDir("relay-web-wakeup-");
    fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });
    const db = createDatabase(":memory:");
    const { app, dispose } = createRelayAppHandle({ config: testConfig(reposRoot), db });
    const session = db.createSession({ repoName: "alpha", title: "Autonomous Wakeup Session" });
    const u1 = db.addMessage({ sessionId: session.id, role: "user", content: "Wait for CI" });
    db.appendEvent({ sessionId: session.id, type: "user_message", payload: { message: u1 } });
    const a1 = db.addMessage({
      sessionId: session.id,
      role: "assistant",
      content: "Waiting for CI..."
    });
    const turnDone1 = db.appendEvent({
      sessionId: session.id,
      type: "turn_done",
      payload: { message: a1 }
    });

    const encoder = new TextEncoder();
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes(`/api/sessions/${session.id}/events`)) {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              streamController = controller;
              controller.enqueue(encoder.encode(": connected\n\n"));
              init?.signal?.addEventListener("abort", () => {
                try {
                  controller.close();
                } catch {
                  // Ignore already closed stream
                }
              });
            }
          }),
          { status: 200, headers: { "Content-Type": "text/event-stream" } }
        );
      }

      const headers = new Headers(init?.headers);
      headers.set("Tailscale-User-Login", "owner@example.com");
      return app.request(url, {
        method: init?.method ?? "GET",
        headers: Object.fromEntries(headers.entries()),
        body: init?.body,
        signal: init?.signal
      });
    });

    try {
      const user = userEvent.setup();
      render(<App />);

      const sessionBtn = await screen.findByRole("button", { name: /Autonomous Wakeup Session/i });
      await user.click(sessionBtn);
      await screen.findByText("Waiting for CI...");
      await waitFor(() => expect(streamController).not.toBeNull());

      // Emit autonomous tool_call + assistant_delta without a preceding user_message.
      const pushSse = (id: number, type: string, payload: unknown) => {
        const createdAt = new Date().toISOString();
        const event = { id, sessionId: session.id, type, payload, createdAt };
        streamController!.enqueue(
          encoder.encode(`id: ${id}\nevent: ${type}\ndata: ${JSON.stringify(event)}\n\n`)
        );
      };

      const baseId = turnDone1.id;
      await act(async () => {
        pushSse(baseId + 1, "tool_call", {
          callId: "auto-tc-ui",
          title: "Merge PR #212",
          status: "completed"
        });
        pushSse(baseId + 2, "assistant_delta", {
          delta: "CI passed; merged PR #212."
        });
      });

      await waitFor(() => {
        expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Queue" })).toBeInTheDocument();
      });

      const a2 = db.addMessage({
        sessionId: session.id,
        role: "assistant",
        content: "CI passed; merged PR #212."
      });
      await act(async () => {
        pushSse(baseId + 3, "turn_done", {
          message: a2,
          usage: {
            id: "u-auto",
            sessionId: session.id,
            messageId: a2.id,
            providerId: "agy",
            modelId: null,
            inputTokens: 0,
            cachedReadTokens: 0,
            cachedWriteTokens: 0,
            thoughtTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
            contextUsed: null,
            contextSize: null,
            durationMs: 45,
            stopReason: "autonomous",
            createdAt: new Date().toISOString()
          }
        });
      });

      expect(await screen.findByText("CI passed; merged PR #212.")).toBeInTheDocument();
      expect(await screen.findByText(/0 tok · 45ms · autonomous/)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Send" })).toBeInTheDocument();
    } finally {
      dispose();
      db.close();
    }
  });
});
