import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";

type Listener = (event: Record<string, unknown>) => void;

function loadServiceWorker(options: { maxActions: number; fetchStatus?: number }) {
  const listeners = new Map<string, Listener>();
  const shown: Array<{ title: string; options: Record<string, unknown> }> = [];
  const windowClient = { focus: vi.fn(async () => undefined), postMessage: vi.fn() };
  const fetchMock = vi.fn(async () => ({ ok: (options.fetchStatus ?? 200) < 300, status: options.fetchStatus ?? 200 }));
  const self = {
    addEventListener: (type: string, fn: Listener) => listeners.set(type, fn),
    skipWaiting: vi.fn(),
    registration: {
      showNotification: vi.fn(async (title: string, opts: Record<string, unknown>) => {
        shown.push({ title, options: opts });
      })
    },
    clients: {
      claim: vi.fn(),
      matchAll: vi.fn(async () => [windowClient]),
      openWindow: vi.fn()
    }
  };
  const source = fs.readFileSync(path.resolve(__dirname, "../../../public/sw.js"), "utf8");
  vm.runInNewContext(source, {
    self,
    fetch: fetchMock,
    Notification: { maxActions: options.maxActions },
    JSON,
    Array,
    encodeURIComponent
  });

  const dispatch = async (type: string, event: Record<string, unknown>) => {
    let pending: Promise<unknown> = Promise.resolve();
    listeners.get(type)!({ ...event, waitUntil: (p: Promise<unknown>) => (pending = p) });
    await pending;
  };
  return { dispatch, shown, fetchMock, windowClient, self };
}

const approvalPayload = {
  title: "Permission needed · Landing page",
  body: "Run command: git push",
  tag: "s1:approval:ap1",
  url: "/?session=s1&notification=n1",
  notificationId: "n1",
  sessionId: "s1",
  kind: "approval_required",
  approvalId: "ap1",
  actions: [
    { action: "approve", title: "Approve" },
    { action: "approve_session", title: "Always approve" },
    { action: "deny", title: "Deny" }
  ]
};

const pushEvent = (payload: unknown) => ({ data: { json: () => payload, text: () => "" } });

describe("service worker", () => {
  it("shows as many actions as the platform allows, in priority order", async () => {
    const chrome = loadServiceWorker({ maxActions: 2 });
    await chrome.dispatch("push", pushEvent(approvalPayload));
    expect(chrome.shown[0]!.title).toBe("Permission needed · Landing page");
    expect((chrome.shown[0]!.options.actions as Array<{ action: string }>).map((a) => a.action)).toEqual([
      "approve",
      "approve_session"
    ]);
    expect(chrome.shown[0]!.options.requireInteraction).toBe(true);

    const safari = loadServiceWorker({ maxActions: 0 });
    await safari.dispatch("push", pushEvent(approvalPayload));
    expect(safari.shown[0]!.options.actions).toBeUndefined();
  });

  it("resolves the approval from an action button and confirms it", async () => {
    const sw = loadServiceWorker({ maxActions: 3 });
    const notification = { data: { ...approvalPayload }, tag: approvalPayload.tag, close: vi.fn() };
    await sw.dispatch("notificationclick", { action: "approve_session", notification });

    expect(sw.fetchMock).toHaveBeenCalledWith(
      "/api/sessions/s1/approvals/ap1",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ decision: "approve_session" }) })
    );
    expect(sw.shown.at(-1)!.title).toBe("Always approved");
    expect(sw.windowClient.focus).not.toHaveBeenCalled();
  });

  it("opens the app on the request when the notification itself is tapped", async () => {
    const sw = loadServiceWorker({ maxActions: 0 });
    const notification = { data: { url: approvalPayload.url }, tag: "t", close: vi.fn() };
    await sw.dispatch("notificationclick", { action: "", notification });
    expect(sw.windowClient.postMessage).toHaveBeenCalledWith({ type: "relay-open", url: approvalPayload.url });
    expect(sw.windowClient.focus).toHaveBeenCalled();
  });

  it("opens the app when the approval call fails", async () => {
    const sw = loadServiceWorker({ maxActions: 3, fetchStatus: 500 });
    const notification = { data: { ...approvalPayload }, tag: approvalPayload.tag, close: vi.fn() };
    await sw.dispatch("notificationclick", { action: "approve", notification });
    expect(sw.windowClient.focus).toHaveBeenCalled();
  });
});
