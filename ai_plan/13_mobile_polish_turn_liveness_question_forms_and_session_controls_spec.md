# Phase 11 Spec: Mobile Polish, Turn Liveness, Question Forms & Session Controls

- **Target modules:** `src/server/acpRuntime.ts`, `src/server/app.ts`, `src/server/db.ts`, `src/shared/chat.ts`, `src/web/ChatWorkspace.tsx`, `src/web/ActivityRail.tsx`, `src/web/ActivityTimeline.tsx`, `src/web/InteractiveCards.tsx`, `src/web/WorkspaceScopePopover.tsx`, `src/web/MediaLightbox.tsx`, `src/web/index.css`
- **Status:** Implemented on branch `feat/phase-11-mobile-liveness-questions-sessions` (2026-11-29). See "Implementation notes" at the end.
- **Source:** user feedback on 2026-11-29, with seven screenshots (iPhone 11 PWA, desktop, iPad).

---

## 0. Summary

| #   | Item                                                                | Kind          | Size | Risk   |
| --- | ------------------------------------------------------------------- | ------------- | ---- | ------ |
| 1   | Activity rail overlaps the iOS status bar in the PWA drawer          | bug           | S    | low    |
| 2   | `ACP turn timed out after 180000ms` on long, quiet turns             | bug           | M    | medium |
| 3   | Clickable question form when the agent asks the user to choose       | enhancement   | M    | medium |
| 4   | Pointer, zoom and grab cursors on every interactive element          | polish        | S    | low    |
| 5   | Hide empty sessions; rename, pin and delete from a ⋮ menu            | enhancement   | M    | medium |
| 6   | Escaping long open "Worked for / Reasoning" sections                  | UX            | S    | low    |
| 7   | Long branch name wraps and breaks the session header (iPad)          | bug           | XS   | low    |
| 8   | Slash-command suggestions for every `/` in the prompt, not just the first | enhancement | S    | low    |

**Proposed order:** 7 → 1 → 4 → 8 → 6 → 5 → 3 → 2. The small layout fixes ship first. The server changes (5, 3, 2) each get their own commit and their own tests.

---

## 1. Activity rail vs. iOS status bar (image 1)

**Cause.** The mobile sidebar is `fixed inset-y-0` (`ChatWorkspace.tsx:2491`). The panel beside it pads for `env(safe-area-inset-top)` (`ChatWorkspace.tsx:2505`), but `ActivityRail` (`ActivityRail.tsx:40`) only has `py-2.5`. With `viewport-fit=cover` and `black-translucent`, the rail's first icon draws under the clock.

**Fix.**
- `ActivityRail` root: `pt-[max(0.625rem,env(safe-area-inset-top))] pb-[max(0.625rem,env(safe-area-inset-bottom))] lg:py-2.5`, matching the panel next to it.
- Also pad the rail's settings button (`mt-auto`) for the home indicator.
- Add `pl-[env(safe-area-inset-left)]` to the drawer for landscape iPhones with a notch.
- **Supported devices (decided 2026-11-29): all modern iPhones.** That covers notch models (X–14, top inset about 44–48pt), Dynamic Island models (14 Pro and later, about 59pt), and models with a home button and no notch (SE 2/3, 20pt), in portrait and landscape. Because everything is driven by `env(safe-area-inset-*)` with `max()` minimums, the layout adapts to each device instead of hard-coding inset sizes.
- Also cover the session header and the composer (bottom inset), and every overlay that's fixed to a screen edge: toasts, the notification centre, the lightbox, and the drawer sheets.
- **Check:** as an installed PWA on iPhone 11 (notch) and on one Dynamic Island model. Use the Xcode Simulator for SE and landscape, because DevTools device presets can't emulate `env()`.

---

## 2. Why turns time out after 180 s, and the fix (image 2)

### What happens today

`LiveAcpConnection` runs an **inactivity** timer (`DEFAULT_ACP_TIMEOUT_MS = 180_000`, `acpRuntime.ts:212`). Each `session/update` frame resets it (`acpRuntime.ts:1596`). If no frame arrives for 180 s:

1. the child is marked `broken` and **SIGKILLed** (`terminateChild(true)`);
2. the turn fails with `ACP turn timed out after 180000ms`.

The timer is paused only for human waits (approvals, questions) and for running background tasks.

### Why this turn went quiet

The failing turn asked for a full landing page (HTML, CSS and JS) built from two CV images. The likely cause is that **the model was generating one large tool call, the file write, and ACP sends no frame until the tool call's arguments are complete.** At normal decode speeds, a 25–40 KB `index.html` takes about 2–4 minutes of quiet output. The previous turn in that session took 127 s even with streaming. The agent was working, and the relay killed it.

Other quiet stretches that hit the same timer:
- long thinking on models that don't stream thoughts;
- slow first-token latency on large image-plus-context prompts (115k tokens here);
- a single long synchronous tool, such as `npm install` that isn't run as a background task.

**Antigravity IDE.** As far as we can tell from its behaviour (its source isn't available to inspect), Antigravity has **no client-side silence watchdog**. A turn ends only when the agent reports it done, the user cancels, or the process dies. We'll copy that: **silence is not failure.**

### Fix

1. **Liveness instead of silence.** Replace the hard 180 s kill with a two-stage watchdog:
   - **Quiet notice (default 60 s without frames).** Emit a new `turn_quiet` event `{ quietForMs }`. The live timeline shows "Still working · quiet for 1m 20s" with the existing pulse dot. No kill.
   - **Hard ceiling (default 20 min of silence, plus a 60 min cap on total turn time).** Only then fail the turn. Set both with `RELAY_ACP_IDLE_TIMEOUT_MS` and `RELAY_ACP_TURN_MAX_MS` in `config.ts`, passed through `sessionPool` (it already accepts `timeoutMs`).
   - **Decided 2026-11-29:**
     - 60 s quiet notice, 20 min silence limit, 60 min total limit.
     - Both clocks pause while the agent waits on the user.
     - At 50 min, show a warning with a **Keep going (+30 min)** button (`POST /api/sessions/:id/turn/extend`).
     - The error message names which limit was hit.
2. **More liveness signals.** Any of these resets the quiet clock: stdout bytes (including partial lines), stderr bytes, and a `tool_call` with status `pending` or `in_progress` that hasn't completed yet. An open tool call pauses the timer the same way background tasks do.
3. **Gentle stop on the ceiling.** When the ceiling is hit, send `session/cancel` first (as user cancel already does) and wait up to 5 s before SIGKILL. Keep the partial assistant text and tool calls so Retry can continue from them.
4. **The Cancel button stays as it is.** It's the user's override at any point.
5. **Diagnostics.** On every quiet notice and every failure, log the last frame's kind and age, the open tool-call ids, and the stdout byte count. That confirms the cause above on the next real case instead of us guessing.

**Tests** (`acpRuntime` fake child):
- 90 s of silence emits `turn_quiet` and doesn't fail;
- an open `tool_call` holds the turn past the idle limit;
- the ceiling sends `session/cancel` before the kill;
- stderr chatter counts as activity.

---

## 3. Clickable question form (image 3)

### What exists

The relay already handles structured question RPCs (`relay/ask_question`, `session/ask_question`, `session/request_user_input`, `acpRuntime.ts:1534`). It persists `QuestionRecord` and renders a `QuestionCard` (`InteractiveCards.tsx:361`). **The Antigravity agent never calls them.** It asks in plain text, as in image 3 ("[1] … [2] … [3] …"), and the user has to type `[3]` back.

### Design

Two ways to detect a question. Both produce the same `QuestionCard`.

1. **Fenced block (preferred, exact).** Tell the agent to ask choices as a fenced block:
   ````
   ```relay-question
   {"question":"Which git identity should I use?","options":[{"label":"Khang Phan + noreply","description":"…"},…],"multiSelect":false,"allowFreeText":true}
   ```
   ````
   Deliver that instruction through a short relay rules file that is copied into the sandbox's agent rules on session start (same mechanism as the skills mount; confirm the exact path while implementing). The renderer hides the raw block and shows the form.
2. **Text heuristic (fallback).** When the **final** assistant message of a finished turn ends with a numbered or bracketed list of 2–6 options (`[1] …`, `1. …`, `1) …`, `Option A …`) after a sentence ending in `?`, show the same form **automatically** (decided 2026-11-29), with a small "Detected options" note. No server state is needed; it's derived on the client from the message.

### UI (modeled on Claude's question picker; Antigravity has no equivalent)

- The card is docked **above the composer**, not inline in the scrolling chat, so it stays visible. The question appears in bold, with options as full-width rows: number keycap, label, and a one-line description underneath.
- Single-select: click or press `1`–`9` to answer immediately. Multi-select: checkboxes plus **Submit**.
- An **Other…** row expands an inline text field.
- **Dismiss (Esc)** closes the card and returns focus to the composer, for when the user wants to answer freely.
- Answering sends a normal user message, formatted as `Option 3: Relay System (invisibledark3@…)`, or the free text for **Other**. For questions that came in over RPC, keep the existing `answerQuestion` path.
- After the answer is sent, the card collapses into the transcript as a small receipt ("Answered: Option 3").
- Mobile: rows are at least 44 px tall and the card scrolls inside itself, capped at 50 dvh.

**Tests:** parser unit tests (bracketed, numbered, prose-only/no match, more than 6 options/no match, code blocks ignored); card tests for keyboard selection, Other, and Dismiss.

---

## 4. Cursors on everything clickable

**Cause.** Tailwind v4's Preflight resets `button { cursor: default }`. Only a few components add `cursor-pointer` by hand.

**Fix (global, in `index.css` `@layer base`):**
```css
button:not(:disabled), [role="button"]:not([aria-disabled="true"]), a[href],
summary, select, label[for], [role="menuitem"], [role="option"], [role="tab"],
input[type="checkbox"], input[type="radio"], input[type="file"] { cursor: pointer; }
:disabled, [aria-disabled="true"] { cursor: not-allowed; }
```

**Lightbox and media:**
- Inline image and media thumbnails get `cursor-zoom-in`.
- In the lightbox, use `cursor-zoom-in` at 100% (a click or double-click zooms), `cursor-grab` once zoomed, and `cursor-grabbing` while panning. Ctrl+wheel and pinch keep the cursor in sync. Today it shows `grab` even when there is nothing to pan.
- The close and backdrop areas get `cursor-zoom-out`.

**Audit:** grep for `onClick` on non-button elements (`div`, `span`, `li`) and convert them to `<button>`, or add `role="button"` and `tabIndex`, so the global rule and keyboard access both cover them.

---

## 5. Session list: hide empty sessions, plus rename, pin and delete (image 4)

### 5a. A session appears in the list only after the first prompt (Antigravity behaviour)

**Decision (2026-11-29):** copy Antigravity. Pressing **+** opens a blank chat that is **not** in the left panel. It shows up only once the first prompt is sent and the agent starts working. Empty sessions are not kept around for a delayed cleanup.

`POST /api/sessions` still runs as soon as **+** is pressed, because pending image uploads need a session id. Today that leaves empty sessions behind ("sandbox-test session" twice in image 4).

- **Server list:** `listSessions` returns only sessions with at least one message: `WHERE EXISTS (SELECT 1 FROM messages WHERE session_id = s.id)`.
- **Client list:** an empty active session is **not** shown in the panel. The header shows it as a new chat. It's added to the top of the list when the first `user_message` arrives.
- **Reuse instead of piling up:** pressing **+** while already on an empty chat reuses it, and only applies any repo, mode or model changes.
- **Discard straight away:** an empty session is deleted as soon as it's no longer needed: when you switch to another session, close the tab (`navigator.sendBeacon` to `DELETE`), or the server finds one with no messages that isn't active and is older than 10 minutes at startup. The last case is a safety net for crashes, not a scheduled cleanup. Any pending uploads are deleted with it.
- *Considered and rejected:* a draft that exists only in the browser until the first send. Pending uploads and resource attachments are tied to the server session, so that would mean reworking the upload flow. Seen from the UI, the result is the same.

### 5b. ⋮ menu: Rename, Pin, Delete

- **Schema v11:** `ALTER TABLE sessions ADD COLUMN pinned_at TEXT` (nullable). Add `pinnedAt: string | null` to `SessionRecord`.
- **API:**
  - `PATCH /api/sessions/:id` accepts `title?: string` (1–120 chars, trimmed) and `pinned?: boolean`.
  - Title and pin changes are **allowed during an active turn**. The existing 409 still applies to `repoName`, `mode` and the other fields.
  - The relay must not overwrite a user-set title with its own auto-generated one. Add a `title_locked` flag, set when the user renames.
- **Order:** pinned first (by `pinned_at` desc), then the current order. A small pin icon appears next to the title, and there's a "Pinned" subheading when any session is pinned.
- **Delete:** `DELETE /api/sessions/:id` already removes the DB rows (messages, artifacts and attachment rows cascade) and the attachment directory. Add:
  - the confirm dialog shows what will be freed ("12 messages · 4 images · 2 artifacts · 3.1 MB"), from a new `GET /api/sessions/:id/footprint`;
  - deleting the active session selects the next one in the list.
- **UI:**
  - The session row becomes a `div` containing the select button and a `⋮` icon button.
  - On pointer devices the `⋮` shows on row hover or focus. On touch devices, and on the selected row, it's always visible, because touch has no hover.
  - The menu has Rename, Pin/Unpin, and Delete (in red). Rename edits the title in place: Enter saves, Esc cancels.
  - The menu is keyboard navigable and uses the existing `keyboardLayers` so Esc closes the menu, not the drawer.

**Tests:** db tests (list filter, pin order, title lock, migration from v10); app tests (PATCH during an active turn: title is allowed, repo is blocked; footprint); a UI test for the menu.

---

## 6. Escaping long open sections (image 5)

Recommended: do both of the following, and don't add an inner scroll area. A scroll area inside the chat traps the wheel and the iPad swipe, which is the problem you're describing.

1. **Sticky section header.** When a "Worked for…" or "Reasoning" section is open, its header row becomes `position: sticky; top: 0` inside the chat scroller, with a solid background. Wherever you are inside the section, the header stays at the top. Tapping it collapses the section and scrolls back to its start.
2. **Footer collapse button.** At the bottom of an open section, add a quiet "Collapse ↑" button that does the same thing.

Also add an **"↑ Previous message"** jump (next to the existing "↓ Latest" pill) that scrolls to the previous user message. It helps in long transcripts with sections open.

**Tests:** collapse from the footer restores the scroll position to the section header; the sticky header gets the right classes.

---

## 7. Branch name breaks the header (image 6)

`WorkspaceScopePopover.tsx:149`: the branch `<span>` has no `truncate` or `whitespace-nowrap`, so `feat/phase-10-tasks-retry-images-notifications-quota` wraps onto three lines inside the pill.

**Fix:**
- branch span: `min-w-0 max-w-[12rem] truncate whitespace-nowrap`, with a `title` attribute showing the full name;
- repo label span: `max-w-[8rem] truncate`;
- pill: `min-w-0`, and the session title gets `min-w-0 truncate` so the title shrinks first;
- below `md`, hide the ahead/behind counts in the pill; they stay visible in the popover.

---

## 8. Slash suggestions for every `/` (image 7)

**Cause.** `ChatWorkspace.tsx:2035` only matches when the **whole input** is the slash token (`/^\/([^\s]*)$/`). Typing `/to-tickets and /set` shows nothing.

**Fix:**
- Find the token **at the cursor**: take `promptInput.slice(0, caret)` and match `/(^|\s)\/([^\s/]*)$/`.
- Track the cursor position through `onSelect` and `onKeyUp`.
- Choosing a command replaces only that token (from its start to the cursor), adds a trailing space, and puts the cursor after it.
- The menu opens next to the composer as it does now. Arrow keys, Enter, Tab and Esc work as today.
- Paths such as `src/web` don't trigger the menu: the `/` must start the input or follow whitespace, and URLs (`https://`) are excluded.

**Tests:** first-position, middle and end tokens; replace keeps the surrounding text; the URL and path cases don't open the menu.

---

## Out of scope

- Real Antigravity source inspection (not available); item 2 copies its observable behaviour.
- Syncing pins across devices beyond what the shared SQLite already gives.

---

## Implementation notes (2026-11-29)

Where the build differs from the plan above:

- **Item 2, partial output:** stopping a turn at a limit does **not** keep the partial assistant text as a message. Turn errors clear the streamed text as before, but files the agent already wrote stay in the repo. Keeping partial text would change how Retry treats the failed turn, so it is left for a follow-up.
- **Item 2, limits:** the quiet notice is capped at half the idle limit, so a small `RELAY_ACP_IDLE_TIMEOUT_MS` still gets a notice before the stop. The near-limit warning fires 10 min before the total limit (or at 5/6 of it for short limits).
- **Item 3, how the agent learns the format:** instead of a rules file mounted into the sandbox, the `relay-question` instructions are appended once, after the first prompt of each ACP connection (`RELAY_QUESTION_PROTOCOL_NOTE`). This needs no provider-specific rules path and costs one short paragraph per warm session.
- **Item 5, blank-session cleanup:** blank chats are discarded straight away when you switch away, press **+**, or close the tab (`POST /api/sessions/:id/discard-if-empty`, with `keepalive` on `pagehide`). Server startup also removes blank sessions older than 10 minutes, as a safety net for crashes.
- **Item 6:** the "↑ Previous message" pill appears together with "↓ Latest", i.e. when you've scrolled up, so it never takes up space while you're following the live output.
- **Tests:** run under Node 20 (`~/.nvm/versions/node/v20.19.6`). The installed `better-sqlite3` binary was built for Node 20, and the default Node 26 can't load it.
