FROM node:24-bookworm-slim AS build

WORKDIR /app

RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

COPY package*.json ./
COPY web/package*.json ./web/
RUN npm ci && npm --prefix web ci

COPY tsconfig.json ./
COPY src ./src
COPY web ./web
RUN npm run build && npm prune --omit=dev

FROM node:24-bookworm-slim AS runtime

LABEL org.opencontainers.image.licenses="Elastic-2.0" \
      org.opencontainers.image.authors="Anatolii Fesiuk"

WORKDIR /app

RUN apt-get update \
  && apt-get install -y --no-install-recommends git openssh-client ca-certificates \
  && rm -rf /var/lib/apt/lists/*

# Pi CLI is the only runtime worker.
RUN npm install -g @earendil-works/pi-coding-agent@1.10.0 \
  && npm cache clean --force

ENV NODE_ENV=production \
    ALLOW_DEMO_MODE=false \
    PORT=8787 \
    DB_PATH=/data/manager.sqlite \
    ARTIFACTS_DIR=/data/artifacts \
    PUBLIC_DIR=/app/public \
    PI_PROVIDER=opencode-go \
    PI_MODEL=deepseek-v4.1-flash \
    PI_WORKER_TIMEOUT_SECONDS=1800 \
    PI_ARCHITECT_TIMEOUT_SECONDS=1800 \
    ARCHITECT_PROCESS_ATTEMPTS=2 \
    PI_SESSION_DIR=/data/pi-sessions \
    TEST_COMMAND="npx playwright test" \
    TEST_TIMEOUT_SECONDS=600 \
    TEST_ENV_KEYS="" \
    TEST_ENV_FILE="" \
    TEST_REPO_PATH=/data/test-repo \
    TEST_REPO_TEMPLATE_PATH=/app/fixtures/demo-e2e \
    WORKSPACE_ROOT=/data/workspaces \
    REVIEW_WORKSPACE_ROOT=/data/review-workspaces \
    WORKER_CONCURRENCY=1 \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    WORKER_ENABLED=true \
    MAX_ATTEMPTS=3 \
    SEED_DEMO=true \
    DELIVERY_MODE=local \
    BACKUP_DIR=/data/backups \
    TEST_REPO_BASE_BRANCH=main \
    TEST_REPO_REMOTE_URL="" \
    TEST_REPO_SSH_KEY_PATH="" \
    TEST_REPO_SSH_KNOWN_HOSTS_PATH="" \
    GIT_AUTHOR_NAME="Remote AI Manager" \
    GIT_AUTHOR_EMAIL=ai-manager@example.local \
    LOG_LEVEL=info \
    LOG_FORMAT=json \
    TRUST_PROXY=false \
    RATE_LIMIT_ENABLED=true \
    RATE_LIMIT_MCP_PER_MINUTE=120 \
    RATE_LIMIT_API_PER_MINUTE=300 \
    RATE_LIMIT_TEST_ASSETS_WRITES_PER_MINUTE=30 \
    NPM_CONFIG_CACHE=/tmp/npm-cache \
    XDG_CACHE_HOME=/tmp/.cache \
    XDG_CONFIG_HOME=/tmp/.config

COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY --from=build /app/public ./public
# Only the dedicated E2E test repository template is included; fixtures/demo-app is never copied.
COPY fixtures/demo-e2e ./fixtures/demo-e2e

# Install Playwright dependencies and Chromium for the E2E test repository.
RUN cd /app/fixtures/demo-e2e \
  && npm ci --no-audit --no-fund \
  && ./node_modules/.bin/playwright install --with-deps chromium \
  && chmod -R a+rX /ms-playwright \
  && rm -rf /var/lib/apt/lists/*

# Runtime writes only to /data plus tmpfs mounts (/tmp, /home/node) so the
# container can run with a read-only root filesystem. Compiled backup/restore
# CLI entrypoints are included in /app/dist (node dist/backupCli.js ...).
RUN mkdir -p /data \
  && chown -R node:node /data

USER node
EXPOSE 8787

HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:8787/healthz').then(r => { if (!r.ok) process.exit(1); }).catch(() => process.exit(1));"

CMD ["node", "dist/index.js"]
