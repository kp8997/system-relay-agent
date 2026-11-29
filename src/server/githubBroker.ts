import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type {
  CloneRepoRequest,
  CloneRepoResponse,
  GitCommitRequest,
  GitCommitResponse,
  GitFetchRequest,
  GitFetchResponse,
  GitHubBrokerStatusResponse,
  GitHubPullRequestSummary,
  GitPullRequest,
  GitPullResponse,
  GitPushRequest,
  GitPushResponse,
  InitRepoRequest,
  InitRepoResponse,
  UpsertPullRequestRequest,
  UpsertPullRequestResponse
} from "../shared/chat.js";
import { getGitStatus } from "./gitInspector.js";
import { assertValidRepoName, RepoPathError, resolveRepoPath } from "./repos.js";

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MS = 20_000;
const GIT_MAX_BUFFER = 4 * 1024 * 1024;
const DEFAULT_FETCH_TTL_MS = 180_000;
const REMOTE_NAME_REGEX = /^[a-zA-Z0-9._-]+$/;
const BRANCH_NAME_REGEX = /^[a-zA-Z0-9._/-]+$/;

interface CachedFetchEntry {
  fetchedAtMs: number;
  lastFetchedAt: string;
}

const repoFetchCache = new Map<string, CachedFetchEntry>();
const inFlightFetches = new Map<string, Promise<GitFetchResponse>>();

export function clearGitFetchCache(): void {
  repoFetchCache.clear();
  inFlightFetches.clear();
}

export function getRepoLastFetchedAt(
  reposRoot: string,
  repoName: string,
  remote = "origin"
): string | null {
  try {
    const repoReal = resolveRepoPath(reposRoot, repoName);
    return repoFetchCache.get(`${repoReal}:${remote}`)?.lastFetchedAt ?? null;
  } catch {
    return null;
  }
}

export interface GitHubHttpResponse {
  status: number;
  json<T = unknown>(): Promise<T>;
  text(): Promise<string>;
}

export type GitHubFetchTransport = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
  }
) => Promise<GitHubHttpResponse>;

export interface GitHubBrokerOptions {
  pat?: string;
  apiBaseUrl?: string;
  authorName?: string;
  authorEmail?: string;
  transport?: GitHubFetchTransport;
}

export type GitHubBrokerErrorCode =
  | "bad_request"
  | "tier2_confirmation_required"
  | "not_found"
  | "conflict"
  | "invalid_remote"
  | "github_not_configured"
  | "github_api_error"
  | "git_error";

export function redactCredentials(text: string, pat?: string): string {
  let cleaned = text;
  if (pat && pat.trim().length > 0) {
    const token = pat.trim();
    const basicToken = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
    cleaned = cleaned.split(token).join("[REDACTED_PAT]");
    cleaned = cleaned.split(basicToken).join("[REDACTED_AUTH]");
  }
  cleaned = cleaned
    .replace(/github_pat_[A-Za-z0-9_]+/g, "[REDACTED_PAT]")
    .replace(/gh[pousr]_[A-Za-z0-9_]+/g, "[REDACTED_PAT]")
    .replace(/Authorization:\s*(?:Basic|Bearer)\s+[^\s"']+/gi, "Authorization: [REDACTED]");
  return cleaned;
}

export class GitHubBrokerError extends Error {
  readonly code: GitHubBrokerErrorCode;
  readonly status: 400 | 403 | 404 | 409 | 500 | 502 | 503;

  constructor(
    code: GitHubBrokerErrorCode,
    message: string,
    status: 400 | 403 | 404 | 409 | 500 | 502 | 503,
    pat?: string
  ) {
    super(redactCredentials(message, pat));
    this.name = "GitHubBrokerError";
    this.code = code;
    this.status = status;
  }
}

function defaultTransport(): GitHubFetchTransport {
  return async (url, init) => {
    const res = await fetch(url, init);
    return {
      status: res.status,
      json: <T>() => res.json() as Promise<T>,
      text: () => res.text()
    };
  };
}

interface GitExecOutput {
  stdout: string;
  stderr: string;
  exitCode: number;
}

async function execGit(
  cwd: string,
  args: string[],
  pat?: string,
  timeoutMs: number = GIT_TIMEOUT_MS
): Promise<GitExecOutput> {
  try {
    const { stdout, stderr } = await execFileAsync("git", args, {
      cwd,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_ASKPASS: "",
        SSH_ASKPASS: "",
        LC_ALL: "C"
      },
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: GIT_MAX_BUFFER
    });
    return {
      stdout: redactCredentials(stdout, pat),
      stderr: redactCredentials(stderr, pat),
      exitCode: 0
    };
  } catch (error) {
    const err = error as NodeJS.ErrnoException & {
      stdout?: string;
      stderr?: string;
      status?: number;
      code?: number | string;
    };
    const exitCode =
      typeof err.code === "number"
        ? err.code
        : typeof err.status === "number"
          ? err.status
          : 1;
    if (typeof err.stdout === "string" || typeof err.stderr === "string") {
      return {
        stdout: redactCredentials(err.stdout ?? "", pat),
        stderr: redactCredentials(err.stderr ?? "", pat),
        exitCode
      };
    }
    throw new GitHubBrokerError("git_error", err.message, 500, pat);
  }
}

function resolveValidatedRepo(reposRoot: string, repoName: string, pat?: string): string {
  try {
    return resolveRepoPath(reposRoot, repoName);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Invalid repository";
    if (error instanceof RepoPathError && message.startsWith("Repository not found:")) {
      throw new GitHubBrokerError("not_found", message, 404, pat);
    }
    throw new GitHubBrokerError("bad_request", message, 400, pat);
  }
}

export function parseGitHubRemoteUrl(
  remoteUrl: string
): { owner: string; repo: string } | null {
  const trimmed = remoteUrl.trim();
  const httpsMatch = /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (httpsMatch && httpsMatch[1] && httpsMatch[2]) {
    return { owner: httpsMatch[1], repo: httpsMatch[2] };
  }
  const sshMatch = /^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?$/i.exec(trimmed);
  if (sshMatch && sshMatch[1] && sshMatch[2]) {
    return { owner: sshMatch[1], repo: sshMatch[2] };
  }
  return null;
}

function isLocalBareRemoteUrl(remoteUrl: string): boolean {
  if (remoteUrl.startsWith("file://")) {
    const localPath = remoteUrl.slice("file://".length);
    return path.isAbsolute(localPath) && fs.existsSync(localPath);
  }
  return path.isAbsolute(remoteUrl) && fs.existsSync(remoteUrl);
}

async function readRemoteUrl(repoReal: string, remoteName: string, pat?: string): Promise<string | null> {
  const res = await execGit(repoReal, ["remote", "get-url", remoteName], pat);
  if (res.exitCode !== 0) {
    return null;
  }
  return res.stdout.trim() || null;
}

export async function getGitHubBrokerStatus(
  reposRoot: string,
  repoName: string,
  options: GitHubBrokerOptions = {}
): Promise<GitHubBrokerStatusResponse> {
  resolveValidatedRepo(reposRoot, repoName, options.pat);
  const status = await getGitStatus(reposRoot, repoName);
  const repoReal = resolveRepoPath(reposRoot, repoName);
  const remoteUrl = await readRemoteUrl(repoReal, "origin", options.pat);
  const githubRepo = remoteUrl ? parseGitHubRemoteUrl(remoteUrl) : null;
  const configured = Boolean(options.pat && options.pat.trim().length > 0);

  return {
    configured,
    repoName,
    branch: status.branch,
    remoteUrl: remoteUrl ? redactCredentials(remoteUrl, options.pat) : null,
    githubRepo,
    canCommit: !status.clean,
    canPush: Boolean(status.branch && remoteUrl && (isLocalBareRemoteUrl(remoteUrl) || (githubRepo && configured))),
    canCreatePr: Boolean(status.branch && githubRepo && configured)
  };
}

export async function commitRepoChanges(
  reposRoot: string,
  repoName: string,
  input: GitCommitRequest,
  options: GitHubBrokerOptions = {}
): Promise<GitCommitResponse> {
  if (input.confirmTier2 !== true) {
    throw new GitHubBrokerError(
      "tier2_confirmation_required",
      "Tier-2 user confirmation is required to commit changes",
      403,
      options.pat
    );
  }
  const message = typeof input.message === "string" ? input.message.trim() : "";
  if (!message) {
    throw new GitHubBrokerError("bad_request", "Commit message must not be empty", 400, options.pat);
  }

  const repoReal = resolveValidatedRepo(reposRoot, repoName, options.pat);
  const statusBefore = await getGitStatus(reposRoot, repoName);
  if (statusBefore.files.length === 0) {
    throw new GitHubBrokerError("conflict", "No repository changes to commit", 409, options.pat);
  }

  // Stage only non-dotfile paths discovered by getGitStatus (protects .env secrets).
  const safePaths: string[] = [];
  for (const file of statusBefore.files) {
    safePaths.push(file.path);
    if (file.oldPath) {
      safePaths.push(file.oldPath);
    }
  }
  const addRes = await execGit(repoReal, ["add", "-A", "--", ...safePaths], options.pat);
  if (addRes.exitCode !== 0) {
    throw new GitHubBrokerError("git_error", addRes.stderr.trim() || "git add failed", 500, options.pat);
  }

  const authorName = options.authorName?.trim() || "System Relay Agent";
  const authorEmail = options.authorEmail?.trim() || "relay@local";
  const commitRes = await execGit(
    repoReal,
    ["-c", `user.name=${authorName}`, "-c", `user.email=${authorEmail}`, "commit", "-m", message],
    options.pat
  );
  if (commitRes.exitCode !== 0) {
    const reason = (commitRes.stderr || commitRes.stdout).trim();
    throw new GitHubBrokerError("git_error", reason || "git commit failed", 500, options.pat);
  }

  const hashRes = await execGit(repoReal, ["rev-parse", "HEAD"], options.pat);
  const commitHash = hashRes.stdout.trim();
  const updatedStatus = await getGitStatus(reposRoot, repoName);

  return {
    repoName,
    branch: updatedStatus.branch,
    commitHash,
    shortHash: commitHash.slice(0, 7),
    message,
    status: updatedStatus
  };
}

export async function pushRepoBranch(
  reposRoot: string,
  repoName: string,
  input: GitPushRequest,
  options: GitHubBrokerOptions = {}
): Promise<GitPushResponse> {
  if (input.confirmTier2 !== true) {
    throw new GitHubBrokerError(
      "tier2_confirmation_required",
      "Tier-2 user confirmation is required to push branch changes",
      403,
      options.pat
    );
  }

  const remote = (input.remote?.trim() || "origin");
  if (!REMOTE_NAME_REGEX.test(remote)) {
    throw new GitHubBrokerError("bad_request", `Invalid remote name "${remote}"`, 400, options.pat);
  }

  const repoReal = resolveValidatedRepo(reposRoot, repoName, options.pat);
  const statusBefore = await getGitStatus(reposRoot, repoName);
  const targetBranch = input.branch?.trim() || statusBefore.branch;
  if (!targetBranch) {
    throw new GitHubBrokerError(
      "conflict",
      "Cannot push while repository is on detached HEAD",
      409,
      options.pat
    );
  }
  if (!BRANCH_NAME_REGEX.test(targetBranch) || targetBranch.startsWith("-")) {
    throw new GitHubBrokerError("bad_request", `Invalid branch name "${targetBranch}"`, 400, options.pat);
  }

  const remoteUrl = await readRemoteUrl(repoReal, remote, options.pat);
  if (!remoteUrl) {
    throw new GitHubBrokerError(
      "invalid_remote",
      `Remote "${remote}" is not configured for repository "${repoName}"`,
      400,
      options.pat
    );
  }

  const isLocalBare = isLocalBareRemoteUrl(remoteUrl);
  const githubRepo = parseGitHubRemoteUrl(remoteUrl);
  if (!isLocalBare && !githubRepo) {
    throw new GitHubBrokerError(
      "invalid_remote",
      `Remote "${remote}" must target github.com or an approved local bare repo`,
      400,
      options.pat
    );
  }

  const pushConfigArgs: string[] = [];
  if (!isLocalBare) {
    if (!options.pat || !options.pat.trim()) {
      throw new GitHubBrokerError(
        "github_not_configured",
        "Host GITHUB_PAT is not configured for remote push",
        503,
        options.pat
      );
    }
    if (!remoteUrl.startsWith("https://")) {
      throw new GitHubBrokerError(
        "invalid_remote",
        `GitHub PAT broker pushes require HTTPS remote URL, got "${remoteUrl}"`,
        400,
        options.pat
      );
    }
    const basicAuth = Buffer.from(`x-access-token:${options.pat.trim()}`, "utf8").toString("base64");
    pushConfigArgs.push(
      "-c",
      "credential.helper=",
      "-c",
      `http.extraheader=Authorization: Basic ${basicAuth}`
    );
  }

  const pushArgs = [...pushConfigArgs, "push"];
  if (input.setUpstream !== false) {
    pushArgs.push("-u");
  }
  pushArgs.push(remote, targetBranch);

  const pushRes = await execGit(repoReal, pushArgs, options.pat);
  if (pushRes.exitCode !== 0) {
    const detail = (pushRes.stderr || pushRes.stdout).trim() || "git push failed";
    throw new GitHubBrokerError("git_error", detail, 502, options.pat);
  }

  const updatedStatus = await getGitStatus(reposRoot, repoName);
  return {
    repoName,
    remote,
    branch: targetBranch,
    output: (pushRes.stderr || pushRes.stdout).trim() || `Pushed ${targetBranch} to ${remote}`,
    status: updatedStatus
  };
}

function buildHttpsAuthGitArgs(remoteUrl: string, pat?: string): string[] {
  const trimmedPat = pat?.trim();
  if (!trimmedPat || !remoteUrl.startsWith("https://")) {
    return [];
  }
  const basicAuth = Buffer.from(`x-access-token:${trimmedPat}`, "utf8").toString("base64");
  return [
    "-c",
    "credential.helper=",
    "-c",
    `http.extraheader=Authorization: Basic ${basicAuth}`
  ];
}

export async function fetchRepoRemote(
  reposRoot: string,
  repoName: string,
  input: GitFetchRequest = {},
  options: GitHubBrokerOptions & { ttlMs?: number } = {}
): Promise<GitFetchResponse> {
  const remote = input.remote?.trim() || "origin";
  if (!REMOTE_NAME_REGEX.test(remote)) {
    throw new GitHubBrokerError("bad_request", `Invalid remote name "${remote}"`, 400, options.pat);
  }

  const repoReal = resolveValidatedRepo(reposRoot, repoName, options.pat);
  const cacheKey = `${repoReal}:${remote}`;
  const ttlMs = options.ttlMs ?? DEFAULT_FETCH_TTL_MS;
  const cachedEntry = repoFetchCache.get(cacheKey);
  if (!input.force && cachedEntry && Date.now() - cachedEntry.fetchedAtMs < ttlMs) {
    const status = await getGitStatus(reposRoot, repoName);
    return {
      repoName,
      remote,
      fetched: false,
      cached: true,
      lastFetchedAt: cachedEntry.lastFetchedAt,
      status: {
        ...status,
        lastFetchedAt: cachedEntry.lastFetchedAt
      }
    };
  }

  const existingFlight = inFlightFetches.get(cacheKey);
  if (existingFlight) {
    return await existingFlight;
  }

  const runFetch = (async (): Promise<GitFetchResponse> => {
    const remoteUrl = await readRemoteUrl(repoReal, remote, options.pat);
    if (!remoteUrl) {
      // A local-only repo has nothing to fetch: report its status instead of failing every
      // background refresh. Push and pull still refuse a missing remote.
      return {
        repoName,
        remote,
        fetched: false,
        cached: false,
        lastFetchedAt: null,
        noRemote: true,
        status: await getGitStatus(reposRoot, repoName)
      };
    }

    const isLocalBare = isLocalBareRemoteUrl(remoteUrl);
    const githubRepo = parseGitHubRemoteUrl(remoteUrl);
    if (!isLocalBare && !githubRepo) {
      throw new GitHubBrokerError(
        "invalid_remote",
        `Remote "${remote}" must target github.com or an approved local bare repo`,
        400,
        options.pat
      );
    }

    const authArgs = isLocalBare ? [] : buildHttpsAuthGitArgs(remoteUrl, options.pat);
    const fetchRes = await execGit(repoReal, [...authArgs, "fetch", "--prune", remote], options.pat);
    if (fetchRes.exitCode !== 0) {
      const detail = (fetchRes.stderr || fetchRes.stdout).trim() || "git fetch failed";
      throw new GitHubBrokerError("git_error", detail, 502, options.pat);
    }

    const lastFetchedAt = new Date().toISOString();
    repoFetchCache.set(cacheKey, {
      fetchedAtMs: Date.now(),
      lastFetchedAt
    });

    const status = await getGitStatus(reposRoot, repoName);
    return {
      repoName,
      remote,
      fetched: true,
      cached: false,
      lastFetchedAt,
      status: {
        ...status,
        lastFetchedAt
      }
    };
  })();

  inFlightFetches.set(cacheKey, runFetch);
  try {
    return await runFetch;
  } finally {
    inFlightFetches.delete(cacheKey);
  }
}

export async function pullRepoFastForward(
  reposRoot: string,
  repoName: string,
  input: GitPullRequest = {},
  options: GitHubBrokerOptions = {}
): Promise<GitPullResponse> {
  const remote = input.remote?.trim() || "origin";
  if (!REMOTE_NAME_REGEX.test(remote)) {
    throw new GitHubBrokerError("bad_request", `Invalid remote name "${remote}"`, 400, options.pat);
  }

  const repoReal = resolveValidatedRepo(reposRoot, repoName, options.pat);
  const statusBefore = await getGitStatus(reposRoot, repoName);

  if (!statusBefore.clean) {
    throw new GitHubBrokerError(
      "conflict",
      "Cannot fast-forward pull while repository has uncommitted changes",
      409,
      options.pat
    );
  }
  if (!statusBefore.branch) {
    throw new GitHubBrokerError(
      "conflict",
      "Cannot pull while repository is on detached HEAD",
      409,
      options.pat
    );
  }
  if (!statusBefore.upstream) {
    throw new GitHubBrokerError(
      "conflict",
      "Current branch has no upstream tracking branch",
      409,
      options.pat
    );
  }

  const remoteUrl = await readRemoteUrl(repoReal, remote, options.pat);
  if (!remoteUrl) {
    throw new GitHubBrokerError(
      "invalid_remote",
      `Remote "${remote}" is not configured for repository "${repoName}"`,
      400,
      options.pat
    );
  }

  const isLocalBare = isLocalBareRemoteUrl(remoteUrl);
  const githubRepo = parseGitHubRemoteUrl(remoteUrl);
  if (!isLocalBare && !githubRepo) {
    throw new GitHubBrokerError(
      "invalid_remote",
      `Remote "${remote}" must target github.com or an approved local bare repo`,
      400,
      options.pat
    );
  }

  const authArgs = isLocalBare ? [] : buildHttpsAuthGitArgs(remoteUrl, options.pat);
  const pullRes = await execGit(
    repoReal,
    [...authArgs, "pull", "--ff-only", remote, statusBefore.branch],
    options.pat
  );
  if (pullRes.exitCode !== 0) {
    const detail = (pullRes.stderr || pullRes.stdout).trim() || "git pull --ff-only failed";
    if (/not possible to fast-forward|diverging|divergent/i.test(detail)) {
      throw new GitHubBrokerError("conflict", detail, 409, options.pat);
    }
    throw new GitHubBrokerError("git_error", detail, 502, options.pat);
  }

  const nowIso = new Date().toISOString();
  repoFetchCache.set(`${repoReal}:${remote}`, {
    fetchedAtMs: Date.now(),
    lastFetchedAt: nowIso
  });

  const updatedStatus = await getGitStatus(reposRoot, repoName);
  const output = (pullRes.stdout || pullRes.stderr).trim() || "Already up to date.";
  return {
    repoName,
    remote,
    branch: statusBefore.branch,
    updated: updatedStatus.headCommit !== statusBefore.headCommit,
    output,
    status: {
      ...updatedStatus,
      lastFetchedAt: nowIso
    }
  };
}

interface RawGitHubPr {
  number: number;
  title: string;
  body: string | null;
  state: string;
  html_url: string;
  head?: { ref?: string };
  base?: { ref?: string };
  draft?: boolean;
}

function mapPullRequestSummary(raw: RawGitHubPr): GitHubPullRequestSummary {
  return {
    number: raw.number,
    title: raw.title,
    body: raw.body ?? "",
    state: raw.state,
    htmlUrl: raw.html_url,
    head: raw.head?.ref ?? "",
    base: raw.base?.ref ?? "",
    draft: Boolean(raw.draft)
  };
}

export async function upsertGitHubPullRequest(
  reposRoot: string,
  repoName: string,
  input: UpsertPullRequestRequest,
  options: GitHubBrokerOptions = {}
): Promise<UpsertPullRequestResponse> {
  if (input.confirmTier2 !== true) {
    throw new GitHubBrokerError(
      "tier2_confirmation_required",
      "Tier-2 user confirmation is required to create or update a Pull Request",
      403,
      options.pat
    );
  }
  const pat = options.pat?.trim();
  if (!pat) {
    throw new GitHubBrokerError(
      "github_not_configured",
      "Host GITHUB_PAT is not configured",
      503,
      options.pat
    );
  }

  const title = typeof input.title === "string" ? input.title.trim() : "";
  if (!title) {
    throw new GitHubBrokerError("bad_request", "Pull Request title is required", 400, pat);
  }

  const repoReal = resolveValidatedRepo(reposRoot, repoName, pat);
  const status = await getGitStatus(reposRoot, repoName);
  const head = input.head?.trim() || status.branch;
  const base = input.base?.trim() || "main";
  if (!head) {
    throw new GitHubBrokerError(
      "conflict",
      "Cannot create Pull Request from detached HEAD",
      409,
      pat
    );
  }
  if (head === base) {
    throw new GitHubBrokerError(
      "bad_request",
      `Pull Request head branch "${head}" must differ from base branch "${base}"`,
      400,
      pat
    );
  }

  const remoteUrl = await readRemoteUrl(repoReal, "origin", pat);
  const githubRepo = remoteUrl ? parseGitHubRemoteUrl(remoteUrl) : null;
  if (!githubRepo) {
    throw new GitHubBrokerError(
      "invalid_remote",
      "Repository 'origin' remote is missing or is not a github.com repository",
      400,
      pat
    );
  }

  const apiBase = (options.apiBaseUrl?.trim() || "https://api.github.com").replace(/\/+$/, "");
  const transport = options.transport ?? defaultTransport();
  const headers = {
    Authorization: `Bearer ${pat}`,
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "system-relay-agent"
  };

  const listQuery = new URLSearchParams({
    state: "open",
    head: `${githubRepo.owner}:${head}`
  });
  const listUrl = `${apiBase}/repos/${encodeURIComponent(githubRepo.owner)}/${encodeURIComponent(githubRepo.repo)}/pulls?${listQuery.toString()}`;
  const listRes = await transport(listUrl, { method: "GET", headers });
  if (listRes.status < 200 || listRes.status >= 300) {
    const errText = await listRes.text().catch(() => "");
    throw new GitHubBrokerError(
      "github_api_error",
      `GitHub API error (${listRes.status}) while checking open PRs: ${errText}`,
      502,
      pat
    );
  }

  const openPrs = (await listRes.json<RawGitHubPr[]>()) ?? [];
  const existing = openPrs[0];
  const prBody = typeof input.body === "string" ? input.body : "";

  if (existing) {
    const updateUrl = `${apiBase}/repos/${encodeURIComponent(githubRepo.owner)}/${encodeURIComponent(githubRepo.repo)}/pulls/${existing.number}`;
    const patchRes = await transport(updateUrl, {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        title,
        body: prBody,
        base
      })
    });
    if (patchRes.status < 200 || patchRes.status >= 300) {
      const errText = await patchRes.text().catch(() => "");
      throw new GitHubBrokerError(
        "github_api_error",
        `GitHub API error (${patchRes.status}) updating PR #${existing.number}: ${errText}`,
        502,
        pat
      );
    }
    const updated = await patchRes.json<RawGitHubPr>();
    return {
      action: "updated",
      pullRequest: mapPullRequestSummary(updated)
    };
  }

  const createUrl = `${apiBase}/repos/${encodeURIComponent(githubRepo.owner)}/${encodeURIComponent(githubRepo.repo)}/pulls`;
  const createRes = await transport(createUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({
      title,
      body: prBody,
      head,
      base,
      draft: Boolean(input.draft)
    })
  });
  if (createRes.status < 200 || createRes.status >= 300) {
    const errText = await createRes.text().catch(() => "");
    throw new GitHubBrokerError(
      "github_api_error",
      `GitHub API error (${createRes.status}) creating PR: ${errText}`,
      502,
      pat
    );
  }
  const created = await createRes.json<RawGitHubPr>();
  return {
    action: "created",
    pullRequest: mapPullRequestSummary(created)
  };
}

const GIT_CLONE_TIMEOUT_MS = 60_000;
const OWNER_REPO_SHORTHAND_REGEX = /^([a-zA-Z0-9._-]+)\/([a-zA-Z0-9._-]+?)(?:\.git)?$/;

function normalizeGitHubCloneUrl(rawUrl: string, pat?: string): {
  remoteUrl: string;
  githubRepo: { owner: string; repo: string };
} {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new GitHubBrokerError("bad_request", "Repository URL is required", 400, pat);
  }
  const shorthand = OWNER_REPO_SHORTHAND_REGEX.exec(trimmed);
  if (shorthand && shorthand[1] && shorthand[2]) {
    const owner = shorthand[1];
    const repo = shorthand[2];
    return {
      remoteUrl: `https://github.com/${owner}/${repo}.git`,
      githubRepo: { owner, repo }
    };
  }
  const parsed = parseGitHubRemoteUrl(trimmed);
  if (!parsed || !trimmed.startsWith("https://")) {
    throw new GitHubBrokerError(
      "invalid_remote",
      "Repository URL must be an HTTPS github.com URL or owner/repo shorthand",
      400,
      pat
    );
  }
  return {
    remoteUrl: `https://github.com/${parsed.owner}/${parsed.repo}.git`,
    githubRepo: parsed
  };
}

function ensureReposRootReal(reposRoot: string, pat?: string): string {
  try {
    fs.mkdirSync(reposRoot, { recursive: true });
    const rootReal = fs.realpathSync(reposRoot);
    if (!fs.statSync(rootReal).isDirectory()) {
      throw new GitHubBrokerError("bad_request", `reposRoot is not a directory: "${reposRoot}"`, 400, pat);
    }
    return rootReal;
  } catch (error) {
    if (error instanceof GitHubBrokerError) {
      throw error;
    }
    throw new GitHubBrokerError("git_error", `Unable to access reposRoot: "${reposRoot}"`, 500, pat);
  }
}

function validateTargetRepoSlot(reposRoot: string, repoName: string, pat?: string): {
  rootReal: string;
  targetPath: string;
} {
  try {
    assertValidRepoName(repoName);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Invalid repository name";
    throw new GitHubBrokerError("bad_request", message, 400, pat);
  }
  const rootReal = ensureReposRootReal(reposRoot, pat);
  const targetPath = path.join(rootReal, repoName);
  if (path.dirname(targetPath) !== rootReal) {
    throw new GitHubBrokerError("bad_request", `Repository path escapes reposRoot: "${repoName}"`, 400, pat);
  }
  if (fs.existsSync(targetPath)) {
    throw new GitHubBrokerError("conflict", `Repository "${repoName}" already exists`, 409, pat);
  }
  return { rootReal, targetPath };
}

export async function cloneGitHubRepo(
  reposRoot: string,
  input: CloneRepoRequest,
  options: GitHubBrokerOptions = {}
): Promise<CloneRepoResponse> {
  const { remoteUrl, githubRepo } = normalizeGitHubCloneUrl(input.url, options.pat);
  const repoName = (input.repoName?.trim() || githubRepo.repo).replace(/\.git$/i, "");
  const branch = input.branch?.trim();
  if (branch && (!BRANCH_NAME_REGEX.test(branch) || branch.startsWith("-"))) {
    throw new GitHubBrokerError("bad_request", `Invalid branch name "${branch}"`, 400, options.pat);
  }

  const { rootReal, targetPath } = validateTargetRepoSlot(reposRoot, repoName, options.pat);
  const authArgs = buildHttpsAuthGitArgs(remoteUrl, options.pat);
  const cloneArgs = [...authArgs, "clone"];
  if (branch) {
    cloneArgs.push("--branch", branch);
  }
  cloneArgs.push(remoteUrl, targetPath);

  const cloneRes = await execGit(rootReal, cloneArgs, options.pat, GIT_CLONE_TIMEOUT_MS);
  if (cloneRes.exitCode !== 0) {
    fs.rmSync(targetPath, { recursive: true, force: true });
    const detail = (cloneRes.stderr || cloneRes.stdout).trim() || "git clone failed";
    throw new GitHubBrokerError("git_error", detail, 502, options.pat);
  }

  const status = await getGitStatus(reposRoot, repoName);
  return {
    repo: { name: repoName },
    remoteUrl,
    branch: status.branch
  };
}

interface RawGitHubCreatedRepo {
  name: string;
  clone_url: string;
  owner?: { login?: string };
}

export async function initGitHubRepo(
  reposRoot: string,
  input: InitRepoRequest,
  options: GitHubBrokerOptions = {}
): Promise<InitRepoResponse> {
  const repoName = typeof input.repoName === "string" ? input.repoName.trim() : "";
  const defaultBranch = input.defaultBranch?.trim() || "main";
  if (!BRANCH_NAME_REGEX.test(defaultBranch) || defaultBranch.startsWith("-")) {
    throw new GitHubBrokerError("bad_request", `Invalid branch name "${defaultBranch}"`, 400, options.pat);
  }

  const shouldCreateGitHubRepo = Boolean(input.createGitHubRepo);
  const shouldInitialCommit = Boolean(input.initialCommit || input.pushInitial);
  const shouldPushInitial = Boolean(input.pushInitial);

  if (shouldPushInitial && input.confirmTier2 !== true) {
    throw new GitHubBrokerError(
      "tier2_confirmation_required",
      "Tier-2 user confirmation is required to push the initial commit to GitHub",
      403,
      options.pat
    );
  }

  let remoteUrl: string | null = null;
  let githubRepo: { owner: string; repo: string } | null = null;

  if (shouldCreateGitHubRepo) {
    const pat = options.pat?.trim();
    if (!pat) {
      throw new GitHubBrokerError(
        "github_not_configured",
        "Host GITHUB_PAT is not configured to create a GitHub repository",
        503,
        options.pat
      );
    }
    const { targetPath: _unused } = validateTargetRepoSlot(reposRoot, repoName, pat);
    void _unused;

    const apiBase = (options.apiBaseUrl?.trim() || "https://api.github.com").replace(/\/+$/, "");
    const transport = options.transport ?? defaultTransport();
    const createRes = await transport(`${apiBase}/user/repos`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${pat}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "system-relay-agent"
      },
      body: JSON.stringify({
        name: repoName,
        private: input.privateRepo !== false,
        ...(input.description?.trim() ? { description: input.description.trim() } : {}),
        auto_init: false
      })
    });
    if (createRes.status < 200 || createRes.status >= 300) {
      const errText = await createRes.text().catch(() => "");
      throw new GitHubBrokerError(
        "github_api_error",
        `GitHub API error (${createRes.status}) creating repository: ${errText}`,
        502,
        pat
      );
    }
    const created = await createRes.json<RawGitHubCreatedRepo>();
    remoteUrl = created.clone_url;
    githubRepo = parseGitHubRemoteUrl(created.clone_url) ?? {
      owner: created.owner?.login ?? "",
      repo: created.name || repoName
    };
  } else if (input.remoteUrl?.trim()) {
    const normalized = normalizeGitHubCloneUrl(input.remoteUrl, options.pat);
    remoteUrl = normalized.remoteUrl;
    githubRepo = normalized.githubRepo;
  }

  if (shouldPushInitial && !remoteUrl) {
    throw new GitHubBrokerError(
      "invalid_remote",
      "A GitHub remote is required to push the initial commit",
      400,
      options.pat
    );
  }

  const { targetPath } = validateTargetRepoSlot(reposRoot, repoName, options.pat);
  fs.mkdirSync(targetPath, { recursive: false });

  try {
    const initRes = await execGit(targetPath, ["init", "-b", defaultBranch], options.pat);
    if (initRes.exitCode !== 0) {
      const fallbackInit = await execGit(targetPath, ["init"], options.pat);
      if (fallbackInit.exitCode !== 0) {
        throw new GitHubBrokerError(
          "git_error",
          (fallbackInit.stderr || fallbackInit.stdout).trim() || "git init failed",
          500,
          options.pat
        );
      }
      await execGit(targetPath, ["checkout", "-b", defaultBranch], options.pat);
    }

    if (remoteUrl) {
      const remoteRes = await execGit(targetPath, ["remote", "add", "origin", remoteUrl], options.pat);
      if (remoteRes.exitCode !== 0) {
        throw new GitHubBrokerError(
          "git_error",
          (remoteRes.stderr || remoteRes.stdout).trim() || "git remote add failed",
          500,
          options.pat
        );
      }
    }

    let initialCommitHash: string | null = null;
    if (shouldInitialCommit) {
      const readmePath = path.join(targetPath, "README.md");
      if (!fs.existsSync(readmePath)) {
        const title = `# ${repoName}\n`;
        const desc = input.description?.trim() ? `\n${input.description.trim()}\n` : "";
        fs.writeFileSync(readmePath, `${title}${desc}`, "utf8");
      }
      const addRes = await execGit(targetPath, ["add", "README.md"], options.pat);
      if (addRes.exitCode !== 0) {
        throw new GitHubBrokerError(
          "git_error",
          (addRes.stderr || addRes.stdout).trim() || "git add failed",
          500,
          options.pat
        );
      }
      const authorName = options.authorName?.trim() || "System Relay Agent";
      const authorEmail = options.authorEmail?.trim() || "relay@local";
      const commitRes = await execGit(
        targetPath,
        [
          "-c",
          `user.name=${authorName}`,
          "-c",
          `user.email=${authorEmail}`,
          "commit",
          "-m",
          "Initial commit"
        ],
        options.pat
      );
      if (commitRes.exitCode !== 0) {
        throw new GitHubBrokerError(
          "git_error",
          (commitRes.stderr || commitRes.stdout).trim() || "git commit failed",
          500,
          options.pat
        );
      }
      const hashRes = await execGit(targetPath, ["rev-parse", "HEAD"], options.pat);
      initialCommitHash = hashRes.stdout.trim() || null;
    }

    let pushed = false;
    if (shouldPushInitial && remoteUrl && initialCommitHash) {
      await pushRepoBranch(
        reposRoot,
        repoName,
        {
          remote: "origin",
          branch: defaultBranch,
          setUpstream: true,
          confirmTier2: true
        },
        options
      );
      pushed = true;
    }

    return {
      repo: { name: repoName },
      branch: defaultBranch,
      remoteUrl,
      githubRepo,
      initialCommitHash,
      pushed
    };
  } catch (error) {
    fs.rmSync(targetPath, { recursive: true, force: true });
    throw error;
  }
}
