# Portable Docker Compose + Tailscale Sidecar Deployment Guide

System Relay Agent runs as a self-contained Docker Compose stack (**zero host Node.js, pnpm, `systemd`, `sudoers`, or exposed host ports**) so it drops cleanly onto your Oracle Cloud Ubuntu server alongside Nginx—or onto any future Ubuntu "AI hub" server with Docker installed.

## Stack Overview
- **`tailscale`** (`tailscale/tailscale:stable`) — Joins your private Tailnet as `relay-agent` (or `TS_HOSTNAME`), serves HTTPS `:443` via [tailscale-serve.json](./tailscale-serve.json), and forwards authenticated requests with `Tailscale-User-Login` to `127.0.0.1:8787`.
- **`relay`** (`../docker/relay.Dockerfile`) — Shares the Tailscale container's loopback (`network_mode: service:tailscale`), serves both the React PWA and `/api/*`, persists SQLite in the `system-relay-data` volume, and launches ephemeral `system-relay-sandbox` turns.
- **`relay-proxy`** (`../docker/proxy.Dockerfile`) — Google-only outbound allowlist proxy bridging `system-relay-internal` (`internal: true`) to `system-relay-egress`.
- **`system-relay-sandbox`** (`../docker/sandbox.Dockerfile`) — Ephemeral `--rm` container running `gemini --acp` trapped inside `/workspace`.

---

## Step 1: One-Time Host Bootstrap
SSH into your Ubuntu server (`ubuntu@<SERVER_IP>`), clone into `~/system-relay-agent-deploy` (strictly separate from `/srv/agent-workspace/repos/system-relay-agent`), and run:
```bash
git clone https://github.com/kp8997/system-relay-agent.git ~/system-relay-agent-deploy
cd ~/system-relay-agent-deploy
bash deploy/bootstrap-host.sh
```
This detects your host `DOCKER_GID` and CPU arch (`uname -m`), creates `/srv/agent-workspace/{repos,context,uploaded_documents}` owned by `1001:1001`, initializes the persistent Docker volumes, and generates `.env`.

## Step 2: Configure `.env` & Tailscale Admin Console
1. In **Tailscale Admin Console**:
   - Ensure **MagicDNS** and **HTTPS Certificates** are enabled.
   - Generate a reusable Auth Key under **Settings → Keys** (if you use `--advertise-tags=tag:relay-agent`, node key expiry is automatically disabled).
2. Edit `~/system-relay-agent-deploy/.env`:
   - `TS_AUTHKEY=tskey-auth-...`
   - `ALLOWED_TAILSCALE_USER=<your-tailscale-email>`

## Step 3: Add GitHub Repository Secrets
In **GitHub → Settings → Secrets and variables → Actions**, add:

| Secret | Required | Description |
| :--- | :--- | :--- |
| `SERVER_IP` | Yes | Public IP or hostname of your cloud server (matches `pratice-ruby-wogi`) |
| `SSH_PRIVATE_KEY` | Yes | SSH private key for the deploy user |
| `SERVER_USER` | No | SSH username (defaults to `ubuntu`) |
| `SERVER_PORT` | No | SSH port (defaults to `22`) |

## Step 4: Deploy & Run One-Time Gemini Pro OAuth Login
Merge PR #7 into `master` (or run `./deploy/deploy-compose.sh` directly on the server for your initial deploy). Then authenticate Gemini CLI once into the persistent `system-relay-gemini-oauth` volume:
```bash
docker run --rm -it \
  --user 1001:1001 \
  --network system-relay-internal \
  -e HTTP_PROXY=http://relay-proxy:3128 \
  -e HTTPS_PROXY=http://relay-proxy:3128 \
  -v system-relay-gemini-oauth:/home/relay-agent/.gemini \
  system-relay-sandbox:latest gemini
```

## Step 5: Verify on iPadOS / iOS
1. Place at least one Git repo under `/srv/agent-workspace/repos/` (`chown -R 1001:1001 /srv/agent-workspace`).
2. Confirm existing Nginx sites (`gomoku`, `english-app`, `wogi-ruby`) continue working untouched.
3. With Tailscale **ON**, open **`https://relay-agent.<your-tailnet>.ts.net`** on iPad or iPhone:
   - Status shows **Connected**, `database: connected`, `runtimeMode: docker-acp`.
   - Select a repo, create a session, and stream a real Gemini Pro response.
   - Turning Tailscale **OFF** makes the endpoint completely unreachable.
