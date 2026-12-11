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
      expect(initial).toEqual({
        defaultProviderId: "agy",
        defaultModels: {},
        defaultEfforts: {},
        defaultAutonomy: "ask"
      });

      const bad = await app.request("/api/settings/agents", {
        method: "PUT",
        headers: JSON_AUTH,
        body: JSON.stringify({ defaultProviderId: "nope" })
      });
      expect(bad.status).toBe(400);

      const saved = await app.request("/api/settings/agents", {
        method: "PUT",
        headers: JSON_AUTH,
        body: JSON.stringify({
          defaultProviderId: "claude",
          defaultModels: { claude: "sonnet" },
          defaultEfforts: { claude: "high", agy: "medium" },
          defaultAutonomy: "auto"
        })
      });
      expect((await saved.json()) as AgentSettingsResponse).toEqual({
        defaultProviderId: "claude",
        defaultModels: { claude: "sonnet" },
        defaultEfforts: { claude: "high", agy: "medium" },
        defaultAutonomy: "auto"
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
      expect(session).toMatchObject({
        providerId: "claude",
        model: "sonnet",
        effort: "high",
        autonomy: "auto"
      });

      // Creating an agy orchestrator session clears default effort rather than failing
      const agyOrchCreated = await app.request("/api/sessions", {
        method: "POST",
        headers: JSON_AUTH,
        body: JSON.stringify({
          repoName: "alpha",
          providerId: "agy",
          model: "gemini-pro-orchestrator-neon"
        })
      });
      expect(agyOrchCreated.status).toBe(201);
      const agyOrchSession = ((await agyOrchCreated.json()) as { session: SessionRecord }).session;
      expect(agyOrchSession.model).toBe("gemini-pro-orchestrator-neon");
      expect(agyOrchSession.effort).toBeNull();

      // Explicitly sending a non-null effort alongside an orchestrator model fails cleanly
      const invalidOrchCreate = await app.request("/api/sessions", {
        method: "POST",
        headers: JSON_AUTH,
        body: JSON.stringify({
          repoName: "alpha",
          providerId: "agy",
          model: "gemini-pro-orchestrator-neon",
          effort: "high"
        })
      });
      expect(invalidOrchCreate.status).toBe(400);

      // Switching an existing session with effort onto an orchestrator model clears effort
      const agyNormalCreated = await app.request("/api/sessions", {
        method: "POST",
        headers: JSON_AUTH,
        body: JSON.stringify({
          repoName: "alpha",
          providerId: "agy",
          model: "gemini-4-neon",
          effort: "high"
        })
      });
      const agyNormalSession = ((await agyNormalCreated.json()) as { session: SessionRecord }).session;
      expect(agyNormalSession.effort).toBe("high");

      const patchedToOrch = await app.request(`/api/sessions/${agyNormalSession.id}`, {
        method: "PATCH",
        headers: JSON_AUTH,
        body: JSON.stringify({ model: "gemini-pro-orchestrator-neon" })
      });
      expect(patchedToOrch.status).toBe(200);
      expect(((await patchedToOrch.json()) as { session: SessionRecord }).session.effort).toBeNull();

      const invalidPatchEffort = await app.request(`/api/sessions/${agyOrchSession.id}`, {
        method: "PATCH",
        headers: JSON_AUTH,
        body: JSON.stringify({ effort: "high" })
      });
      expect(invalidPatchEffort.status).toBe(400);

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
