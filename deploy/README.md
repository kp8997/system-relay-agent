# Portable Docker Compose + Tailscale Sidecar Deployment Guide

System Relay Agent runs as a self-contained Docker Compose stack (**zero host Node.js, pnpm, `systemd`, `sudoers`, or exposed host ports**) so it drops cleanly onto your Oracle Cloud Ubuntu server alongside Nginx—or onto any future Ubuntu "AI hub" server with Docker installed.

## Stack Overview
- **`tailscale`** (`tailscale/tailscale:stable`) — Joins your private Tailnet as `relay-agent` (or `TS_HOSTNAME`), serves HTTPS `:443` via [tailscale-serve.json](./tailscale-serve.json), and forwards authenticated requests with `Tailscale-User-Login` to `127.0.0.1:8787`.
- **`relay`** (`../docker/relay.Dockerfile`) — Shares the Tailscale container's loopback (`network_mode: service:tailscale`), serves both the React PWA and `/api/*`, persists SQLite in the `system-relay-data` volume, and launches ephemeral `system-relay-sandbox` turns.
- **`relay-proxy`** (`../docker/proxy.Dockerfile`) — Google-only outbound allowlist proxy bridging `system-relay-internal` (`internal: true`) to `system-relay-egress`.
- **`system-relay-sandbox`** (`../docker/sandbox.Dockerfile`) — Ephemeral `--rm` container running `agy acp` trapped inside `/workspace`.

---

## Step 1: Add GitHub Repository Secrets
In **GitHub → Settings → Secrets and variables → Actions**, add:

| Secret | Required | Description |
| :--- | :--- | :--- |
| `SERVER_IP` | Yes | Public IP or hostname of your cloud server (matches `pratice-ruby-wogi`) |
| `SSH_PRIVATE_KEY` | Yes | SSH private key for the deploy user |
| `SERVER_USER` | No | SSH username (defaults to `ubuntu`) |
| `SERVER_PORT` | No | SSH port (defaults to `22`) |

## Step 2: Push / Sync Release via GitHub Actions
Merging PR #7 into `master` triggers **Deploy to Cloud Server**, which verifies the build on the runner, packs the private repository commit with `git archive`, and streams it over SSH into `~/system-relay-agent-deploy` (strictly separate from `/srv/agent-workspace/repos/system-relay-agent`, preserving `.env`). Because the Actions runner checks out the repository itself, **zero GitHub PATs or deploy keys** need to be stored on the server.

> Note: On a brand-new server before `.env` exists, the first workflow run still syncs all release files into `~/system-relay-agent-deploy` cleanly and `deploy-compose.sh` exits instructing you to run Step 3.

## Step 3: One-Time Host Bootstrap & `.env` Setup
1. SSH into your Ubuntu server (`ubuntu@<SERVER_IP>`) and run:
   ```bash
   cd ~/system-relay-agent-deploy
   bash deploy/bootstrap-host.sh
   ```
   This detects your host `DOCKER_GID` and CPU arch (`uname -m`), creates `/srv/agent-workspace/{repos,context,uploaded_documents}` owned by `1001:1001`, initializes the persistent Docker volumes, and generates `.env`.
2. In **Tailscale Admin Console**:
   - Ensure **MagicDNS** and **HTTPS Certificates** are enabled.
   - Generate a reusable Auth Key under **Settings → Keys** (if you use `--advertise-tags=tag:relay-agent`, node key expiry is automatically disabled).
3. Edit `~/system-relay-agent-deploy/.env`:
   - `TS_AUTHKEY=tskey-auth-...`
   - `ALLOWED_TAILSCALE_USER=<your-tailscale-email>`

## Step 3b: Agents, Tasks, Verification & Push Settings (Phase 13)

From your Mac (it needs a browser and SSH access to the server), run:

```bash
bash scripts/setup-relay-env.sh
```

The wizard fills the new `.env` values on the server, makes a backup first, and can redeploy:

- `AGY_OAUTH_TOKEN_B64`: read from the existing Antigravity login, so a new server never needs an SSH login.
- `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`) or `ANTHROPIC_API_KEY`, plus `PROXY_PROVIDERS=agy,claude`.
- `GOOGLE_DRIVE_*`: your own OAuth client, plus a refresh token captured through a local loopback sign-in.
- `RELAY_VAPID_SUBJECT`: your Tailscale HTTPS address.
- `TASK_MAX_CONCURRENT` / `TASK_SANDBOX_CPUS`, and optional `VERIFY_USER` / `VERIFY_PASS`.

Re-run it any time; it remembers values in `~/.relay-server.env` (mode 600) on your Mac.

## Step 4: Start Stack & Run One-Time Antigravity CLI OAuth Login
Start the stack by running `cd ~/system-relay-agent-deploy && bash ./deploy/deploy-compose.sh` on the server (or by triggering **Actions → Deploy to Cloud Server → Run workflow**). Then authenticate Antigravity CLI (`agy acp --login`) once into the persistent `system-relay-gemini-oauth` volume (`AGY_CLI_DISABLE_AUTO_UPDATE=true` is baked in, and credentials persist at `/home/relay-agent/.gemini/antigravity-cli/antigravity-oauth-token`):
```bash
docker run --rm -it \
  --user 1001:1001 \
  --network system-relay-internal \
  -e HTTP_PROXY=http://relay-proxy:3128 \
  -e HTTPS_PROXY=http://relay-proxy:3128 \
  -v system-relay-gemini-oauth:/home/relay-agent/.gemini \
  system-relay-sandbox:latest agy acp --login
```

## Step 5: Verify on iPadOS / iOS
1. Place at least one Git repo under `/srv/agent-workspace/repos/` (`chown -R 1001:1001 /srv/agent-workspace`).
2. Confirm existing Nginx sites (`gomoku`, `english-app`, `wogi-ruby`) continue working untouched.
3. With Tailscale **ON**, open **`https://relay-agent.<your-tailnet>.ts.net`** on iPad or iPhone:
   - Status shows **Connected**, `database: connected`, `runtimeMode: docker-acp`.
   - Select a repo, create a session, and stream a real Gemini Pro response.
   - Turning Tailscale **OFF** makes the endpoint completely unreachable.
