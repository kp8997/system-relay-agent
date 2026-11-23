import fs from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { serve, type ServerType } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono, type Context } from "hono";
import { streamSSE } from "hono/streaming";
import type {
  ChatApiErrorResponse,
  ChatMessage,
  CreateSessionRequest,
  CreateSessionResponse,
  ListReposResponse,
  ListSessionsResponse,
  SendMessageRequest,
  SendMessageResponse,
  SessionEvent
} from "../shared/chat.js";
import type { HealthResponse } from "../shared/health.js";
import { createFakeAcpRuntime, type AgentRuntime } from "./acpRuntime.js";
import { createTailscaleAuthMiddleware, type AuthVariables } from "./auth.js";
import { loadSandboxConfig, type ServerConfig } from "./config.js";
import type { RelayDatabase } from "./db.js";
import { createSessionEventBus, type SessionEventBus } from "./eventBus.js";
import { discoverRepos, RepoPathError, resolveRepoPath } from "./repos.js";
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
  const activeTurnSessions = new Set<string>();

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

  app.get("/api/sessions", (c) => {
    const payload: ListSessionsResponse = {
      sessions: db.listSessions()
    };
    return c.json(payload);
  });

  app.post("/api/sessions", async (c) => {
    const body = await c.req.json<Partial<CreateSessionRequest>>().catch(() => null);
    if (!body || typeof body.repoName !== "string") {
      return c.json(errorBody("bad_request", "repoName is required"), 400);
    }

    try {
      resolveRepoPath(config.reposRoot, body.repoName);
    } catch (error) {
      const message =
        error instanceof RepoPathError ? error.message : "Invalid repository selection";
      return c.json(errorBody("invalid_repo", message), 400);
    }

    const session = db.createSession({
      repoName: body.repoName,
      title: typeof body.title === "string" ? body.title : undefined
    });
    const payload: CreateSessionResponse = { session };
    return c.json(payload, 201);
  });

  app.get("/api/sessions/:id", (c) => {
    const sessionId = c.req.param("id");
    const detail = db.getSession(sessionId);
    if (!detail) {
      return c.json(errorBody("not_found", "Session not found"), 404);
    }
    return c.json(detail);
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

  const failTurn = (
    c: Context<{ Variables: AuthVariables }>,
    sessionId: string,
    userMessage: ChatMessage,
    errorCode: "runtime_unavailable" | "runtime_error",
    message: string
  ) => {
    try {
      const errEvent = db.appendEvent({
        sessionId,
        type: "turn_error",
        payload: { error: message }
      });
      eventBus.publish(sessionId, errEvent);
    } catch {
      // Database may already be closed during shutdown.
    }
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

    if (activeTurnSessions.has(sessionId)) {
      return c.json(errorBody("conflict", "A turn is already active for this session"), 409);
    }

    let repoPath: string;
    try {
      repoPath = resolveRepoPath(config.reposRoot, detail.session.repoName);
    } catch (error) {
      const message =
        error instanceof RepoPathError ? error.message : "Session repository is unavailable";
      return c.json(errorBody("invalid_repo", message), 400);
    }

    activeTurnSessions.add(sessionId);
    try {
      const userMessage = db.addMessage({
        sessionId,
        role: "user",
        content: body.content
      });
      const userEvent = db.appendEvent({
        sessionId,
        type: "user_message",
        payload: { message: userMessage }
      });
      eventBus.publish(sessionId, userEvent);

      if (!activeRuntime) {
        return failTurn(
          c,
          sessionId,
          userMessage,
          "runtime_unavailable",
          `Runtime mode "${config.runtimeMode}" is not configured`
        );
      }

      try {
        const { fullText } = await activeRuntime.runTurn({
          sessionId,
          repoName: detail.session.repoName,
          repoPath,
          prompt: body.content,
          priorMessages: detail.messages,
          onDelta(delta) {
            if (!delta) {
              return;
            }
            const deltaEvent = db.appendEvent({
              sessionId,
              type: "assistant_delta",
              payload: { delta }
            });
            eventBus.publish(sessionId, deltaEvent);
          }
        });

        const assistantMessage = db.addMessage({
          sessionId,
          role: "assistant",
          content: fullText
        });
        const doneEvent = db.appendEvent({
          sessionId,
          type: "turn_done",
          payload: { message: assistantMessage }
        });
        eventBus.publish(sessionId, doneEvent);

        const payload: SendMessageResponse = {
          status: "completed",
          userMessage,
          assistantMessage
        };
        return c.json(payload, 201);
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        return failTurn(c, sessionId, userMessage, "runtime_error", errorMessage);
      }
    } finally {
      activeTurnSessions.delete(sessionId);
    }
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
