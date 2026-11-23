import fs from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { serve, type ServerType } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import type { HealthResponse } from "../shared/health.js";
import { createTailscaleAuthMiddleware, type AuthVariables } from "./auth.js";
import type { ServerConfig } from "./config.js";
import type { RelayDatabase } from "./db.js";

export interface RelayAppDependencies {
  config: ServerConfig;
  db: RelayDatabase;
}

export interface RunningRelayServer {
  server: ServerType;
  port: number;
  close(): Promise<void>;
}

export function createRelayApp({ config, db }: RelayAppDependencies): Hono<{
  Variables: AuthVariables;
}> {
  const app = new Hono<{ Variables: AuthVariables }>();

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
  db
}: RelayAppDependencies): Promise<RunningRelayServer> {
  const app = createRelayApp({ config, db });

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
