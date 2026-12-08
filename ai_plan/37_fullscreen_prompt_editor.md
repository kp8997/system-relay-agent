# 37 — Full-screen prompt editor

## Goal

On phones and tablets the composer textarea is two rows high and sits above the on-screen keyboard,
so a long prompt scrolls out of view. Add an expand button that opens the draft in a full-screen
editor.

## Decisions

- An expand icon sits in the top-right corner of the composer textarea (all screen sizes).
- It opens `ExpandedPromptEditor`, a portal overlay with its own textarea bound to the **same**
  draft (`promptInput` + the per-session draft store), so text carries over both ways.
- The overlay height follows `window.visualViewport`, so the text stays above the keyboard
  (iPhone and iPad). It reserves the top safe-area inset.
- Header: close (X), character count, **Done** (back to the composer, text kept), **Send**
  (closes, then runs the normal `submitComposer`, so it queues when the agent is busy).
  Ctrl/Cmd+Enter sends; Escape closes through the shared escape-layer stack.
- Plain Enter inserts a newline in the overlay on every device; sending is explicit.
- No server, schema or API changes.
