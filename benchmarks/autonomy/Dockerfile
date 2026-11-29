# syntax=docker/dockerfile:1

ARG NODE_VERSION

FROM node:${NODE_VERSION}-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    npm_config_update_notifier=false \
    COPSE_EVAL_ARTIFACT_DIR=/artifacts \
    ELECTRON_SKIP_BINARY_DOWNLOAD=1 \
    SKIP_GORTEX_FETCH=1

RUN apt-get update && apt-get install -y --no-install-recommends \
      bubblewrap \
      build-essential \
      ca-certificates \
      git \
      python3 \
      ripgrep \
      socat \
    && rm -rf /var/lib/apt/lists/*

RUN useradd --create-home --shell /bin/bash eval

WORKDIR /app
# The repository installs with pnpm (package.json "packageManager"); there is no
# package-lock.json. Corepack activates the pinned pnpm, and the workspace
# packages, patches and pnpm config have to be in place before the install
# because the lockfile references them.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY patches ./patches
COPY packages ./packages
RUN corepack enable \
    && corepack prepare --activate \
    && pnpm install --frozen-lockfile --ignore-scripts \
    && pnpm rebuild node-pty

COPY scripts ./scripts
COPY src ./src
COPY tests/e2e/fixtures/synthetic-autonomy-executor.mjs ./tests/e2e/fixtures/
COPY tests/e2e/scenarios/*.json ./tests/e2e/scenarios/
RUN mkdir -p /artifacts /app/dist-test \
    && chown -R eval:eval /artifacts

USER eval

ENTRYPOINT ["npm", "run", "eval:autonomy:host", "--"]
