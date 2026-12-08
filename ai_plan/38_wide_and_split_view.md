# 38 — Wide view and split view for long sessions

## Problem
Long conversations force constant scrolling to compare an earlier answer with a later one, and the chat column is capped at `max-w-3xl`.

## Decision
- A **Wide view** icon button sits in the top-right header actions (only while the chat is showing). It lifts the message list and composer from `max-w-3xl` to `max-w-6xl`.
- While wide, a **Split view** button appears next to it. It adds a second *Reference view* pane showing the **same session**, with its own scroll position, so earlier and later messages can be read side by side. Side by side from `md` up; on phones the two panes stack top and bottom.
- The reference pane re-renders the same message turns (shared `renderMessageTurns`), without the live turn or queue, which stay in the primary pane next to the composer. It has Top / Bottom jump buttons.
- Leaving wide view closes the split. Both preferences persist in `localStorage` (`relay:chatWide`, `relay:chatSplit`).

## Out of scope
Showing a different session in the second pane; draggable divider. The pane's `data-session-images` root keeps lightbox galleries per pane.
