# Ainella — Installation Guide

This guide covers every way to install and run Ainella and documents every environment variable in detail.

- **Just trying it out?** Use the [Docker demo](#1-docker-demo-quick-start) with a Pi provider key.
- **Deploying for real?** Use the [production GHCR image + Docker Compose](#2-production-installation-public-ghcr-image) flow.
- **Developing locally?** Use the [local source installation](#3-local-development-installation).
- **Need architecture, MCP tools, security boundaries, delivery modes or internals?** See [Technical Details & Architecture](TECH_DETAILS.md).

## Prerequisites

| Need | Details |
| --- | --- |
| Container runtime | Docker Engine 24+ with Compose v2 for Docker installs |
| Node.js | Node.js 24 + npm for local-source development/testing |
| Pi provider API key | Used by the Pi worker and architect (`PI_PROVIDER_API_KEY` or `*_FILE`) |
| Target application | A running UI/API target reachable from the manager container, plus credentials if needed |
| Public image | `ghcr.io/festoinc/ainella:latest` (public GHCR package; anonymous pull works) |
| Production extras | TLS reverse proxy (Caddy/Nginx/Traefik), persistent `/data` storage, off-host encrypted backup storage, optional SSH deploy key + `known_hosts` for remote git delivery |

---

## 1. Docker demo quick start

The demo stack runs two services: `manager` (Ainella) and an internal `demo-app` Notes API fixture.

```bash
# from the repository root
PI_PROVIDER_API_KEY=<your-pi-provider-key> docker compose up --build
```

Then open (your browser shows the native HTTP Basic Auth prompt):

| What | Where |
| --- | --- |
| Dashboard | <http://localhost:8787/ui> |
| MCP endpoint | `http://localhost:8787/mcp` |
| Health check (public) | <http://localhost:8787/healthz> |
| Demo login | username `admin`, password `demo-password` (**insecure demo default**) |
| Demo MCP bearer token | `demo-token` (**insecure demo default**) |
| Demo target application | `http://demo-app:3100` on the internal Compose network only |

The demo stack:
- Initializes a demo E2E test repository, demo project/scenarios and test assets
- Uses Playwright + Chromium already installed in the image
- Sets `ALLOW_DEMO_MODE=true` explicitly (required for demo defaults in production mode)

Stop and remove demo data/volume:

```bash
docker compose down -v
```

To avoid a port conflict use another port:

```bash
MANAGER_PORT=8788 PI_PROVIDER_API_KEY=<key> docker compose up --build
```

> Demo credentials, `SEED_DEMO=true`, and `ALLOW_DEMO_MODE=true` are strictly for local evaluation. Never use them for an exposed deployment.

---

## 2. Production installation (public GHCR image)

Production uses `docker-compose.prod.yml`, which runs only the hardened `manager` service, pulls the public image from GHCR, and requires real secrets and an explicit test-asset allowlist bootstrap.

### 2.1 Pull the public image

```bash
docker pull ghcr.io/festoinc/ainella:latest
```

The image is public; no `docker login` is normally required. For a private mirror or an older pinned image, authenticate with a token that has `read:packages`, and see [Production Deployment](PRODUCTION_DEPLOYMENT.md) for pinning/rollback.

### 2.2 Create the production environment file

```bash
cp .env.production.example .env
chmod 600 .env
# Edit .env and fill in real values; never commit .env
```

Minimum required values to start a **fresh** production database:

| Variable | Notes |
| --- | --- |
| `UI_PASSWORD` (or `UI_PASSWORD_FILE`) | Strong dashboard/API Basic Auth password (never `demo-password`) |
| `MCP_AUTH_TOKEN` (or `MCP_AUTH_TOKEN_FILE`) | Strong MCP bearer token (never `demo-token`) |
| `PI_PROVIDER_API_KEY` (or `PI_PROVIDER_API_KEY_FILE`) | Your Pi provider key |
| `TEST_ASSET_ALLOWED_HOSTS` | Bootstrap allowlist for a fresh DB, e.g. `demo-app,localhost,127.0.0.1,*.therevpal.com` (see below) |
| `NODE_ENV=production` | Default in `.env.production.example` |
| `ALLOW_DEMO_MODE=false` | Keep false in production |
| `SEED_DEMO=false` | Keep false in production |

Recommended/important optional settings:
- `MANAGER_IMAGE` (default `ghcr.io/festoinc/ainella:latest`)
- `MANAGER_BIND_ADDRESS` (default `127.0.0.1`; put a TLS reverse proxy in front)
- `MANAGER_PORT` (default `8787`)
- `TRUST_PROXY=loopback` (or `1`/proxy address depending on topology)
- `DELIVERY_MODE=local|remote` and remote git/SSH settings if delivering to a remote E2E repository
- `LOG_LEVEL`, `LOG_FORMAT`, rate limits, backup retention

**Secrets via files (recommended for production):**

Instead of writing secret values into `.env`, mount files read-only and set the matching `*_FILE` variables. Example:

```yaml
# docker-compose.prod.yml (optional mounts shown in comments)
volumes:
  - manager-data:/data
  - ./secrets/ui_password:/run/secrets/ui_password:ro
  - ./secrets/mcp_auth_token:/run/secrets/mcp_auth_token:ro
  - ./secrets/provider_api_key:/run/secrets/provider_api_key:ro
```

```dotenv
UI_PASSWORD_FILE=/run/secrets/ui_password
MCP_AUTH_TOKEN_FILE=/run/secrets/mcp_auth_token
PI_PROVIDER_API_KEY_FILE=/run/secrets/provider_api_key
```

File permissions: readable by container user `node` (uid 1000), e.g. `root:node` mode `0640` or uid 1000 mode `0400`/`0600`. For any secret variable, `*_FILE` takes precedence over the plain value; trailing CR/LF is trimmed; missing/empty/read errors fail startup clearly without leaking contents.

### 2.3 First-run project bootstrap (single-project model)

Ainella currently manages one project. On a **brand-new** production database with `SEED_DEMO=false`, the manager creates schema tables but has no project record, so MCP job tools will return `NOT_FOUND` until the project is bootstrapped.

Run the bundled CLI once to initialize the single project (the stock seeder creates a demo project/scenarios that you can clean up immediately afterward):

```bash
# One-off bootstrap using the production image and manager-data volume.
# ALLOW_DEMO_MODE/SEED_DEMO are overridden only for this one-off command.
docker compose -f docker-compose.prod.yml --env-file .env run --rm --no-deps \
  -e ALLOW_DEMO_MODE=true -e SEED_DEMO=true \
  --entrypoint node manager dist/cli.js
```

Then start the manager normally:

```bash
docker compose -f docker-compose.prod.yml --env-file .env up -d
docker compose -f docker-compose.prod.yml ps
curl -fsS http://127.0.0.1:8787/healthz
curl -fsS http://127.0.0.1:8787/api/status -u "$UI_USERNAME:$UI_PASSWORD"
```

Clean up demo scenarios and set your real project context through MCP (examples):
- `list_scenarios` → `delete_scenarios` for the seeded demo scenarios
- `update_project_description` with your team's plain-language project notes
- Configure your real target assets in **Test Assets** (see below)

> Current single-project limitation: the bootstrapped project record is named `Demo Notes API` and project name/config are not editable through MCP/UI in this version. Seeded demo scenarios can be removed with `delete_scenarios`; seeded historical requests, test runs and artifacts remain in the database unless you start from a clean bootstrapped database. Existing deployments keep their data. See [Technical Details](TECH_DETAILS.md) for project/config internals.

If you already have a persistent `/data` volume with a project, skip this bootstrap.

### 2.4 First-run allowed hosts bootstrap

Allowed test-asset hosts are persisted in SQLite and managed in the dashboard **Settings** tab after initialization. For a fresh database:

1. Set a non-empty `TEST_ASSET_ALLOWED_HOSTS` in `.env` before the first start.
2. The default E2E template contains `test_assets.yaml` URLs on `demo-app` / `localhost` / `127.0.0.1`. On a fresh first start, either:
   - include those hosts plus your real target hosts in the bootstrap value, e.g.:
     ```dotenv
     TEST_ASSET_ALLOWED_HOSTS=demo-app,localhost,127.0.0.1,*.therevpal.com
     ```
     then update Test Assets to your real URLs and remove unused hosts in **Settings** after startup; **or**
   - provide a custom `TEST_REPO_TEMPLATE_PATH` whose default `test_assets.yaml` uses only your target hosts and set the bootstrap allowlist to those hosts.

Wildcard rules:
- Exact entries match only that host, e.g. `demo-stable.therevpal.com`, `localhost`, `127.0.0.1`.
- `*.therevpal.com` matches subdomains such as `demo-stable.therevpal.com`, but **not** apex `therevpal.com`; add the apex separately if required.
- Once initialized, the persisted Settings value is authoritative. Changing `TEST_ASSET_ALLOWED_HOSTS` later never overwrites user-managed hosts; add/delete them in **Settings → Allowed Test Asset Hosts**.
- A host currently used by a canonical `test_assets.yaml` asset cannot be deleted until the asset URL is changed.
- Link-local/cloud-metadata/unspecified/multicast IP addresses are always rejected; URLs with embedded credentials are rejected.

### 2.5 Start the stack and verify

```bash
docker compose -f docker-compose.prod.yml --env-file .env up -d
docker compose -f docker-compose.prod.yml ps
docker compose -f docker-compose.prod.yml logs -f manager
```

Verify:
- `GET http://127.0.0.1:8787/healthz` returns `{"status":"ok", ...}`
- Dashboard `http://127.0.0.1:8787/ui` prompts for HTTP Basic Auth (`UI_USERNAME` / `UI_PASSWORD`)
- MCP `POST http://127.0.0.1:8787/mcp` requires `Authorization: Bearer <MCP_AUTH_TOKEN>`
- `/healthz` is the only public route; `/`, `/ui`, static assets and `/api/*` require Basic Auth

Configure the application under test:
1. Open **Test Assets** and save your UI/API URLs and runtime credentials (stored in `test_assets.yaml`; never commit it).
2. Open **Settings → Allowed Test Asset Hosts** to manage allowlisted hosts (add wildcard/exact entries, remove unused demo hosts). Changes apply immediately to validation and new workspace preparation.
3. Optionally set your project context with the `update_project_description` MCP tool and read it with `get_project_description`.

### 2.6 TLS reverse proxy (required for production)

Basic Auth and MCP bearer tokens are sent in headers; terminate HTTPS in front of the manager. Example Caddy:

```caddyfile
manager.example.com {
  encode zstd gzip
  reverse_proxy 127.0.0.1:8787 {
    flush_interval -1
  }
}
```

Nginx must disable response buffering for SSE (`/api/stream`) and allow long-lived connections:

```nginx
location / {
  proxy_pass http://127.0.0.1:8787;
  proxy_http_version 1.1;
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  proxy_set_header X-Forwarded-Proto $scheme;
  proxy_buffering off;
  proxy_read_timeout 1h;
}
```

Set `TRUST_PROXY` to match your proxy hop/IP so rate limiting sees client IPs correctly. Publish only the reverse proxy port; keep the manager port bound to localhost/firewalled. See [Production Deployment](PRODUCTION_DEPLOYMENT.md) for more.

### 2.7 Remote git delivery (optional)

For `DELIVERY_MODE=remote` the remote E2E repository must already exist and contain `TEST_REPO_BASE_BRANCH` (default `main`); Ainella never bootstraps an empty remote. Mount the SSH key and `known_hosts` read-only:

```yaml
volumes:
  - manager-data:/data
  - /etc/ainella/ssh:/data/ssh:ro
```

```dotenv
DELIVERY_MODE=remote
TEST_REPO_BASE_BRANCH=main
TEST_REPO_REMOTE_URL=git@github.com:org/e2e-tests.git
TEST_REPO_SSH_KEY_PATH=/data/ssh/id_ed25519
TEST_REPO_SSH_KNOWN_HOSTS_PATH=/data/ssh/known_hosts
GIT_AUTHOR_NAME=Remote AI Manager
GIT_AUTHOR_EMAIL=ai-manager@example.local
```

Permissions: key mode `600` owned by uid 1000, or `root:node` mode `640`; `known_hosts` readable; directory traversable by uid 1000. Git runs non-interactively (`GIT_TERMINAL_PROMPT=0`, `BatchMode=yes`, `IdentitiesOnly=yes`, `StrictHostKeyChecking=yes`). Use `GIT_SSH_COMMAND` if you prefer an explicit command instead of `TEST_REPO_SSH_KEY_PATH`. See [Technical Details](TECH_DETAILS.md#git-and-delivery-modes).

### 2.8 Backups, migrations, upgrades and rollback

- Schema migrations run automatically at startup; existing databases get a pre-migration SQLite snapshot under `BACKUP_DIR` (default `/data/backups`) before pending migrations, bounded by `MIGRATION_BACKUP_RETENTION` (default 5).
- Run backups from the container:
  ```bash
  docker compose -f docker-compose.prod.yml exec -T manager node dist/backupCli.js backup
  ```
  Backups include a consistent SQLite snapshot, artifacts and test repo (including `test_assets.yaml` credentials) under `BACKUP_DIR` with manifest/hashes and retention `BACKUP_RETENTION` (default 7). Store copies off-host encrypted (age/restic/etc.); the manager does not encrypt backups.
- Dry-run/restore:
  ```bash
  docker compose -f docker-compose.prod.yml stop manager
  docker compose -f docker-compose.prod.yml run --rm --no-deps --entrypoint node manager dist/backupCli.js restore <backup-dir> --dry-run
  docker compose -f docker-compose.prod.yml run --rm --no-deps --entrypoint node manager dist/backupCli.js restore <backup-dir>
  docker compose -f docker-compose.prod.yml up -d
  ```
  See [Production Deployment](PRODUCTION_DEPLOYMENT.md) and [Technical Details](TECH_DETAILS.md#backups-and-restore) for scheduling, manifest details, safety snapshots and rollback.
- Update: pull a new image (`docker compose -f docker-compose.prod.yml pull`), back up first, then `up -d`. Rollback = previous cached image digest/tag or restore backup/pre-migration snapshot.

### 2.9 Connect an MCP client

```json
{
  "mcpServers": {
    "ainella": {
      "type": "http",
      "url": "https://manager.example.com/mcp",
      "headers": {
        "Authorization": "Bearer <MCP_AUTH_TOKEN>"
      }
    }
  }
}
```

Start by calling `how_to_use_this_app` for the static managerial usage guide. Typical flow:
1. `plan_scenario` with a plain-language positive/negative flow (managerial request, no selectors/technical implementation details)
2. `wait_for_request` until terminal
3. `create_test` with scenario IDs and a managerial objective
4. `fix_tests` if failures are reported; `get_project_description` / `update_project_description` for project context

---

## 3. Local development installation

Requirements: Node.js 24, npm, git, Playwright dependencies installed via the fixture repo (or Docker).

```bash
npm ci
npm --prefix web ci
npm --prefix fixtures/demo-e2e ci
npm --prefix fixtures/demo-e2e exec playwright install chromium
```

Copy `.env.example` to `.env` and set at least:
- `UI_PASSWORD`, `MCP_AUTH_TOKEN` (or `*_FILE` equivalents)
- `PI_PROVIDER_API_KEY`
- `TEST_ASSET_ALLOWED_HOSTS` (initial bootstrap; default demo hosts work with the demo fixture)

Run:

```bash
npm run dev          # server via tsx watch
npm run dev:web      # Vite dev server for dashboard (proxies /api to :8787)
# or built mode:
npm run build
npm run start:prod
```

Useful commands:
- `npm run typecheck`
- `npm test` (deterministic fake Pi, local bare git repos, no real provider/network calls)
- `npm run build` (server build + dashboard build into `public/`)
- `npm --prefix fixtures/demo-e2e test` (fixture Playwright tests; requires Playwright browser install)
- `npm run demo:client` (interactive demo MCP client: plan → create test → get/update project description)
- `node scripts/security-check.mjs`
- `scripts/ci.sh` (core local CI; add `--with-docker` to also validate Compose/Docker build)

`.env.example` is a development/demo template with insecure demo credentials; never expose it directly.

---

## 4. Environment variables (complete reference)

All configuration is environment-based. Defaults below reflect the code defaults; Compose files may provide their own explicit defaults/template values.

### 4.1 Server, paths, worker and backups

| Variable | Default | Description |
| --- | --- | --- |
| `NODE_ENV` | unset | `production` enables the production demo-default startup guard and stricter allowlist bootstrap validation. Demo Compose runs with `NODE_ENV=production` + `ALLOW_DEMO_MODE=true`. |
| `PORT` | `8787` | Manager HTTP port inside the container/host process. |
| `DB_PATH` | `./data/manager.sqlite` (container: `/data/manager.sqlite`) | SQLite database file. |
| `ARTIFACTS_DIR` | `./data/artifacts` (container: `/data/artifacts`) | Worker/architect artifact storage (Pi logs, results, reviews, test output, raw Playwright reports). |
| `PUBLIC_DIR` | `./public` (container: `/app/public`) | Built dashboard static assets served by the manager. |
| `TEST_REPO_PATH` | `./data/test-repo` (container: `/data/test-repo`) | Dedicated E2E test repository: initialized from template in local mode, cloned/fetched in remote mode. |
| `TEST_REPO_TEMPLATE_PATH` | `./fixtures/demo-e2e` (container: `/app/fixtures/demo-e2e`) | E2E repository template with Playwright test helpers and default test assets. |
| `TEST_ASSETS_PATH` | `<TEST_REPO_PATH>/test_assets.yaml` | Canonical `test_assets.yaml` location (usually left at default). |
| `WORKSPACE_ROOT` | `./data/workspaces` (container: `/data/workspaces`) | Per-request worker worktrees. |
| `REVIEW_WORKSPACE_ROOT` | `./data/review-workspaces` (container: `/data/review-workspaces`) | Disposable detached architect review worktrees. |
| `PI_SESSION_DIR` | `./data/pi-sessions` (container: `/data/pi-sessions`) | Pi session files for worker/architect sessions. |
| `PLAYWRIGHT_BROWSERS_PATH` | `/ms-playwright` in Docker image | Location of pre-installed Chromium/Playwright browsers. |
| `WORKER_ENABLED` | `true` | Enables the background worker loop (set `false` for API-only operations; startup recovery is skipped when disabled). |
| `WORKER_CONCURRENCY` | `1` | Fixed at 1: exactly one job runs at a time; other values are not supported. |
| `WORKER_POLL_MS` | `300` | Queue polling interval in milliseconds when idle. |
| `MAX_ATTEMPTS` | `3` | Maximum worker attempts for `changes_requested` and retryable worker errors. |
| `SEED_DEMO` | `true` in `.env.example`; `false` in production template | Seeds a demo project/scenarios on an empty DB when true. See project bootstrap section. Ignored if a project already exists. |
| `PI_COMMAND` | `pi` | Pi CLI executable. Normally leave as `pi` in the image; tests use a fake executable override. |
| `BACKUP_DIR` | `<dirname(DB_PATH)>/backups` (`/data/backups` in production) | Destination for backup archives and pre-migration snapshots. |
| `BACKUP_RETENTION` | `7` | Number of timestamped backups retained (pruned only after a successful new backup). |
| `MIGRATION_BACKUP_RETENTION` | `5` | Number of pre-migration SQLite snapshots retained. |

### 4.2 Authentication, security, allowlist and rate limits

| Variable | Default | Description |
| --- | --- | --- |
| `UI_USERNAME` | `admin` | Dashboard/HTTP Basic Auth username. Must not contain `:`. |
| `UI_PASSWORD` | required | Dashboard/`/api/*` Basic Auth password; non-empty required. Demo Compose uses insecure `demo-password`. |
| `UI_PASSWORD_FILE` | empty | Optional file containing the UI password (takes precedence over `UI_PASSWORD`; trailing newline trimmed). |
| `MCP_AUTH_TOKEN` | required | Single MCP bearer token; non-empty required unless `ALLOW_INSECURE_MCP=true` (dev only). |
| `MCP_AUTH_TOKEN_FILE` | empty | Optional file containing the MCP token (precedence over `MCP_AUTH_TOKEN`). |
| `ALLOW_INSECURE_MCP` | `false` | Dev-only escape hatch allowing empty MCP token; rejected by production guard. Never enable in production. |
| `ALLOW_DEMO_MODE` | `false` | Explicit demo opt-in. When `NODE_ENV=production` and false, startup rejects `UI_PASSWORD=demo-password`, `MCP_AUTH_TOKEN=demo-token`, `SEED_DEMO=true`, and `ALLOW_INSECURE_MCP=true`. Demo Compose sets `true`; production must keep `false`. |
| `TEST_ASSET_ALLOWED_HOSTS` | dev demo hosts `demo-app,localhost,127.0.0.1`; empty in production template | Comma-separated exact hosts/IPs and `*.domain` wildcard suffixes (wildcards match subdomains only, not apex). **Bootstrap only:** seeds persisted `settings.allowed_hosts` when absent; after initialization manage hosts in **Settings → Allowed Test Asset Hosts**; env changes never overwrite persisted hosts. Fresh production DB requires a non-empty bootstrap value; existing DB with persisted hosts can start with it empty. |
| `TRUST_PROXY` | `false` | Express `trust proxy` setting: `false`, `true`, hop count (`1`), `loopback`/`linklocal`/`uniquelocal`, or IP/CIDR list. Affects rate-limit client IP detection behind a reverse proxy. Production template uses `loopback`. |
| `RATE_LIMIT_ENABLED` | `true` | Enables in-memory per-minute rate limits (set `false` only for local tests/dev). |
| `RATE_LIMIT_MCP_PER_MINUTE` | `120` | Per-client `/mcp` request limit per minute. |
| `RATE_LIMIT_API_PER_MINUTE` | `300` | Per-client `/api` request limit per minute. |
| `RATE_LIMIT_TEST_ASSETS_WRITES_PER_MINUTE` | `30` | Per-client `PUT /api/test-assets` write limit per minute (in addition to API bucket). |
| `RATE_LIMIT_SETTINGS_WRITES_PER_MINUTE` | `30` | Per-client `POST`/`DELETE /api/settings/allowed-hosts*` write limit per minute (in addition to API bucket). |

### 4.3 Pi worker, architect and tests

| Variable | Default | Description |
| --- | --- | --- |
| `PI_PROVIDER` | `opencode-go` | Pi provider passed via `--provider` to worker and architect. |
| `PI_MODEL` | `deepseek-v4.1-flash` | Pi model passed via `--model` to worker and architect. |
| `PI_PROVIDER_API_KEY` | empty | Provider API key secret; mapped to the provider-specific variable inside the Pi process (e.g. `OPENCODE_API_KEY` for `opencode-go`). Never logged or passed raw under `PI_PROVIDER_API_KEY`. |
| `PI_PROVIDER_API_KEY_FILE` | empty | Optional file containing the provider API key (precedence over `PI_PROVIDER_API_KEY`). |
| `PI_WORKER_TIMEOUT_SECONDS` | `1800` | Worker process timeout (30 minutes); process group is killed on timeout. |
| `PI_ARCHITECT_TIMEOUT_SECONDS` | `1800` | Architect process timeout (30 minutes); non-retryable; process group killed. |
| `ARCHITECT_PROCESS_ATTEMPTS` | `2` | Total architect process attempts within one worker attempt (initial try + retries); does not rerun the worker. |
| `TEST_COMMAND` | `npx playwright test` | Default test command run in request workspace; request `test_command` and project `testCommand` take precedence. |
| `TEST_TIMEOUT_SECONDS` | `600` | Default test command timeout in seconds; project `testTimeoutSeconds` takes precedence. |
| `TEST_ENV_KEYS` | empty | Comma-separated test environment key names (merged with project `testEnvKeys`); only names are logged/stored. |
| `TEST_ENV_FILE` | empty | Optional dotenv-style key/value file resolving configured test env keys not present in process env. |
| `PLAYWRIGHT_JSON_OUTPUT_FILE` | manager-set | Manager sets the absolute output path per run for the Playwright JSON reporter; do not configure manually. |

### 4.4 Git and delivery

| Variable | Default | Description |
| --- | --- | --- |
| `DELIVERY_MODE` | `local` | Global delivery mode: `local` (fast-forward merge approved branch into local base branch) or `remote` (non-force push approved commit to pre-existing remote base branch). No per-project/per-request override. |
| `TEST_REPO_BASE_BRANCH` | `main` | Base/target branch for request worktrees and delivery. |
| `TEST_REPO_REMOTE_URL` | empty | Required in `remote` mode; URL of a pre-existing remote E2E repository with the base branch. Empty/missing remote fails clearly; manager never bootstraps an empty remote. |
| `TEST_REPO_SSH_KEY_PATH` | empty | Optional mounted private SSH key path; builds non-interactive SSH command (`BatchMode=yes`, `IdentitiesOnly=yes`, `StrictHostKeyChecking=yes`). |
| `TEST_REPO_SSH_KNOWN_HOSTS_PATH` | empty | Optional mounted `known_hosts` path used with `TEST_REPO_SSH_KEY_PATH`. |
| `GIT_SSH_COMMAND` | empty | Optional explicit non-interactive SSH command pass-through when `TEST_REPO_SSH_KEY_PATH` is not set. |
| `GIT_AUTHOR_NAME` | `Remote AI Manager` | Git author/committer name for commits, merges and pushes. |
| `GIT_AUTHOR_EMAIL` | `ai-manager@example.local` | Git author/committer email. |

### 4.5 Logging and observability

| Variable | Default | Description |
| --- | --- | --- |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` or `silent`. |
| `LOG_FORMAT` | `json` | `json` (one JSON object per line; structured stdout logs) or `pretty` (local development). No log files are written. |

### 4.6 Compose / deployment variables

These are read by `docker-compose.prod.yml` / `docker-compose.yml` (not by the Node process directly unless passed through):

| Variable | Default | Description |
| --- | --- | --- |
| `MANAGER_IMAGE` | `ghcr.io/festoinc/ainella:latest` | Production image reference; pin `sha-<commit>` or `@sha256:<digest>` for reproducible rollback. |
| `MANAGER_PORT` | `8787` | Host port mapped to container port 8787. |
| `MANAGER_BIND_ADDRESS` | `127.0.0.1` | Host bind address for manager port; normally keep localhost behind a TLS reverse proxy. |
| `MANAGER_PIDS_LIMIT` | `1024` | Container pids limit. |
| `MANAGER_MEMORY_LIMIT` | `2g` | Container memory limit. |
| `MANAGER_CPUS` | `2` | Container CPU limit. |
| `MANAGER_SHM_SIZE` | `1gb` | Shared memory size for headless Chromium. |

Compose also documents optional read-only mounts in comments:
- SSH directory mount (`${SSH_DIR:-/etc/ainella/ssh}:/data/ssh:ro`) with `TEST_REPO_SSH_KEY_PATH` / `TEST_REPO_SSH_KNOWN_HOSTS_PATH`
- Secret files (Docker secrets / mounted files) with `UI_PASSWORD_FILE`, `MCP_AUTH_TOKEN_FILE`, `PI_PROVIDER_API_KEY_FILE`
- Optional host backup bind mount (`HOST_BACKUP_DIR` → `/data/backups`)

### 4.7 Runtime project config (stored in SQLite, not env)

The single project's `config_json` supports:

```json
{
  "defaultBranch": "main",
  "testCommand": "npx playwright test",
  "testTimeoutSeconds": 600,
  "testEnvKeys": []
}
```

- Command precedence: request `test_command` → project `testCommand` → global `TEST_COMMAND`.
- Timeout precedence: project `testTimeoutSeconds` → global `TEST_TIMEOUT_SECONDS`.
- Test env keys merge project `testEnvKeys` with global `TEST_ENV_KEYS`; values resolve from container/process env or `TEST_ENV_FILE` (never store secret values here). Provider/manager secrets are excluded from test subprocess env.

---

## 5. Post-installation checklist

1. Health endpoint returns `ok`; `/healthz` is public, everything else requires auth.
2. Dashboard accessible with strong `UI_USERNAME`/`UI_PASSWORD`; MCP accessible with strong bearer token.
3. Pi provider key configured and worker enabled; test with `how_to_use_this_app` then a managerial scenario request (e.g. “do a positive and negative login flow”).
4. Test Assets configured with real target URL(s) and runtime credentials; Settings allowed hosts contains required exact/wildcard entries and no obsolete demo hosts.
5. Project context saved/read via `update_project_description` / `get_project_description`.
6. HTTPS reverse proxy configured; `TRUST_PROXY` set; SSE buffering disabled for `/api/stream`.
7. Backup command tested and an off-host encrypted backup scheduled; restore dry-run verified.
8. If `DELIVERY_MODE=remote`: remote E2E repo/base branch exists, SSH key/known_hosts mounted read-only with safe permissions, and test delivery verified.
9. CI/GHCR image pull works anonymously; [Security Review](SECURITY_REVIEW.md) and [Launch Checklist](LAUNCH_CHECKLIST.md) reviewed.
