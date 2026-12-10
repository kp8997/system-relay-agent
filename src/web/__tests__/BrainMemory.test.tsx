// @vitest-environment jsdom

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRelayApp } from "../../server/app.js";
import { loadAdbConfig, loadSandboxConfig, type ServerConfig } from "../../server/config.js";
import { createDatabase } from "../../server/db.js";
import type { ServerMetricsResponse } from "../../shared/serverMetrics.js";
import { App } from "../App.js";

const metricsStub: ServerMetricsResponse = {
  sampledAt: "2026-12-03T06:00:00.000Z",
  host: {
    uptimeSeconds: 3600,
    cpuCount: 4,
    cpuPercent: 20,
    loadAverage: [0.2, 0.2, 0.2],
    memory: { totalBytes: 8e9, availableBytes: 5e9, usedBytes: 3e9 },
    swap: { totalBytes: 0, usedBytes: 0 }
  },
  disks: [],
  containers: { available: true, items: [] }
};

const tempDirs: string[] = [];

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.localStorage.clear();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function wireApp(adbBackend: "off" | "memory") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "relay-brain-ui-"));
  tempDirs.push(root);
  const reposRoot = path.join(root, "repos");
  const uploadedDocsRoot = path.join(root, "uploaded_documents");
  const attachRoot = path.join(root, "attachments");
  fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });
  fs.mkdirSync(uploadedDocsRoot, { recursive: true });
  fs.mkdirSync(attachRoot, { recursive: true });

  const contextRoot = path.join(root, "context");
  fs.mkdirSync(contextRoot, { recursive: true });

  const db = createDatabase(":memory:");
  // Brain notes are committed to a git repo under uploadedDocsRoot. It must be this test's own
  // folder: the default (./workspace/uploaded_documents) is shared by parallel test files, which
  // then collide on its .git/index.lock and fail to save a note.
  const config: ServerConfig = {
    host: "127.0.0.1",
    port: 8787,
    dbPath: ":memory:",
    reposRoot,
    sessionAttachmentsRoot: attachRoot,
    sessionOutputsRoot: path.join(root, "outputs"),
    auth: {
      allowedTailscaleUser: "owner@example.com",
      isProduction: false,
      devAuthBypass: false,
      devAuthUser: "dev@local"
    },
    runtimeMode: "fake-acp",
    sandbox: { ...loadSandboxConfig({}), contextRoot, uploadedDocsRoot },
    adb: loadAdbConfig({ ADB_BACKEND: adbBackend })
  };
  const app = createRelayApp({
    config,
    db,
    serverMetrics: { snapshot: async () => metricsStub }
  });

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    headers.set("Tailscale-User-Login", "owner@example.com");
    return app.request(url, {
      method: init?.method ?? "GET",
      headers,
      body: init?.body,
      signal: init?.signal
    });
  });

  return { db, app };
}

describe("Plan 32 Second Brain UI & Monitor History integration", () => {
  it("opens Brain tab, creates a Brain note, catches >=85% duplicate in Quick Capture, and supersedes in BrainNoteView", async () => {
    const { db } = wireApp("memory");
    try {
      const user = userEvent.setup();
      render(<App />);

      const rail = await screen.findByRole("navigation", { name: "Activity rail" });
      await user.click(within(rail).getByRole("button", { name: "Brain" }));

      expect(await screen.findByRole("heading", { name: "Brain" })).toBeInTheDocument();

      // Create first Brain note via Quick Capture
      await user.click(screen.getByRole("button", { name: "Note" }));
      await user.type(screen.getByLabelText("Brain note title"), "Postgres WAL Tuning");
      await user.type(
        screen.getByLabelText("Brain note content"),
        "Increase checkpoint timeout and wal buffers for sustained write throughput."
      );
      await user.click(screen.getByRole("button", { name: "Save Note" }));

      // BrainNoteView opens automatically
      const noteView = await screen.findByTestId("brain-note-view", {}, { timeout: 15_000 });
      expect(within(noteView).getByRole("heading", { name: "Postgres WAL Tuning" })).toBeInTheDocument();
      expect(within(noteView).getByTestId("brain-related-memory")).toBeInTheDocument();
      const openNotePath = () =>
        /(\S+\.md) · Updated/.exec(screen.getByTestId("brain-note-view").textContent ?? "")?.[1] ?? null;
      await vi.waitFor(() => expect(openNotePath()).not.toBeNull(), { timeout: 15_000 });
      const firstNotePath = openNotePath();

      // Open Quick Capture again with near-identical content -> duplicate warning triggers
      await user.click(screen.getByRole("button", { name: "Note" }));
      await user.type(screen.getByLabelText("Brain note title"), "Postgres WAL Tuning");
      await user.type(
        screen.getByLabelText("Brain note content"),
        "Increase checkpoint timeout and wal buffers for sustained write throughput."
      );
      const dupWarn = await screen.findByTestId("brain-duplicate-warning", {}, { timeout: 15_000 });
      expect(dupWarn).toHaveTextContent(/Similar note already exists/i);
      await user.click(within(dupWarn).getByRole("button", { name: "Link as related" }));

      // "Link as related" saves a new note (a git commit) and then opens it. Wait for that, or a
      // slow save can navigate away from the note after the supersede below has opened it.
      await vi.waitFor(
        () => {
          expect(screen.queryByLabelText("Brain note title")).not.toBeInTheDocument();
          expect(openNotePath()).not.toBeNull();
          expect(openNotePath()).not.toBe(firstNotePath);
        },
        { timeout: 15_000 }
      );

      // Supersede from BrainNoteView
      const updatedView = await screen.findByTestId("brain-note-view", {}, { timeout: 15_000 });
      await user.click(within(updatedView).getByRole("button", { name: "Supersede" }));
      await user.click(within(updatedView).getByRole("button", { name: "Publish Superseding Note" }));
      // This step has failed on CI with no way to tell why (the DOM dump is truncated). On failure,
      // report what the note view shows instead: an error message, or which note is open.
      const updatedHeading = await screen
        .findByRole("heading", { name: /Postgres WAL Tuning \(Updated\)/i }, { timeout: 15_000 })
        .catch(() => {
          const view = screen.queryByTestId("brain-note-view");
          const text = (view?.textContent ?? "(no note view)").replace(/\s+/g, " ").slice(0, 1500);
          throw new Error(`Superseding note never opened. Note view shows: ${text}`);
        });
      expect(updatedHeading).toBeInTheDocument();
    } finally {
      db.close();
    }
  }, 45_000);

  it("shows Local search (ADB offline) badge when ADB_BACKEND=off and Suggested Memory + Auto-brief in NewSessionModal", async () => {
    const { db, app } = wireApp("off");
    try {
      await app.request("/api/memory/brain", {
        method: "POST",
        headers: {
          "Tailscale-User-Login": "owner@example.com",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          title: "Circuit Breaker Strategy",
          kind: "pattern",
          content: "Trip circuit breaker after three consecutive database timeouts."
        })
      });

      const user = userEvent.setup();
      render(<App />);

      const rail = await screen.findByRole("navigation", { name: "Activity rail" });
      await user.click(within(rail).getByRole("button", { name: "Brain" }));

      expect(await screen.findByTestId("brain-local-fallback-badge")).toHaveTextContent(
        "Local search (ADB offline)"
      );
      await user.type(screen.getByLabelText("Filter Brain notes"), "circuit");
      expect(await screen.findByText("Circuit Breaker Strategy")).toBeInTheDocument();

      // New Conversation modal Suggested Memory + Auto-brief opt-in
      await user.click(screen.getByRole("button", { name: "New conversation" }));
      const modal = await screen.findByRole("dialog", { name: "New conversation" });
      await user.type(within(modal).getByLabelText("Session Title"), "circuit breaker");
      const chips = await within(modal).findByTestId("suggested-memory-chips");
      await user.click(within(chips).getByRole("button", { name: /Circuit Breaker Strategy/i }));
      await user.click(within(modal).getByLabelText("Auto-brief from Brain"));
      await user.click(within(modal).getByRole("button", { name: "New Session" }));

      await vi.waitFor(() => {
        const list = db.listSessions();
        expect(list.some((s) => s.autoBrief === true)).toBe(true);
      });
    } finally {
      db.close();
    }
  }, 45_000);

  it("asks Brain from the sidebar in a session that reads all memory (plan 48)", async () => {
    const { db } = wireApp("memory");
    try {
      const user = userEvent.setup();
      render(<App />);
      const rail = await screen.findByRole("navigation", { name: "Activity rail" });
      await user.click(within(rail).getByRole("button", { name: "Brain" }));

      await user.type(await screen.findByLabelText("Ask Brain"), "What company did I work at?");
      await user.keyboard("{Enter}");

      await vi.waitFor(() => {
        const ask = db.listSessions().find((s) => s.title === "Ask Brain");
        expect(ask?.memoryAccess).toBe("all");
        expect(ask?.mode).toBe("plan");
        expect(db.getSession(ask!.id)?.messages[0]?.content).toBe("What company did I work at?");
      });
    } finally {
      db.close();
    }
  }, 45_000);

  it("adds a library note to the Brain from the Brain tab and removes it again (plan 48)", async () => {
    const { db } = wireApp("off");
    try {
      const doc = db.upsertDocument({
        zone: "notes",
        relativePath: "notes/cv.md",
        title: "My CV",
        filename: "cv.md",
        mimeType: "text/markdown",
        extension: ".md",
        sizeBytes: 40,
        sha256: "sha-cv",
        extractedText: "Frontend engineer at Employment Hero",
        extractionStatus: "indexed"
      });
      const user = userEvent.setup();
      render(<App />);
      const rail = await screen.findByRole("navigation", { name: "Activity rail" });
      await user.click(within(rail).getByRole("button", { name: "Brain" }));

      await user.click(await screen.findByRole("button", { name: "Add from Documents" }));
      const picker = await screen.findByRole("region", { name: "Add from Documents" });
      await user.click(await within(picker).findByRole("button", { name: "Add My CV to the Brain" }));

      const inBrain = await screen.findByRole("list", { name: "Documents in the Brain" });
      expect(within(inBrain).getByText("My CV")).toBeInTheDocument();
      expect(db.getDocumentById(doc.id)?.document.inBrainAt).toBeTruthy();

      await user.click(within(inBrain).getByRole("button", { name: "Remove My CV from the Brain" }));
      await vi.waitFor(() => expect(db.getDocumentById(doc.id)?.document.inBrainAt).toBeFalsy());
    } finally {
      db.close();
    }
  }, 45_000);
});
