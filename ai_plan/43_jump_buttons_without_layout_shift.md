# 43 — Smooth scrolling: jump buttons without layout shift

## Problem
On the iPad PWA, scrolling up in the read-mode chat stuttered and stopped after a short distance, and the composer jumped up. Once the chat is more than 48px from the bottom, `useAutoFollowScroll` sets `showJumpToLatest`, and the "↑ Previous message / ↓ Latest" row was rendered **in flow** between the scroll pane and the composer. Inserting it shrank the scroll pane by ~44px in the middle of the swipe (measured on an iPad-sized split read mode: 870px → 826px). iOS WebKit ends a touch scroll and its momentum when the scroller resizes during the gesture.

## Options considered
1. Hide the row in read mode only: fixes the report, but phones in normal mode keep the same in-flow row and stutter.
2. Float the row everywhere: no layout shift anywhere, but adds buttons over the text in read mode, where the pane is large and split view already has Top / Bottom.
3. **Chosen: both parts.** Read mode does not show the row. Elsewhere it is positioned `absolute bottom-full` on the composer block, so it floats above the composer and never changes the pane's size.

## Notes
- Scrolling back to within 32px of the bottom still re-pins the chat to the latest message (unchanged), so read mode loses no function.
- Verified with CDP touch swipes: pane height stays constant through the gesture in read mode (870px) and normal phone mode (508px).
