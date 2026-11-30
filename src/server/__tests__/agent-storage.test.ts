import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  deleteAgentSessions,
  listAgentSessions,
  sweepOrphanAgentSessions,
  type AgentStorageRunner
} from "../agentStorage.js";
import { createDefaultProviderRegistry } from "../providers/index.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** Runs the helper scripts with `sh` against local folders standing in for the volumes. */
function localRunner(volumes: Record<string, string>): AgentStorageRunner & { scripts: string[] } {
  const scripts: string[] = [];
  const run = (async (volume: string, script: string) => {
    scripts.push(script);
    const root = volumes[volume];
    if (!root) {
      throw new Error(`unknown volume ${volume}`);
    }
    return execFileSync("sh", ["-c", script.replaceAll("/h", root)], { encoding: "utf8" });
  }) as AgentStorageRunner & { scripts: string[] };
  run.scripts = scripts;
  return run;
}

function touch(file: string, ageMs = 0): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "x");
  const when = new Date(Date.now() - ageMs);
  fs.utimesSync(file, when, when);
}

const DAY = 24 * 60 * 60 * 1000;
const registry = createDefaultProviderRegistry();
const claude = registry.get("claude")!.sessionStorage!({})!;
const agy = registry.get("agy")!.sessionStorage!({ oauthVolume: "agy-home" })!;

describe("agent session storage (plan 20)", () => {
  it("declares each agent's volume and per-session paths", () => {
    expect(claude.volume).toBe("system-relay-claude-config");
    expect(agy.volume).toBe("agy-home");
  });

  it("lists and deletes every file of one session, for Claude and agy layouts", async () => {
    const claudeHome = fs.mkdtempSync(path.join(os.tmpdir(), "claude-home-"));
    const agyHome = fs.mkdtempSync(path.join(os.tmpdir(), "agy-home-"));
    tempDirs.push(claudeHome, agyHome);
    touch(path.join(claudeHome, "projects/-workspace-repos-alpha/aaa-111.jsonl"));
    touch(path.join(claudeHome, "projects/-workspace-repos-alpha/aaa-111/subagent.jsonl"));
    touch(path.join(claudeHome, "projects/-tmp/bbb-222.jsonl"));
    touch(path.join(agyHome, "antigravity-cli/conversations/ccc-333.db"));
    touch(path.join(agyHome, "antigravity-cli/conversations/ccc-333.db-wal"));
    touch(path.join(agyHome, "antigravity-cli/brain/ccc-333/.system_generated/shot.png"));
    const runner = localRunner({ "system-relay-claude-config": claudeHome, "agy-home": agyHome });

    expect((await listAgentSessions(runner, claude)).map((s) => s.id).sort()).toEqual(["aaa-111", "bbb-222"]);
    expect((await listAgentSessions(runner, agy)).map((s) => s.id)).toEqual(["ccc-333"]);

    await deleteAgentSessions(runner, claude, ["aaa-111"]);
    await deleteAgentSessions(runner, agy, ["ccc-333"]);
    expect(fs.existsSync(path.join(claudeHome, "projects/-workspace-repos-alpha/aaa-111.jsonl"))).toBe(false);
    expect(fs.existsSync(path.join(claudeHome, "projects/-workspace-repos-alpha/aaa-111"))).toBe(false);
    expect(fs.existsSync(path.join(claudeHome, "projects/-tmp/bbb-222.jsonl"))).toBe(true);
    expect(fs.readdirSync(path.join(agyHome, "antigravity-cli/conversations"))).toEqual([]);
    expect(fs.existsSync(path.join(agyHome, "antigravity-cli/brain/ccc-333"))).toBe(false);
  });

  it("never puts an unsafe ID into the helper command", async () => {
    const runner = localRunner({});
    await expect(deleteAgentSessions(runner, claude, ["x; rm -rf /"])).rejects.toThrow(/unsafe/);
    await expect(deleteAgentSessions(runner, claude, ["../etc"])).rejects.toThrow(/unsafe/);
    expect(runner.scripts).toEqual([]);
  });

  it("sweeps only unreferenced sessions older than the minimum age, and dry-run deletes nothing", async () => {
    const agyHome = fs.mkdtempSync(path.join(os.tmpdir(), "agy-home-"));
    tempDirs.push(agyHome);
    const conv = (id: string, ageMs: number) => touch(path.join(agyHome, `antigravity-cli/conversations/${id}.db`), ageMs);
    conv("kept-referenced", 3 * DAY);
    conv("orphan-old", 3 * DAY);
    conv("orphan-recent", 60_000);
    const runner = localRunner({ "agy-home": agyHome });
    const input = {
      runner,
      storages: [{ providerId: "agy", storage: agy }],
      referencedIds: new Set(["kept-referenced"]),
      nowMs: Date.now(),
      minAgeMs: DAY
    };

    expect(await sweepOrphanAgentSessions({ ...input, mode: "dry-run" })).toEqual([{ providerId: "agy", orphanIds: ["orphan-old"] }]);
    expect(fs.readdirSync(path.join(agyHome, "antigravity-cli/conversations")).sort()).toHaveLength(3);

    await sweepOrphanAgentSessions({ ...input, mode: "on" });
    expect(fs.readdirSync(path.join(agyHome, "antigravity-cli/conversations")).sort()).toEqual([
      "kept-referenced.db",
      "orphan-recent.db"
    ]);
    expect(await sweepOrphanAgentSessions({ ...input, mode: "off" })).toEqual([]);
  });
});
