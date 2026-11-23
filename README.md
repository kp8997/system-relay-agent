# Product Vision & Goals

**System Relay Agent** is a mobile-first (**iPad landscape + iPhone portrait**) remote mission-control and code-review web application (PWA) for interacting with a persistent, server-side Gemini coding agent on a headless **Oracle Cloud Ubuntu server** (20 GB RAM, 200 GB storage).

Rather than squeezing a desktop IDE or fragile SSH terminal onto a touch screen, the app acts as an **Antigravity-style control surface** tailored for mobile ergonomics:

- **Zero public attack surface**: Exposed exclusively over your private **Tailscale** tailnet via HTTPS (`tailscale serve`), with zero-password Tailscale identity auth and no interference with your existing Nginx routes.
- **Gemini Pro subscription powered**: Uses **Gemini CLI in ACP mode (`gemini --acp`)** so you leverage your existing Gemini Pro plan quota while gaining native structured streaming, read-only Plan Mode, and interactive permission prompts.
- **Three-zone workspace confinement**: The AI agent can access only your designated workspace root—split into editable Git repositories (`/workspace/repos`), read-only local context (`/workspace/context`), and your PWA-uploaded personal knowledge library (`/workspace/uploaded_documents`, split into immutable `originals/` and Git-tracked Markdown `notes/`)—enforced at the OS/container level.
- **Resilient mobile streaming**: Real-time token streaming, tool progress, diffs, permission prompts, and structured questions survive iOS tab suspension and Wi-Fi/5G network switches via an append-only SQLite event log, client cursor persistence, and SSE replay.
- **Self-updating & multi-repo CI/CD**: Keeps the deployed live Relay instance completely separated from your agent-editable source workspace, with automated **GitHub Actions** CI/CD, health-checked rollbacks, and multi-repo push support across any active Git repo in `/workspace/repos`.
