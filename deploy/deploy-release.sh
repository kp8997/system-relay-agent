#!/usr/bin/env bash
set -euo pipefail

export PATH="$HOME/.local/share/pnpm:$HOME/.local/bin:$HOME/.nvm/current/bin:/usr/local/bin:/usr/bin:/bin:$PATH"

if [ "$#" -ne 2 ]; then
  echo "Usage: $0 <git-sha> <tarball-path>" >&2
  exit 1
fi

RELEASE_SHA="$1"
TARBALL_PATH="$2"
APP_ROOT="/opt/system-relay-agent"
RELEASES_DIR="${APP_ROOT}/releases"
RELEASE_DIR="${RELEASES_DIR}/${RELEASE_SHA}"
CURRENT_LINK="${APP_ROOT}/current"
ENV_FILE="/etc/system-relay-agent/relay.env"
SERVICE_NAME="system-relay-agent"
UNIT_DEST="/etc/systemd/system/${SERVICE_NAME}.service"

if ! [[ "$RELEASE_SHA" =~ ^[a-fA-F0-9]{7,64}$ ]]; then
  echo "Invalid release SHA: ${RELEASE_SHA}" >&2
  exit 1
fi

if [ ! -f "$TARBALL_PATH" ]; then
  echo "Release tarball not found: ${TARBALL_PATH}" >&2
  exit 1
fi

if [ ! -r "$ENV_FILE" ]; then
  echo "Readable env file missing at ${ENV_FILE}. Run deploy/bootstrap-oracle-host.sh first." >&2
  exit 1
fi

read_env_value() {
  local key="$1"
  local fallback="$2"
  local raw
  raw="$(grep -E "^${key}=" "$ENV_FILE" | tail -n 1 | cut -d '=' -f 2- || true)"
  raw="${raw#"${raw%%[![:space:]]*}"}"
  raw="${raw%"${raw##*[![:space:]]}"}"
  raw="${raw#\"}"
  raw="${raw%\"}"
  if [ -n "$raw" ]; then
    printf '%s' "$raw"
  else
    printf '%s' "$fallback"
  fi
}

ALLOWED_TAILSCALE_USER="$(read_env_value "ALLOWED_TAILSCALE_USER" "")"
PORT="$(read_env_value "PORT" "8787")"
SANDBOX_UID="$(read_env_value "SANDBOX_UID" "1001")"
SANDBOX_GID="$(read_env_value "SANDBOX_GID" "1001")"
SANDBOX_IMAGE="$(read_env_value "SANDBOX_IMAGE" "system-relay-sandbox:latest")"

if [ -z "$ALLOWED_TAILSCALE_USER" ] || [ "$ALLOWED_TAILSCALE_USER" = "you@example.com" ]; then
  echo "Update ALLOWED_TAILSCALE_USER in ${ENV_FILE} before deploying." >&2
  exit 1
fi

for cmd in node pnpm docker curl sudo; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "Required command missing on host: ${cmd}" >&2
    exit 1
  fi
done

PREVIOUS_TARGET=""
if [ -L "$CURRENT_LINK" ]; then
  PREVIOUS_TARGET="$(readlink -f "$CURRENT_LINK" || true)"
fi

cleanup_tarball() {
  rm -f "$TARBALL_PATH"
}
trap cleanup_tarball EXIT

echo "==> Extracting release ${RELEASE_SHA} into ${RELEASE_DIR}"
rm -rf "$RELEASE_DIR"
mkdir -p "$RELEASE_DIR"
tar -xzf "$TARBALL_PATH" -C "$RELEASE_DIR"

cd "$RELEASE_DIR"

echo "==> Installing dependencies and building Relay + PWA on host ($(uname -m))"
pnpm install --frozen-lockfile
pnpm build
pnpm prune --prod

echo "==> Building sandbox image (${SANDBOX_IMAGE}) and starting allowlist proxy"
docker build \
  -f docker/sandbox.Dockerfile \
  --build-arg "AGENT_UID=${SANDBOX_UID}" \
  --build-arg "AGENT_GID=${SANDBOX_GID}" \
  -t "$SANDBOX_IMAGE" \
  .

docker compose -f deploy/docker-compose.proxy.yml up -d --build

chmod -R a+rX "$RELEASE_DIR"

INSTALL_BIN="$(command -v install)"
SYSTEMCTL_BIN="$(command -v systemctl)"
JOURNALCTL_BIN="$(command -v journalctl)"

echo "==> Installing systemd unit and activating ${CURRENT_LINK} -> ${RELEASE_DIR}"
sudo -n "$INSTALL_BIN" -o root -g root -m 0644 "${RELEASE_DIR}/deploy/system-relay-agent.service" "$UNIT_DEST"
sudo -n "$SYSTEMCTL_BIN" daemon-reload
sudo -n "$SYSTEMCTL_BIN" enable "$SERVICE_NAME"
ln -sfn "$RELEASE_DIR" "$CURRENT_LINK"
sudo -n "$SYSTEMCTL_BIN" restart "$SERVICE_NAME"

rollback() {
  echo "==> Health check failed; recent logs:" >&2
  sudo -n "$JOURNALCTL_BIN" -u "$SERVICE_NAME" -n 40 --no-pager >&2 || true
  if [ -n "$PREVIOUS_TARGET" ] && [ -d "$PREVIOUS_TARGET" ]; then
    echo "==> Rolling back ${CURRENT_LINK} -> ${PREVIOUS_TARGET}" >&2
    ln -sfn "$PREVIOUS_TARGET" "$CURRENT_LINK"
    sudo -n "$SYSTEMCTL_BIN" restart "$SERVICE_NAME" || true
  fi
}

echo "==> Polling http://127.0.0.1:${PORT}/api/health"
HEALTH_OK=false
for attempt in $(seq 1 15); do
  if curl -fsS -H "Tailscale-User-Login: ${ALLOWED_TAILSCALE_USER}" "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; then
    HEALTH_OK=true
    break
  fi
  sleep 1
done

if [ "$HEALTH_OK" != "true" ]; then
  rollback
  exit 1
fi

echo "==> Release ${RELEASE_SHA} is live and healthy."

# Keep latest 5 releases (never delete current active target)
ACTIVE_REAL="$(readlink -f "$CURRENT_LINK" || true)"
mapfile -t ALL_RELEASES < <(ls -1dt "${RELEASES_DIR}"/* 2>/dev/null || true)
if [ "${#ALL_RELEASES[@]}" -gt 5 ]; then
  for old_dir in "${ALL_RELEASES[@]:5}"; do
    if [ "$old_dir" != "$ACTIVE_REAL" ]; then
      rm -rf "$old_dir"
    fi
  done
fi
