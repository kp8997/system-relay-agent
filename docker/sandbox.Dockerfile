FROM node:22-bookworm-slim

ARG AGENT_UID=1001
ARG AGENT_GID=1001

RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/*

RUN npm install -g @google/gemini-cli \
  && npm cache clean --force

RUN groupadd --gid "${AGENT_GID}" relay-agent \
  && useradd --uid "${AGENT_UID}" --gid "${AGENT_GID}" --create-home --home-dir /home/relay-agent --shell /bin/bash relay-agent \
  && mkdir -p /home/relay-agent/.gemini /workspace/repos /workspace/context /workspace/uploaded_documents \
  && chown -R "${AGENT_UID}:${AGENT_GID}" /home/relay-agent /workspace

ENV HOME=/home/relay-agent
WORKDIR /workspace
USER relay-agent

CMD ["gemini", "--acp"]
