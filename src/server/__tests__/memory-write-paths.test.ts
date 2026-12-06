import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryMemoryIndex } from "../adb/memoryIndex.js";
import { createRelayAppHandle } from "../app.js";
import { loadAdbConfig, loadSandboxConfig, type ServerConfig } from "../config.js";
import { createDatabase, type RelayDatabase } from "../db.js";
import { saveLivingNote } from "../notes.js";
import { createBrokerIdentity } from "../relayBroker.js";

/**
 * Memory index side effects of the agent's write paths (approved note edits, Brain note
 * proposals) and the agent's search fallback, compared with the PWA's paths.
 */

const AUTH_HEADERS = { "Tailscale-User-Login": "owner@example.com" };
const BROKER_SECRET = "memory-write-paths-secret";

const tempDirs: string[] = [];
const dbs: RelayDatabase[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeSetup() {
  const root = makeTempDir("relay-memory-writes-");
  const reposRoot = path.join(root, "repos");
  const uploadedDocsRoot = path.join(root, "uploaded_documents");
  fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });
  fs.mkdirSync(uploadedDocsRoot, { recursive: true });
  const config: ServerConfig = {
    host: "127.0.0.1",
    port: 8787,
    dbPath: ":memory:",
    reposRoot,
    auth: {
      allowedTailscaleUser: "owner@example.com",
      isProduction: false,
      devAuthBypass: false,
      devAuthUser: "dev@local"
    },
    runtimeMode: "fake-acp",
    sandbox: {
      ...loadSandboxConfig({}),
      contextRoot: makeTempDir("relay-memory-writes-context-"),
      uploadedDocsRoot
    },
    broker: {
      socketPath: path.join(root, "broker.sock"),
      secret: BROKER_SECRET,
      adminRepos: []
    },
    adb: loadAdbConfig({ ADB_BACKEND: "memory" })
  };
  const db = createDatabase(":memory:");
  dbs.push(db);
  const memoryIndex = new MemoryMemoryIndex();
  return { config, db, memoryIndex, uploadedDocsRoot };
}

async function approveFirstPending(
  handle: ReturnType<typeof createRelayAppHandle>,
  db: RelayDatabase,
  sessionId: string
): Promise<void> {
  let approvalId: string | undefined;
  await vi.waitFor(() => {
    approvalId = db.listPendingApprovals(sessionId)[0]?.id;
    expect(approvalId).toBeDefined();
  });
  const res = await handle.app.request(`/api/sessions/${sessionId}/approvals/${approvalId}`, {
    method: "POST",
    headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
    body: JSON.stringify({ decision: "approve" })
  });
  expect(res.status).toBe(200);
}

describe("memory index on agent write paths", () => {
  it("queues Autonomous DB indexing for an approved agent edit to a living note, like a PWA edit", async () => {
    const { config, db, memoryIndex, uploadedDocsRoot } = makeSetup();
    await saveLivingNote({
      db,
      uploadedDocsRoot,
      notePath: "career-log.md",
      content: "# Career Log\n- Initial entry\n",
      commitMessage: "Seed career log"
    });
    const handle = createRelayAppHandle({ config, db, memoryIndex });
    try {
      const createRes = await handle.app.request("/api/sessions", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({
          repoName: null,
          mode: "plan",
          attachedResources: [{ zone: "uploaded_documents", path: "notes/career-log.md", kind: "file" }]
        })
      });
      expect(createRes.status).toBe(201);
      const { session } = (await createRes.json()) as { session: { id: string } };

      const sendRes = await handle.app.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "[PROPOSE_NOTE_DIFF]" })
      });
      expect(sendRes.status).toBe(202);
      await approveFirstPending(handle, db, session.id);
      await vi.waitFor(() =>
        expect(db.listEventsAfter(session.id).some((e) => e.type === "turn_done")).toBe(true)
      );

      const docId = db.getDocumentByRelativePath("notes/career-log.md")!.document.id;
      await vi.waitFor(async () => {
        const item = await memoryIndex.getItem(`doc:${docId}`);
        expect(item?.content).toContain("Shipped Phase 3 Living Notes");
      });
    } finally {
      handle.dispose();
    }
  });

  it("keeps the DERIVED_FROM edge from an agent-proposed Brain note to its session message", async () => {
    const { config, db, memoryIndex } = makeSetup();
    const handle = createRelayAppHandle({ config, db, memoryIndex });
    try {
      const session = db.createSession({ repoName: "alpha", title: "Flaky upload test" });
      const userMessage = db.addMessage({
        sessionId: session.id,
        role: "user",
        content: "Why does the upload test flake on CI?"
      });
      const token = createBrokerIdentity(BROKER_SECRET).bearerFor(session.id);

      const pending = handle.relayBroker!.handle({
        method: "POST",
        url: "/broker/memory/propose",
        authorization: `Bearer ${token}`,
        body: JSON.stringify({
          title: "Upload test needs a fixed clock",
          kind: "til",
          content: "The upload test flakes because it reads the wall clock; inject a fixed clock."
        })
      });
      await approveFirstPending(handle, db, session.id);
      const res = await pending;
      expect(res.status).toBe(201);
      const saved = res.body as { document: { id: string } };

      const related = await memoryIndex.getRelated(`brain:${saved.document.id}`);
      expect(related.item).not.toBeNull();
      const derived = related.related.find((r) => r.relation === "DERIVED_FROM");
      expect(derived?.item.id).toBe(`msg:${userMessage.id}`);
      expect(derived?.item.sessionId).toBe(session.id);
    } finally {
      handle.dispose();
    }
  });

  it("falls back to SQLite search for relay-ctl memory search when ADB is failing, like the PWA", async () => {
    const { config, db, memoryIndex, uploadedDocsRoot } = makeSetup();
    await saveLivingNote({
      db,
      uploadedDocsRoot,
      notePath: "brain/fixed-clock.md",
      content: "# Fixed clock\nInject a fixed clock into the upload test.\n",
      commitMessage: "Seed brain note"
    });
    const handle = createRelayAppHandle({ config, db, memoryIndex });
    try {
      memoryIndex.setForcedError("ORA-12541: no listener");
      const session = db.createSession({ repoName: null, title: "Context session" });
      const token = createBrokerIdentity(BROKER_SECRET).bearerFor(session.id);

      const pwaRes = await handle.app.request("/api/memory/search?q=clock", { headers: AUTH_HEADERS });
      const pwa = (await pwaRes.json()) as { state: string; fallback?: string; hits: unknown[] };
      expect(pwa).toMatchObject({ state: "degraded", fallback: "sqlite_fts" });
      expect(pwa.hits.length).toBeGreaterThan(0);

      const res = await handle.relayBroker!.handle({
        method: "GET",
        url: "/broker/memory/search?q=clock",
        authorization: `Bearer ${token}`
      });
      expect(res.status).toBe(200);
      const body = res.body as {
        state: string;
        fallback?: string;
        degradedReason?: string;
        hits: Array<{ filePath: string | null }>;
      };
      expect(body).toMatchObject({
        state: "degraded",
        fallback: "sqlite_fts",
        degradedReason: "ORA-12541: no listener"
      });
      expect(body.hits.map((h) => h.filePath)).toContain("notes/brain/fixed-clock.md");
    } finally {
      handle.dispose();
    }
  });
});
