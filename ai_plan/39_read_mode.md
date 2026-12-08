# 39 — Read mode (immersive chat)

Builds on plan 38. The wide-view button becomes **Read mode**: it turns the chat into an immersive reader, like a browser's reader/fullscreen view.

- Entering read mode collapses the workspace sidebar and activity rail, hides the app header (brand, Agent/Monitor/Guide tabs, status) and removes the shell's padding, rounded border and `max-w-7xl` cap. Message list and composer grow to `max-w-[100rem]` (unbounded in split view).
- Chrome comes back on demand: the chat header's existing sidebar toggle reopens the rail and sidebar; a new **Show/Hide app header** button (visible only in read mode) peeks the app header.
- `ChatWorkspace` reports `readMode` to `App` (`onReadModeChange`); `App` owns header visibility (`headerPeek`) and passes `appHeaderHidden` / `onToggleAppHeader` back. Read mode only applies to the Agent tab with an open chat; other tabs always show the header.
- Split view (plan 38) is offered while in read mode. Preferences still persist (`relay:chatWide`, `relay:chatSplit`).
