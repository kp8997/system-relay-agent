import webpush from "web-push";
import {
  PUSH_NOTIFICATION_KINDS,
  type NotificationRecord,
  type PushNotificationKind,
  type PushNotificationPayload
} from "../shared/chat.js";
import type { RelayDatabase, StoredPushSubscription } from "./db.js";

/**
 * OS push notifications (Web Push) for iOS/iPadOS Home Screen apps, macOS Safari and Chromium.
 *
 * The relay pushes approval requests, questions and finished/failed turns to every subscribed
 * device, except a device that currently has the app open on screen (it reports presence), since
 * the in-app toast already covers that device.
 */

/** Same shape as `web-push`'s sendNotification, injectable for tests. */
export type PushSendFn = (
  subscription: { endpoint: string; keys: { p256dh: string; auth: string } },
  payload: string,
  options: {
    vapidDetails: { subject: string; publicKey: string; privateKey: string };
    TTL: number;
    urgency: "high" | "normal";
  }
) => Promise<{ statusCode: number }>;

export interface PushNotifier {
  publicKey: string;
  /** Called by the app for every new in-app notification. */
  notify(record: NotificationRecord): Promise<void>;
  /** Device `subscriptionId` has the app open and visible (heartbeat). */
  notePresence(subscriptionId: string, visible: boolean): void;
  sendTest(subscriptionId: string): Promise<boolean>;
  /** A relay-level alert (not tied to a session), sent to devices that get "Failed" alerts. */
  sendSystemAlert(alert: { title: string; body: string; tag: string; url?: string }): Promise<void>;
}

/** A device counts as "looking at the app" for this long after its last visible heartbeat. */
export const PRESENCE_WINDOW_MS = 30_000;
const PUSH_TTL_SECONDS = 60 * 60;
const VAPID_PUBLIC_SETTING = "vapid_public_key";
const VAPID_PRIVATE_SETTING = "vapid_private_key";

const KIND_LABELS: Record<PushNotificationKind, string> = {
  approval_required: "Permission needed",
  question_required: "Question",
  turn_done: "Done",
  turn_error: "Failed"
};

function isPushKind(kind: string): kind is PushNotificationKind {
  return (PUSH_NOTIFICATION_KINDS as readonly string[]).includes(kind);
}

function truncate(text: string, max: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed.length <= max ? collapsed : `${collapsed.slice(0, max - 1)}…`;
}

/** Build the push payload for a notification, or null when the kind isn't pushed. */
export function buildPushPayload(record: NotificationRecord): PushNotificationPayload | null {
  if (!isPushKind(record.kind)) {
    return null;
  }
  const kind = record.kind;
  const title = `${KIND_LABELS[kind]} · ${truncate(record.sessionTitle || "Session", 60)}`;
  const body =
    kind === "approval_required"
      ? truncate(`${record.title}: ${record.body}`, 180)
      : truncate(record.body || record.title, 180);
  const params = new URLSearchParams({ session: record.sessionId, notification: record.id });
  const payload: PushNotificationPayload = {
    title,
    body,
    tag: `${record.sessionId}:${kind}`,
    url: `/?${params.toString()}`,
    notificationId: record.id,
    sessionId: record.sessionId,
    kind
  };
  const approvalId = record.approval?.id;
  if (kind === "approval_required" && approvalId) {
    // One notification per approval, so a second request doesn't replace the first.
    payload.tag = `${record.sessionId}:approval:${approvalId}`;
    payload.approvalId = approvalId;
    payload.actions = [
      { action: "approve", title: "Approve" },
      { action: "approve_session", title: "Always approve" },
      { action: "deny", title: "Deny" }
    ];
  }
  return payload;
}

/** Load VAPID keys from env, else from relay_settings, generating and storing them once. */
export function resolveVapidKeys(
  db: RelayDatabase,
  env: NodeJS.ProcessEnv = process.env
): { publicKey: string; privateKey: string } {
  const envPublic = env.RELAY_VAPID_PUBLIC_KEY?.trim();
  const envPrivate = env.RELAY_VAPID_PRIVATE_KEY?.trim();
  if (envPublic && envPrivate) {
    return { publicKey: envPublic, privateKey: envPrivate };
  }
  const storedPublic = db.getRelaySetting(VAPID_PUBLIC_SETTING);
  const storedPrivate = db.getRelaySetting(VAPID_PRIVATE_SETTING);
  if (storedPublic && storedPrivate) {
    return { publicKey: storedPublic, privateKey: storedPrivate };
  }
  const generated = webpush.generateVAPIDKeys();
  db.setRelaySetting(VAPID_PUBLIC_SETTING, generated.publicKey);
  db.setRelaySetting(VAPID_PRIVATE_SETTING, generated.privateKey);
  return generated;
}

/**
 * VAPID subject: Apple rejects tokens without a valid `mailto:` or `https:` subject. Prefer an
 * explicit RELAY_VAPID_SUBJECT, then the Tailscale HTTPS origin.
 */
export function resolveVapidSubject(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.RELAY_VAPID_SUBJECT?.trim();
  if (explicit && /^(mailto:|https:\/\/)/.test(explicit)) {
    return explicit;
  }
  const certDomain = env.TS_CERT_DOMAIN?.trim();
  if (certDomain) {
    return `https://${certDomain}`;
  }
  return "mailto:relay-admin@example.com";
}

export function createPushNotifier({
  db,
  send = webpush.sendNotification as unknown as PushSendFn,
  env = process.env,
  now = () => Date.now()
}: {
  db: RelayDatabase;
  send?: PushSendFn;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}): PushNotifier {
  const keys = resolveVapidKeys(db, env);
  const subject = resolveVapidSubject(env);
  const visibleUntil = new Map<string, number>();

  const deliver = async (
    subscription: StoredPushSubscription,
    payload: PushNotificationPayload
  ): Promise<boolean> => {
    try {
      const result = await send(
        {
          endpoint: subscription.endpoint,
          keys: { p256dh: subscription.p256dh, auth: subscription.auth }
        },
        JSON.stringify(payload),
        {
          vapidDetails: { subject, publicKey: keys.publicKey, privateKey: keys.privateKey },
          TTL: PUSH_TTL_SECONDS,
          urgency: payload.kind === "approval_required" ? "high" : "normal"
        }
      );
      if (result.statusCode >= 200 && result.statusCode < 300) {
        db.markPushSubscriptionSuccess(subscription.record.id, new Date(now()).toISOString());
        return true;
      }
      return false;
    } catch (error) {
      const statusCode = (error as { statusCode?: number }).statusCode;
      if (statusCode === 404 || statusCode === 410) {
        // The browser unsubscribed or the device was reset: forget it.
        db.deletePushSubscription(subscription.record.id);
      } else {
        console.warn(
          `[push] delivery to ${subscription.record.deviceLabel} failed:`,
          statusCode ?? (error instanceof Error ? error.message : String(error))
        );
      }
      return false;
    }
  };

  return {
    publicKey: keys.publicKey,

    async notify(record) {
      const payload = buildPushPayload(record);
      if (!payload || payload.kind === "test" || payload.kind === "system") {
        return;
      }
      const kind = payload.kind;
      const current = now();
      const targets = db
        .listPushSubscriptions()
        .filter((sub) => sub.record.kinds.includes(kind))
        .filter((sub) => (visibleUntil.get(sub.record.id) ?? 0) <= current);
      await Promise.all(targets.map((sub) => deliver(sub, payload)));
    },

    notePresence(subscriptionId, visible) {
      if (visible) {
        visibleUntil.set(subscriptionId, now() + PRESENCE_WINDOW_MS);
      } else {
        visibleUntil.delete(subscriptionId);
      }
    },

    async sendSystemAlert(alert) {
      const payload: PushNotificationPayload = {
        title: alert.title,
        body: truncate(alert.body, 180),
        tag: alert.tag,
        url: alert.url ?? "/",
        notificationId: null,
        sessionId: null,
        kind: "system"
      };
      const targets = db.listPushSubscriptions().filter((sub) => sub.record.kinds.includes("turn_error"));
      await Promise.all(targets.map((sub) => deliver(sub, payload)));
    },

    async sendTest(subscriptionId) {
      const target = db.listPushSubscriptions().find((sub) => sub.record.id === subscriptionId);
      if (!target) {
        return false;
      }
      return await deliver(target, {
        title: "System Relay Agent",
        body: "Push notifications are working on this device.",
        tag: "relay:test",
        url: "/",
        notificationId: null,
        sessionId: null,
        kind: "test"
      });
    }
  };
}
