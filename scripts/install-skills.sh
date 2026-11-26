#!/usr/bin/env bash
set -euo pipefail

# Installs curated skills from a GitHub repository (URL or owner/repo) flat into
# ${SANDBOX_SKILLS_ROOT:-${WORKSPACE_HOST_ROOT:-/srv/agent-workspace}/skills}
# so System Relay sandboxes mount them read-only and pick them up automatically.

usage() {
  cat <<'EOF'
Usage: ./scripts/install-skills.sh <github-url-or-owner/repo> [skill-name ...]

Environment variables:
  WORKSPACE_HOST_ROOT   Workspace root (default: /srv/agent-workspace)
  SANDBOX_SKILLS_ROOT   Target skills root (default: ${WORKSPACE_HOST_ROOT}/skills)
  SKILL_REF             Optional branch or tag to clone
  SKILL_PROVIDERS       Comma-separated provider IDs or * (default: *)
  SANDBOX_UID           UID for skill ownership (default: 1001)
  SANDBOX_GID           GID for skill ownership (default: 1001)
  GITHUB_PAT            Optional GitHub token fallback for private repos
EOF
}

if [ "${1:-}" = "" ] || [ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ]; then
  usage
  exit 0
fi

RAW_REPO="$1"
shift
SELECTED_SKILLS=("$@")

NORMALIZED_REPO="${RAW_REPO#https://github.com/}"
NORMALIZED_REPO="${NORMALIZED_REPO#http://github.com/}"
NORMALIZED_REPO="${NORMALIZED_REPO%/}"
NORMALIZED_REPO="${NORMALIZED_REPO%.git}"

if [[ ! "$NORMALIZED_REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then
  echo "Invalid GitHub repository or URL: $RAW_REPO" >&2
  exit 1
fi

WORKSPACE_ROOT="${WORKSPACE_HOST_ROOT:-/srv/agent-workspace}"
SKILLS_ROOT="${SANDBOX_SKILLS_ROOT:-${WORKSPACE_ROOT}/skills}"
SANDBOX_UID="${SANDBOX_UID:-1001}"
SANDBOX_GID="${SANDBOX_GID:-1001}"
SKILL_PROVIDERS="${SKILL_PROVIDERS:-*}"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

CLONE_DIR="${TMP_DIR}/repo"
REPO_URL="https://github.com/${NORMALIZED_REPO}.git"

CLONE_ARGS=(clone --depth 1 --single-branch)
if [ -n "${SKILL_REF:-}" ]; then
  CLONE_ARGS+=(--branch "${SKILL_REF}")
fi

if ! GIT_TERMINAL_PROMPT=0 git "${CLONE_ARGS[@]}" "$REPO_URL" "$CLONE_DIR" 2>/dev/null; then
  if [ -n "${GITHUB_PAT:-}" ]; then
    AUTH_B64="$(printf 'x-access-token:%s' "$GITHUB_PAT" | base64 | tr -d '\n')"
    rm -rf "$CLONE_DIR"
    GIT_TERMINAL_PROMPT=0 git -c "http.extraHeader=Authorization: Basic ${AUTH_B64}" \
      "${CLONE_ARGS[@]}" "$REPO_URL" "$CLONE_DIR"
  else
    echo "Failed to clone ${NORMALIZED_REPO}" >&2
    exit 1
  fi
fi

COMMIT_SHA="$(git -C "$CLONE_DIR" rev-parse HEAD)"
mkdir -p "$SKILLS_ROOT"

declare -A DISCOVERED=()
while IFS= read -r -d '' SKILL_FILE; do
  DIR="$(dirname "$SKILL_FILE")"
  [ -L "$DIR" ] && continue
  [ -L "$SKILL_FILE" ] && continue
  NAME="$(basename "$DIR")"
  [[ "$NAME" == .* ]] && continue
  if [ -z "${DISCOVERED[$NAME]:-}" ]; then
    DISCOVERED["$NAME"]="$DIR"
  fi
done < <(find "$CLONE_DIR" -mindepth 2 -maxdepth 7 \
  \( -name .git -o -name node_modules -o -name dist -o -name build -o -name vendor \) -prune -o \
  -type f -name 'SKILL.md' -print0 2>/dev/null | LC_ALL=C sort -z)

if [ "${#DISCOVERED[@]}" -eq 0 ]; then
  echo "No <skill>/SKILL.md directories found in ${NORMALIZED_REPO}" >&2
  exit 1
fi

TARGETS=()
if [ "${#SELECTED_SKILLS[@]}" -gt 0 ]; then
  TARGETS=("${SELECTED_SKILLS[@]}")
else
  for NAME in "${!DISCOVERED[@]}"; do
    TARGETS+=("$NAME")
  done
fi

INSTALLED_NAMES=()
for NAME in "${TARGETS[@]}"; do
  SRC="${DISCOVERED[$NAME]:-}"
  if [ -z "$SRC" ]; then
    echo "Skill '${NAME}' not found in ${NORMALIZED_REPO}" >&2
    exit 1
  fi
  rm -rf "${SKILLS_ROOT}/${NAME}" "${SKILLS_ROOT}/.disabled/${NAME}"
  cp -R "$SRC" "${SKILLS_ROOT}/${NAME}"
  INSTALLED_NAMES+=("$NAME")
  echo "Installed skill: ${NAME}"
done

MANIFEST_PATH="${SKILLS_ROOT}/.relay-skills.json"
if command -v node >/dev/null 2>&1; then
  node -e '
    const fs = require("fs");
    const [manifestPath, repoSlug, refName, commitSha, providersCsv, ...names] = process.argv.slice(1);
    let data = { skills: {} };
    try {
      if (fs.existsSync(manifestPath)) {
        const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
        if (parsed && typeof parsed.skills === "object") data = parsed;
      }
    } catch {}
    const providers = providersCsv.split(",").map((s) => s.trim()).filter(Boolean);
    const now = new Date().toISOString();
    for (const name of names) {
      const prev = data.skills[name];
      data.skills[name] = {
        name,
        sourceType: "github",
        sourceRepo: repoSlug,
        ...(refName ? { ref: refName } : {}),
        commitSha,
        installedAt: prev && prev.installedAt ? prev.installedAt : now,
        updatedAt: now,
        enabled: true,
        providers: providers.length ? providers : ["*"]
      };
    }
    const tmp = `${manifestPath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, manifestPath);
  ' "$MANIFEST_PATH" "$NORMALIZED_REPO" "${SKILL_REF:-}" "$COMMIT_SHA" "$SKILL_PROVIDERS" "${INSTALLED_NAMES[@]}"
fi

if [ "$(id -u)" -eq 0 ]; then
  chown -R "${SANDBOX_UID}:${SANDBOX_GID}" "$SKILLS_ROOT"
fi

echo "Done (${#INSTALLED_NAMES[@]} skill(s) from ${NORMALIZED_REPO} @ ${COMMIT_SHA:0:7})."
