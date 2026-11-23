#!/usr/bin/env bash
set -euo pipefail

if ! command -v docker >/dev/null 2>&1; then
  echo "Error: docker CLI is required to verify sandbox isolation." >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
RUN_ID="$$-$(date +%s)"
IMAGE_TAG="${SANDBOX_IMAGE:-system-relay-sandbox-verify:${RUN_ID}}"
PROXY_IMAGE_TAG="${PROXY_IMAGE:-system-relay-proxy-verify:${RUN_ID}}"
PROXY_CONTAINER="system-relay-verify-proxy-${RUN_ID}"
NETWORK_NAME="system-relay-verify-net-${RUN_ID}"
OAUTH_VOLUME="system-relay-verify-oauth-${RUN_ID}"
TMP_DIR="$(mktemp -d)"
SENTINEL_FILE="$(mktemp)"

cleanup() {
  docker rm -f "${PROXY_CONTAINER}" >/dev/null 2>&1 || true
  docker network rm "${NETWORK_NAME}" >/dev/null 2>&1 || true
  docker volume rm "${OAUTH_VOLUME}" >/dev/null 2>&1 || true
  if [[ "${KEEP_VERIFY_IMAGE:-0}" != "1" ]]; then
    docker image rm -f "${IMAGE_TAG}" "${PROXY_IMAGE_TAG}" >/dev/null 2>&1 || true
  fi
  rm -rf "${TMP_DIR}" "${SENTINEL_FILE}"
}
trap cleanup EXIT

printf 'HOST_SECRET_SENTINEL_%s\n' "${RUN_ID}" > "${SENTINEL_FILE}"
chmod 0644 "${SENTINEL_FILE}"

mkdir -p \
  "${TMP_DIR}/repos/demo-repo/.git" \
  "${TMP_DIR}/context" \
  "${TMP_DIR}/uploaded_documents/originals" \
  "${TMP_DIR}/uploaded_documents/notes"

printf 'Context reference material\n' > "${TMP_DIR}/context/reference.md"
printf 'Immutable PRD specification\n' > "${TMP_DIR}/uploaded_documents/originals/prd.txt"

chmod -R a+rX "${TMP_DIR}"
chmod 0777 "${TMP_DIR}/repos" "${TMP_DIR}/repos/demo-repo"

echo "[1/5] Building sandbox image ${IMAGE_TAG} and proxy image ${PROXY_IMAGE_TAG}..."
docker build -f "${ROOT_DIR}/docker/sandbox.Dockerfile" -t "${IMAGE_TAG}" "${ROOT_DIR}"
docker build -f "${ROOT_DIR}/docker/proxy.Dockerfile" -t "${PROXY_IMAGE_TAG}" "${ROOT_DIR}"

echo "[2/5] Creating --internal Docker network ${NETWORK_NAME} and OAuth volume ${OAUTH_VOLUME}..."
docker network create --internal "${NETWORK_NAME}" >/dev/null
docker volume create "${OAUTH_VOLUME}" >/dev/null

echo "[3/5] Launching allowlist proxy container ${PROXY_CONTAINER} on ${NETWORK_NAME}..."
docker run -d --rm \
  --name "${PROXY_CONTAINER}" \
  --network="${NETWORK_NAME}" \
  --network-alias relay-proxy \
  "${PROXY_IMAGE_TAG}" >/dev/null

echo "[4/5] Running hardened sandbox and allowlist proxy isolation checks..."
docker run --rm -i --init \
  --user 1001:1001 \
  --read-only \
  --tmpfs /tmp:rw,noexec,nosuid,size=256m \
  --cap-drop=ALL \
  --security-opt=no-new-privileges:true \
  --memory=2g \
  --memory-swap=2g \
  --cpus=1.5 \
  --pids-limit=256 \
  --network="${NETWORK_NAME}" \
  -e HTTP_PROXY=http://relay-proxy:3128 \
  -e HTTPS_PROXY=http://relay-proxy:3128 \
  -e http_proxy=http://relay-proxy:3128 \
  -e https_proxy=http://relay-proxy:3128 \
  -e NO_PROXY= \
  -e HOME=/home/relay-agent \
  -e XDG_CONFIG_HOME=/tmp/.config \
  -e XDG_CACHE_HOME=/tmp/.cache \
  -e XDG_STATE_HOME=/tmp/.local/state \
  -e npm_config_cache=/tmp/.npm \
  -v "${OAUTH_VOLUME}:/home/relay-agent/.gemini:rw" \
  -v "${TMP_DIR}/repos:/workspace/repos:rw" \
  -v "${TMP_DIR}/context:/workspace/context:ro" \
  -v "${TMP_DIR}/uploaded_documents:/workspace/uploaded_documents:ro" \
  -w /workspace/repos/demo-repo \
  "${IMAGE_TAG}" \
  sh -s -- "${SENTINEL_FILE}" <<'EOS'
set -eu

SENTINEL_PATH="$1"

# 1. Verify non-root execution UID/GID
ACTUAL_UID="$(id -u)"
ACTUAL_GID="$(id -g)"
if [ "${ACTUAL_UID}" -eq 0 ] || [ "${ACTUAL_UID}" != "1001" ] || [ "${ACTUAL_GID}" != "1001" ]; then
  echo "FAIL: Expected non-root UID/GID 1001:1001, got ${ACTUAL_UID}:${ACTUAL_GID}" >&2
  exit 1
fi

# 2. Verify read-only root filesystem and writable /tmp XDG directories
if touch /root-should-fail 2>/dev/null; then
  echo "FAIL: Root filesystem / is unexpectedly writable" >&2
  exit 1
fi
mkdir -p "${XDG_CONFIG_HOME}" "${XDG_CACHE_HOME}" "${XDG_STATE_HOME}" "${npm_config_cache}"
touch "${XDG_CONFIG_HOME}/.xdg-write-ok"
rm -f "${XDG_CONFIG_HOME}/.xdg-write-ok"

# 3. Verify writable /workspace/repos
touch /workspace/repos/demo-repo/.sandbox-write-ok
rm -f /workspace/repos/demo-repo/.sandbox-write-ok

# 4. Verify read-only /workspace/context
test -r /workspace/context/reference.md
if touch /workspace/context/.should-fail 2>/dev/null; then
  echo "FAIL: /workspace/context is unexpectedly writable" >&2
  exit 1
fi

# 5. Verify read-only /workspace/uploaded_documents
test -r /workspace/uploaded_documents/originals/prd.txt
if touch /workspace/uploaded_documents/.should-fail 2>/dev/null; then
  echo "FAIL: /workspace/uploaded_documents is unexpectedly writable" >&2
  exit 1
fi

# 6. Verify writable persistent OAuth mount
touch /home/relay-agent/.gemini/.oauth-write-ok
rm -f /home/relay-agent/.gemini/.oauth-write-ok

# 7. Verify host sentinel file & docker socket invisibility
if [ -e "${SENTINEL_PATH}" ]; then
  echo "FAIL: Host sentinel file is visible inside sandbox at ${SENTINEL_PATH}" >&2
  exit 1
fi
if [ -e /var/run/docker.sock ]; then
  echo "FAIL: /var/run/docker.sock is exposed inside sandbox" >&2
  exit 1
fi

# 8. Verify required tools exist inside sandbox
command -v gemini >/dev/null
command -v git >/dev/null

# 9. Verify direct egress stays blocked AND allowlist proxy rejects 127.0.0.1 and example.com with HTTP 403
node -e '
const http = require("node:http");
const net = require("node:net");

const directTargets = [
  { host: "127.0.0.1", port: 8787 },
  { host: "1.1.1.1", port: 443 },
  { host: "example.com", port: 443 }
];

function checkDirectBlocked() {
  return Promise.all(
    directTargets.map(
      ({ host, port }) =>
        new Promise((resolve, reject) => {
          const socket = net.connect({ host, port });
          socket.setTimeout(2000);
          socket.once("connect", () => {
            socket.destroy();
            reject(new Error(`Unexpected direct egress connection succeeded to ${host}:${port}`));
          });
          socket.once("timeout", () => {
            socket.destroy();
            resolve();
          });
          socket.once("error", () => {
            socket.destroy();
            resolve();
          });
        })
    )
  );
}

async function waitForProxyReady(maxAttempts = 25) {
  for (let i = 0; i < maxAttempts; i += 1) {
    try {
      await new Promise((resolve, reject) => {
        const socket = net.connect({ host: "relay-proxy", port: 3128 });
        socket.setTimeout(500);
        socket.once("connect", () => {
          socket.destroy();
          resolve();
        });
        socket.once("timeout", () => {
          socket.destroy();
          reject(new Error("timeout"));
        });
        socket.once("error", (err) => {
          socket.destroy();
          reject(err);
        });
      });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  throw new Error("Timed out waiting for relay-proxy:3128 to accept connections");
}

function assertProxyHttp403(targetUrl, hostHeader) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "relay-proxy",
        port: 3128,
        method: "GET",
        path: targetUrl,
        headers: { Host: hostHeader }
      },
      (res) => {
        res.resume();
        if (res.statusCode !== 403) {
          reject(new Error(`Expected HTTP 403 from proxy for GET ${targetUrl}, got ${res.statusCode}`));
          return;
        }
        resolve();
      }
    );
    req.setTimeout(3000, () => {
      req.destroy(new Error(`Proxy HTTP request timed out for ${targetUrl}`));
    });
    req.once("error", reject);
    req.end();
  });
}

function assertProxyConnect403(authority) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "relay-proxy",
      port: 3128,
      method: "CONNECT",
      path: authority,
      headers: { Host: authority }
    });
    req.setTimeout(3000, () => {
      req.destroy(new Error(`Proxy CONNECT timed out for ${authority}`));
    });
    req.once("connect", (res, socket) => {
      socket.destroy();
      if (res.statusCode !== 403) {
        reject(new Error(`Expected HTTP 403 from proxy for CONNECT ${authority}, got ${res.statusCode}`));
        return;
      }
      resolve();
    });
    req.once("error", reject);
    req.end();
  });
}

(async () => {
  await checkDirectBlocked();
  await waitForProxyReady();
  await assertProxyHttp403("http://127.0.0.1:8787/", "127.0.0.1:8787");
  await assertProxyConnect403("127.0.0.1:8787");
  await assertProxyHttp403("http://example.com/", "example.com");
  await assertProxyConnect403("example.com:443");
  console.log("PASS: All sandbox and allowlist proxy isolation checks succeeded.");
})().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
'
EOS

echo "[5/5] Sandbox and proxy isolation verification passed."
