import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ListNotificationsResponse, NotificationStreamEvent } from "../../shared/chat.js";
import { createFakeAcpRuntime } from "../acpRuntime.js";
import { createRelayApp } from "../app.js";
import { loadServerConfig, type ServerConfig } from "../config.js";
import { createDatabase } from "../db.js";
import { createSessionEventBus } from "../eventBus.js";

const AUTH_HEADERS = {
  "Tailscale-User-Login": "owner@example.com"
};

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createWorkspaceWithRepos(repoNames: string[]): string {
  const root = makeTempDir("relay-notif-repos-");
  for (const name of repoNames) {
    fs.mkdirSync(path.join(root, name, ".git"), { recursive: true });
  }
  return root;
}

function createTestConfig(reposRoot: string): ServerConfig {
  const base = loadServerConfig();
  return {
    ...base,
    reposRoot,
    runtimeMode: "fake-acp",
    auth: {
      allowedTailscaleUser: "owner@example.com",
      isProduction: false,
      devAuthBypass: false,
      devAuthUser: "owner@example.com"
    }
  };
}

async function readNotificationSseUntil(
  response: Response,
  predicate: (events: NotificationStreamEvent[], latest: NotificationStreamEvent) => boolean
): Promise<NotificationStreamEvent[]> {
  const body = response.body;
  if (!body) {
    throw new Error("Expected SSE response body");
  }
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const events: NotificationStreamEvent[] = [];

  try {
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.search(/\r?\n\r?\n/);
      while (boundary !== -1) {
        const match = buffer.slice(boundary).match(/^\r?\n\r?\n/);
        const sepLen = match ? match[0].length : 2;
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + sepLen);
        boundary = buffer.search(/\r?\n\r?\n/);

        const dataLines = block
          .split(/\r?\n/)
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).replace(/^ /, ""));
        if (dataLines.length > 0) {
          const parsed = JSON.parse(dataLines.join("\n")) as NotificationStreamEvent;
          events.push(parsed);
          if (predicate(events, parsed)) {
            return events;
          }
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  throw new Error(`Timed out waiting for notification SSE predicate (saw ${events.length} events)`);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Cross-session NotificationHub and HTTP/SSE API", () => {
  it("streams permission and turn results across sessions, blocks dismissing pending approvals, and resolves cross-session", async () => {
    const reposRoot = createWorkspaceWithRepos(["alpha", "beta"]);
    const db = createDatabase(":memory:");
    const eventBus = createSessionEventBus();
    const runtime = createFakeAcpRuntime();
    const app = createRelayApp({
      config: createTestConfig(reposRoot),
      db,
      runtime,
      eventBus
    });

    try {
      const sessARes = await app.request("/api/sessions", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ repoName: "alpha", mode: "execute", title: "Alpha Session" })
      });
      const { session: sessA } = (await sessARes.json()) as { session: { id: string } };

      const sessBRes = await app.request("/api/sessions", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ repoName: "beta", mode: "execute", title: "Beta Session" })
      });
      const { session: sessB } = (await sessBRes.json()) as { session: { id: string } };

      // Subscribe to global notification stream
      const notifStream = await app.request("/api/notifications/stream", {
        headers: AUTH_HEADERS
      });
      expect(notifStream.status).toBe(200);

      const approvalCreatedPromise = readNotificationSseUntil(
        notifStream,
        (_all, latest) =>
          latest.type === "notification_created" &&
          latest.notification.kind === "approval_required" &&
          latest.notification.sessionId === sessA.id
      );

      // Start Tier 1 approval turn in session A
      const msgARes = await app.request(`/api/sessions/${sessA.id}/messages`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "[NEED_APPROVAL_TIER1] run check" })
      });
      expect(msgARes.status).toBe(202);

      const eventsUntilApproval = await approvalCreatedPromise;
      const approvalEvent = eventsUntilApproval.find(
        (ev): ev is Extract<NotificationStreamEvent, { type: "notification_created" }> =>
          ev.type === "notification_created" && ev.notification.kind === "approval_required"
      )!;
      expect(approvalEvent.pendingApprovalCount).toBe(1);
      expect(approvalEvent.notification.sessionTitle).toBe("Alpha Session");
      expect(approvalEvent.notification.approval?.tier).toBe(1);
      expect(approvalEvent.notification.approval?.status).toBe("pending");

      // Dismissing an unresolved pending approval notification must return 409 Conflict
      const conflictDismiss = await app.request(
        `/api/notifications/${approvalEvent.notification.id}`,
        {
          method: "DELETE",
          headers: AUTH_HEADERS
        }
      );
      expect(conflictDismiss.status).toBe(409);

      // Finish a turn in session B -> emits turn_done notification
      await app.request(`/api/sessions/${sessB.id}/messages`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Quick summary on beta" })
      });

      const deadline = Date.now() + 5000;
      let listBody: ListNotificationsResponse | null = null;
      while (Date.now() < deadline) {
        const listRes = await app.request("/api/notifications", { headers: AUTH_HEADERS });
        expect(listRes.status).toBe(200);
        listBody = (await listRes.json()) as ListNotificationsResponse;
        if (listBody.notifications.some((n) => n.sessionId === sessB.id && n.kind === "turn_done")) {
          break;
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      expect(listBody?.notifications.some((n) => n.sessionId === sessB.id && n.kind === "turn_done")).toBe(
        true
      );
      expect(listBody?.pendingApprovalCount).toBe(1);

      // Resolve session A's approval directly via approvals endpoint (cross-session)
      const approvalId = approvalEvent.notification.approval!.id;
      const approveRes = await app.request(`/api/sessions/${sessA.id}/approvals/${approvalId}`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ decision: "approve_session" })
      });
      expect(approveRes.status).toBe(200);

      // Wait for session A approval to resolve and its resumed turn to finish
      const finishDeadline = Date.now() + 5000;
      while (Date.now() < finishDeadline) {
        const afterRes = await app.request("/api/notifications", { headers: AUTH_HEADERS });
        const afterBody = (await afterRes.json()) as ListNotificationsResponse;
        const resolvedNotif = afterBody.notifications.find((n) => n.id === approvalEvent.notification.id);
        if (
          resolvedNotif?.approval?.status === "approved_session" &&
          afterBody.pendingApprovalCount === 0 &&
          afterBody.notifications.some((n) => n.sessionId === sessA.id && n.kind === "turn_done")
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, 40));
      }

      const finalCheck = (await (
        await app.request("/api/notifications", { headers: AUTH_HEADERS })
      ).json()) as ListNotificationsResponse;
      expect(finalCheck.pendingApprovalCount).toBe(0);
      expect(
        finalCheck.notifications.some((n) => n.sessionId === sessA.id && n.kind === "turn_done")
      ).toBe(true);

      // Mark all read & clear resolved
      const readAllRes = await app.request("/api/notifications/read-all", {
        method: "POST",
        headers: AUTH_HEADERS
      });
      expect(readAllRes.status).toBe(200);

      const clearRes = await app.request("/api/notifications/clear", {
        method: "POST",
        headers: AUTH_HEADERS
      });
      expect(clearRes.status).toBe(200);

      const emptyAfterClear = (await (
        await app.request("/api/notifications", { headers: AUTH_HEADERS })
      ).json()) as ListNotificationsResponse;
      expect(emptyAfterClear.unreadCount).toBe(0);
      expect(emptyAfterClear.notifications).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it("rejects approve_session on Tier 2 approvals server-side and leaves them pending", async () => {
    const reposRoot = createWorkspaceWithRepos(["alpha"]);
    const db = createDatabase(":memory:");
    const app = createRelayApp({
      config: createTestConfig(reposRoot),
      db,
      runtime: createFakeAcpRuntime()
    });

    try {
      const session = db.createSession({ repoName: "alpha", mode: "execute", title: "Tier 2 Guard" });
      const tier2Approval = db.createApproval({
        sessionId: session.id,
        toolName: "git_push",
        tier: 2,
        title: "Push branch",
        detail: { command: "git push origin feature" }
      });

      const forbiddenSessionApprove = await app.request(
        `/api/sessions/${session.id}/approvals/${tier2Approval.id}`,
        {
          method: "POST",
          headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
          body: JSON.stringify({ decision: "approve_session" })
        }
      );
      expect(forbiddenSessionApprove.status).toBe(400);
      expect(db.listPendingApprovals(session.id).map((item) => item.id)).toEqual([tier2Approval.id]);
      expect(db.isToolApprovedForSession(session.id, "git_push")).toBe(false);
    } finally {
      db.close();
    }
  });
});
