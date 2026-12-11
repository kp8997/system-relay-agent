import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { LocalSkillSavePreview } from "./skillsManager.js";
import type {
  BrokerGrantScope,
  DocumentRecord,
  SessionAutonomy,
  SessionRecord,
  TaskAutonomy,
  TaskRecord,
  VerificationJobRecord,
  VerificationKind,
  VerificationState
} from "../shared/chat.js";
import {
  BRAIN_NOTE_KINDS,
  type BrainNoteKind,
  type BrainNoteRecord,
  type MemoryItemRecord,
  type MemoryRelatedResponse,
  type MemorySearchResponse,
  type MemorySearchScope,
  type MemorySimilarResponse
} from "../shared/memory.js";
import type { RelayDatabase } from "./db.js";
import {
  DEFAULT_LOG_TAIL,
  DockerLogError,
  MAX_LOG_TAIL,
  type DockerLogReadInput,
  type DockerLogReadResult
} from "./dockerLogs.js";
import type { SecretRedactor } from "./redactor.js";
import { canViewMemoryItem, viewerForSession, type MemoryViewer } from "./memoryVisibility.js";

/**
 * Plan 28: brokered relay diagnostics and safe repo actions over a dedicated Unix socket.
 *
 * Sandboxes never mount `relay.db` or `/var/run/docker.sock` and never share `egress_control`.
 * Instead each sandbox receives `RELAY_BROKER_TOKEN=<sessionId>:<hmac>` and talks to this broker,
 * which authenticates the session, enforces repo/admin scope, scrubs secrets fail-closed, and
 * records every request in `broker_audit`.
 */

export const DEFAULT_BROKER_SOCKET = "/run/relay-broker/broker.sock";
export const DEFAULT_SANDBOX_BROKER_VOLUME = "system-relay-agent-broker";
export const CONTAINER_BROKER_DIR = "/run/relay-broker";
export const CONTAINER_BROKER_SOCKET = "/run/relay-broker/broker.sock";

export const BROKER_ADMIN_SCOPE: BrokerGrantScope = "admin_read";
export const BROKER_ADMIN_SESSION_GRANT = "broker:admin_read";
export const BROKER_ACTIONS_SESSION_GRANT = "broker:actions";
export const BROKER_PROMPT_TIMEOUT_MS = 120_000;
export const BROKER_ONCE_GRANT_MS = 10 * 60_000;
export const MAX_OPEN_BROKER_PROMPTS = 3;
export const VERIFY_COOLDOWN_MS = 30_000;
export const VERIFY_HOURLY_LIMIT = 10;
export const TASK_RUN_WINDOW_MS = 10 * 60_000;
export const TASK_RUN_WINDOW_LIMIT = 5;
export const PENDING_ACTION_ALLOWANCE_TTL_MS = 60_000;

export type BrokerPromptDecision = "approve" | "approve_session" | "approve_repo" | "deny" | "timeout";

export function autonomyRank(level: SessionAutonomy | TaskAutonomy): 0 | 1 | 2 {
  if (level === "full") return 2;
  if (level === "auto" || level === "auto_edits") return 1;
  return 0;
}

const VERIFICATION_STATES = new Set<VerificationState>([
  "queued",
  "running",
  "passed",
  "failed",
  "error"
]);

const MAX_BODY_BYTES = 16_384;
/** `relay-ctl skill save` sends a whole skill folder (text files, at most MAX_SAVED_SKILL_BYTES). */
const MAX_SKILL_SAVE_BODY_BYTES = 768 * 1024;

export interface BrokerIdentity {
  tokenFor(sessionId: string): string;
  bearerFor(sessionId: string): string;
  verify(sessionId: string, token: string): boolean;
  parseBearer(header: string | undefined): { sessionId: string; token: string } | null;
}

export function createBrokerIdentity(secret: string): BrokerIdentity {
  const tokenFor = (sessionId: string) =>
    crypto.createHmac("sha256", secret).update(sessionId).digest("hex").slice(0, 40);

  return {
    tokenFor,
    bearerFor(sessionId: string) {
      return `${sessionId}:${tokenFor(sessionId)}`;
    },
    verify(sessionId: string, token: string) {
      if (!sessionId || !token) {
        return false;
      }
      const expected = Buffer.from(tokenFor(sessionId), "utf8");
      const given = Buffer.from(token, "utf8");
      return expected.length === given.length && crypto.timingSafeEqual(expected, given);
    },
    parseBearer(header: string | undefined) {
      if (!header) {
        return null;
      }
      const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
      if (!match) {
        return null;
      }
      const raw = match[1]!;
      const sep = raw.lastIndexOf(":");
      if (sep <= 0 || sep === raw.length - 1) {
        return null;
      }
      const sessionId = raw.slice(0, sep);
      const token = raw.slice(sep + 1);
      if (!sessionId || !token || /\s/.test(sessionId) || /\s/.test(token)) {
        return null;
      }
      return { sessionId, token };
    }
  };
}

export interface BrokerRequest {
  method: string;
  url: string;
  authorization?: string;
  body?: string;
}

export interface BrokerResponse {
  status: number;
  body: unknown;
}

export class BrokerRequestError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "BrokerRequestError";
    this.status = status;
    this.code = code;
  }
}

export interface RelayBrokerDeps {
  identity: BrokerIdentity;
  db: RelayDatabase;
  redactor: SecretRedactor;
  adminRepos?: ReadonlySet<string>;
  hasAdminGrant?: (sessionId: string, repoName: string | null) => boolean;
  promptAdminRead?: (input: {
    sessionId: string;
    repoName: string | null;
    reason: string;
  }) => Promise<BrokerPromptDecision>;
  readLogs?: (input: DockerLogReadInput) => Promise<DockerLogReadResult>;
  getMonitor?: () => Promise<{ metrics: unknown; repoImages: unknown[]; repoServices: unknown[] }>;
  getBackups?: (limit: number) => Promise<{ status: unknown; jobs: unknown[] }>;
  getProviders?: () => Promise<{ providers: unknown[] }>;
  startVerification?: (input: {
    sessionId: string;
    repoName: string;
    kind: VerificationKind;
    taskId: string | null;
  }) => VerificationJobRecord | Promise<VerificationJobRecord>;
  runTask?: (taskId: string) => TaskRecord | null;
  isTaskRunning?: (taskId: string) => boolean;
  stopTask?: (taskId: string) => Promise<TaskRecord | null>;
  promptAction?: (input: {
    sessionId: string;
    repoName: string | null;
    action: string;
    summary: string;
    /** Shown on the approval card: the file being changed and its diff. */
    preview?: { relativePath: string; unifiedDiff: string; files?: string[] };
  }) => Promise<BrokerPromptDecision>;
  /** Saving a skill globally (`relay-ctl skill save`); always asks the user first. */
  skills?: {
    preview(input: { name: string; files: unknown[] }): LocalSkillSavePreview;
    save(input: { name: string; files: unknown[] }): Promise<{ name: string; recycledCount: number }>;
  };
  promptTaskEscalation?: (input: {
    sessionId: string;
    repoName: string;
    taskId: string;
    taskTitle: string;
    taskAutonomy: TaskAutonomy;
    sessionAutonomy: SessionAutonomy | TaskAutonomy;
  }) => Promise<"approve" | "deny" | "timeout">;
  memory?: {
    enabled: boolean;
    search(params: {
      sessionId: string;
      query: string;
      scope: MemorySearchScope;
      /** Plan 48 D1: what this caller may see; applied before ranking. */
      viewer: MemoryViewer;
      includeSuperseded: boolean;
      limit: number;
    }): Promise<MemorySearchResponse>;
    getItem(id: string): Promise<MemoryItemRecord | null>;
    getRelated(
      id: string,
      options: { includeSuperseded: boolean; limit: number }
    ): Promise<MemoryRelatedResponse>;
    findSimilarBrainNotes(input: {
      title: string;
      content: string;
      limit?: number;
    }): Promise<MemorySimilarResponse>;
    proposeBrainNote(input: {
      sessionId: string;
      repoName: string | null;
      title: string;
      content: string;
      kind: BrainNoteKind;
      repos: string[];
      tags: string[];
      derivedFrom: string[];
      supersedes: string[];
      links: string[];
    }): Promise<{ note: BrainNoteRecord; document: DocumentRecord; commitHash: string }>;
  };
  now?: () => number;
}

export interface RelayBroker {
  handle(request: BrokerRequest): Promise<BrokerResponse>;
  recordDecision(
    sessionId: string,
    scope: BrokerGrantScope | "actions",
    decision: BrokerPromptDecision
  ): void;
  allowPendingAction(sessionId: string, actionKey: string): void;
}

interface CallerContext {
  session: SessionRecord;
  repoName: string | null;
  adminGranted: boolean;
  /** Plan 48 D2: an Ask Brain session — reads memory and sessions across every repository. */
  memoryAll: boolean;
}

function clampLimit(raw: string | null, defaultValue: number, max = 100): number {
  if (!raw) {
    return defaultValue;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return defaultValue;
  }
  return Math.min(max, parsed);
}

function isTruthyQuery(raw: string | null): boolean {
  return raw === "1" || raw === "true";
}

function serializeSessionSummary(session: SessionRecord) {
  return {
    id: session.id,
    repoName: session.repoName,
    providerId: session.providerId,
    mode: session.mode,
    model: session.model,
    title: session.title,
    origin: session.origin ?? "manual",
    taskId: session.taskId ?? null,
    taskState: session.taskState ?? null,
    autonomy: session.autonomy ?? "ask",
    createdAt: session.createdAt,
    updatedAt: session.updatedAt
  };
}

function decodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function createRelayBroker(deps: RelayBrokerDeps): RelayBroker {
  const now = deps.now ?? Date.now;
  const onceUntil = new Map<string, number>();
  const denied = new Set<string>();
  const inflight = new Map<string, Promise<BrokerPromptDecision>>();
  const pendingActions = new Map<string, number>();
  const verifyHistory = new Map<string, number[]>();
  const taskRunHistory = new Map<string, number[]>();
  const keyOf = (sessionId: string, scope: BrokerGrantScope | "actions") => `${sessionId}\n${scope}`;

  function allowPendingAction(sessionId: string, actionKey: string): void {
    pendingActions.set(`${sessionId}\n${actionKey}`, now() + PENDING_ACTION_ALLOWANCE_TTL_MS);
  }

  function consumePendingAction(sessionId: string, actionKey: string): boolean {
    const key = `${sessionId}\n${actionKey}`;
    const expiresAt = pendingActions.get(key);
    pendingActions.delete(key);
    return expiresAt !== undefined && expiresAt > now();
  }

  function effectiveCallerAutonomy(session: SessionRecord): SessionAutonomy | TaskAutonomy {
    if (session.origin === "auto" && session.taskId) {
      return deps.db.getTask(session.taskId)?.autonomy ?? "ask";
    }
    return session.autonomy ?? "ask";
  }

  function pruneWindow(map: Map<string, number[]>, sessionId: string, windowMs: number): number[] {
    const cutoff = now() - windowMs;
    const pruned = (map.get(sessionId) ?? []).filter((ts) => ts > cutoff);
    if (pruned.length === 0) {
      map.delete(sessionId);
    } else {
      map.set(sessionId, pruned);
    }
    return pruned;
  }

  function checkVerifyRateLimit(
    sessionId: string
  ): { retryAfterSeconds: number; message: string } | null {
    const stamps = pruneWindow(verifyHistory, sessionId, 3_600_000);
    const current = now();
    const latest = stamps.at(-1);
    if (latest !== undefined && current - latest < VERIFY_COOLDOWN_MS) {
      const retryAfterSeconds = Math.max(1, Math.ceil((VERIFY_COOLDOWN_MS - (current - latest)) / 1000));
      return {
        retryAfterSeconds,
        message: `Verification cooldown active; retry in ${retryAfterSeconds}s`
      };
    }
    if (stamps.length >= VERIFY_HOURLY_LIMIT) {
      const retryAfterSeconds = Math.max(1, Math.ceil((stamps[0]! + 3_600_000 - current) / 1000));
      return {
        retryAfterSeconds,
        message: `Verification hourly limit (${VERIFY_HOURLY_LIMIT}/hr) reached; retry in ${retryAfterSeconds}s`
      };
    }
    return null;
  }

  function checkTaskRunRateLimit(
    sessionId: string
  ): { retryAfterSeconds: number; message: string } | null {
    const stamps = pruneWindow(taskRunHistory, sessionId, TASK_RUN_WINDOW_MS);
    if (stamps.length >= TASK_RUN_WINDOW_LIMIT) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((stamps[0]! + TASK_RUN_WINDOW_MS - now()) / 1000)
      );
      return {
        retryAfterSeconds,
        message: `Task run limit (${TASK_RUN_WINDOW_LIMIT} per 10m) reached; retry in ${retryAfterSeconds}s`
      };
    }
    return null;
  }

  function recordStamp(map: Map<string, number[]>, sessionId: string): void {
    const list = map.get(sessionId) ?? [];
    list.push(now());
    map.set(sessionId, list);
  }

  async function ensureActionAuthorized(
    caller: CallerContext,
    actionKey: string,
    summary: string
  ): Promise<boolean> {
    if (autonomyRank(effectiveCallerAutonomy(caller.session)) >= 1) {
      return true;
    }
    if (consumePendingAction(caller.session.id, actionKey)) {
      return true;
    }
    if (deps.db.isToolApprovedForSession(caller.session.id, BROKER_ACTIONS_SESSION_GRANT)) {
      return true;
    }
    if (!deps.promptAction) {
      return false;
    }
    try {
      const decision = await deps.promptAction({
        sessionId: caller.session.id,
        repoName: caller.repoName,
        action: actionKey,
        summary
      });
      recordDecision(caller.session.id, "actions", decision);
      return decision === "approve" || decision === "approve_session";
    } catch {
      return false;
    }
  }

  /**
   * Plan 32 PR E: proposing a curated Second Brain note is always Tier B — it must never be
   * silently auto-approved by autonomy settings, session grants, or pending command grants.
   */
  async function ensureBrainNoteProposalApproved(
    caller: CallerContext,
    summary: string
  ): Promise<boolean> {
    if (!deps.promptAction) {
      return false;
    }
    try {
      const decision = await deps.promptAction({
        sessionId: caller.session.id,
        repoName: caller.repoName,
        action: "brain_note_propose",
        summary
      });
      return decision === "approve" || decision === "approve_session";
    } catch {
      return false;
    }
  }

  function memoryViewerFor(caller: CallerContext, allowAll: boolean): MemoryViewer {
    if (allowAll && caller.adminGranted) {
      return { kind: "all" };
    }
    return viewerForSession({
      id: caller.session.id,
      repoName: caller.repoName,
      memoryAccess: caller.session.memoryAccess
    });
  }

  function canAccessMemoryItem(
    caller: CallerContext,
    item: MemoryItemRecord,
    allowAll: boolean
  ): boolean {
    return canViewMemoryItem(memoryViewerFor(caller, allowAll), item);
  }

  function hasStoredAdminRead(sessionId: string, repoName: string | null): boolean {
    if (repoName !== null && deps.adminRepos?.has(repoName)) {
      return true;
    }
    const until = onceUntil.get(keyOf(sessionId, BROKER_ADMIN_SCOPE));
    if (until !== undefined && until > now()) {
      return true;
    }
    if (deps.db.isToolApprovedForSession(sessionId, BROKER_ADMIN_SESSION_GRANT)) {
      return true;
    }
    if (repoName !== null && deps.db.hasBrokerGrant(repoName, BROKER_ADMIN_SCOPE)) {
      return true;
    }
    return Boolean(deps.hasAdminGrant?.(sessionId, repoName));
  }

  function recordDecision(
    sessionId: string,
    scope: BrokerGrantScope | "actions",
    decision: BrokerPromptDecision
  ): void {
    const key = keyOf(sessionId, scope);
    if (decision === "approve") {
      onceUntil.set(key, now() + BROKER_ONCE_GRANT_MS);
      denied.delete(key);
    } else if (decision === "deny") {
      denied.add(key);
    } else if (decision === "approve_session" || decision === "approve_repo") {
      denied.delete(key);
    }
  }

  async function ensureAdminRead(caller: CallerContext, reason: string): Promise<boolean> {
    if (hasStoredAdminRead(caller.session.id, caller.repoName)) {
      caller.adminGranted = true;
      return true;
    }
    const key = keyOf(caller.session.id, BROKER_ADMIN_SCOPE);
    if (!deps.promptAdminRead || denied.has(key)) {
      return false;
    }
    let pending = inflight.get(key);
    if (!pending) {
      const open = [...inflight.keys()].filter((k) => k.startsWith(`${caller.session.id}\n`)).length;
      if (open >= MAX_OPEN_BROKER_PROMPTS) {
        return false;
      }
      pending = deps
        .promptAdminRead({ sessionId: caller.session.id, repoName: caller.repoName, reason })
        .then((decision) => {
          recordDecision(caller.session.id, BROKER_ADMIN_SCOPE, decision);
          return decision;
        });
      inflight.set(key, pending);
      void pending.finally(() => inflight.delete(key)).catch(() => {});
    }
    try {
      await pending;
    } catch {
      return false;
    }
    const allowed = hasStoredAdminRead(caller.session.id, caller.repoName);
    caller.adminGranted = allowed;
    return allowed;
  }

  function canAccessRepoResource(
    caller: CallerContext,
    resourceRepo: string | null,
    ownerSessionId: string | null
  ): boolean {
    if (caller.adminGranted) {
      return true;
    }
    if (caller.repoName !== null) {
      return resourceRepo === caller.repoName;
    }
    return ownerSessionId !== null && ownerSessionId === caller.session.id;
  }

  function recordAuditSafe(
    caller: CallerContext,
    action: string,
    scope: string,
    outcome: string,
    detail?: Record<string, unknown>
  ): void {
    try {
      deps.db.recordBrokerAudit({
        sessionId: caller.session.id,
        repoName: caller.repoName,
        action,
        scope,
        outcome,
        detail
      });
    } catch {
      // Audit logging must not block request handling.
    }
  }

  function respond(
    caller: CallerContext,
    action: string,
    status: number,
    scope: string,
    outcome: string,
    payload: unknown,
    auditDetail?: Record<string, unknown>
  ): BrokerResponse {
    try {
      const safeBody = deps.redactor.redactValue(payload);
      recordAuditSafe(caller, action, scope, outcome, auditDetail);
      return { status, body: safeBody };
    } catch {
      recordAuditSafe(caller, action, scope, "redaction_error", auditDetail);
      return {
        status: 500,
        body: { error: "redaction_failed", message: "Response failed secret redaction" }
      };
    }
  }

  async function routeRequest(
    caller: CallerContext,
    method: string,
    url: URL,
    rawBody?: string
  ): Promise<BrokerResponse> {
    const pathname = url.pathname;
    const action = `${method} ${pathname}`;
    const segments = pathname.split("/").filter(Boolean);

    if (method === "GET" && pathname === "/broker/health") {
      return respond(caller, action, 200, "repo_read", "ok", {
        ok: true,
        sessionId: caller.session.id,
        repoName: caller.repoName,
        autonomy: caller.session.autonomy ?? "ask",
        adminGranted: caller.adminGranted
      });
    }

    if (method === "GET" && pathname === "/broker/tasks") {
      const all = isTruthyQuery(url.searchParams.get("all"));
      if (all && !(await ensureAdminRead(caller, "read cross-repo tasks"))) {
        return respond(caller, action, 403, "admin_read", "denied", {
          error: "forbidden",
          message: "Cross-repo task list requires admin_read permission"
        });
      }
      const stateFilter = url.searchParams.get("state")?.trim() || null;
      const limit = clampLimit(url.searchParams.get("limit"), 50);
      const tasks = deps.db
        .listTasks()
        .filter((task) => {
          if (!all && (caller.repoName === null || task.repo !== caller.repoName)) {
            return false;
          }
          if (stateFilter && task.state !== stateFilter) {
            return false;
          }
          return true;
        })
        .slice(0, limit);
      return respond(caller, action, 200, all ? "admin_read" : "repo_read", "ok", { tasks });
    }

    if (method === "GET" && segments.length === 3 && segments[0] === "broker" && segments[1] === "tasks") {
      const taskId = decodeSegment(segments[2]!);
      const task = deps.db.getTask(taskId);
      if (!task) {
        return respond(caller, action, 404, "repo_read", "not_found", {
          error: "not_found",
          message: "Task not found"
        });
      }
      if (!caller.adminGranted && (caller.repoName === null || task.repo !== caller.repoName)) {
        return respond(caller, action, 403, "repo_read", "denied", {
          error: "forbidden",
          message: "Task belongs to another repository"
        });
      }
      const runs = deps.db.listTaskRuns(task.id);
      return respond(
        caller,
        action,
        200,
        caller.repoName === task.repo ? "repo_read" : "admin_read",
        "ok",
        { task, runs }
      );
    }

    if (method === "GET" && pathname === "/broker/verifications") {
      const all = isTruthyQuery(url.searchParams.get("all"));
      if (all && !(await ensureAdminRead(caller, "read cross-repo verifications"))) {
        return respond(caller, action, 403, "admin_read", "denied", {
          error: "forbidden",
          message: "Cross-repo verifications require admin_read permission"
        });
      }
      const limit = clampLimit(url.searchParams.get("limit"), 30);
      const requestedSessionId = url.searchParams.get("sessionId")?.trim() || undefined;
      const requestedTaskId = url.searchParams.get("taskId")?.trim() || undefined;
      const rawState = url.searchParams.get("state")?.trim() || undefined;
      const states =
        rawState && VERIFICATION_STATES.has(rawState as VerificationState)
          ? [rawState as VerificationState]
          : undefined;
      if (rawState && !states) {
        return respond(caller, action, 400, "repo_read", "bad_request", {
          error: "bad_request",
          message: `Unknown verification state "${rawState}"`
        });
      }

      if (!all) {
        if (caller.repoName !== null) {
          if (requestedSessionId) {
            const target = deps.db.getSession(requestedSessionId, { limit: 1 });
            if (!target || target.session.repoName !== caller.repoName) {
              return respond(caller, action, 403, "repo_read", "denied", {
                error: "forbidden",
                message: "Session belongs to another repository"
              });
            }
          }
          const jobs = deps.db.listVerificationJobs({
            repoName: caller.repoName,
            sessionId: requestedSessionId,
            taskId: requestedTaskId,
            states,
            limit
          });
          return respond(caller, action, 200, "repo_read", "ok", { jobs });
        }

        if (requestedSessionId && requestedSessionId !== caller.session.id) {
          return respond(caller, action, 403, "repo_read", "denied", {
            error: "forbidden",
            message: "Context-only sessions can only inspect their own verifications"
          });
        }
        const jobs = deps.db.listVerificationJobs({
          sessionId: caller.session.id,
          taskId: requestedTaskId,
          states,
          limit
        });
        return respond(caller, action, 200, "repo_read", "ok", { jobs });
      }

      const jobs = deps.db.listVerificationJobs({
        sessionId: requestedSessionId,
        taskId: requestedTaskId,
        states,
        limit
      });
      return respond(caller, action, 200, "admin_read", "ok", { jobs });
    }

    if (
      method === "GET" &&
      segments.length === 3 &&
      segments[0] === "broker" &&
      segments[1] === "verifications"
    ) {
      const jobId = decodeSegment(segments[2]!);
      const job = deps.db.getVerificationJob(jobId);
      if (!job) {
        return respond(caller, action, 404, "repo_read", "not_found", {
          error: "not_found",
          message: "Verification job not found"
        });
      }
      if (!canAccessRepoResource(caller, job.repoName, job.sessionId)) {
        return respond(caller, action, 403, "repo_read", "denied", {
          error: "forbidden",
          message: "Verification job is outside this session's scope"
        });
      }
      const scope =
        caller.repoName !== null && job.repoName === caller.repoName
          ? "repo_read"
          : caller.adminGranted
            ? "admin_read"
            : "repo_read";
      return respond(caller, action, 200, scope, "ok", { job, media: job.media });
    }

    if (method === "GET" && pathname === "/broker/sessions") {
      const all = isTruthyQuery(url.searchParams.get("all"));
      if (all && !(await ensureAdminRead(caller, "read cross-repo sessions"))) {
        return respond(caller, action, 403, "admin_read", "denied", {
          error: "forbidden",
          message: "Cross-repo session list requires admin_read permission"
        });
      }
      const limit = clampLimit(url.searchParams.get("limit"), 30);
      const sessions = deps.db
        .listSessions()
        .filter((s) => {
          if (all || caller.memoryAll) return true;
          if (caller.repoName !== null) return s.repoName === caller.repoName;
          return s.id === caller.session.id;
        })
        .slice(0, limit)
        .map(serializeSessionSummary);
      return respond(caller, action, 200, all ? "admin_read" : "repo_read", "ok", { sessions });
    }

    if (
      method === "GET" &&
      segments.length === 4 &&
      segments[0] === "broker" &&
      segments[1] === "sessions" &&
      segments[3] === "messages"
    ) {
      const targetId = decodeSegment(segments[2]!);
      const limit = clampLimit(url.searchParams.get("limit"), 30);
      const target = deps.db.getSession(targetId, { limit });
      if (!target) {
        return respond(caller, action, 404, "repo_read", "not_found", {
          error: "not_found",
          message: "Session not found"
        });
      }
      // Plan 48 D2: Ask Brain sessions read other sessions' history (not tasks, logs or verifications).
      if (
        !caller.memoryAll &&
        !canAccessRepoResource(caller, target.session.repoName, target.session.id)
      ) {
        return respond(caller, action, 403, "repo_read", "denied", {
          error: "forbidden",
          message: "Session is outside this session's scope"
        });
      }
      const approvals = deps.db.listSessionApprovals(target.session.id, 30);
      const messages = target.messages.map((msg) => ({
        id: msg.id,
        role: msg.role,
        content: msg.content,
        createdAt: msg.createdAt,
        attachments: (msg.attachments ?? []).map((att) => ({
          id: att.id,
          filename: att.filename,
          mimeType: att.mimeType,
          sizeBytes: att.sizeBytes
        }))
      }));
      const scope =
        caller.repoName !== null && target.session.repoName === caller.repoName
          ? "repo_read"
          : caller.adminGranted
            ? "admin_read"
            : "repo_read";
      return respond(caller, action, 200, scope, "ok", {
        session: serializeSessionSummary(target.session),
        messages,
        approvals
      });
    }

    if (method === "GET" && pathname === "/broker/logs") {
      const target = url.searchParams.get("target")?.trim() || undefined;
      if (!(await ensureAdminRead(caller, `read container logs (${target ?? "app"})`))) {
        return respond(caller, action, 403, "admin_read", "denied", {
          error: "forbidden",
          message: "Reading relay container logs requires admin_read permission"
        });
      }
      if (!deps.readLogs) {
        return respond(caller, action, 503, "admin_read", "unavailable", {
          error: "docker_unavailable",
          message: "Docker log reader is not available"
        });
      }
      const tail = clampLimit(url.searchParams.get("tail"), DEFAULT_LOG_TAIL, MAX_LOG_TAIL);
      const since = url.searchParams.get("since")?.trim() || undefined;
      try {
        const result = await deps.readLogs({ target, tail, since });
        return respond(caller, action, 200, "admin_read", "ok", result, {
          target: target ?? "app",
          container: result.container
        });
      } catch (error) {
        if (error instanceof DockerLogError) {
          return respond(caller, action, error.status, "admin_read", error.code, {
            error: error.code,
            message: error.message
          });
        }
        const message = error instanceof Error ? error.message : "Failed to read container logs";
        return respond(caller, action, 503, "admin_read", "docker_unavailable", {
          error: "docker_unavailable",
          message
        });
      }
    }

    if (method === "GET" && pathname === "/broker/monitor") {
      if (!(await ensureAdminRead(caller, "read server monitor metrics"))) {
        return respond(caller, action, 403, "admin_read", "denied", {
          error: "forbidden",
          message: "Reading server monitor metrics requires admin_read permission"
        });
      }
      if (!deps.getMonitor) {
        return respond(caller, action, 503, "admin_read", "unavailable", {
          error: "unavailable",
          message: "Monitor snapshot is unavailable"
        });
      }
      return respond(caller, action, 200, "admin_read", "ok", await deps.getMonitor());
    }

    if (method === "GET" && pathname === "/broker/backups") {
      if (!(await ensureAdminRead(caller, "read backup status and storage jobs"))) {
        return respond(caller, action, 403, "admin_read", "denied", {
          error: "forbidden",
          message: "Reading backup status requires admin_read permission"
        });
      }
      if (!deps.getBackups) {
        return respond(caller, action, 503, "admin_read", "unavailable", {
          error: "unavailable",
          message: "Backup status is unavailable"
        });
      }
      const limit = clampLimit(url.searchParams.get("limit"), 20, 100);
      return respond(caller, action, 200, "admin_read", "ok", await deps.getBackups(limit));
    }

    if (method === "GET" && pathname === "/broker/providers") {
      if (!(await ensureAdminRead(caller, "read provider status and quota"))) {
        return respond(caller, action, 403, "admin_read", "denied", {
          error: "forbidden",
          message: "Reading provider status requires admin_read permission"
        });
      }
      if (!deps.getProviders) {
        return respond(caller, action, 503, "admin_read", "unavailable", {
          error: "unavailable",
          message: "Provider diagnostics are unavailable"
        });
      }
      return respond(caller, action, 200, "admin_read", "ok", await deps.getProviders());
    }

    if (method === "POST" && (pathname === "/broker/verify/publish" || pathname === "/broker/verify/run")) {
      if (caller.repoName === null) {
        return respond(caller, action, 403, "repo_action", "denied", {
          error: "forbidden",
          message: "Verification requires a session with a repository"
        });
      }
      if (!deps.startVerification) {
        return respond(caller, action, 503, "repo_action", "unavailable", {
          error: "unavailable",
          message: "Verification runner is unavailable"
        });
      }
      let kind: VerificationKind = "screenshots";
      if (rawBody && rawBody.trim()) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawBody);
        } catch {
          return respond(caller, action, 400, "repo_action", "bad_request", {
            error: "bad_request",
            message: "Invalid JSON body"
          });
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return respond(caller, action, 400, "repo_action", "bad_request", {
            error: "bad_request",
            message: "Expected JSON object"
          });
        }
        const rawKind = (parsed as { kind?: unknown }).kind;
        if (rawKind !== undefined && rawKind !== "screenshots" && rawKind !== "video") {
          return respond(caller, action, 400, "repo_action", "bad_request", {
            error: "bad_request",
            message: 'kind must be "screenshots" or "video"'
          });
        }
        if (rawKind === "video") {
          kind = "video";
        }
      }
      const activeJobs = deps.db.listVerificationJobs({
        repoName: caller.repoName,
        states: ["queued", "running"],
        limit: 1
      });
      if (activeJobs.length > 0) {
        return respond(caller, action, 409, "repo_action", "conflict", {
          error: "conflict",
          message: `Verification job ${activeJobs[0]!.id} is already ${activeJobs[0]!.state}`
        });
      }
      const rateLimit = checkVerifyRateLimit(caller.session.id);
      if (rateLimit) {
        return respond(caller, action, 429, "repo_action", "rate_limited", {
          error: "rate_limited",
          ...rateLimit
        });
      }
      const ok = await ensureActionAuthorized(
        caller,
        "verify:run",
        `Publish verification (${kind}) for ${caller.repoName}`
      );
      if (!ok) {
        return respond(caller, action, 403, "repo_action", "denied", {
          error: "forbidden",
          message: "Verification publish was not approved"
        });
      }
      const recheckActive = deps.db.listVerificationJobs({
        repoName: caller.repoName,
        states: ["queued", "running"],
        limit: 1
      });
      if (recheckActive.length > 0) {
        return respond(caller, action, 409, "repo_action", "conflict", {
          error: "conflict",
          message: `Verification job ${recheckActive[0]!.id} is already ${recheckActive[0]!.state}`
        });
      }
      try {
        const job = await deps.startVerification({
          sessionId: caller.session.id,
          repoName: caller.repoName,
          kind,
          taskId: caller.session.taskId ?? null
        });
        recordStamp(verifyHistory, caller.session.id);
        const status = pathname === "/broker/verify/publish" ? 200 : 202;
        return respond(caller, action, status, "repo_action", "ok", { job }, { jobId: job.id, kind });
      } catch (error) {
        if (error instanceof BrokerRequestError) {
          return respond(caller, action, error.status, "repo_action", error.code, {
            error: error.code,
            message: error.message
          });
        }
        throw error;
      }
    }

    if (
      method === "POST" &&
      segments.length === 4 &&
      segments[0] === "broker" &&
      segments[1] === "tasks" &&
      segments[3] === "run"
    ) {
      if (caller.repoName === null) {
        return respond(caller, action, 403, "repo_action", "denied", {
          error: "forbidden",
          message: "Running a task requires a session with a repository"
        });
      }
      if (!deps.runTask) {
        return respond(caller, action, 503, "repo_action", "unavailable", {
          error: "unavailable",
          message: "Task runner is unavailable"
        });
      }
      const taskId = decodeSegment(segments[2]!);
      const task = deps.db.getTask(taskId);
      if (!task) {
        return respond(caller, action, 404, "repo_action", "not_found", {
          error: "not_found",
          message: "Task not found"
        });
      }
      if (task.repo !== caller.repoName) {
        return respond(caller, action, 403, "repo_action", "denied", {
          error: "forbidden",
          message: "Task belongs to another repository"
        });
      }
      if (deps.isTaskRunning?.(task.id) || task.state === "running") {
        return respond(caller, action, 409, "repo_action", "conflict", {
          error: "conflict",
          message: "This task is already running"
        });
      }
      const rateLimit = checkTaskRunRateLimit(caller.session.id);
      if (rateLimit) {
        return respond(caller, action, 429, "repo_action", "rate_limited", {
          error: "rate_limited",
          ...rateLimit
        });
      }

      const sessionAutonomy = effectiveCallerAutonomy(caller.session);
      if (autonomyRank(task.autonomy) > autonomyRank(sessionAutonomy)) {
        // Clear any leftover Tier 1 ACP allowance: task escalation always needs Tier 2 consent.
        consumePendingAction(caller.session.id, `task:run:${task.id}`);
        if (!deps.promptTaskEscalation) {
          return respond(caller, action, 403, "repo_action", "denied", {
            error: "forbidden",
            message: "Starting a higher-autonomy task requires user approval"
          });
        }
        const escDecision = await deps.promptTaskEscalation({
          sessionId: caller.session.id,
          repoName: caller.repoName,
          taskId: task.id,
          taskTitle: task.title,
          taskAutonomy: task.autonomy,
          sessionAutonomy
        }).catch(() => "deny" as const);
        if (escDecision !== "approve") {
          return respond(caller, action, 403, "repo_action", "denied", {
            error: "forbidden",
            message: "Task autonomy escalation was not approved"
          });
        }
      } else {
        const ok = await ensureActionAuthorized(
          caller,
          `task:run:${task.id}`,
          `Run task "${task.title}" (${task.id})`
        );
        if (!ok) {
          return respond(caller, action, 403, "repo_action", "denied", {
            error: "forbidden",
            message: "Task run was not approved"
          });
        }
      }

      if (deps.isTaskRunning?.(task.id) || deps.db.getTask(task.id)?.state === "running") {
        return respond(caller, action, 409, "repo_action", "conflict", {
          error: "conflict",
          message: "This task is already running"
        });
      }
      recordStamp(taskRunHistory, caller.session.id);
      const updated = deps.runTask(task.id);
      if (!updated) {
        return respond(caller, action, 404, "repo_action", "not_found", {
          error: "not_found",
          message: "Task not found"
        });
      }
      return respond(caller, action, 202, "repo_action", "ok", { task: updated }, { taskId: task.id });
    }

    if (
      method === "POST" &&
      segments.length === 4 &&
      segments[0] === "broker" &&
      segments[1] === "tasks" &&
      segments[3] === "stop"
    ) {
      if (caller.repoName === null) {
        return respond(caller, action, 403, "repo_action", "denied", {
          error: "forbidden",
          message: "Stopping a task requires a session with a repository"
        });
      }
      if (!deps.stopTask) {
        return respond(caller, action, 503, "repo_action", "unavailable", {
          error: "unavailable",
          message: "Task runner is unavailable"
        });
      }
      const taskId = decodeSegment(segments[2]!);
      const task = deps.db.getTask(taskId);
      if (!task) {
        return respond(caller, action, 404, "repo_action", "not_found", {
          error: "not_found",
          message: "Task not found"
        });
      }
      if (task.repo !== caller.repoName) {
        return respond(caller, action, 403, "repo_action", "denied", {
          error: "forbidden",
          message: "Task belongs to another repository"
        });
      }
      const ok = await ensureActionAuthorized(
        caller,
        `task:stop:${task.id}`,
        `Stop task "${task.title}" (${task.id})`
      );
      if (!ok) {
        return respond(caller, action, 403, "repo_action", "denied", {
          error: "forbidden",
          message: "Task stop was not approved"
        });
      }
      const updated = await deps.stopTask(task.id);
      if (!updated) {
        return respond(caller, action, 404, "repo_action", "not_found", {
          error: "not_found",
          message: "Task not found"
        });
      }
      return respond(caller, action, 200, "repo_action", "ok", { task: updated }, { taskId: task.id });
    }

    // ---- Plan 32 PR E: Agentic Second Brain & Memory broker routes ----------------------

    if (method === "GET" && pathname === "/broker/memory/search") {
      if (!deps.memory) {
        return respond(caller, action, 503, "repo_read", "unavailable", {
          error: "unavailable",
          message: "Memory search service is unavailable"
        });
      }
      const all = url.searchParams.get("all") === "1" && !caller.memoryAll;
      if (all) {
        const granted = await ensureAdminRead(
          caller,
          "Search Second Brain and memory across all repositories"
        );
        if (!granted) {
          return respond(caller, action, 403, BROKER_ADMIN_SCOPE, "denied", {
            error: "forbidden",
            message: "Cross-repository memory search requires admin_read approval"
          });
        }
      }
      const rawScope = url.searchParams.get("scope")?.trim() || "all";
      const validScopes = new Set<string>(["all", "brain", "sessions", "docs", "history"]);
      const scope: MemorySearchScope = validScopes.has(rawScope)
        ? (rawScope as MemorySearchScope)
        : "all";
      const q = url.searchParams.get("q") ?? "";
      const includeSuperseded = url.searchParams.get("includeSuperseded") === "1";
      const limit = clampLimit(url.searchParams.get("limit"), 15, 50);

      const res = await deps.memory.search({
        sessionId: caller.session.id,
        query: q,
        scope,
        viewer: memoryViewerFor(caller, all),
        includeSuperseded,
        limit
      });
      return respond(
        caller,
        action,
        200,
        all ? BROKER_ADMIN_SCOPE : "repo_read",
        "ok",
        res,
        { scope, all, hits: res.hits.length }
      );
    }

    if (
      method === "GET" &&
      segments.length === 4 &&
      segments[0] === "broker" &&
      segments[1] === "memory" &&
      segments[2] === "items"
    ) {
      if (!deps.memory) {
        return respond(caller, action, 503, "repo_read", "unavailable", {
          error: "unavailable",
          message: "Memory service is unavailable"
        });
      }
      const id = decodeSegment(segments[3]!);
      const item = await deps.memory.getItem(id);
      if (!item) {
        return respond(caller, action, 404, "repo_read", "not_found", {
          error: "not_found",
          message: "Memory item not found"
        });
      }
      const all = url.searchParams.get("all") === "1";
      if (!canAccessMemoryItem(caller, item, all)) {
        if (all) {
          const granted = await ensureAdminRead(
            caller,
            `Read memory item ${item.id} belonging to another repository`
          );
          if (!granted || !canAccessMemoryItem(caller, item, true)) {
            return respond(caller, action, 403, BROKER_ADMIN_SCOPE, "denied", {
              error: "forbidden",
              message: "Memory item belongs to another repository"
            });
          }
        } else {
          return respond(caller, action, 403, "repo_read", "denied", {
            error: "forbidden",
            message: "Memory item belongs to another repository (pass --all for admin access)"
          });
        }
      }
      return respond(
        caller,
        action,
        200,
        all ? BROKER_ADMIN_SCOPE : "repo_read",
        "ok",
        { item },
        { itemId: item.id }
      );
    }

    if (
      method === "GET" &&
      segments.length === 5 &&
      segments[0] === "broker" &&
      segments[1] === "memory" &&
      segments[2] === "items" &&
      segments[4] === "related"
    ) {
      if (!deps.memory) {
        return respond(caller, action, 503, "repo_read", "unavailable", {
          error: "unavailable",
          message: "Memory service is unavailable"
        });
      }
      const id = decodeSegment(segments[3]!);
      const all = url.searchParams.get("all") === "1";
      const limit = clampLimit(url.searchParams.get("limit"), 12, 30);
      const res = await deps.memory.getRelated(id, { includeSuperseded: false, limit });
      if (!res.item) {
        return respond(caller, action, 404, "repo_read", "not_found", {
          error: "not_found",
          message: "Memory item not found"
        });
      }
      if (!canAccessMemoryItem(caller, res.item, all)) {
        if (all) {
          const granted = await ensureAdminRead(
            caller,
            `Inspect related memory for ${res.item.id} across repositories`
          );
          if (!granted) {
            return respond(caller, action, 403, BROKER_ADMIN_SCOPE, "denied", {
              error: "forbidden",
              message: "Cross-repository related memory requires admin_read approval"
            });
          }
        } else {
          return respond(caller, action, 403, "repo_read", "denied", {
            error: "forbidden",
            message: "Memory item belongs to another repository"
          });
        }
      } else if (all && !caller.adminGranted) {
        const granted = await ensureAdminRead(caller, "Include cross-repo related memory");
        if (!granted) {
          return respond(caller, action, 403, BROKER_ADMIN_SCOPE, "denied", {
            error: "forbidden",
            message: "Cross-repository related memory requires admin_read approval"
          });
        }
      }
      const allowCrossRepo = all && caller.adminGranted;
      const filteredRelated = res.related.filter((rel) =>
        canAccessMemoryItem(caller, rel.item, allowCrossRepo)
      );
      return respond(
        caller,
        action,
        200,
        allowCrossRepo ? BROKER_ADMIN_SCOPE : "repo_read",
        "ok",
        { ...res, related: filteredRelated },
        { itemId: res.item.id, count: filteredRelated.length }
      );
    }

    if (method === "POST" && pathname === "/broker/memory/propose") {
      if (!deps.memory) {
        return respond(caller, action, 503, "repo_action", "unavailable", {
          error: "unavailable",
          message: "Brain proposal service is unavailable"
        });
      }
      let body: Record<string, unknown> | null = null;
      try {
        body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : null;
      } catch {
        return respond(caller, action, 400, "repo_action", "bad_request", {
          error: "bad_request",
          message: "Invalid JSON body"
        });
      }
      const rawTitle = typeof body?.title === "string" ? body.title.trim() : "";
      if (!rawTitle) {
        return respond(caller, action, 400, "repo_action", "bad_request", {
          error: "bad_request",
          message: "Field 'title' is required"
        });
      }
      const rawContent = typeof body?.content === "string" ? body.content : "";
      const rawKind = typeof body?.kind === "string" ? body.kind.trim() : "til";
      if (!BRAIN_NOTE_KINDS.includes(rawKind as BrainNoteKind)) {
        return respond(caller, action, 400, "repo_action", "bad_request", {
          error: "bad_request",
          message: `Field 'kind' must be one of: ${BRAIN_NOTE_KINDS.join(", ")}`
        });
      }
      const strList = (val: unknown): string[] =>
        Array.isArray(val)
          ? Array.from(
              new Set(val.filter((x): x is string => typeof x === "string").map((x) => x.trim()).filter(Boolean))
            )
          : [];

      let redacted: { title: string; content: string; tags: string[] };
      try {
        redacted = deps.redactor.redactValue({
          title: rawTitle,
          content: rawContent,
          tags: strList(body?.tags)
        });
      } catch {
        return respond(caller, action, 422, "repo_action", "redaction_error", {
          error: "redaction_failed",
          message: "Proposed Brain note failed secret redaction"
        });
      }

      const similar = await deps.memory
        .findSimilarBrainNotes({ title: redacted.title, content: redacted.content, limit: 3 })
        .catch(() => ({ state: "off" as const, matches: [] }));
      const dupMatches = similar.matches.filter((m) => m.score >= 0.85);
      const dupSuffix =
        dupMatches.length > 0
          ? ` (Warning: similar note exists: "${dupMatches[0]!.title}" ${Math.round(dupMatches[0]!.score * 100)}%)`
          : "";
      const approvalSummary = `Save agent-proposed Brain note [${rawKind}]: "${redacted.title}"${dupSuffix}`;

      const approved = await ensureBrainNoteProposalApproved(caller, approvalSummary);
      if (!approved) {
        return respond(caller, action, 403, "repo_action", "denied", {
          error: "forbidden",
          message: "Brain note proposal was not approved by the user"
        });
      }

      const saved = await deps.memory.proposeBrainNote({
        sessionId: caller.session.id,
        repoName: caller.repoName,
        title: redacted.title,
        content: redacted.content,
        kind: rawKind as BrainNoteKind,
        repos: strList(body?.repos),
        tags: redacted.tags,
        derivedFrom: strList(body?.derivedFrom),
        supersedes: strList(body?.supersedes),
        links: strList(body?.links)
      });
      return respond(
        caller,
        action,
        201,
        "repo_action",
        "ok",
        saved,
        { noteId: saved.note.id, kind: rawKind }
      );
    }

    if (method === "POST" && pathname === "/broker/skills/save") {
      if (!deps.skills || !deps.promptAction) {
        return respond(caller, action, 503, "repo_action", "unavailable", {
          error: "unavailable",
          message: "Saving global skills is not available on this relay"
        });
      }
      let body: Record<string, unknown> | null = null;
      try {
        body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : null;
      } catch {
        body = null;
      }
      const name = typeof body?.name === "string" ? body.name.trim() : "";
      const files = Array.isArray(body?.files) ? (body.files as unknown[]) : [];
      if (!name || files.length === 0) {
        return respond(caller, action, 400, "repo_action", "bad_request", {
          error: "bad_request",
          message: "Fields 'name' and 'files' are required"
        });
      }
      // A skill loads into every future session, so it must not carry a relay secret.
      try {
        if (JSON.stringify(deps.redactor.redactValue(files)) !== JSON.stringify(files)) {
          return respond(caller, action, 422, "repo_action", "contains_secret", {
            error: "contains_secret",
            message: "The skill contains a secret value; remove it and save again"
          });
        }
      } catch {
        return respond(caller, action, 422, "repo_action", "redaction_error", {
          error: "redaction_failed",
          message: "The skill failed secret redaction"
        });
      }
      let preview: LocalSkillSavePreview;
      try {
        preview = deps.skills.preview({ name, files });
      } catch (error) {
        return respond(caller, action, 400, "repo_action", "bad_request", {
          error: "bad_request",
          message: error instanceof Error ? error.message : String(error)
        });
      }
      // Always the user's call: never covered by autonomy, session grants or pending command grants.
      let decision: BrokerPromptDecision = "deny";
      try {
        decision = await deps.promptAction({
          sessionId: caller.session.id,
          repoName: caller.repoName,
          action: "skill_save",
          summary: `${preview.replaces ? "Replace" : "Save"} global skill "${preview.name}" for all agents and repos`,
          preview: {
            relativePath: `skills/${preview.name}/SKILL.md`,
            unifiedDiff: preview.unifiedDiff,
            files: preview.files
          }
        });
      } catch {
        decision = "deny";
      }
      if (decision !== "approve" && decision !== "approve_session") {
        return respond(caller, action, 403, "repo_action", "denied", {
          error: "forbidden",
          message:
            decision === "timeout"
              ? "The user didn't answer the save request in time"
              : "The user declined saving this skill"
        });
      }
      try {
        const saved = await deps.skills.save({ name, files });
        return respond(caller, action, 201, "repo_action", "ok", saved, {
          skill: saved.name,
          files: preview.files.length,
          replaced: preview.replaces
        });
      } catch (error) {
        return respond(caller, action, 400, "repo_action", "error", {
          error: "save_failed",
          message: error instanceof Error ? error.message : String(error)
        });
      }
    }

    return respond(caller, action, 404, "repo_read", "not_found", {
      error: "not_found",
      message: "Unknown broker route"
    });
  }

  return {
    recordDecision,
    allowPendingAction,
    async handle(request: BrokerRequest): Promise<BrokerResponse> {
      const parsed = deps.identity.parseBearer(request.authorization);
      if (!parsed || !deps.identity.verify(parsed.sessionId, parsed.token)) {
        return {
          status: 401,
          body: { error: "unauthorized", message: "Missing or invalid broker token" }
        };
      }
      const detail = deps.db.getSession(parsed.sessionId, { limit: 1 });
      if (!detail) {
        return {
          status: 401,
          body: { error: "unauthorized", message: "Unknown session" }
        };
      }
      const callerRepo = detail.session.repoName;
      const adminGranted = hasStoredAdminRead(detail.session.id, callerRepo);
      let url: URL;
      try {
        url = new URL(request.url, "http://broker.local");
      } catch {
        return {
          status: 400,
          body: { error: "bad_request", message: "Invalid request URL" }
        };
      }
      return await routeRequest(
        {
          session: detail.session,
          repoName: callerRepo,
          adminGranted,
          memoryAll: detail.session.memoryAccess === "all"
        },
        request.method.toUpperCase(),
        url,
        request.body
      );
    }
  };
}

/** Serves the relay broker on a Unix socket (mode 0666 so container uid 1001 can connect). */
export async function startBrokerSocketServer(
  socketPath: string,
  broker: RelayBroker
): Promise<{ close(): Promise<void> }> {
  fs.mkdirSync(path.dirname(socketPath), { recursive: true });
  fs.rmSync(socketPath, { force: true });
  const server = http.createServer((req, res) => {
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    let raw = "";
    let exceeded = false;
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      raw += chunk;
      if (raw.length > (req.url?.startsWith("/broker/skills/save") ? MAX_SKILL_SAVE_BODY_BYTES : MAX_BODY_BYTES)) {
        exceeded = true;
        reply(413, { error: "payload_too_large", message: "Request body too large" });
        req.destroy();
      }
    });
    req.on("end", () => {
      if (exceeded) {
        return;
      }
      broker
        .handle({
          method: req.method ?? "GET",
          url: req.url ?? "/",
          authorization:
            typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
          body: raw
        })
        .then((response) => reply(response.status, response.body))
        .catch(() => reply(500, { error: "internal_error", message: "Broker failed" }));
    });
  });
  server.requestTimeout = 0;
  server.headersTimeout = 10_000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });
  fs.chmodSync(socketPath, 0o666);
  return {
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      })
  };
}
