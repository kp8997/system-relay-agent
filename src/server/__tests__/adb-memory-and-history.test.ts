import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRelayAppHandle } from "../app.js";
import type { AgentRuntime, RunTurnInput } from "../acpRuntime.js";
import { AdbClient, classifyQuotaStage, type OracleModuleLike } from "../adb/client.js";
import { bootstrapAdbSchema, type OracleConnectionLike } from "../adb/ddl.js";
import {
  applyAuthorityAndDiversity,
  authorityBoostForTier,
  computeContentSha256,
  lexicalCosineSimilarity,
  normalizeForHash
} from "../adb/dedup.js";
import { MemoryHistoryStore, truncateDetailJson, truncateUtf8 } from "../adb/historyStore.js";
import { MemoryMemoryIndex, OracleMemoryIndex } from "../adb/memoryIndex.js";
import { loadAdbConfig, loadSandboxConfig, type ServerConfig } from "../config.js";
import { createDatabase, type RelayDatabase } from "../db.js";
import { parsePrd, serializePrd } from "../prdTasks.js";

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

const authHeaders = {
  "Tailscale-User-Login": "owner@example.com"
};

function makeConfig(root: string, adbBackend: "off" | "memory" = "memory"): ServerConfig {
  const reposRoot = path.join(root, "repos");
  const uploadedDocsRoot = path.join(root, "uploaded_documents");
  const attachRoot = path.join(root, "attachments");
  fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });
  fs.mkdirSync(uploadedDocsRoot, { recursive: true });
  fs.mkdirSync(attachRoot, { recursive: true });
  const contextRoot = path.join(root, "context");
  fs.mkdirSync(contextRoot, { recursive: true });
  // Brain notes live in a git repo under uploadedDocsRoot. It must be this test's own folder:
  // the default (./workspace/uploaded_documents) is shared by parallel test files, which then
  // collide on its .git/index.lock.
  return {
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
}

describe("ADB deduplication, authority ranking & diversity (Plan 32)", () => {
  it("normalizes whitespace consistently and scores tier 3 brain notes above session messages", () => {
    expect(normalizeForHash("hello \r\n\t world   ")).toBe("hello world");
    expect(computeContentSha256("a   b\nc")).toBe(computeContentSha256("a b c"));
    expect(authorityBoostForTier(3)).toBeGreaterThan(authorityBoostForTier(2));
    expect(authorityBoostForTier(2)).toBeGreaterThan(authorityBoostForTier(1));
    expect(lexicalCosineSimilarity("oracle vector thin mode", "oracle vector thin mode")).toBeCloseTo(1, 5);
    expect(lexicalCosineSimilarity("oracle vector", "apples oranges")).toBe(0);

    const ranked = applyAuthorityAndDiversity(
      [
        {
          id: "msg:1",
          sourceKind: "session_message",
          authorityTier: 1,
          status: "active",
          sourceGroupKey: "session:s1",
          repoName: "alpha",
          sessionId: "s1",
          messageId: "m1",
          filePath: null,
          title: "Chat mention",
          snippet: "Oracle thin mode avoids thick client native libraries",
          score: 0.9,
          createdAt: "2026-12-03T00:00:00Z",
          updatedAt: "2026-12-03T00:00:00Z"
        },
        {
          id: "brain:1",
          sourceKind: "brain_note",
          authorityTier: 3,
          status: "active",
          sourceGroupKey: "brain:b1",
          repoName: "alpha",
          sessionId: null,
          messageId: null,
          filePath: "notes/brain/thin-mode.md",
          title: "Use oracledb thin mode",
          snippet: "Oracle thin mode avoids thick client native libraries",
          score: 0.9,
          brainKind: "decision",
          createdAt: "2026-12-03T00:00:00Z",
          updatedAt: "2026-12-03T01:00:00Z"
        }
      ],
      { limit: 10, maxPerSourceGroup: 2, nearDupThreshold: 0.9 }
    );

    expect(ranked).toHaveLength(1);
    expect(ranked[0]!.id).toBe("brain:1");
  });

  it("merges exact duplicate SHA-256 items into also_in and traverses graph edges safely", async () => {
    const index = new MemoryMemoryIndex();
    const sharedText = "Always run pnpm typecheck before building Docker images";
    const sha = computeContentSha256(sharedText);
    const now = "2026-12-03T05:00:00.000Z";

    const res = await index.upsertItems(
      [
        {
          id: "brain:doc1",
          sourceKind: "brain_note",
          authorityTier: 3,
          status: "active",
          sourceGroupKey: "brain:doc1",
          repoName: "alpha",
          sessionId: null,
          messageId: null,
          filePath: "notes/brain/build-rule.md",
          title: "Build Rule",
          content: sharedText,
          contentSha256: sha,
          metadata: { brainId: "brain_1", kind: "pattern", repos: ["alpha"], tags: ["ci"] },
          createdAt: now,
          updatedAt: now
        },
        {
          id: "msg:m1",
          sourceKind: "session_message",
          authorityTier: 1,
          status: "active",
          sourceGroupKey: "brain:doc1",
          repoName: "alpha",
          sessionId: "s1",
          messageId: "m1",
          filePath: null,
          title: "Session Turn",
          content: sharedText,
          contentSha256: sha,
          metadata: {},
          createdAt: now,
          updatedAt: now
        },
        {
          id: "brain:doc2",
          sourceKind: "brain_note",
          authorityTier: 3,
          status: "active",
          sourceGroupKey: "brain:doc2",
          repoName: "alpha",
          sessionId: null,
          messageId: null,
          filePath: "notes/brain/docker-ci.md",
          title: "Docker CI Pipeline",
          content: "Multi-stage build for relay sandbox containers",
          contentSha256: computeContentSha256("Multi-stage build"),
          metadata: { brainId: "brain_2", kind: "decision", repos: ["alpha"], tags: ["docker"] },
          createdAt: now,
          updatedAt: now
        }
      ],
      [
        { id: "e1", srcId: "brain:doc2", dstId: "brain:doc1", relType: "DERIVED_FROM", createdAt: now },
        { id: "e2", srcId: "brain:doc1", dstId: "brain:doc2", relType: "LINKS_TO", createdAt: now }
      ]
    );

    expect(res.deduped).toBeGreaterThanOrEqual(1);
    const searchRes = await index.search({
      query: "pnpm typecheck docker",
      scope: "all",
      repoName: "alpha",
      limit: 10
    });
    expect(searchRes.hits[0]!.id).toBe("brain:doc1");
    expect(searchRes.hits[0]!.alsoIn?.some((ref) => ref.id === "msg:m1")).toBe(true);

    const related = await index.getRelated("brain:doc2", { includeSuperseded: false, limit: 10 });
    expect(related.related.some((r) => r.item.id === "brain:doc1" && r.relation === "DERIVED_FROM")).toBe(true);
  });
});

describe("AdbClient circuit breaker & quota stages", () => {
  it("classifies 20 GiB free-tier quota stages accurately and opens circuit breaker on failures", async () => {
    const cfg = loadAdbConfig({ ADB_BACKEND: "oracle", ADB_USER: "u", ADB_PASSWORD: "p", ADB_CONNECT_STRING: "c" });
    const GiB = 1024 ** 3;
    expect(classifyQuotaStage(null, cfg)).toBe("ok");
    expect(classifyQuotaStage(11 * GiB, cfg)).toBe("ok");
    expect(classifyQuotaStage(12 * GiB, cfg)).toBe("warn");
    expect(classifyQuotaStage(16 * GiB, cfg)).toBe("prune");
    expect(classifyQuotaStage(18 * GiB, cfg)).toBe("pause_index");
    expect(classifyQuotaStage(19 * GiB, cfg)).toBe("hard_stop");

    let nowMs = 1_000_000;
    const client = new AdbClient({
      config: loadAdbConfig({ ADB_BACKEND: "memory" }),
      failureThreshold: 2,
      cooldownMs: 30_000,
      now: () => nowMs
    });
    expect(client.state).toBe("ok");
    client.recordFailure(new Error("ECONNRESET"));
    expect(client.state).toBe("degraded");
    client.recordFailure(new Error("ORA-12541: TNS:no listener"));
    expect(client.state).toBe("stopped");

    // Advance past cooldown & recover
    nowMs += 31_000;
    const health = await client.healthCheck();
    expect(health.state).toBe("ok");
  });
});

describe("MemoryHistoryStore daily rollups & audit queries", () => {
  it("aggregates usage daily by provider/model and filters durable audit history", async () => {
    const store = new MemoryHistoryStore();
    await store.exportBatch({
      turnUsage: [
        {
          id: "u1",
          sessionId: "s1",
          messageId: "m1",
          providerId: "claude",
          modelId: "claude-sonnet-4",
          inputTokens: 100,
          cachedReadTokens: 20,
          cachedWriteTokens: 0,
          thoughtTokens: 10,
          outputTokens: 50,
          totalTokens: 180,
          durationMs: 1200,
          stopReason: "end_turn",
          createdAt: new Date().toISOString()
        }
      ],
      approvals: [
        {
          id: "ap1",
          sessionId: "s1",
          repoName: "alpha",
          toolName: "relay_broker",
          tier: 2,
          title: "Save Brain note",
          status: "approved",
          decision: "approve",
          detailJson: "{}",
          createdAt: new Date().toISOString(),
          resolvedAt: new Date().toISOString()
        }
      ],
      gitActions: [
        {
          id: "ga1",
          repoName: "alpha",
          branch: "main",
          sessionId: "s1",
          action: "commit",
          outcome: "ok",
          detailJson: '{"branch":"main"}',
          url: null,
          createdAt: new Date().toISOString()
        }
      ],
      brokerAudits: []
    });

    const usage = await store.getUsageHistory(30);
    expect(usage.totals.turns).toBe(1);
    expect(usage.totals.totalTokens).toBe(180);
    expect(usage.rows[0]!.providerId).toBe("claude");

    const auditAll = await store.getAuditHistory({ source: "all", limit: 20 });
    expect(auditAll.items).toHaveLength(2);
    const gitOnly = await store.getAuditHistory({ source: "git_action", repoName: "alpha", limit: 20 });
    expect(gitOnly.items).toHaveLength(1);
    expect(gitOnly.items[0]!.action).toBe("git:commit (main)");
  });
});

describe("Plan 32 HTTP API, FTS fallback, supersede workflow & autoBrief injection", () => {
  it("falls back to SQLite FTS5 when ADB_BACKEND=off while managing Git Brain notes cleanly", async () => {
    const root = makeTempDir("relay-adb-off-");
    const db = createDatabase(":memory:");
    dbs.push(db);
    const handle = createRelayAppHandle({ config: makeConfig(root, "off"), db });
    try {
      const statusRes = await handle.app.request("/api/adb/status", { headers: authHeaders });
      expect(statusRes.status).toBe(200);
      const statusBody = (await statusRes.json()) as { backend: string; state: string };
      expect(statusBody).toMatchObject({ backend: "off", state: "off" });

      const createRes = await handle.app.request("/api/memory/brain", {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "Fallback Test Pattern",
          kind: "pattern",
          repos: ["alpha"],
          tags: ["fts"],
          content: "Full text search works locally via SQLite FTS5 even offline."
        })
      });
      expect(createRes.status).toBe(201);

      const searchRes = await handle.app.request("/api/memory/search?q=SQLite+FTS5", {
        headers: authHeaders
      });
      expect(searchRes.status).toBe(200);
      const searchBody = (await searchRes.json()) as {
        state: string;
        fallback?: string;
        hits: Array<{ title: string }>;
      };
      expect(searchBody.state).toBe("off");
      expect(searchBody.fallback).toBe("sqlite_fts");
      expect(searchBody.hits.some((h) => h.title.includes("Fallback Test Pattern"))).toBe(true);
    } finally {
      handle.dispose();
    }
  });

  it("creates, detects >=85% duplicates, supersedes, redacts secrets, and injects turn-1 autoBrief", async () => {
    const prevSecret = process.env.ADB_PASSWORD;
    process.env.ADB_PASSWORD = "SuperSecretAdbPassword9876";
    const root = makeTempDir("relay-adb-mem-");
    const db = createDatabase(":memory:");
    dbs.push(db);

    const capturedPrompts: string[] = [];
    const mockRuntime: AgentRuntime = {
      async runTurn(input: RunTurnInput) {
        capturedPrompts.push(input.prompt);
        input.onDelta("Done cleanly.");
        return {
          fullText: "Done cleanly.",
          usage: {
            inputTokens: 40,
            outputTokens: 15,
            totalTokens: 55,
            cachedReadTokens: 0,
            cachedWriteTokens: 0,
            thoughtTokens: 0,
            contextUsed: null,
            contextSize: null,
            durationMs: 25,
            stopReason: "end_turn"
          }
        };
      }
    };

    const handle = createRelayAppHandle({
      config: makeConfig(root, "memory"),
      db,
      runtime: mockRuntime
    });
    try {
      // 1. Create a curated Brain note containing a secret env value (must be redacted in index!)
      const createRes = await handle.app.request("/api/memory/brain", {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "Oracle Autonomous AI DB Wallet Setup",
          kind: "decision",
          repos: ["alpha"],
          tags: ["oracle", "wallet"],
          content: "Use thin mode wallet directory; password=SuperSecretAdbPassword9876 must stay redacted."
        })
      });
      expect(createRes.status).toBe(201);
      const createdJson = (await createRes.json()) as { note: { id: string; relativePath: string } };

      // 2. Verify GET /api/memory/brain/:id works by frontmatter ID & redacts indexed item content
      const getNoteRes = await handle.app.request(`/api/memory/brain/${createdJson.note.id}`, {
        headers: authHeaders
      });
      expect(getNoteRes.status).toBe(200);
      const getNoteJson = (await getNoteRes.json()) as { memoryItemId: string };
      const itemRes = await handle.app.request(`/api/memory/items/${createdJson.note.id}`, {
        headers: authHeaders
      });
      expect(itemRes.status).toBe(200);
      const itemJson = (await itemRes.json()) as { item: { id: string; content: string } };
      expect(itemJson.item.id).toBe(getNoteJson.memoryItemId);
      expect(itemJson.item.content).not.toContain("SuperSecretAdbPassword9876");
      expect(itemJson.item.content).toContain("[REDACTED]");

      // 3. Similar endpoint catches >= 85% near-duplicate
      const simRes = await handle.app.request("/api/memory/similar", {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "Oracle Autonomous AI DB Wallet Setup",
          content: "Use thin mode wallet directory; password must stay redacted cleanly."
        })
      });
      expect(simRes.status).toBe(200);
      const simJson = (await simRes.json()) as { matches: Array<{ id: string; score: number }> };
      expect(simJson.matches.length).toBeGreaterThan(0);
      expect(simJson.matches[0]!.score).toBeGreaterThanOrEqual(0.85);

      // 4. Supersede old note -> old marked superseded, new active, related graph resolves cleanly
      const supRes = await handle.app.request(
        `/api/memory/brain/${createdJson.note.id}/supersede`,
        {
          method: "POST",
          headers: { ...authHeaders, "Content-Type": "application/json" },
          body: JSON.stringify({
            title: "Oracle ADB 23ai Thin Mode Setup (Updated)",
            content: "Prefer one-way TLS when mTLS wallet is omitted; configure ADB_CONNECT_STRING."
          })
        }
      );
      expect(supRes.status).toBe(201);
      const supJson = (await supRes.json()) as {
        note: { id: string; status: string; supersedes: string[] };
        superseded: { id: string; status: string };
      };
      expect(supJson.note.status).toBe("active");
      expect(supJson.superseded.status).toBe("superseded");

      const relRes = await handle.app.request(
        `/api/memory/items/${supJson.note.id}/related?includeSuperseded=1`,
        { headers: authHeaders }
      );
      expect(relRes.status).toBe(200);
      const relJson = (await relRes.json()) as {
        related: Array<{ relation: string; item: { title: string } }>;
      };
      expect(relJson.related.some((r) => r.relation === "SUPERSEDES")).toBe(true);

      // 5. PRD auto_brief round-trips without mutating defaults
      const prdContent = serializePrd(
        {
          title: "Wallet check",
          agent: "claude",
          model: null,
          repo: "alpha",
          branch: null,
          context: [],
          labels: [],
          verify: "none",
          autonomy: "ask",
          autoBrief: true
        },
        "Verify Oracle wallet"
      );
      expect(prdContent).toContain("auto_brief: true");
      expect(parsePrd(prdContent).fields.autoBrief).toBe(true);

      // 6. Auto-brief session turn 1 receives [Relevant memory] while DB stores clean prompt
      const sessRes = await handle.app.request("/api/sessions", {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          repoName: "alpha",
          title: "Oracle ADB wallet check",
          autoBrief: true
        })
      });
      expect(sessRes.status).toBe(201);
      const { session } = (await sessRes.json()) as { session: { id: string; autoBrief: boolean } };
      expect(session.autoBrief).toBe(true);

      const sendRes = await handle.app.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Check Oracle ADB wallet setup" })
      });
      expect(sendRes.status).toBe(202);
      await vi.waitFor(() => expect(capturedPrompts.length).toBeGreaterThanOrEqual(1));
      expect(capturedPrompts[0]).toContain("[Relevant memory");
      expect(capturedPrompts[0]).toContain("Oracle ADB 23ai Thin Mode Setup (Updated)");

      // Turn 2 does NOT repeat turn-1 auto-brief
      await vi.waitFor(() =>
        expect(db.listEventsAfter(session.id).some((e) => e.type === "turn_done")).toBe(true)
      );
      const send2 = await handle.app.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Follow up question" })
      });
      expect(send2.status).toBe(202);
      await vi.waitFor(() => expect(capturedPrompts.length).toBe(2));
      expect(capturedPrompts[1]).toBe("Follow up question");

      const detail = db.getSession(session.id);
      expect(detail?.messages[0]!.content).toBe("Check Oracle ADB wallet setup");
    } finally {
      handle.dispose();
      if (prevSecret === undefined) {
        delete process.env.ADB_PASSWORD;
      } else {
        process.env.ADB_PASSWORD = prevSecret;
      }
    }
  });
});

describe("Oracle byte-length limits for history rows", () => {
  it("truncates to UTF-8 bytes, not characters (ORA-12899 on multi-byte titles)", () => {
    const title = `Edit · ${"é".repeat(600)}`;
    expect(title.length).toBeLessThan(700);
    const cut = truncateUtf8(title, 512);
    expect(Buffer.byteLength(cut, "utf8")).toBeLessThanOrEqual(512);
    expect(title.startsWith(cut)).toBe(true);
    expect(truncateUtf8("short", 512)).toBe("short");
  });

  it("keeps detail JSON within 4000 bytes even with multi-byte content", () => {
    const raw = JSON.stringify({ command: "…".repeat(3000) });
    const cut = truncateDetailJson(raw);
    expect(Buffer.byteLength(cut, "utf8")).toBeLessThanOrEqual(4000);
    expect(cut.endsWith("…[truncated]")).toBe(true);
  });
});

/** Fake Oracle connection: records SQL and answers the model lookup from `models`. */
function fakeOracleConnection(models: string[]): OracleConnectionLike & { sql: string[] } {
  const sql: string[] = [];
  return {
    sql,
    async execute<T>(statement: string, binds?: unknown) {
      sql.push(statement);
      if (/FROM user_mining_models/i.test(statement)) {
        const name = (binds as { name?: string } | undefined)?.name ?? "";
        return { rows: [{ N: models.includes(name) ? 1 : 0 } as T] };
      }
      return { rows: [] as T[] };
    },
    async commit() {},
    async close() {}
  };
}

describe("ADB schema bootstrap and model checks", () => {
  it("skips the ONNX load when the model already exists and pins memory_chunks mode", async () => {
    const conn = fakeOracleConnection(["RELAY_EMBED_MODEL"]);
    const result = await bootstrapAdbSchema(conn, {
      embedModel: "RELAY_EMBED_MODEL",
      embedModelUri: "https://example.invalid/model.onnx"
    });
    expect(result).toMatchObject({ indexMode: "chunks", onnxLoaded: true, modelPresent: true });
    expect(conn.sql.some((s) => /LOAD_ONNX_MODEL_CLOUD/.test(s))).toBe(false);
    expect(conn.sql.some((s) => /HYBRID VECTOR INDEX|VECTORIZER/.test(s))).toBe(false);
    expect(conn.sql.some((s) => /CREATE TABLE memory_chunks/.test(s))).toBe(true);
  });

  it("loads the ONNX model from the URI only when it is missing", async () => {
    const conn = fakeOracleConnection([]);
    const result = await bootstrapAdbSchema(conn, {
      embedModel: "RELAY_EMBED_MODEL",
      embedModelUri: "https://example.invalid/model.onnx"
    });
    expect(result.modelPresent).toBe(true);
    expect(conn.sql.filter((s) => /LOAD_ONNX_MODEL_CLOUD/.test(s))).toHaveLength(1);

    const noUri = fakeOracleConnection([]);
    expect((await bootstrapAdbSchema(noUri, { embedModel: "RELAY_EMBED_MODEL" })).modelPresent).toBe(false);
  });

  it("reports degraded with a clear reason when the embedding model is missing", async () => {
    const config = loadAdbConfig({
      ADB_BACKEND: "oracle",
      ADB_USER: "u",
      ADB_PASSWORD: "p",
      ADB_CONNECT_STRING: "c"
    });
    const clientWith = (models: string[]) =>
      new AdbClient({
        config,
        oracleModuleLoader: async (): Promise<OracleModuleLike> => ({
          createPool: async () => ({
            getConnection: async () => fakeOracleConnection(models),
            close: async () => {}
          })
        })
      });

    const missing = await clientWith([]).healthCheck();
    expect(missing.state).toBe("degraded");
    expect(missing.degradedReason).toMatch(/RELAY_EMBED_MODEL is not loaded/);

    const loaded = await clientWith(["RELAY_EMBED_MODEL"]).healthCheck();
    expect(loaded.state).toBe("ok");
    expect(loaded.degradedReason).toBeNull();
  });
});

describe("OracleMemoryIndex upsert binds", () => {
  it("binds long text as CLOB, uses each bind once, and keeps VARCHAR2 values within byte limits", async () => {
    // ORA-03146 while reindexing: thin mode sent long strings as LONG binds, which Oracle
    // rejects in MERGE / INSERT ... SELECT (and :content appeared twice in the MERGE).
    const CLOB = Symbol("DB_TYPE_CLOB");
    const calls: Array<{ sql: string; binds: Record<string, unknown> }> = [];
    const conn: OracleConnectionLike = {
      async execute<T>(sql: string, binds?: unknown) {
        calls.push({ sql, binds: (binds ?? {}) as Record<string, unknown> });
        if (/FROM memory_meta/i.test(sql)) return { rows: [{ VALUE: "chunks" } as T] };
        if (/FROM user_mining_models/i.test(sql)) return { rows: [{ N: 1 } as T] };
        return { rows: [] as T[] };
      },
      async commit() {},
      async close() {}
    };
    const client = new AdbClient({
      config: loadAdbConfig({ ADB_BACKEND: "oracle", ADB_USER: "u", ADB_PASSWORD: "p", ADB_CONNECT_STRING: "c" }),
      oracleModuleLoader: async (): Promise<OracleModuleLike> => ({
        DB_TYPE_CLOB: CLOB,
        createPool: async () => ({ getConnection: async () => conn, close: async () => {} })
      })
    });
    const index = new OracleMemoryIndex(client);
    const longContent = "Long assistant reply. ".repeat(4000);
    await index.upsertItems([
      {
        id: "msg:1",
        sourceKind: "session_message",
        authorityTier: 1,
        status: "active",
        sourceGroupKey: "session:s1",
        repoName: "system-relay-agent",
        sessionId: "s1",
        messageId: "m1",
        filePath: null,
        title: `Phiên làm việc · ${"é".repeat(600)}`,
        content: longContent,
        contentSha256: "sha",
        metadata: { role: "assistant" },
        createdAt: "2026-12-04T00:00:00.000Z",
        updatedAt: "2026-12-04T00:00:00.000Z"
      }
    ]);

    const merge = calls.find((c) => /MERGE INTO memory_items/.test(c.sql))!;
    const placeholders = merge.sql.match(/:[A-Za-z]\w*/g) ?? [];
    expect(new Set(placeholders).size).toBe(placeholders.length);
    expect(merge.binds.content).toEqual({ val: expect.stringContaining("Long assistant reply."), type: CLOB });
    expect(Buffer.byteLength(merge.binds.title as string, "utf8")).toBeLessThanOrEqual(512);

    // Plan 48 D4: a long item is embedded as several overlapping windows (at most 12).
    const chunks = calls.filter((c) => /INSERT INTO memory_chunks/.test(c.sql));
    expect(chunks).toHaveLength(12);
    expect(chunks.map((c) => c.binds.chunkNo)).toEqual([...Array(12).keys()]);
    for (const chunk of chunks) {
      const { val, type } = chunk.binds.content as { val: string; type: symbol };
      expect(type).toBe(CLOB);
      expect(longContent).toContain(val);
      expect(val.length).toBeLessThanOrEqual(1200);
      expect(Buffer.byteLength(chunk.binds.embedInput as string, "utf8")).toBeLessThanOrEqual(4000);
    }
  });
});

/**
 * The bind names node-oracledb (thin) finds in `sql`, using the driver's own parser. Plain regex
 * checks miss cases the driver treats as binds, like GRAPH_TABLE labels written as `(a:item)`.
 */
function driverBindNames(sql: string): string[] {
  const driverRequire = createRequire(require.resolve("oracledb"));
  const { Statement } = driverRequire("./lib/thin/statement.js") as {
    Statement: new () => { _prepare(sql: string): void; bindInfoDict: Map<string, unknown> };
  };
  const statement = new Statement();
  statement._prepare(sql);
  return [...statement.bindInfoDict.keys()].sort();
}

describe("OracleMemoryIndex related items (GRAPH_TABLE)", () => {
  it("passes exactly the binds the driver finds in each statement", async () => {
    // NJS-098 "4 bind placeholders ... but 1 bind values": `MATCH (a:item)-[e:rel]->(b:item)`.
    const mismatches: string[] = [];
    const itemRow = {
      ID: "brain:1",
      SOURCE_KIND: "brain_note",
      AUTHORITY_TIER: 3,
      STATUS: "active",
      SOURCE_GROUP_KEY: "brain:1",
      TITLE: "Circuit Breaker Strategy",
      CONTENT: "Trip after three timeouts.",
      CONTENT_SHA256: "sha",
      METADATA: "{}",
      CREATED_AT: new Date("2026-12-04T00:00:00Z"),
      UPDATED_AT: new Date("2026-12-04T00:00:00Z")
    };
    const conn: OracleConnectionLike = {
      async execute<T>(sql: string, binds?: unknown) {
        const expected = driverBindNames(sql);
        const given = Object.keys((binds ?? {}) as object).map((k) => k.toUpperCase()).sort();
        if (expected.join() !== given.join()) mismatches.push(`[${expected}] vs [${given}]: ${sql.slice(0, 80)}`);
        if (/FROM memory_items\s+WHERE id = :id/.test(sql)) return { rows: [itemRow as T] };
        return { rows: [] as T[] };
      },
      async commit() {},
      async close() {}
    };
    const client = new AdbClient({
      config: loadAdbConfig({ ADB_BACKEND: "oracle", ADB_USER: "u", ADB_PASSWORD: "p", ADB_CONNECT_STRING: "c" }),
      oracleModuleLoader: async (): Promise<OracleModuleLike> => ({
        createPool: async () => ({ getConnection: async () => conn, close: async () => {} })
      })
    });
    const index = new OracleMemoryIndex(client);

    const res = await index.getRelated("brain:1");
    expect(res.state).toBe("ok");
    expect(res.item?.id).toBe("brain:1");
    expect(mismatches).toEqual([]);
  });
});
