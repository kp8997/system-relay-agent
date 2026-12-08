# 45 — Split view: each pane keeps its own scroll

Follow-up to plans 38 and 42 after iPad feedback. In split view the reference pane sometimes wouldn't scroll, and the whole layout (composer included) moved instead of the pane.

- **Cause: iOS scroll chaining.** A drag on a pane that is already at its end (the reference pane opened at the very top) is handed to the next scrollable ancestor, or to the page, which iOS rubber-bands. For the next drags iOS keeps routing to the page, so the pane "won't scroll" until the bounce settles.
- **Panes contain their scroll:** both the main pane and the reference pane use `overscroll-behavior-y: contain`.
- **The page never bounces:** `html` and `body` use `overscroll-behavior-y: none`. The app shell is a fixed full-screen box, and the page itself has nothing to scroll.
- **Read mode shell can't scroll:** `main` is `overflow: hidden` in read mode, so only the chat panes scroll. Outside read mode it stays `overflow-y: auto`, now with `overscroll-y-contain`, for the other tabs.
- **Reference pane opens a screen above the main pane,** at the same relative position, instead of at the very top. It shows earlier messages straight away, and a first drag has room to scroll either way.
