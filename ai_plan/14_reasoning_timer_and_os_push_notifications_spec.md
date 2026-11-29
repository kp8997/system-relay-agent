# Phase 12 Spec: Reasoning Timer & OS Push Notifications

- **Target modules:** `src/web/InteractiveCards.tsx` (ThoughtBlock), `src/web/MessageTurnItem.tsx`, `src/server/db.ts`, `src/server/notificationHub.ts`, new `src/server/pushNotifier.ts`, new `public/sw.js`, `src/web/ChatWorkspace.tsx`, `src/web/NotificationCenter.tsx`
- **Status:** Implemented on the PR #65 branch (2026-11-29). Needs on-device checks (Home Screen PWA on iPhone/iPad, macOS Safari and Chrome).
- **Source:** user feedback on 2026-11-29 (iPad screenshot of a live turn showing "Reasoning…" with no timer).
- **Base:** stacked on PR #65 (`feat/phase-11-mobile-liveness-questions-sessions`), because it builds on the `turn_liveness` and notification code there.

---

## 1. Reasoning timer

**Today:** the live block reads "Reasoning…" and the finished block reads "Reasoning". Neither shows how long it took.

**Target (as in Antigravity):**
- **Live:** "Thinking · 12s", ticking every second from the first `thought_delta` of the turn.
- **Finished:** "Thought for 14s". This appears once the agent stops thinking (its first answer text or tool call after the reasoning) or when the turn ends.
- **Several thinking segments in one turn:** the label shows the total. A segment runs from a `thought_delta` to the next event of another kind.

**Data:**
- No schema change. `db.ts` already rebuilds `TurnActivityRecord` from events, which have `created_at`.
- Add `thoughtDurationMs` to `TurnActivityRecord`, computed there, so reloaded history shows "Thought for 14s" too.
- The live value comes from client timestamps of the first and last `thought_delta`.

**Tests:**
- db reconstruction sums the thinking segments;
- ThoughtBlock label: live ticking (fake timers), finished, under 1 s ("Thought for <1s").

---

## 2. OS push notifications (iOS, iPadOS, macOS)

### What exists

`ChatWorkspace` calls `new Notification()` only while the page is open and hidden. On iPhone and iPad an installed PWA is suspended in the background, so these never arrive when they matter.

### Platform facts that shape the design

- iOS and iPadOS 16.4+ support Web Push **only for Home Screen web apps** over HTTPS.
  - The relay is already served over HTTPS by `tailscale serve` (`*.ts.net`).
  - The relay container shares the Tailscale container's network, so it can reach the push services.
- Safari (iOS, iPadOS, macOS) has historically **not shown notification action buttons**. Chrome and Edge on macOS do show up to 2. So the plan:
  - offers **Approve** and **Deny** buttons where the browser supports them (`Notification.maxActions > 0`);
  - everywhere else, **tapping the notification opens the app straight onto that approval**, ready to tap.
- iOS requires every push to show a visible notification. So "don't notify me while I'm looking at the app" has to be decided **on the server**, not in the service worker.

### Architecture

```mermaid
sequenceDiagram
  participant Agent
  participant Relay as Relay (notificationHub)
  participant Push as pushNotifier
  participant APNs as Apple / FCM push service
  participant SW as Service worker (sw.js)
  participant App as PWA
  Agent->>Relay: permission request / turn ends
  Relay->>Relay: create notification row (existing)
  Relay->>Push: notify(record)
  Push->>Push: skip if a device reported "visible" < 30 s ago
  Push->>APNs: web-push (VAPID, encrypted payload)
  APNs-->>SW: push event
  SW->>SW: showNotification(title, body, tag, actions?)
  alt tap Approve / Deny (Chrome/Edge)
    SW->>Relay: POST approval decision (same-origin, Tailscale auth)
    SW->>SW: replace with "Approved: <tool>"
  else tap notification (all platforms)
    SW->>App: focus or open /?session=…&notification=…
    App->>App: select session, show the approval card
  end
```

### Server

- **Dependency:** `web-push`.
- **VAPID keys:** read from `RELAY_VAPID_PUBLIC_KEY` / `RELAY_VAPID_PRIVATE_KEY`. If unset, generate them once and store them in the data directory.
- **Schema v12:** `push_subscriptions` table with `id`, `endpoint` (unique), `p256dh`, `auth`, `device_label`, `kinds_json`, `created_at` and `last_success_at`.
- **API:**
  - `GET /api/push/config`: the public key and whether push is set up.
  - `POST /api/push/subscriptions`: upsert by endpoint, with a device label and the chosen kinds.
  - `DELETE /api/push/subscriptions/:id`.
  - `POST /api/push/test`.
  - `POST /api/presence`: a heartbeat sent every 15 s while the app is visible.
- **`pushNotifier`:**
  - Called from `notificationHub` for `approval_required`, `question_required`, `turn_done` and `turn_error`.
  - Skips sending while any device reported "visible" in the last 30 s; the in-app toast covers that case.
  - Deletes subscriptions that return 404 or 410.
  - The payload carries title, body, `tag` (session + kind, so a newer notification replaces an older one), deep-link `url`, `notificationId`, and the session and approval ids.

### Service worker (`public/sw.js`, plain JS served at `/sw.js`)

- `push`: show the notification. Approval requests get **Approve**, **Always approve** and **Deny** actions, in that priority order.
- `notificationclick`:
  - **action:** POST the decision, then show a short confirmation notification.
  - **tap:** focus an existing window and `postMessage({type: "open", url})`, or open a new one.
- Registration in `main.tsx`; the app reads `?session=` and `?notification=` on load.

### Settings UI (Notification Center → Push notifications)

- A toggle that subscribes this device. The permission prompt runs from the tap, which iOS requires.
- Per-kind switches: **Permission needed**, **Question**, **Turn finished**, **Turn failed**.
- **Send test** and a device list where you can remove devices.
- On iPhone or iPad outside the Home Screen app, the toggle is replaced by: "Add System Relay Agent to your Home Screen to get notifications" (Share → Add to Home Screen).
- Once push is on, the old in-page `new Notification()` path is turned off so you don't get duplicates.

### Security

- Notification buttons can **approve once**, **always approve** (same rule as the in-app button: that tool is auto-approved for the rest of the session) or **deny**.
- Service-worker requests are same-origin, so they go through the same Tailscale identity check as the app. No new token is introduced.
- The push payload is end-to-end encrypted by Web Push. It contains the tool title and session name, but no file contents or command output.

### Tests

- `pushNotifier` with `web-push` mocked: send, presence suppression, per-kind filter, and 410 cleanup;
- subscription API and the v12 migration;
- pure payload builder (actions only for approvals, tag, deep link);
- deep-link handling in `ChatWorkspace`.
- The service worker itself is checked on devices: iPhone (Home Screen PWA), iPad and macOS Safari/Chrome.

---

## Decisions (2026-11-29)

1. **Notification buttons: Approve, Always approve and Deny.** The user wants to grant standing permission from the lock screen without opening the app.
   - The browser decides how many buttons it shows (`Notification.maxActions`), so the service worker orders them by priority: **Approve → Always approve → Deny**.
   - Chrome on macOS shows 2 buttons, so Deny is reached by tapping the notification there.
   - Safari shows none; tapping opens the request.
2. **Branch:** commit to the same branch as PR #65 (`feat/phase-11-mobile-liveness-questions-sessions`).
