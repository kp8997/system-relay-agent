// @vitest-environment jsdom
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakeAcpRuntime, type AgentRuntime } from "../../server/acpRuntime.js";
import { createRelayApp } from "../../server/app.js";
import { loadSandboxConfig, type ServerConfig } from "../../server/config.js";
import { createDatabase, type RelayDatabase } from "../../server/db.js";
import { createDefaultProviderRegistry } from "../../server/providers/index.js";
import { createProviderControl, type ProviderControl } from "../../server/providerControl.js";
import type { ProviderCapabilitiesResponse } from "../../shared/chat.js";
import { App } from "../App";
import { resetCursorStoreForTests } from "../cursorStore";

vi.mock("../CodeMirrorViewer.js", () => import("./codeMirrorTextareaMock.js"));

const tempDirs: string[] = [];
const originalIndexedDb = globalThis.indexedDB;

function createPersistentFakeIndexedDb(): IDBFactory {
  const databases = new Map<
    string,
    {
      stores: Map<string, { keyPath: string; rows: Map<string, unknown> }>;
    }
  >();

  const makeRequest = <T,>() => {
    const req: {
      result?: T;
      error?: DOMException | null;
      onsuccess: ((ev: Event) => void) | null;
      onerror: ((ev: Event) => void) | null;
      onupgradeneeded: ((ev: IDBVersionChangeEvent) => void) | null;
      onblocked: ((ev: Event) => void) | null;
    } = {
      onsuccess: null,
      onerror: null,
      onupgradeneeded: null,
      onblocked: null
    };
    return req;
  };

  return {
    open(name: string) {
      const req = makeRequest<IDBDatabase>();
      queueMicrotask(() => {
        let entry = databases.get(name);
        const isNew = !entry;
        if (!entry) {
          entry = { stores: new Map() };
          databases.set(name, entry);
        }
        const stores = entry.stores;
        const dbMock = {
          onclose: null as ((ev: Event) => void) | null,
          objectStoreNames: {
            contains: (storeName: string) => stores.has(storeName)
          },
          createObjectStore(storeName: string, options?: IDBObjectStoreParameters) {
            const keyPath = typeof options?.keyPath === "string" ? options.keyPath : "key";
            stores.set(storeName, { keyPath, rows: new Map() });
            return {} as IDBObjectStore;
          },
          transaction(storeNames: string | string[]) {
            const targetName = Array.isArray(storeNames) ? storeNames[0]! : storeNames;
            const storeData = stores.get(targetName);
            return {
              objectStore() {
                return {
                  get(key: IDBValidKey) {
                    const r = makeRequest<unknown>();
                    queueMicrotask(() => {
                      r.result = storeData?.rows.get(String(key));
                      r.onsuccess?.(new Event("success"));
                    });
                    return r as unknown as IDBRequest;
                  },
                  put(value: Record<string, unknown>) {
                    const r = makeRequest<IDBValidKey>();
                    queueMicrotask(() => {
                      if (storeData) {
                        const k = String(value[storeData.keyPath]);
                        storeData.rows.set(k, structuredClone(value));
                      }
                      r.result = "" as IDBValidKey;
                      r.onsuccess?.(new Event("success"));
                    });
                    return r as unknown as IDBRequest<IDBValidKey>;
                  },
                  delete(key: IDBValidKey) {
                    const r = makeRequest<undefined>();
                    queueMicrotask(() => {
                      storeData?.rows.delete(String(key));
                      r.result = undefined;
                      r.onsuccess?.(new Event("success"));
                    });
                    return r as unknown as IDBRequest<undefined>;
                  }
                };
              }
            } as unknown as IDBTransaction;
          },
          close(this: { onclose: ((ev: Event) => void) | null }) {
            this.onclose?.(new Event("close"));
          }
        } as unknown as IDBDatabase;

        req.result = dbMock;
        if (isNew) {
          req.onupgradeneeded?.(new Event("upgradeneeded") as IDBVersionChangeEvent);
        }
        req.onsuccess?.(new Event("success"));
      });
      return req as unknown as IDBOpenDBRequest;
    }
  } as unknown as IDBFactory;
}

function createWorkspaceRepos(repoNames: string[]): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "relay-web-test-"));
  tempDirs.push(root);
  for (const name of repoNames) {
    fs.mkdirSync(path.join(root, name, ".git"), { recursive: true });
  }
  return root;
}

function createTestConfig(
  reposRoot: string,
  overrides: { contextRoot?: string; uploadedDocsRoot?: string } = {}
): ServerConfig {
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
    runtimeMode: "fake-acp",
    ...(overrides.contextRoot || overrides.uploadedDocsRoot
      ? {
          sandbox: {
            ...loadSandboxConfig({}),
            contextRoot: overrides.contextRoot ?? path.join(path.dirname(reposRoot), "context"),
            uploadedDocsRoot:
              overrides.uploadedDocsRoot ?? path.join(path.dirname(reposRoot), "uploaded_documents")
          }
        }
      : {})
  };
}

async function serializeFormData(
  form: FormData
): Promise<{ body: ArrayBuffer; contentType: string }> {
  const boundary = `----RelayTestBoundary${Math.random().toString(16).slice(2)}`;
  const chunks: Buffer[] = [];
  for (const [key, value] of form.entries()) {
    if (typeof value === "string") {
      chunks.push(
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`,
          "utf8"
        )
      );
    } else {
      const filename = typeof value.name === "string" && value.name ? value.name : "upload.bin";
      const mime = value.type || "application/octet-stream";
      const bytes = await new Promise<Buffer>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(Buffer.from(reader.result as ArrayBuffer));
        reader.onerror = () => reject(reader.error ?? new Error("FileReader failed"));
        reader.readAsArrayBuffer(value);
      });
      chunks.push(
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="${key}"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`,
          "utf8"
        ),
        bytes,
        Buffer.from("\r\n", "utf8")
      );
    }
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, "utf8"));
  const merged = Buffer.concat(chunks);
  const copy = new ArrayBuffer(merged.byteLength);
  new Uint8Array(copy).set(merged);
  return {
    body: copy,
    contentType: `multipart/form-data; boundary=${boundary}`
  };
}

function attachAppFetch(
  app: ReturnType<typeof createRelayApp>,
  tailscaleUser = "owner@example.com"
) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    if (tailscaleUser) {
      headers.set("Tailscale-User-Login", tailscaleUser);
    }
    let body = init?.body;
    if (
      body &&
      typeof body === "object" &&
      "entries" in body &&
      typeof (body as FormData).entries === "function" &&
      body.constructor?.name === "FormData"
    ) {
      const serialized = await serializeFormData(body as FormData);
      headers.set("Content-Type", serialized.contentType);
      body = serialized.body;
    }
    return app.request(url, {
      method: init?.method ?? "GET",
      headers: Object.fromEntries(headers.entries()),
      body,
      signal: init?.signal
    });
  });
}

function wireAppFetch(
  tailscaleUser?: string,
  options: { repos?: string[]; db?: RelayDatabase } = {}
) {
  const reposRoot = createWorkspaceRepos(options.repos ?? ["alpha"]);
  const db = options.db ?? createDatabase(":memory:");
  const app = createRelayApp({ config: createTestConfig(reposRoot), db });

  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    if (tailscaleUser) {
      headers.set("Tailscale-User-Login", tailscaleUser);
    }
    return app.request(url, {
      method: init?.method ?? "GET",
      headers,
      body: init?.body,
      signal: init?.signal
    });
  });

  return { db, spy, reposRoot, app };
}

afterEach(() => {
  cleanup();
  resetCursorStoreForTests();
  if (originalIndexedDb === undefined) {
    delete (globalThis as { indexedDB?: IDBFactory }).indexedDB;
  } else {
    globalThis.indexedDB = originalIndexedDb;
  }
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      // Retries cover git processes still finishing writes inside temp repos.
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }
});

describe("Relay PWA Shell and Chat Workspace against Relay API contract", () => {
  it("renders live Relay and SQLite health status when authenticated", async () => {
    const { db } = wireAppFetch("owner@example.com");
    try {
      render(<App />);

      expect(await screen.findByText("Connected")).toBeInTheDocument();
      // The badge is the single connection indicator; the raw database field isn't repeated.
      expect(screen.queryByText("connected")).not.toBeInTheDocument();
      expect(screen.getByText("fake-acp")).toBeInTheDocument();
      expect(screen.getByText("owner@example.com")).toBeInTheDocument();
    } finally {
      db.close();
    }
  });

  it("displays an authentication error banner when /api/health returns 401 or 403", async () => {
    const unauth = wireAppFetch(undefined);
    try {
      render(<App />);
      const alert401 = await screen.findByRole("alert");
      expect(alert401).toHaveTextContent(/authentication failed/i);
      expect(alert401).toHaveTextContent(/HTTP 401/i);
    } finally {
      unauth.db.close();
    }

    cleanup();
    vi.restoreAllMocks();

    const forbidden = wireAppFetch("intruder@example.com");
    try {
      render(<App />);
      const alert403 = await screen.findByRole("alert");
      expect(alert403).toHaveTextContent(/authentication failed/i);
      expect(alert403).toHaveTextContent(/HTTP 403/i);
    } finally {
      forbidden.db.close();
    }
  });

  it("displays a Degraded banner when SQLite returns 503 instead of Unreachable", async () => {
    const { db } = wireAppFetch("owner@example.com");
    db.close();

    render(<App />);

    expect(await screen.findByText("Degraded")).toBeInTheDocument();
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(/Relay Database Degraded/i);
    expect(alert).toHaveTextContent(/error/i);
  });

  it("displays an unreachable error banner on network failure and recovers on Retry", async () => {
    const reposRoot = createWorkspaceRepos(["alpha"]);
    const db = createDatabase(":memory:");
    const app = createRelayApp({ config: createTestConfig(reposRoot), db });
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValueOnce(new Error("Network offline"))
      .mockImplementation(async (input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const headers = new Headers(init?.headers);
        headers.set("Tailscale-User-Login", "owner@example.com");
        return app.request(url, {
          method: init?.method ?? "GET",
          headers,
          body: init?.body,
          signal: init?.signal
        });
      });

    try {
      const user = userEvent.setup();
      render(<App />);

      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(/Relay Server Unreachable/i);

      await user.click(screen.getByRole("button", { name: /retry/i }));

      await waitFor(() => {
        expect(screen.getByText("Connected")).toBeInTheDocument();
      });
      const healthCalls = fetchSpy.mock.calls.filter(([input]) =>
        String(input).includes("/api/health")
      );
      expect(healthCalls).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  it("lets user select a repo, create a session, stream live SSE output, and reopen persisted history", async () => {
    const { db } = wireAppFetch("owner@example.com", { repos: ["alpha", "gomoku"] });
    try {
      const user = userEvent.setup();
      render(<App />);

      await user.click(await screen.findByRole("button", { name: "New conversation" }));
      const repoSelect = await screen.findByLabelText(/repository/i);
      await waitFor(() => {
        expect(screen.getByRole("option", { name: "gomoku" })).toBeInTheDocument();
      });

      await user.selectOptions(repoSelect, "gomoku");
      await user.type(screen.getByLabelText(/session title/i), "Gomoku Review");
      await user.click(screen.getByRole("button", { name: /new session/i }));

      // A new chat opens in the header but stays out of the session list until its first prompt.
      expect(await screen.findByRole("heading", { name: /Gomoku Review/i })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /Gomoku Review/i })).not.toBeInTheDocument();

      const promptInput = screen.getByLabelText(/prompt/i);
      await user.type(promptInput, "Check win detector");
      await user.click(screen.getByRole("button", { name: /send/i }));

      expect(await screen.findByText("Check win detector")).toBeInTheDocument();
      expect(await screen.findByRole("button", { name: /Gomoku Review/i })).toBeInTheDocument();
      await waitFor(() => {
        expect(screen.getByText(/\[gomoku\].*Check win detector/)).toBeInTheDocument();
        expect(screen.queryByText(/Assistant \(Streaming\)/i)).not.toBeInTheDocument();
      });

      // Simulate reload / reopen using the same underlying SQLite database
      cleanup();
      vi.restoreAllMocks();

      const { db: reopenedDb } = wireAppFetch("owner@example.com", {
        repos: ["alpha", "gomoku"],
        db
      });
      expect(reopenedDb).toBe(db);

      render(<App />);
      const savedSessionBtn = await screen.findByRole("button", { name: /Gomoku Review/i });
      await user.click(savedSessionBtn);

      expect(await screen.findByText("Check win detector")).toBeInTheDocument();
      await waitFor(() => {
        expect(screen.getByText(/\[gomoku\].*Check win detector/)).toBeInTheDocument();
        expect(screen.queryByText(/Assistant \(Streaming\)/i)).not.toBeInTheDocument();
      });
    } finally {
      db.close();
    }
  });

  it("displays a clear error banner when turn_error arrives from the runtime", async () => {
    const { db } = wireAppFetch("owner@example.com", { repos: ["english-app"] });
    try {
      const user = userEvent.setup();
      render(<App />);

      await user.click(await screen.findByRole("button", { name: "New conversation" }));
      await waitFor(() => {
        expect(screen.getByRole("option", { name: "english-app" })).toBeInTheDocument();
      });

      await user.click(screen.getByRole("button", { name: /new session/i }));
      const promptInput = await screen.findByLabelText(/prompt/i);
      await user.type(promptInput, "Please run [[FORCE_ERROR]");
      await user.click(screen.getByRole("button", { name: /send/i }));

      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(/FORCE_ERROR|Forced error/i);
    } finally {
      db.close();
    }
  });

  it("subscribes to SSE immediately when a session becomes active without waiting for fetchSessionDetail", async () => {
    const reposRoot = createWorkspaceRepos(["alpha"]);
    const db = createDatabase(":memory:");
    const app = createRelayApp({ config: createTestConfig(reposRoot), db });

    let resolveDetail!: (response: Response) => void;
    const detailPending = new Promise<Response>((resolve) => {
      resolveDetail = resolve;
    });

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      headers.set("Tailscale-User-Login", "owner@example.com");

      if (/^\/api\/sessions\/[^/]+$/.test(url) && (!init?.method || init.method === "GET")) {
        return await detailPending;
      }

      return app.request(url, {
        method: init?.method ?? "GET",
        headers,
        body: init?.body,
        signal: init?.signal
      });
    });

    try {
      const user = userEvent.setup();
      render(<App />);

      await user.click(await screen.findByRole("button", { name: "New conversation" }));
      await waitFor(() => {
        expect(screen.getByRole("option", { name: "alpha" })).toBeInTheDocument();
      });

      await user.click(screen.getByRole("button", { name: /new session/i }));

      await waitFor(() => {
        const eventsCall = fetchSpy.mock.calls.find(([input]) =>
          String(input).includes("/events")
        );
        expect(eventsCall).toBeDefined();
      });

      // Unblock pending detail fetch before cleanup
      const detailCalls = fetchSpy.mock.calls.filter(([input]) =>
        /^\/api\/sessions\/[^/]+$/.test(String(input))
      );
      expect(detailCalls.length).toBeGreaterThanOrEqual(1);
      const detailUrl = String(detailCalls[0]![0]);
      resolveDetail(
        await app.request(detailUrl, {
          headers: { "Tailscale-User-Login": "owner@example.com" }
        })
      );
    } finally {
      db.close();
    }
  });

  it("reconnects SSE with ?after=<lastEventId> after unexpected drop, deduplicates events, and cleans up on unmount", async () => {
    const reposRoot = createWorkspaceRepos(["alpha"]);
    const db = createDatabase(":memory:");
    const app = createRelayApp({ config: createTestConfig(reposRoot), db });
    const encoder = new TextEncoder();

    const eventUrls: string[] = [];
    let eventAttempt = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      headers.set("Tailscale-User-Login", "owner@example.com");

      if (url.includes("/events")) {
        eventUrls.push(url);
        eventAttempt += 1;
        const attempt = eventAttempt;

        if (attempt === 1) {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              const e10 = {
                id: 10,
                sessionId: "sess-r",
                type: "user_message",
                payload: {
                  message: {
                    id: "msg-u1",
                    sessionId: "sess-r",
                    role: "user",
                    content: "Stream question",
                    createdAt: "2026-01-01T00:00:00.000Z"
                  }
                },
                createdAt: "2026-01-01T00:00:00.000Z"
              };
              const e11 = {
                id: 11,
                sessionId: "sess-r",
                type: "assistant_delta",
                payload: { delta: "Hello " },
                createdAt: "2026-01-01T00:00:01.000Z"
              };
              controller.enqueue(
                encoder.encode(
                  `: connected\n\nid: 10\nevent: user_message\ndata: ${JSON.stringify(e10)}\n\nid: 11\nevent: assistant_delta\ndata: ${JSON.stringify(e11)}\n\n`
                )
              );
              // Drop stream unexpectedly right after event 11
              controller.close();
            }
          });
          return new Response(stream, {
            status: 200,
            headers: { "Content-Type": "text/event-stream" }
          });
        }

        if (attempt === 2) {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              const dup11 = {
                id: 11,
                sessionId: "sess-r",
                type: "assistant_delta",
                payload: { delta: "Hello " },
                createdAt: "2026-01-01T00:00:01.000Z"
              };
              const e12 = {
                id: 12,
                sessionId: "sess-r",
                type: "assistant_delta",
                payload: { delta: "world" },
                createdAt: "2026-01-01T00:00:02.000Z"
              };
              const e13 = {
                id: 13,
                sessionId: "sess-r",
                type: "turn_done",
                payload: {
                  message: {
                    id: "msg-a1",
                    sessionId: "sess-r",
                    role: "assistant",
                    content: "Hello world",
                    createdAt: "2026-01-01T00:00:03.000Z"
                  }
                },
                createdAt: "2026-01-01T00:00:03.000Z"
              };
              controller.enqueue(
                encoder.encode(
                  `id: 11\nevent: assistant_delta\ndata: ${JSON.stringify(dup11)}\n\nid: 12\nevent: assistant_delta\ndata: ${JSON.stringify(e12)}\n\nid: 13\nevent: turn_done\ndata: ${JSON.stringify(e13)}\n\n`
                )
              );
              // Drop again to verify reconnect backoff cleans up cleanly on unmount
              controller.close();
            }
          });
          return new Response(stream, {
            status: 200,
            headers: { "Content-Type": "text/event-stream" }
          });
        }

        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              init?.signal?.addEventListener("abort", () => {
                try {
                  controller.close();
                } catch {
                  // Already closed
                }
              });
            }
          }),
          { status: 200, headers: { "Content-Type": "text/event-stream" } }
        );
      }

      return app.request(url, {
        method: init?.method ?? "GET",
        headers,
        body: init?.body,
        signal: init?.signal
      });
    });

    try {
      const user = userEvent.setup();
      const { unmount } = render(<App />);

      await user.click(await screen.findByRole("button", { name: "New conversation" }));
      await waitFor(() => {
        expect(screen.getByRole("option", { name: "alpha" })).toBeInTheDocument();
      });

      await user.click(screen.getByRole("button", { name: /new session/i }));

      await waitFor(() => {
        expect(screen.getByText("Stream question")).toBeInTheDocument();
        expect(screen.getByText("Hello world")).toBeInTheDocument();
      });

      expect(eventUrls.length).toBeGreaterThanOrEqual(2);
      expect(eventUrls[1]).toContain("?after=11");
      expect(screen.queryByText("Hello Hello world")).not.toBeInTheDocument();

      const countBeforeUnmount = eventUrls.length;
      unmount();
      await new Promise((r) => setTimeout(r, 350));
      expect(eventUrls.length).toBe(countBeforeUnmount);
    } finally {
      db.close();
    }
  });

  it("creates read-only context/inner-folder sessions, browses nested zones, and updates attachments mid-session", async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-web-ctx-"));
    tempDirs.push(baseDir);
    const reposRoot = path.join(baseDir, "repos");
    const contextRoot = path.join(baseDir, "context");
    const uploadedDocsRoot = path.join(baseDir, "uploaded_documents");
    fs.mkdirSync(reposRoot, { recursive: true });
    fs.mkdirSync(path.join(contextRoot, "team-a", "patterns"), { recursive: true });
    fs.writeFileSync(path.join(contextRoot, "team-a", "patterns", "guide.md"), "# Guide\n");
    fs.mkdirSync(path.join(contextRoot, "team-b"), { recursive: true });
    fs.mkdirSync(path.join(uploadedDocsRoot, "specs"), { recursive: true });
    fs.writeFileSync(path.join(uploadedDocsRoot, "specs", "prd.md"), "# PRD\n");

    const db = createDatabase(":memory:");
    const app = createRelayApp({
      config: createTestConfig(reposRoot, { contextRoot, uploadedDocsRoot }),
      db
    });
    attachAppFetch(app);

    try {
      const user = userEvent.setup();
      render(<App />);

      await user.click(await screen.findByRole("button", { name: "New conversation" }));
      const repoSelect = await screen.findByLabelText(/repository/i);
      expect(repoSelect).toHaveValue("");
      const newSessionBtn = screen.getByRole("button", { name: /new session/i });
      expect(newSessionBtn).toBeDisabled();

      // Context-only mode locks Execute button
      const newModeGroup = screen.getByRole("group", { name: "New session mode" });
      expect(newModeGroup.querySelector("button:nth-of-type(2)")).toBeDisabled();

      // Open resource browser and drill down into context/team-a/patterns
      await user.click(screen.getByRole("button", { name: /\+ attach folder \/ file/i }));
      await user.click(await screen.findByRole("button", { name: "team-a/" }));
      await user.click(await screen.findByRole("button", { name: "patterns/" }));
      await user.click(await screen.findByRole("button", { name: "Attach Current Folder" }));

      // Switch to uploaded_documents zone and attach specs/prd.md
      await user.click(screen.getByRole("button", { name: "Uploaded Docs" }));
      await user.click(await screen.findByRole("button", { name: "specs/" }));
      expect(await screen.findByText("prd.md")).toBeInTheDocument();
      const attachButtons = screen.getAllByRole("button", { name: /^Attach$/ });
      await user.click(attachButtons[0]!);
      await user.click(screen.getByRole("button", { name: "Close" }));

      expect(screen.getByText("context/team-a/patterns")).toBeInTheDocument();
      expect(screen.getByText("uploaded_documents/specs/prd.md")).toBeInTheDocument();

      await user.type(screen.getByLabelText(/session title/i), "Read-Only Audit");
      await user.click(newSessionBtn);

      expect(await screen.findByRole("heading", { name: /Read-Only Audit/i })).toBeInTheDocument();

      // Mid-session attach context/team-b via PATCH /api/sessions/:id
      await user.click(screen.getByRole("button", { name: /^\+ Attach$/ }));
      await user.click(await screen.findByRole("button", { name: "team-b/" }));
      await user.click(await screen.findByRole("button", { name: "Attach Current Folder" }));
      await user.click(screen.getByRole("button", { name: "Close" }));

      expect(await screen.findByText("context/team-b")).toBeInTheDocument();

      // Remove context/team-b mid-session
      await user.click(screen.getByRole("button", { name: "Remove context/team-b" }));
      await waitFor(() => {
        expect(screen.queryByText("context/team-b")).not.toBeInTheDocument();
      });

      const promptInput = screen.getByLabelText(/prompt/i);
      await user.type(promptInput, "Summarize patterns");
      await user.click(screen.getByRole("button", { name: /send/i }));

      await waitFor(() => {
        expect(screen.getByText(/Workspace scope:/)).toBeInTheDocument();
        expect(screen.getByText(/Current user request:[\s\S]*Summarize patterns/)).toBeInTheDocument();
      });
      expect(screen.getAllByText("Summarize patterns")).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("persists activeSessionId and lastEventId in IndexedDB across full reload and replays ?after= without duplicates", async () => {
    globalThis.indexedDB = createPersistentFakeIndexedDb();
    const db = createDatabase(":memory:");
    const reposRoot = createWorkspaceRepos(["alpha"]);
    const app = createRelayApp({ config: createTestConfig(reposRoot), db });
    attachAppFetch(app);

    try {
      const user = userEvent.setup();
      const firstMount = render(<App />);

      await user.click(await screen.findByRole("button", { name: "New conversation" }));
      await waitFor(() => {
        expect(screen.getByRole("option", { name: "alpha" })).toBeInTheDocument();
      });

      await user.type(screen.getByLabelText(/session title/i), "Persist Session");
      await user.click(screen.getByRole("button", { name: /new session/i }));

      const promptInput = await screen.findByLabelText(/prompt/i);
      await user.type(promptInput, "First persisted question");
      await user.click(screen.getByRole("button", { name: /send/i }));

      await waitFor(() => {
        expect(screen.getByText("First persisted question")).toBeInTheDocument();
        expect(screen.getByText(/Analyzed workspace/)).toBeInTheDocument();
      });

      // Wait briefly for async IndexedDB writes to flush
      await new Promise((r) => setTimeout(r, 30));

      firstMount.unmount();
      resetCursorStoreForTests();
      vi.restoreAllMocks();

      // Reload app against same DB & persisted IndexedDB
      const reloadFetchSpy = attachAppFetch(app);
      render(<App />);

      // Automatically restores active session without user clicking session list
      await waitFor(() => {
        const eventsCalls = reloadFetchSpy.mock.calls
          .map(([arg]) => String(arg))
          .filter((u) => u.includes("/events?after="));
        expect(eventsCalls.length).toBeGreaterThanOrEqual(1);
      });

      const replayUrl = reloadFetchSpy.mock.calls
        .map(([arg]) => String(arg))
        .find((u) => u.includes("/events?after="))!;
      const afterMatch = replayUrl.match(/\?after=(\d+)/);
      expect(Number(afterMatch?.[1])).toBeGreaterThan(0);

      expect(await screen.findByText("First persisted question")).toBeInTheDocument();
      expect(screen.getAllByText("First persisted question")).toHaveLength(1);
      expect(screen.getByText(/\[alpha\].*First persisted question/)).toBeInTheDocument();
    } finally {
      db.close();
    }
  });

  it("triggers immediate SSE reconnect on visibilitychange and online events with latest cursor", async () => {
    const reposRoot = createWorkspaceRepos(["alpha"]);
    const db = createDatabase(":memory:");
    const app = createRelayApp({ config: createTestConfig(reposRoot), db });
    const encoder = new TextEncoder();

    const eventUrls: string[] = [];
    let attempt = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      headers.set("Tailscale-User-Login", "owner@example.com");

      if (url.includes("/events")) {
        eventUrls.push(url);
        attempt += 1;
        if (attempt === 1) {
          const ev = {
            id: 25,
            sessionId: "sess-wake",
            type: "assistant_delta",
            payload: { delta: "Partial " },
            createdAt: "2026-01-01T00:00:00.000Z"
          };
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(
                  encoder.encode(`id: 25\nevent: assistant_delta\ndata: ${JSON.stringify(ev)}\n\n`)
                );
                controller.close();
              }
            }),
            { status: 200, headers: { "Content-Type": "text/event-stream" } }
          );
        }
        // Keep subsequent streams open until aborted (wake/unmount)
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              init?.signal?.addEventListener("abort", () => {
                try {
                  controller.close();
                } catch {
                  // Already closed
                }
              });
            }
          }),
          { status: 200, headers: { "Content-Type": "text/event-stream" } }
        );
      }

      return app.request(url, {
        method: init?.method ?? "GET",
        headers,
        body: init?.body,
        signal: init?.signal
      });
    });

    try {
      const user = userEvent.setup();
      render(<App />);

      await user.click(await screen.findByRole("button", { name: "New conversation" }));
      await waitFor(() => {
        expect(screen.getByRole("option", { name: "alpha" })).toBeInTheDocument();
      });

      await user.click(screen.getByRole("button", { name: /new session/i }));

      await waitFor(() => {
        expect(eventUrls.length).toBeGreaterThanOrEqual(2);
      });

      const countBeforeWake = eventUrls.length;
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => "visible"
      });
      document.dispatchEvent(new Event("visibilitychange"));

      await waitFor(() => {
        expect(eventUrls.length).toBeGreaterThan(countBeforeWake);
      });
      expect(eventUrls.at(-1)).toContain("?after=25");

      const countBeforeOnline = eventUrls.length;
      window.dispatchEvent(new Event("online"));

      await waitFor(() => {
        expect(eventUrls.length).toBeGreaterThan(countBeforeOnline);
      });
      expect(eventUrls.at(-1)).toContain("?after=25");
    } finally {
      db.close();
    }
  });

  it("supports Plan/Execute toggle, Approve Plan & Execute CTA, and Cancel button on slow turns", async () => {
    const { db } = wireAppFetch("owner@example.com", { repos: ["alpha"] });
    try {
      const user = userEvent.setup();
      render(<App />);

      await user.click(await screen.findByRole("button", { name: "New conversation" }));
      await waitFor(() => {
        expect(screen.getByRole("option", { name: "alpha" })).toBeInTheDocument();
      });

      // Start directly in Plan mode
      const newModeGroup = screen.getByRole("group", { name: "New session mode" });
      await user.click(newModeGroup.querySelector("button:first-of-type")!);
      await user.click(screen.getByRole("button", { name: /new session/i }));

      const promptInput = await screen.findByLabelText(/prompt/i);
      await user.type(promptInput, "Draft architecture plan");
      await user.click(screen.getByRole("button", { name: /send/i }));

      // Wait for plan response and Approve Plan & Execute button
      const approvePlanBtn = await screen.findByRole("button", { name: /approve plan & execute/i });
      await user.click(approvePlanBtn);

      await waitFor(() => {
        expect(
          screen.getByText("Approved. Please proceed with executing the plan.")
        ).toBeInTheDocument();
      });
      await waitFor(() => {
        expect(screen.queryByRole("button", { name: /approve plan & execute/i })).not.toBeInTheDocument();
      });

      const modeGroup = screen.getByRole("group", { name: "Session mode" });
      expect(modeGroup.querySelector("button:nth-of-type(2)")).toHaveAttribute(
        "aria-pressed",
        "true"
      );
      await waitFor(() => {
        expect(screen.getByRole("button", { name: /^send$/i })).toBeInTheDocument();
      });

      // Verify Cancel stops a slow turn cleanly
      await user.type(screen.getByLabelText(/prompt/i), "[[SLOW_CANCEL]");
      await user.click(screen.getByRole("button", { name: /^send$/i }));

      const cancelBtn = await screen.findByRole("button", { name: /^cancel$/i });
      await user.click(cancelBtn);

      await waitFor(() => {
        expect(screen.queryByRole("button", { name: /cancell/i })).not.toBeInTheDocument();
        expect(screen.getByRole("button", { name: /^send$/i })).toBeInTheDocument();
      });
    } finally {
      db.close();
    }
  });

  it("renders thoughts, tool pills, Tier 1/2 permission cards, question cards, and hydrates pending prompts across reload", async () => {
    globalThis.indexedDB = createPersistentFakeIndexedDb();
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-web-interactive-"));
    tempDirs.push(baseDir);
    const reposRoot = path.join(baseDir, "repos");
    fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });
    fs.mkdirSync(path.join(reposRoot, "alpha", "src"), { recursive: true });
    fs.writeFileSync(path.join(reposRoot, "alpha", "src", "index.ts"), "export const x = 1;\n");

    const db = createDatabase(":memory:");
    const app = createRelayApp({ config: createTestConfig(reposRoot), db });
    attachAppFetch(app);

    try {
      const user = userEvent.setup();
      const firstMount = render(<App />);

      await user.click(await screen.findByRole("button", { name: "New conversation" }));
      await waitFor(() => {
        expect(screen.getByRole("option", { name: "alpha" })).toBeInTheDocument();
      });

      await user.type(screen.getByLabelText(/session title/i), "Interactive Turn");
      await user.click(screen.getByRole("button", { name: /new session/i }));

      const promptInput = await screen.findByLabelText(/prompt/i);
      await user.type(
        promptInput,
        "[[THOUGHT] [[TOOL_CALL] [[NEED_APPROVAL_TIER1] [[NEED_APPROVAL_TIER2] [[ASK_QUESTION]"
      );
      await user.click(screen.getByRole("button", { name: /send/i }));

      // Thought collapsible + Tool call pill + Tier 1 permission card
      // The reasoning header reads "Reasoning", "Thinking · Ns" or "Thought for Ns" depending on timing.
      expect(await screen.findByText(/^(Reasoning|Thinking · |Thought for )/)).toBeInTheDocument();
      expect(await screen.findByText("package.json")).toBeInTheDocument();
      expect(await screen.findByText("Tier 1 Approval")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Approve for Session" })).toBeInTheDocument();

      await user.click(screen.getByRole("button", { name: "Approve for Session" }));

      // Tier 2 arrives without "Approve for Session"
      expect(await screen.findByText("Tier 2 Approval")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Approve for Session" })).not.toBeInTheDocument();

      // Simulate browser reload while Tier 2 approval is pending -> hydrates from GET /api/sessions/:id
      firstMount.unmount();
      resetCursorStoreForTests();
      vi.restoreAllMocks();
      attachAppFetch(app);

      render(<App />);
      expect(await screen.findByText("Tier 2 Approval")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /^Cancel$/i })).toBeInTheDocument();

      await user.click(screen.getByRole("button", { name: /^Approve$/i }));

      // Structured question card arrives
      expect(await screen.findByText("Which approach should we take?")).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: /Fast path/i }));
      await user.type(screen.getByLabelText(/Custom answer/i), "Include tests");
      await user.click(screen.getByRole("button", { name: "Submit Answer" }));

      await waitFor(() => {
        expect(screen.getByText(/Tier1=selected:allow_always/)).toBeInTheDocument();
        expect(screen.getByText(/Tier2=selected:allow_once/)).toBeInTheDocument();
        expect(screen.getByText(/Include tests/)).toBeInTheDocument();
      });
    } finally {
      db.close();
    }
  });

  it("displays mounted read-only skills, selects model/effort on create, and switches repo/model/effort mid-session", async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-web-switch-"));
    tempDirs.push(baseDir);
    const reposRoot = path.join(baseDir, "repos");
    const contextRoot = path.join(baseDir, "context");
    const uploadedDocsRoot = path.join(baseDir, "uploaded_documents");
    const skillsRoot = path.join(baseDir, "skills");

    fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });
    fs.mkdirSync(path.join(reposRoot, "beta", ".git"), { recursive: true });
    fs.mkdirSync(contextRoot, { recursive: true });
    fs.mkdirSync(uploadedDocsRoot, { recursive: true });
    fs.mkdirSync(path.join(skillsRoot, "tdd"), { recursive: true });
    fs.writeFileSync(
      path.join(skillsRoot, "tdd", "SKILL.md"),
      "---\nname: tdd\ndescription: Test first workflow\n---\n"
    );

    const db = createDatabase(":memory:");
    const config = createTestConfig(reposRoot, { contextRoot, uploadedDocsRoot });
    config.sandbox = {
      ...loadSandboxConfig({}),
      contextRoot,
      uploadedDocsRoot,
      skillsRoot
    };
    const app = createRelayApp({ config, db });
    attachAppFetch(app);

    try {
      const user = userEvent.setup();
      render(<App />);

      // Skills rail tab displays mounted read-only skills once loaded
      await user.click(await screen.findByRole("button", { name: "Skills" }));
      expect(await screen.findByLabelText("Mounted read-only skills")).toHaveTextContent("tdd");
      await user.click(screen.getByRole("button", { name: "Sessions" }));

      await user.click(await screen.findByRole("button", { name: "New conversation" }));
      await user.selectOptions(await screen.findByLabelText("Model"), "gemini-4-neon");
      await user.selectOptions(screen.getByLabelText("Effort"), "high");
      await user.click(screen.getByRole("button", { name: /new session/i }));

      await waitFor(() => {
        expect(screen.getByLabelText("Session model")).toHaveValue("gemini-4-neon");
      });
      expect(screen.getByLabelText("Reasoning effort")).toHaveValue("high");

      // Switch target repo from alpha -> beta via Workspace scope popover and lower effort -> low mid-session
      await user.click(screen.getByRole("button", { name: "Workspace scope" }));
      expect(await screen.findByLabelText("Switch target repo")).toHaveValue("alpha");
      await user.selectOptions(screen.getByLabelText("Switch target repo"), "beta");
      await waitFor(() => {
        expect(screen.getByLabelText("Switch target repo")).toHaveValue("beta");
      });
      await user.click(screen.getByRole("button", { name: "Close workspace scope" }));

      await user.selectOptions(screen.getByLabelText("Reasoning effort"), "low");
      await waitFor(() => {
        expect(screen.getByLabelText("Reasoning effort")).toHaveValue("low");
      });

      await user.type(screen.getByLabelText(/prompt/i), "[[MODEL_INFO] Check beta");
      await user.click(screen.getByRole("button", { name: /^send$/i }));

      await waitFor(() => {
        expect(screen.getByText(/\[beta\]/)).toBeInTheDocument();
        expect(screen.getByText(/MODEL_INFO\(model=gemini-4-neon,effort=low\)/)).toBeInTheDocument();
      });
    } finally {
      db.close();
    }
  });

  it("opens Git Inspector, displays unified & split diffs, and executes 1-tap per-file revert behind confirmation", async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-web-git-"));
    tempDirs.push(baseDir);
    const reposRoot = path.join(baseDir, "repos");
    const repoDir = path.join(reposRoot, "alpha");
    fs.mkdirSync(repoDir, { recursive: true });

    const runGit = (args: string[]) =>
      execFileSync("git", args, {
        cwd: repoDir,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Relay Test",
          GIT_AUTHOR_EMAIL: "relay@example.com",
          GIT_COMMITTER_NAME: "Relay Test",
          GIT_COMMITTER_EMAIL: "relay@example.com",
          GIT_TERMINAL_PROMPT: "0"
        }
      });

    runGit(["init", "-b", "main"]);
    fs.writeFileSync(path.join(repoDir, "hello.ts"), "export const greeting = 'old';\n", "utf8");
    runGit(["add", "hello.ts"]);
    runGit(["commit", "-m", "init"]);

    fs.writeFileSync(path.join(repoDir, "hello.ts"), "export const greeting = 'new';\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "extra.txt"), "temporary note\n", "utf8");

    const db = createDatabase(":memory:");
    const app = createRelayApp({ config: createTestConfig(reposRoot), db });
    attachAppFetch(app);

    try {
      const user = userEvent.setup();
      render(<App />);

      await user.click(await screen.findByRole("button", { name: "New conversation" }));
      await waitFor(() => {
        expect(screen.getByRole("option", { name: "alpha" })).toBeInTheDocument();
      });

      await user.click(screen.getByRole("button", { name: /new session/i }));
      const sourceControlBtn = await screen.findByRole("button", { name: "Source Control" });
      await user.click(sourceControlBtn);

      const scPanel = await screen.findByRole("region", { name: "Source Control" });
      await waitFor(() => {
        expect(scPanel).toHaveTextContent("main");
      });
      // Alphabetically extra.txt is first; verify untracked diff loads first in WorkspaceEditorView
      expect(await screen.findByText(/temporary note/)).toBeInTheDocument();

      // Select tracked modified hello.ts, check unified diff, then toggle Split View
      await user.click(within(scPanel).getByRole("button", { name: /hello\.ts/ }));
      expect(await screen.findByText(/export const greeting = 'new';/)).toBeInTheDocument();
      expect(screen.getByText(/export const greeting = 'old';/)).toBeInTheDocument();

      await user.click(screen.getByRole("button", { name: "Split View" }));
      expect(await screen.findByTestId("split-diff-view")).toBeInTheDocument();

      await user.click(screen.getByRole("button", { name: "Revert File" }));
      await user.click(screen.getByRole("button", { name: "Confirm Revert" }));

      await waitFor(() => {
        expect(fs.readFileSync(path.join(repoDir, "hello.ts"), "utf8")).toBe(
          "export const greeting = 'old';\n"
        );
      });
      expect(fs.existsSync(path.join(repoDir, "extra.txt"))).toBe(true);
    } finally {
      db.close();
    }
  });

  it("uploads a task to tasks/, searches via FTS5, previews text, attaches to chat, and deletes it", async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-web-docs-"));
    tempDirs.push(baseDir);
    const reposRoot = path.join(baseDir, "repos");
    const contextRoot = path.join(baseDir, "context");
    const uploadedDocsRoot = path.join(baseDir, "uploaded_documents");
    fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });
    fs.mkdirSync(contextRoot, { recursive: true });
    fs.mkdirSync(uploadedDocsRoot, { recursive: true });

    const db = createDatabase(":memory:");
    const app = createRelayApp({
      config: createTestConfig(reposRoot, { contextRoot, uploadedDocsRoot }),
      db
    });
    attachAppFetch(app);

    try {
      const user = userEvent.setup();
      render(<App />);

      await user.click(await screen.findByRole("button", { name: "New conversation" }));
      await waitFor(() => {
        expect(screen.getByRole("option", { name: "alpha" })).toBeInTheDocument();
      });
      await user.click(screen.getByRole("button", { name: /new session/i }));
      await screen.findByLabelText(/prompt/i);

      // Open Document Library drawer
      await user.click(screen.getByRole("button", { name: "Documents" }));
      const libraryDialog = await screen.findByRole("dialog", { name: "Document Library" });
      expect(libraryDialog).toBeInTheDocument();

      // Upload strip is collapsed by default; toggle it open
      expect(within(libraryDialog).queryByLabelText("Upload document")).not.toBeInTheDocument();
      await user.click(within(libraryDialog).getByRole("button", { name: "Upload file" }));

      const fileInput = within(libraryDialog).getByLabelText("Upload document") as HTMLInputElement;
      const specFile = new File(["# API Spec\nSupports FTS5 full text lookup.\n"], "api-spec.md", {
        type: "text/markdown"
      });
      await user.upload(fileInput, specFile);
      await user.type(within(libraryDialog).getByLabelText("Document title"), "API Spec");
      await user.click(within(libraryDialog).getByRole("checkbox", { name: "This is a task for an agent" }));
      await user.click(within(libraryDialog).getByRole("button", { name: /^Upload$/i }));

      expect(await within(libraryDialog).findByText("API Spec")).toBeInTheDocument();

      // FTS5 Search filter
      await user.type(within(libraryDialog).getByLabelText("Search documents"), "FTS5");
      await waitFor(() => {
        expect(within(libraryDialog).getByText("API Spec")).toBeInTheDocument();
      });

      // Open row in editor/viewer and verify content + Attach to Chat
      await user.click(within(libraryDialog).getByRole("button", { name: "Open API Spec" }));
      const editorField = await within(libraryDialog).findByLabelText("Markdown editor");
      await waitFor(() => {
        expect(editorField).toHaveValue("# API Spec\nSupports FTS5 full text lookup.\n");
      });

      // Attach to Chat closes drawer and attaches tasks/api-spec.md to active session
      await user.click(within(libraryDialog).getByRole("button", { name: "Attach to Chat" }));
      await waitFor(() => {
        expect(screen.queryByRole("dialog", { name: "Document Library" })).not.toBeInTheDocument();
      });
      await user.click(screen.getByRole("button", { name: "Workspace scope" }));
      expect(await screen.findByText("uploaded_documents/tasks/api-spec.md")).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Close workspace scope" }));

      // Reopen library and delete via ⋮ menu behind confirmation
      await user.click(screen.getByRole("button", { name: "Documents" }));
      const reopenedLibrary = await screen.findByRole("dialog", { name: "Document Library" });
      await user.click(await within(reopenedLibrary).findByRole("button", { name: "Actions for API Spec" }));
      const rowMenu = await screen.findByRole("menu", { name: "Actions for API Spec" });
      await user.click(within(rowMenu).getByRole("menuitem", { name: "Delete" }));
      await user.click(within(reopenedLibrary).getByRole("button", { name: "Confirm Delete" }));

      await waitFor(() => {
        expect(within(reopenedLibrary).queryByText("API Spec")).not.toBeInTheDocument();
      });
      expect(fs.existsSync(path.join(uploadedDocsRoot, "tasks", "api-spec.md"))).toBe(false);
    } finally {
      db.close();
    }
  });

  it("authors living Markdown notes with Git snapshots & history revert, and approves Tier-2 AI note diffs inline", async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-web-notes-"));
    tempDirs.push(baseDir);
    const reposRoot = path.join(baseDir, "repos");
    const contextRoot = path.join(baseDir, "context");
    const uploadedDocsRoot = path.join(baseDir, "uploaded_documents");
    fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });
    fs.mkdirSync(contextRoot, { recursive: true });
    fs.mkdirSync(uploadedDocsRoot, { recursive: true });

    const db = createDatabase(":memory:");
    const app = createRelayApp({
      config: createTestConfig(reposRoot, { contextRoot, uploadedDocsRoot }),
      db
    });
    attachAppFetch(app);

    try {
      const user = userEvent.setup();
      render(<App />);

      await user.click(await screen.findByRole("button", { name: "New conversation" }));
      await waitFor(() => {
        expect(screen.getByRole("option", { name: "alpha" })).toBeInTheDocument();
      });
      await user.click(screen.getByRole("button", { name: /new session/i }));
      await screen.findByLabelText(/prompt/i);

      // Open Document Library and create a new living note
      await user.click(screen.getByRole("button", { name: "Documents" }));
      const dialog = await screen.findByRole("dialog", { name: "Document Library" });
      await user.click(within(dialog).getByRole("button", { name: "New note" }));

      await user.type(within(dialog).getByLabelText("Title"), "career-log.md");
      const editor = await within(dialog).findByLabelText("Markdown editor");
      await user.type(editor, "# Career Log\n- Initial entry\n");
      await user.click(within(dialog).getByRole("button", { name: "Create" }));

      // Back on list: click row to edit & save second snapshot
      await user.click(await within(dialog).findByRole("button", { name: "Open career-log.md" }));
      const editEditor = await within(dialog).findByLabelText("Markdown editor");
      await waitFor(() => expect(editEditor).toHaveValue("# Career Log\n- Initial entry\n"));

      await user.type(editEditor, "- Temporary draft line\n");
      await user.type(within(dialog).getByLabelText("Snapshot commit message"), "Second snapshot");
      await user.click(within(dialog).getByRole("button", { name: "Save" }));

      // Reopen note, verify Rendered Preview tab, then inspect History & Revert
      await user.click(await within(dialog).findByRole("button", { name: "Open career-log.md" }));
      await waitFor(() =>
        expect(within(dialog).getByLabelText("Markdown editor")).toHaveValue(
          "# Career Log\n- Initial entry\n- Temporary draft line\n"
        )
      );
      await user.click(within(dialog).getByRole("button", { name: "Preview" }));
      expect(await within(dialog).findByLabelText("Markdown preview")).toHaveTextContent(
        "Temporary draft line"
      );

      await user.click(within(dialog).getByRole("button", { name: "History" }));
      expect(await within(dialog).findByText("Second snapshot")).toBeInTheDocument();

      const revertButtons = await within(dialog).findAllByRole("button", {
        name: "Revert to Snapshot"
      });
      // Commits ordered newest-first; second button reverts to initial snapshot
      await user.click(revertButtons[1]!);
      await user.click(within(dialog).getByRole("button", { name: "Confirm Revert" }));

      await waitFor(() => {
        expect(fs.readFileSync(path.join(uploadedDocsRoot, "notes", "career-log.md"), "utf8")).toBe(
          "# Career Log\n- Initial entry\n"
        );
      });

      await user.click(within(dialog).getByRole("button", { name: "Close" }));

      // Run AI turn proposing a diff on notes/career-log.md -> Tier-2 Approval Card renders diff
      await user.type(screen.getByLabelText(/prompt/i), "[[PROPOSE_NOTE_DIFF]");
      await user.click(screen.getByRole("button", { name: /^send$/i }));

      expect(await screen.findByText("Tier 2 Approval")).toBeInTheDocument();
      const diffPreview = await screen.findByLabelText("Proposed note diff");
      expect(diffPreview).toHaveTextContent("notes/career-log.md");
      expect(diffPreview).toHaveTextContent("Shipped Phase 3 Living Notes");

      await user.click(screen.getByRole("button", { name: /^Approve$/i }));

      await waitFor(() => {
        expect(screen.getByText(/NoteProposal=selected:allow_once/)).toBeInTheDocument();
      });
      expect(fs.readFileSync(path.join(uploadedDocsRoot, "notes", "career-log.md"), "utf8")).toContain(
        "Shipped Phase 3 Living Notes"
      );
    } finally {
      db.close();
    }
  });

  it("commits changes, pushes branch, and opens a GitHub Pull Request behind Tier-2 confirmations", async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-web-gh-"));
    tempDirs.push(baseDir);
    const reposRoot = path.join(baseDir, "repos");
    const repoDir = path.join(reposRoot, "alpha");
    const bareRemoteDir = path.join(baseDir, "origin.git");
    fs.mkdirSync(repoDir, { recursive: true });

    const runGit = (cwd: string, args: string[]) =>
      execFileSync("git", args, {
        cwd,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Relay Test",
          GIT_AUTHOR_EMAIL: "relay@example.com",
          GIT_COMMITTER_NAME: "Relay Test",
          GIT_COMMITTER_EMAIL: "relay@example.com",
          GIT_TERMINAL_PROMPT: "0"
        },
        encoding: "utf8"
      });

    runGit(repoDir, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(repoDir, "app.ts"), "export const v = 1;\n", "utf8");
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "Init"]);
    runGit(baseDir, ["init", "--bare", bareRemoteDir]);
    runGit(repoDir, ["remote", "add", "origin", bareRemoteDir]);
    runGit(repoDir, ["push", "-u", "origin", "main"]);

    runGit(repoDir, ["checkout", "-b", "feat/ui-broker"]);
    fs.writeFileSync(path.join(repoDir, "app.ts"), "export const v = 2;\n", "utf8");

    const db = createDatabase(":memory:");
    const config: ServerConfig = {
      ...createTestConfig(reposRoot),
      github: {
        pat: "github_pat_pwa_test_secret_1234",
        apiBaseUrl: "https://api.github.com",
        authorName: "System Relay Agent",
        authorEmail: "relay@local"
      }
    };

    const app = createRelayApp({
      config,
      db,
      githubTransport: async (_url, init) => {
        if (init.method === "GET") {
          return {
            status: 200,
            json: async () => [] as unknown as never,
            text: async () => "[]"
          };
        }
        const created = {
          number: 77,
          title: "Ship GitHub Broker",
          body: "Tested end-to-end",
          state: "open",
          html_url: "https://github.com/kp8997/alpha/pull/77",
          head: { ref: "feat/ui-broker" },
          base: { ref: "main" },
          draft: false
        };
        return {
          status: 201,
          json: async () => created as unknown as never,
          text: async () => JSON.stringify(created)
        };
      }
    });
    attachAppFetch(app);

    try {
      const user = userEvent.setup();
      render(<App />);

      await user.click(await screen.findByRole("button", { name: "New conversation" }));
      await waitFor(() => {
        expect(screen.getByRole("option", { name: "alpha" })).toBeInTheDocument();
      });
      await user.click(screen.getByRole("button", { name: /new session/i }));
      await user.click(await screen.findByRole("button", { name: "Source Control" }));

      const scPanel = await screen.findByRole("region", { name: "Source Control" });
      await user.click(within(scPanel).getByRole("button", { name: "Commit / Push / PR" }));

      expect(await within(scPanel).findByText("Host GITHUB_PAT configured")).toBeInTheDocument();

      // 1. Tier-2 Commit
      await user.type(within(scPanel).getByLabelText("Commit message"), "feat: bump v to 2");
      await user.click(within(scPanel).getByRole("button", { name: "Commit Changes" }));
      await user.click(within(scPanel).getByRole("button", { name: "Confirm Tier-2 Commit" }));
      expect(await within(scPanel).findByText(/Committed [0-9a-f]{7}: feat: bump v to 2/)).toBeInTheDocument();

      // 2. Tier-2 Push to local bare remote
      const pushBranchBtn = within(scPanel).getByRole("button", { name: "Push Branch" });
      await waitFor(() => {
        expect(pushBranchBtn).toBeEnabled();
      });
      await user.click(pushBranchBtn);
      await user.click(within(scPanel).getByRole("button", { name: "Confirm Tier-2 Push" }));
      expect(await within(scPanel).findByText(/Pushed feat\/ui-broker → origin/)).toBeInTheDocument();
      expect(runGit(bareRemoteDir, ["branch", "--list"])).toContain("feat/ui-broker");

      // 3. Configure GitHub HTTPS origin and open PR behind Tier-2 confirmation
      runGit(repoDir, ["remote", "set-url", "origin", "https://github.com/kp8997/alpha.git"]);
      await user.click(within(scPanel).getByRole("button", { name: /^Changes/ }));
      await user.click(within(scPanel).getByRole("button", { name: "Commit / Push / PR" }));
      expect(await within(scPanel).findByText("kp8997/alpha")).toBeInTheDocument();

      const openPrBtn = within(scPanel).getByRole("button", { name: "Open / Update PR" });
      await user.type(within(scPanel).getByLabelText("Pull Request title"), "Ship GitHub Broker");
      await waitFor(() => {
        expect(openPrBtn).toBeEnabled();
      });
      await user.click(openPrBtn);
      await user.click(within(scPanel).getByRole("button", { name: "Confirm Tier-2 PR" }));

      expect(await within(scPanel).findByText(/Pull Request #77 \(created\)/)).toBeInTheDocument();
      expect(within(scPanel).getByRole("link", { name: "Ship GitHub Broker" })).toHaveAttribute(
        "href",
        "https://github.com/kp8997/alpha/pull/77"
      );
    } finally {
      db.close();
    }
  });

  it("populates dynamic provider configOptions (Orchestrator + non-agy custom controls) and inserts slash commands from picker", async () => {
    const reposRoot = createWorkspaceRepos(["alpha"]);
    const db = createDatabase(":memory:");
    const registry = createDefaultProviderRegistry();
    registry.register({
      id: "custom-cli",
      displayName: "Custom Mock CLI",
      transport: "acp",
      supportsSettings: false,
      supportsSlashCommands: true,
      allowedEgressHosts: [],
      buildLaunchSpec: () => ({ command: ["custom"], volumeMounts: [] }),
      extractProviderMeta: () => null
    });

    const customCaps: ProviderCapabilitiesResponse = {
      providerId: "custom-cli",
      agentInfo: { name: "Custom CLI", version: "2.0.0" },
      agentCapabilities: {},
      authMethods: [],
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "custom-alpha",
          options: [{ value: "custom-alpha", name: "Custom Alpha" }]
        },
        {
          id: "sandbox_profile",
          name: "Sandbox Profile",
          type: "select",
          currentValue: "strict",
          options: [
            { value: "strict", name: "Strict" },
            { value: "relaxed", name: "Relaxed" }
          ]
        }
      ],
      modes: [],
      currentModeId: null,
      availableCommands: [
        { name: "compact", description: "Compact conversation history" },
        { name: "review", description: "Review working diff" }
      ],
      providerMeta: null,
      fetchedAt: "2026-11-26T00:00:00.000Z",
      cached: false
    };

    const agyCaps: ProviderCapabilitiesResponse = {
      providerId: "agy",
      agentInfo: { name: "Antigravity ACP Server", version: "1.5.16" },
      agentCapabilities: {},
      authMethods: [],
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "gemini-4-neon",
          options: [
            { value: "gemini-4-neon", name: "Gemini 4 Neon" },
            { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" }
          ]
        },
        {
          id: "thought_level",
          name: "Thinking Level",
          category: "thought_level",
          type: "select",
          currentValue: "high",
          options: [
            { value: "low", name: "Low" },
            { value: "high", name: "High" },
            { value: "xhigh", name: "Extra" }
          ]
        }
      ],
      modes: [],
      currentModeId: null,
      availableCommands: [
        { name: "compact", description: "Compact the conversation now" },
        { name: "plan", description: "Switch into planning mode" }
      ],
      providerMeta: {
        tier: { id: "g1-pro-tier", name: "Google AI Pro" }
      },
      fetchedAt: "2026-11-26T00:00:00.000Z",
      cached: false
    };

    const capsMap: Record<string, ProviderCapabilitiesResponse> = {
      agy: agyCaps,
      "custom-cli": customCaps
    };
    const stubControl: ProviderControl = {
      recordCapabilities: () => {},
      getCachedCapabilities: (id) => capsMap[id] ?? null,
      getCapabilities: async (id) => capsMap[id]!,
      getStatus: async (id) => ({
        providerId: id,
        displayName: id,
        cliVersion: "1.0.0",
        supportsSettings: false,
        checkedAt: "2026-11-26T00:00:00.000Z",
        auth: {
          configured: false,
          activeAccount: null,
          tier: null,
          credentialFiles: [],
          configDirConfigured: false
        },
        proxy: { proxyUrl: "http://relay-proxy:3128", healthy: true, latencyMs: 1, error: null },
        image: { image: "system-relay-sandbox:latest", available: true, imageId: null, createdAt: null, error: null },
        skillsCount: 0,
        warmPool: { activeCount: 0, maxWarmSessions: 4, warmIdleMs: 600_000, entries: [] },
        capabilitiesCachedAt: "2026-11-26T00:00:00.000Z"
      }),
      getQuota: async (id) => ({
        providerId: id,
        displayName: id,
        status: "unsupported",
        groups: [],
        source: "none",
        fetchedAt: "2026-11-26T00:00:00.000Z",
        cached: false
      }),
      recyclePool: async (id) => ({
        providerId: id,
        recycledCount: 0,
        recycledSessionIds: [],
        warmPool: { activeCount: 0, maxWarmSessions: 4, warmIdleMs: 600_000, entries: [] }
      }),
      getSettings: async (id) => ({
        providerId: id,
        supportsSettings: false,
        settingsPath: null,
        allowedKeys: [],
        schema: [],
        settings: {}
      }),
      updateSettings: async (id) => ({
        providerId: id,
        supportsSettings: false,
        settingsPath: null,
        allowedKeys: [],
        schema: [],
        settings: {}
      })
    };

    const app = createRelayApp({
      config: createTestConfig(reposRoot),
      db,
      providerRegistry: registry,
      providerControl: stubControl
    });
    attachAppFetch(app);

    try {
      const user = userEvent.setup();
      render(<App />);

      await user.click(await screen.findByRole("button", { name: "New conversation" }));
      // Select Orchestrator (Neon) dynamically loaded from /api/providers/agy/capabilities
      expect(await screen.findByRole("option", { name: "Orchestrator (Neon)" })).toBeInTheDocument();
      await user.selectOptions(screen.getByLabelText("Model"), "gemini-pro-orchestrator-neon");
      await user.click(screen.getByRole("button", { name: /new session/i }));

      expect(await screen.findByLabelText("Session model")).toHaveValue(
        "gemini-pro-orchestrator-neon"
      );

      // Open Slash Commands picker via "/" trigger button and insert /compact
      await user.click(await screen.findByRole("button", { name: "Slash commands" }));
      const menu = await screen.findByRole("listbox", { name: "Slash commands menu" });
      await user.click(within(menu).getByRole("option", { name: /\/compact/i }));
      expect(screen.getByLabelText(/prompt/i).textContent).toBe("/compact ");

      // Switch to non-agy custom provider inside New conversation modal -> dynamic provider-defined selector ("Sandbox Profile") appears
      await user.click(await screen.findByRole("button", { name: "New conversation" }));
      const newDialog = await screen.findByRole("dialog", { name: "New conversation" });
      await user.selectOptions(within(newDialog).getByLabelText("Agent"), "custom-cli");
      expect(await within(newDialog).findByRole("option", { name: "Custom Alpha" })).toBeInTheDocument();
      await user.click(within(newDialog).getByRole("button", { name: /new session/i }));

      const sandboxProfileSelect = await screen.findByLabelText("Sandbox Profile");
      await user.selectOptions(sandboxProfileSelect, "relaxed");
      await waitFor(() => {
        expect(screen.getByLabelText("Sandbox Profile")).toHaveValue("relaxed");
      });
    } finally {
      db.close();
    }
  });

  it("displays live Context-Window Meter pill, triggers 1-tap /compact at warning threshold, renders turn token breakdown, and persists across reload", async () => {
    globalThis.indexedDB = createPersistentFakeIndexedDb();
    resetCursorStoreForTests();

    const reposRoot = createWorkspaceRepos(["alpha"]);
    const db = createDatabase(":memory:");
    const app = createRelayApp({ config: createTestConfig(reposRoot), db });
    attachAppFetch(app);

    try {
      const user = userEvent.setup();
      const firstMount = render(<App />);

      await user.click(await screen.findByRole("button", { name: "New conversation" }));
      // Wait for capabilities (so /compact command is known) and create session
      expect(await screen.findByRole("option", { name: "Gemini 4 Neon" })).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: /new session/i }));

      // Normal turn shows header meter pill & collapsible turn token summary
      await user.type(screen.getByLabelText(/prompt/i), "Check telemetry baseline");
      await user.click(screen.getByRole("button", { name: /^send$/i }));

      const meter = await screen.findByLabelText("Context window usage");
      expect(meter).toHaveAttribute("data-threshold", "normal");
      expect(meter).toHaveTextContent(/1\.0M/);
      expect(await screen.findByText(/tok · \d+ms · end_turn/)).toBeInTheDocument();

      // Reload & verify Context-Window Meter + turn breakdown hydrate from SQLite
      firstMount.unmount();
      render(<App />);
      const hydratedMeter = await screen.findByLabelText("Context window usage");
      expect(hydratedMeter).toHaveAttribute("data-threshold", "normal");
      expect(await screen.findByText(/tok · \d+ms · end_turn/)).toBeInTheDocument();

      // Trigger high context fill -> warning threshold + 1-tap Compact button appears
      await user.type(screen.getByLabelText(/prompt/i), "[[HIGH_CONTEXT] Fill context");
      await user.click(screen.getByRole("button", { name: /^send$/i }));

      await waitFor(() => {
        expect(screen.getByLabelText("Context window usage")).toHaveAttribute(
          "data-threshold",
          "warning"
        );
      });
      const compactButton = await screen.findByRole("button", { name: "Compact context" });
      await user.click(compactButton);

      // /compact drops usage back below threshold -> returns to normal and hides Compact CTA
      await waitFor(() => {
        expect(screen.getByLabelText("Context window usage")).toHaveAttribute(
          "data-threshold",
          "normal"
        );
      });
      expect(screen.queryByRole("button", { name: "Compact context" })).not.toBeInTheDocument();
    } finally {
      db.close();
    }
  });

  it("opens the 4-tab Provider Inspector to inspect non-secret status, recycle warm containers, review usage, and update allowlisted settings", async () => {
    globalThis.indexedDB = createPersistentFakeIndexedDb();
    resetCursorStoreForTests();

    const reposRoot = createWorkspaceRepos(["alpha"]);
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-web-agy-"));
    const contextRoot = fs.mkdtempSync(path.join(os.tmpdir(), "relay-web-ctx-"));
    const uploadedDocsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "relay-web-docs-"));
    tempDirs.push(configDir, contextRoot, uploadedDocsRoot);
    fs.mkdirSync(path.join(configDir, "antigravity-cli"), { recursive: true });
    fs.writeFileSync(
      path.join(configDir, "antigravity-cli", "antigravity-oauth-token"),
      "SECRET_WEB_TEST_TOKEN_NEVER_EXPOSED",
      "utf8"
    );
    fs.writeFileSync(
      path.join(configDir, "google_accounts.json"),
      JSON.stringify({ active: "owner@example.com" }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(configDir, "antigravity-cli", "settings.json"),
      JSON.stringify({ agentMode: "plan" }),
      "utf8"
    );

    const db = createDatabase(":memory:");
    const baseRuntime = createFakeAcpRuntime();
    const warmEntries = [
      {
        sessionId: "sess_warm_1",
        providerId: "agy",
        busy: false,
        turnCount: 2,
        lastUsedSeq: 5,
        createdAt: "2026-11-26T00:00:00.000Z",
        lastUsedAt: new Date(Date.now() - 8_000).toISOString()
      },
      {
        sessionId: "sess_warm_2",
        providerId: "agy",
        busy: false,
        turnCount: 1,
        lastUsedSeq: 2,
        createdAt: "2026-11-26T00:02:00.000Z",
        lastUsedAt: new Date(Date.now() - 3_000).toISOString()
      }
    ];

    const runtime: AgentRuntime = {
      runTurn: (input) => baseRuntime.runTurn(input),
      getPoolSnapshot: () => warmEntries.map((entry) => ({ ...entry })),
      invalidateSession: async (sessionId) => {
        const idx = warmEntries.findIndex((entry) => entry.sessionId === sessionId);
        if (idx !== -1) {
          warmEntries.splice(idx, 1);
        }
      },
      invalidateByProvider: async (providerId) => {
        let count = 0;
        for (let i = warmEntries.length - 1; i >= 0; i -= 1) {
          if (warmEntries[i]!.providerId === providerId) {
            warmEntries.splice(i, 1);
            count += 1;
          }
        }
        return count;
      }
    };

    const config: ServerConfig = {
      ...createTestConfig(reposRoot),
      sandbox: {
        ...loadSandboxConfig({}),
        agyConfigDir: configDir,
        contextRoot,
        uploadedDocsRoot
      }
    };
    const registry = createDefaultProviderRegistry();
    const control = createProviderControl({
      config,
      providerRegistry: registry,
      runtime,
      db,
      proxyProbe: async (proxyUrl) => ({
        proxyUrl,
        healthy: true,
        latencyMs: 4,
        error: null
      }),
      imageInspector: async (_dockerBin, image) => ({
        image,
        available: true,
        imageId: "sha256:webtest",
        createdAt: "2026-11-26T00:00:00Z",
        error: null
      })
    });

    const app = createRelayApp({
      config,
      db,
      providerRegistry: registry,
      providerControl: control,
      runtime
    });
    attachAppFetch(app);

    try {
      const user = userEvent.setup();
      render(<App />);

      await user.click(await screen.findByRole("button", { name: "New conversation" }));
      expect(await screen.findByRole("option", { name: "Gemini 4 Neon" })).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: /new session/i }));
      await user.type(screen.getByLabelText(/prompt/i), "Run baseline turn");
      await user.click(screen.getByRole("button", { name: /^send$/i }));
      expect(await screen.findByText(/tok · \d+ms · end_turn/)).toBeInTheDocument();

      // Open Provider Inspector
      await user.click(screen.getByRole("button", { name: /^provider$/i }));
      const dialog = await screen.findByRole("dialog", { name: "Provider Inspector" });

      // Overview tab
      expect(await within(dialog).findByText("owner@example.com")).toBeInTheDocument();
      expect(within(dialog).getByText("Healthy (4ms)")).toBeInTheDocument();
      expect(
        within(dialog).getByText("antigravity-cli/antigravity-oauth-token")
      ).toBeInTheDocument();
      expect(dialog.textContent).not.toContain("SECRET_WEB_TEST_TOKEN_NEVER_EXPOSED");

      // Warm Pool tab: recycle 1 then all
      await user.click(within(dialog).getByRole("tab", { name: "Warm Pool" }));
      expect(await within(dialog).findByText(/Warm Pool: 2 \/ 4 active/)).toBeInTheDocument();
      const recycleButtons = within(dialog).getAllByRole("button", { name: /^recycle$/i });
      await user.click(recycleButtons[0]!);
      expect(await within(dialog).findByText(/Warm Pool: 1 \/ 4 active/)).toBeInTheDocument();
      await user.click(within(dialog).getByRole("button", { name: /recycle all/i }));
      expect(await within(dialog).findByText(/Warm Pool: 0 \/ 4 active/)).toBeInTheDocument();

      // Usage tab
      await user.click(within(dialog).getByRole("tab", { name: "Usage" }));
      expect(await within(dialog).findByText(/Turn #1/i)).toBeInTheDocument();

      // Settings tab
      await user.click(within(dialog).getByRole("tab", { name: "Settings" }));
      const modeSelect = await within(dialog).findByLabelText("Default Agent Mode");
      expect(modeSelect).toHaveValue("plan");
      await user.selectOptions(modeSelect, "auto");
      await user.click(within(dialog).getByRole("button", { name: /save settings/i }));

      expect(await within(dialog).findByText(/Settings saved cleanly/i)).toBeInTheDocument();
      const updatedDisk = JSON.parse(
        fs.readFileSync(path.join(configDir, "antigravity-cli", "settings.json"), "utf8")
      ) as Record<string, unknown>;
      expect(updatedDisk.agentMode).toBe("auto");
    } finally {
      db.close();
    }
  });
});

describe("reload during a running turn (plan 24)", () => {
  it("shows the reply text the turn has written so far", async () => {
    globalThis.indexedDB = createPersistentFakeIndexedDb();
    const reposRoot = createWorkspaceRepos(["alpha"]);
    const db = createDatabase(":memory:");
    const app = createRelayApp({ config: createTestConfig(reposRoot), db });
    attachAppFetch(app);
    try {
      const user = userEvent.setup();
      const firstMount = render(<App />);
      await user.click(await screen.findByRole("button", { name: "New conversation" }));
      await waitFor(() => {
        expect(screen.getByRole("option", { name: "alpha" })).toBeInTheDocument();
      });
      await user.type(screen.getByLabelText(/session title/i), "Reload mid-turn");
      await user.click(screen.getByRole("button", { name: /new session/i }));
      await user.type(await screen.findByLabelText(/prompt/i), "[[SLOW_STREAM]");
      await user.click(screen.getByRole("button", { name: /^send$/i }));
      expect(await screen.findByText(/chunk-3 /)).toBeInTheDocument();

      // Reload while the turn is still running. A big session loads slowly, so live events
      // from the running turn reach the page before the session itself.
      firstMount.unmount();
      resetCursorStoreForTests();
      vi.restoreAllMocks();
      const appFetch = attachAppFetch(app).getMockImplementation()!;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const response = await appFetch(input, init);
        if (/\/api\/sessions\/[^/?]+(\?|$)/.test(url) && (init?.method ?? "GET") === "GET") {
          // The server has taken its snapshot; the response arrives late.
          await new Promise((resolve) => setTimeout(resolve, 400));
        }
        return response;
      });
      render(<App />);
      expect(await screen.findByRole("button", { name: /^cancel$/i })).toBeInTheDocument();
      // The text from before the reload is back, and new chunks keep appending after it,
      // each once and in order.
      const reply = await screen.findByText(/chunk-1 chunk-2 chunk-3 /);
      await waitFor(() => expect(reply.textContent).toMatch(/chunk-12 /), { timeout: 3000 });
      const numbers = [...(reply.textContent ?? "").matchAll(/chunk-(\d+)/g)].map((match) => Number(match[1]));
      expect(numbers).toEqual(numbers.map((_, index) => index + 1));
    } finally {
      db.close();
    }
  });
});

describe("Header status unification and pinned header actions", () => {
  it("shows Relay OK · Stream reconnecting in top-left header without duplicating in chat header, and returns to Connected on : connected", async () => {
    const reposRoot = createWorkspaceRepos(["alpha"]);
    const db = createDatabase(":memory:");
    const app = createRelayApp({ config: createTestConfig(reposRoot), db });
    const encoder = new TextEncoder();

    const createRes = await app.request("/api/sessions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Tailscale-User-Login": "owner@example.com"
      },
      body: JSON.stringify({ repoName: "alpha", title: "Header Polish Session" })
    });
    expect(createRes.status).toBe(201);
    const { session } = (await createRes.json()) as { session: { id: string } };
    db.addMessage({ sessionId: session.id, role: "user", content: "Ping" });
    db.addMessage({ sessionId: session.id, role: "assistant", content: "Pong" });

    let eventsAttempt = 0;
    let reconnectStreamController: ReadableStreamDefaultController<Uint8Array> | null = null;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes(`/api/sessions/${session.id}/events`)) {
        eventsAttempt += 1;
        if (eventsAttempt === 1) {
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(encoder.encode(": connected\n\n"));
                controller.error(new Error("Transient stream drop"));
              }
            }),
            { status: 200, headers: { "Content-Type": "text/event-stream" } }
          );
        }
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              reconnectStreamController = controller;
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

      const sessionBtn = await screen.findByRole("button", { name: /Header Polish Session/i });
      await user.click(sessionBtn);

      // Verify pinned right-hand header actions inside a non-wrapping outer chat header.
      const pinnedActions = await screen.findByTestId("chat-header-pinned-actions");
      expect(pinnedActions.className).toContain("shrink-0");
      expect(within(pinnedActions).getByRole("button", { name: "Notifications" })).toBeInTheDocument();
      expect(within(pinnedActions).getByRole("button", { name: "New conversation" })).toBeInTheDocument();
      const outerChatHeader = pinnedActions.parentElement;
      expect(outerChatHeader).not.toBeNull();
      expect(outerChatHeader!.className).toContain("flex");
      expect(outerChatHeader!.className).not.toContain("flex-wrap");

      // Transient SSE drop shows unified status in top-left header with no duplicate chat-header pill.
      const reconnectingBadge = await screen.findByText(/Relay OK · Stream reconnecting/);
      expect(reconnectingBadge).toBeInTheDocument();
      expect(screen.queryByText(/^Reconnecting/)).not.toBeInTheDocument();

      // When reconnect emits `: connected\n\n` (no data events), top-left returns to Connected.
      await waitFor(() => {
        expect(reconnectStreamController).not.toBeNull();
      });
      reconnectStreamController!.enqueue(encoder.encode(": connected\n\n"));

      await waitFor(() => {
        expect(screen.getByText("Connected")).toBeInTheDocument();
        expect(screen.queryByText(/Relay OK · Stream reconnecting/)).not.toBeInTheDocument();
      });
    } finally {
      db.close();
    }
  });

  it("keeps the top header bar non-wrapping with shrink-0 controls and compact Refresh button", async () => {
    const { db, spy } = wireAppFetch("owner@example.com");
    try {
      const user = userEvent.setup();
      render(<App />);

      expect(await screen.findByText("Connected")).toBeInTheDocument();

      const headerBar = screen.getByTestId("app-header-bar");
      expect(headerBar.className).toContain("flex-nowrap");
      expect(headerBar.className).not.toContain("flex-wrap");

      const nav = screen.getByRole("navigation", { name: "App sections" });
      expect(nav.className).toContain("shrink-0");

      const refreshBtn = screen.getByRole("button", { name: "Refresh" });
      expect(refreshBtn.parentElement).not.toBeNull();
      expect(refreshBtn.parentElement!.className).toContain("shrink-0");
      expect(refreshBtn.className).toContain("min-h-8");
      expect(refreshBtn.className).toContain("min-w-8");
      expect(refreshBtn.className).not.toContain("min-h-10");
      expect(refreshBtn.className).not.toContain("min-w-10");

      await user.click(refreshBtn);
      await waitFor(() => {
        const healthCalls = spy.mock.calls.filter(([input]) =>
          String(input).includes("/api/health")
        );
        expect(healthCalls).toHaveLength(2);
      });
    } finally {
      db.close();
    }
  });

  it("hides read-mode auto-hide toolbars when opening the sidebar and stacks them below the mobile drawer", async () => {
    window.localStorage?.clear();
    const { db, app } = wireAppFetch("owner@example.com");
    const createRes = await app.request("/api/sessions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Tailscale-User-Login": "owner@example.com"
      },
      body: JSON.stringify({ repoName: "alpha", title: "Sidebar Read Mode Session" })
    });
    expect(createRes.status).toBe(201);
    const { session } = (await createRes.json()) as { session: { id: string } };
    db.addMessage({ sessionId: session.id, role: "user", content: "Hello" });
    db.addMessage({ sessionId: session.id, role: "assistant", content: "World" });

    try {
      const user = userEvent.setup();
      render(<App />);

      const sessionBtn = await screen.findByRole("button", { name: /Sidebar Read Mode Session/i });
      await user.click(sessionBtn);

      await user.click(await screen.findByRole("button", { name: "Read mode" }));

      const appHeader = screen.getByTestId("app-header-bar").closest("header");
      expect(appHeader).not.toBeNull();
      await waitFor(() => {
        expect(appHeader!.className).toContain("z-[35]");
      });
      expect(appHeader!.className).not.toContain("z-50");

      const chatHeader = screen.getByTestId("chat-header");
      expect(chatHeader.className).toContain("z-[32]");
      expect(appHeader).not.toHaveAttribute("aria-hidden", "true");
      expect(chatHeader).not.toHaveAttribute("aria-hidden", "true");

      await user.click(screen.getByRole("button", { name: "Toggle sidebar" }));

      await waitFor(() => {
        expect(appHeader).toHaveAttribute("aria-hidden", "true");
        expect(chatHeader).toHaveAttribute("aria-hidden", "true");
      });

      const handle = screen.getByRole("button", { name: "Show toolbar" });
      expect(handle).toHaveAttribute("data-chrome-handle");
      expect(handle.className).toContain("z-[35]");
      expect(handle.className).not.toContain("z-[60]");

      expect(screen.getByLabelText("Workspace sidebar")).toBeInTheDocument();
      expect(screen.getByTestId("sidebar-drawer").className).toContain("z-[45]");
      expect(screen.getByTestId("sidebar-backdrop").className).toContain("z-40");
    } finally {
      window.localStorage?.clear();
      db.close();
    }
  });
});
