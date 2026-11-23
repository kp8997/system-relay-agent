# Phase 1.5 Oracle Cloud Deployment & SSH CI/CD Guide

This folder contains everything needed to provision your Oracle Cloud Ubuntu server once and deploy automatically from GitHub Actions whenever `master` updates.

## Files
- [bootstrap-oracle-host.sh](./bootstrap-oracle-host.sh) — One-time host setup creating `relay-agent`, `/srv/agent-workspace`, `/var/lib/system-relay-agent`, `/opt/system-relay-agent`, `/etc/system-relay-agent/relay.env`, the `system-relay-gemini-oauth` Docker volume, and scoped `sudoers` permissions.
- [deploy-release.sh](./deploy-release.sh) — On-host atomic deployer executed over SSH by GitHub Actions (native `pnpm install && pnpm build`, builds `system-relay-sandbox` and `relay-proxy` matching host CPU arch, restarts `systemd`, polls `/api/health`, and rolls back automatically on failure).
- [system-relay-agent.service](./system-relay-agent.service) — `systemd` unit bound strictly to `127.0.0.1` with `MemoryMax=512M` and `CPUQuota=100%`.
- [docker-compose.proxy.yml](./docker-compose.proxy.yml) — Runs `relay-proxy` bridging `system-relay-internal` (`internal: true`) and `system-relay-egress`.
- [relay.env.example](./relay.env.example) — Production environment template.

---

## Step 1: One-Time Oracle Cloud Bootstrap
SSH into your Ubuntu server, clone (or inspect) the repo, and run:
```bash
sudo bash deploy/bootstrap-oracle-host.sh <your-ssh-deploy-user>
```
Then edit `/etc/system-relay-agent/relay.env` and set your exact `ALLOWED_TAILSCALE_USER` (your Tailscale login email).

## Step 2: Configure GitHub Repository Secrets
In **GitHub → Settings → Secrets and variables → Actions**, add:

| Secret | Required | Description |
| :--- | :--- | :--- |
| `DEPLOY_HOST` | Yes | Oracle Cloud public IP or SSH hostname |
| `DEPLOY_USER` | Yes | SSH user passed to `bootstrap-oracle-host.sh` |
| `DEPLOY_SSH_KEY` | Yes | Private key for your dedicated CI deploy key |
| `DEPLOY_PORT` | No | SSH port (defaults to `22`) |
| `DEPLOY_SSH_KNOWN_HOSTS` | No | Output of `ssh-keyscan -p <port> <host>` for strict host verification |

## Step 3: One-Time Gemini Pro OAuth Login
Build the sandbox & proxy once (or merge the PR first so CI builds them), then run an interactive Gemini login stored into `system-relay-gemini-oauth`:
```bash
docker run --rm -it \
  --user "$(id -u relay-agent):$(id -g relay-agent)" \
  --network system-relay-internal \
  -e HTTP_PROXY=http://relay-proxy:3128 \
  -e HTTPS_PROXY=http://relay-proxy:3128 \
  -v system-relay-gemini-oauth:/home/relay-agent/.gemini \
  system-relay-sandbox:latest gemini
```
Complete the Google OAuth prompt once; the credentials persist inside the `system-relay-gemini-oauth` Docker volume across container runs and code deployments.

## Step 4: Expose Privately via Tailscale (Nginx Untouched)
```bash
sudo tailscale serve --bg --https=8443 http://127.0.0.1:8787
sudo tailscale serve status
```
Check that your existing Nginx apps (`gomoku`, `english-app`, `wogi-ruby`) continue serving normally on `:80`/`:443`.

## Step 5: Merge PR to `master` & Verify Live on iPad / iPhone
1. Merge the PR on GitHub — `.github/workflows/deploy.yml` runs `verify` (`typecheck`, `lint`, `test`, `build`), uploads a release tarball over SSH, builds natively on Oracle Cloud, restarts `system-relay-agent`, and confirms `/api/health` passes.
2. Put at least one Git repo under `/srv/agent-workspace/repos/` (owned by `relay-agent`).
3. Turn Tailscale **ON** on your iPad/iPhone and open `https://<oracle-host>.<tailnet>.ts.net:8443`:
   - Confirm `Connected`, `database: connected`, `runtimeMode: docker-acp`.
   - Select a mounted repo, create a session, and stream a real Gemini Pro response.
   - Verify turning Tailscale **OFF** makes the endpoint unreachable.
