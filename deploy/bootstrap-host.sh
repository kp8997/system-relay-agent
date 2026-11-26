#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
WORKSPACE_ROOT="${WORKSPACE_HOST_ROOT:-/srv/agent-workspace}"
SANDBOX_UID="${SANDBOX_UID:-1001}"
SANDBOX_GID="${SANDBOX_GID:-1001}"

echo "==> Checking Docker prerequisite ($(uname -m))"
if ! command -v docker >/dev/null 2>&1; then
  echo "Docker CLI not found. Install Docker Engine before bootstrapping." >&2
  exit 1
fi
docker compose version >/dev/null

if [ ! -S /var/run/docker.sock ]; then
  echo "Docker socket /var/run/docker.sock not accessible." >&2
  exit 1
fi

DOCKER_GID="$(stat -c '%g' /var/run/docker.sock 2>/dev/null || stat -f '%g' /var/run/docker.sock)"
echo "==> Detected /var/run/docker.sock GID=${DOCKER_GID}"

echo "==> Preparing host workspace ${WORKSPACE_ROOT} (${SANDBOX_UID}:${SANDBOX_GID})"
sudo mkdir -p \
  "${WORKSPACE_ROOT}/repos" \
  "${WORKSPACE_ROOT}/context" \
  "${WORKSPACE_ROOT}/uploaded_documents/originals" \
  "${WORKSPACE_ROOT}/uploaded_documents/notes" \
  "${WORKSPACE_ROOT}/skills"
sudo chown -R "${SANDBOX_UID}:${SANDBOX_GID}" "${WORKSPACE_ROOT}"

echo "==> Initializing persistent Docker volumes (system-relay-data, system-relay-gemini-oauth, system-relay-tailscale-state)"
docker volume create system-relay-data >/dev/null
docker volume create system-relay-gemini-oauth >/dev/null
docker volume create system-relay-tailscale-state >/dev/null

docker run --rm --user 0:0 \
  -v system-relay-data:/var/lib/system-relay-agent \
  -v system-relay-gemini-oauth:/home/relay-agent/.gemini \
  alpine:3.20 sh -c "mkdir -p /home/relay-agent/.gemini/config/skills && chown -R ${SANDBOX_UID}:${SANDBOX_GID} /var/lib/system-relay-agent /home/relay-agent/.gemini"

ENV_FILE="${REPO_ROOT}/.env"
if [ ! -f "$ENV_FILE" ]; then
  cp "${REPO_ROOT}/deploy/.env.production.example" "$ENV_FILE"
  if sed --version >/dev/null 2>&1; then
    sed -i "s/^DOCKER_GID=.*/DOCKER_GID=${DOCKER_GID}/" "$ENV_FILE"
    sed -i "s|^WORKSPACE_HOST_ROOT=.*|WORKSPACE_HOST_ROOT=${WORKSPACE_ROOT}|" "$ENV_FILE"
  else
    sed -i '' "s/^DOCKER_GID=.*/DOCKER_GID=${DOCKER_GID}/" "$ENV_FILE"
    sed -i '' "s|^WORKSPACE_HOST_ROOT=.*|WORKSPACE_HOST_ROOT=${WORKSPACE_ROOT}|" "$ENV_FILE"
  fi
  chmod 0600 "$ENV_FILE"
  echo "==> Created ${ENV_FILE} (fill in TS_AUTHKEY and ALLOWED_TAILSCALE_USER)"
else
  echo "==> Preserved existing ${ENV_FILE}"
fi

cat <<EOF

Host bootstrap complete! Next steps:
1. Edit ${ENV_FILE}:
   - Set TS_AUTHKEY (from Tailscale Admin Console -> Settings -> Keys)
   - Set ALLOWED_TAILSCALE_USER (your Tailscale login email)
2. Add GitHub Actions repository secrets:
   - SERVER_IP
   - SSH_PRIVATE_KEY
   - (optional) SERVER_USER (default: ubuntu), SERVER_PORT (default: 22)
3. Deploy the stack (push/merge to master or run ./deploy/deploy-compose.sh) and run one-time Antigravity CLI OAuth login (credentials persist at /home/relay-agent/.gemini/antigravity-cli/antigravity-oauth-token inside system-relay-gemini-oauth; AGY_CLI_DISABLE_AUTO_UPDATE=true is baked into the image):
   docker run --rm -it --user ${SANDBOX_UID}:${SANDBOX_GID} --network system-relay-internal \\
     -e HTTP_PROXY=http://relay-proxy:3128 -e HTTPS_PROXY=http://relay-proxy:3128 \\
     -v system-relay-gemini-oauth:/home/relay-agent/.gemini \\
     system-relay-sandbox:latest agy acp --login
EOF
