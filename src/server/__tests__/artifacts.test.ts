import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import type {
  DeleteArtifactResponse,
  GetSessionResponse,
  ListArtifactsResponse,
  SessionEvent
} from "../../shared/chat.js";
import type { AgentRuntime } from "../acpRuntime.js";
import { createRelayApp } from "../app.js";
import { loadSandboxConfig, type ServerConfig } from "../config.js";
import { createDatabase } from "../db.js";

const AUTH_HEADERS = {
  "Tailscale-User-Login": "owner@example.com"
};

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createTestConfig(reposRoot: string): ServerConfig {
  return {
    host: "127.0.0.1",
    port: 8787,
    dbPath: ":memory:",
    reposRoot,
    auth: {
      allowedTailscaleUser: "owner@example.com",
      isProduction: false,
      devAuthBypass: false,
      devAuthUser: "dev@local.tailnet"
    },
    runtimeMode: "fake-acp",
    sandbox: {
      ...loadSandboxConfig({}),
      contextRoot: makeTempDir("relay-art-context-"),
      uploadedDocsRoot: makeTempDir("relay-art-docs-")
    }
  };
}

describe("Artifacts auto-capture, FTS5 search, and REST API (#39)", () => {
  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("auto-captures written Markdown files, Mermaid diagrams, and Plan outputs on turn_done with FTS5 search", async () => {
    const reposRoot = makeTempDir("relay-art-repos-");
    const repoDir = path.join(reposRoot, "demo-app");
    fs.mkdirSync(path.join(repoDir, "ai_plan"), { recursive: true });
    execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
    fs.writeFileSync(
      path.join(repoDir, "ai_plan", "01_auth_spec.md"),
      "# Authentication Architecture\n\nUses short-lived session tokens and host-brokered auth.\n",
      "utf8"
    );

    const db = createDatabase(":memory:");
    const stubRuntime: AgentRuntime = {
      async runTurn(input) {
        input.onToolCall?.({
          callId: "tool-1",
          title: "Write ai_plan/01_auth_spec.md",
          status: "completed"
        });
        return {
          fullText: [
            "# Auth Rollout Plan",
            "",
            "1. Issue short-lived tokens on the host gateway.",
            "2. Enforce fail-closed checks on API boundaries.",
            "",
            "### Token Flow",
            "",
            "```mermaid",
            "flowchart LR",
            "  Browser --> Gateway --> Database",
            "```"
          ].join("\n")
        };
      },
      async close() {}
    };

    const app = createRelayApp({
      config: createTestConfig(reposRoot),
      db,
      runtime: stubRuntime
    });

    const createRes = await app.request("/api/sessions", {
      method: "POST",
      headers: {
        ...AUTH_HEADERS,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        repoName: "demo-app",
        mode: "plan",
        title: "Auth design"
      })
    });
    expect(createRes.status).toBe(201);
    const { session } = (await createRes.json()) as { session: { id: string } };

    const msgRes = await app.request(`/api/sessions/${session.id}/messages`, {
      method: "POST",
      headers: {
        ...AUTH_HEADERS,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ content: "Draft the auth rollout plan with diagram." })
    });
    expect(msgRes.status).toBe(202);

    // Wait briefly for the async turn_done + artifact_saved events to flush to DB.
    let detailPayload: GetSessionResponse | null = null;
    for (let i = 0; i < 40; i += 1) {
      const detailRes = await app.request(`/api/sessions/${session.id}`, {
        headers: AUTH_HEADERS
      });
      detailPayload = (await detailRes.json()) as GetSessionResponse;
      if (!detailPayload.activeTurn && (detailPayload.artifactCount ?? 0) === 3) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    expect(detailPayload?.artifactCount).toBe(3);

    const events = db.listEventsAfter(session.id, 0);
    const artifactSavedEvents = events.filter(
      (event): event is SessionEvent<"artifact_saved"> => event.type === "artifact_saved"
    );
    expect(artifactSavedEvents).toHaveLength(3);

    const listRes = await app.request(`/api/artifacts?sessionId=${session.id}`, {
      headers: AUTH_HEADERS
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as ListArtifactsResponse;
    expect(listBody.artifacts.map((a) => a.kind).sort()).toEqual(["file", "mermaid", "plan"]);

    // Verify FTS5 search handles punctuation safely and filters accurately.
    const searchRes = await app.request(
      `/api/artifacts?sessionId=${session.id}&query=${encodeURIComponent("gateway?")}&kind=mermaid`,
      { headers: AUTH_HEADERS }
    );
    expect(searchRes.status).toBe(200);
    const searchBody = (await searchRes.json()) as ListArtifactsResponse;
    expect(searchBody.artifacts).toHaveLength(1);
    expect(searchBody.artifacts[0]?.title).toBe("Token Flow");

    // Verify idempotent dedupe if the exact same sourceHash is upserted for the same turn.
    const firstArtifact = listBody.artifacts[0]!;
    const duplicate = db.upsertArtifact({
      sessionId: session.id,
      messageId: firstArtifact.messageId,
      repoName: firstArtifact.repoName,
      kind: firstArtifact.kind,
      title: firstArtifact.title,
      filePath: firstArtifact.filePath,
      content: firstArtifact.content,
      sourceHash: firstArtifact.sourceHash
    });
    expect(duplicate.id).toBe(firstArtifact.id);

    // Delete an artifact and verify count drops.
    const delRes = await app.request(`/api/artifacts/${firstArtifact.id}`, {
      method: "DELETE",
      headers: AUTH_HEADERS
    });
    expect(delRes.status).toBe(200);
    const delBody = (await delRes.json()) as DeleteArtifactResponse;
    expect(delBody).toEqual({ deleted: true, id: firstArtifact.id });
    expect(db.countSessionArtifacts(session.id)).toBe(2);

    db.close();
  });
});
