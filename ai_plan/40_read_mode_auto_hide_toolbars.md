# 40 — Read mode: auto-hiding toolbars

Refines plan 39 after comparing with Chrome's two fullscreen behaviours (toolbar always shown vs. hidden and revealed from the top edge).

- Read mode now **auto-hides** both toolbars by default: the app header and the chat header slide out of view and the chat fills the window.
- **Reveal:** moving the mouse to the top 6px of the window slides both back as overlays (no layout shift). They hide again once the pointer is more than 24px below them, unless a menu inside is expanded or has keyboard focus. They are also shown for ~2s when read mode starts so the user sees where they went.
- **Touch / click:** a small handle at the top centre toggles the toolbars where there is no hover.
- **Pin toolbar** button (chat header, read mode only) keeps the toolbars in the normal layout, like Chrome's "always show toolbar"; **Auto-hide toolbar** reverses it. Entering read mode always starts auto-hidden.
- Logic lives in `useAutoHideChrome` (`src/web/useAutoHideChrome.ts`); elements marked `data-chrome-overlay` define the area that keeps the bars open. `App` owns the state and passes `toolbarPinned`, `chromeAutoHide`, `chromeRevealed`, `chromeOffset` to `ChatWorkspace`.
