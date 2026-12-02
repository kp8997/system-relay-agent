import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { VerificationJobRecord, VerificationKind, VerificationStep } from "../shared/chat.js";
import type { RelayDatabase } from "./db.js";

/**
 * Verification jobs (Phase 13): typecheck, tests, screenshots and (on request) video for a
 * finished feature, run as a low-priority background job, one at a time, in a hardened sandbox
 * container (`relay-verify` in the sandbox image). The relay collects the media, so the agent
 * never needs storage or Drive credentials.
 */

export interface ContainerSpec {
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
}

export interface VerificationRunnerDeps {
  db: RelayDatabase;
  reposRoot: string;
  /** Where collected media is kept (per job folder). */
  mediaRoot: string;
  buildContainer(job: VerificationJobRecord, repoHostPath: string, outRel: string): ContainerSpec;
  runContainer?(spec: ContainerSpec, timeoutMs: number): Promise<{ code: number; output: string }>;
  gitHead?(repoHostPath: string): Promise<string | null>;
  onFinished?(job: VerificationJobRecord): void;
  /** Days to keep local media (Drive is the long-term copy). Default 14. */
  retentionDays?: number;
  timeoutMs?: number;
}

export interface VerificationRunner {
  enqueue(input: { sessionId: string; repoName: string; kind: VerificationKind; taskId?: string | null }): VerificationJobRecord;
  tick(): void;
  /** Jobs left running by a previous relay process go back to the queue. */
  recover(): void;
  idle(): Promise<void>;
}

const MAX_SCREENSHOT_BYTES = 20 * 1024 * 1024;
const MAX_VIDEO_BYTES = 200 * 1024 * 1024;
const VERIFY_ENV_NAME = /^VERIFY_[A-Z0-9_]+$/;
/** Plan 28: keep enough container output on startup/OOM crashes where report.json wasn't written. */
export const VERIFY_CRASH_TAIL_CHARS = 8_000;

export const defaultRunContainer = (spec: ContainerSpec, timeoutMs: number) =>
  new Promise<{ code: number; output: string }>((resolve) => {
    const child = spawn(spec.command, spec.args, { env: spec.env ?? process.env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const append = (chunk: Buffer) => {
      output = (output + chunk.toString("utf8")).slice(-20_000);
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    timer.unref();
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: 127, output: String(error) });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code: signal ? 124 : code ?? 1, output });
    });
  });

export const defaultGitHead = (repoHostPath: string) =>
  new Promise<string | null>((resolve) => {
    execFile("git", ["-C", repoHostPath, "rev-parse", "HEAD"], { timeout: 10_000 }, (error, stdout) => {
      resolve(error ? null : stdout.trim() || null);
    });
  });

/**
 * Test logins for the app under test: `.relay/verify.json` may name env keys (only `VERIFY_*`,
 * so no relay secret can be requested) whose values come from the relay's `.env`.
 */
export function resolveVerifyEnv(repoHostPath: string, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const configPath = path.join(repoHostPath, ".relay", "verify.json");
  if (!fs.existsSync(configPath)) {
    return {};
  }
  try {
    const config = JSON.parse(fs.readFileSync(configPath, "utf8")) as { env?: unknown };
    const names = Array.isArray(config.env) ? config.env : [];
    const out: Record<string, string> = {};
    for (const name of names) {
      if (typeof name === "string" && VERIFY_ENV_NAME.test(name) && env[name]) {
        out[name] = env[name]!;
      }
    }
    return out;
  } catch {
    return {};
  }
}

/** Keep generated output out of the user's commits. */
function excludeVerifyOutput(repoHostPath: string): void {
  const exclude = path.join(repoHostPath, ".git", "info", "exclude");
  try {
    if (!fs.existsSync(path.dirname(exclude))) {
      return;
    }
    const current = fs.existsSync(exclude) ? fs.readFileSync(exclude, "utf8") : "";
    // out-*: generated media; node_modules: relay-verify's link to the global Playwright.
    const missing = [".relay/verify/out-*/", ".relay/verify/node_modules"].filter(
      (pattern) => !current.split(/\r?\n/).includes(pattern)
    );
    if (missing.length > 0) {
      fs.appendFileSync(exclude, `${current.endsWith("\n") || !current ? "" : "\n"}${missing.join("\n")}\n`);
    }
  } catch {
    // Best effort.
  }
}

function pruneOldMedia(mediaRoot: string, retentionDays: number): void {
  if (!fs.existsSync(mediaRoot)) {
    return;
  }
  const cutoff = Date.now() - retentionDays * 86_400_000;
  for (const entry of fs.readdirSync(mediaRoot, { withFileTypes: true })) {
    const dir = path.join(mediaRoot, entry.name);
    if (entry.isDirectory() && fs.statSync(dir).mtimeMs < cutoff) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

interface VerifyReport {
  passed?: boolean;
  steps?: VerificationStep[];
  media?: Array<{ file: string; kind: "screenshot" | "video" }>;
}

export function createVerificationRunner(deps: VerificationRunnerDeps): VerificationRunner {
  const runContainer = deps.runContainer ?? defaultRunContainer;
  const gitHead = deps.gitHead ?? defaultGitHead;
  let current: Promise<void> | null = null;

  const processJob = async (job: VerificationJobRecord) => {
    const repoHostPath = path.join(path.resolve(deps.reposRoot), job.repoName);
    const outRel = `.relay/verify/out-${job.id}`;
    const outHost = path.join(repoHostPath, outRel);
    deps.db.updateVerificationJob(job.id, { state: "running", startedAt: new Date().toISOString() });
    try {
      const commitSha = await gitHead(repoHostPath);
      deps.db.updateVerificationJob(job.id, { commitSha });
      excludeVerifyOutput(repoHostPath);
      const running = deps.db.getVerificationJob(job.id)!;
      const result = await runContainer(deps.buildContainer(running, repoHostPath, outRel), deps.timeoutMs ?? 20 * 60_000);
      const reportPath = path.join(outHost, "report.json");
      if (!fs.existsSync(reportPath)) {
        deps.db.updateVerificationJob(job.id, {
          state: "error",
          error: `Verification didn't produce a report (exit ${result.code}): ${result.output.slice(-VERIFY_CRASH_TAIL_CHARS)}`,
          endedAt: new Date().toISOString()
        });
        return;
      }
      const report = JSON.parse(fs.readFileSync(reportPath, "utf8")) as VerifyReport;
      const jobMediaDir = path.join(deps.mediaRoot, job.id);
      fs.mkdirSync(jobMediaDir, { recursive: true });
      for (const item of report.media ?? []) {
        const safeName = path.basename(item.file);
        const source = path.join(outHost, safeName);
        if (!fs.existsSync(source)) {
          continue;
        }
        const size = fs.statSync(source).size;
        const isVideo = item.kind === "video";
        if (size > (isVideo ? MAX_VIDEO_BYTES : MAX_SCREENSHOT_BYTES)) {
          continue;
        }
        const target = path.join(jobMediaDir, safeName);
        fs.copyFileSync(source, target);
        deps.db.addVerificationMedia({
          jobId: job.id,
          sessionId: job.sessionId,
          taskId: job.taskId,
          commitSha,
          kind: isVideo ? "video" : "screenshot",
          filename: safeName,
          localPath: target,
          sizeBytes: size
        });
      }
      deps.db.updateVerificationJob(job.id, {
        state: report.passed ? "passed" : "failed",
        steps: report.steps ?? [],
        endedAt: new Date().toISOString()
      });
    } catch (error) {
      deps.db.updateVerificationJob(job.id, {
        state: "error",
        error: error instanceof Error ? error.message : String(error),
        endedAt: new Date().toISOString()
      });
    } finally {
      fs.rmSync(outHost, { recursive: true, force: true });
      try {
        pruneOldMedia(deps.mediaRoot, deps.retentionDays ?? 14);
      } catch {
        // Best effort.
      }
      const finished = deps.db.getVerificationJob(job.id);
      if (finished) {
        deps.onFinished?.(finished);
      }
    }
  };

  const runner: VerificationRunner = {
    enqueue(input) {
      const job = deps.db.createVerificationJob({
        sessionId: input.sessionId,
        taskId: input.taskId ?? null,
        repoName: input.repoName,
        kind: input.kind
      });
      runner.tick();
      return deps.db.getVerificationJob(job.id) ?? job;
    },
    tick() {
      if (current) {
        return;
      }
      const next = deps.db.listVerificationJobs({ states: ["queued"] }).at(-1);
      if (!next) {
        return;
      }
      current = processJob(next)
        .catch(() => {
          // Database closed during shutdown.
        })
        .finally(() => {
        current = null;
        try {
          runner.tick();
        } catch {
          // Database closed during shutdown.
        }
      });
    },
    recover() {
      for (const job of deps.db.listVerificationJobs({ states: ["running"] })) {
        deps.db.updateVerificationJob(job.id, { state: "queued", startedAt: null });
      }
      runner.tick();
    },
    async idle() {
      while (current) {
        await current;
      }
    }
  };
  return runner;
}

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE, "");
}

/** The session message that reports a finished verification. */
export function formatVerificationMessage(job: VerificationJobRecord): string {
  const heading =
    job.state === "passed" ? "Verification passed" : job.state === "failed" ? "Verification failed" : "Verification couldn't run";
  const lines = [`### ${heading}${job.commitSha ? ` · \`${job.commitSha.slice(0, 7)}\`` : ""}`, ""];
  if (job.error) {
    lines.push(job.error, "");
  }
  if (job.steps.length > 0) {
    lines.push("| Check | Result | Time |", "|:--|:--|--:|");
    for (const step of job.steps) {
      const result = step.status === "passed" ? "Passed" : step.status === "failed" ? "**Failed**" : "Skipped";
      lines.push(`| ${step.name} | ${result} | ${(step.durationMs / 1000).toFixed(1)}s |`);
    }
    lines.push("");
  }
  for (const media of job.media) {
    const drive = media.driveUrl ? ` · [Drive](${media.driveUrl})` : "";
    if (media.kind === "screenshot") {
      lines.push(`![${media.filename}](${media.url})${drive ? `\n${drive.slice(3)}` : ""}`);
    } else {
      lines.push(`▶ [Screen recording: ${media.filename}](${media.url})${drive}`);
    }
  }
  const failed = job.steps.find((step) => step.status === "failed");
  if (failed?.detail) {
    // Plain Markdown: the chat doesn't render raw HTML such as <details>. Tools that ignore
    // FORCE_COLOR=0 still colour their output; drop the escape codes so the text stays readable.
    const output = stripAnsi(failed.detail).slice(-3000);
    lines.push("", `**${failed.name} output** (last lines):`, "", "```text", output, "```");
  }
  return lines.join("\n").trim();
}
