# 41 — Read mode: getting out on iPad and touch screens

Fixes plan 40 on the iPad PWA, where read mode could not be left.

## Problem
The PWA uses `viewport-fit=cover` with `apple-mobile-web-app-status-bar-style=black-translucent`, so `top: 0` is under the iOS status bar. The reveal handle sat there: hidden behind the clock and not tappable (iOS keeps status-bar taps for scroll-to-top). The top-edge reveal only listened to mouse pointers, so touch had no way to bring the toolbars back, and with them the **Exit read mode** button.

## Decision
- **Handle** moves to `top: env(safe-area-inset-top)`, becomes a visible pill with a chevron and a 112×44px tap target.
- **Touch scroll** (Safari-style): scrolling up by 40px reveals the toolbars, scrolling down hides them. Only after a touch pointer, so mouse-wheel reading on desktop is unaffected.
- **Tap outside** the revealed toolbars hides them on touch.
- **Esc** leaves read mode (shared Escape layer, priority 10, so open dialogs and menus close first). Useful with an iPad keyboard and on desktop.
- The mouse/trackpad reveal edge is measured below the safe area, so an iPad trackpad reaches it.
- While toolbars are hidden, the chat gets `padding-top: max(0.5rem, env(safe-area-inset-top))` so messages do not start under the status bar.
