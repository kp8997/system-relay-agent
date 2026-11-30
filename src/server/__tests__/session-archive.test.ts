import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRelayApp } from "../app.js";
import { loadStorageConfig, type ServerConfig } from "../config.js";
import { createDatabase, type RelayDatabase } from "../db.js";
import { createFsObjectStore, type ObjectStore } from "../storage/objectStore.js";
import {
  createArchiveSessionHandler,
  createDockerAgentFilesArchiver,
  createRestoreSessionHandler,
  sessionArchiveKey,
  type AgentFilesArchiver
} from "../storage/sessionArchive.js";
import { createStorageService } from "../storage/storageService.js";
import type { AgentSessionStorage } from "../providers/types.js";
import type { GetSessionResponse } from "../../shared/chat.js";

const tempDirs: string[] = [];
const closers: Array<() => void> = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-archive-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const close of closers.splice(0)) close();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const OLD = "2026-09-01T00:00:00.000Z";
const STORAGE: AgentSessionStorage = { volume: "agent-home", sessionPaths: ["{id}.jsonl"], indexGlob: "*.jsonl", indexSuffix: ".jsonl" };

/** A database file plus a raw connection for setting up timestamps the API doesn't expose. */
function openDb(): { db: RelayDatabase; raw: Database.Database; dir: string } {
  const dir = tempDir();
  const file = path.join(dir, "relay.db");
  const db = createDatabase(file);
  const raw = new Database(file);
  closers.push(() => raw.close(), () => db.close());
  return { db, raw, dir };
}

/** An idle session with a message, two events and an agent session ID. */
function seedIdleSession(db: RelayDatabase, raw: Database.Database, title = "Old work"): string {
  const session = db.createSession({ title });
  db.addMessage({ sessionId: session.id, role: "user", content: "fix the DNS" });
  db.appendEvent({ sessionId: session.id, type: "assistant_delta", payload: { delta: "Looking" } });
  db.appendEvent({ sessionId: session.id, type: "turn_error", payload: { error: "boom" } });
  db.setAgentSessionId(session.id, "agent-123");
  raw.prepare("UPDATE sessions SET updated_at = ? WHERE id = ?").run(OLD, session.id);
  return session.id;
}

/** Agent files kept in memory: what the volume would hold. */
function fakeAgentFiles(): AgentFilesArchiver & { volume: Map<string, string> } {
  const volume = new Map<string, string>([["agent-123", "transcript lines"]]);
  return {
    volume,
    async pack(_storage, id, destination) {
      const content = volume.get(id);
      if (content === undefined) return false;
      fs.writeFileSync(destination, `${id}:${content}`);
      return true;
    },
    async unpack(_storage, source) {
      const [id, content] = fs.readFileSync(source, "utf8").split(":");
      volume.set(id!, content!);
    },
    async remove(_storage, id) {
      volume.delete(id);
    }
  };
}

function service(
  db: RelayDatabase,
  store: ObjectStore,
  agentFiles: AgentFilesArchiver | null,
  isBusy: (sessionId: string) => boolean = () => false
) {
  const deps = { archive: db.sessionArchive, agentStorageFor: () => STORAGE, agentFiles };
  return createStorageService({
    backend: "fs",
    store,
    jobs: db.storageJobs,
    backupHour: 3,
    handlers: {
      archive_session: createArchiveSessionHandler({
        ...deps,
        cutoff: () => new Date("2026-11-01T00:00:00Z"),
        isBusy
      }),
      restore_session: createRestoreSessionHandler(deps)
    }
  });
}

describe("archive candidates", () => {
  it("picks idle sessions with something to archive, never pinned, archived, recent or empty ones", () => {
    const { db, raw } = openDb();
    const idle = seedIdleSession(db, raw);
    const pinned = seedIdleSession(db, raw, "Pinned");
    raw.prepare("UPDATE sessions SET pinned_at = ? WHERE id = ?").run(OLD, pinned);
    const recent = db.createSession({ title: "Recent" }).id;
    db.appendEvent({ sessionId: recent, type: "assistant_delta", payload: { delta: "x" } });
    const empty = db.createSession({ title: "Empty" }).id;
    raw.prepare("UPDATE sessions SET updated_at = ? WHERE id = ?").run(OLD, empty);

    expect(db.sessionArchive.listCandidates("2026-11-01T00:00:00Z")).toEqual([idle]);
  });
});

describe("archive and restore", () => {
  it("moves events and agent files to the bucket, then brings them back intact", async () => {
    const { db, raw, dir } = openDb();
    const sessionId = seedIdleSession(db, raw);
    const store = createFsObjectStore(path.join(dir, "bucket"));
    const agentFiles = fakeAgentFiles();
    const svc = service(db, store, agentFiles);
    const eventsBefore = db.sessionArchive.exportEvents(sessionId);

    svc.enqueue("archive_session", { target: sessionId });
    await svc.kick();

    const archived = db.sessionArchive.info(sessionId)!;
    expect(archived.archivedAt).not.toBeNull();
    expect(archived.archiveKey).toBe(sessionArchiveKey(sessionId));
    expect(archived.updatedAt).toBe(OLD); // archiving isn't activity
    expect(db.sessionArchive.exportEvents(sessionId)).toEqual([]);
    expect(agentFiles.volume.has("agent-123")).toBe(false);
    expect(await store.head(sessionArchiveKey(sessionId))).not.toBeNull();
    // The chat text stays local.
    expect(db.getSession(sessionId)?.messages.map((m) => m.content)).toEqual(["fix the DNS"]);

    const job = await svc.restoreSession(sessionId, 5000);
    expect(job?.state).toBe("done");
    expect(db.sessionArchive.info(sessionId)?.archivedAt).toBeNull();
    expect(db.sessionArchive.exportEvents(sessionId)).toEqual(eventsBefore);
    expect(agentFiles.volume.get("agent-123")).toBe("transcript lines");
    expect(db.getAgentSessionId(sessionId)).toBe("agent-123");
    // Restored sessions are local again; the stale archive is removed.
    expect(await store.head(sessionArchiveKey(sessionId))).toBeNull();
  });

  it("keeps everything local when the session gets a message while the archive uploads", async () => {
    const { db, raw, dir } = openDb();
    const sessionId = seedIdleSession(db, raw);
    const store = createFsObjectStore(path.join(dir, "bucket"));
    const agentFiles = fakeAgentFiles();
    const pack = agentFiles.pack.bind(agentFiles);
    agentFiles.pack = async (...args) => {
      raw.prepare("UPDATE sessions SET updated_at = ? WHERE id = ?").run(new Date().toISOString(), sessionId);
      return pack(...args);
    };
    const svc = service(db, store, agentFiles);

    svc.enqueue("archive_session", { target: sessionId });
    await svc.kick();

    expect(db.sessionArchive.info(sessionId)?.archivedAt).toBeNull();
    expect(db.sessionArchive.exportEvents(sessionId)).toHaveLength(2);
    expect(agentFiles.volume.has("agent-123")).toBe(true);
    expect(await store.head(sessionArchiveKey(sessionId))).toBeNull();
    expect(db.storageJobs.lastDone("archive_session")?.result).toEqual({ skipped: "active again" });
  });

  it("skips busy and pinned sessions", async () => {
    const { db, raw, dir } = openDb();
    const busy = seedIdleSession(db, raw);
    const pinned = seedIdleSession(db, raw, "Pinned");
    raw.prepare("UPDATE sessions SET pinned_at = ? WHERE id = ?").run(OLD, pinned);
    const svc = service(db, createFsObjectStore(path.join(dir, "bucket")), fakeAgentFiles(), (id) => id === busy);

    svc.enqueue("archive_session", { target: busy });
    svc.enqueue("archive_session", { target: pinned });
    await svc.kick();

    expect(db.sessionArchive.info(busy)?.archivedAt).toBeNull();
    expect(db.sessionArchive.info(pinned)?.archivedAt).toBeNull();
  });

  it("unblocks a session whose archive object has gone missing", async () => {
    const { db, raw, dir } = openDb();
    const sessionId = seedIdleSession(db, raw);
    const store = createFsObjectStore(path.join(dir, "bucket"));
    const svc = service(db, store, fakeAgentFiles());
    svc.enqueue("archive_session", { target: sessionId });
    await svc.kick();
    await store.delete(sessionArchiveKey(sessionId));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const job = await svc.restoreSession(sessionId, 5000);
    warn.mockRestore();
    expect(job?.result).toMatchObject({ missing: true });
    expect(db.sessionArchive.info(sessionId)?.archivedAt).toBeNull();
    expect(db.getSession(sessionId)?.messages).toHaveLength(1);
  });
});

describe("docker agent files archiver", () => {
  it("packs read-only, reports no files, and unpacks from stdin", async () => {
    const dir = tempDir();
    const docker = path.join(dir, "docker");
    const log = path.join(dir, "log");
    // Fake docker: logs its args; "exit 3" when asked for a missing id; echoes stdin when unpacking.
    fs.writeFileSync(
      docker,
      `#!/bin/sh\necho "$@" >> "${log}"\ncase "$*" in *missing*) exit 3;; *"tar -xzf -"*) cat > "${dir}/unpacked";; *) printf 'packed';; esac\n`,
      { mode: 0o755 }
    );
    const archiver = createDockerAgentFilesArchiver({
      dockerBin: docker,
      image: "sandbox:latest",
      uid: 1001,
      gid: 1001,
      remove: async () => undefined
    });
    const storage = { ...STORAGE, sessionPaths: ["projects/*/{id}.jsonl", "projects/*/{id}"] };

    const out = path.join(dir, "agent.tar.gz");
    expect(await archiver.pack(storage, "abc-123", out)).toBe(true);
    expect(fs.readFileSync(out, "utf8")).toBe("packed");
    expect(await archiver.pack(storage, "missing", path.join(dir, "none.tar.gz"))).toBe(false);
    await expect(archiver.pack(storage, "bad id; rm -rf /", out)).rejects.toThrow(/unsafe/);

    fs.writeFileSync(path.join(dir, "in.tar.gz"), "archive-bytes");
    await archiver.unpack(storage, path.join(dir, "in.tar.gz"));
    expect(fs.readFileSync(path.join(dir, "unpacked"), "utf8")).toBe("archive-bytes");

    const calls = fs.readFileSync(log, "utf8").trim().split("\n");
    expect(calls[0]).toContain("-v agent-home:/h:ro");
    expect(calls[0]).toContain("--network none");
    expect(calls[0]).toContain("projects/*/abc-123.jsonl projects/*/abc-123");
    expect(calls.at(-1)).toContain("-i --network none");
    expect(calls.at(-1)).toContain("-v agent-home:/h ");
  });
});

describe("opening an archived session", () => {
  const auth = { "Tailscale-User-Login": "owner@example.com" };
  const baseConfig = {
    host: "127.0.0.1",
    port: 8787,
    dbPath: ":memory:",
    reposRoot: "./workspace/repos",
    auth: { allowedTailscaleUser: "owner@example.com", isProduction: false, devAuthBypass: false, devAuthUser: "dev@local" },
    runtimeMode: "fake-acp"
  } as ServerConfig;

  it("restores it before returning it, so its tool history is back", async () => {
    const { db, raw, dir } = openDb();
    const sessionId = seedIdleSession(db, raw);
    const store = createFsObjectStore(path.join(dir, "bucket"));
    const agentFiles = fakeAgentFiles();
    // The app's own worker archives the idle session at start (catch-up nightly run).
    createRelayApp({
      config: { ...baseConfig, storage: { ...loadStorageConfig({}), backend: "fs" } },
      db,
      objectStore: store,
      agentFilesArchiver: agentFiles
    });
    await vi.waitFor(() => expect(db.sessionArchive.info(sessionId)?.archivedAt).not.toBeNull(), { timeout: 5000 });
    // Simulate a later relay start where nothing else is queued.
    const app = createRelayApp({ config: { ...baseConfig, storage: { ...loadStorageConfig({}), backend: "fs" } }, db, objectStore: store, agentFilesArchiver: agentFiles });

    const response = await app.request(`/api/sessions/${sessionId}`, { headers: auth });
    expect(response.status).toBe(200);
    const detail = (await response.json()) as GetSessionResponse;
    expect(detail.archived).toBeUndefined();
    // The seeded turn failed after writing "Looking": its partial reply is rebuilt from events.
    expect(detail.messages.map((m) => m.content)).toEqual(["fix the DNS", "Looking"]);
    expect(detail.latestEventId).toBeGreaterThan(0);
    expect(db.sessionArchive.exportEvents(sessionId)).toHaveLength(2);
    expect(agentFiles.volume.get("agent-123")).toBe("transcript lines");
  });

  it("shows the chat but refuses new messages when backups are off and the session is archived", async () => {
    const { db, raw } = openDb();
    const sessionId = seedIdleSession(db, raw);
    raw.prepare("UPDATE sessions SET archived_at = ?, archive_key = ? WHERE id = ?").run(OLD, sessionArchiveKey(sessionId), sessionId);
    const app = createRelayApp({ config: baseConfig, db, objectStore: null });

    const detail = (await (await app.request(`/api/sessions/${sessionId}`, { headers: auth })).json()) as GetSessionResponse;
    expect(detail.archived?.error).toMatch(/Backups are off/);
    expect(detail.messages.map((m) => [m.content, m.interrupted ?? null])).toEqual([
      ["fix the DNS", null],
      ["Looking", "error"]
    ]);

    const send = await app.request(`/api/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ content: "hello again" })
    });
    expect(send.status).toBe(409);
  });
});
