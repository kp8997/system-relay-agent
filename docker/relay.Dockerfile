FROM node:22-bookworm-slim AS builder

RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

RUN npm install -g pnpm@12.24.0

WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

COPY tsconfig.json tsconfig.server.json vite.config.ts index.html ./
COPY public ./public
COPY src ./src
COPY scripts ./scripts
# The Guide tab bundles these at build time (src/web/systemGuide.ts).
COPY docs/architecture ./docs/architecture
COPY ai_plan ./ai_plan

# No `pnpm prune --prod`: in the image it appears to have dropped oci-common's opossum dependency
# ("Cannot find module 'opossum'"), which broke backups. The full install is the layout that loads.
RUN pnpm build

FROM node:22-bookworm-slim AS runtime

ARG AGENT_UID=1001
ARG AGENT_GID=1001

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl git \
  && rm -rf /var/lib/apt/lists/*

COPY --from=docker:27-cli /usr/local/bin/docker /usr/local/bin/docker

RUN groupadd --gid "${AGENT_GID}" relay-agent \
  && useradd --uid "${AGENT_UID}" --gid "${AGENT_GID}" --create-home --home-dir /home/relay-agent --shell /bin/bash relay-agent \
  && mkdir -p /app /var/lib/system-relay-agent /run/relay-egress /run/relay-broker /run/relay-speech \
  && chown -R "${AGENT_UID}:${AGENT_GID}" /app /var/lib/system-relay-agent /run/relay-egress /run/relay-broker /run/relay-speech /home/relay-agent

WORKDIR /app
COPY --from=builder --chown=${AGENT_UID}:${AGENT_GID} /app/package.json ./package.json
COPY --from=builder --chown=${AGENT_UID}:${AGENT_GID} /app/node_modules ./node_modules
COPY --from=builder --chown=${AGENT_UID}:${AGENT_GID} /app/dist ./dist
COPY --from=builder --chown=${AGENT_UID}:${AGENT_GID} /app/scripts ./scripts

ENV NODE_ENV=production
USER relay-agent

CMD ["node", "dist/server/index.js"]
