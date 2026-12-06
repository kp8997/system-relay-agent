# Portable Docker Compose + Tailscale Sidecar Deployment Guide

System Relay Agent runs as a self-contained Docker Compose stack (**zero host Node.js, pnpm, `systemd`, `sudoers`, or exposed host ports**) so it drops cleanly onto your Oracle Cloud Ubuntu server alongside Nginx—or onto any future Ubuntu "AI hub" server with Docker installed.

## Stack Overview
- **`tailscale`** (`tailscale/tailscale:stable`) — Joins your private Tailnet as `relay-agent` (or `TS_HOSTNAME`), serves HTTPS `:443` via [tailscale-serve.json](./tailscale-serve.json), and forwards authenticated requests with `Tailscale-User-Login` to `127.0.0.1:8787`.
- **`relay`** (`../docker/relay.Dockerfile`) — Shares the Tailscale container's loopback (`network_mode: service:tailscale`), serves both the React PWA and `/api/*`, persists SQLite in the `system-relay-data` volume, and starts agent sandboxes through the Docker socket.
- **`relay-proxy`** (`../docker/proxy.Dockerfile`) — Outbound allowlist proxy bridging `system-relay-internal` (`internal: true`) to `system-relay-egress`: hosts for the enabled agents (`PROXY_PROVIDERS`), developer hosts (npm, PyPI, GitHub, docs, ...; `PROXY_DEVELOPER_HOSTS=off` drops them) and `EXTRA_ALLOWED_PROXY_HOSTS`. For any other host it asks the relay, which asks you in the app.
- **`system-relay-sandbox`** (`../docker/sandbox.Dockerfile`) — One `--rm` container per chat session running the session's agent (Antigravity `agy acp` or Claude Code `claude-agent-acp`), confined to `/workspace` mounts. It stays warm for 10 minutes after the last turn. See [docs/architecture/01_overview.md](../docs/architecture/01_overview.md).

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

> Note: On a brand-new server before `.env` exists, the first workflow run still syncs all release files into `~/system-relay-agent-deploy` cleanly, then `deploy-compose.sh` prints `Missing .env. Run: ... bash deploy/bootstrap-host.sh` and exits 1, so that workflow run fails. Do Step 3, then re-run the workflow.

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
   - Select a repo, create a session with Antigravity or Claude Code, and get a streamed reply.
   - Turning Tailscale **OFF** makes the endpoint completely unreachable.

## Step 6: Backups to OCI Object Storage (plan 21)

The relay can copy its database to a private Object Storage bucket every night (`STORAGE_BACKUP_HOUR`, default 03:00, in
`STORAGE_BACKUP_TIMEZONE`, default `Asia/Singapore` in the production compose file). It signs in as the VM itself (instance principal), so no keys are stored on the server.
Nothing runs in a new container: the worker is part of the relay.

One-time setup in the OCI console:

1. **Bucket:** Storage → Buckets, in the VM's compartment → Create bucket `relay-backups`
   (scope Namespace, Standard tier, private, versioning **off**: old versions would keep
   counting toward the free 20 GB).
2. **Dynamic group:** Identity & Security → Domains → Default → Dynamic groups → Create
   `relay-host` with the rule `instance.id = '<instance OCID>'`. Get the OCID on the server with
   `curl -s -H "Authorization: Bearer Oracle" http://169.254.169.254/opc/v2/instance/ | grep '"id"'`.
3. **Policy** in the VM's compartment:
   ```
   Allow dynamic-group relay-host to read buckets in compartment <name> where target.bucket.name = 'relay-backups'
   Allow dynamic-group relay-host to manage objects in compartment <name> where target.bucket.name = 'relay-backups'
   ```
4. **Service gateway (recommended):** on the VCN, for "All <region> Services in Oracle Services
   Network", plus a route rule in the VM subnet's route table.
5. **Check from the relay's network path:**
   ```bash
   docker run --rm --network container:system-relay-tailscale ghcr.io/oracle/oci-cli \
     os object list --bucket-name relay-backups --auth instance_principal
   ```
   `"data": []` means it works.

Then set `STORAGE_BACKEND=oci` in `.env` and redeploy. The relay backs up once at start (no
backup yet) and then nightly: the database, every agent volume (read-only, through a helper
container) and the workspace folders except repos. It keeps 7 daily, 4 weekly and 6 monthly copies,
and checks every Sunday that the newest database copy restores cleanly. `STORAGE_MAX_BYTES`
(default 15GB) caps the bucket under the free 20 GB: an upload that would pass it is skipped and
alerted, never billed.

**Disaster recovery** on a new VM, after `bootstrap-host.sh` and before the first deploy:
`bash scripts/restore-from-backup.sh 2026-11-30` (see `--help`). The Monitor tab's **Backups** card shows the last backup, failures,
and a **Back up now** button. A job that fails 8 times in a row sends a push notification.


## Step 7: Brain on Oracle Autonomous AI Database (plan 32)

Without it, Brain uses local SQLite search (the "Local search (ADB offline)" badge). To bring the database online,
download the instance wallet from the OCI console (Autonomous Database → Database connection → Download wallet),
copy it to the server (`scp ~/Downloads/Wallet_*.zip <user>@<host>:~/`), then run from your Mac:

```bash
bash scripts/setup-adb.sh
```

The wizard installs the wallet into `~/adb-wallet/wallet` (owned by the relay user, `700`/`600`, mounted read-only at
`/run/adb-wallet`), fills `ADB_BACKEND=oracle`, `ADB_USER`, `ADB_PASSWORD`, `ADB_WALLET_PASSWORD`, `ADB_CONNECT_STRING`
and, optionally, `ADB_HISTORY_*` and `ADB_EMBED_MODEL_URI` in the server `.env` (backup first), redeploys, and asks the
relay to test the connection. The first connect creates Brain's tables. Every deploy re-applies the wallet folder's
owner and permissions.
