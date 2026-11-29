import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentSettingsResponse, ListProvidersResponse, SessionRecord } from "../../shared/chat.js";
import { createRelayApp } from "../app.js";
import type { ServerConfig } from "../config.js";
import { createDatabase } from "../db.js";
import { createSessionEventBus } from "../eventBus.js";

const AUTH = { "Tailscale-User-Login": "owner@example.com" };
const JSON_AUTH = { ...AUTH, "Content-Type": "application/json" };
const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function config(): ServerConfig {
  const reposRoot = fs.mkdtempSync(path.join(os.tmpdir(), "relay-agents-"));
  tempDirs.push(reposRoot);
  fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });
  return {
    host: "127.0.0.1",
    port: 8787,
    dbPath: ":memory:",
    reposRoot,
    auth: { allowedTailscaleUser: "owner@example.com", isProduction: false, devAuthBypass: false, devAuthUser: "dev@local.tailnet" },
    runtimeMode: "fake-acp"
  };
}

describe("default agent and model", () => {
  it("stores the default agent and model and applies them to new sessions", async () => {
    const db = createDatabase(":memory:");
    try {
      const app = createRelayApp({ config: config(), db, eventBus: createSessionEventBus() });

      const initial = (await (await app.request("/api/settings/agents", { headers: AUTH })).json()) as AgentSettingsResponse;
      expect(initial).toEqual({ defaultProviderId: "agy", defaultModels: {} });

      const bad = await app.request("/api/settings/agents", {
        method: "PUT",
        headers: JSON_AUTH,
        body: JSON.stringify({ defaultProviderId: "nope" })
      });
      expect(bad.status).toBe(400);

      const saved = await app.request("/api/settings/agents", {
        method: "PUT",
        headers: JSON_AUTH,
        body: JSON.stringify({ defaultProviderId: "claude", defaultModels: { claude: "sonnet" } })
      });
      expect((await saved.json()) as AgentSettingsResponse).toEqual({
        defaultProviderId: "claude",
        defaultModels: { claude: "sonnet" }
      });

      const providers = (await (await app.request("/api/providers", { headers: AUTH })).json()) as ListProvidersResponse;
      expect(providers.defaultProviderId).toBe("claude");
      expect(providers.providers.find((p) => p.isDefault)?.id).toBe("claude");

      const created = await app.request("/api/sessions", {
        method: "POST",
        headers: JSON_AUTH,
        body: JSON.stringify({ repoName: "alpha" })
      });
      const session = ((await created.json()) as { session: SessionRecord }).session;
      expect(session).toMatchObject({ providerId: "claude", model: "sonnet" });

      const switched = await app.request(`/api/sessions/${session.id}`, {
        method: "PATCH",
        headers: JSON_AUTH,
        body: JSON.stringify({ providerId: "agy" })
      });
      expect(switched.status).toBe(409);
      expect(JSON.stringify(await switched.json())).toMatch(/keeps its agent/);
    } finally {
      db.close();
    }
  });
});
