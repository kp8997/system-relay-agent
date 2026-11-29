import type {
  PushConfigResponse,
  PushNotificationKind,
  PushSubscriptionRecord,
  UpsertPushSubscriptionRequest
} from "../shared/chat.js";

/** This device's subscription id (localStorage), used for presence and "this device" labels. */
const SUBSCRIPTION_ID_KEY = "relay.push.subscriptionId";

export type PushSupport =
  | { state: "supported" }
  /** iPhone/iPad Safari tab: push only works from the Home Screen app. */
  | { state: "needs-home-screen" }
  | { state: "unsupported"; reason: string };

function safeLocalStorage(): Storage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

export function getStoredSubscriptionId(): string | null {
  try {
    return safeLocalStorage()?.getItem(SUBSCRIPTION_ID_KEY) ?? null;
  } catch {
    return null;
  }
}

function setStoredSubscriptionId(id: string | null): void {
  try {
    const storage = safeLocalStorage();
    if (!storage) {
      return;
    }
    if (id) {
      storage.setItem(SUBSCRIPTION_ID_KEY, id);
    } else {
      storage.removeItem(SUBSCRIPTION_ID_KEY);
    }
  } catch {
    // Storage may be blocked; push still works, presence suppression just won't.
  }
}

function isIosLike(nav: Navigator): boolean {
  const ua = nav.userAgent;
  // iPadOS reports a Mac user agent; touch points tell them apart.
  return /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && nav.maxTouchPoints > 1);
}

function isStandalone(): boolean {
  const nav = navigator as Navigator & { standalone?: boolean };
  return (
    nav.standalone === true ||
    (typeof window.matchMedia === "function" && window.matchMedia("(display-mode: standalone)").matches)
  );
}

export function detectPushSupport(): PushSupport {
  if (typeof window === "undefined" || typeof navigator === "undefined") {
    return { state: "unsupported", reason: "Not running in a browser." };
  }
  const hasApis =
    "serviceWorker" in navigator && "PushManager" in window && typeof Notification !== "undefined";
  if (isIosLike(navigator) && !isStandalone()) {
    return { state: "needs-home-screen" };
  }
  if (!hasApis) {
    return { state: "unsupported", reason: "This browser doesn't support push notifications." };
  }
  if (!window.isSecureContext) {
    return { state: "unsupported", reason: "Push needs the HTTPS (Tailscale) address." };
  }
  return { state: "supported" };
}

/** A readable default name for this device. */
export function defaultDeviceLabel(): string {
  if (typeof navigator === "undefined") {
    return "This device";
  }
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) {
    return "iPhone";
  }
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) {
    return "iPad";
  }
  if (/Macintosh/.test(ua)) {
    return /Chrome\//.test(ua) ? "Mac (Chrome)" : /Safari\//.test(ua) ? "Mac (Safari)" : "Mac";
  }
  if (/Android/.test(ua)) {
    return "Android";
  }
  return /Windows/.test(ua) ? "Windows" : "This device";
}

function urlBase64ToUint8Array(base64: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + padding).replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i += 1) {
    bytes[i] = raw.charCodeAt(i);
  }
  return bytes;
}

async function requestJson<T>(url: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: { "Content-Type": "application/json", ...(init.headers ?? {}) }
  });
  if (!response.ok) {
    let message = `Request failed (${response.status})`;
    try {
      const body = (await response.json()) as { error?: { message?: string } };
      message = body.error?.message ?? message;
    } catch {
      // Keep the generic message.
    }
    throw new Error(message);
  }
  if (response.status === 204) {
    return undefined as T;
  }
  return (await response.json()) as T;
}

export async function registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
    return null;
  }
  try {
    return await navigator.serviceWorker.register("/sw.js", { scope: "/" });
  } catch {
    return null;
  }
}

export async function fetchPushConfig(): Promise<PushConfigResponse> {
  return await requestJson<PushConfigResponse>("/api/push/config");
}

/**
 * Ask for permission (must run from a tap on iOS), subscribe with the relay's VAPID key, and
 * register this device with the relay.
 */
export async function enablePushOnThisDevice(
  publicKey: string,
  deviceLabel: string,
  kinds: PushNotificationKind[]
): Promise<PushSubscriptionRecord> {
  const permission = await Notification.requestPermission();
  if (permission !== "granted") {
    throw new Error(
      permission === "denied"
        ? "Notifications are blocked for this app. Allow them in Settings → Notifications."
        : "Notification permission wasn't granted."
    );
  }
  const registration = (await registerServiceWorker()) ?? (await navigator.serviceWorker.ready);
  await navigator.serviceWorker.ready;
  const existing = await registration.pushManager.getSubscription();
  const subscription =
    existing ??
    (await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(publicKey)
    }));
  const json = subscription.toJSON() as {
    endpoint?: string;
    keys?: { p256dh?: string; auth?: string };
  };
  const body: UpsertPushSubscriptionRequest = {
    subscription: {
      endpoint: json.endpoint ?? subscription.endpoint,
      keys: { p256dh: json.keys?.p256dh ?? "", auth: json.keys?.auth ?? "" }
    },
    deviceLabel,
    kinds
  };
  const record = await requestJson<PushSubscriptionRecord>("/api/push/subscriptions", {
    method: "POST",
    body: JSON.stringify(body)
  });
  setStoredSubscriptionId(record.id);
  return record;
}

/** Update which kinds this device receives (re-posts the existing subscription). */
export async function updateThisDeviceKinds(
  publicKey: string,
  deviceLabel: string,
  kinds: PushNotificationKind[]
): Promise<PushSubscriptionRecord> {
  return await enablePushOnThisDevice(publicKey, deviceLabel, kinds);
}

export async function removePushDevice(id: string): Promise<void> {
  await requestJson<unknown>(`/api/push/subscriptions/${encodeURIComponent(id)}`, {
    method: "DELETE"
  });
  if (getStoredSubscriptionId() === id) {
    setStoredSubscriptionId(null);
    try {
      const registration = await navigator.serviceWorker?.getRegistration("/");
      const subscription = await registration?.pushManager.getSubscription();
      await subscription?.unsubscribe();
    } catch {
      // The relay already forgot this device.
    }
  }
}

export async function sendTestPush(id: string): Promise<void> {
  await requestJson<unknown>(`/api/push/subscriptions/${encodeURIComponent(id)}/test`, {
    method: "POST"
  });
}

/** Tell the relay this device has the app on screen, so it skips pushing to it. */
export async function reportPresence(visible: boolean): Promise<void> {
  const subscriptionId = getStoredSubscriptionId();
  if (!subscriptionId) {
    return;
  }
  try {
    await fetch("/api/push/presence", {
      method: "POST",
      keepalive: !visible,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ subscriptionId, visible })
    });
  } catch {
    // Presence is best-effort.
  }
}

/** Parse `?session=…&notification=…` deep links (from notification taps). */
export function parseDeepLink(url: string): { sessionId: string; notificationId: string | null } | null {
  try {
    const parsed = new URL(url, "https://relay.local");
    const sessionId = parsed.searchParams.get("session");
    if (!sessionId) {
      return null;
    }
    return { sessionId, notificationId: parsed.searchParams.get("notification") };
  } catch {
    return null;
  }
}
