/*
 * System Relay Agent service worker: OS push notifications.
 *
 * Shows pushes from the relay (permission requests, questions, finished/failed turns). Approval
 * notifications carry Approve / Always approve / Deny actions where the platform shows buttons
 * (Chrome/Edge); elsewhere (Safari on iOS/iPadOS/macOS) tapping opens the app on that request.
 * Plain JS, served as-is from /sw.js (not bundled).
 */

const DECISION_LABELS = {
  approve: "Approved",
  approve_session: "Always approved",
  deny: "Denied"
};

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

function readPayload(event) {
  if (!event.data) {
    return { title: "System Relay Agent", body: "", url: "/" };
  }
  try {
    return event.data.json();
  } catch {
    return { title: "System Relay Agent", body: event.data.text(), url: "/" };
  }
}

function maxActions() {
  try {
    return typeof Notification !== "undefined" && Notification.maxActions
      ? Notification.maxActions
      : 0;
  } catch {
    return 0;
  }
}

self.addEventListener("push", (event) => {
  const payload = readPayload(event);
  const options = {
    body: payload.body || "",
    tag: payload.tag || undefined,
    renotify: Boolean(payload.tag),
    requireInteraction: payload.kind === "approval_required",
    data: {
      url: payload.url || "/",
      sessionId: payload.sessionId || null,
      approvalId: payload.approvalId || null,
      notificationId: payload.notificationId || null
    }
  };
  const limit = maxActions();
  if (Array.isArray(payload.actions) && limit > 0) {
    // Ordered by priority on the server: Approve, Always approve, Deny.
    options.actions = payload.actions.slice(0, limit);
  }
  // iOS requires every push to show a notification, so always show one.
  event.waitUntil(self.registration.showNotification(payload.title || "System Relay Agent", options));
});

async function focusOrOpen(url) {
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  for (const client of windows) {
    if ("focus" in client) {
      client.postMessage({ type: "relay-open", url });
      return client.focus();
    }
  }
  return self.clients.openWindow(url);
}

async function resolveApproval(data, decision, tag) {
  try {
    const response = await fetch(
      `/api/sessions/${encodeURIComponent(data.sessionId)}/approvals/${encodeURIComponent(data.approvalId)}`,
      {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision })
      }
    );
    if (response.ok || response.status === 409) {
      const title = response.ok ? DECISION_LABELS[decision] || "Done" : "Already handled";
      await self.registration.showNotification(title, {
        body: response.ok ? "The agent is continuing." : "This request was already answered.",
        tag,
        silent: true,
        data: { url: data.url || "/" }
      });
      return;
    }
  } catch {
    // Fall through: open the app so the user can decide there.
  }
  await focusOrOpen(data.url || "/");
}

self.addEventListener("notificationclick", (event) => {
  const notification = event.notification;
  const data = notification.data || {};
  notification.close();

  if (event.action && data.approvalId && data.sessionId && DECISION_LABELS[event.action]) {
    event.waitUntil(resolveApproval(data, event.action, notification.tag));
    return;
  }
  event.waitUntil(focusOrOpen(data.url || "/"));
});
