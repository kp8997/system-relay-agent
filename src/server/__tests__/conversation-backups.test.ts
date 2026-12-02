import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDatabase, type RelayDatabase } from "../db.js";
import type { AgentSessionStorage } from "../providers/types.js";
import {
  conversationKey,
  createConversationBackupHandler,
  fingerprintAgentSessions,
  type ConversationSource
} from "../storage/conversationBackups.js";
import { createFsObjectStore } from "../storage/objectStore.js";
import type { AgentFilesArchiver } from "../storage/sessionArchive.js";
import { createStorageService } from "../storage/storageService.js";

const dirs: string[] = [];
const dbs: RelayDatabase[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const tempDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-conv-"));
  dirs.push(dir);
  return dir;
};

const agy: AgentSessionStorage = {
  volume: "system-relay-gemini-oauth",
  sessionPaths: ["antigravity-cli/conversations/{id}.db", "antigravity-cli/conversations/{id}.db-*", "antigravity-cli/brain/{id}"],
  indexGlob: "antigravity-cli/conversations/*.db",
  indexSuffix: ".db"
};

/**
 * A fake agent volume: each agent session has files with a modified time and size. The fake
 * runner answers the fingerprint script the way GNU find does.
 */
function fakeVolume() {
  const files = new Map<string, Array<{ mtime: number; size: number }>>();
  const packed: string[] = [];
  const runner = async (_volume: string, script: string) =>
    [...files]
      .filter(([id]) => script.includes(`'${id} %T@ %s\\n'`))
      .flatMap(([id, list]) => list.map((file) => `${id} ${file.mtime}.5 ${file.size}`))
      .join("\n");
  const agentFiles: AgentFilesArchiver = {
    async pack(_storage, id, destination) {
      const list = files.get(id);
      if (!list) return false;
      packed.push(id);
      fs.writeFileSync(destination, JSON.stringify(list));
      return true;
    },
    unpack: async () => {},
    remove: async () => {}
  };
  return { files, packed, runner, agentFiles };
}

function setUp() {
  const dir = tempDir();
  const db = createDatabase(":memory:");
  dbs.push(db);
  const store = createFsObjectStore(path.join(dir, "bucket"));
  const volume = fakeVolume();
  let sources: ConversationSource[] = [];
  const busy = new Set<string>();
  const backups = { ...db.conversationBackups, sources: () => sources };
  const service = createStorageService({
    backend: "fs",
    store,
    jobs: db.storageJobs,
    backupHour: 3,
    handlers: {
      backup_conversations: createConversationBackupHandler({
        store: backups,
        agentStorageFor: (providerId) => (providerId === "agy" ? agy : null),
        runner: volume.runner,
        agentFiles: volume.agentFiles,
        isBusy: (sessionId) => busy.has(sessionId),
        tempDir: path.join(dir, "work")
      })
    }
  });
  const night = async () => {
    const job = service.enqueue("backup_conversations", { target: "agents" })!;
    await service.kick();
    return db.storageJobs.get(job.id)!;
  };
  return { db, store, volume, busy, night, setSources: (next: ConversationSource[]) => (sources = next) };
}

describe("conversation backups (plan 27)", () => {
  it("stores each conversation once and replaces it only when it changed", async () => {
    const { store, volume, night, setSources, busy, db } = setUp();
    volume.files.set("agy-1", [{ mtime: 100, size: 1000 }]);
    volume.files.set("agy-2", [{ mtime: 100, size: 2000 }, { mtime: 101, size: 10 }]);
    setSources([
      { sessionId: "s1", providerId: "agy", agentSessionId: "agy-1" },
      { sessionId: "s2", providerId: "agy", agentSessionId: "agy-2" },
      // Claude has no storage here, and a session with no files on the volume is skipped.
      { sessionId: "s3", providerId: "other", agentSessionId: "x" },
      { sessionId: "s4", providerId: "agy", agentSessionId: "gone" }
    ]);

    // Night 1: everything is new.
    expect((await night()).result).toMatchObject({ uploaded: 2, unchanged: 0, removed: 0 });
    expect((await store.list("conversations/")).map((object) => object.key).sort()).toEqual([
      conversationKey("agy", "s1"),
      conversationKey("agy", "s2")
    ]);

    // Night 2: nothing changed, nothing uploaded.
    expect((await night()).result).toMatchObject({ uploaded: 0, unchanged: 2 });

    // Night 3: s2 got new messages, only in its write-ahead log (the .db time didn't move).
    volume.files.get("agy-2")!.push({ mtime: 102, size: 4096 });
    volume.packed.length = 0;
    expect((await night()).result).toMatchObject({ uploaded: 1, unchanged: 1 });
    expect(volume.packed).toEqual(["agy-2"]);
    // Still one object per conversation: replaced, not added.
    expect(await store.list("conversations/")).toHaveLength(2);

    // A turn is running in s1 while it changes: it waits for the next night.
    volume.files.get("agy-1")!.push({ mtime: 200, size: 5 });
    busy.add("s1");
    expect((await night()).result).toMatchObject({ uploaded: 0, busy: 1 });
    busy.clear();
    expect((await night()).result).toMatchObject({ uploaded: 1 });

    // Retry gave s1 a new agent conversation: the same object is replaced with it.
    volume.files.set("agy-1b", [{ mtime: 300, size: 50 }]);
    setSources([
      { sessionId: "s1", providerId: "agy", agentSessionId: "agy-1b" },
      { sessionId: "s2", providerId: "agy", agentSessionId: "agy-2" }
    ]);
    expect((await night()).result).toMatchObject({ uploaded: 1, removed: 0 });
    expect(db.conversationBackups.get("s1")).toMatchObject({ agentSessionId: "agy-1b" });

    // s2 deleted or archived (no longer a source): its object goes.
    setSources([{ sessionId: "s1", providerId: "agy", agentSessionId: "agy-1b" }]);
    expect((await night()).result).toMatchObject({ removed: 1 });
    expect((await store.list("conversations/")).map((object) => object.key)).toEqual([conversationKey("agy", "s1")]);
    expect(db.conversationBackups.get("s2")).toBeNull();
  });

  it("names objects by agent so a restore knows which volume they go to", () => {
    expect(conversationKey("agy", "s-1")).toBe("conversations/agy/s-1.tar.gz");
    expect(() => conversationKey("agy", "../x")).toThrow(/Refusing/);
    expect(() => conversationKey("a/b", "s-1")).toThrow(/Refusing/);
  });

  it("lists sent images once per stored file, and only recent ones when asked", () => {
    const db = createDatabase(":memory:");
    dbs.push(db);
    const session = db.createSession({ repoName: "alpha" });
    const image = (id: string, storedName: string, createdAt: string) =>
      db.createPendingAttachment({
        id,
        sessionId: session.id,
        filename: `${id}.png`,
        storedName,
        mimeType: "image/webp",
        sizeBytes: 10,
        sha256: id,
        createdAt
      });
    image("a1", "a1.webp", "2026-11-30T10:00:00.000Z");
    image("a2", "a2.webp", "2026-12-02T10:00:00.000Z");
    image("a3", "a3.webp", "2026-12-02T11:00:00.000Z"); // never sent
    db.addMessage({ sessionId: session.id, role: "user", content: "look", attachmentIds: ["a1", "a2"] });
    expect(db.listSentAttachments(null)).toEqual([
      { sessionId: session.id, storedName: "a1.webp" },
      { sessionId: session.id, storedName: "a2.webp" }
    ]);
    expect(db.listSentAttachments("2026-12-01T00:00:00.000Z")).toEqual([
      { sessionId: session.id, storedName: "a2.webp" }
    ]);
  });

  it("lists only sessions with an agent conversation that aren't archived", () => {
    const db = createDatabase(":memory:");
    dbs.push(db);
    const kept = db.createSession({ repoName: "alpha" });
    db.setAgentSessionId(kept.id, "agy-1");
    db.createSession({ repoName: "alpha" }); // no conversation yet
    const archived = db.createSession({ repoName: "alpha" });
    db.setAgentSessionId(archived.id, "agy-2");
    db.sessionArchive.commitArchive({
      sessionId: archived.id,
      archiveKey: "archive/sessions/x.tar.gz",
      archivedAt: new Date().toISOString(),
      expectedUpdatedAt: db.sessionArchive.info(archived.id)!.updatedAt
    });
    expect(db.conversationBackups.sources()).toEqual([
      { sessionId: kept.id, providerId: kept.providerId, agentSessionId: "agy-1" }
    ]);
  });

  it("fingerprints every file of a session, so write-ahead log changes count", async () => {
    let seen = "";
    const runner = async (_volume: string, script: string) => {
      seen = script;
      return ["agy-1 100.2 1000", "agy-1 160.9 50", "agy-2 90.0 7", "evil 1 1", "garbage"].join("\n");
    };
    const prints = await fingerprintAgentSessions(runner, agy, ["agy-1", "agy-2", "bad id; rm"]);
    expect(prints).toEqual(
      new Map([
        ["agy-1", "160:1050:2"],
        ["agy-2", "90:7:1"]
      ])
    );
    expect(seen).toContain("antigravity-cli/conversations/agy-1.db-*");
    expect(seen).toContain("antigravity-cli/brain/agy-1");
    expect(seen).not.toContain("bad id");
  });
});
