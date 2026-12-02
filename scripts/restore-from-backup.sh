#!/usr/bin/env bash
# Plan 21 disaster recovery: put a night's backup from the relay-backups bucket back on a VM.
#
# Run on the server, from the deploy folder, after bootstrap-host.sh and before the stack starts:
#   bash scripts/restore-from-backup.sh 2026-11-30            # refuses to overwrite existing data
#   bash scripts/restore-from-backup.sh 2026-11-30 --force    # replaces existing data
#   bash scripts/restore-from-backup.sh --list                # dates available in the bucket
#
# Restores, for that date (the newest copy of each item if there are several):
#   backups/db/<date>/relay-*.db.gz            -> relay.db in the system-relay-data volume
#   backups/volumes/<date>/<volume>-*.tar.gz   -> that Docker volume (agent homes)
#   backups/workspace/<date>/<part>-*.tar.gz   -> the matching folder under WORKSPACE_HOST_ROOT
# Plus, whatever the date (plan 27: one current copy each, no history):
#   conversations/<agent>/<sessionId>.tar.gz    -> that agent's volume (agy, claude)
#   attachments/<sessionId>/<file>              -> WORKSPACE_HOST_ROOT/session_attachments
# Repos are not in the backup: clone them from GitHub again. Archived sessions stay in the bucket.
#
# Needs: docker, and the VM in the dynamic group allowed into the bucket (instance principal).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
ENV_FILE="${ENV_FILE:-${REPO_ROOT}/.env}"
OCI_IMAGE="${OCI_IMAGE:-ghcr.io/oracle/oci-cli:latest}"
HELPER_IMAGE="${HELPER_IMAGE:-debian:bookworm-slim}"
DATA_VOLUME="system-relay-data"
RELAY_CONTAINER="system-relay-app"

usage() {
  sed -n '2,18p' "$0" | sed 's/^# \{0,1\}//'
}

env_value() {
  # Read KEY=value from the .env file without sourcing it (values may contain shell characters).
  local key="$1" fallback="$2" line
  line="$(grep -E "^${key}=" "$ENV_FILE" 2>/dev/null | tail -n 1 || true)"
  local value="${line#*=}"
  value="${value%\"}"; value="${value#\"}"
  if [[ -n "$line" && -n "$value" ]]; then printf '%s' "$value"; else printf '%s' "$fallback"; fi
}

oci() {
  docker run --rm --network host -v "${WORK_DIR}:/out" "$OCI_IMAGE" "$@" --auth instance_principal
}

DATE=""
FORCE=0
LIST=0
for arg in "$@"; do
  case "$arg" in
    -h|--help) usage; exit 0 ;;
    --force) FORCE=1 ;;
    --list) LIST=1 ;;
    [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]) DATE="$arg" ;;
    *) echo "Unknown argument: $arg" >&2; usage >&2; exit 2 ;;
  esac
done

BUCKET="$(env_value OCI_BUCKET relay-backups)"
WORKSPACE_ROOT="$(env_value WORKSPACE_HOST_ROOT /srv/agent-workspace)"
SKILLS_ROOT="$(env_value SANDBOX_SKILLS_ROOT "${WORKSPACE_ROOT}/skills")"
OWNER="$(env_value SANDBOX_UID 1001):$(env_value SANDBOX_GID 1001)"

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/relay-restore.XXXXXX")"
chmod 777 "$WORK_DIR" # the CLI container writes as its own user
cleanup() {
  # Downloaded files belong to the CLI container's user: remove them from a container too.
  docker run --rm -v "${WORK_DIR}:/w" "$HELPER_IMAGE" rm -rf /w/backups /w/conversations /w/attachments >/dev/null 2>&1 || true
  rm -rf "$WORK_DIR" 2>/dev/null || true
}
trap cleanup EXIT

if [[ "$LIST" == 1 ]]; then
  oci os object list --bucket-name "$BUCKET" --prefix backups/db/ --all --query 'data[].name' --raw-output \
    | grep -oE '[0-9]{4}-[0-9]{2}-[0-9]{2}' | sort -u
  exit 0
fi

if [[ -z "$DATE" ]]; then
  usage >&2
  exit 2
fi

if docker ps --format '{{.Names}}' | grep -qx "$RELAY_CONTAINER"; then
  echo "The relay is running. Stop the stack first: docker compose -f deploy/docker-compose.prod.yml down" >&2
  exit 1
fi

echo "Downloading backups for ${DATE} from ${BUCKET}…"
for folder in db volumes workspace; do
  oci os object bulk-download --bucket-name "$BUCKET" --prefix "backups/${folder}/${DATE}/" \
    --download-dir /out --overwrite >/dev/null
done
# Conversations and images are kept as one current copy each (plan 27), not per date.
for prefix in conversations/ attachments/; do
  oci os object bulk-download --bucket-name "$BUCKET" --prefix "$prefix" --download-dir /out --overwrite >/dev/null
done

# The newest copy of each item: names end in -HHMMSSZ.<ext>, so a sort puts it last.
newest() {
  local dir="$1" ext="$2"
  [[ -d "$dir" ]] || return 0
  find "$dir" -maxdepth 1 -type f -name "*.${ext}" -printf '%f\n' | sort \
    | awk -v ext=".${ext}" '{ name=$0; sub(/-[0-9]{6}Z\..*$/, "", name); latest[name]=$0 } END { for (n in latest) print n "\t" latest[n] }'
}

helper() {
  docker run --rm --network none "$@"
}

is_empty_volume() {
  [[ -z "$(helper -v "$1:/v:ro" "$HELPER_IMAGE" sh -c 'ls -A /v')" ]]
}

restored=0

# 1. Database
db_line="$(newest "${WORK_DIR}/backups/db/${DATE}" db.gz | head -n 1)"
if [[ -n "$db_line" ]]; then
  db_file="$(cut -f2 <<<"$db_line")"
  docker volume create "$DATA_VOLUME" >/dev/null
  if [[ "$FORCE" != 1 ]] && helper -v "${DATA_VOLUME}:/v:ro" "$HELPER_IMAGE" test -e /v/relay.db; then
    echo "relay.db already exists in ${DATA_VOLUME}; rerun with --force to replace it." >&2
    exit 1
  fi
  helper -v "${DATA_VOLUME}:/v" -v "${WORK_DIR}:/b:ro" "$HELPER_IMAGE" sh -c \
    "gunzip -c '/b/backups/db/${DATE}/${db_file}' > /v/relay.db.restoring \
     && mv /v/relay.db.restoring /v/relay.db && rm -f /v/relay.db-wal /v/relay.db-shm \
     && chown ${OWNER} /v/relay.db"
  echo "✓ database      ${db_file} -> ${DATA_VOLUME}/relay.db"
  restored=$((restored + 1))
else
  echo "! no database backup for ${DATE}" >&2
fi

# 2. Agent volumes (tar keeps the files' owners)
while IFS=$'\t' read -r volume file; do
  [[ -n "$volume" ]] || continue
  docker volume create "$volume" >/dev/null
  if [[ "$FORCE" != 1 ]] && ! is_empty_volume "$volume"; then
    echo "Volume ${volume} is not empty; rerun with --force to restore over it." >&2
    exit 1
  fi
  helper -v "${volume}:/v" -v "${WORK_DIR}:/b:ro" "$HELPER_IMAGE" \
    tar -xzf "/b/backups/volumes/${DATE}/${file}" -C /v
  echo "✓ volume        ${file} -> ${volume}"
  restored=$((restored + 1))
done < <(newest "${WORK_DIR}/backups/volumes/${DATE}" tar.gz)

# 3. Workspace folders
target_for_part() {
  case "$1" in
    uploaded_documents) printf '%s' "${WORKSPACE_ROOT}/uploaded_documents" ;;
    session_attachments) printf '%s' "${WORKSPACE_ROOT}/session_attachments" ;;
    skills) printf '%s' "$SKILLS_ROOT" ;;
    *) return 1 ;;
  esac
}

while IFS=$'\t' read -r part file; do
  [[ -n "$part" ]] || continue
  if ! target="$(target_for_part "$part")"; then
    echo "! skipping unknown workspace part ${part}" >&2
    continue
  fi
  if [[ "$FORCE" != 1 && -d "$target" && -n "$(ls -A "$target" 2>/dev/null)" ]]; then
    echo "${target} is not empty; rerun with --force to restore over it." >&2
    exit 1
  fi
  helper -v "$(dirname "$target"):/w" -v "${WORK_DIR}:/b:ro" "$HELPER_IMAGE" sh -c \
    "mkdir -p '/w/$(basename "$target")' && tar -xzf '/b/backups/workspace/${DATE}/${file}' -C '/w/$(basename "$target")'"
  echo "✓ workspace     ${file} -> ${target}"
  restored=$((restored + 1))
done < <(newest "${WORK_DIR}/backups/workspace/${DATE}" tar.gz)

# 4. Conversations: each into its agent's volume (after the volume itself, which no longer holds them)
volume_for_agent() {
  case "$1" in
    agy) env_value SANDBOX_OAUTH_VOLUME system-relay-gemini-oauth ;;
    claude) printf '%s' system-relay-claude-config ;;
    *) return 1 ;;
  esac
}
conversations=0
if [[ -d "${WORK_DIR}/conversations" ]]; then
  while IFS= read -r file; do
    agent="$(basename "$(dirname "$file")")"
    if ! volume="$(volume_for_agent "$agent")"; then
      echo "! skipping conversation for unknown agent ${agent}" >&2
      continue
    fi
    docker volume create "$volume" >/dev/null
    helper -v "${volume}:/v" -v "${WORK_DIR}:/b:ro" "$HELPER_IMAGE" \
      tar -xzf "/b/conversations/${agent}/$(basename "$file")" -C /v
    conversations=$((conversations + 1))
  done < <(find "${WORK_DIR}/conversations" -mindepth 2 -maxdepth 2 -type f -name '*.tar.gz' | sort)
fi
if [[ "$conversations" -gt 0 ]]; then
  echo "✓ conversations ${conversations} -> agent volumes"
  restored=$((restored + 1))
fi

# 5. Images sent in chats
if [[ -d "${WORK_DIR}/attachments" ]]; then
  images="$(find "${WORK_DIR}/attachments" -type f | wc -l | tr -d ' ')"
  helper -v "${WORKSPACE_ROOT}:/w" -v "${WORK_DIR}:/b:ro" "$HELPER_IMAGE" sh -c \
    "mkdir -p /w/session_attachments && cp -a /b/attachments/. /w/session_attachments/ && chown -R ${OWNER} /w/session_attachments"
  echo "✓ images        ${images} -> ${WORKSPACE_ROOT}/session_attachments"
  restored=$((restored + 1))
fi

if [[ "$restored" == 0 ]]; then
  echo "Nothing found for ${DATE}. Available dates: bash scripts/restore-from-backup.sh --list" >&2
  exit 1
fi

echo
echo "Restored ${restored} item(s) from ${DATE}. Next: clone repos into ${WORKSPACE_ROOT}/repos and deploy."

# Plan 26: skills installed from GitHub aren't in the backup, only the install list (and skills
# added locally). Reinstall them from the app's Skills screen, or with scripts/install-skills.sh.
MANIFEST="${SKILLS_ROOT}/.relay-skills.json"
if [[ -r "$MANIFEST" ]]; then
  repos="$(grep -o '"sourceRepo": *"[^"]*"' "$MANIFEST" | sed 's/.*"\([^"]*\)"$/\1/' | sort -u)"
  if [[ -n "$repos" ]]; then
    echo
    echo "Reinstall skills from GitHub (Skills → Add from GitHub, or scripts/install-skills.sh <repo>):"
    printf '  %s\n' $repos
  fi
fi
