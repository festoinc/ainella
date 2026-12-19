# Remote AI Manager — Phase 13 (Project Description Lifecycle)

A remote AI manager for E2E test work:

- remote **MCP** endpoint for submitting work and directly managing scenarios
- **SQLite** queue and state machine
- real **Pi CLI worker** (`pi --mode json`) with structured `result.json` validation
- fresh-session **Pi architect reviewer** (`pi --mode json`) running in a disposable detached worktree at the worker commit
- strict `review.json` validation with automatic worker retries for `changes_requested`, immediate terminal `rejected`, and bounded architect process retries
- isolated **E2E test repository worktrees** on branches `ai/<request-id>` (no application source code in the worker or review workspaces)
- **Git delivery modes** (global env `DELIVERY_MODE=local|remote`): local fast-forward merge of approved branches into local `main`, or non-force push of the approved commit to a pre-existing remote repository's `main` over non-interactive SSH
- **Delivery metadata and UI**: mode, target branch, sanitized remote, delivered SHA, status/error and timestamp are persisted, exposed via API and shown read-only on request details
- Playwright + Chromium installed in the manager image
- **Authoritative test execution**: manager-run test command with restricted per-project test environment, Playwright JSON reporter parsing, raw report artifacts and per-test result persistence
- **Scenario link validation and replacement**: invalid scenario→test links retry the worker with available parsed test titles; returned links replace all links for mentioned scenarios while leaving other scenarios untouched
- **Planning modes**: `tdd` uses explicit MCP-supplied documentation objects (`title`, `content`, optional `source`); `direct_testing` investigates the specific requested flow through Playwright across all configured UI/API test assets and may create/update/delete application data using configured test credentials
- **Scenario updates and deletes**: `plan_scenario` accepts optional `scenario_ids` for in-place updates (preserving IDs, no duplicates); `delete_scenarios` removes scenarios and cascades `scenario_tests` links without touching test repo files
- **Latest-only project description lifecycle (Phase 13)**: read it with `get_project_description` and update/replace it through worker + architect review with `update_project_description`; structured content, markdown and update timestamp live directly on the project with no description version history or versions table, and `how_to_use_this_app` encourages recording important discoveries from planning/testing/review
- editable **Test Assets** page writing `test_assets.yaml` (multiple UI/API assets with per-asset credentials), protected by authenticated UI access
- **Settings** tab (**Allowed Test Asset Hosts**) managing the persisted SQLite test-asset host allowlist at runtime (exact hosts/IPs + `*.domain` wildcards, usage display, in-use deletion protection, Basic Auth, structured errors, rate limit, audit logs, SSE refresh, immediate enforcement without restart)
- **Security & isolation**: HTTP Basic Auth on dashboard/static/`/api/*` (public `/healthz`, bearer-only `/mcp`), constant-time credential checks, required MCP bearer token (with explicit dev-only insecure flag), `_FILE` secret injection, secret redaction, test-asset URL host allowlist/SSRF checks, and hardened read-only non-root container runtime
- **Production MCP & API (Phase 8)**:
  - standardized structured errors (`{ error: { code, message, details? } }`) across HTTP API and MCP tool errors, with validation hardening for malformed/oversized JSON, query/path params, IDs and payload bounds; `/mcp` transport JSON-RPC errors remain JSON-RPC
  - optional MCP `idempotency_key` on `plan_scenario`, `create_test`, `fix_tests`, `update_project_description` (atomic replay/conflict, no duplicate jobs/events, persisted with request and preserved across recovery)
  - cursor pagination (`limit` + opaque `cursor`, max 100) for MCP `list_requests`/`list_scenarios` (default 20) and HTTP `/api/scenarios`, `/api/requests`, `/api/test-runs`, `/api/artifacts` (default 50), preserving existing array keys and adding `next_cursor`/`has_more`
  - configurable single-instance in-memory per-minute rate limits for `/mcp` (120), `/api` (300) and Test Assets writes (30), keyed by authenticated principal/token hash + client IP with `TRUST_PROXY` support; 429 + `Retry-After` + structured `RATE_LIMITED` (MCP JSON-RPC `-32029`); `/healthz` exempt and disableable for tests/dev
  - structured stdout logging (`LOG_LEVEL`/`LOG_FORMAT`, redacted secrets/credentials, `X-Request-Id` correlation, HTTP access logs, MCP tool-call logs, worker/architect/delivery/recovery lifecycle logs), enhanced public `/healthz` and authenticated `GET /api/status`
  - startup crash/restart recovery for orphaned `running`/`reviewing` requests (requeue within attempt budget or fail cleanly with `recovery_failed` preserving evidence/idempotency) and graceful shutdown requeue (`requeued_for_shutdown`, attempt preserved, explicit cancel stays cancelled)
- read-only dashboard for scenarios, requests, test runs, reviews and artifacts, built with React, Tailwind CSS and shadcn/ui
- **Production UI & Operations (Phase 9)**:
  - authenticated read-only artifact content previews (`GET /api/artifacts/:id/content`) with strict realpath confinement under `ARTIFACTS_DIR`, 1 MiB cap/truncation metadata, binary rejection, UTF-8 handling, no-store caching and redaction of manager secrets + Test Assets credentials; shared artifact viewer sheet (line numbers, wrap, in-content search, JSON pretty toggle, copy, refresh, error/truncation states) opened from Request/Scenario sheets, Overview and the new **Artifacts** page
  - authenticated in-process live updates over `GET /api/stream` (SSE-style refresh hints only, heartbeats, clean shutdown) consumed by a shared `fetch`/`ReadableStream` client with exponential reconnect backoff, visibility pause/resume, connection indicator, manual Refresh and ~12s polling fallback; Test Assets saves invalidate live views
  - server-side search/filter + cursor “Load more” for Scenarios, Requests, Test runs and Artifacts, with validated query params, additive filters, preserved pagination contracts and URL-synced view/filters/search (`history` + `popstate`)
  - new **Operations** page (overall health/uptime/DB/live state, worker/active request, queue counts by status, oldest queued age, recovery summary, delivery/provider/model/rate-limit configuration without secrets or host paths) and a compact Overview health strip; queue counts link to filtered Requests
- **Production deployment & launch (Phase 11)**:
  - GitHub Actions CI/CD (`.github/workflows/ci.yml`): Node 24 verification (typecheck, tests, builds, advisory `npm audit --omit=dev --audit-level=high`, security check) on PRs/pushes, hardened image build, GHCR publish (`ghcr.io/festoinc/ainella`) on `main`/`v*`/`workflow_dispatch`, and serialized GHCR retention cleanup (`scripts/ghcr-cleanup.mjs`) keeping only the current/latest package version
  - production `docker-compose.prod.yml` (manager only, hardened runtime, no demo seeding/demo secrets, required real secrets via env/`_FILE`, explicit allowlist) + `.env.production.example`; demo `docker-compose.yml` explicitly opts into `ALLOW_DEMO_MODE=true`
  - production demo-default startup guard (`ALLOW_DEMO_MODE` default false) rejecting demo credentials/seeding/`ALLOW_INSECURE_MCP` under `NODE_ENV=production` with safe diagnostics
  - tested online backup/restore CLI (`src/backupCli.ts`, compiled into the image) with consistent SQLite snapshot, artifacts, test-repo (`test_assets.yaml`), manifest hashes/checksum, retention default 7, dry-run/lock check/safety snapshot/restore verification
  - explicit schema versioning (`PRAGMA user_version`, current version 8 with latest-only project description lifecycle + generic `settings` key-value table), forward-only transactional migrations with automatic pre-migration SQLite snapshots (bounded retention default 5) and safe failure/rollback behavior
  - deterministic Phase 11 load/failure tests (`tests/phase11.test.ts`) plus optional dependency-free `scripts/load-smoke.mjs` CLI and `scripts/ci.sh`
  - `docs/SECURITY_REVIEW.md`, `docs/PRODUCTION_DEPLOYMENT.md`, `docs/LAUNCH_CHECKLIST.md`, and `scripts/security-check.mjs` automated secret/hardening checks
- separate `demo-app` Docker Compose service for the Notes API fixture

## Quick start

### Docker

```bash
PI_PROVIDER_API_KEY=<your-key> docker compose up --build
```

The compose stack starts two services:

- `manager` — dashboard, MCP endpoint, Pi worker/architect, Playwright and `/data` volume
- `demo-app` — the Notes API fixture at `http://demo-app:3100` (internal compose network only; not published)

Then open (the browser will show its native HTTP Basic Auth prompt):

- Dashboard: <http://localhost:8787/ui> (demo default user `admin`, password `demo-password`)
- Test Assets editor: <http://localhost:8787/ui> → **Test Assets**
- MCP endpoint: `http://localhost:8787/mcp` (Bearer token, demo default `demo-token`)
- Health check: <http://localhost:8787/healthz> (public, no auth)

The Compose demo defaults (`UI_PASSWORD=demo-password`, `MCP_AUTH_TOKEN=demo-token`, demo allowlist hosts) are **INSECURE and demo-only**. Replace them in production via environment variables or mounted secret files (`UI_PASSWORD_FILE`, `MCP_AUTH_TOKEN_FILE`, `PI_PROVIDER_API_KEY_FILE`). The manager UI/API is HTTP Basic Auth and must be placed behind HTTPS/TLS termination (reverse proxy) in production. To avoid port conflicts use `MANAGER_PORT=8788 docker compose up --build`.

### Local development

```bash
npm install
npm --prefix fixtures/demo-e2e install
npm run dev
```

Or run the built app:

```bash
npm run build
npm run start:prod
```

Copy `.env.example` to `.env` and set `UI_PASSWORD`, `MCP_AUTH_TOKEN` (or their `_FILE` variants), `PI_PROVIDER_API_KEY` and `TEST_ASSET_ALLOWED_HOSTS` as needed. `UI_PASSWORD` and a non-empty `MCP_AUTH_TOKEN` (unless `ALLOW_INSECURE_MCP=true` for local development only) are required at startup. Automated tests use a deterministic fake Pi executable and never call a real provider or SSH/network service.

## Configuration

Configuration is environment-based. Worker and architect share the same provider/model/API key settings:

| Variable | Default | Purpose |
| --- | --- | --- |
| `UI_USERNAME` | `admin` | Dashboard Basic Auth username |
| `UI_PASSWORD` | required (no default from `loadConfig`; Compose demo uses `demo-password`) | Dashboard/API Basic Auth password; required non-empty |
| `UI_PASSWORD_FILE` | empty | Optional file containing the UI password (takes precedence over `UI_PASSWORD`; trailing newline trimmed) |
| `MCP_AUTH_TOKEN` | required (no default from `loadConfig`; Compose demo uses `demo-token`) | Single MCP bearer token; non-empty required unless dev opt-out |
| `MCP_AUTH_TOKEN_FILE` | empty | Optional file containing the MCP bearer token (precedence over `MCP_AUTH_TOKEN`) |
| `ALLOW_INSECURE_MCP` | `false` | Dev-only explicit escape hatch allowing an empty MCP token; never enable in production |
| `ALLOW_DEMO_MODE` | `false` | Explicit demo-only opt-in; when `NODE_ENV=production` and false, startup rejects demo credentials (`demo-password`/`demo-token`), `SEED_DEMO=true` and `ALLOW_INSECURE_MCP=true`. Demo Compose sets true; production template false |
| `BACKUP_DIR` | `<dirname(DB_PATH)>/backups` (`/data/backups`) | Backup output directory and pre-migration snapshot directory |
| `BACKUP_RETENTION` | `7` | Number of timestamped backups kept in `BACKUP_DIR` (pruned only after a successful new backup) |
| `MIGRATION_BACKUP_RETENTION` | `5` | Number of `pre-migration-v*-to-v*` SQLite snapshots retained before schema upgrades |
| `TEST_ASSET_ALLOWED_HOSTS` | demo hosts in dev; required for fresh production DB | Comma-separated exact hosts/IPs plus `*.domain` subdomain wildcard suffixes. Bootstraps the persisted `settings.allowed_hosts` row only when absent; after initialization the Settings tab is authoritative and env changes do not overwrite it. Existing DB with persisted hosts may start with empty env |
| `PI_PROVIDER` | `opencode-go` | Pi provider passed via `--provider` to worker and architect |
| `PI_MODEL` | `deepseek-v4.1-flash` | Pi model passed via `--model` to worker and architect |
| `PI_PROVIDER_API_KEY` | empty | Secret mapped to the provider env var (`OPENCODE_API_KEY` for `opencode-go`); never logged or passed as `PI_PROVIDER_API_KEY` |
| `PI_PROVIDER_API_KEY_FILE` | empty | Optional file containing the provider API key (precedence over `PI_PROVIDER_API_KEY`) |
| `PI_WORKER_TIMEOUT_SECONDS` | `1800` | Worker timeout (30 minutes); process group is killed on timeout |
| `PI_ARCHITECT_TIMEOUT_SECONDS` | `1800` | Architect process timeout (30 minutes); non-retryable, process group is killed |
| `ARCHITECT_PROCESS_ATTEMPTS` | `2` | Total architect process attempts per worker attempt (first try + retries); does not rerun the worker |
| `PI_SESSION_DIR` | `/data/pi-sessions` | Pi session storage |
| `TEST_COMMAND` | `npx playwright test` | Default test command run in the request workspace (request `test_command` and project `testCommand` take precedence) |
| `TEST_TIMEOUT_SECONDS` | `600` | Default test command timeout (project `testTimeoutSeconds` takes precedence) |
| `TEST_ENV_KEYS` | empty | Comma-separated test env key names merged with project `testEnvKeys`; only names are logged/stored |
| `TEST_ENV_FILE` | empty | Optional dotenv-style key/value file used to resolve configured test env keys not present in process env |
| `PLAYWRIGHT_JSON_OUTPUT_FILE` | manager-set | Per-run absolute path set by the manager for the fixture Playwright JSON reporter; do not configure manually |
| `TEST_REPO_PATH` | `/data/test-repo` | Dedicated E2E test repository (local mode initializes from template; remote mode clones/syncs the pre-existing remote) |
| `TEST_REPO_TEMPLATE_PATH` | `/app/fixtures/demo-e2e` | E2E test repository template (local mode init plus shared `node_modules`/default assets) |
| `DELIVERY_MODE` | `local` | Global delivery mode: `local` or `remote` (no per-project/per-request override) |
| `TEST_REPO_BASE_BRANCH` | `main` | Target/base branch for request worktrees and delivery (local merge or remote push) |
| `TEST_REPO_REMOTE_URL` | empty | Required in `remote` mode; URL of the **pre-existing** remote E2E repository with the base branch |
| `TEST_REPO_SSH_KEY_PATH` | empty | Optional mounted private SSH key path; builds a non-interactive `GIT_SSH_COMMAND` with `BatchMode=yes`, `IdentitiesOnly=yes` and `StrictHostKeyChecking=yes` |
| `TEST_REPO_SSH_KNOWN_HOSTS_PATH` | empty | Optional mounted `known_hosts` path used with `TEST_REPO_SSH_KEY_PATH` (or `known_hosts` next to the key when present) |
| `GIT_SSH_COMMAND` | empty | Optional explicit non-interactive SSH command pass-through when `TEST_REPO_SSH_KEY_PATH` is not set |
| `GIT_AUTHOR_NAME` | `Remote AI Manager` | Git author/committer name for worker commits, merges and pushes |
| `GIT_AUTHOR_EMAIL` | `ai-manager@example.local` | Git author/committer email |
| `WORKSPACE_ROOT` | `/data/workspaces` | Per-request worker worktrees |
| `REVIEW_WORKSPACE_ROOT` | `/data/review-workspaces` | Per-attempt disposable architect review worktrees |
| `MAX_ATTEMPTS` | `3` | Maximum worker attempts for `changes_requested` / generic worker errors |
| `WORKER_CONCURRENCY` | `1` | Worker concurrency is fixed at one job at a time |
| `PLAYWRIGHT_BROWSERS_PATH` | `/ms-playwright` | Chromium install location in the image |
| `LOG_LEVEL` | `info` | Structured log level: `debug`, `info`, `warn`, `error` or `silent` |
| `LOG_FORMAT` | `json` | Structured log output: `json` (one JSON object per line) or `pretty` (local development); logs go to stdout only |
| `TRUST_PROXY` | `false` | Express `trust proxy` setting (`false`, `true`, hop count such as `1`, `loopback`/`linklocal`/`uniquelocal`, or IP/CIDR list); affects rate-limit client IP resolution |
| `RATE_LIMIT_ENABLED` | `true` | Enable in-memory per-minute rate limits (set `false` only for local tests/dev) |
| `RATE_LIMIT_MCP_PER_MINUTE` | `120` | Per-client `/mcp` request limit per minute (positive integer) |
| `RATE_LIMIT_API_PER_MINUTE` | `300` | Per-client `/api` request limit per minute (positive integer) |
| `RATE_LIMIT_TEST_ASSETS_WRITES_PER_MINUTE` | `30` | Per-client `PUT /api/test-assets` write limit per minute (positive integer; applied in addition to the API bucket) |
| `RATE_LIMIT_SETTINGS_WRITES_PER_MINUTE` | `30` | Per-client `POST`/`DELETE /api/settings/allowed-hosts*` write limit per minute (positive integer; applied in addition to the API bucket) |

`AGENT_RUNNER`, `MOCK_DELAY_MS` and legacy mock/auto-approve runners have been removed. Pi is the only runtime worker and architect.

### Secrets, authentication and deployment notes

- **Secret file precedence:** for `PI_PROVIDER_API_KEY`, `MCP_AUTH_TOKEN` and `UI_PASSWORD`, if the corresponding `*_FILE` variable is set (non-empty path) its contents are used and trailing CR/LF is trimmed; otherwise the plain env value is used. Unreadable or empty configured secret files fail startup/validation with a clear error that never includes the secret content. Never commit `.env` or bake secrets into images.
- **Docker secrets / mounted files example:** mount files read-only (for example `./secrets/ui_password:/run/secrets/ui_password:ro`, `./secrets/mcp_auth_token:/run/secrets/mcp_auth_token:ro`, `./secrets/provider_api_key:/run/secrets/provider_api_key:ro`) and set `UI_PASSWORD_FILE=/run/secrets/ui_password`, `MCP_AUTH_TOKEN_FILE=/run/secrets/mcp_auth_token`, `PI_PROVIDER_API_KEY_FILE=/run/secrets/provider_api_key`. Ensure files are readable by container user `node` (uid 1000), e.g. root:node mode 0640 or uid 1000 mode 0600; secret files are never copied into the image.
- **Dashboard/API auth:** HTTP Basic Auth is enforced for `/`, `/ui`, static assets and all `/api/*` routes using `UI_USERNAME`/`UI_PASSWORD` and constant-time credential comparison; missing/invalid credentials return `401` with `WWW-Authenticate: Basic realm="Remote AI Manager"`. `/healthz` stays public. `/mcp` is exempt from Basic Auth and uses its own bearer token (constant-time compare, `401` with `WWW-Authenticate: Bearer`, single token only).
- **TLS / reverse proxy:** Basic Auth and MCP bearer tokens are sent in headers, so terminate HTTPS/TLS in front of the manager (reverse proxy or ingress) in production. Do not publish the manager port directly to untrusted networks over plain HTTP.
- **SSH key mode:** for `DELIVERY_MODE=remote`, mount keys read-only (never bake keys into the image or commit them). A dedicated key with mode `600` (owned by uid 1000) or `root:node` mode `640` readable by the container user is recommended; `known_hosts` is typically `644`. `TEST_REPO_SSH_KEY_PATH` builds a non-interactive `StrictHostKeyChecking=yes` SSH command.
- **Change demo defaults:** Compose demo defaults (`demo-token`, `demo-password`) and the demo test-asset credentials are public/insecure; always replace them before exposing the stack.
- **Manager secrets are redacted** from startup logs, errors, events, artifacts, test output/reports, database request records and API responses; resolved provider/MCP/UI secrets and their `_FILE` pointers are not passed to test subprocesses, and only the mapped provider key is passed to Pi.

### Container hardening and isolation boundary

- The manager runtime image runs as non-root `node`, contains only built server output, `public/`, the E2E test-repo template and Playwright/Chromium — **no application source** (`fixtures/demo-app` is never copied) and **no baked secrets**.
- Compose applies `cap_drop: ["ALL"]`, `security_opt: ["no-new-privileges:true"]`, `read_only: true`, `pids_limit` (default 1024), memory/CPU limits (defaults 2g / 2 CPUs), `shm_size` (default 1gb for headless Chromium), and tmpfs mounts at `/tmp` and `/home/node` (mode 1777 so non-root `node` can write Pi/cache state). Persistent writable state is limited to the `/data` volume (`/data/manager.sqlite`, `/data/artifacts`, `/data/test-repo`, `/data/workspaces`, `/data/review-workspaces`, `/data/pi-sessions`). If you customize runtime paths/caches ensure they live under `/data` or a tmpfs.
- Only the manager port (`8787`/`MANAGER_PORT`) is published; `demo-app` uses internal `expose` only. No Docker socket is mounted and only `/data` plus optional read-only SSH/secret files are mounted (no host application source).
- Pi retains its YOLO permissions/tools inside the container; isolation is provided by the container boundary and the dedicated test-only workspace. Standard container networking is used (no egress firewall/proxy in this phase).
- Keep the read-only SQLite UI connection (`PRAGMA query_only=ON`) separate from write logic.

### Test asset URL allowlist / SSRF protection

- The effective test-asset host allowlist is stored in SQLite (`settings` key `allowed_hosts`, a JSON array of canonical entries in deterministic insertion order: seeded env order, then append order; duplicates removed). `TEST_ASSET_ALLOWED_HOSTS` only seeds a brand-new database when the setting is absent; after first initialization the persisted setting is authoritative and changing/removing env entries never overwrites it. In non-production `NODE_ENV!=production`, an unset/empty bootstrap env falls back to `demo-app,localhost,127.0.0.1` (`source=default`); a fresh production DB with no persisted setting requires a non-empty bootstrap env and fails startup clearly otherwise; an existing DB with persisted hosts starts with empty env. Malformed persisted values fail startup/requests clearly rather than silently bypassing the allowlist.
- Canonical entries are exact hosts/IPs (for example `demo-app`, `localhost`, `127.0.0.1`) and subdomain wildcard suffix entries in canonical `*.example.com` form (legacy `.example.com` is normalized to `*.example.com`). A wildcard matches subdomains only (`api.example.com`, `a.b.example.com`), not the apex; add the apex explicitly if needed. Settings entries are trimmed/lowercased/deduplicated; loopback is allowed only when explicitly listed; link-local/metadata/unspecified/multicast IP literals are always blocked and rejected by the Settings add API.
- If you set/seed a custom allowlist, make sure the canonical `test_assets.yaml` (or your custom `TEST_REPO_TEMPLATE_PATH`) is compatible: the default demo template contains `demo-app` assets and will fail startup validation unless `demo-app` is allowed or the canonical assets/template are replaced.
- Test asset URLs are validated on API save (`PUT /api/test-assets`), canonical read/startup (`test_assets.yaml`), Settings usage checks, and workspace copy/validation before worker/architect runs, all reading the live persisted allowlist immediately without restart. Rules: `http`/`https` only; embedded credentials/userinfo (including `user:pass@` or `@`) are rejected; hostname/IP must match the allowlist; literal link-local (`169.254.0.0/16`, `fe80::/10`), cloud metadata (`169.254.169.254`, `fd00:ec2::254`), unspecified (`0.0.0.0/::`), multicast and reserved/broadcast addresses are always blocked; loopback (`127.0.0.1`/`::1`, `localhost` when allowlisted) is allowed only when explicitly allowlisted. Resolved DNS names are additionally checked where resolution is feasible (API save) and rejected if they resolve to always-blocked or non-allowlisted loopback addresses; private Docker/network addresses remain allowed when explicitly allowlisted.
- Validation errors identify the asset id/host and never echo credential values. Direct_Testing mutations remain allowed; Phase 7 constrains destinations/URL safety only.

## Settings tab & UI-managed allowed hosts (Phase 12)

- New authenticated **Settings** nav tab (`?view=settings`, responsive mobile nav) with an **Allowed Test Asset Hosts** section. It lists canonical hosts with **Exact**/**Wildcard** badges, usage (`In use`/`Unused`) and the canonical `test_assets.yaml` asset IDs that reference each entry, supports adding exact hosts/IPs or `*.domain` wildcard entries and deleting unused hosts, and shows loading/saving/error/success/empty states. Hosts still used by a canonical test asset URL have deletion disabled in the UI and return `409 CONFLICT` with `{ host, assetIds }` from the API (prevents breaking next-startup validation); update `test_assets.yaml` first. Wildcard help text explains `*.therevpal.com` matches subdomains such as `demo-stable.therevpal.com` but not apex `therevpal.com` (add apex separately).
- Persistence: schema migration v7 adds generic `settings(key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL)`. `allowed_hosts` stores a JSON array of canonical hosts in deterministic insertion order (seeded env order; adds append; deletes remove; duplicates normalized away). Initialization seeds from `TEST_ASSET_ALLOWED_HOSTS` (or non-production demo default) only when absent and records origin metadata (`env`/`default`); after initialization persisted settings are authoritative. Fresh production DBs still require non-empty bootstrap env; existing DBs with persisted hosts can start with empty env. Malformed persisted values fail clearly.
- API (existing dashboard Basic Auth, structured `{ error: { code, message, details? } }` envelopes):
  - `GET /api/settings/allowed-hosts` → `{ allowedHosts: string[], usage: Array<{ host: string, assetIds: string[] }>, source: 'settings' | 'env' | 'default' }`.
  - `POST /api/settings/allowed-hosts` body `{ host }` → canonicalizes (case/trailing dot/legacy `.domain`), rejects empty/invalid/always-blocked IP entries with `VALIDATION_ERROR` and duplicates with `CONFLICT`, persists and returns the updated response.
  - `DELETE /api/settings/allowed-hosts/:host` with URL-encoded canonical host (e.g. `%2A.therevpal.com`) → unknown `NOT_FOUND`, in-use `CONFLICT` with details `{ host, assetIds }`, otherwise persists and returns updated response.
  - Writes use the dedicated `RATE_LIMIT_SETTINGS_WRITES_PER_MINUTE` bucket (default 30, additionally on top of the API bucket), emit structured audit logs (`event: settings_audit`, canonical host, action, principal, no secrets), and broadcast an SSE `settings` refresh hint.
- Effective enforcement is live: runtime seeds/validates after DB open/migrations before `ensureTestRepo` and wires a persisted provider read by Test Assets `GET`/`PUT` validation, startup canonical asset validation and worker/architect workspace preparation (`prepareWorkspace`, `prepareReviewWorkspace`, `ensureTestRepo`, `copyTestAssetsIntoWorkspace`) so UI changes apply to subsequent saves/workspace prep without restart. `tests/phase12.test.ts` covers persistence/restart, seed vs persisted authority, canonicalization/blocked IPs, in-use conflicts, dynamic enforcement, API auth/errors/rate-limit/SSE/audit redaction, v6→v7 migration with pre-migration snapshot/data preservation, malformed settings, production bootstrap behavior, UI wiring and regressions.

## Project description lifecycle (Phase 13)

- The main project description is a single latest-only document stored on the project (`description_md`, structured `description_content`, `description_updated_at`, `updated_at`); there is no version history table or previous-version storage.
- `get_project_description` is a read-only MCP tool (no arguments) for the manager's single authenticated project (`getFirstProject`): it returns the current description markdown/content/timestamps without creating a request, event, token charge or other side effect, works for both seeded/default and MCP-updated descriptions, exposes no secrets and returns a structured `NOT_FOUND` error if no project exists.
- `update_project_description` accepts required plain-language `raw_input` (plus optional `idempotency_key`) and queues a worker job that structures the notes into `{ content, markdown }`, followed by an independent architect fidelity review. Only an approved request replaces the current project description; the request lifecycle, structured errors/validation, idempotent replay/conflict and latest-only semantics are unchanged. Approval records `applied.descriptionUpdated: true` and updates `description_updated_at`/`updated_at`.
- Important discoveries and main description guidance: the static `how_to_use_this_app` guidance (and this README/usage docs) explicitly encourages managers to save important things discovered during planning, testing or review — Important business rules, terminology, constraints, acceptance criteria, domain knowledge, conventions and discovered behavior — into the main project description via `update_project_description` so future work has durable context. Important discoveries should be recorded whenever planning, testing or review uncovers them. The guide mentions reading the current description with `get_project_description` before updating, that updates replace the single latest-only description (no versions/history), and that notes must be plain-language managerial input (no selectors, routes, test code, technical implementation details or credentials/secrets).
- UI/API consistency: Overview continues to show the latest description and reflects approved updates; the Requests page and `kindLabel` use `update_project_description` (“Update project description”), with a legacy label fallback for any pre-v8 cached/historical kind; `list_requests` / `GET /api/requests` validate/filter the new kind.
- Schema migration v8 rewrites existing `requests.kind = 'save_project_description'` rows and their idempotency tool metadata to `update_project_description` (collision-safe for uniqueness) while preserving historical request/result/review/artifact data; pre-migration snapshots, versioning and rollback behavior are unchanged. Fresh databases and seeds use only current request kinds, and the old `save_project_description` MCP tool is absent.

## Production MCP & API (Phase 8)

### Structured errors and validation

- HTTP `/api/*` errors and MCP tool errors use `{ "error": { "code": "...", "message": "...", "details": { ... } } }`. Stable codes and statuses: `VALIDATION_ERROR` 400, `UNAUTHORIZED` 401, `NOT_FOUND` 404, `METHOD_NOT_ALLOWED` 405, `CONFLICT`/`IDEMPOTENCY_CONFLICT`/`INVALID_STATE` 409, `PAYLOAD_TOO_LARGE` 413, `RATE_LIMITED` 429, `INTERNAL_ERROR` 500, `SERVICE_UNAVAILABLE` 503.
- MCP tool errors use the same envelope inside `isError: true` tool results. Transport-level `/mcp` errors remain JSON-RPC (auth `-32001`, method not allowed `-32000`, internal `-32603`, rate limit `-32029` with `data.code = "RATE_LIMITED"` and `Retry-After`).
- Malformed JSON bodies map to `VALIDATION_ERROR`; bodies over the 2 MB JSON limit map to `PAYLOAD_TOO_LARGE`. Query parameters (enums, `limit` 1..100, non-empty `cursor`), path IDs (non-empty, max 200 chars), job string/array bounds and Test Assets limits (max 100 assets, bounded credential entries/values) are validated with structured errors. Error messages/details redact resolved secrets and test asset credentials.
- The dashboard API client (`web/src/lib/api.ts`) parses the new error envelope (and remains compatible with legacy string errors) and surfaces `error.message` in existing UI components.

### Idempotency

- The four job-creating MCP tools accept optional `idempotency_key` (string, trimmed non-empty, 1–200 chars): `plan_scenario`, `create_test`, `fix_tests`, `update_project_description`. `delete_scenarios` is unchanged.
- Keys are scoped per project + tool/kind and stored with the request (`idempotency_key`, `idempotency_tool`, `idempotency_hash`), with a partial unique index for non-null keys and no TTL. Canonical argument fingerprints use stable deep-sorted JSON + SHA-256 (excluding `idempotency_key`).
- Same key + same canonical arguments replays the existing request (`same request_id`, current `status`, `idempotent_replay: true`) without creating another request/event or waking work. Same key + different arguments returns `IDEMPOTENCY_CONFLICT` (HTTP/system status 409 in the envelope; MCP tool error) with `details.request_id` of the existing request. Idempotency columns are preserved by retries, recovery and shutdown requeue.

### Cursor pagination

- MCP `list_requests` and `list_scenarios` accept `limit` (default 20, max 100) and opaque `cursor`, returning the existing `requests`/`scenarios` array plus `next_cursor` (`null` at end) and `has_more`.
- HTTP `GET /api/scenarios`, `/api/requests`, `/api/test-runs` and `/api/artifacts` accept `limit` (default 50, max 100) and `cursor`, preserving existing top-level array keys plus `next_cursor`/`has_more`. Existing filters combine with cursors.
- Ordering is deterministic: scenarios by `created_at ASC, id ASC`; requests/runs/artifacts newest-first with `rowid` tie-breaker. Invalid limits/cursors and cross-endpoint cursors return `VALIDATION_ERROR`; cursors are opaque base64url tokens scoped to their endpoint.

### Rate limits

- In-memory single-instance per-minute fixed-window buckets: `/mcp` (`RATE_LIMIT_MCP_PER_MINUTE`), `/api` (`RATE_LIMIT_API_PER_MINUTE`), and Test Assets writes (`RATE_LIMIT_TEST_ASSETS_WRITES_PER_MINUTE`, on `PUT /api/test-assets` in addition to the API bucket). `/healthz` is exempt.
- Identity is authenticated principal/token hash + client IP (`req.ip`, honoring `TRUST_PROXY`); raw tokens are never logged or stored in limiter keys. Auth runs before rate limiting, so unauthenticated requests still receive auth errors.
- Exceeded limits return `429`, `Retry-After` seconds and rate-limit headers; `/api` returns the structured `RATE_LIMITED` envelope and `/mcp` returns JSON-RPC `-32029` with `data.code = "RATE_LIMITED"`. No job work is performed. Stale buckets are pruned by an `unref`'d timer that is disposed on runtime stop. Set `RATE_LIMIT_ENABLED=false` to disable for tests/dev. Because the limiter is in-memory, limits apply per manager process/instance only (not shared across replicas).

### Observability, health and status

- Logs are structured JSON lines to stdout (`LOG_FORMAT=json`, default) or human-readable (`LOG_FORMAT=pretty`), controlled by `LOG_LEVEL` (`silent` disables). No log files are written, keeping the read-only container rootfs compatible.
- Logs include `X-Request-Id` correlation (safe incoming IDs 1–128 chars `[A-Za-z0-9._-]` are reused, otherwise a UUID is generated and returned in the response header), one HTTP access log per request (method, path without query, status, durationMs, principal category), MCP tool-call logs (tool, durationMs, outcome/errorCode, request_id), and worker/architect/delivery/retry/cancel/recovery/shutdown lifecycle logs. Resolved manager secrets, test asset credentials and sensitive context keys are redacted; raw bodies/docs/tokens are never logged.
- `GET /healthz` (public, no auth) keeps existing fields (`status`, `agent_runner`, `provider`, `model`, `delivery_mode`, `worker_enabled`, `time`) and adds `database.status`, safe worker state and queue counts (`queued`/`running`/`reviewing`), with no secrets or paths; returns 503 on DB failure.
- `GET /api/status` (Basic Auth) returns uptime, DB check, worker enabled/started/active state (`activeRequestId`, `activeStage`, `activeAttempt`, recovery summary), queue counts by status, oldest queued age/createdAt, delivery mode/provider/model, rate-limit config summary and logging config — no request payloads or credentials. No Prometheus `/metrics` endpoint exists in Phase 8.

### Crash/restart recovery and graceful shutdown

- When the worker starts (`WORKER_ENABLED=true`), it runs recovery before claiming queued work: orphaned `running`/`reviewing` requests from a previous process are requeued if `attempt < max_attempts` (attempt incremented, transient fields cleared, `recovery_requeued` event, all result/review/branch/workspace/commit/delivery/idempotency/artifact/review-history evidence preserved) or marked `failed` with a clear recovery error and `recovery_failed` event when attempts are exhausted (finished_at set, all evidence preserved). Recovery is idempotent; queued/terminal/cancelled requests are untouched. The latest recovery summary is exposed on `/api/status` and worker status. With `WORKER_ENABLED=false`, startup recovery does not run.
- On `SIGTERM`/`SIGINT` or `runtime.stop()`, the worker stops claiming new work, aborts the active worker/architect with reason `shutdown`, kills its process group, and waits for the loop to unwind. An active non-terminal request that was not explicitly cancelled is requeued to `queued` with event `requeued_for_shutdown`, preserving its attempt and all evidence (not marked failed); explicit `cancel_request` remains `cancelled`. The next worker start claims the queued request. Runtime stop disposes the limiter and closes DB connections only after the worker stops.

## Production UI & Operations (Phase 9)

### Artifact content API and viewer

- `GET /api/artifacts/:id/content` (dashboard HTTP Basic Auth, same `/api` rate-limit bucket) returns `{ artifact, content, truncated, totalBytes, bytesRead, isJson }` with `Cache-Control: no-store`.
- The recorded artifact path is resolved strictly under the real `ARTIFACTS_DIR`: relative paths are resolved against the root; absolute paths and symlinks are verified with `realpath` to remain inside the root. Traversal, symlink escapes, out-of-root paths, missing files and non-regular files return generic structured `NOT_FOUND` 404 responses without exposing filesystem paths. Missing artifact IDs also return `NOT_FOUND`.
- Previews read at most 1 MiB (`truncated`, `totalBytes`, `bytesRead` report the cap). Binary content (NUL/control-byte heuristic) returns a clear structured `VALIDATION_ERROR` (`details.reason = "binary"`) instead of garbage. UTF-8 decoding is safe for invalid/truncated multi-byte sequences. Manager config secrets and Test Assets credential values are redacted from content before sending; artifact content is never logged.
- The dashboard **Artifacts** page lists artifacts with server-backed `kind`, `requestId` and `q` (title/path/id/requestId) filters + cursor Load more. Clicking an artifact row — on Requests/Request sheet artifacts, Scenario sheet artifacts, Overview artifacts or Artifacts — opens the shared read-only viewer sheet with metadata, line-numbered monospace plain text, wrap toggle, in-content search highlighting/count, JSON pretty/raw toggle when applicable, copy displayed (redacted) text, refresh, size/truncation metadata and structured loading/error states. There is no raw download and artifact content is never rendered as HTML/markdown.

### Live updates (SSE + polling fallback)

- An in-process `LiveEventBus` (`src/liveEvents.ts`) is created in `runtime.ts` and shared with the app, worker and MCP tools. Meaningful mutations emit lightweight `{ resource, requestId, timestamp }` hints only — never content, payloads, tokens or credentials:
  - request queued/cancelled/recovered/requeued, worker stage/status/event, review, delivery and applied scenario/test-run/artifact changes
  - Test Assets saves (`test-assets`), scenario changes/deletes, plus coarse `status` updates
- `GET /api/stream` (dashboard HTTP Basic Auth) responds with `Content-Type: text/event-stream`, `Cache-Control: no-cache, no-transform`, `Connection: keep-alive`, `X-Accel-Buffering: no`; it sends a `retry: 3000` + `: connected` initial frame, ~15s unref'd heartbeat comments and `event: refresh` frames with sequential `id`s and JSON `{ resource, requestId, timestamp }` data. Open clients are tracked and cleaned up on abort/close/error; `runtime.stop()`/shutdown closes all streams so tests and processes never hang. The stream connection consumes one normal `/api` rate-limit request on connect and does not continuously consume/refill the bucket.
- The React client (`web/src/lib/use-live-data.tsx`) opens a single shared `fetch('/api/stream', { headers: { Accept: 'text/event-stream' } })` per tab and parses the `ReadableStream` (no EventSource dependency). Same-origin Basic Auth credentials are supplied by the browser. On stream failure it reconnects with exponential backoff (1s → 30s capped, jittered) and falls back to ~12s polling; it pauses when the tab is hidden and refetches/resumes on visibility, shows connection state (`connecting`/`connected`/`reconnecting`/`polling`/`offline`), and exposes a manual **Refresh** button in the app chrome. Matching/coarse hints revalidate active hooks without blanking existing data or allowing stale responses to overwrite newer ones; open request/scenario sheets and list selections are preserved. Test Assets saves trigger live invalidation of related views.
- **Reverse proxy note:** for nginx/ingress SSE, disable response buffering for `/api/stream` (for example `proxy_buffering off; proxy_cache off; proxy_read_timeout 1h;` and honor `X-Accel-Buffering: no`). Dashboard Basic Auth applies to `/api/stream` and artifact content just like other dashboard routes.

### Server-side filters, pagination and URL state

- Additive query filters (all validated with structured `VALIDATION_ERROR`, parameterized SQL, combined with existing cursor pagination and stable ordering):
  - `GET /api/scenarios` (and MCP `list_scenarios`): `q` case-insensitive search over title/description/id, combined with `mode`, `surface`, `coverage`, `limit`, `cursor`.
  - `GET /api/requests` (and MCP `list_requests`): `q` over id/kind/result summary/error, combined with `status`, `kind`, `limit`, `cursor`.
  - `GET /api/test-runs`: `status` (`passed|failed`), `requestId`, `q` over command/request id/linked test result names/files, with `limit`, `cursor`.
  - `GET /api/artifacts`: `kind`, `requestId`, `q` over title/path/id/requestId, with `limit`, `cursor`.
- New params are trimmed/bounded (`q` max 200 chars; ID/token fields bounded, enums validated; repeated query params rejected). Existing response keys and `next_cursor`/`has_more` contracts are unchanged.
- Dashboard list pages (Scenarios, Requests, Test runs, Artifacts) use server filters, debounce text search (~250ms), append cursor pages with ID deduplication on **Load more**, reset on filter/view changes, show loaded counts/no-more/loading/error states and preserve accordion/live behavior. View (`view`) and page filters/search are synced to the URL via `history` + `popstate` (no router dependency), so refresh, back/forward and shared links restore state. Operations queue counts navigate to `?view=requests&status=<status>`.

### Operations and health

- New **Operations** nav page consumes typed `GET /api/status`: overall status/uptime/DB health/live connection state, worker card (enabled/started/active request opening RequestSheet, active stage/attempt, queue counts per status, oldest queued age and links to filtered Requests), Recovery card (last startup recovery summary/timestamp and graceful-shutdown requeue note) and Configuration card (runner/provider/model, delivery mode/target branch/sanitized remote, rate-limit summary, logging level/format). No secrets, host paths, environment dumps or host stdout logs are exposed; request/artifact logs are viewed only through the redacted artifact viewer.
- `/api/status` retains all Phase 8 fields and adds `delivery.agent_runner`/`runner`/`target_branch`/`targetBranch`/`remote` (sanitized, remote mode only), `live` (`transport: "sse"`, `sse_clients`) and `recovery_graceful_shutdown` metadata. A compact health strip on Overview shows overall health, DB, worker state, queue/active counts, live state, active request link and an Operations link while keeping existing overview content/tables.
- Container/Docker changes are not required: the stream and artifact viewer only read existing data, write nothing new to disk and remain compatible with the read-only rootfs and `/data` volume.

## Deployment, backups, migrations & launch (Phase 11)

See the full runbooks linked below:

- [`docs/PRODUCTION_DEPLOYMENT.md`](docs/PRODUCTION_DEPLOYMENT.md) — GHCR pull/login/visibility and cleanup, production Compose, TLS reverse proxy/`TRUST_PROXY`/SSE no-buffering, SSH key/known_hosts permissions, volume permissions, backup/restore/migration/update/rollback runbooks, monitoring.
- [`docs/SECURITY_REVIEW.md`](docs/SECURITY_REVIEW.md) — threat model/assets, trust boundaries, implemented controls, residual risks and review checklist.
- [`docs/LAUNCH_CHECKLIST.md`](docs/LAUNCH_CHECKLIST.md) — go/no-go sign-off checklist.

### CI/CD and GHCR image

- `.github/workflows/ci.yml` runs on PRs to `main` (verify + build image + hardened container smoke, **no push/cleanup**), pushes to `main` and version tags `v*` (verify + build/push + cleanup), and `workflow_dispatch`.
- Verify job (Node 24): root + `web` `npm ci`, `npm run typecheck`, `npm test`, `npm run build`, advisory `npm audit --omit=dev --audit-level=high` (non-blocking), and `node scripts/security-check.mjs`.
- Publish pushes the hardened manager image to `ghcr.io/festoinc/ainella` with a `latest` tag plus immutable `sha-<commit>`/ref tags and exposes the pushed digest. The cleanup job (`scripts/ghcr-cleanup.mjs`) uses the GitHub REST API with `GITHUB_TOKEN` (`contents: read`, `packages: write`), paginates package versions, keeps only the current/latest version (matches pushed digest and/or `latest`, deterministic newest `created_at` tie-break), deletes old versions, verifies only one remains, handles user/org endpoints and 404/API errors clearly, never logs tokens, and is serialized with a concurrency group. Manual cleanup: `node scripts/ghcr-cleanup.mjs --owner festoinc --owner-type org --package ainella --tag latest [--digest sha256:...] [--dry-run]` or re-run the workflow. The image is intended to be public for this public repository: set the GHCR package visibility to **Public** once in GitHub package settings (GitHub's REST API does not support changing visibility); subsequent publishes retain public visibility and anonymous pulls work without `docker login`.
- Local CI mirror: `scripts/ci.sh` (add `--with-docker` to also run Compose config validation and Docker build).

### Production deployment and demo guard

```bash
cp .env.production.example .env   # fill real secrets and bootstrap TEST_ASSET_ALLOWED_HOSTS (only needed for fresh DB), never commit .env
docker compose -f docker-compose.prod.yml --env-file .env up -d
docker compose -f docker-compose.prod.yml logs -f manager
```

- `docker-compose.prod.yml` uses `image: ${MANAGER_IMAGE:-ghcr.io/festoinc/ainella:latest}`, only the manager service (no demo-app/depends_on/build), hardened runtime fields matching Phase 7, `/data` volume, tmpfs, only the manager port published (default `127.0.0.1:8787`), production env with empty secret placeholders and `ALLOW_DEMO_MODE=false`/`SEED_DEMO=false`/`ALLOW_INSECURE_MCP=false`.
- The existing `docker-compose.yml` demo app stack remains usable locally and explicitly sets `ALLOW_DEMO_MODE=${ALLOW_DEMO_MODE:-true}` (demo defaults are still insecure/demo-only).
- Production startup guard: when `NODE_ENV=production` and `ALLOW_DEMO_MODE` is not true, startup fails if `UI_PASSWORD` resolves to `demo-password`, `MCP_AUTH_TOKEN` resolves to `demo-token`, `SEED_DEMO=true`, or `ALLOW_INSECURE_MCP=true`. Errors name offending settings only and never print resolved user secret values. Set real secrets via env or `*_FILE` (read-only mounted files); set `TEST_ASSET_ALLOWED_HOSTS` to bootstrap a fresh DB, then manage hosts in Settings (persisted setting is authoritative, so existing DBs can start with empty env).

### Backups and restore

```bash
# Inside the production container (compiled CLI) or locally via npm/tsx:
docker compose -f docker-compose.prod.yml exec manager node dist/backupCli.js backup
npm run backup -- --backup-dir /path/to/backups
npm run restore -- /path/to/backups/ainella-backup-<timestamp> --dry-run
npm run restore -- /path/to/backups/ainella-backup-<timestamp>
```

Backups include a consistent online SQLite snapshot (`VACUUM INTO` from a read-only connection, integrity verified while the manager runs), `/data/artifacts`, and `/data/test-repo` (including `test_assets.yaml`, which may contain credentials); `workspaces`, `review-workspaces`, `pi-sessions` and `test-repo/node_modules` are excluded. Each timestamped directory contains `manifest.json` (format, created time, schema version, included/excluded paths, per-file SHA-256/size/mode, totals) and `manifest.sha256`; old backups are pruned to `BACKUP_RETENTION` (default 7) only after a successful backup. Restore verifies manifest/checksum and file hashes, runs `--dry-run` checks, refuses a locked/in-use target unless stopped or `--force`, creates an `ainella-pre-restore-*` safety snapshot when possible, restores preserving modes, clears stale SQLite WAL/SHM sidecars, and verifies `PRAGMA integrity_check` and schema version. Backups contain credentials and are not encrypted by the manager — copy off-host with external encryption (age/restic/etc.) and schedule via cron/systemd timer (examples in the deployment guide).

### Schema migrations and rollback

- Schema version is tracked in SQLite `PRAGMA user_version` (current version 8, see `CURRENT_SCHEMA_VERSION` and `SCHEMA_VERSION_HISTORY` in `src/db.ts`). Migration v7 adds the generic `settings` key-value table (`settings_key_value`) used for UI-managed allowed hosts. Migration v8 (`project_description_update_rename`) rewrites historical `requests.kind`/idempotency tool metadata from the old description tool name to `update_project_description` while preserving requests, results, reviews, artifacts and idempotency uniqueness/scoping. New/empty DBs initialize directly at the current version (no snapshot). Existing populated DBs with pending migrations get an automatic consistent pre-migration snapshot under `<BACKUP_DIR>/pre-migration-v<from>-to-v<to>-<timestamp>.sqlite` (default `/data/backups`, retention `MIGRATION_BACKUP_RETENTION` default 5) before any schema change; snapshot failure aborts startup clearly. Pending forward-only idempotent steps run in one transaction with `user_version` updated and a `schema_migrated` log event; failures roll back and fail startup with the snapshot path.
- Rollback policy is restoring the pre-migration snapshot (stop manager, replace `/data/manager.sqlite`, remove `-wal`/`-shm`, start previous image) or restoring a full backup; details in `docs/PRODUCTION_DEPLOYMENT.md`.

### Load smoke and security checks

```bash
# Optional load/smoke CLI against a running manager (MCP token + dashboard Basic Auth creds):
node scripts/load-smoke.mjs --base-url http://127.0.0.1:8787 --token "$MCP_AUTH_TOKEN" \
  --password "$UI_PASSWORD" --requests 5 --concurrency 2 --timeout-seconds 60

node scripts/security-check.mjs   # secret patterns + prod template + Dockerfile/Compose hardening assertions
npm run security:check
```

`scripts/load-smoke.mjs` (no external deps) submits configurable concurrent MCP `plan_scenario` requests with unique idempotency keys, polls to terminal state within a bound, verifies `/healthz`, `/api/status` and cursor-paginated `/api/requests`, prints a JSON summary and exits non-zero on any failure. Deterministic Phase 11 tests (`tests/phase11.test.ts`) cover queue/worker concurrency 1, concurrent MCP submissions + idempotency, pagination/filter volume, rate-limit boundaries, graceful shutdown/crash recovery, delivery failure evidence, SSE/artifact cleanup, DB/artifact failure paths, backup/restore, migrations, production guard, GHCR cleanup logic and workflow/compose assertions — no real provider/network calls.

## Worker and architect pipeline

```text
claim queued request
  -> prepare test-repo worktree on branch ai/<request-id>
  -> copy canonical test_assets.yaml untracked into workspace (gitignored)
  -> build job prompt (no app source; read ./test_assets.yaml; include previous review and validation-error feedback on retries)
  -> spawn pi --mode json --provider ... --model ... --session-dir ... --session-id ...
  -> capture JSONL events + stderr + validate result.json
  -> emit artifacts under /data/artifacts/<request-id>/
  -> run configured test command in workspace with restricted env, timeout precedence and PLAYWRIGHT_JSON_OUTPUT_FILE
  -> parse Playwright JSON report into per-test results, save raw playwright_report artifact (missing/invalid report falls back to exit-code-only evidence)
  -> validate result tests links against parsed results when available (invalid links retry with feedback; exhaustion fails without applying links)
  -> create local commit on ai/<request-id>
  -> store draft result, status = reviewing
  -> create disposable DETACHED review worktree at worker commit under /data/review-workspaces/<request-id>/attempt-<attempt>
  -> copy worker test_assets.yaml untracked (mode 600), link node_modules
  -> spawn fresh Pi architect session `architect-<request-id>-attempt-<attempt>` (JSON mode)
  -> validate review.json + reject credential leaks; persist review row + architect artifacts
  -> approved: apply worker output effects (status stays reviewing)
       if approved attempt has a test-repo commit:
         local  -> fast-forward merge approved commit into local <baseBranch> (no remote push)
         remote -> fetch origin <baseBranch>, verify fast-forward ancestry, push <commit>:refs/heads/<baseBranch> without force
         success -> persist delivery metadata, status = approved, delivery_completed + approved events
         failure -> status = failed, persist delivery_error, delivery_failed event; preserve branch/commit/review/result/artifacts; no retry/force-push
       if no test-repo commit (e.g. plan_scenario/description):
         delivery_status = not_applicable, status = approved, no merge/push
  -> changes_requested:
       attempt < MAX_ATTEMPTS -> requeue same request/workspace/branch with findings in next worker prompt
       attempts exhausted      -> status = rejected, output not applied
  -> rejected: terminal immediately, no retry, output not applied
  -> architect process/validation failure:
       retry architect process up to ARCHITECT_PROCESS_ATTEMPTS without rerunning worker
       exhausted -> status = failed, preserve worker commit/result/artifacts
  -> timeout/cancel: kill active process group; timeout fails, cancel stays cancelled
```

Key worker artifacts per request:

- `/data/artifacts/<request-id>/pi-worker-events.jsonl`
- `/data/artifacts/<request-id>/pi-worker-stderr.log`
- `/data/artifacts/<request-id>/result.json`
- `/data/artifacts/<request-id>/test-output.log`
- `/data/artifacts/<request-id>/test-stderr.log`
- `/data/artifacts/<request-id>/playwright-report-attempt-<attempt>.json` (raw Playwright JSON report when produced)

Key architect artifacts per worker attempt `<attempt>`:

- `/data/artifacts/<request-id>/pi-architect-attempt-<attempt>-events.jsonl`
- `/data/artifacts/<request-id>/pi-architect-attempt-<attempt>-stderr.log`
- `/data/artifacts/<request-id>/review-attempt-<attempt>.json`
- Process retry logs use `-p<N>` suffixes for `N > 1`; an invalid earlier review JSON is preserved as `review-attempt-<attempt>-p<N>.json` for debugging.
- Worker and architect artifacts are persisted in the database for approved, changes_requested, rejected and failed attempts; invalid credential-containing review output is redacted before storage.

Supported job kinds:

- `plan_scenario` (`tdd` / `direct_testing`) — returns scenarios with contract/evidence fields; optionally updates existing scenarios in place via `scenario_ids`
- `create_test` — creates Playwright tests and returns the complete desired scenario-to-test link set for every touched scenario
- `fix_tests` — repairs failing tests and returns the complete desired link set for every touched scenario
- `update_project_description` — replaces the single current project description with structured `content` + `markdown` (latest-only, no version history)

Worker/architect process success is detected from exit code/spawn errors, timeout/cancel, `agent_settled.aborted`, final assistant `stopReason` of `error`/`aborted`, and a missing/invalid `result.json` / `review.json`.

### Test execution, reports and test environment

The fixture E2E Playwright config (`fixtures/demo-e2e/playwright.config.ts`) keeps the `list` reporter and adds `['json', { outputFile: PLAYWRIGHT_JSON_OUTPUT_FILE }]` when the manager sets that env var per test run. The manager saves the raw JSON report as a `playwright_report` artifact, parses nested suites/specs/tests/results into normalized workspace-relative per-test results, and persists them in `test_results`. Playwright statuses map as: `passed`/`expected` → `passed`; `failed`/`unexpected`/`timedOut`/`interrupted`/`flaky` → `failed`; `skipped`/`notRun` → `skipped`. Non-Playwright commands, missing reports and invalid reports still record exit-code-level runs/output with empty per-test results and emit `test_report_unavailable`/`test_report_invalid`; they do not fail the job solely because parsing was unavailable.

Per-project config supports `testCommand`, `testTimeoutSeconds` and `testEnvKeys`. Command precedence is request `test_command` → project `testCommand` → global `TEST_COMMAND`; timeout precedence is project `testTimeoutSeconds` → global `TEST_TIMEOUT_SECONDS`. Configured env keys merge project `testEnvKeys` with global `TEST_ENV_KEYS` and resolve values from process/container env (or `TEST_ENV_FILE` / `.env` loaded at startup). Only safe runtime variables plus explicitly configured keys are passed to the test subprocess; provider/MCP/manager secrets (`PI_*`, `MCP_*`, provider API keys) are always excluded, missing/forbidden keys emit name-only events, and configured values are redacted from logs, outputs and report artifacts. Never put secret values in project config, prompts, logs, DB rows or artifacts.

Link validation runs after parsing when a parsed report is available: every returned `tests` link must reference an existing workspace test file and an exact parsed `(testFile, testName)` pair. Invalid links emit `test_links_invalid` with invalid links and available parsed files/titles/errors and throw a retryable validation error; the next worker prompt includes that validation feedback in addition to architect review feedback. After retries exhaust, the request ends `failed` and no invalid links are applied. Missing/invalid reports skip link validation and links may apply, with coverage remaining `unknown` until a parsed run exists.

Manager-run worker test execution is authoritative for `test_runs`, `test_results`, raw report artifacts and coverage (persisted when output is approved). Architect test runs in disposable review workspaces are review evidence only and never create `test_runs`/`test_results` or change coverage.

Returned `tests` links are the complete desired link set for every scenario mentioned in the result: apply deletes all existing links for each mentioned scenario and inserts the unique returned links for it; unmentioned scenarios keep their links untouched. `create_test` still requires at least one link.


## Git and delivery modes

Delivery mode is configured globally through `DELIVERY_MODE=local|remote` (default `local`). Only an architect verdict of `approved` triggers delivery. `changes_requested` attempts (retrying or exhausted) and explicit `rejected` requests never merge or push. Retried requests deliver only the final approved attempt.

### Local mode (`DELIVERY_MODE=local`)

- `/data/test-repo` keeps the template initialization behavior (`git init`, initial `main` commit, canonical untracked `test_assets.yaml`, shared `node_modules` symlink).
- New request branches `ai/<request-id>` are created from local `<TEST_REPO_BASE_BRANCH>` (default `main`).
- After architect approval, the approved commit on `ai/<request-id>` is fast-forward merged into local `<baseBranch>` in the test-repo worktree using `git merge --ff-only` (no merge commits, no force, no remote push).
- If the approved commit is already reachable from the target branch, delivery is idempotent success. If local main has diverged or the worktree has uncommitted tracked changes, delivery fails clearly and the request becomes `failed` while preserving the branch, commit, workspace, review, result and artifacts.
- Requests with no test-repo commit (for example planning or project-description updates) skip merge/push and record `not_applicable`.

### Remote mode (`DELIVERY_MODE=remote`)

- `TEST_REPO_REMOTE_URL` is required; startup/bootstrap fails clearly if it is missing.
- The remote must already exist and already contain `<TEST_REPO_BASE_BRANCH>` (default `main`). The manager never bootstraps an empty remote from the E2E template and never pushes an initial template commit.
- If `/data/test-repo` does not exist, it is cloned from the configured remote. If it exists, `origin` (fetch and push URLs) is verified/aligned to `TEST_REPO_REMOTE_URL` and the remote is fetched. An empty remote or missing base branch fails clearly.
- New request branches are created from the latest `refs/remotes/origin/<baseBranch>` fetched immediately before worktree creation; retries reuse the existing branch/workspace.
- After architect approval, the manager fetches `origin <baseBranch>` again, verifies the approved commit is a fast-forward descendant of the latest `origin/<baseBranch>`, and pushes exactly `git push origin <approvedCommitSha>:refs/heads/<baseBranch>` without force. Remote advancement/divergence, auth failures, hook rejections and network errors mark the request `failed` with a sanitized error; the local branch/commit/review/result/artifacts are preserved and there is no automatic force-push, rebase or retry. On success local remote-tracking refs are updated so later worktrees see the new base.
- Remote URLs stored, returned by the API and shown in the UI are sanitized (URL credentials/userinfo stripped); SSH key contents, key paths and credential env values are never stored or logged. Errors are redacted before persistence.

### SSH authentication and Docker/Compose

The runtime image includes `git` and `openssh-client` but no keys. Mount the SSH material read-only, for example:

```bash
# Prepare a dedicated key + known_hosts on the host; make the key readable by the
# container user (node, uid 1000), e.g. owned by root:node with mode 640, or mode 600
# owned by uid 1000. known_hosts is usually mode 644. Never bake keys into the image.
chmod 600 ~/.ssh/id_ed25519
docker compose run --rm \
  -v ~/.ssh:/data/ssh:ro \
  -e DELIVERY_MODE=remote \
  -e TEST_REPO_REMOTE_URL=git@github.com:org/e2e-tests.git \
  -e TEST_REPO_SSH_KEY_PATH=/data/ssh/id_ed25519 \
  -e TEST_REPO_SSH_KNOWN_HOSTS_PATH=/data/ssh/known_hosts \
  manager
```

For a persistent compose stack, add the read-only mount to the `manager` service (see the commented example in `docker-compose.yml`) and pass `DELIVERY_MODE`, `TEST_REPO_REMOTE_URL`, `TEST_REPO_BASE_BRANCH`, `TEST_REPO_SSH_KEY_PATH`, `TEST_REPO_SSH_KNOWN_HOSTS_PATH`, `GIT_SSH_COMMAND`, `GIT_AUTHOR_NAME` and `GIT_AUTHOR_EMAIL` via environment/`.env`. Git commands always run with `GIT_TERMINAL_PROMPT=0` and a non-interactive SSH command (`BatchMode=yes`, `IdentitiesOnly=yes`, `StrictHostKeyChecking=yes`, optional `UserKnownHostsFile`). If you prefer an explicit command, leave `TEST_REPO_SSH_KEY_PATH` empty and set `GIT_SSH_COMMAND` directly.

### Delivery failure and status semantics

- `approved` status and the `approved` event are emitted only after delivery succeeds (or is `not_applicable`). Delivery lifecycle events are `delivery_started`, `delivery_completed`, `delivery_not_applicable` and `delivery_failed`.
- A delivery failure sets request status `failed`, `error` and `delivery_error` to the sanitized delivery message, emits `delivery_failed` instead of `approved`, keeps the approved review record, worker result, local branch/commit, workspace and artifacts, and leaves `attempt` unchanged (no automatic retry or force-push).
- Delivery metadata persisted on requests: `delivery_mode`, `delivery_status` (`pending`, `not_applicable`, `local_merged`, `remote_pushed`, `failed`), `delivery_target_branch`, sanitized `delivery_remote`, `delivered_commit_sha`, `delivered_at` and `delivery_error`. The read-only request detail Sheet shows a **Delivery** section with mode, target branch, remote, status badge, delivered commit, error and timestamp. The sidebar/overview show the active global delivery mode.

## Architect review contract

The architect writes `review.json` to the exact absolute path given in its prompt (`/data/artifacts/<request-id>/review-attempt-<attempt>.json`):

```json
{
  "verdict": "approved | changes_requested | rejected",
  "summary": "Short explanation of the verdict",
  "findings": [
    {
      "severity": "blocker | warning | info",
      "file": "optional/relative/path.spec.ts",
      "message": "Actionable finding"
    }
  ]
}
```

Validation is strict:

- `summary` is non-empty; unknown extra fields are rejected.
- Every finding has valid `severity`, non-empty `message` and optional safe relative `file` path.
- `changes_requested` and `rejected` require at least one `blocker` or `warning` finding.
- `approved` must not contain `blocker` findings (warnings/info are allowed).
- Review output containing any credential value from `test_assets.yaml` is rejected and redacted from artifacts.

The architect runs in a fresh Pi session with the same provider/model/API key as the worker, in a disposable detached worktree at the worker commit. It receives request/project context, MCP-provided docs content, latest-only project description, scenarios and test links, worker result JSON, branch/commit/diff summary, raw test output, prior review history and artifact paths. It may inspect/run tests and read `test_assets.yaml` in the review worktree, but no application source code exists there. Cleanup removes the review worktree after each process attempt; the worker branch commit cannot be mutated by review commands.

Plan review criteria cover TDD citations against supplied MCP docs, Direct Testing Playwright observation/evidence and safe mutation descriptions, scenario update target IDs, and latest-only project description fidelity. `delete_scenarios` is a direct MCP operation with no architect review.

## Test Assets and isolation boundary

`fixtures/demo-e2e` is the dedicated E2E test repository template. In `local` mode on first start it is copied into `TEST_REPO_PATH` and initialized as a local git repository; in `remote` mode `TEST_REPO_PATH` is cloned/fetched from the pre-existing `TEST_REPO_REMOTE_URL` and never bootstrapped from the template. Each request gets a worktree at `/data/workspaces/<request-id>` on branch `ai/<request-id>` (based on local main in local mode or latest `origin/<base>` in remote mode).

`test_assets.yaml` is canonical at `TEST_REPO_PATH/test_assets.yaml` (or `TEST_ASSETS_PATH`). The Test Assets page calls `GET /api/test-assets` and `PUT /api/test-assets` to load and atomically write it; both routes require authenticated dashboard Basic Auth (unauthenticated GET/PUT are denied). Authenticated `GET /api/test-assets` returns full credential values so the editable form keeps working (Phase 7 locked decision); the YAML preview masks them. Writes are validated for unique ids, URL format, allowlist/SSRF rules, `ui`/`api` type and credential key/value shape. Credential values are never included in Pi prompts, logs, review findings, result JSON, review JSON or committed test code; raw logs and review artifacts redact known credential values and resolved manager secrets.

The manager runtime image intentionally excludes `fixtures/demo-app`. Worker and review workspaces contain only the E2E test repository, and prompts explicitly state that no application source code exists and that the application must be reached only through URLs/credentials in `./test_assets.yaml`.

## Demo walkthrough

On first start the database is seeded with:

- one project (`Demo Notes API`) and its structured description
- 6 scenarios (TDD and Direct Testing) with covered / failing / uncovered states
- historical requests and raw test runs (no queued work on startup)

To exercise the MCP flow interactively (with `PI_PROVIDER_API_KEY` configured):

```bash
npm run demo:client
```

The client submits a TDD `plan_scenario` with explicit demo documentation content (`title`, `content`, `source`), creates a test, reads the current project description with `get_project_description`, updates the latest-only project description with `update_project_description`, and reads it again. Refresh the dashboard to see real architect reviews, retries, artifacts, new/updated scenarios, the current project description, raw test runs and local commit metadata.

## MCP tools

Ainella is a professional QA agent: callers should give **managerial tasks** (business/user outcomes, positive/negative flows, acceptance criteria) in plain language — not CSS selectors, routes, test code or implementation steps. Call `how_to_use_this_app` first for the static usage guide; it always returns the same instructions without creating a request. Never put credentials/secrets in requests; target URLs and credentials belong in Test Assets.

Submission tools return immediately with `{ request_id, status: "queued" }`. The four job-creating tools accept optional `idempotency_key` (1–200 chars); replay returns the same `request_id` with `idempotent_replay: true` and conflicting arguments return `IDEMPOTENCY_CONFLICT`. Tool errors use the structured error envelope inside `isError: true` results:

- `how_to_use_this_app`
  - no arguments; read-only static deterministic guidance for using Ainella as a professional QA manager (`{ instructions }`), including the instruction to record important discoveries from planning/testing/review (business rules, terminology, constraints, acceptance criteria, domain knowledge, conventions, discovered behavior) in the main project description via `update_project_description` using plain-language managerial notes (no selectors/routes/test code/technical steps/secrets)
- `plan_scenario`
  - `mode`: `tdd` or `direct_testing` (required)
  - `request`: specific flow/behavior to plan (required)
  - optional: `context`, `docs`, `scenario_ids`
  - `docs`: array of explicit content objects `{ "title": "API docs", "content": "Full markdown/text", "source": "docs/API.md" }` (`title` and `content` required, `source` optional). No docs filesystem or path-based docs are used.
  - `scenario_ids`: optional array of existing scenario IDs to update in place (preserve IDs, no duplicates, no unrequested IDs). Omit to create new scenarios.
  - TDD worker uses supplied docs as authoritative contracts and cites document titles/sources in `sourceRefs`; missing/conflicting docs are recorded in `openQuestions`.
  - Direct Testing worker uses Playwright to investigate the requested flow against all configured `test_assets.yaml` UI/API URLs, may create/update/delete application data with configured credentials, and records observed evidence/surfaces (`ui` or `api`). Credentials are never printed or hardcoded.
- `delete_scenarios`
  - `scenario_ids`: array of scenario IDs to delete directly (no AI/architect review)
  - cascades `scenario_tests` links via FK; leaves E2E test repository files untouched; returns `{ deletedIds, notFoundIds }`
- `create_test`
  - optional: `scenario_ids`, `instructions`, `test_command`
- `fix_tests`
  - optional: `test_command`, `failure_output`, `scenario_ids`
- `update_project_description`
  - `raw_input`: plain-language managerial notes (important business rules, terminology, constraints, acceptance criteria, domain knowledge, conventions or discovered behavior) that the AI structures before the architect verifies fidelity and the current latest-only project description is replaced (no version history); never selectors/routes/test code/technical implementation steps/secrets
  - optional `idempotency_key` (1–200 chars, scoped per project + tool)
  - result `applied.descriptionUpdated: true` records the approved replacement; `get_project_description` reflects it immediately
- `get_project_description`
  - no arguments; read-only, no request/event/side effects; returns `{ project_id, project_name, description_md, description_content, description_updated_at, updated_at }` for the manager's single current project (structured `NOT_FOUND` if no project is configured); works for seeded and MCP-updated descriptions and exposes no secrets
- `save_project_description` was renamed to `update_project_description`; schema migration v8 rewrites existing historical request rows/kind/idempotency metadata and the old MCP tool is removed

Lifecycle tools:

- `get_request` / `wait_for_request` / `list_requests` / `cancel_request`
- `list_scenarios` / `get_scenario`
- `list_requests` and `list_scenarios` support `limit` (default 20, max 100) + `cursor` and return `next_cursor`/`has_more` alongside the existing arrays.

Cancelling a running request kills the active Pi worker or architect process group and marks the request `cancelled`. MCP request authentication uses `Authorization: Bearer <MCP_AUTH_TOKEN>`.

Example client configuration:

```json
{
  "mcpServers": {
    "remote-ai-manager": {
      "type": "http",
      "url": "http://localhost:8787/mcp",
      "headers": {
        "Authorization": "Bearer demo-token"
      }
    }
  }
}
```

## Request lifecycle

```text
queued -> running -> reviewing -> approved
              |          |
              |          +-> queued    (changes_requested, retry left; findings feed next worker prompt)
              |          +-> rejected  (changes_requested exhausted, or explicit rejected)
              |          +-> failed    (architect process attempts exhausted or timeout)
              +-> failed / cancelled
```

`MAX_ATTEMPTS` controls worker retries for `changes_requested` and generic worker errors. `ARCHITECT_PROCESS_ATTEMPTS` controls only architect process retries within the same worker attempt. Timeouts and cancellations are terminal/non-retryable. On graceful shutdown, an active non-terminal request is requeued to `queued` (attempt preserved, `requeued_for_shutdown` event) instead of failing, and on restart orphaned `running`/`reviewing` requests are recovered (`recovery_requeued` consuming an attempt, or `recovery_failed` when attempts are exhausted). Events, Pi logs, test output, reviews and architect artifacts are stored per request and shown in the request detail sheet, including a raw review JSON accordion.

## Scenario coverage

Tests are linked explicitly to scenarios. Coverage uses the latest result per `testFile + testName` across project runs:

- `uncovered` — no linked tests
- `failing` — any linked test's latest status is `failed` (including Playwright flaky/failed/timedOut/interrupted)
- `covered` — every linked test's latest status is `passed` (including Playwright expected/passed)
- `unknown` — linked tests exist, but at least one is `skipped`, has no parsed result, or was not executed

The dashboard shows parsed per-test results on test runs, linked-test statuses (`passed`/`failed`/`skipped`/`Not run`) and coverage on scenarios, and raw `playwright_report` artifacts on requests. The dashboard API uses a read-only SQLite connection; only `PUT /api/test-assets` writes from the UI.

## Per-project test configuration

Project config JSON supports:

```json
{
  "testCommand": "npx playwright test",
  "testTimeoutSeconds": 600,
  "testEnvKeys": ["DEMO_API_KEY", "OTHER_TEST_VAR"]
}
```

Global `TEST_ENV_KEYS` merges with project `testEnvKeys` (deduped); project config controls command/timeout precedence. Provide values through process/container environment or an optional `TEST_ENV_FILE` dotenv-style file. Missing configured keys emit safe warnings with key names only and continue. Docker/compose pass through `TEST_ENV_KEYS` and `TEST_ENV_FILE`; no secrets are baked into the image.

## Project layout

```text
src/
  app.ts             Express server, MCP endpoint, dashboard API, status/health, rate limits, request IDs and Test Assets endpoints
  mcp.ts             MCP tool registrations, structured tool errors, idempotency and pagination
  errors.ts          Shared AppError/ErrorCode, status mapping and structured error envelope helpers
  idempotency.ts     Canonical JSON fingerprinting for idempotency
  pagination.ts      Opaque cursor encode/decode, limit validation and array pagination helpers
  rateLimit.ts       In-memory fixed-window limiter and Express middleware
  logger.ts          Structured JSON/pretty stdout logger with redaction and child context
  liveEvents.ts      In-process lightweight refresh hint bus + live connection tracking/cleanup
  artifactContent.ts Confined artifact file resolver, bounded UTF-8 preview, binary detection and redaction
  db.ts              SQLite schema/migrations, queue, coverage, review/artifact persistence, filters and apply logic
  worker.ts          Single-concurrency worker loop, review/retry/error/cancel state machine
  piSubprocess.ts    Shared Pi CLI subprocess runner (JSONL, env mapping, timeout, kill, redaction)
  piRunner.ts        Worker + architect pipelines, result/review validation, workspace orchestration
  prompts/           Shared prompt helpers, worker prompt and architect review prompt
  testRunner.ts      Configured test command execution with restricted env and redaction
  testEnv.ts         Safe runtime env, configured env key filtering, TEST_ENV_FILE parsing and secret exclusion
  playwrightReport.ts Playwright JSON report traversal, status mapping and file normalization
  testAssets.ts      test_assets.yaml schema, URL allowlist validation, atomic writes and redaction
  security.ts        constant-time comparison, allowlist host parsing, SSRF/IP range checks and redaction helpers
  workspace.ts       Test repo init/clone/fetch, git env/identity/SSH helpers, worktrees, assets copy, local commits
  delivery.ts        Approved-work delivery: local fast-forward merge or remote non-force push with sanitized errors
  seed.ts            Demo seed data
  runtime.ts         Wiring for app + database + worker
public/              Built dashboard assets (generated by Vite)
web/                 Dashboard source: React, Tailwind CSS v4, shadcn/ui
fixtures/demo-app    Separate demo Notes API service (never copied into manager image)
fixtures/demo-e2e    Dedicated E2E test repository template (Playwright + helpers)
tests/               Vitest integration tests + deterministic fake Pi CLI
scripts/             Demo MCP client, ci.sh, security-check.mjs, load-smoke.mjs, ghcr-cleanup.mjs
docs/                SECURITY_REVIEW.md, PRODUCTION_DEPLOYMENT.md, LAUNCH_CHECKLIST.md
src/backup.ts        Online SQLite backup/restore library (manifest hashes, retention, safety snapshot)
src/backupCli.ts     Backup/restore CLI (compiled into dist for container use)
.github/workflows/   CI/CD workflow (verify, Docker/GHCR publish, serialized cleanup)
```

## Frontend development

The dashboard source lives in `web/`.

```bash
npm run build        # builds server + dashboard into public/
npm run dev:web      # Vite dev server, proxies /api to localhost:8787
```

## Tests and verification

```bash
npm run typecheck
npm test                      # deterministic fake Pi integration tests (worker + architect + local/remote delivery)
npm run build                 # server typecheck/build + dashboard build
npm --prefix fixtures/demo-e2e test
node scripts/security-check.mjs
scripts/ci.sh                 # core local CI mirror; --with-docker also validates Compose + Docker build
```

`tests/phase7.test.ts` covers UI/MCP auth challenges/exemptions, constant-time comparisons, `_FILE` secret resolution/precedence/errors/redaction, URL allowlist/SSRF cases, authenticated Test Assets full-credential behavior, container hardening configuration and Phase 2–6 regressions. `tests/phase8.test.ts` covers structured error envelopes/validation, idempotency replay/conflict/no-duplicate jobs, cursor pagination across MCP/HTTP endpoints, rate limits per bucket/identity/trust proxy/disable flag, structured redacted logs/request IDs/health/status, crash recovery, attempt exhaustion and graceful shutdown requeue/cancel behavior. `tests/phase9.test.ts` covers confined/redacted/truncated artifact content previews and escape/binary/missing rejection, artifact/scenario/request/test-run server filters + cursor paging + validation, SSE auth/headers/hints/cleanup/rate-limit accounting, and `/api/status` Operations data. Frontend verification uses `npm --prefix web run build` (and optional `npm --prefix web run lint`, which currently reports only non-blocking warnings). Existing API test helpers attach Basic Auth headers; MCP tests use bearer auth. `tests/phase11.test.ts` covers the production demo-default startup guard, GHCR cleanup selection/pagination/error behavior with mocked fetch, schema versioning/pre-migration snapshot/upgrade/failure/rollback, backup/restore with temp dirs (checksum/hash corruption, retention, lock refusal, safety snapshot, dry-run, schema mismatch), workflow/Compose/Dockerfile assertions, and deterministic load/failure scenarios. `tests/phase12.test.ts` covers Settings allowed-host persistence/restart, env seed vs persisted authority, exact/wildcard add/delete, canonicalization/duplicate/invalid/blocked-IP errors, in-use deletion conflict, dynamic Test Assets/workspace validation without restart, Basic Auth/structured errors/settings write rate limit/SSE/audit redaction, migration v6→v8 pre-migration snapshot/data preservation, malformed persisted settings, fresh-production missing bootstrap vs existing persisted-DB empty env, UI wiring/build and regressions. `tests/phase13.test.ts` covers `get_project_description` read-only lifecycle/errors/no secrets, `update_project_description` worker/architect approval + latest-only replacement + idempotency/validation/kind filtering, absence of the old MCP tool, schema v6/v7→v8 migration preserving historical requests/reviews/artifacts/idempotency with snapshots, fresh/seed kinds, static usage guidance, worker/architect prompts and UI/type/docs wiring. `tests/fake-pi.mjs` is a test-only executable that emulates Pi JSONL events, worker results and scripted architect verdicts. Production mode cannot use it; `PiCliRunner` always invokes the real `pi` CLI (or a configured executable, used only by tests).

## Phase 13 limitations and review notes

- The project description remains single latest-only by design: `update_project_description` replaces the current description, and there is no version history, diff view, rollback-to-previous-description or concurrent-edit merge. Audit history is limited to the request, result, reviews and artifacts retained for each approved update request.
- `get_project_description` reads the manager's first/single project only (matching the single-project model); multi-project selection is not exposed through MCP. It returns the description content only, never manager config/secrets, Test Assets credentials or workspace paths.
- Workers still structure raw notes and the architect reviews fidelity/plain-language content; no schema-level PII/secret scanner exists for free-text description updates, so operators must avoid submitting credentials/secrets in `raw_input` (manager secret/Test Asset credential redaction still applies to logs, events and stored request inputs/results).
- Schema migration v8 rewrites historical `save_project_description` rows in place; the old MCP tool is intentionally removed rather than aliased. External clients must switch to `update_project_description`/`get_project_description` after upgrading.
- Migration collision handling keeps the pre-existing `update_project_description` idempotency record authoritative and clears colliding old-row idempotency metadata while preserving its request data; normal pre-v8 databases have only the old tool name and migrate without collisions.

## Phase 12 limitations and review notes

- Persisted allowed hosts are shared by all authenticated dashboard users; there are no per-user roles or audit history beyond structured stdout `settings_audit` log lines. Anyone with dashboard credentials can change the allowlist (same trust model as Test Assets editing).
- Deletion protection is conservative per allowlist entry: a canonical test asset URL that matches an exact entry or wildcard entry blocks deleting that entry even if another wildcard would also match; update `test_assets.yaml` before removing redundant entries.
- Usage is computed from the current canonical `test_assets.yaml`; workspace/review worktree copies are revalidated at preparation time, and pre-existing running Pi processes are not interrupted when the allowlist changes.
- The source label reports `env`/`default` for the original seed and `settings` after the first Settings mutation; provenance metadata is stored alongside `allowed_hosts` in the `settings` table and is not exposed as an editable setting.

## Phase 11 limitations and review notes

- CI/GHCR cleanup keeps only one current/latest package version by design; rollback to an older image requires a locally retained image/digest (`docker save`/pinned local tag) because old registry versions are deleted. The cleanup workflow needs package write/delete permission; public GHCR packages allow anonymous pulls (set package visibility to Public once in GitHub package settings).
- Backups contain credentials (`test_assets.yaml`) and are unencrypted by the manager; encryption/off-host storage (age/restic/etc.) is an operator responsibility. Symlinks and `test-repo/node_modules` are skipped; restore is destructive and requires stopping the manager or explicit `--force`.
- Restore lock detection is SQLite-lock based; a running manager that is completely idle may not hold a write lock, so stopping the manager first remains the documented requirement. Dry-run verifies backup/checksum/target lock without modifying state.
- Schema rollback is restore-from-snapshot rather than down-migrations; newer-than-supported schema versions are refused. Pre-migration snapshots live under `/data/backups` and count toward disk planning.
- In-memory rate limiting, SSE hints, single worker and SQLite remain single-instance by design; the load smoke CLI depends on a running manager and its real provider for non-fake runs, while CI runs the deterministic fake-Pi suite.
- No external penetration test, Trivy/SBOM/image signing, or managed cloud/Kubernetes manifests are included; optional external scans and signing can be added to CI later.

## Phase 9 limitations and review notes

- Live updates are in-process best-effort hints: multi-replica deployments would need a shared pub/sub or each browser only sees mutations from the instance handling its stream. Hints tell clients to revalidate REST endpoints; there is no event replay/`Last-Event-ID` catch-up, so a brief disconnect relies on reconnect/visibility refresh or the ~12s polling fallback.
- Artifact content previews are read-only text/UTF-8 previews capped at 1 MiB; binary artifacts are rejected with a structured validation error rather than offered for download. Redaction operates on known manager config secrets and current Test Assets credential values; secret values embedded after a file was written in a different form or not present in config/Test Assets cannot be discovered heuristically.
- `/api/stream` holds an open HTTP connection per tab (browser per-origin connection limits apply); reverse proxies must disable buffering and use adequate read timeouts for SSE. Rate limiting charges one `/api` request on stream connect, not the stream lifetime.
- URL-synced view/filter state uses lightweight `history`/`popstate` with `?view=...` rather than a routing library; open request/scenario/artifact sheets remain local React state and are not deep-linked in this phase. Filter history entries use replace for in-page filter/search updates and push for view navigation / Operations queue jumps.
- Operations/health data is polled/revalidated from `/api/status`; there is no Prometheus metrics endpoint, log download or raw host log viewer by design.

## Phase 8 limitations and review notes

- Rate limits are in-memory per manager process/instance; they do not coordinate across replicas or survive restarts and require sticky sessions/cluster-wide limits if scaled horizontally.
- Structured error envelopes are not applied to the static UI routes or the public `/healthz` 503 body (which retains `status`/`database` with an `error` object); `/mcp` transport auth/method/parse/rate-limit errors remain JSON-RPC by design.
- Graceful shutdown requeues active work with the same `attempt` (not incremented) so a normal restart does not consume the retry budget; true crash recovery increments `attempt` and may exhaust `max_attempts` and fail the request with `RECOVERY_EXHAUSTED_MESSAGE` while preserving evidence.
- Cursor pagination is offset-by-tuple not snapshot-isolated: concurrent inserts can appear on later pages, but ordering is deterministic and no duplicates/skips occur for a stable dataset.
- No Prometheus `/metrics` endpoint in Phase 8 (deferred); observability is structured stdout logs plus `/healthz` and authenticated `/api/status`.
- Idempotency fingerprints hash the normalized canonical arguments (not raw request bytes); semantically different whitespace strings are treated as different arguments. Keys are retained indefinitely with the request (no TTL).

## Phase 7 limitations and review notes

- MCP auth is a single bearer token (no token rotation or multiple tokens) and UI auth is HTTP Basic; both require TLS termination at a reverse proxy in production.
- Hostname resolution checks are best-effort/optional (`validateTestAssetUrlResolved`); literal IP range checks and the host allowlist are always enforced synchronously. DNS rebinding is not fully prevented because standard container networking is used and test commands resolve hosts at runtime.
- Container egress is not filtered in Phase 7 (standard container networking); isolation relies on allowlist, non-root/read-only container boundary, dropped capabilities and limits.
- Test Assets `GET` returns full credentials to authenticated users by design; protect the UI credentials and use HTTPS/reverse proxy.
- Pi YOLO permissions/tools remain enabled inside the container as decided; security relies on container isolation and the dedicated test-repo workspace.

## Phase 6 limitations

- Delivery mode is global env only; there is no per-project or per-request override.
- Delivery has no automatic retry, force-push, rebase or rollback; a failed delivery requires an explicit new request/operator action.
- Remote delivery pushes the approved commit directly to the configured base branch; pull-request/branch-review workflows and merge queues are not part of Phase 6.
- Playwright JSON is the supported per-test report format; custom/non-Playwright commands keep exit-code-level evidence with empty per-test results and `unknown` coverage for linked tests.
- Scenario surface classification is produced by Pi from MCP docs/context/investigation; there is no manual UI surface override in this phase.
- Demo/public docs may be copied as MCP input content; application source code is never exposed to manager/worker/review workspaces.
- Direct pipeline smoke checks against the real provider, real SSH remotes and live Playwright exploration of the public demo app are optional and not part of automated tests (automated tests use deterministic fake Pi and local bare git remotes).
