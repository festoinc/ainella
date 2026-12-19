# Production Launch Checklist (Go/No-Go)

Record owner/date/evidence for each item. All critical items must be checked before go-live; mark any exception explicitly and obtain sign-off.

## Configuration and secrets

- [ ] `NODE_ENV=production`, `ALLOW_INSECURE_MCP=false` verified in production `.env`/Compose.
- [ ] Real non-empty `UI_PASSWORD` (or `UI_PASSWORD_FILE`) and `MCP_AUTH_TOKEN` (or `MCP_AUTH_TOKEN_FILE`) provided; files read-only and readable by uid 1000 (`node`).
- [ ] Real `PI_PROVIDER_API_KEY` (or `PI_PROVIDER_API_KEY_FILE`) provided; provider/model verified.
- [ ] Allowed hosts explicit, minimal and compatible with canonical `test_assets.yaml`/template: fresh production DB has non-empty bootstrap `TEST_ASSET_ALLOWED_HOSTS` (or persisted `settings.allowed_hosts` in existing DB verified via Settings → Allowed Test Asset Hosts; wildcard matches subdomains only, not apex; in-use hosts cannot be deleted until assets change).
- [ ] Secrets not committed, not baked into image, not present in logs/backups policy exceptions.
- [ ] Production startup guard verified (startup rejects empty secrets or `ALLOW_INSECURE_MCP=true` with a safe error; no mode bypasses real secrets or explicit allowlist bootstrap).
- [ ] Clean first-run bootstrap verified (`PROJECT_NAME` default project with empty description and zero scenarios/requests/runs/artifacts; canonical empty `test_assets.yaml`).

## Network, TLS and container hardening

- [ ] TLS reverse proxy configured with valid certificate; HTTP redirects to HTTPS; only proxy ports exposed publicly.
- [ ] Manager port bound to localhost (`MANAGER_BIND_ADDRESS=127.0.0.1`) or firewall restricted; `/healthz` probe works.
- [ ] `TRUST_PROXY` matches proxy topology; rate-limit client IPs verified (`X-Forwarded-For`).
- [ ] Reverse proxy disables buffering and has long read timeout for `/api/stream` SSE; headers `no-cache, no-transform`/`X-Accel-Buffering: no` observed.
- [ ] Container running as non-root `node`, `read_only: true`, `cap_drop: ALL`, `no-new-privileges:true`, pids/memory/CPU/shm limits, tmpfs `/tmp` + `/home/node` (mode 1777 so non-root `node` can write Pi/cache state), no Docker socket, only manager port published (inspect `docker inspect`/Compose config).
- [ ] `/data` volume owned/writable by uid 1000; persistent storage sized and monitored.

## Auth, delivery and functional smoke

- [ ] `/mcp` bearer auth enforced (401 without/wrong token, Basic Auth alone rejected); `/api/*`, `/ui` Basic Auth enforced; `/healthz` public only.
- [ ] SSH remote delivery setup: dedicated deploy key + `known_hosts` mounted read-only with mode 600/uid 1000 (or root:node 640); non-interactive strict host checking; push/delivery tested against staging remote.
- [ ] End-to-end request through MCP → worker → architect → test run → delivery verified in staging/production; artifacts and UI pages render.
- [ ] `scripts/load-smoke.mjs` run against deployed manager with configurable token/UI credentials; health/status/pagination and request completion verified with zero failures.
- [ ] Rate limits/log levels reviewed; `LOG_LEVEL=info`, `LOG_FORMAT=json`; logs/metrics/health monitoring and alerts configured; no secrets in logs.

## Backups, migrations and rollback

- [ ] Backup schedule (cron/systemd timer) configured; backup directory writable; retention `BACKUP_RETENTION=7` (or approved value) verified.
- [ ] Backup copied off-host and encrypted externally (age/restic/etc.) — backups contain credentials (`test_assets.yaml`) and are not encrypted by the manager.
- [ ] Restore drill completed from a real backup using `--dry-run` then restore (manager stopped/locked check, safety snapshot, integrity/schema verification) and app verified.
- [ ] Pre-upgrade backup taken; `MIGRATION_BACKUP_RETENTION`/`BACKUP_DIR` writable; automatic pre-migration snapshot + failure/rollback procedure understood and documented.
- [ ] Rollback plan approved: previous immutable image digest/local image copy retained and/or restore from backup/pre-migration snapshot. Note GHCR retention keeps only latest, so old registry versions are not available.

## CI/CD, image and GHCR

- [ ] GitHub Actions CI green on `main`/release tag (Node 24 typecheck, tests, build, advisory audit, security-check, Docker build/PR hardened smoke).
- [ ] GHCR publish on `main`/`v*`/dispatch verified; workflow permissions `contents: read` + `packages: write`; PRs build only (no push/cleanup).
- [ ] Cleanup job/`scripts/ghcr-cleanup.mjs` retains only the current/latest package version; concurrency serialization verified; no token logged.
- [ ] GHCR package visibility set to **Public** in GitHub package settings (one-time UI setting; REST API does not support it), and anonymous `docker pull ghcr.io/festoinc/ainella:latest` verified on a clean host without `docker login`.
- [ ] Image digest/tag pinned for deployment; container hardening and read-only smoke passed on an alternate port with temporary non-secret values.

## Quality and security sign-off

- [ ] `npm run typecheck`, `npm test` (Phase 2–14), `npm run build`, `docker compose -f docker-compose.prod.yml config`, `scripts/ci.sh`, `scripts/security-check.mjs` all pass.
- [ ] Phase 11 deterministic load/failure suite green (worker concurrency 1, concurrent MCP/idempotency, pagination/filter, rate limits, shutdown/crash recovery, delivery failure evidence, SSE/artifact cleanup, DB/artifact failure paths), Phase 12 Settings/allowed-hosts suite green (persistence/restart, env seed vs persisted authority, dynamic Test Assets/workspace validation, v6/v7→v8 migration, rate limit/SSE/audit, Settings UI build), Phase 13 project-description lifecycle suite green (get/update description, rename absence of old MCP tool, migration preserving historical data/idempotency, static usage guidance, worker/architect prompts, UI kind/label wiring), and Phase 14 removal/clean-bootstrap suite green (no legacy files/identifiers/defaults, clean project bootstrap, empty assets, generic template and docs alignment).
- [ ] `docs/SECURITY_REVIEW.md` reviewed; residual risks accepted (single instance, in-memory rate limit, best-effort DNS SSRF, no egress firewall, Pi YOLO container boundary, no built-in backup encryption, no automatic remote-delivery retry, latest-only description with no version history).
- [ ] Optional external container/dependency scan/penetration test completed or explicitly deferred by owner.

## Sign-off

| Role | Name | Decision (Go / No-Go) | Date | Signature/Notes |
| --- | --- | --- | --- | --- |
| Engineering owner |  |  |  |  |
| Operations/SRE |  |  |  |  |
| Security reviewer |  |  |  |  |
| Product owner |  |  |  |  |
