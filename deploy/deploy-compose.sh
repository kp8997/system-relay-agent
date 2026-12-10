#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
COMPOSE_FILE="${REPO_ROOT}/deploy/docker-compose.prod.yml"
ENV_FILE="${ENV_FILE:-${REPO_ROOT}/.env}"

if [ ! -f "$ENV_FILE" ]; then
  echo "Missing ${ENV_FILE}. Run: cd \"${REPO_ROOT}\" && bash deploy/bootstrap-host.sh" >&2
  exit 1
fi

read_env_value() {
  local key="$1"
  local fallback="$2"
  local raw
  raw="$(grep -E "^${key}=" "$ENV_FILE" | tail -n 1 | cut -d '=' -f 2- || true)"
  raw="${raw#"${raw%%[![:space:]]*}"}"
  raw="${raw%"${raw##*[![:space:]]}"}"
  # Wizard-written values are single-quoted (KEY='value'); plain dotenv may use double quotes.
  case "$raw" in
    \'*\') raw="${raw:1:${#raw}-2}" ;;
    \"*\") raw="${raw:1:${#raw}-2}" ;;
  esac
  if [ -n "$raw" ]; then
    printf '%s' "$raw"
  else
    printf '%s' "$fallback"
  fi
}

ALLOWED_TAILSCALE_USER="$(read_env_value "ALLOWED_TAILSCALE_USER" "")"
SANDBOX_UID="$(read_env_value "SANDBOX_UID" "1001")"
SANDBOX_GID="$(read_env_value "SANDBOX_GID" "1001")"
SANDBOX_IMAGE="$(read_env_value "SANDBOX_IMAGE" "system-relay-sandbox:latest")"
# Plan 32: host folder holding the ADB wallet, mounted read-only into the relay at /run/adb-wallet.
ADB_WALLET_HOST_DIR="$(read_env_value "ADB_WALLET_HOST_DIR" "${HOME}/adb-wallet/wallet")"
export ADB_WALLET_HOST_DIR
TS_AUTHKEY="$(read_env_value "TS_AUTHKEY" "")"

if [ -z "$ALLOWED_TAILSCALE_USER" ] || [ "$ALLOWED_TAILSCALE_USER" = "you@example.com" ]; then
  echo "Update ALLOWED_TAILSCALE_USER in ${ENV_FILE} before deploying." >&2
  exit 1
fi

if [ -z "$TS_AUTHKEY" ] || [ "$TS_AUTHKEY" = "tskey-auth-replace-me" ]; then
  if ! docker volume inspect system-relay-tailscale-state >/dev/null 2>&1; then
    echo "Set a valid TS_AUTHKEY in ${ENV_FILE} before first deploy." >&2
    exit 1
  fi
fi

cd "$REPO_ROOT"

HAS_PREVIOUS=false
if docker image inspect system-relay-app:latest >/dev/null 2>&1; then
  docker tag system-relay-app:latest system-relay-app:previous
  HAS_PREVIOUS=true
fi

echo "==> Building ${SANDBOX_IMAGE} natively on $(uname -m)"
docker build \
  -f docker/sandbox.Dockerfile \
  --build-arg "AGENT_UID=${SANDBOX_UID}" \
  --build-arg "AGENT_GID=${SANDBOX_GID}" \
  -t "$SANDBOX_IMAGE" \
  .

echo "==> Ensuring broker socket volume ownership (${SANDBOX_UID}:${SANDBOX_GID})"
docker volume create system-relay-agent-broker >/dev/null
docker run --rm --user 0:0 --entrypoint chown \
  -v system-relay-agent-broker:/run/relay-broker \
  "$SANDBOX_IMAGE" \
  -R "${SANDBOX_UID}:${SANDBOX_GID}" /run/relay-broker

echo "==> Ensuring speech socket volume ownership (${SANDBOX_UID}:${SANDBOX_GID})"
docker volume create system-relay-speech >/dev/null
docker run --rm --user 0:0 --entrypoint chown \
  -v system-relay-speech:/run/relay-speech \
  "$SANDBOX_IMAGE" \
  -R "${SANDBOX_UID}:${SANDBOX_GID}" /run/relay-speech

echo "==> Ensuring ADB wallet folder ownership (${ADB_WALLET_HOST_DIR}, ${SANDBOX_UID}:${SANDBOX_GID})"
mkdir -p "$(dirname "$ADB_WALLET_HOST_DIR")"
docker run --rm --user 0:0 --entrypoint sh \
  -v "$(dirname "$ADB_WALLET_HOST_DIR"):/wallet-parent" \
  "$SANDBOX_IMAGE" \
  -c 'dir="/wallet-parent/$1"; mkdir -p "$dir" && chown -R "$2" "$dir" && chmod 700 "$dir" && find "$dir" -type f -exec chmod 600 {} +' \
  sh "$(basename "$ADB_WALLET_HOST_DIR")" "${SANDBOX_UID}:${SANDBOX_GID}"

echo "==> Building and starting Docker Compose stack"
docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" up -d --build

rollback() {
  echo "==> Health check failed; recent logs:" >&2
  docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" logs --tail=50 >&2 || true
  if [ "$HAS_PREVIOUS" = "true" ] && docker image inspect system-relay-app:previous >/dev/null 2>&1; then
    echo "==> Rolling back system-relay-app:latest -> system-relay-app:previous" >&2
    docker tag system-relay-app:previous system-relay-app:latest
    docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" up -d --no-build relay || true
  fi
}

echo "==> Polling http://127.0.0.1:8787/api/health inside system-relay-app"
HEALTH_OK=false
for attempt in $(seq 1 20); do
  if docker exec system-relay-app \
    curl -fsS -H "Tailscale-User-Login: ${ALLOWED_TAILSCALE_USER}" http://127.0.0.1:8787/api/health >/dev/null 2>&1; then
    HEALTH_OK=true
    break
  fi
  sleep 1
done

if [ "$HEALTH_OK" != "true" ]; then
  rollback
  exit 1
fi

echo "==> Deploy succeeded and Relay is healthy."
docker image rm -f system-relay-app:previous >/dev/null 2>&1 || true
docker image prune -f >/dev/null 2>&1 || true
# Each build leaves ~2-4 GB of superseded layers in the BuildKit cache and nothing else clears it
# (it reached 80 GB by Dec 2026). Keep a week so routine rebuilds stay fast.
docker builder prune -f --filter until=168h >/dev/null 2>&1 || true
