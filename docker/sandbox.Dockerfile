FROM node:22-bookworm-slim

ARG AGENT_UID=1001
ARG AGENT_GID=1001

# Plan 23: a lean, common base. python3 + build-essential let native modules (better-sqlite3,
# node-gyp, Python wheels) compile when no prebuilt binary fits; jq/ripgrep are everyday tools.
# poppler-utils (pdftoppm, pdfinfo, pdftotext) lets agents render PDFs they make back to PNGs
# and check page breaks; headless Chromium can write PDFs but not display them.
# Language-specific toolchains belong in a repo's own sandbox image (plan 23 PR C).
RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates curl gh \
     python3 python3-venv build-essential jq ripgrep unzip xz-utils poppler-utils \
  && rm -rf /var/lib/apt/lists/*

# uv: fast Python package and tool manager (user-level installs land on the /toolbox volume).
RUN curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR=/usr/local/bin UV_NO_MODIFY_PATH=1 sh \
  && command -v uv

RUN curl -fsSL https://antigravity.google/cli/install.sh | bash \
  && mv /root/.local/bin/agy /usr/local/bin/agy \
  && chmod 0755 /usr/local/bin/agy \
  && rm -rf /root/.cache /root/.local

# Claude Code over ACP (Phase 13). Pinned: the adapter moves fast. Its SDK pulls the matching
# platform Claude binary (linux-arm64 on Ampere, linux-x64 elsewhere) as an optional dependency.
ARG CLAUDE_AGENT_ACP_VERSION=0.107.0
RUN npm install -g --no-audit --no-fund "@agentclientprotocol/claude-agent-acp@${CLAUDE_AGENT_ACP_VERSION}" \
  && npm cache clean --force \
  && command -v claude-agent-acp

# Plan 22: pnpm for the agents' own installs and checks (corepack can't download through the
# proxy). The store lives on a shared volume at /pnpm-store (see SANDBOX_PACKAGE_STORE_VOLUME).
ARG PNPM_VERSION=12.25.0
RUN npm install -g --no-audit --no-fund "pnpm@${PNPM_VERSION}" \
  && npm cache clean --force \
  && command -v pnpm

# Verification (Plan 29): Playwright with the slim headless-only Chromium runs directly in
# this sandbox. Browsers live in a shared, read-only path the agent user can use.
ARG PLAYWRIGHT_VERSION=1.65.1
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN npm install -g --no-audit --no-fund "playwright@${PLAYWRIGHT_VERSION}" "@playwright/test@${PLAYWRIGHT_VERSION}" \
  && playwright install --with-deps --only-shell chromium \
  && npm cache clean --force \
  && rm -rf /var/lib/apt/lists/* \
  && chmod -R a+rX /ms-playwright
COPY docker/relay-ctl.mjs /usr/local/bin/relay-ctl
RUN chmod 0755 /usr/local/bin/relay-ctl
# Agent-written scripts/specs import @playwright/test or playwright from the global install.
ENV NODE_PATH=/usr/local/lib/node_modules

RUN groupadd --gid "${AGENT_GID}" relay-agent \
  && useradd --uid "${AGENT_UID}" --gid "${AGENT_GID}" --create-home --home-dir /home/relay-agent --shell /bin/bash relay-agent \
  && mkdir -p /home/relay-agent/.gemini /home/relay-agent/.gemini/config/skills /home/relay-agent/.claude/skills /workspace/repos /workspace/context /workspace/uploaded_documents /pnpm-store /toolbox /run/relay-broker \
  && touch /pnpm-store/.relay-store /toolbox/.relay-toolbox \
  && chown -R "${AGENT_UID}:${AGENT_GID}" /home/relay-agent /workspace /pnpm-store /toolbox

ENV HOME=/home/relay-agent
ENV AGY_CLI_DISABLE_AUTO_UPDATE=true
WORKDIR /workspace
USER relay-agent

CMD ["agy", "acp", "--stdio", "--disable-telemetry"]
