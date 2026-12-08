# 44 — Read mode composer folds on a tap, not at the start of a swipe

Follow-up to plans 42 and 43.

## Problem
After touching the chat bar on the iPad PWA, scrolling the chat stopped working until it was retried. Plan 42 folds the read-mode composer back to one line on a `pointerdown` outside it. The first touch of a swipe on the chat is such a `pointerdown`, so the composer shrank and the chat pane grew (measured 797px → 870px) as the swipe began. iOS ends a touch scroll when its scroller resizes (same cause as plan 43). The prompt also kept focus, so the on-screen keyboard stayed up.

## Decision
- Fold only on a **tap** outside the composer: `pointerdown` then `pointerup` on the same pointer within 10px. A swipe, or a pointer the browser cancels to scroll (`pointercancel`), never folds it, so the pane keeps its size through the gesture and its momentum.
- On that tap, blur the prompt if it has focus, so the iPad keyboard closes and the chat takes touches again.
- Unknown distances (`NaN`) are treated as "not a tap".

## Verification
CDP touch run, iPad-sized split read mode: after tapping the chat bar, the pane stays at 797px through the swipe (was 797 → 870px). A plain tap on the chat then folds the composer and releases focus.
