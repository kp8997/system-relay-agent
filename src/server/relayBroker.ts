import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { BrokerGrantScope, SessionRecord, VerificationState } from "../shared/chat.js";
import type { RelayDatabase } from "./db.js";
import {
  DEFAULT_LOG_TAIL,
  DockerLogError,
  MAX_LOG_TAIL,
  type DockerLogReadInput,
  type DockerLogReadResult
} from "./dockerLogs.js";
import type { SecretRedactor } from "./redactor.js";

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
export const BROKER_PROMPT_TIMEOUT_MS = 120_000;
export const BROKER_ONCE_GRANT_MS = 10 * 60_000;
export const MAX_OPEN_BROKER_PROMPTS = 3;

export type BrokerPromptDecision = "approve" | "approve_session" | "approve_repo" | "deny" | "timeout";

const VERIFICATION_STATES = new Set<VerificationState>([
  "queued",
  "running",
  "passed",
  "failed",
  "error"
]);

const MAX_BODY_BYTES = 16_384;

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
  now?: () => number;
}

export interface RelayBroker {
  handle(request: BrokerRequest): Promise<BrokerResponse>;
  recordDecision(sessionId: string, scope: BrokerGrantScope, decision: BrokerPromptDecision): void;
}

interface CallerContext {
  session: SessionRecord;
  repoName: string | null;
  adminGranted: boolean;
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
  const keyOf = (sessionId: string, scope: BrokerGrantScope) => `${sessionId}\n${scope}`;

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
    scope: BrokerGrantScope,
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
    url: URL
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
          if (all) return true;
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
      if (!canAccessRepoResource(caller, target.session.repoName, target.session.id)) {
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

    if (
      method === "POST" &&
      (pathname === "/broker/verify/run" ||
        (segments.length === 4 &&
          segments[0] === "broker" &&
          segments[1] === "tasks" &&
          (segments[3] === "run" || segments[3] === "stop")))
    ) {
      return respond(caller, action, 501, "repo_action", "not_implemented", {
        error: "not_implemented",
        message: "This broker action is scheduled for Plan 28 PR D"
      });
    }

    return respond(caller, action, 404, "repo_read", "not_found", {
      error: "not_found",
      message: "Unknown broker route"
    });
  }

  return {
    recordDecision,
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
        { session: detail.session, repoName: callerRepo, adminGranted },
        request.method.toUpperCase(),
        url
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
      if (raw.length > MAX_BODY_BYTES) {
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
