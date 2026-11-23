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
NETWORK_NAME="system-relay-verify-net-${RUN_ID}"
OAUTH_VOLUME="system-relay-verify-oauth-${RUN_ID}"
TMP_DIR="$(mktemp -d)"
SENTINEL_FILE="$(mktemp)"

cleanup() {
  docker network rm "${NETWORK_NAME}" >/dev/null 2>&1 || true
  docker volume rm "${OAUTH_VOLUME}" >/dev/null 2>&1 || true
  if [[ "${KEEP_VERIFY_IMAGE:-0}" != "1" ]]; then
    docker image rm -f "${IMAGE_TAG}" >/dev/null 2>&1 || true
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

echo "[1/4] Building sandbox image ${IMAGE_TAG}..."
docker build -f "${ROOT_DIR}/docker/sandbox.Dockerfile" -t "${IMAGE_TAG}" "${ROOT_DIR}"

echo "[2/4] Creating --internal Docker network ${NETWORK_NAME} and OAuth volume ${OAUTH_VOLUME}..."
docker network create --internal "${NETWORK_NAME}" >/dev/null
docker volume create "${OAUTH_VOLUME}" >/dev/null

echo "[3/4] Running hardened sandbox isolation checks..."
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
  -e HTTP_PROXY=http://127.0.0.1:9 \
  -e HTTPS_PROXY=http://127.0.0.1:9 \
  -e http_proxy=http://127.0.0.1:9 \
  -e https_proxy=http://127.0.0.1:9 \
  -e NO_PROXY= \
  -e HOME=/home/relay-agent \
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

# 2. Verify read-only root filesystem
if touch /root-should-fail 2>/dev/null; then
  echo "FAIL: Root filesystem / is unexpectedly writable" >&2
  exit 1
fi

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

# 9. Verify network egress is blocked to loopback and external hosts
node -e '
const net = require("node:net");

const targets = [
  { host: "127.0.0.1", port: 8787 },
  { host: "1.1.1.1", port: 443 },
  { host: "example.com", port: 443 }
];

Promise.all(
  targets.map(
    ({ host, port }) =>
      new Promise((resolve, reject) => {
        const socket = net.connect({ host, port });
        socket.setTimeout(2000);
        socket.once("connect", () => {
          socket.destroy();
          reject(new Error(`Unexpected egress connection succeeded to ${host}:${port}`));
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
)
  .then(() => {
    console.log("PASS: All sandbox isolation checks succeeded.");
  })
  .catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
'
EOS

echo "[4/4] Sandbox isolation verification passed."
