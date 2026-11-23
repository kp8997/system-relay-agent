#!/usr/bin/env bash
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "Run this bootstrap script as root (e.g. sudo bash deploy/bootstrap-oracle-host.sh <deploy-ssh-user>)." >&2
  exit 1
fi

DEPLOY_USER="${1:-${SUDO_USER:-ubuntu}}"
if ! id "$DEPLOY_USER" >/dev/null 2>&1; then
  echo "Deploy SSH user does not exist: ${DEPLOY_USER}" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

echo "==> Checking host architecture and prerequisites ($(uname -m))"
for cmd in node pnpm docker tailscale curl; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "Missing required host command: ${cmd}" >&2
    exit 1
  fi
done
docker compose version >/dev/null

RELAY_USER="relay-agent"
if ! getent group "$RELAY_USER" >/dev/null 2>&1; then
  if getent group 1001 >/dev/null 2>&1; then
    groupadd "$RELAY_USER"
  else
    groupadd --gid 1001 "$RELAY_USER"
  fi
fi

if ! id "$RELAY_USER" >/dev/null 2>&1; then
  if getent passwd 1001 >/dev/null 2>&1; then
    useradd --system --gid "$RELAY_USER" --home-dir /var/lib/system-relay-agent --shell /usr/sbin/nologin "$RELAY_USER"
  else
    useradd --system --uid 1001 --gid "$RELAY_USER" --home-dir /var/lib/system-relay-agent --shell /usr/sbin/nologin "$RELAY_USER"
  fi
fi

RELAY_UID="$(id -u "$RELAY_USER")"
RELAY_GID="$(id -g "$RELAY_USER")"
echo "==> Using ${RELAY_USER} (${RELAY_UID}:${RELAY_GID})"

usermod -aG docker "$RELAY_USER"
usermod -aG docker "$DEPLOY_USER"
usermod -aG "$RELAY_USER" "$DEPLOY_USER"

echo "==> Creating workspace, persistent SQLite, deploy, and env directories"
mkdir -p \
  /srv/agent-workspace/repos \
  /srv/agent-workspace/context \
  /srv/agent-workspace/uploaded_documents/originals \
  /srv/agent-workspace/uploaded_documents/notes \
  /var/lib/system-relay-agent \
  /opt/system-relay-agent/releases \
  /etc/system-relay-agent

chown -R "${RELAY_UID}:${RELAY_GID}" /srv/agent-workspace /var/lib/system-relay-agent
chmod 0750 /var/lib/system-relay-agent

chown -R "${DEPLOY_USER}:${RELAY_USER}" /opt/system-relay-agent
chmod 0750 /opt/system-relay-agent /opt/system-relay-agent/releases

ENV_FILE="/etc/system-relay-agent/relay.env"
if [ ! -f "$ENV_FILE" ]; then
  cp "${REPO_ROOT}/deploy/relay.env.example" "$ENV_FILE"
  sed -i "s/^SANDBOX_UID=.*/SANDBOX_UID=${RELAY_UID}/" "$ENV_FILE"
  sed -i "s/^SANDBOX_GID=.*/SANDBOX_GID=${RELAY_GID}/" "$ENV_FILE"
  chown "${RELAY_USER}:${RELAY_USER}" "$ENV_FILE"
  chmod 0640 "$ENV_FILE"
  echo "==> Created ${ENV_FILE} (please update ALLOWED_TAILSCALE_USER)"
else
  echo "==> Preserved existing ${ENV_FILE}"
fi

echo "==> Initializing persistent Gemini OAuth volume"
docker volume create system-relay-gemini-oauth >/dev/null
docker run --rm --user 0:0 \
  -v system-relay-gemini-oauth:/gemini-oauth \
  alpine:3.20 chown -R "${RELAY_UID}:${RELAY_GID}" /gemini-oauth

INSTALL_BIN="$(command -v install)"
SYSTEMCTL_BIN="$(command -v systemctl)"
JOURNALCTL_BIN="$(command -v journalctl)"
SUDOERS_FILE="/etc/sudoers.d/system-relay-deploy"

cat > "$SUDOERS_FILE" <<EOF
${DEPLOY_USER} ALL=(root) NOPASSWD: ${INSTALL_BIN} -o root -g root -m 0644 /opt/system-relay-agent/releases/*/deploy/system-relay-agent.service /etc/systemd/system/system-relay-agent.service
${DEPLOY_USER} ALL=(root) NOPASSWD: ${SYSTEMCTL_BIN} daemon-reload
${DEPLOY_USER} ALL=(root) NOPASSWD: ${SYSTEMCTL_BIN} enable system-relay-agent
${DEPLOY_USER} ALL=(root) NOPASSWD: ${SYSTEMCTL_BIN} restart system-relay-agent
${DEPLOY_USER} ALL=(root) NOPASSWD: ${SYSTEMCTL_BIN} status system-relay-agent
${DEPLOY_USER} ALL=(root) NOPASSWD: ${JOURNALCTL_BIN} -u system-relay-agent *
EOF
chmod 0440 "$SUDOERS_FILE"
visudo -cf "$SUDOERS_FILE"

cat <<EOF

Bootstrap complete! Next manual steps on Oracle Cloud:
1. Edit ${ENV_FILE} and set ALLOWED_TAILSCALE_USER to your Tailscale email.
2. Add GitHub Actions repository secrets:
   - DEPLOY_HOST
   - DEPLOY_USER (${DEPLOY_USER})
   - DEPLOY_SSH_KEY
   - (optional) DEPLOY_PORT, DEPLOY_SSH_KNOWN_HOSTS
3. Build the sandbox image once and perform one-time Gemini Pro OAuth login:
   docker build -f ${REPO_ROOT}/docker/sandbox.Dockerfile --build-arg AGENT_UID=${RELAY_UID} --build-arg AGENT_GID=${RELAY_GID} -t system-relay-sandbox:latest ${REPO_ROOT}
   docker compose -f ${REPO_ROOT}/deploy/docker-compose.proxy.yml up -d --build
   docker run --rm -it --user ${RELAY_UID}:${RELAY_GID} --network system-relay-internal \\
     -e HTTP_PROXY=http://relay-proxy:3128 -e HTTPS_PROXY=http://relay-proxy:3128 \\
     -v system-relay-gemini-oauth:/home/relay-agent/.gemini \\
     system-relay-sandbox:latest gemini
4. Expose Relay privately over Tailscale without touching Nginx (:80/:443):
   sudo tailscale serve --bg --https=8443 http://127.0.0.1:8787
5. Merge your PR into master to trigger GitHub Actions deploy!
EOF
