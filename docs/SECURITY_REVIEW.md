# Security Review — Remote AI Manager

This review covers the single-host manager deployment through Phase 14 (production MCP/API, UI, Settings-managed allowed hosts, worker isolation, delivery, backup/restore, migrations, image publishing and launch guardrails). It is an engineering threat model and control checklist, not a third-party penetration test or container vulnerability scan.

## 1. Assets and sensitivity

| Asset | Location | Sensitivity |
| --- | --- | --- |
| Dashboard/MCP credentials | env or mounted `*_FILE` secrets | High — grant queue/worker control |
| Pi provider API key | env or `PI_PROVIDER_API_KEY_FILE` | High — billable provider access |
| Test asset credentials | `test_assets.yaml` under test repo / editor | High — target application credentials, copied into worker workspaces |
| Request inputs, results, artifacts, test output | SQLite DB + `/data/artifacts` | Medium/High — may include application/test data |
| Test repository and Git history | `/data/test-repo` (incl. `.git`) | Medium — review/delivery state; may include credentials in `test_assets.yaml` |
| SSH delivery key + `known_hosts` | read-only mount, e.g. `/data/ssh` | High — push access to remote E2E repo |
| Backups | `/data/backups` or host backup mount | High — contain DB, artifacts, `test_assets.yaml` credentials; **not encrypted by the manager** |
| Provider/Pi worker subprocess | inside manager container | Runs Pi YOLO tools — assume untrusted code execution within container boundary |
| Published container image | `ghcr.io/festoinc/ainella` | Medium — supply chain; GitHub Actions + GITHUB_TOKEN publishes |

## 2. Threat model and trust boundaries

1. **Internet/client → TLS reverse proxy → manager HTTP (`/mcp`, `/api`, `/ui`)**
   - Untrusted clients can submit MCP requests or attempt UI/API access if exposed.
   - Controls: bearer token for `/mcp`, HTTP Basic Auth for UI/static/`/api/*`, constant-time credential comparison, TLS termination at a reverse proxy, only the manager port published on localhost by default.
2. **Manager → worker/architect subprocess (Pi)**
   - Worker executes Pi with YOLO permissions/tools against a disposable E2E test-repo worktree, not application source.
   - Controls: container is non-root `node`, read-only root filesystem, `cap_drop: ALL`, `no-new-privileges`, no Docker socket, resource limits, only `/data` writable (plus tmpfs). Manager/provider/MCP/UI secrets are stripped from child env; only the mapped provider key is passed to Pi.
3. **Worker/test code → test assets / network**
   - Tests/worker may reach URLs from `test_assets.yaml` and the broader container network.
   - Controls: persisted `settings.allowed_hosts` allowlist seeded once from `TEST_ASSET_ALLOWED_HOSTS` (authoritative after initialization), Settings UI/API add/delete with Basic Auth, in-use deletion protection, canonicalization/validation, userinfo rejection, always-blocked link-local/metadata/unspecified/multicast/reserved addresses, optional DNS resolution validation, live workspace re-validation. No egress firewall is provided; run the container on a restricted host/network if needed.
4. **Manager → Git remote (remote delivery)**
   - SSH key must not leak into logs/DB/API or image.
   - Controls: read-only mounted key/known_hosts, non-interactive `BatchMode=yes`/`StrictHostKeyChecking=yes`, sanitized remote URLs, no force push, errors redacted.
5. **Operator → backups / restore**
   - Backups contain credentials and full state; restore destroys current state.
   - Controls: backup directory mode/temp staging, manifest checksums and file hashes, online SQLite snapshot + integrity check, pre-restore safety snapshot (unless `--force`), target lock check requiring stopped manager/`--force`, post-restore integrity/schema verification. Encryption/offsite storage is external (e.g. `age`, `restic`, encrypted disk).
6. **Migration / upgrade**
   - Opening an older DB changes schema; a failed migration must not leave unrecoverable state.
   - Controls: explicit `PRAGMA user_version` (current version 8), forward-only idempotent steps in one transaction, automatic pre-migration SQLite snapshot (default `/data/backups`, keep 5) before changes, startup abort if snapshot fails, refuse newer-than-supported schema, rollback by restoring snapshot.
7. **CI/CD → GHCR**
   - Compromised workflow/token could publish or delete images.
   - Controls: least-privilege `contents: read` + job-scoped `packages: write`, no registry push on PRs, `GITHUB_TOKEN` only, cleanup script never logs tokens, serialized cleanup concurrency group, retention keeps the current/latest digest/tag only.

## 3. Implemented controls (Phases 7–11)

- **Authentication/authorization:** `/mcp` single bearer token (constant-time hash comparison, `WWW-Authenticate: Bearer`), dashboard/static/`/api/*` Basic Auth (`WWW-Authenticate: Basic`), public `/healthz` only; no unauthenticated write path.
- **Secret handling:** `UI_PASSWORD_FILE`, `MCP_AUTH_TOKEN_FILE`, `PI_PROVIDER_API_KEY_FILE` precedence with trailing newline trim; unreadable/empty files fail without content; secrets redacted from structured logs, errors, events, artifacts, test reports, API responses and child environments. Production template has empty placeholders only; no secrets baked into image.
- **Production startup guard:** `NODE_ENV=production` rejects `ALLOW_INSECURE_MCP=true` and empty `UI_PASSWORD`/`MCP_AUTH_TOKEN` at config/runtime startup with safe messages naming offending settings only. There is no mode that bypasses real secret and explicit allowed-host bootstrap requirements. Both local and production Compose files use empty secret placeholders and require real values.
- **Input/API hardening:** structured error envelopes, body size limits, query/path/schema validation, pagination cursors, idempotency conflict handling, in-memory rate limits for MCP/API/Test Assets/Settings writes with `TRUST_PROXY` support, security headers/Basic/Bearer challenges.
- **Settings/allowed hosts:** authenticated `GET/POST/DELETE /api/settings/allowed-hosts` with canonicalization, duplicate/blocked-IP validation, in-use `CONFLICT`, dedicated write rate limit, structured `settings_audit` logs (no secrets) and SSE `settings` refresh hints. Persisted `settings` table (schema v7+) is authoritative; malformed values fail clearly; fresh production DBs require bootstrap env.
- **SSRF / test assets:** allowlist enforcement on save, canonical read/startup and workspace copy; blocks userinfo, metadata/link-local/loopback unless explicitly allowed, DNS-resolution checks where feasible.
- **Container/runtime hardening:** non-root `node`, `read_only: true`, `cap_drop: ALL`, `no-new-privileges:true`, pids/memory/CPU/shm limits, tmpfs `/tmp` + `/home/node` (mode 1777 so non-root `node` can write Pi/cache state), persistent `/data` only, no Docker socket, no app source/tests/docs in image, single published manager port, healthcheck.
- **SSE/live operations:** authenticated stream, no-store/no-transform/no-buffering headers, in-process cleanup on disconnect/stop, no secrets in hints.
- **Backups/restore:** online SQLite snapshot (`VACUUM INTO` from read-only connection) + artifacts + test-repo (incl. `test_assets.yaml`), excludes workspaces/review-workspaces/pi-sessions (and `node_modules`), manifest with schema version/file hashes/sizes + checksum, bounded retention default 7 pruned only after success, restore verify/manifest/checksum/dry-run/active-lock check/safety snapshot/integrity/schema verify. Logs never include file contents or credentials.
- **Migrations:** versioned forward-only migrations with pre-migration snapshot + retention, transactional apply, failure rollback + clear startup error with snapshot path. Schema v8 rewrites historical `save_project_description` request kinds/idempotency tool metadata to `update_project_description` in place while preserving data/reviews/artifacts and uniqueness.
- **Project description lifecycle (Phase 13):** read-only MCP `get_project_description` (no arguments, no request/event side effects) returns only the current single project's description/content/timestamps (no config/secrets/paths; structured `NOT_FOUND` when no project); `update_project_description` requires plain-language `raw_input` validation, queues worker + architect review, replaces the single latest-only description only on approval, and keeps idempotency/conflict/error semantics. The old tool is removed and historical rows migrate safely. Usage guidance directs managers to record important discoveries in plain language and never include credentials, selectors/routes, test code or technical implementation steps.
- **Clean bootstrap and legacy-asset guard:** first startup creates one neutral single project from `PROJECT_NAME` (default `My Project`) with an empty description and no scenarios/requests/runs/artifacts, unless a project already exists; canonical `test_assets.yaml` defaults to `version: 1, assets: []`. Test Assets host fallback is `localhost,127.0.0.1`; production still requires an explicit bootstrap allowlist on a fresh DB. `scripts/security-check.mjs` fails if legacy fixture paths, seed/mode identifiers, default credentials, or removed UI labels return, and `tests/phase14.test.ts` guards the same regression surface.
- **CI/security automation:** Actions verify (Node 24 typecheck/tests/build), advisory `npm audit --omit=dev --audit-level=high`, Docker build/PR hardened smoke with temporary generic values, GHCR publish on main/tags/dispatch, testable cleanup script, `scripts/ci.sh`, `scripts/security-check.mjs`, deterministic Phase 11 load/failure tests.

## 4. Residual risks and limitations

- **Single instance:** in-memory rate limiter, SSE hints and worker queue serialization are per-process; no HA/multi-replica support. Backup restore requires stopping the single manager.
- **Rate limits:** in-memory fixed-window per principal+IP; not shared across replicas and reset on restart. `TRUST_PROXY` must be configured correctly or IP-based keys can be spoofed/misattributed.
- **SSRF/DNS:** allowlist and literal checks always apply; DNS resolution validation is best-effort/bounded and DNS rebinding is not fully prevented. No egress firewall is enforced by the manager or Compose; container network access is broad. Run on a segmented network if test assets are sensitive.
- **Pi permissions:** Pi runs with YOLO tools inside the container by design; container boundary is the isolation layer. Do not mount extra host paths or the Docker socket into the manager container.
- **Test Assets API:** authenticated `GET /api/test-assets` intentionally returns full credentials for editing; anyone with dashboard credentials can read/modify them.
- **Secrets at rest:** SQLite/artifacts/test repo/backups are unencrypted by the manager; rely on host disk encryption, file permissions and external encrypted backup storage.
- **Backup encryption/retention:** no built-in archive encryption; copying off-host and encrypting is an operator responsibility. Retention counts only backups with the same prefix in `BACKUP_DIR`.
- **Remote delivery:** no automatic retry after push failure; operator must inspect redacted evidence and retry/resubmit. SSH key host verification relies on mounted `known_hosts`.
- **Supply chain:** image base/Pi/Chromium/npm dependencies are pinned as able, but no Trivy/SBOM/signing/attestation or third-party penetration test is included in this phase. Perform optional external image/dependency scans and signing if required by policy.
- **GHCR cleanup:** relies on GitHub Packages REST API behavior/permissions and `GITHUB_TOKEN` package write/delete access; package visibility and collaborator permissions are repository/org settings. Cleanup keeps one current/latest version and deletes all other versions, including historical tags — rollback therefore requires retaining a local image/digest copy if history is needed.
- **GHCR package visibility:** package visibility is a GitHub package-settings control (not mutable via REST API); this public repository's image should be set to Public once so production hosts can pull anonymously. If kept private, production hosts must `docker login ghcr.io` with a PAT having `read:packages`.
- **UI/API transport:** HTTP Basic/Bearer credentials are only as safe as the TLS reverse proxy. Never expose the manager directly over plain HTTP to untrusted networks.

## 5. Review checklist

- [ ] `NODE_ENV=production`, `ALLOW_INSECURE_MCP=false`, real non-empty `UI_PASSWORD` and `MCP_AUTH_TOKEN` provided via env or read-only `_FILE`.
- [ ] TLS reverse proxy configured; only localhost manager port exposed by Compose; HTTP→HTTPS redirect; SSE buffering disabled.
- [ ] Allowed hosts minimal and compatible with canonical `test_assets.yaml`: fresh production DB seeded from explicit `TEST_ASSET_ALLOWED_HOSTS`; existing DB with persisted Settings hosts may leave env empty; wildcards match subdomains only (not apex).
- [ ] SSH key/known_hosts mounted read-only with restrictive permissions (key mode 600/uid 1000 or root:node 640); never baked into image.
- [ ] Container runs non-root, read-only rootfs, dropped caps, no-new-privileges, limits/tmpfs, no Docker socket.
- [ ] Backups scheduled off-host, encrypted externally; restore drill completed and understood that backups contain credentials.
- [ ] Migration pre-snapshot directory writable and retained; rollback procedure documented (restore snapshot).
- [ ] CI green; only latest GHCR image retained; CPU/memory/disk/error monitoring and alerting in place.
- [ ] Optional external vulnerability scan/penetration test completed for your risk profile.
