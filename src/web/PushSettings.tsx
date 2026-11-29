import { useCallback, useEffect, useState } from "react";
import {
  PUSH_NOTIFICATION_KINDS,
  type PushNotificationKind,
  type PushSubscriptionRecord
} from "../shared/chat.js";
import {
  defaultDeviceLabel,
  detectPushSupport,
  enablePushOnThisDevice,
  fetchPushConfig,
  getStoredSubscriptionId,
  removePushDevice,
  sendTestPush,
  updateThisDeviceKinds
} from "./pushClient.js";

const KIND_LABELS: Record<PushNotificationKind, string> = {
  approval_required: "Permission needed",
  question_required: "Agent question",
  turn_done: "Turn finished",
  turn_error: "Turn failed"
};

export interface PushSettingsProps {
  /** Notified when this device's subscription changes (on/off). */
  onThisDeviceChange?: (subscribed: boolean) => void;
}

/**
 * Push notification settings (inside the Notification Center): turn push on for this device,
 * pick which kinds it gets, send a test, and manage other devices.
 */
export function PushSettings({ onThisDeviceChange }: PushSettingsProps) {
  const support = detectPushSupport();
  const [publicKey, setPublicKey] = useState<string | null>(null);
  const [devices, setDevices] = useState<PushSubscriptionRecord[]>([]);
  const [thisDeviceId, setThisDeviceId] = useState<string | null>(() => getStoredSubscriptionId());
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  const reload = useCallback(async () => {
    const config = await fetchPushConfig();
    setPublicKey(config.publicKey);
    setDevices(config.subscriptions);
    const storedId = getStoredSubscriptionId();
    const stillRegistered = config.subscriptions.some((item) => item.id === storedId);
    setThisDeviceId(stillRegistered ? storedId : null);
  }, []);

  useEffect(() => {
    if (support.state !== "supported") {
      return;
    }
    void reload().catch((error: unknown) => {
      setMessage({ tone: "error", text: error instanceof Error ? error.message : "Couldn't load push settings" });
    });
  }, [reload, support.state]);

  const thisDevice = devices.find((item) => item.id === thisDeviceId) ?? null;

  const run = async (action: () => Promise<void>, success?: string) => {
    setBusy(true);
    setMessage(null);
    try {
      await action();
      if (success) {
        setMessage({ tone: "ok", text: success });
      }
    } catch (error) {
      setMessage({ tone: "error", text: error instanceof Error ? error.message : "Something went wrong" });
    } finally {
      setBusy(false);
    }
  };

  if (support.state === "needs-home-screen") {
    return (
      <div className="flex flex-col gap-1.5 rounded-xl border border-zinc-800 bg-zinc-900/60 p-3 text-xs text-zinc-300">
        <p className="font-medium text-zinc-100">Add the app to your Home Screen first</p>
        <p className="text-zinc-400">
          iPhone and iPad only deliver notifications to the Home Screen app. In Safari, tap Share →
          Add to Home Screen, open System Relay Agent from there, and turn push on here.
        </p>
      </div>
    );
  }

  if (support.state === "unsupported") {
    return (
      <p className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-3 text-xs text-zinc-400">
        {support.reason}
      </p>
    );
  }

  const toggleKind = (kind: PushNotificationKind) => {
    if (!thisDevice || !publicKey) {
      return;
    }
    const nextKinds = thisDevice.kinds.includes(kind)
      ? thisDevice.kinds.filter((item) => item !== kind)
      : [...thisDevice.kinds, kind];
    void run(async () => {
      const updated = await updateThisDeviceKinds(publicKey, thisDevice.deviceLabel, nextKinds);
      setDevices((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
    });
  };

  return (
    <div className="flex flex-col gap-2.5 rounded-xl border border-zinc-800 bg-zinc-900/60 p-3 text-xs text-zinc-300">
      <div className="flex items-center justify-between gap-2">
        <div className="flex flex-col">
          <span className="font-medium text-zinc-100">Push to this device</span>
          <span className="text-[11px] text-zinc-500">
            Approvals, questions and results, even when the app is closed.
          </span>
        </div>
        {thisDevice ? (
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await removePushDevice(thisDevice.id);
                setThisDeviceId(null);
                onThisDeviceChange?.(false);
                await reload();
              }, "Push is off for this device.")
            }
            className="min-h-8 shrink-0 rounded-lg border border-sky-500/50 bg-sky-500/15 px-3 text-[11px] font-semibold text-sky-200 transition hover:bg-sky-500/25 disabled:opacity-60"
          >
            On · Turn off
          </button>
        ) : (
          <button
            type="button"
            disabled={busy || !publicKey}
            onClick={() =>
              void run(async () => {
                const record = await enablePushOnThisDevice(publicKey!, defaultDeviceLabel(), [
                  ...PUSH_NOTIFICATION_KINDS
                ]);
                setThisDeviceId(record.id);
                onThisDeviceChange?.(true);
                await reload();
              }, "Push is on. Send a test to check it.")
            }
            className="min-h-8 shrink-0 rounded-lg bg-zinc-100 px-3 text-[11px] font-semibold text-zinc-950 transition hover:bg-white disabled:opacity-60"
          >
            {busy ? "Turning on…" : "Turn on"}
          </button>
        )}
      </div>

      {thisDevice && (
        <fieldset className="flex flex-col gap-1" disabled={busy}>
          <legend className="mb-1 text-[11px] text-zinc-400">Notify this device about</legend>
          {PUSH_NOTIFICATION_KINDS.map((kind) => (
            <label key={kind} className="flex min-h-8 items-center gap-2 rounded-md px-1 hover:bg-zinc-800/60">
              <input
                type="checkbox"
                checked={thisDevice.kinds.includes(kind)}
                onChange={() => toggleKind(kind)}
                className="h-4 w-4 accent-sky-400"
              />
              <span>{KIND_LABELS[kind]}</span>
            </label>
          ))}
        </fieldset>
      )}

      {devices.length > 0 && (
        <div className="flex flex-col gap-1">
          <span className="text-[11px] text-zinc-400">Devices</span>
          {devices.map((device) => (
            <div
              key={device.id}
              className="flex items-center justify-between gap-2 rounded-lg border border-zinc-800 bg-[#111113] px-2.5 py-1.5"
            >
              <span className="min-w-0 truncate">
                {device.deviceLabel}
                {device.id === thisDeviceId && <span className="text-zinc-500"> · this device</span>}
              </span>
              <span className="flex shrink-0 gap-1">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void run(() => sendTestPush(device.id), `Test sent to ${device.deviceLabel}.`)}
                  className="min-h-7 rounded-md px-2 text-[11px] text-zinc-300 hover:bg-zinc-800 hover:text-zinc-100"
                >
                  Send test
                </button>
                <button
                  type="button"
                  disabled={busy}
                  aria-label={`Remove ${device.deviceLabel}`}
                  onClick={() =>
                    void run(async () => {
                      await removePushDevice(device.id);
                      if (device.id === thisDeviceId) {
                        setThisDeviceId(null);
                        onThisDeviceChange?.(false);
                      }
                      await reload();
                    })
                  }
                  className="min-h-7 rounded-md px-2 text-[11px] text-rose-300 hover:bg-rose-500/10"
                >
                  Remove
                </button>
              </span>
            </div>
          ))}
        </div>
      )}

      {message && (
        <p
          role={message.tone === "error" ? "alert" : "status"}
          className={`text-[11px] ${message.tone === "error" ? "text-rose-300" : "text-emerald-300"}`}
        >
          {message.text}
        </p>
      )}
    </div>
  );
}
