# Phase 11 — Deployment & Production Launch

## Goal

Prepare the manager for production launch: GitHub Actions CI/CD that verifies the code and publishes the hardened manager image to GitHub Container Registry (GHCR) with old image versions pruned so only the latest release remains available, production Docker Compose deployment guidance, safe backup/restore and versioned migrations, deterministic load/failure tests, production demo-default guardrails, security review and go/no-go launch checklist.

## Decisions locked

- **CI/CD:** GitHub Actions on GitHub-hosted Ubuntu runners (Node 24), with:
  - verification on PRs and pushes (typecheck, tests, builds, Docker build/smoke as appropriate)
  - image build/push to GHCR (`ghcr.io/festoinc/ainella`) on pushes to `main` and version tags (plus manual workflow dispatch)
  - automated GHCR retention cleanup so only the latest published image/package version remains available (old versions deleted; concurrency serialized to avoid race deleting a newer build)
  - no registry push on pull requests; local `scripts/ci.sh` mirrors the core verification checks
- **Production deployment:** single-host Docker Compose using the hardened manager image; add a production Compose file/example removing the demo app dependency and demo seeding, requiring real secrets via env/`_FILE`, keeping read-only rootfs/`cap_drop`/`no-new-privileges`/limits/no Docker socket/minimal port exposure. Keep the existing demo Compose usable with an explicit demo opt-in/profile. Document TLS termination via reverse proxy (Caddy/Nginx-style), SSH key/known_hosts mounting, GHCR image pull/login, updates/rollback; no Kubernetes/cloud-specific manifests.
- **Backups/restore:** scripted backup/restore with consistent online SQLite snapshot + artifacts + test repo (including `test_assets.yaml`, which may contain credentials); exclude reconstructable workspaces/review-workspaces/pi-sessions. Timestamped archive + manifest/checksum, bounded retention (default keep 7), verification and safe restore instructions; documentation includes cron/systemd scheduling and external encrypted storage; no built-in archive encryption.
- **Migrations:** explicit schema version tracking (`PRAGMA user_version` or `schema_migrations`), forward-only idempotent migrations, automatic pre-migration SQLite snapshot under `/data/backups` (bounded retention) before applying pending migrations; fail startup clearly if backup or migration fails. Tests cover upgrade from an older schema + backup retention + restore/rollback runbook. Rollback policy is restore backup.
- **Load/failure testing:** deterministic built-in Vitest load/failure coverage (worker concurrency = 1, concurrent MCP submissions/idempotency, pagination under volume, rate-limit boundaries, graceful shutdown/crash recovery, SSE cleanup, DB/artifact failure paths) plus optional Node CLI load/smoke script with configurable request count/concurrency against a running server. No external k6/artillery dependency; default test suite remains fast; CI runs deterministic suite and optional small smoke.
- **Security review/guardrails/checklist:**
  - production startup guard rejects demo defaults when `NODE_ENV=production` unless explicit `ALLOW_DEMO_MODE=true` opt-in: `UI_PASSWORD=demo-password`, `MCP_AUTH_TOKEN=demo-token`, `SEED_DEMO=true`, `ALLOW_INSECURE_MCP=true`. Demo Compose sets `ALLOW_DEMO_MODE=true` explicitly; production template does not. Error messages name offending variables without printing secret values.
  - threat model/security-review document + automated hardening/secret-pattern checks + advisory `npm audit --omit=dev` CI step.
  - go/no-go launch checklist/runbook covering secrets/TLS/reverse proxy, SSH permissions, auth/allowlists, backups/restore drill, migrations, remote delivery, monitoring/rate limits, rollback and demo-default warnings. No external penetration test or Trivy/container scanner dependency in this phase (document optional external scan recommendations).

## GitHub Actions CI/CD and GHCR

Workflow `.github/workflows/ci.yml` (plus helper script(s)):

Triggers:
- `pull_request` to `main`: run verification and build image (no registry push, no cleanup).
- `push` to `main` and tags `v*`: run verification, build/push GHCR image, prune old GHCR package versions.
- `workflow_dispatch`: optional run/cleanup.

Permissions/jobs:
- `contents: read`, `packages: write` for publish/cleanup.
- `verify` job: checkout, Node 24 with npm cache for root/web lockfiles, `npm ci`, `npm --prefix web ci`, `npm run typecheck`, `npm test`, `npm run build`. Optionally run web lint if non-blocking/clean (fix warnings or keep non-gating).
- Docker job: build manager image from Dockerfile (PR: build/load + basic smoke if feasible; main/tags: buildx push to `ghcr.io/festoinc/ainella`). Use GitHub actions for login/build-push/metadata; tags include `latest` and immutable digest/ref tag (e.g. sha/version) while retention keeps only newest package version. Output image digest for cleanup.
- Cleanup step/job (after successful push, serialized with concurrency group so older runs cannot delete newer images): use GitHub Container Registry REST API with `GITHUB_TOKEN` (`packages:write`) and a testable Node script (e.g. `scripts/ghcr-cleanup.mjs`) that:
  - determines owner type (user vs org) for `GITHUB_REPOSITORY_OWNER` / package `ainella`
  - lists all package versions with pagination
  - keeps only the current/latest published package version (match pushed digest and/or `latest` tag; deterministic tie-break newest `created_at`), deletes all other versions
  - handles already-clean state, 404/unsupported API errors clearly, retries/verifies only latest remains
  - never logs tokens
  - exports pure selection logic or supports mock fetch for unit tests.
- Add `workflow_dispatch`/documentation for manually running cleanup; document GHCR package visibility/login for production pulls (`docker login ghcr.io` if private) and that workflow uses `GITHUB_TOKEN` (owner/repo must allow package writes/deletes for the package).
- Add local `scripts/ci.sh` (executable) running typecheck, tests, root/web build, and optionally `docker compose config`/Docker build; document usage.

## Production deployment

- Add `docker-compose.prod.yml` (or clearly named production compose file) with manager service only:
  - `image: ${MANAGER_IMAGE:-ghcr.io/festoinc/ainella:latest}` (no demo-app/depends_on; no `build` required)
  - hardened runtime settings matching Phase 7 (non-root `node`, `read_only: true`, `cap_drop: ALL`, `security_opt: no-new-privileges:true`, pids/mem/cpu/shm limits, tmpfs `/tmp` + `/home/node`, `/data` persistent volume, no Docker socket, only published manager port)
  - production env (`NODE_ENV=production`, `SEED_DEMO=false`, `ALLOW_DEMO_MODE=false`/unset, real secrets via required env or `_FILE`, explicit `TEST_ASSET_ALLOWED_HOSTS`, `DELIVERY_MODE`/remote SSH paths/docs, logging/rate limits)
  - do not bake secrets/default demo credentials into the production template.
- Keep existing `docker-compose.yml` as demo: set `ALLOW_DEMO_MODE: ${ALLOW_DEMO_MODE:-true}` (explicit demo opt-in), keep demo-app/seed; ensure demo still starts and existing tests/smoke unaffected.
- Add `.env.production.example` (placeholder values, no real secrets; documents required env/secret files, `ALLOW_DEMO_MODE=false`, `SEED_DEMO=false`) or equivalent documented template.
- Document production deployment/update/rollback in README/docs:
  - pull image from GHCR, start prod Compose, reverse proxy TLS termination (forward headers, `TRUST_PROXY`, disable buffering for `/api/stream`), firewall only proxy/manager port; SSH key/known_hosts read-only mount with mode 600/readable uid 1000; volume permissions; backups; demo vs production differences; update/rollback to previous image digest/backup.

## Demo-default production guard

Config/startup validation:

- Add `allowDemoMode` config (`ALLOW_DEMO_MODE`, default false) to `Config`, `.env.example`, Compose docs/templates.
- When `NODE_ENV` is `production` (case-insensitive) and `allowDemoMode` is false, reject startup with a clear error naming the offending settings if any of:
  - `UI_PASSWORD` resolves to `demo-password`
  - `MCP_AUTH_TOKEN` resolves to `demo-token`
  - `seedDemo` is true
  - `allowInsecureMcp` is true
- Do not include resolved secret values in error/log output; name environment variables/values only as safe diagnostics (literal demo defaults are public).
- Demo Compose sets `ALLOW_DEMO_MODE=true`; production template sets false/omits. Tests cover production rejection and demo opt-in; non-production/dev tests unaffected.
- Update `.env.example` and Word/README warnings accordingly. Ensure Docker smoke commands pass either real env or `ALLOW_DEMO_MODE=true` for demo.

## Backups and restore

Implement tested backup/restore CLI/scripts (available both via npm/tsx locally and compiled production entry usable inside the container, e.g. `node dist/...`; document Docker Compose exec/run usage). Requirements:

Backup:

- Consistent online SQLite snapshot while manager runs (e.g. `better-sqlite3` backup API or safe `VACUUM INTO` temp then verify), not a naive copy of a live WAL DB.
- Include: SQLite DB snapshot, `/data/artifacts` contents, `/data/test-repo` (includes `test_assets.yaml` potential credentials). Exclude by default: workspaces, review-workspaces, pi-sessions (reconstructable); make scope/destination configurable via env/args (`DATA_DIR`/`DB_PATH`/`ARTIFACTS_DIR`/`TEST_REPO_PATH`/`BACKUP_DIR` defaults).
- Output timestamped directory or tar/zip archive with manifest (schema version, created time, included paths, file hashes/sizes), checksum; bounded retention (default keep 7, configurable `BACKUP_RETENTION`), prune oldest only after successful new backup; clear errors and no secret contents in logs.
- Restore: verify manifest/checksum, require/ensure manager stopped (document; refuse/warn if DB locked/in use or require explicit flag), create safety snapshot of current data when possible, restore DB/artifacts/test-repo preserving permissions, verify restored DB integrity (`PRAGMA integrity_check`) and schema version compatibility, clear restore steps. Support `--target`/backup path and `--dry-run` or equivalent safe checks; tests use temp dirs.
- Documentation: cron/systemd timer examples, storing backups externally encrypted (age/restic/etc.), restore drill checklist, note backups contain credentials (test_assets.yaml).

## Schema migrations

- Introduce explicit schema versioning in `db.ts` (`PRAGMA user_version` or `schema_migrations` table; choose one, document). Define current schema version and migration steps while preserving existing idempotent migrations/old DB upgrades.
- When opening an existing populated DB with pending migrations:
  - create a pre-migration SQLite snapshot under `BACKUP_DIR` default `/data/backups` (or `path.dirname(dbPath)/backups`), filename includes versions/timestamp, mode/perms safe; retain bounded count (default 5 or configurable `MIGRATION_BACKUP_RETENTION`).
  - if snapshot creation fails, abort startup before schema changes with clear error (redacted).
  - apply forward-only migrations in a safe transaction/sequence, set schema version, log migration event (version from/to, backup path maybe; no secrets).
  - if migration fails, fail startup clearly; DB remains recoverable from pre-migration snapshot; document restore rollback procedure.
- New/empty DB initializes at current schema version directly (no unnecessary backup).
- Keep `openDb(dbPath, options?)` backwards compatible for existing callers/tests; tests can pass backupDir/logger options.
- Test upgrading from a representative older schema with data (e.g. pre-idempotency delivery columns or Phase 1/2 schema) to current: data preserved, version updated, backup exists/retention works, backup file valid; migration failure path (if practical via injected failure) and restore from snapshot verified.

## Load and failure testing

- Add `tests/phase11.test.ts` deterministic coverage:
  - Load/queue: enqueue multiple concurrent MCP/HTTP requests with fake Pi runner / worker concurrency 1; verify queue/state/order, idempotency under concurrent duplicate submissions, pagination/filter under volume, rate-limit boundaries/429 behavior, status/health counts.
  - Failure/recovery: worker crash/restart recovery, graceful shutdown requeue, process timeout/cancel, delivery failure preservation, artifact/SSE client cleanup/no hanging timers, DB read-only/error mapping and backup/migration failure paths where practical.
  - Keep runtime bounded (small counts, fake runner/local repos, no real provider/network).
- Add optional `scripts/load-smoke.mjs` Node CLI (no external deps) against a running manager (`MCP_AUTH_TOKEN`/base URL configurable) to submit N requests with configurable concurrency (respecting idempotency/rate limits), poll to completion or bounded time, verify health/status/list pagination, print summary and exit non-zero on failures; document usage/env. CI may run a small smoke or keep it documented/optional to avoid flakiness; deterministic tests run in CI.
- Add npm scripts for load smoke and maybe backup/restore/security checks; update README.

## Security review and launch checklist

- Add documentation under `docs/` (and link from README):
  - `docs/SECURITY_REVIEW.md`: threat model/assets, trust boundaries (MCP/UI auth, Pi YOLO container isolation, test asset SSRF/allowlist, secrets/`_FILE`, remote SSH key, backup sensitivity, GHCR image pull/retention, supply chain), implemented controls per Phase 7–11, residual risks (single instance/rate limit, in-memory SSE, best-effort DNS SSRF, no egress firewall, remote delivery no auto-retry, backup encryption external), review checklist.
  - `docs/PRODUCTION_DEPLOYMENT.md` or equivalent: render env/Compose, TLS/reverse proxy config notes (including SSE no-buffering), GHCR pull/login, SSH setup, backup/restore/migration runbook, update/rollback, monitoring/health endpoints.
  - `docs/LAUNCH_CHECKLIST.md`: go/no-go checklist with owners/sign-off boxes covering secrets/TLS, allowed hosts, auth tokens/passwords, SSH permissions/known_hosts, delivery mode test, backup + restore drill, migration backup, CI green + only latest GHCR image, container hardening/read-only smoke, rate limits/logs/health/status/SSE, load/failure tests, rollback plan, demo defaults guard.
- Automated checks:
  - `scripts/security-check.mjs` (or test) scanning tracked/source files for committed secrets/private keys/demo credentials in production templates, asserting Dockerfile/Compose hardening fields (non-root, read_only, cap_drop, no-new-privileges, no docker.sock, no baked secrets), and verifying production demo-default guard tests.
  - CI advisory `npm audit --omit=dev --audit-level=high` (non-blocking or documented advisory; avoid failing on transient audit/network issues unless desired; keep as advisory step).
  - Add tests for production guard, backup/restore, migration versioning/pre-backup, GHCR cleanup selection/retention logic (mocked fetch), CI/compose config assertions.

## Documentation updates

- README: Phase 11 deployment section, CI/CD/GHCR image/retention behavior, production Compose/runbook links, backup/restore/migration commands, security guard/demo mode, load smoke, security review/launch checklist links, `.env.production.example`.
- Update `.env.example` with `ALLOW_DEMO_MODE` and backup/migration env if added; `.dockerignore` ensure new docs/scripts not leaking unnecessary secrets, keep image app-source-free (copy only needed compiled scripts if CLI in dist/copy scripts carefully; do not copy `docs`/tests/data/secrets).
- Ensure existing demo workflow/tests remain working with explicit `ALLOW_DEMO_MODE=true`.

## Tests/verification and acceptance

1. GitHub Actions workflow valid syntax/step structure containing verify + GHCR build/push + retention cleanup + concurrency; cleanup script unit-tested (keeps only latest/current version, deletes old, pagination/error handling, no token logs); local `scripts/ci.sh` executable and passes.
2. Production Compose file builds/validates (`docker compose -f docker-compose.prod.yml config`), uses GHCR image, no demo-app/seed, hardened fields, required secrets; demo compose still works with `ALLOW_DEMO_MODE=true`.
3. Production startup guard rejects demo defaults under `NODE_ENV=production` unless `ALLOW_DEMO_MODE=true`; demo mode works; error messages safe/redacted.
4. Backup creates consistent SQLite snapshot + artifacts + test-repo with manifest/checksum/retention; restore verifies archive and restores working manager data in temp test; docs include schedule/restore; no plaintext secrets logged.
5. Schema versioning works for new/old DBs; pre-migration snapshot created before changes, bounded/retained, migration failure-safe behavior; upgrade preserves data; restore/rollback documented/tested.
6. Deterministic load/failure tests pass; optional load smoke script works against local/fake setup or documented invocation; no external dependency required.
7. Security review/deployment/launch checklist docs exist and are accurate; automated security/hardening checks pass; advisory audit configured in CI.
8. Final verification: `npm run typecheck`, `npm test` including new Phase 11 tests + all Phase 2–10 regressions, root/web builds, fixture E2E, `docker compose config` (demo + prod), Docker build + hardened read-only container smoke on alternate port (without touching existing 8787 demo), backup/restore smoke, migration upgrade smoke; report in `phases/phase_11_report.md`.
