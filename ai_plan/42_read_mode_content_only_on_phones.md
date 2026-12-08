# 42 — Read mode: content only on phones

Refines plans 39–41 after phone feedback. Read mode still showed the toolbars much of the time, plus a tall composer and a dead strip at the bottom of the screen.

- **Scrolling no longer reveals the toolbars.** Bringing them back on touch scroll-up (Safari style) meant every scroll back through a long chat covered about 175px of it on a phone, because the chat header wraps to three rows there. The toolbars now come back only from the top-edge handle (touch) or the pointer at the top edge (mouse). Scrolling down, or a tap outside, still puts them away.
- **One-line composer in read mode.** While the prompt is empty, no turn is running, nothing is attached and the composer isn't in use, it shows a single line with the expand icon, and the Attach / mode / Send row is hidden. Focusing it brings the full composer back. A tap outside the form folds it again unless there's a draft. It collapses on that outside tap rather than on blur, because iOS blurs the textarea before a tap on Attach or Send lands.
- **App shell fills the screen.** The root uses `position: fixed; inset: 0` instead of `h-dvh`. In an iOS home-screen app with the `black-translucent` status bar, `100dvh` comes out one status bar short, which left a dead strip under the composer.
- Split view is unchanged: on phones the reference pane stacks under the latest messages.
