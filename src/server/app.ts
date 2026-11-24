import fs from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { serve, type ServerType } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono, type Context } from "hono";
import { streamSSE } from "hono/streaming";
import type {
  AttachedResource,
  CancelTurnResponse,
  ChatApiErrorResponse,
  ChatMessage,
  CreateSessionRequest,
  CreateSessionResponse,
  ListReposResponse,
  ListSessionsResponse,
  SendMessageRequest,
  SendMessageResponse,
  SessionEvent,
  SessionEventPayloadMap,
  SessionEventType,
  SessionMode,
  UpdateSessionRequest,
  UpdateSessionResponse
} from "../shared/chat.js";
import type { HealthResponse } from "../shared/health.js";
import {
  createFakeAcpRuntime,
  TurnCancelledError,
  type AgentRuntime
} from "./acpRuntime.js";
import { createTailscaleAuthMiddleware, type AuthVariables } from "./auth.js";
import {
  DEFAULT_CONTEXT_ROOT,
  DEFAULT_UPLOADED_DOCS_ROOT,
  loadSandboxConfig,
  type ServerConfig
} from "./config.js";
import type { RelayDatabase } from "./db.js";
import { createSessionEventBus, type SessionEventBus } from "./eventBus.js";
import { discoverRepos, RepoPathError, resolveRepoPath } from "./repos.js";
import {
  listWorkspaceResources,
  ResourcePathError,
  validateAttachedResources,
  type ResolvedAttachedResource,
  type WorkspaceRoots
} from "./resources.js";
import { createDockerAcpRuntime } from "./sandboxLauncher.js";

export interface RelayAppDependencies {
  config: ServerConfig;
  db: RelayDatabase;
  runtime?: AgentRuntime;
  eventBus?: SessionEventBus;
}

export interface RunningRelayServer {
  server: ServerType;
  port: number;
  close(): Promise<void>;
}

interface ActiveTurnState {
  abortController: AbortController;
  done: Promise<void>;
}

const SSE_HEARTBEAT_INTERVAL_MS = 15_000;

function parseCursorValue(raw: string | undefined): number {
  if (!raw) {
    return 0;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return 0;
  }
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

function errorBody(error: string, message: string): ChatApiErrorResponse {
  return { error, message };
}

function isValidSessionMode(value: unknown): value is SessionMode {
  return value === "plan" || value === "execute";
}

function resolveActiveRuntime(
  config: ServerConfig,
  providedRuntime?: AgentRuntime
): AgentRuntime | undefined {
  if (providedRuntime) {
    return providedRuntime;
  }
  if (config.runtimeMode === "fake-acp") {
    return createFakeAcpRuntime();
  }
  if (config.runtimeMode === "docker-acp") {
    const sandbox = config.sandbox ?? loadSandboxConfig({});
    return createDockerAcpRuntime({
      ...sandbox,
      reposRoot: config.reposRoot
    });
  }
  return undefined;
}

export function createRelayApp({
  config,
  db,
  runtime,
  eventBus: providedEventBus
}: RelayAppDependencies): Hono<{
  Variables: AuthVariables;
}> {
  const app = new Hono<{ Variables: AuthVariables }>();
  const eventBus = providedEventBus ?? createSessionEventBus();
  const activeRuntime = resolveActiveRuntime(config, runtime);
  const activeTurns = new Map<string, ActiveTurnState>();
  const workspaceRoots: WorkspaceRoots = {
    reposRoot: config.reposRoot,
    contextRoot: config.sandbox?.contextRoot ?? DEFAULT_CONTEXT_ROOT,
    uploadedDocsRoot: config.sandbox?.uploadedDocsRoot ?? DEFAULT_UPLOADED_DOCS_ROOT
  };

  app.use("/api/*", createTailscaleAuthMiddleware(config.auth));

  app.get("/api/health", (c) => {
    const healthy = db.isHealthy();
    const user = c.get("tailscaleUser");
    const payload: HealthResponse = {
      status: healthy ? "ok" : "degraded",
      database: healthy ? "connected" : "error",
      runtimeMode: config.runtimeMode,
      user
    };
    return c.json(payload, healthy ? 200 : 503);
  });

  app.get("/api/repos", (c) => {
    const payload: ListReposResponse = {
      repos: discoverRepos(config.reposRoot)
    };
    return c.json(payload);
  });

  app.get("/api/resources", (c) => {
    const zone = c.req.query("zone");
    const subPath = c.req.query("path");
    try {
      const payload = listWorkspaceResources(workspaceRoots, zone, subPath);
      return c.json(payload);
    } catch (error) {
      if (error instanceof ResourcePathError) {
        return c.json(
          errorBody(error.notFound ? "not_found" : "invalid_resource", error.message),
          error.notFound ? 404 : 400
        );
      }
      const message = error instanceof Error ? error.message : "Failed to list resources";
      return c.json(errorBody("invalid_resource", message), 400);
    }
  });

  app.get("/api/sessions", (c) => {
    const payload: ListSessionsResponse = {
      sessions: db.listSessions()
    };
    return c.json(payload);
  });

  app.post("/api/sessions", async (c) => {
    const body = await c.req.json<Partial<CreateSessionRequest>>().catch(() => null);
    if (!body || typeof body !== "object") {
      return c.json(errorBody("bad_request", "Invalid JSON payload"), 400);
    }

    let repoName: string | null = null;
    if (body.repoName !== undefined && body.repoName !== null) {
      if (typeof body.repoName !== "string") {
        return c.json(errorBody("bad_request", "repoName must be a string or null"), 400);
      }
      try {
        resolveRepoPath(config.reposRoot, body.repoName);
      } catch (error) {
        const message =
          error instanceof RepoPathError ? error.message : "Invalid repository selection";
        return c.json(errorBody("invalid_repo", message), 400);
      }
      repoName = body.repoName;
    }

    let attachedResources: AttachedResource[] = [];
    if (body.attachedResources !== undefined) {
      if (!Array.isArray(body.attachedResources)) {
        return c.json(errorBody("bad_request", "attachedResources must be an array"), 400);
      }
      try {
        attachedResources = validateAttachedResources(
          workspaceRoots,
          body.attachedResources
        ).map((item) => item.resource);
      } catch (error) {
        const message =
          error instanceof ResourcePathError ? error.message : "Invalid attached resource";
        return c.json(errorBody("invalid_resource", message), 400);
      }
    }

    if (repoName === null && attachedResources.length === 0) {
      return c.json(
        errorBody("bad_request", "Provide repoName or at least one attached resource"),
        400
      );
    }

    let mode: SessionMode;
    if (body.mode !== undefined) {
      if (!isValidSessionMode(body.mode)) {
        return c.json(errorBody("bad_request", "Invalid session mode"), 400);
      }
      if (repoName === null && body.mode === "execute") {
        return c.json(
          errorBody("bad_request", "Context-only sessions must run in plan mode"),
          400
        );
      }
      mode = body.mode;
    } else {
      mode = repoName === null ? "plan" : "execute";
    }

    const session = db.createSession({
      repoName,
      attachedResources,
      mode,
      title: typeof body.title === "string" ? body.title : undefined
    });
    const payload: CreateSessionResponse = { session };
    return c.json(payload, 201);
  });

  app.patch("/api/sessions/:id", async (c) => {
    const sessionId = c.req.param("id");
    const detail = db.getSession(sessionId);
    if (!detail) {
      return c.json(errorBody("not_found", "Session not found"), 404);
    }
    if (activeTurns.has(sessionId)) {
      return c.json(errorBody("conflict", "Cannot update session while a turn is active"), 409);
    }

    const body = await c.req.json<Partial<UpdateSessionRequest>>().catch(() => null);
    if (!body || typeof body !== "object") {
      return c.json(errorBody("bad_request", "Invalid JSON payload"), 400);
    }

    let nextMode: SessionMode | undefined;
    if (body.mode !== undefined) {
      if (!isValidSessionMode(body.mode)) {
        return c.json(errorBody("bad_request", "Invalid session mode"), 400);
      }
      if (detail.session.repoName === null && body.mode === "execute") {
        return c.json(
          errorBody("bad_request", "Context-only sessions must run in plan mode"),
          400
        );
      }
      nextMode = body.mode;
    }

    let nextAttachedResources: AttachedResource[] | undefined;
    if (body.attachedResources !== undefined) {
      if (!Array.isArray(body.attachedResources)) {
        return c.json(errorBody("bad_request", "attachedResources must be an array"), 400);
      }
      try {
        nextAttachedResources = validateAttachedResources(
          workspaceRoots,
          body.attachedResources
        ).map((item) => item.resource);
      } catch (error) {
        const message =
          error instanceof ResourcePathError ? error.message : "Invalid attached resource";
        return c.json(errorBody("invalid_resource", message), 400);
      }
      if (detail.session.repoName === null && nextAttachedResources.length === 0) {
        return c.json(
          errorBody("bad_request", "Context-only sessions require at least one attached resource"),
          400
        );
      }
    }

    const updated = db.updateSession(sessionId, {
      mode: nextMode,
      attachedResources: nextAttachedResources
    });
    if (!updated) {
      return c.json(errorBody("not_found", "Session not found"), 404);
    }

    const payload: UpdateSessionResponse = { session: updated };
    return c.json(payload);
  });

  app.get("/api/sessions/:id", (c) => {
    const sessionId = c.req.param("id");
    const detail = db.getSession(sessionId);
    if (!detail) {
      return c.json(errorBody("not_found", "Session not found"), 404);
    }
    return c.json({
      ...detail,
      activeTurn: activeTurns.has(sessionId)
    });
  });

  app.get("/api/sessions/:id/events", (c) => {
    const sessionId = c.req.param("id");
    const detail = db.getSession(sessionId);
    if (!detail) {
      return c.json(errorBody("not_found", "Session not found"), 404);
    }

    const afterId = Math.max(
      parseCursorValue(c.req.header("Last-Event-ID")),
      parseCursorValue(c.req.query("after"))
    );

    return streamSSE(c, async (stream) => {
      let replaying = true;
      let lastSentId = afterId;
      const buffered: SessionEvent[] = [];
      let writeQueue = Promise.resolve();

      const enqueueEvent = (event: SessionEvent) => {
        if (event.id <= lastSentId || stream.aborted || stream.closed) {
          return;
        }
        lastSentId = event.id;
        writeQueue = writeQueue
          .then(async () => {
            if (stream.aborted || stream.closed) {
              return;
            }
            await stream.writeSSE({
              id: String(event.id),
              event: event.type,
              data: JSON.stringify(event)
            });
          })
          .catch(() => {
            // Ignore write failures when the client disconnects mid-flush.
          });
      };

      const unsubscribe = eventBus.subscribe(sessionId, (event) => {
        if (replaying) {
          buffered.push(event);
        } else {
          enqueueEvent(event);
        }
      });

      let cleanedUp = false;
      let heartbeatTimer: NodeJS.Timeout | undefined;
      const cleanupSubscription = () => {
        if (cleanedUp) {
          return;
        }
        cleanedUp = true;
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = undefined;
        }
        unsubscribe();
      };

      try {
        await stream.write(": connected\n\n");

        const missed = db.listEventsAfter(sessionId, afterId);
        for (const event of missed) {
          enqueueEvent(event);
        }
        replaying = false;

        for (const event of buffered) {
          enqueueEvent(event);
        }
        buffered.length = 0;

        await writeQueue;

        await new Promise<void>((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) {
              return;
            }
            settled = true;
            cleanupSubscription();
            c.req.raw.signal?.removeEventListener("abort", onReqAbort);
            resolve();
          };
          const onReqAbort = () => {
            stream.abort();
            finish();
          };

          if (stream.aborted || stream.closed || c.req.raw.signal?.aborted) {
            finish();
            return;
          }

          stream.onAbort(finish);
          c.req.raw.signal?.addEventListener("abort", onReqAbort, { once: true });

          heartbeatTimer = setInterval(() => {
            if (stream.aborted || stream.closed) {
              finish();
              return;
            }
            writeQueue = writeQueue
              .then(async () => {
                if (stream.aborted || stream.closed) {
                  return;
                }
                await stream.write(": keepalive\n\n");
              })
              .catch(() => {
                // Ignore write failures when the client disconnects.
              });
          }, SSE_HEARTBEAT_INTERVAL_MS);
          heartbeatTimer.unref?.();
        });
      } finally {
        cleanupSubscription();
      }
    });
  });

  const safeAppendAndPublish = <T extends SessionEventType>(
    sessionId: string,
    type: T,
    payload: SessionEventPayloadMap[T]
  ) => {
    try {
      const event = db.appendEvent({ sessionId, type, payload });
      eventBus.publish(sessionId, event as SessionEvent);
    } catch {
      // Database may already be closed during shutdown.
    }
  };

  const expirePendingPrompts = (sessionId: string) => {
    try {
      for (const approval of db.expirePendingApprovals(sessionId)) {
        const event = db.appendEvent({
          sessionId,
          type: "approval_resolved",
          payload: { approval }
        });
        eventBus.publish(sessionId, event);
      }
      for (const question of db.expirePendingQuestions(sessionId)) {
        const event = db.appendEvent({
          sessionId,
          type: "question_answered",
          payload: { question }
        });
        eventBus.publish(sessionId, event);
      }
    } catch {
      // Database may already be closed during shutdown.
    }
  };

  const failImmediate = (
    c: Context<{ Variables: AuthVariables }>,
    sessionId: string,
    userMessage: ChatMessage,
    errorCode: "runtime_unavailable" | "runtime_error",
    message: string
  ) => {
    safeAppendAndPublish(sessionId, "turn_error", { error: message });
    return c.json(
      {
        error: errorCode,
        message,
        status: "error",
        userMessage
      } satisfies ChatApiErrorResponse,
      502
    );
  };

  app.post("/api/sessions/:id/messages", async (c) => {
    const sessionId = c.req.param("id");
    const detail = db.getSession(sessionId);
    if (!detail) {
      return c.json(errorBody("not_found", "Session not found"), 404);
    }

    const body = await c.req.json<Partial<SendMessageRequest>>().catch(() => null);
    if (!body || typeof body.content !== "string" || body.content.trim().length === 0) {
      return c.json(errorBody("bad_request", "Message content is required"), 400);
    }
    const promptContent = body.content;

    if (activeTurns.has(sessionId)) {
      return c.json(errorBody("conflict", "A turn is already active for this session"), 409);
    }

    let resolvedRepoPath: string | null = null;
    if (detail.session.repoName !== null) {
      try {
        resolvedRepoPath = resolveRepoPath(config.reposRoot, detail.session.repoName);
      } catch (error) {
        const message =
          error instanceof RepoPathError ? error.message : "Session repository is unavailable";
        return c.json(errorBody("invalid_repo", message), 400);
      }
    }

    let resolvedAttachments: ResolvedAttachedResource[] = [];
    try {
      resolvedAttachments = validateAttachedResources(
        workspaceRoots,
        detail.session.attachedResources
      );
    } catch (error) {
      const message =
        error instanceof ResourcePathError ? error.message : "Session attached resource is unavailable";
      return c.json(errorBody("invalid_resource", message), 400);
    }

    if (resolvedRepoPath === null && resolvedAttachments.length === 0) {
      return c.json(errorBody("invalid_resource", "Session has no valid repo or attached resource"), 400);
    }

    const userMessage = db.addMessage({
      sessionId,
      role: "user",
      content: promptContent
    });
    safeAppendAndPublish(sessionId, "user_message", { message: userMessage });

    if (!activeRuntime) {
      return failImmediate(
        c,
        sessionId,
        userMessage,
        "runtime_unavailable",
        `Runtime mode "${config.runtimeMode}" is not configured`
      );
    }

    const abortController = new AbortController();
    const attachedScopePaths = resolvedAttachments.map((item) =>
      config.runtimeMode === "docker-acp" ? item.containerPath : item.hostPath
    );
    const turnRepoPath = resolvedRepoPath ?? resolvedAttachments[0]!.hostPath;

    const done = (async () => {
      try {
        const { fullText } = await activeRuntime.runTurn({
          sessionId,
          repoName: detail.session.repoName,
          repoPath: turnRepoPath,
          attachedResources: detail.session.attachedResources,
          attachedScopePaths,
          mode: detail.session.mode,
          prompt: promptContent,
          priorMessages: detail.messages,
          signal: abortController.signal,
          onDelta(delta) {
            if (!delta || abortController.signal.aborted) {
              return;
            }
            safeAppendAndPublish(sessionId, "assistant_delta", { delta });
          }
        });

        if (abortController.signal.aborted) {
          expirePendingPrompts(sessionId);
          safeAppendAndPublish(sessionId, "turn_cancelled", { reason: "Cancelled by user" });
          return;
        }

        const assistantMessage = db.addMessage({
          sessionId,
          role: "assistant",
          content: fullText
        });
        safeAppendAndPublish(sessionId, "turn_done", { message: assistantMessage });
      } catch (error) {
        expirePendingPrompts(sessionId);
        if (error instanceof TurnCancelledError || abortController.signal.aborted) {
          safeAppendAndPublish(sessionId, "turn_cancelled", { reason: "Cancelled by user" });
          return;
        }
        const errorMessage = error instanceof Error ? error.message : String(error);
        safeAppendAndPublish(sessionId, "turn_error", { error: errorMessage });
      } finally {
        activeTurns.delete(sessionId);
      }
    })();

    activeTurns.set(sessionId, { abortController, done });

    const payload: SendMessageResponse = {
      status: "accepted",
      userMessage
    };
    return c.json(payload, 202);
  });

  app.post("/api/sessions/:id/cancel", async (c) => {
    const sessionId = c.req.param("id");
    const detail = db.getSession(sessionId);
    if (!detail) {
      return c.json(errorBody("not_found", "Session not found"), 404);
    }

    const activeTurn = activeTurns.get(sessionId);
    if (!activeTurn) {
      return c.json(errorBody("conflict", "No active turn to cancel"), 409);
    }

    activeTurn.abortController.abort();
    await activeTurn.done;

    const payload: CancelTurnResponse = { status: "cancelled" };
    return c.json(payload, 200);
  });

  if (config.staticDir && fs.existsSync(path.join(config.staticDir, "index.html"))) {
    const staticDir = config.staticDir;
    const relativeRoot = path.relative(process.cwd(), staticDir) || ".";
    app.use(
      "/*",
      serveStatic({
        root: relativeRoot
      })
    );
    app.get("*", (c) => {
      if (c.req.path.startsWith("/api/")) {
        return c.notFound();
      }
      return c.html(fs.readFileSync(path.join(staticDir, "index.html"), "utf8"));
    });
  }

  return app;
}

export async function startRelayServer({
  config,
  db,
  runtime,
  eventBus
}: RelayAppDependencies): Promise<RunningRelayServer> {
  const app = createRelayApp({ config, db, runtime, eventBus });

  return await new Promise<RunningRelayServer>((resolve, reject) => {
    const server = serve(
      {
        fetch: app.fetch,
        hostname: config.host,
        port: config.port
      },
      (info: AddressInfo) => {
        resolve({
          server,
          port: info.port,
          close: () =>
            new Promise<void>((resolveClose) => {
              server.close(() => {
                db.close();
                resolveClose();
              });
            })
        });
      }
    );

    server.on("error", reject);
  });
}
