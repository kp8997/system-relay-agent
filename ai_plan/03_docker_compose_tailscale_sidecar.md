# Portable Docker Compose + Tailscale Sidecar Architecture (Phase 1.6)

## 1. Executive Summary — Built for a Portable "AI Hub"

Running **System Relay Agent** with **Docker Compose + a Tailscale Sidecar container (Option 2)** packages the entire control plane, reverse proxy, HTTPS termination, and agent sandbox as a self-contained stack:

- **Zero host runtime dependencies**: Any future Ubuntu/Linux "AI hub" server needs **only Docker** installed—no Node.js, pnpm, `systemd` unit files, or custom `sudoers` rules on the host.
- **Zero host ports exposed**: `tailscale` and `relay` never publish any port on the Ubuntu host (nothing binds to `:80`, `:443`, or even `8787` on the host network). Your existing Nginx apps (`gomoku`, `english-app`, `wogi-ruby`) remain 100% isolated.
- **Clean `:443` Tailnet URL**: Your iPadOS / iOS PWA connects to **`https://relay-agent.<tailnet>.ts.net`** (standard HTTPS, no `:8443` port suffix) using Tailscale's automatic Let's Encrypt certificate.
- **Preserves strict loopback enforcement in code**: Because `relay` uses `network_mode: service:tailscale`, both containers share the same loopback interface—so `relay` stays bound strictly to **`127.0.0.1:8787`** with zero changes to `src/server/config.ts`.

---

## 2. System Architecture

```mermaid
flowchart TB
  PWA["iPadOS / iOS PWA (Safari / Home Screen Standalone)"]
  Nginx["Host Nginx (:80/:443 — gomoku, english-app, wogi-ruby, Untouched)"]
  DockerSock["Host Docker Daemon (/var/run/docker.sock)"]

  subgraph Compose["Docker Compose Stack (~/system-relay-agent-deploy)"]
    TS["Container 1: tailscale (tailscale/tailscale + tailscale_state volume + serve.json :443 -> 127.0.0.1:8787)"]
    Relay["Container 2: relay (network_mode: service:tailscale — Node 22 + dist/web + dist/server + docker-cli)"]
    DB["SQLite Volume (system-relay-data -> /var/lib/system-relay-agent/relay.db)"]
    Proxy["Container 3: relay-proxy (system-relay-proxy:latest — Google-Only Allowlist)"]
  end

  subgraph Ephemeral["Container 4: Ephemeral Per-Turn Sandbox (NO docker.sock)"]
    Sandbox["system-relay-sandbox:latest (agy acp, --user 1001:1001, --read-only, --cap-drop=ALL)"]
  end

  Workspace["Host Workspace (/srv/agent-workspace)"]
  Repos["/srv/agent-workspace/repos (:rw in Sandbox)"]
  Context["/srv/agent-workspace/context (:ro in Sandbox)"]
  Uploads["/srv/agent-workspace/uploaded_documents (:ro in Sandbox)"]
  OAuth["Volume: system-relay-gemini-oauth (:rw -> /home/relay-agent/.gemini)"]
  Google["Google Gemini & OAuth APIs (HTTPS)"]

  PWA -->|"WireGuard Tailnet HTTPS :443"| TS
  TS -->|"127.0.0.1:8787 + Tailscale-User-Login"| Relay
  Relay --> DB
  Relay -->|"docker run --rm -i (stdio JSON-RPC)"| DockerSock
  DockerSock -->|"Spawns trapped on system-relay-internal"| Sandbox
  Relay -->|"Reads repos"| Repos
  Sandbox --> Repos
  Sandbox --> Context
  Sandbox --> Uploads
  Sandbox --> OAuth
  Sandbox -->|"HTTP/HTTPS Proxy (system-relay-internal)"| Proxy
  Proxy -->|"system-relay-egress"| Google
```

*(Note: Host Nginx remains completely separate on `:80`/`:443` and never routes traffic to `tailscale`, `relay`, `relay-proxy`, or `system-relay-sandbox`.)*

---

## 3. End-to-End Request Flow from iPadOS

```mermaid
sequenceDiagram
  participant PWA as "iPadOS PWA (Tailscale ON)"
  participant TS as "Tailscale Sidecar (:443)"
  participant Relay as "Relay Container (127.0.0.1:8787)"
  participant Sandbox as "Sandbox Container (agy acp)"
  participant Proxy as "relay-proxy (:3128)"
  participant Google as "Google Gemini / OAuth"

  PWA->>TS: "GET / (HTTPS over Tailnet)"
  TS->>Relay: "http://127.0.0.1:8787/ + Tailscale-User-Login"
  Relay-->>PWA: "Compiled React PWA (dist/web/)"
  PWA->>TS: "GET /api/health & GET /api/repos"
  TS->>Relay: "Forward with verified Tailscale-User-Login"
  Relay-->>PWA: "Connected + SQLite ok + mounted repos"
  PWA->>TS: "GET /api/sessions/:id/events"
  TS->>Relay: "Open persistent SSE stream"
  PWA->>TS: "POST /api/sessions/:id/messages"
  TS->>Relay: "Persist user prompt & event in SQLite"
  Relay->>Sandbox: "docker run --rm -i (JSON-RPC initialize -> session/new -> session/prompt)"
  Sandbox->>Proxy: "HTTPS CONNECT daily-cloudcode-pa.googleapis.com:443"
  Proxy->>Google: "Allowlisted tunnel (non-Google / private IPs blocked 403)"
  Google-->>Sandbox: "Stream Gemini Pro response"
  Sandbox-->>Relay: "ACP session/update text chunks"
  Relay-->>PWA: "Persist monotonic events -> live SSE stream"
```

---

## 4. Container, Network & Volume Topology

| Component | Lifecycle | Network(s) | Volumes / Mounts | Security Boundary |
| :--- | :--- | :--- | :--- | :--- |
| **`tailscale`** (`tailscale/tailscale`) | Always running | `system-relay-egress` (outbound WireGuard/HTTPS); owns shared `127.0.0.1` namespace | `system-relay-tailscale-state:/var/lib/tailscale`, `./tailscale-serve.json` (`:ro`), `/dev/net/tun` | Terminates TLS on `:443`; strips client-supplied identity headers and injects authenticated `Tailscale-User-Login`. |
| **`relay`** (`docker/relay.Dockerfile`) | Always running | `network_mode: service:tailscale` | `system-relay-data:/var/lib/system-relay-agent`, `/srv/agent-workspace:/srv/agent-workspace:rw`, `/var/run/docker.sock` | Binds strictly to `127.0.0.1:8787`; verifies `Tailscale-User-Login`; **only trusted control plane** can access `docker.sock`. |
| **`relay-proxy`** (`docker/proxy.Dockerfile`) | Always running | `system-relay-internal` (`internal: true`) + `system-relay-egress` | None (`--read-only`) | Bridges sandbox to Google Gemini/OAuth domains only; drops all caps; 256 MB RAM / 0.5 CPU / 64 PIDs. |
| **`system-relay-sandbox`** (`docker/sandbox.Dockerfile`) | Ephemeral per turn (`--rm`) | `system-relay-internal` **only** (`internal: true`) | `/srv/agent-workspace/{repos:rw, context:ro, uploaded_documents:ro}`, `system-relay-gemini-oauth:/home/relay-agent/.gemini:rw` | **No `docker.sock`**, non-root `1001:1001`, `--read-only`, `--cap-drop=ALL`, `no-new-privileges`, `tmpfs /tmp`, cgroup CPU/RAM/PID caps (`agy acp --stdio --disable-telemetry`). |

---

## 5. Security Properties & Practical Caveats

> [!IMPORTANT]
> **Docker-out-of-Docker Path Mirroring Requirement:** When the `relay` container runs `docker run -v <hostPath>:/workspace/repos ...`, the **host Docker daemon** resolves `<hostPath>` on the Ubuntu host—not inside the `relay` container. Therefore, `docker-compose.prod.yml` **must** mount `/srv/agent-workspace:/srv/agent-workspace:rw` at the **identical path** inside `relay` so `REPOS_ROOT=/srv/agent-workspace/repos`, `CONTEXT_ROOT`, and `UPLOADED_DOCS_ROOT` work seamlessly for both `discoverRepos()` and `docker run` mounts.

### Operational Requirements for Tailscale Sidecar
1. **Persistent Tailscale Node State**: Store `/var/lib/tailscale` in a named Docker volume (`system-relay-tailscale-state`) so container rebuilds keep the same Tailnet identity and Let's Encrypt TLS cert without creating duplicate devices in Tailscale.
2. **Auth Key & Expiry**: Generate a reusable (or ephemeral-disabled) Tailscale Auth Key tagged e.g. `tag:relay-agent` (tagged nodes automatically disable key expiry in Tailscale so the server doesn't drop offline after 180 days).
3. **Tailnet DNS + HTTPS**: Enable **MagicDNS** and **HTTPS Certificates** once in the Tailscale Admin Console so `tailscale serve` provisions valid certs for `https://relay-agent.<tailnet>.ts.net`.
4. **TUN Device vs Userspace**: Oracle Cloud Ubuntu VMs support `/dev/net/tun` + `NET_ADMIN` cleanly. If deploying onto a restricted container host without `/dev/net/tun`, set `TS_USERSPACE=true` (keep `network_mode: service:tailscale`—`127.0.0.1` sharing still works).
5. **UID Alignment**: Ensure `/srv/agent-workspace` and `system-relay-data` are writable by UID/GID `1001:1001` (matching `relay-agent` in both `relay.Dockerfile` and `sandbox.Dockerfile`).

---

## 6. `ruby-wogi`-Style SSH CI/CD with Automatic Image Rollback

Using your familiar `pratice-ruby-wogi` secrets (`SERVER_IP`, `SSH_PRIVATE_KEY`, `ubuntu`):

1. **CI Gate (`verify` job)**: Runs `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm build`, and `bash -n`.
2. **Deploy Directory Separation**: Deploys into `~/system-relay-agent-deploy` (strictly outside `/srv/agent-workspace/repos/system-relay-agent`), so mid-turn agent edits never affect your live Relay.
3. **Atomic Image Rollback Flow**:
   - Packs the verified commit with `git archive` on the GitHub Actions runner and streams it over SSH into `~/system-relay-agent-deploy` (preserving `.env`), so no GitHub PAT or deploy key is needed on the server.
   - Tags the currently running `system-relay-app:latest` as `system-relay-app:previous` (if present).
   - Rebuilds `system-relay-sandbox:latest` natively for the server's CPU arch (`uname -m`).
   - Runs `docker compose -f deploy/docker-compose.prod.yml --env-file .env up -d --build`.
   - Polls `http://127.0.0.1:8787/api/health` from inside the `relay` container (`docker exec system-relay-app curl ...` with `Tailscale-User-Login`).
   - If the health check fails: prints recent `docker compose logs`, restores `system-relay-app:previous`, restarts the `relay` container, and fails the GitHub Actions job cleanly.
