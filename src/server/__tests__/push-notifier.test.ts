import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NotificationRecord, PushConfigResponse, PushSubscriptionRecord } from "../../shared/chat.js";
import { createRelayApp } from "../app.js";
import type { ServerConfig } from "../config.js";
import { createDatabase } from "../db.js";
import { createSessionEventBus } from "../eventBus.js";
import {
  buildPushPayload,
  createPushNotifier,
  PRESENCE_WINDOW_MS,
  resolveVapidKeys,
  resolveVapidSubject,
  type PushSendFn
} from "../pushNotifier.js";

const AUTH_HEADERS = { "Tailscale-User-Login": "owner@example.com" };
const JSON_HEADERS = { ...AUTH_HEADERS, "Content-Type": "application/json" };
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function config(): ServerConfig {
  const reposRoot = fs.mkdtempSync(path.join(os.tmpdir(), "relay-push-"));
  tempDirs.push(reposRoot);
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
    runtimeMode: "fake-acp"
  };
}

function approvalRecord(overrides: Partial<NotificationRecord> = {}): NotificationRecord {
  return {
    id: "n1",
    sessionId: "s1",
    sessionTitle: "Create CV Landing Page",
    repoName: "intro-hub",
    providerId: "agy",
    kind: "approval_required",
    title: "Run command",
    body: "git push origin master",
    status: "unread",
    createdAt: "2026-11-29T10:00:00.000Z",
    readAt: null,
    resolvedAt: null,
    approval: { id: "ap1" } as NotificationRecord["approval"],
    ...overrides
  };
}

const subscription = (endpoint: string) => ({
  endpoint,
  p256dh: "BPub",
  auth: "authsecret",
  deviceLabel: "iPhone",
  kinds: ["approval_required", "turn_done"] as PushSubscriptionRecord["kinds"]
});

describe("buildPushPayload", () => {
  it("adds Approve / Always approve / Deny actions and a per-approval tag", () => {
    const payload = buildPushPayload(approvalRecord());
    expect(payload).toMatchObject({
      title: "Permission needed · Create CV Landing Page",
      body: "Run command: git push origin master",
      tag: "s1:approval:ap1",
      url: "/?session=s1&notification=n1",
      approvalId: "ap1"
    });
    expect(payload?.actions?.map((a) => a.action)).toEqual(["approve", "approve_session", "deny"]);
  });

  it("has no actions for finished turns and skips non-push kinds", () => {
    const done = buildPushPayload(
      approvalRecord({ kind: "turn_done", title: "Session result ready", body: "Wrote index.html" })
    );
    expect(done).toMatchObject({ title: "Done · Create CV Landing Page", tag: "s1:turn_done" });
    expect(done?.actions).toBeUndefined();
    expect(buildPushPayload(approvalRecord({ kind: "turn_cancelled" as never }))).toBeNull();
  });
});

describe("VAPID setup", () => {
  it("generates keys once and reuses them; env overrides", () => {
    const db = createDatabase(":memory:");
    try {
      const first = resolveVapidKeys(db, {});
      expect(resolveVapidKeys(db, {})).toEqual(first);
      expect(
        resolveVapidKeys(db, { RELAY_VAPID_PUBLIC_KEY: "pub", RELAY_VAPID_PRIVATE_KEY: "priv" })
      ).toEqual({ publicKey: "pub", privateKey: "priv" });
    } finally {
      db.close();
    }
  });

  it("uses an explicit subject, then the Tailscale HTTPS origin", () => {
    expect(resolveVapidSubject({ RELAY_VAPID_SUBJECT: "mailto:me@example.org" })).toBe(
      "mailto:me@example.org"
    );
    expect(resolveVapidSubject({ TS_CERT_DOMAIN: "relay.tail1234.ts.net" })).toBe(
      "https://relay.tail1234.ts.net"
    );
  });
});

describe("push delivery", () => {
  it("sends to devices that want the kind, skips a device with the app on screen, and drops gone devices", async () => {
    const db = createDatabase(":memory:");
    try {
      const phone = db.upsertPushSubscription(subscription("https://push.apple.com/phone"));
      const mac = db.upsertPushSubscription(subscription("https://push.apple.com/mac"));
      db.upsertPushSubscription({
        ...subscription("https://fcm.googleapis.com/ipad"),
        kinds: ["turn_done"]
      });
      const gone = db.upsertPushSubscription(subscription("https://push.apple.com/gone"));

      let clock = 1_000_000;
      const send = vi.fn<PushSendFn>(async (sub) => {
        if (sub.endpoint.endsWith("/gone")) {
          throw Object.assign(new Error("Gone"), { statusCode: 410 });
        }
        return { statusCode: 201 };
      });
      const notifier = createPushNotifier({ db, send, env: {}, now: () => clock });

      notifier.notePresence(mac.id, true);
      await notifier.notify(approvalRecord());

      const endpoints = send.mock.calls.map(([sub]) => sub.endpoint).sort();
      expect(endpoints).toEqual(["https://push.apple.com/gone", "https://push.apple.com/phone"]);
      const [, rawPayload, options] = send.mock.calls[0]!;
      expect(JSON.parse(rawPayload).approvalId).toBe("ap1");
      expect(options.urgency).toBe("high");
      expect(db.listPushSubscriptions().map((s) => s.record.id)).not.toContain(gone.id);
      expect(
        db.listPushSubscriptions().find((s) => s.record.id === phone.id)?.record.lastSuccessAt
      ).toEqual(expect.any(String));

      // Presence expires: the Mac gets the next push.
      send.mockClear();
      clock += PRESENCE_WINDOW_MS + 1;
      await notifier.notify(approvalRecord({ id: "n2", approval: { id: "ap2" } as never }));
      expect(send.mock.calls.map(([sub]) => sub.endpoint).sort()).toEqual([
        "https://push.apple.com/mac",
        "https://push.apple.com/phone"
      ]);
    } finally {
      db.close();
    }
  });
});

describe("push API", () => {
  it("subscribes a device, lists it, sends a test, and removes it", async () => {
    const db = createDatabase(":memory:");
    const send = vi.fn<PushSendFn>(async () => ({ statusCode: 201 }));
    try {
      const app = createRelayApp({ config: config(), db, eventBus: createSessionEventBus(), pushSend: send });

      const bad = await app.request("/api/push/subscriptions", {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ subscription: { endpoint: "http://insecure" } })
      });
      expect(bad.status).toBe(400);

      const created = await app.request("/api/push/subscriptions", {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({
          subscription: { endpoint: "https://web.push.apple.com/abc", keys: { p256dh: "k", auth: "a" } },
          deviceLabel: "iPad",
          kinds: ["approval_required", "bogus"]
        })
      });
      expect(created.status).toBe(201);
      const record = (await created.json()) as PushSubscriptionRecord;
      expect(record).toMatchObject({ deviceLabel: "iPad", kinds: ["approval_required"] });

      const configRes = await app.request("/api/push/config", { headers: AUTH_HEADERS });
      const pushConfig = (await configRes.json()) as PushConfigResponse;
      expect(pushConfig.publicKey.length).toBeGreaterThan(40);
      expect(pushConfig.subscriptions.map((s) => s.id)).toEqual([record.id]);

      const test = await app.request(`/api/push/subscriptions/${record.id}/test`, {
        method: "POST",
        headers: AUTH_HEADERS
      });
      expect(test.status).toBe(200);
      expect(JSON.parse(send.mock.calls[0]![1]).kind).toBe("test");

      const presence = await app.request("/api/push/presence", {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ subscriptionId: record.id, visible: true })
      });
      expect(presence.status).toBe(204);

      const removed = await app.request(`/api/push/subscriptions/${record.id}`, {
        method: "DELETE",
        headers: AUTH_HEADERS
      });
      expect(removed.status).toBe(200);
      expect(db.listPushSubscriptions()).toEqual([]);
    } finally {
      db.close();
    }
  });
});
