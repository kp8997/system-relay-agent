import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { createRelayApp, startRelayServer } from "../app.js";
import { loadServerConfig, type ServerConfig } from "../config.js";
import { createDatabase } from "../db.js";

function createTestConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
  return {
    host: "127.0.0.1",
    port: 8787,
    dbPath: ":memory:",
    reposRoot: "./workspace/repos",
    auth: {
      allowedTailscaleUser: "owner@example.com",
      isProduction: false,
      devAuthBypass: false,
      devAuthUser: "dev@local.tailnet",
      ...overrides.auth
    },
    runtimeMode: "fake-acp",
    ...overrides
  };
}

describe("TailscaleAuthGuard and GET /api/health", () => {
  it("returns 401 when Tailscale-User-Login header is missing", async () => {
    const db = createDatabase(":memory:");
    try {
      const app = createRelayApp({ config: createTestConfig(), db });
      const response = await app.request("/api/health");

      expect(response.status).toBe(401);
      await expect(response.json()).resolves.toEqual({
        error: "unauthorized",
        message: "Missing Tailscale-User-Login header"
      });
    } finally {
      db.close();
    }
  });

  it("returns 403 when Tailscale-User-Login does not match the allowed owner", async () => {
    const db = createDatabase(":memory:");
    try {
      const app = createRelayApp({ config: createTestConfig(), db });
      const response = await app.request("/api/health", {
        headers: {
          "Tailscale-User-Login": "intruder@example.com"
        }
      });

      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({
        error: "forbidden",
        message: "Tailscale user is not authorized"
      });
    } finally {
      db.close();
    }
  });

  it("returns 200 with Relay health, SQLite status, and normalized Tailscale user", async () => {
    const db = createDatabase(":memory:");
    try {
      const app = createRelayApp({ config: createTestConfig(), db });
      const response = await app.request("/api/health", {
        headers: {
          "Tailscale-User-Login": "  Owner@Example.COM "
        }
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        status: "ok",
        database: "connected",
        runtimeMode: "fake-acp",
        user: "owner@example.com"
      });
    } finally {
      db.close();
    }
  });

  it("allows unauthenticated requests in non-production when devAuthBypass is enabled", async () => {
    const db = createDatabase(":memory:");
    try {
      const app = createRelayApp({
        config: createTestConfig({
          auth: {
            allowedTailscaleUser: "owner@example.com",
            isProduction: false,
            devAuthBypass: true,
            devAuthUser: "LocalDev@Example.com"
          }
        }),
        db
      });
      const response = await app.request("/api/health");

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        status: "ok",
        database: "connected",
        runtimeMode: "fake-acp",
        user: "localdev@example.com"
      });
    } finally {
      db.close();
    }
  });

  it("never honors devAuthBypass when isProduction is true", async () => {
    const db = createDatabase(":memory:");
    try {
      const app = createRelayApp({
        config: createTestConfig({
          auth: {
            allowedTailscaleUser: "owner@example.com",
            isProduction: true,
            devAuthBypass: true,
            devAuthUser: "dev@local.tailnet"
          }
        }),
        db
      });
      const response = await app.request("/api/health");

      expect(response.status).toBe(401);
    } finally {
      db.close();
    }
  });

  it("fails closed on startup config for non-loopback host, production devAuthBypass, or missing owner", () => {
    expect(() =>
      loadServerConfig({
        HOST: "0.0.0.0",
        ALLOWED_TAILSCALE_USER: "owner@example.com"
      })
    ).toThrow(/loopback/);

    expect(() =>
      loadServerConfig({
        NODE_ENV: "production",
        DEV_AUTH_BYPASS: "true",
        ALLOWED_TAILSCALE_USER: "owner@example.com"
      })
    ).toThrow(/DEV_AUTH_BYPASS/);

    expect(() =>
      loadServerConfig({
        NODE_ENV: "production",
        ALLOWED_TAILSCALE_USER: "   "
      })
    ).toThrow(/ALLOWED_TAILSCALE_USER/);
  });

  it("initializes file-backed SQLite in WAL mode inside a nested directory and reports 503 if closed", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "relay-db-test-"));
    const dbPath = path.join(tempRoot, "nested", "relay.db");
    const db = createDatabase(dbPath);

    try {
      const app = createRelayApp({ config: createTestConfig({ dbPath }), db });
      const okResponse = await app.request("/api/health", {
        headers: { "Tailscale-User-Login": "owner@example.com" }
      });
      expect(okResponse.status).toBe(200);

      const inspectDb = new Database(dbPath, { readonly: true });
      try {
        expect(inspectDb.pragma("journal_mode", { simple: true })).toBe("wal");
      } finally {
        inspectDb.close();
      }

      db.close();

      const degradedResponse = await app.request("/api/health", {
        headers: { "Tailscale-User-Login": "owner@example.com" }
      });
      expect(degradedResponse.status).toBe(503);
      await expect(degradedResponse.json()).resolves.toEqual({
        status: "degraded",
        database: "error",
        runtimeMode: "fake-acp",
        user: "owner@example.com"
      });
    } finally {
      db.close();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("serves static PWA shell without blocking UI load and manages server lifecycle via startRelayServer", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "relay-static-test-"));
    const db = createDatabase(":memory:");
    fs.writeFileSync(
      path.join(tempRoot, "index.html"),
      "<!doctype html><html><body>PWA Shell</body></html>"
    );

    const config = createTestConfig({ port: 0, staticDir: tempRoot });
    const app = createRelayApp({ config, db });

    const rootResponse = await app.request("/");
    expect(rootResponse.status).toBe(200);
    await expect(rootResponse.text()).resolves.toContain("PWA Shell");
    // Browsers must check for a new app after a deploy instead of reusing a cached page.
    expect(rootResponse.headers.get("Cache-Control")).toBe("no-cache");
    const deepLink = await app.request("/sessions/abc");
    expect(deepLink.headers.get("Cache-Control")).toBe("no-cache");

    const unknownApiResponse = await app.request("/api/unknown", {
      headers: { "Tailscale-User-Login": "owner@example.com" }
    });
    expect(unknownApiResponse.status).toBe(404);

    const running = await startRelayServer({ config, db });
    try {
      expect(running.port).toBeGreaterThan(0);
      expect(db.isHealthy()).toBe(true);
    } finally {
      await running.close();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }

    expect(db.isHealthy()).toBe(false);
  });

  it("returns 404 with no-store instead of HTML for missing static assets", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "relay-static-assets-test-"));
    const db = createDatabase(":memory:");
    try {
      fs.mkdirSync(path.join(tempRoot, "assets"), { recursive: true });
      fs.writeFileSync(
        path.join(tempRoot, "index.html"),
        "<!doctype html><html><body>PWA Shell</body></html>"
      );
      fs.writeFileSync(
        path.join(tempRoot, "assets", "imageOptimizer-NEW12345.js"),
        "export const ok = true;\n"
      );

      const config = createTestConfig({ port: 0, staticDir: tempRoot });
      const app = createRelayApp({ config, db });

      const existingAsset = await app.request("/assets/imageOptimizer-NEW12345.js");
      expect(existingAsset.status).toBe(200);
      expect(existingAsset.headers.get("Content-Type")).toMatch(/javascript/);
      expect(existingAsset.headers.get("Cache-Control")).toBe(
        "public, max-age=31536000, immutable"
      );

      const staleChunk = await app.request("/assets/imageOptimizer-C_pjfjCx.js");
      expect(staleChunk.status).toBe(404);
      expect(staleChunk.headers.get("Content-Type") ?? "").not.toMatch(/^text\/html/i);
      expect(staleChunk.headers.get("Cache-Control")).toBe("no-store");

      const missingScript = await app.request("/missing-script.js");
      expect(missingScript.status).toBe(404);
      expect(missingScript.headers.get("Content-Type") ?? "").not.toMatch(/^text\/html/i);
      expect(missingScript.headers.get("Cache-Control")).toBe("no-store");

      const missingStyle = await app.request("/missing-style.css");
      expect(missingStyle.status).toBe(404);
      expect(missingStyle.headers.get("Content-Type") ?? "").not.toMatch(/^text\/html/i);
      expect(missingStyle.headers.get("Cache-Control")).toBe("no-store");

      const rootResponse = await app.request("/");
      expect(rootResponse.status).toBe(200);
      expect(rootResponse.headers.get("Content-Type") ?? "").toMatch(/^text\/html/i);
      expect(rootResponse.headers.get("Cache-Control")).toBe("no-cache");

      const deepLink = await app.request("/sessions/abc");
      expect(deepLink.status).toBe(200);
      expect(deepLink.headers.get("Content-Type") ?? "").toMatch(/^text\/html/i);
      expect(deepLink.headers.get("Cache-Control")).toBe("no-cache");
    } finally {
      db.close();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
