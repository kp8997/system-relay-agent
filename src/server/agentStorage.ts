import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import type { AgentSessionStorage } from "./providers/types.js";
import type { SandboxConfig } from "./sandboxLauncher.js";

const execFileAsync = promisify(execFile);

/**
 * Plan 20: agents keep their own saved sessions on their home volumes. The relay doesn't mount
 * every agent's volume, so file work runs in a short-lived helper container (the sandbox image,
 * no network) with the volume at `/h`.
 */

/** Agent session IDs are UUIDs in practice; anything else is never put into a shell command. */
export const AGENT_SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Runs a shell script with `volume` mounted at `/h`; returns stdout. */
export type AgentStorageRunner = (volume: string, script: string) => Promise<string>;

export function createDockerAgentStorageRunner(sandbox: SandboxConfig): AgentStorageRunner {
  return async (volume, script) => {
    const { stdout } = await execFileAsync(
      sandbox.dockerBin,
      [
        "run",
        "--rm",
        "--network",
        "none",
        "--user",
        `${sandbox.uid}:${sandbox.gid}`,
        "-v",
        `${volume}:/h`,
        "--entrypoint",
        "sh",
        sandbox.image,
        "-c",
        script
      ],
      { timeout: 120_000, maxBuffer: 8 * 1024 * 1024 }
    );
    return stdout;
  };
}

function assertSafeId(agentSessionId: string): void {
  if (!AGENT_SESSION_ID_PATTERN.test(agentSessionId)) {
    throw new Error(`Refusing unsafe agent session ID "${agentSessionId}"`);
  }
}

/** Deletes everything one agent session left on the volume. Missing files are fine. */
export async function deleteAgentSessions(
  runner: AgentStorageRunner,
  storage: AgentSessionStorage,
  agentSessionIds: readonly string[]
): Promise<void> {
  if (agentSessionIds.length === 0) {
    return;
  }
  for (const id of agentSessionIds) {
    assertSafeId(id);
  }
  // Globs are left unquoted on purpose so sh expands them; IDs are validated above.
  const targets = agentSessionIds.flatMap((id) =>
    storage.sessionPaths.map((pattern) => pattern.replaceAll("{id}", id))
  );
  await runner(storage.volume, `cd /h && rm -rf -- ${targets.join(" ")}`);
}

export interface StoredAgentSession {
  id: string;
  /** Last modified, ms since epoch. */
  modifiedAtMs: number;
}

/** Lists the sessions an agent has saved on its volume. */
export async function listAgentSessions(
  runner: AgentStorageRunner,
  storage: AgentSessionStorage
): Promise<StoredAgentSession[]> {
  const stdout = await runner(
    storage.volume,
    // GNU/busybox `stat -c`, falling back to BSD `stat -f` (local dev and tests on macOS).
    `cd /h && for f in ${storage.indexGlob}; do [ -f "$f" ] && { stat -c '%Y %n' "$f" 2>/dev/null || stat -f '%m %N' "$f"; }; done; true`
  );
  const sessions: StoredAgentSession[] = [];
  for (const line of stdout.split("\n")) {
    const match = line.trim().match(/^(\d+) (.+)$/);
    if (!match) {
      continue;
    }
    const name = path.posix.basename(match[2]!);
    if (!name.endsWith(storage.indexSuffix)) {
      continue;
    }
    const id = name.slice(0, -storage.indexSuffix.length);
    if (AGENT_SESSION_ID_PATTERN.test(id)) {
      sessions.push({ id, modifiedAtMs: Number(match[1]) * 1000 });
    }
  }
  return sessions;
}

export type AgentSweepMode = "on" | "dry-run" | "off";

export interface SweepResult {
  providerId: string;
  /** Orphans deleted (or, in dry-run, that would be). */
  orphanIds: string[];
}

/**
 * Deletes saved agent sessions that no relay session points to and that haven't changed for
 * `minAgeMs` (so nothing in use right now is touched): leftovers from cold starts before plan 20,
 * deleted or reverted sessions, and the usage probes.
 */
export async function sweepOrphanAgentSessions(input: {
  runner: AgentStorageRunner;
  storages: ReadonlyArray<{ providerId: string; storage: AgentSessionStorage }>;
  referencedIds: ReadonlySet<string>;
  nowMs: number;
  minAgeMs: number;
  mode: AgentSweepMode;
}): Promise<SweepResult[]> {
  if (input.mode === "off") {
    return [];
  }
  const results: SweepResult[] = [];
  for (const { providerId, storage } of input.storages) {
    const stored = await listAgentSessions(input.runner, storage);
    const orphanIds = stored
      .filter((item) => !input.referencedIds.has(item.id) && input.nowMs - item.modifiedAtMs >= input.minAgeMs)
      .map((item) => item.id);
    if (input.mode === "on") {
      // Batches keep each helper command short.
      for (let i = 0; i < orphanIds.length; i += 50) {
        await deleteAgentSessions(input.runner, storage, orphanIds.slice(i, i + 50));
      }
    }
    results.push({ providerId, orphanIds });
  }
  return results;
}
