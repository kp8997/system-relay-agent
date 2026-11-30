import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createEgressGate,
  createProxyIdentity,
  isValidEgressHost,
  proxyUrlWithIdentity,
  startEgressSocketServer,
  type EgressGateDeps,
  type HostDecision
} from "../egressGate.js";

const identity = createProxyIdentity("test-secret");

function deps(overrides: Partial<EgressGateDeps> = {}) {
  const sessionGrants = new Set<string>();
  const repoGrants = new Set<string>();
  let decision: HostDecision = "deny";
  const prompt = vi.fn(async (input: { sessionId: string; host: string; repoName: string | null }) => {
    if (decision === "approve_session") sessionGrants.add(`${input.sessionId}|host:${input.host}`);
    if (decision === "approve_repo") repoGrants.add(`${input.repoName}|${input.host}`);
    return decision;
  });
  const base: EgressGateDeps = {
    identity,
    sessionRepo: (sessionId) => (sessionId === "s1" || sessionId === "s2" ? "alpha" : undefined),
    hasSessionGrant: (sessionId, key) => sessionGrants.has(`${sessionId}|${key}`),
    hasRepoGrant: (repo, host) => repoGrants.has(`${repo}|${host}`),
    prompt,
    ...overrides
  };
  return { base, prompt, setDecision: (d: HostDecision) => (decision = d) };
}

const ask = (sessionId: string, host: string) => ({ sessionId, token: identity.tokenFor(sessionId), host });

describe("proxy identity", () => {
  it("signs session ids; other sessions' tokens and junk fail", () => {
    expect(identity.verify("s1", identity.tokenFor("s1"))).toBe(true);
    expect(identity.verify("s2", identity.tokenFor("s1"))).toBe(false);
    expect(identity.verify("s1", "nope")).toBe(false);
    expect(createProxyIdentity("other").verify("s1", identity.tokenFor("s1"))).toBe(false);
  });

  it("puts the identity in the proxy URL", () => {
    expect(proxyUrlWithIdentity("http://relay-proxy:3128", "s1", "tok")).toBe("http://s1:tok@relay-proxy:3128");
  });

  it("accepts plain hostnames only", () => {
    expect(isValidEgressHost("docs.example.dev")).toBe(true);
    for (const bad of ["", "10.0.0.1", "localhost", "*.x.com", "a..b", "-a.com", "a.com:443", "x".repeat(260)]) {
      expect(isValidEgressHost(bad), bad).toBe(false);
    }
  });
});

describe("egress gate", () => {
  it("denies without asking for bad tokens, unknown sessions and invalid hosts", async () => {
    const { base, prompt } = deps();
    const gate = createEgressGate(base);
    expect(await gate.check({ sessionId: "s1", token: "bad", host: "docs.example.dev" })).toBe(false);
    expect(await gate.check(ask("ghost", "docs.example.dev"))).toBe(false);
    expect(await gate.check(ask("s1", "localhost"))).toBe(false);
    expect(prompt).not.toHaveBeenCalled();
  });

  it("asks once for concurrent requests to the same host", async () => {
    const { base, prompt, setDecision } = deps();
    setDecision("approve");
    const gate = createEgressGate(base);
    const results = await Promise.all([gate.check(ask("s1", "docs.example.dev")), gate.check(ask("s1", "docs.example.dev"))]);
    expect(results).toEqual([true, true]);
    expect(prompt).toHaveBeenCalledTimes(1);
  });

  it("Allow once lasts a few minutes for that session only", async () => {
    let now = 1_000_000;
    const { base, prompt, setDecision } = deps({ now: () => now });
    setDecision("approve");
    const gate = createEgressGate(base);
    expect(await gate.check(ask("s1", "docs.example.dev"))).toBe(true);
    setDecision("deny");
    expect(await gate.check(ask("s1", "docs.example.dev"))).toBe(true); // still inside the window
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(await gate.check(ask("s2", "docs.example.dev"))).toBe(false); // other session asks itself
    now += 11 * 60_000;
    expect(await gate.check(ask("s1", "docs.example.dev"))).toBe(false); // expired → asked again → denied
    expect(prompt).toHaveBeenCalledTimes(3);
  });

  it("session and repo grants allow without asking", async () => {
    const { base, prompt, setDecision } = deps();
    const gate = createEgressGate(base);
    setDecision("approve_session");
    expect(await gate.check(ask("s1", "a.example.dev"))).toBe(true);
    expect(await gate.check(ask("s1", "a.example.dev"))).toBe(true);
    setDecision("approve_repo");
    expect(await gate.check(ask("s1", "b.example.dev"))).toBe(true);
    expect(await gate.check(ask("s2", "b.example.dev"))).toBe(true); // same repo, other session
    expect(prompt).toHaveBeenCalledTimes(2);
  });

  it("remembers a deny for the session so the agent can't spam prompts; a timeout isn't remembered", async () => {
    const { base, prompt, setDecision } = deps();
    const gate = createEgressGate(base);
    setDecision("deny");
    expect(await gate.check(ask("s1", "x.example.dev"))).toBe(false);
    expect(await gate.check(ask("s1", "x.example.dev"))).toBe(false);
    expect(prompt).toHaveBeenCalledTimes(1);
    setDecision("timeout");
    expect(await gate.check(ask("s1", "y.example.dev"))).toBe(false);
    setDecision("approve");
    expect(await gate.check(ask("s1", "y.example.dev"))).toBe(true);
  });

  it("refuses without asking once a session has 3 prompts open", async () => {
    const answers: Array<(d: HostDecision) => void> = [];
    const { base } = deps({ prompt: () => new Promise<HostDecision>((resolve) => answers.push(resolve)) });
    const gate = createEgressGate(base);
    const open = ["a", "b", "c"].map((name) => gate.check(ask("s1", `${name}.example.dev`)));
    expect(await gate.check(ask("s1", "d.example.dev"))).toBe(false);
    expect(answers).toHaveLength(3);
    for (const answer of answers) answer("deny");
    expect(await Promise.all(open)).toEqual([false, false, false]);
  });

  it("a late answer to a timed-out prompt still counts", async () => {
    const { base, setDecision } = deps();
    const gate = createEgressGate(base);
    setDecision("timeout");
    expect(await gate.check(ask("s1", "late.example.dev"))).toBe(false);
    gate.record("s1", "late.example.dev", "approve");
    expect(await gate.check(ask("s1", "late.example.dev"))).toBe(true);
  });
});

describe("egress socket server", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  function post(socketPath: string, body: unknown): Promise<{ status: number; json: unknown }> {
    return new Promise((resolve, reject) => {
      const req = http.request({ socketPath, path: "/egress/check", method: "POST", headers: { "content-type": "application/json" } }, (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, json: data ? JSON.parse(data) : null }));
      });
      req.on("error", reject);
      req.end(JSON.stringify(body));
    });
  }

  it("answers checks over a unix socket and replaces a stale socket file", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "egress-"));
    dirs.push(dir);
    const socketPath = path.join(dir, "relay.sock");
    fs.writeFileSync(socketPath, "stale");
    const gate = { check: vi.fn(async ({ host }: { host: string }) => host === "ok.example.dev"), record: vi.fn() };
    const server = await startEgressSocketServer(socketPath, gate);
    try {
      expect(fs.statSync(socketPath).mode & 0o777).toBe(0o666);
      expect((await post(socketPath, { sessionId: "s1", token: "t", host: "ok.example.dev" })).json).toEqual({ allow: true });
      expect((await post(socketPath, { sessionId: "s1", token: "t", host: "no.example.dev" })).json).toEqual({ allow: false });
      expect((await post(socketPath, { nonsense: 1 })).status).toBe(400);
    } finally {
      await server.close();
    }
  });
});

describe("host prompts in the relay (plan 23 B2)", () => {
  const AUTH = { "Tailscale-User-Login": "owner@example.com" };
  const JSON_AUTH = { ...AUTH, "Content-Type": "application/json" };
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  async function setup() {
    const { createRelayAppHandle } = await import("../app.js");
    const { createDatabase } = await import("../db.js");
    const { createSessionEventBus } = await import("../eventBus.js");
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "relay-egress-"));
    dirs.push(base);
    const reposRoot = path.join(base, "repos");
    fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });
    fs.mkdirSync(path.join(base, "context"), { recursive: true });
    const db = createDatabase(":memory:");
    const handle = createRelayAppHandle({
      config: {
        host: "127.0.0.1",
        port: 8787,
        dbPath: ":memory:",
        reposRoot,
        auth: { allowedTailscaleUser: "owner@example.com", isProduction: false, devAuthBypass: false, devAuthUser: "dev@local.tailnet" },
        runtimeMode: "fake-acp",
        egress: { socketPath: path.join(base, "relay.sock"), secret: "s3cret" },
        sandbox: { contextRoot: path.join(base, "context"), uploadedDocsRoot: path.join(base, "docs") } as never
      },
      db,
      eventBus: createSessionEventBus()
    });
    const created = await handle.app.request("/api/sessions", {
      method: "POST",
      headers: JSON_AUTH,
      body: JSON.stringify({ repoName: "alpha", mode: "execute" })
    });
    const sessionId = ((await created.json()) as { session: { id: string } }).session.id;
    return { ...handle, db, sessionId, token: createProxyIdentity("s3cret").tokenFor(sessionId) };
  }

  async function pendingHostPrompt(db: { getSession: (id: string) => { pendingApprovals: Array<{ id: string; detail: Record<string, unknown> }> } | null }, sessionId: string) {
    for (let i = 0; i < 100; i += 1) {
      const found = db.getSession(sessionId)?.pendingApprovals.find((a) => a.detail.kind === "network_host");
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("no host prompt");
  }

  it("prompts, and 'Always for this repo' allows the host for later sessions; the grant can be removed", async () => {
    const { app, db, egressGate, sessionId, token, dispose } = await setup();
    try {
      const pending = egressGate!.check({ sessionId, token, host: "docs.example.dev" });
      const prompt = await pendingHostPrompt(db, sessionId);
      expect(prompt.detail).toMatchObject({ host: "docs.example.dev", repoGrant: { repoName: "alpha", host: "docs.example.dev" } });

      // Raising autonomy never answers a host prompt.
      await app.request(`/api/sessions/${sessionId}`, { method: "PATCH", headers: JSON_AUTH, body: JSON.stringify({ autonomy: "full" }) });
      expect(db.getSession(sessionId)!.pendingApprovals).toHaveLength(1);

      const resolved = await app.request(`/api/sessions/${sessionId}/approvals/${prompt.id}`, {
        method: "POST",
        headers: JSON_AUTH,
        body: JSON.stringify({ decision: "approve_repo" })
      });
      expect(resolved.status).toBe(200);
      expect(await pending).toBe(true);
      expect(db.hasEgressHostGrant("alpha", "docs.example.dev")).toBe(true);
      const listed = (await (await app.request("/api/egress-hosts", { headers: AUTH })).json()) as { grants: Array<{ repoName: string; host: string }> };
      expect(listed.grants).toMatchObject([{ repoName: "alpha", host: "docs.example.dev" }]);

      const removed = await app.request("/api/egress-hosts/alpha/docs.example.dev", { method: "DELETE", headers: AUTH });
      expect(removed.status).toBe(200);
      expect(db.hasEgressHostGrant("alpha", "docs.example.dev")).toBe(false);
    } finally {
      dispose();
      db.close();
    }
  });

  it("'approve_repo' is refused on ordinary prompts", async () => {
    const { app, db, sessionId, dispose } = await setup();
    try {
      const approval = db.createApproval({ sessionId, toolName: "run_command", tier: 1, title: "ls", detail: {} });
      const response = await app.request(`/api/sessions/${sessionId}/approvals/${approval.id}`, {
        method: "POST",
        headers: JSON_AUTH,
        body: JSON.stringify({ decision: "approve_repo" })
      });
      expect(response.status).toBe(400);
    } finally {
      dispose();
      db.close();
    }
  });
});
