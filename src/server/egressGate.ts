import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";

/**
 * Plan 23 B2: per-session approval of network hosts outside the proxy's built-in list.
 *
 * The sandbox's proxy URL carries `<sessionId>:<token>` (token = HMAC of the session id with a
 * secret only the relay knows), so the proxy can say which session asks. For a host it doesn't
 * allow by itself, the proxy asks the relay over a Unix socket that only the relay and the proxy
 * mount (sandboxes can't reach it). The relay allows the host if the session or its repo already
 * has a grant; otherwise it shows the user a prompt and waits. Grants live in the relay, never in
 * a file the agent can edit. Autonomy levels never answer these prompts.
 */

/** Session grant key for a host ("Allow for Session"). */
export const hostGrantKey = (host: string) => `host:${host}`;
/** How long the proxy's request waits for the user before it is refused. */
export const HOST_PROMPT_TIMEOUT_MS = 120_000;
/** "Allow once" covers the command that asked: connections in the next few minutes. */
export const ONCE_GRANT_MS = 10 * 60_000;
/** Open host prompts per session; more are refused without asking (a tricked agent can't flood you). */
export const MAX_OPEN_HOST_PROMPTS = 3;

export type HostDecision = "approve" | "approve_session" | "approve_repo" | "deny" | "timeout";

export interface ProxyIdentity {
  tokenFor(sessionId: string): string;
  verify(sessionId: string, token: string): boolean;
}

export function createProxyIdentity(secret: string): ProxyIdentity {
  const tokenFor = (sessionId: string) =>
    crypto.createHmac("sha256", secret).update(sessionId).digest("hex").slice(0, 40);
  return {
    tokenFor,
    verify(sessionId, token) {
      const expected = Buffer.from(tokenFor(sessionId));
      const given = Buffer.from(token);
      return expected.length === given.length && crypto.timingSafeEqual(expected, given);
    }
  };
}

export function proxyUrlWithIdentity(proxyUrl: string, sessionId: string, token: string): string {
  const url = new URL(proxyUrl);
  url.username = encodeURIComponent(sessionId);
  url.password = encodeURIComponent(token);
  return url.toString().replace(/\/$/, "");
}

/** A public DNS name: letters, digits and hyphens per label, at least one dot, no IPs. */
export function isValidEgressHost(host: string): boolean {
  if (host.length === 0 || host.length > 253 || net.isIP(host) !== 0) {
    return false;
  }
  const labels = host.split(".");
  return labels.length >= 2 && labels.every((label) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

export interface EgressGateDeps {
  identity: ProxyIdentity;
  /** The session's repo; null for context-only sessions, undefined if there is no such session. */
  sessionRepo(sessionId: string): string | null | undefined;
  hasSessionGrant(sessionId: string, key: string): boolean;
  hasRepoGrant(repoName: string, host: string): boolean;
  /** Shows the prompt and resolves with the user's answer, or "timeout". */
  prompt(input: { sessionId: string; host: string; repoName: string | null }): Promise<HostDecision>;
  now?: () => number;
}

export interface EgressCheck {
  sessionId: string;
  token: string;
  host: string;
}

export interface EgressGate {
  check(request: EgressCheck): Promise<boolean>;
  /** An answer given in the UI (also after the proxy stopped waiting). */
  record(sessionId: string, host: string, decision: HostDecision): void;
}

export function createEgressGate(deps: EgressGateDeps): EgressGate {
  const now = deps.now ?? Date.now;
  const onceUntil = new Map<string, number>();
  const denied = new Set<string>();
  const inflight = new Map<string, Promise<HostDecision>>();
  const keyOf = (sessionId: string, host: string) => `${sessionId}\n${host}`;

  function allowedNow(sessionId: string, host: string, repoName: string | null): boolean {
    const until = onceUntil.get(keyOf(sessionId, host));
    if (until !== undefined && until > now()) {
      return true;
    }
    return (
      deps.hasSessionGrant(sessionId, hostGrantKey(host)) ||
      (repoName !== null && deps.hasRepoGrant(repoName, host))
    );
  }

  function record(sessionId: string, host: string, decision: HostDecision): void {
    const key = keyOf(sessionId, host);
    if (decision === "approve") {
      onceUntil.set(key, now() + ONCE_GRANT_MS);
      denied.delete(key);
    } else if (decision === "deny") {
      denied.add(key);
    } else if (decision === "approve_session" || decision === "approve_repo") {
      denied.delete(key);
    }
  }

  async function check({ sessionId, token, host: rawHost }: EgressCheck): Promise<boolean> {
    const host = rawHost.trim().toLowerCase();
    if (!deps.identity.verify(sessionId, token) || !isValidEgressHost(host)) {
      return false;
    }
    const repoName = deps.sessionRepo(sessionId);
    if (repoName === undefined) {
      return false;
    }
    if (allowedNow(sessionId, host, repoName)) {
      return true;
    }
    const key = keyOf(sessionId, host);
    if (denied.has(key)) {
      return false;
    }
    let pending = inflight.get(key);
    if (!pending) {
      const open = [...inflight.keys()].filter((k) => k.startsWith(`${sessionId}\n`)).length;
      if (open >= MAX_OPEN_HOST_PROMPTS) {
        return false;
      }
      pending = deps.prompt({ sessionId, host, repoName }).then((decision) => {
        record(sessionId, host, decision);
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
    return allowedNow(sessionId, host, repoName);
  }

  return { check, record };
}

const MAX_BODY_BYTES = 4096;

/** Serves `POST /egress/check` on a Unix socket for the proxy (mode 0666: the proxy runs as another user). */
export async function startEgressSocketServer(
  socketPath: string,
  gate: Pick<EgressGate, "check">
): Promise<{ close(): Promise<void> }> {
  fs.rmSync(socketPath, { force: true });
  const server = http.createServer((req, res) => {
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method !== "POST" || req.url !== "/egress/check") {
      reply(404, { error: "not_found" });
      return;
    }
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      raw += chunk;
      if (raw.length > MAX_BODY_BYTES) req.destroy();
    });
    req.on("end", () => {
      let body: Partial<EgressCheck>;
      try {
        body = JSON.parse(raw) as Partial<EgressCheck>;
      } catch {
        reply(400, { error: "bad_request" });
        return;
      }
      if (typeof body.sessionId !== "string" || typeof body.token !== "string" || typeof body.host !== "string") {
        reply(400, { error: "bad_request" });
        return;
      }
      gate
        .check({ sessionId: body.sessionId, token: body.token, host: body.host })
        .then((allow) => reply(200, { allow }))
        .catch(() => reply(200, { allow: false }));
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
