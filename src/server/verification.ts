import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type {
  GoogleDriveHealthStatus,
  VerificationDriveStatus,
  VerificationJobRecord,
  VerificationKind,
  VerificationStep
} from "../shared/chat.js";
import type { RelayDatabase } from "./db.js";
import { driveFileName, verificationMediaMimeType, type DriveClient } from "./googleDrive.js";
import { ensureGitExcluded } from "./gitExclude.js";

/**
 * Pure Sandbox #1 verification collector & Google Drive publisher (Plan 29).
 *
 * The agent runs checks, boots the app with realistic local data (ephemeral DB + seed,
 * `.relay/services.json`, or Playwright `page.route()` mocks), and captures media into
 * `.relay/verify-output/`. The relay collects, stores, and uploads those captures to Google
 * Drive so Drive credentials never enter any sandbox.
 */

/** Legacy, shared location: the repo root. Sessions on the same checkout would share it. */
export const VERIFY_OUTPUT_REL = ".relay/verify-output";
/** Where captures go now: the session's own outputs folder (not in git, same path from a worktree). */
export const SESSION_VERIFY_DIR_NAME = ".verify";
export const CONTAINER_VERIFY_DIR = "/workspace/outputs/.verify";

/**
 * A verification output folder: `baseHost/rel`, which must stay inside `baseHost`. Either the
 * session's outputs folder (`.verify`) or, for agents with an older skill, the repo root
 * (`.relay/verify-output`).
 */
export interface VerifyOutputLocation {
  baseHost: string;
  rel: string;
}

export function sessionVerifyOutput(sessionOutputsDir: string): VerifyOutputLocation {
  return { baseHost: sessionOutputsDir, rel: SESSION_VERIFY_DIR_NAME };
}

export function repoVerifyOutput(repoHostPath: string): VerifyOutputLocation {
  return { baseHost: repoHostPath, rel: VERIFY_OUTPUT_REL };
}
const MAX_SCREENSHOT_BYTES = 20 * 1024 * 1024;
const MAX_VIDEO_BYTES = 200 * 1024 * 1024;
const MEDIA_EXT_RE = /\.(png|jpe?g|webp|webm|mp4)$/i;
const VIDEO_EXT_RE = /\.(webm|mp4)$/i;

export interface CollectVerificationInput {
  db: RelayDatabase;
  reposRoot: string;
  mediaRoot: string;
  sessionId: string;
  repoName: string;
  kind: VerificationKind;
  taskId?: string | null;
  existingJobId?: string | null;
  requireMedia?: boolean;
  /** Where the captures are; default the repo root's `.relay/verify-output`. */
  output?: VerifyOutputLocation;
  gitHead?: (repoHostPath: string) => Promise<string | null>;
  /** Days to keep local media (Drive is the long-term copy). Default 14. */
  retentionDays?: number;
}

export interface UploadVerificationDriveDeps {
  db: RelayDatabase;
  driveClient: DriveClient | null;
  onDriveHealth?: (status: GoogleDriveHealthStatus) => void;
}

export const defaultGitHead = (repoHostPath: string) =>
  new Promise<string | null>((resolve) => {
    execFile("git", ["-C", repoHostPath, "rev-parse", "HEAD"], { timeout: 10_000 }, (error, stdout) => {
      resolve(error ? null : stdout.trim() || null);
    });
  });

/** Keep verification handoff folders out of the user's commits. */
export function excludeVerifyOutput(repoHostPath: string): void {
  try {
    ensureGitExcluded(repoHostPath, [".relay/verify-output/", ".relay/verify/out-*/"]);
  } catch {
    // Best effort.
  }
}

function isInsideRoot(realRoot: string, candidateRealPath: string): boolean {
  return candidateRealPath === realRoot || candidateRealPath.startsWith(`${realRoot}${path.sep}`);
}

function safeRealOutputDir(location: VerifyOutputLocation): { outHost: string; realOutHost: string } | null {
  const outHost = path.join(path.resolve(location.baseHost), location.rel);
  if (!fs.existsSync(outHost)) {
    return null;
  }
  try {
    const stat = fs.lstatSync(outHost);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      return null;
    }
    const realOutHost = fs.realpathSync(outHost);
    const realBase = fs.realpathSync(path.resolve(location.baseHost));
    if (realOutHost === realBase || !isInsideRoot(realBase, realOutHost)) {
      return null;
    }
    return { outHost, realOutHost };
  } catch {
    return null;
  }
}

function collectSafeFilesInDir(dir: string, realOutHost: string): Array<{ relPath: string; realPath: string; size: number }> {
  const collected: Array<{ relPath: string; realPath: string; size: number }> = [];
  const walk = (currentDir: string, relPrefix: string) => {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      let realPath: string;
      let realStat: fs.Stats;
      try {
        const lstat = fs.lstatSync(fullPath);
        realPath = fs.realpathSync(fullPath);
        if (!isInsideRoot(realOutHost, realPath)) {
          continue;
        }
        realStat = lstat.isSymbolicLink() ? fs.statSync(realPath) : lstat;
      } catch {
        continue;
      }
      if (realStat.isDirectory()) {
        walk(fullPath, relPath);
      } else if (realStat.isFile()) {
        collected.push({ relPath, realPath, size: realStat.size });
      }
    }
  };
  walk(dir, "");
  return collected;
}

/** True when the output folder contains a manifest or at least one non-empty media capture. */
export function hasVerificationOutput(location: VerifyOutputLocation): boolean {
  const resolved = safeRealOutputDir(location);
  if (!resolved) {
    return false;
  }
  const files = collectSafeFilesInDir(resolved.outHost, resolved.realOutHost);
  return files.some(
    (file) => file.relPath === "manifest.json" || (MEDIA_EXT_RE.test(file.relPath) && file.size > 0)
  );
}

/**
 * Two-tier local media cleanup:
 * - Drive-backed files (`drive_file_id IS NOT NULL`) are kept locally for 1 day (then streamed from Drive).
 * - Un-uploaded / Drive-disabled files are kept locally for 14 days so retries remain possible.
 * SQLite `verification_media` rows are preserved so Drive links and streaming keep working.
 */
export function pruneVerificationMedia(
  db: RelayDatabase,
  mediaRoot: string,
  options: { driveRetentionDays?: number; localRetentionDays?: number; nowMs?: number } = {}
): { deletedFiles: number } {
  const driveDays = options.driveRetentionDays ?? 1;
  const localDays = options.localRetentionDays ?? 14;
  const now = options.nowMs ?? Date.now();
  const driveCutoffIso = new Date(now - driveDays * 86_400_000).toISOString();
  const localOnlyCutoffIso = new Date(now - localDays * 86_400_000).toISOString();

  const resolvedRoot = path.resolve(mediaRoot);
  let deletedFiles = 0;

  for (const row of db.listVerificationMediaForPrune(driveCutoffIso, localOnlyCutoffIso)) {
    const file = path.resolve(row.localPath);
    if (!file.startsWith(`${resolvedRoot}${path.sep}`)) {
      continue;
    }
    try {
      if (fs.existsSync(file)) {
        fs.unlinkSync(file);
        deletedFiles += 1;
      }
      const jobDir = path.dirname(file);
      if (jobDir !== resolvedRoot && fs.existsSync(jobDir) && fs.readdirSync(jobDir).length === 0) {
        fs.rmdirSync(jobDir);
      }
    } catch (error) {
      console.warn(`[verify-prune] failed to delete ${file}:`, error);
    }
  }

  if (fs.existsSync(resolvedRoot)) {
    const orphanCutoff = now - localDays * 86_400_000;
    for (const entry of fs.readdirSync(resolvedRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue;
      }
      const dir = path.join(resolvedRoot, entry.name);
      try {
        if (fs.statSync(dir).mtimeMs < orphanCutoff) {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      } catch {
        // Best effort.
      }
    }
  }

  return { deletedFiles };
}

interface ManifestMediaEntry {
  file?: unknown;
  kind?: unknown;
}

interface VerifyManifest {
  /** The commit that was tested, e.g. from a worktree (`git rev-parse HEAD` there). */
  commitSha?: unknown;
  passed?: unknown;
  summary?: unknown;
  error?: unknown;
  steps?: unknown;
  media?: unknown;
}

function normalizeSteps(raw: unknown): VerificationStep[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: VerificationStep[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const obj = item as Record<string, unknown>;
    const name = typeof obj.name === "string" && obj.name.trim() ? obj.name.trim().slice(0, 120) : "Check";
    const status =
      obj.status === "passed" || obj.status === "failed" || obj.status === "skipped" ? obj.status : "passed";
    const durationMs = typeof obj.durationMs === "number" && Number.isFinite(obj.durationMs) && obj.durationMs >= 0
      ? Math.round(obj.durationMs)
      : 0;
    const detail = typeof obj.detail === "string" ? obj.detail : "";
    out.push({ name, status, durationMs, detail });
  }
  return out;
}

function uniqueMediaFilename(rawName: string, usedNames: Set<string>): string {
  const clean = path.basename(rawName).replace(/[^A-Za-z0-9._-]/g, "_") || "capture.png";
  if (!usedNames.has(clean)) {
    usedNames.add(clean);
    return clean;
  }
  const ext = path.extname(clean);
  const stem = ext ? clean.slice(0, -ext.length) : clean;
  let index = 2;
  while (usedNames.has(`${stem}-${index}${ext}`)) {
    index += 1;
  }
  const unique = `${stem}-${index}${ext}`;
  usedNames.add(unique);
  return unique;
}

/** Collects verification captures & optional `manifest.json` from `.relay/verify-output/`. */
export async function collectVerificationOutput(input: CollectVerificationInput): Promise<VerificationJobRecord> {
  const repoHostPath = path.join(path.resolve(input.reposRoot), input.repoName);
  const output = input.output ?? repoVerifyOutput(repoHostPath);
  const outHost = path.join(path.resolve(output.baseHost), output.rel);
  const startedAt = new Date().toISOString();

  const existing = input.existingJobId ? input.db.getVerificationJob(input.existingJobId) : null;
  const job =
    existing ??
    input.db.createVerificationJob({
      sessionId: input.sessionId,
      taskId: input.taskId ?? null,
      repoName: input.repoName,
      kind: input.kind
    });
  input.db.updateVerificationJob(job.id, {
    state: "running",
    startedAt: job.startedAt ?? startedAt
  });

  try {
    excludeVerifyOutput(repoHostPath);
    let commitSha = await (input.gitHead ?? defaultGitHead)(repoHostPath);
    input.db.updateVerificationJob(job.id, { commitSha });

    const safeOut = safeRealOutputDir(output);
    const discoveredFiles = safeOut ? collectSafeFilesInDir(safeOut.outHost, safeOut.realOutHost) : [];

    let manifest: VerifyManifest | null = null;
    let manifestError: string | null = null;
    const manifestFile = discoveredFiles.find((f) => f.relPath === "manifest.json");
    if (manifestFile) {
      try {
        const parsed = JSON.parse(fs.readFileSync(manifestFile.realPath, "utf8")) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          manifest = parsed as VerifyManifest;
        } else {
          manifestError = "Verification manifest.json must be a JSON object.";
        }
      } catch (error) {
        manifestError = `Invalid verification manifest.json: ${error instanceof Error ? error.message : String(error)}`;
      }
    }

    // Work done in a worktree: the repo root's HEAD isn't what was tested.
    const manifestCommit = typeof manifest?.commitSha === "string" ? manifest.commitSha.trim() : "";
    if (/^[0-9a-f]{7,40}$/i.test(manifestCommit)) {
      commitSha = manifestCommit.toLowerCase();
      input.db.updateVerificationJob(job.id, { commitSha });
    }

    const steps = normalizeSteps(manifest?.steps);
    const mediaByRel = new Map(
      discoveredFiles
        .filter((file) => MEDIA_EXT_RE.test(file.relPath) && file.size > 0)
        .map((file) => [file.relPath, file])
    );

    const orderedMedia: Array<{
      relPath: string;
      realPath: string;
      size: number;
      kind: "screenshot" | "video";
    }> = [];
    const seenRealPaths = new Set<string>();

    if (safeOut && Array.isArray(manifest?.media)) {
      for (const rawItem of manifest.media as ManifestMediaEntry[]) {
        if (!rawItem || typeof rawItem !== "object" || typeof rawItem.file !== "string") {
          continue;
        }
        const normalizedRel = rawItem.file.replaceAll("\\", "/").replace(/^\.\//, "");
        const candidatePath = path.resolve(safeOut.outHost, normalizedRel);
        let realPath: string;
        try {
          realPath = fs.realpathSync(candidatePath);
        } catch {
          continue;
        }
        if (!isInsideRoot(safeOut.realOutHost, realPath) || seenRealPaths.has(realPath)) {
          continue;
        }
        const stat = fs.statSync(realPath);
        if (!stat.isFile() || stat.size <= 0 || !MEDIA_EXT_RE.test(realPath)) {
          continue;
        }
        seenRealPaths.add(realPath);
        const inferredKind = VIDEO_EXT_RE.test(realPath) ? "video" : "screenshot";
        const kind = rawItem.kind === "video" || rawItem.kind === "screenshot" ? rawItem.kind : inferredKind;
        orderedMedia.push({ relPath: normalizedRel, realPath, size: stat.size, kind });
      }
    }

    for (const file of mediaByRel.values()) {
      if (seenRealPaths.has(file.realPath)) {
        continue;
      }
      seenRealPaths.add(file.realPath);
      orderedMedia.push({
        ...file,
        kind: VIDEO_EXT_RE.test(file.relPath) ? "video" : "screenshot"
      });
    }

    const jobMediaDir = path.join(input.mediaRoot, job.id);
    const usedNames = new Set<string>();
    let collectedCount = 0;

    for (const item of orderedMedia) {
      const isVideo = item.kind === "video";
      if (item.size > (isVideo ? MAX_VIDEO_BYTES : MAX_SCREENSHOT_BYTES)) {
        continue;
      }
      fs.mkdirSync(jobMediaDir, { recursive: true });
      const safeName = uniqueMediaFilename(item.relPath, usedNames);
      const target = path.join(jobMediaDir, safeName);
      fs.copyFileSync(item.realPath, target);
      input.db.addVerificationMedia({
        jobId: job.id,
        sessionId: job.sessionId,
        taskId: job.taskId,
        commitSha,
        kind: item.kind,
        filename: safeName,
        localPath: target,
        sizeBytes: item.size
      });
      collectedCount += 1;
    }

    const hasFailedStep = steps.some((step) => step.status === "failed");
    const manifestFailed = manifest?.passed === false;
    const manifestErrText = typeof manifest?.error === "string" && manifest.error.trim() ? manifest.error.trim() : null;
    const missingMedia = Boolean(input.requireMedia) && collectedCount === 0;

    let finalState: "passed" | "failed" = "passed";
    let finalError: string | null = null;
    if (manifestError) {
      finalState = "failed";
      finalError = manifestError;
    } else if (manifestFailed || hasFailedStep) {
      finalState = "failed";
      finalError = manifestErrText;
    } else if (missingMedia) {
      finalState = "failed";
      finalError =
        manifestErrText ?? "No verification screenshots or video were saved in .relay/verify-output/.";
    }

    input.db.updateVerificationJob(job.id, {
      state: finalState,
      steps,
      error: finalError,
      endedAt: new Date().toISOString()
    });
    return input.db.getVerificationJob(job.id)!;
  } catch (error) {
    input.db.updateVerificationJob(job.id, {
      state: "error",
      error: error instanceof Error ? error.message : String(error),
      endedAt: new Date().toISOString()
    });
    return input.db.getVerificationJob(job.id)!;
  } finally {
    fs.rmSync(outHost, { recursive: true, force: true });
    try {
      pruneVerificationMedia(input.db, input.mediaRoot, {
        driveRetentionDays: 1,
        localRetentionDays: input.retentionDays ?? 14
      });
    } catch {
      // Best effort.
    }
  }
}

/**
 * Uploads any un-uploaded media for `jobId` to Google Drive, recording Drive status and errors on
 * the job without failing the verification job itself. Safe to call repeatedly for retries.
 */
export async function uploadVerificationJobToDrive(
  jobId: string,
  deps: UploadVerificationDriveDeps
): Promise<string> {
  const job = deps.db.getVerificationJob(jobId);
  if (!job) {
    return "";
  }
  if (job.media.length === 0) {
    deps.db.updateVerificationJob(job.id, { driveStatus: "skipped", driveError: null });
    return "";
  }
  if (!deps.driveClient) {
    deps.db.updateVerificationJob(job.id, { driveStatus: "not_configured", driveError: null });
    return "_Media is kept on the relay for 14 days. Add the GOOGLE_DRIVE_* keys to .env to also save it to Google Drive._";
  }

  const subject =
    (job.taskId ? deps.db.getTask(job.taskId)?.title : null) ??
    deps.db.getSession(job.sessionId)?.session.title ??
    "session";
  const day = (job.endedAt ?? new Date().toISOString()).slice(0, 10);

  let folderLink = job.driveFolderUrl ?? "";
  let uploadedNow = 0;
  let alreadyUploaded = 0;
  const failures: string[] = [];

  for (const media of job.media) {
    if (media.driveUrl) {
      alreadyUploaded += 1;
      continue;
    }
    const stored = deps.db.getVerificationMedia(media.id);
    if (!stored || !fs.existsSync(stored.localPath)) {
      failures.push(`Local media file "${media.filename}" is no longer available on the relay`);
      continue;
    }
    try {
      const uploaded = await deps.driveClient.upload({
        folderName: `${day} ${subject}`.slice(0, 120),
        fileName: driveFileName(subject, job.commitSha, media.filename),
        mimeType: verificationMediaMimeType(media.filename, media.kind),
        localPath: stored.localPath,
        appProperties: {
          relaySessionId: job.sessionId,
          relayJobId: job.id,
          ...(job.taskId ? { relayTaskId: job.taskId } : {}),
          ...(job.commitSha ? { commit: job.commitSha } : {})
        }
      });
      deps.db.setVerificationMediaDrive(media.id, uploaded.fileId, uploaded.webViewLink);
      folderLink = uploaded.folderLink || folderLink;
      uploadedNow += 1;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[drive] upload failed for ${media.filename}:`, error);
      failures.push(message);
    }
  }

  const totalUploaded = uploadedNow + alreadyUploaded;
  const driveStatus: VerificationDriveStatus =
    failures.length === 0 ? "uploaded" : totalUploaded > 0 ? "partial" : "failed";
  const driveError = failures[0] ?? null;

  deps.db.updateVerificationJob(job.id, {
    driveStatus,
    driveFolderUrl: folderLink || null,
    driveError
  });

  if (deps.onDriveHealth) {
    const checkedAt = new Date().toISOString();
    if (driveStatus === "uploaded") {
      deps.onDriveHealth({
        configured: true,
        ok: true,
        folderId: null,
        folderName: "agent-media",
        folderUrl: folderLink || null,
        error: null,
        checkedAt
      });
    } else if (driveError) {
      deps.onDriveHealth({
        configured: true,
        ok: false,
        folderId: null,
        folderName: null,
        folderUrl: folderLink || null,
        error: driveError,
        checkedAt
      });
    }
  }

  if (driveStatus === "uploaded") {
    return folderLink ? `Saved to [Google Drive](${folderLink}).` : "Saved to Google Drive.";
  }
  if (driveStatus === "partial") {
    const linkPart = folderLink ? ` [Google Drive folder](${folderLink})` : "";
    return `_Partially saved to Google Drive (${driveError}).${linkPart} Local copy kept on the relay for 14 days._`;
  }
  return `_Couldn't upload to Google Drive: ${driveError}. Media is kept on the relay for 14 days._`;
}

/** Prompt rules appended to automated PRD tasks that request verification. */
export function buildTaskVerificationInstructions(kind: VerificationKind): string {
  const captureRequirement =
    kind === "video"
      ? "Capture both desktop/mobile screenshots (`.png`) AND a screen recording (`.webm`, up to 60 s, 1280×720)"
      : "Capture screenshots (`.png`, including desktop and phone widths when UI is responsive)";
  return [
    `- Verification is enabled (\`${kind}\`). Before your final \`RESULT:\` line, verify your changes inside this sandbox using the \`verify-feature\` skill:`,
    "  1. Run the project's typecheck and tests.",
    "  2. Boot the app/UI with realistic local data (e.g. a temp SQLite DB or `.relay/services.json` sidecars + seed script, `page.route()` API mocks, or both).",
    `  3. Run headless Playwright (installed globally at \`${process.env.NODE_PATH || "/usr/local/lib/node_modules"}\`, browsers at \`PLAYWRIGHT_BROWSERS_PATH=/ms-playwright\`) against your running server. ${captureRequirement} into \`${CONTAINER_VERIFY_DIR}/\` (this session's own folder; use that full path even when you work in a worktree), along with \`${CONTAINER_VERIFY_DIR}/manifest.json\` listing \`passed\`, \`steps\`, \`media\` and \`commitSha\` (\`git rev-parse HEAD\` in the folder you tested).`,
    "  4. Stop any background server you started. The relay collects the folder and uploads it to Google Drive when your turn finishes, or run `relay-ctl verify publish`."
  ].join("\n");
}

/** Prompt sent by the header Verify button to run verification inside the active session. */
export function buildVerificationTurnPrompt(kind: VerificationKind): string {
  const modeLabel = kind === "video" ? "tests, screenshots, and a 720p screen recording (.webm)" : "tests and screenshots (.png)";
  return [
    `Verify the current changes in this repository (${modeLabel}) using the \`verify-feature\` skill:`,
    "",
    "1. Run the repository's typecheck and relevant tests.",
    "2. Start the app/UI with realistic local data (temp DB / `.relay/services.json` + seed, `page.route()` mocks, or both).",
    `3. Use Playwright in this sandbox to capture ${modeLabel} into \`${CONTAINER_VERIFY_DIR}/\` (this session's own folder; use the full path even from a worktree) and write \`${CONTAINER_VERIFY_DIR}/manifest.json\` (\`{ passed, summary, steps, media, commitSha }\`).`,
    "4. Stop any server you launched. The relay collects the folder and uploads it to Google Drive as soon as this turn completes."
  ].join("\n");
}

/** One-shot automatic follow-up prompt when an auto-task finished without saving verification output. */
export function buildVerificationNudgePrompt(kind: VerificationKind): string {
  const target = kind === "video" ? "screenshots (.png) and a screen recording (.webm)" : "screenshots (.png)";
  return [
    `Verification (${kind}) is required for this task, but nothing was saved in \`${CONTAINER_VERIFY_DIR}/\`.`,
    "",
    `Please run the verification now in this sandbox: boot the app with seeded/mocked local data, run Playwright to save ${target} and \`${CONTAINER_VERIFY_DIR}/manifest.json\` (use that full path, even from a worktree), stop any server you started, and reply briefly.`
  ].join("\n");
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
