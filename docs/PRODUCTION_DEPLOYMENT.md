# Production Deployment Guide

This guide covers single-host Docker Compose production deployment of the hardened manager image from GHCR. For a local single-host stack you can also build `docker-compose.yml`, which runs the same hardened manager service and requires real secrets.

## 1. Prerequisites

- Docker Engine 24+ with Compose v2 on Linux.
- A host with persistent storage for `/data` and an off-host encrypted backup destination.
- Pi provider API key, dashboard password, MCP bearer token (real non-empty values).
- DNS/hostname and TLS certificate (Caddy, Nginx, Traefik, etc.).
- Optional: SSH deploy key + `known_hosts` for `DELIVERY_MODE=remote`.

## 2. Container image from GHCR

CI publishes `ghcr.io/festoinc/ainella` on pushes to `main`, version tags `v*`, and `workflow_dispatch`:

- Tags include `latest`, immutable `sha-<commit>` (and tag/branch when applicable); the build digest is printed as the workflow output.
- Pull requests only verify/build/smoke the image and never push or prune.
- After a successful push, the cleanup job (`scripts/ghcr-cleanup.mjs`) keeps **only** the current/latest package version and deletes all older package versions. Cleanup uses the GitHub Packages REST API with `GITHUB_TOKEN` (`contents: read`, `packages: write`) and is serialized with a concurrency group so an older run cannot delete a newer image.
- The workflow must have permission to write/delete the package. If cleanup returns 404/permission errors, verify repository/org package write permissions and whether the package is linked to the repository under Settings → Packages.
- **Public image requirement:** GitHub Container Registry packages are private by default even when the linked repository is public, and GitHub's REST API does not support changing package visibility. After the first publish (or in repository **Packages → ainella → Package settings → Danger Zone → Change visibility**), set visibility to **Public** once. Subsequent workflow publishes to the same package retain public visibility and anonymous pulls work without credentials.

Pull the image (public; anonymous):

```bash
docker pull ghcr.io/festoinc/ainella:latest
```

If you temporarily use a private mirror/package, authenticate with a PAT that has `read:packages`:

```bash
echo "$GHCR_TOKEN" | docker login ghcr.io -u USER --password-stdin
docker pull ghcr.io/festoinc/ainella:latest
```

Pin a specific immutable image for production, e.g. `MANAGER_IMAGE=ghcr.io/festoinc/ainella:sha-<40-char-sha>` or `@sha256:<digest>`. Because retention deletes old GHCR versions, keep a local copy (`docker save`/`docker tag`) if you need a longer rollback window.

Manual cleanup:

```bash
GITHUB_TOKEN=<token with packages:write> GITHUB_REPOSITORY_OWNER=festoinc \
  node scripts/ghcr-cleanup.mjs --owner festoinc --owner-type org --package ainella --tag latest
# Add --digest sha256:<pushed digest> and/or --dry-run to inspect the selection first.
```

You can also re-run the `CI/CD` workflow via **Actions → CI/CD → Run workflow** (`workflow_dispatch`), which verifies, publishes and prunes. Package visibility is configured in GitHub Packages settings (public recommended for this public repository; one-time UI toggle as noted above).

## 3. Configure and start production Compose

```bash
cp .env.production.example .env
# Edit .env or inject secrets through your secret manager. Required:
#   UI_PASSWORD (or UI_PASSWORD_FILE pointing to a mounted read-only file)
#   MCP_AUTH_TOKEN (or MCP_AUTH_TOKEN_FILE)
#   PI_PROVIDER_API_KEY (or PI_PROVIDER_API_KEY_FILE)
#   TEST_ASSET_ALLOWED_HOSTS (fresh-DB bootstrap allowlist; Settings UI is authoritative after first seed)
docker compose -f docker-compose.prod.yml --env-file .env up -d
docker compose -f docker-compose.prod.yml ps
curl -fsS http://127.0.0.1:8787/healthz
```

Notes:

- `docker-compose.prod.yml` contains only the manager service: no `build` and no default credentials. It defaults `NODE_ENV=production`, `PROJECT_NAME=My Project`, `ALLOW_INSECURE_MCP=false`, `UI_PASSWORD=`/`MCP_AUTH_TOKEN=`/`PI_PROVIDER_API_KEY=` empty and `TEST_ASSET_ALLOWED_HOSTS=` empty so a **fresh** database fails startup until real configuration is supplied. Once the database has a persisted `settings.allowed_hosts` row (seeded on first start or edited in Settings → Allowed Test Asset Hosts), the persisted setting is authoritative and `TEST_ASSET_ALLOWED_HOSTS` may remain empty across restarts.
- The production startup guard refuses to start when `NODE_ENV=production` and insecure configuration (`ALLOW_INSECURE_MCP=true` or empty `UI_PASSWORD`/`MCP_AUTH_TOKEN`) is present. On a fresh database the manager also bootstraps one clean project named by `PROJECT_NAME` (default `My Project`) with an empty description and no scenarios, requests, test runs or artifacts; canonical `test_assets.yaml` starts empty (`version: 1`, `assets: []`). Existing databases keep their data.
- Hardening matches Phase 7: `user: node`, `read_only: true`, `cap_drop: ALL`, `security_opt: no-new-privileges:true`, pids/memory/CPU/shm limits, tmpfs `/tmp` + `/home/node` (mode 1777 so non-root `node` can write Pi/cache state), persistent `manager-data:/data`, no Docker socket, and only the manager port published (default `127.0.0.1:8787`; set `MANAGER_BIND_ADDRESS=0.0.0.0` only if your proxy runs on another host and network policy restricts access).
- Allowed hosts bootstrap: `TEST_ASSET_ALLOWED_HOSTS` only seeds the persisted `settings.allowed_hosts` setting when absent. Changes after initialization are made in the Settings tab and survive restarts; editing/compositing env later does not overwrite them. Malformed persisted settings fail startup clearly. The Settings add API rejects always-blocked metadata/link-local/unspecified/multicast IP literals and duplicate entries; deletion is blocked while a canonical `test_assets.yaml` asset still uses the host. Writes are protected by `RATE_LIMIT_SETTINGS_WRITES_PER_MINUTE` (default 30) in addition to the API bucket.
- Secret files must be readable by uid 1000 (`node`): e.g. `root:node` mode `0640` or owner `1000` mode `0400/0600`. Example mounts are in `docker-compose.prod.yml` comments; set `UI_PASSWORD_FILE=/run/secrets/ui_password`, `MCP_AUTH_TOKEN_FILE=/run/secrets/mcp_auth_token`, `PI_PROVIDER_API_KEY_FILE=/run/secrets/provider_api_key`.
- Volume permissions: the named `manager-data` volume is chowned to `node` (uid 1000) in the image build; if you bind-mount a host directory instead, ensure it is writable by uid 1000 (`chown -R 1000:1000 /path/to/data`). Do not mount application source or the Docker socket.

### Local vs production Compose

| Setting | Local Compose (`docker-compose.yml`) | Production (`docker-compose.prod.yml`) |
| --- | --- | --- |
| Services | `manager` only | `manager` only |
| Image | local `build: .` | `ghcr.io/festoinc/ainella:latest` (or pinned) |
| Credentials | required real env/`_FILE` values (empty template defaults) | required real env/`_FILE` values (empty template defaults) |
| Allowlist | explicit bootstrap `TEST_ASSET_ALLOWED_HOSTS` (fresh DB) then Settings UI persisted hosts | explicit bootstrap `TEST_ASSET_ALLOWED_HOSTS` (fresh DB) then Settings UI persisted hosts |
| Persistent data | local `manager-data:/data` volume | production `manager-data:/data` (backed up) |

## 4. TLS reverse proxy and SSE

Terminate TLS in front of the manager; do not publish HTTP to untrusted networks. Set `TRUST_PROXY` to match your proxy hop/address (default production template uses `loopback` for a proxy on the same host; use `1` or explicit proxy IP/CIDR for other topologies) so rate-limit client IPs are resolved correctly.

Example Caddy:

```caddyfile
manager.example.com {
  encode zstd gzip
  reverse_proxy 127.0.0.1:8787 {
    flush_interval -1
  }
}
```

Example Nginx notes:

```nginx
server {
  listen 443 ssl http2;
  server_name manager.example.com;
  # ssl_certificate / ssl_certificate_key ...

  location / {
    proxy_pass http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_buffering off;           # required for /api/stream SSE
    proxy_read_timeout 1h;         # allow long-lived SSE stream
  }
}
```

- Disable proxy buffering/compression breakage for `/api/stream`. The manager already sends `Cache-Control: no-cache, no-transform` and `X-Accel-Buffering: no`.
- Forward `X-Forwarded-For`/`X-Forwarded-Proto` and configure `TRUST_PROXY` accordingly.
- Expose only the reverse proxy port (443/80) publicly; firewall the manager port. `/healthz` is public for health probes; `/mcp`, `/api/*`, `/ui` require credentials.

## 5. Remote Git delivery and SSH permissions

For `DELIVERY_MODE=remote`:

1. Create a dedicated deploy key with write access to the pre-existing E2E remote repository.
2. Mount the key and `known_hosts` read-only, e.g. `- /etc/ainella/ssh:/data/ssh:ro` in `docker-compose.prod.yml` volumes, and set:
   - `TEST_REPO_SSH_KEY_PATH=/data/ssh/id_ed25519`
   - `TEST_REPO_SSH_KNOWN_HOSTS_PATH=/data/ssh/known_hosts`
   - `TEST_REPO_REMOTE_URL=git@github.com:org/e2e-tests.git`
   - `TEST_REPO_BASE_BRANCH=main`
3. Permissions: key mode `600` owned by uid 1000, or `root:node` mode `640`; `known_hosts` readable (e.g. `644`); directory readable/traversable by uid 1000. Never bake keys into the image or store them in DB/UI/logs.
4. The manager builds a non-interactive `GIT_SSH_COMMAND` with `BatchMode=yes`, `IdentitiesOnly=yes`, `StrictHostKeyChecking=yes`. Test delivery in staging before launch.

## 6. Backups

Backups include **the SQLite DB snapshot, `/data/artifacts`, and `/data/test-repo` (including `test_assets.yaml`, which may contain credentials)**. They exclude `workspaces`, `review-workspaces`, `pi-sessions` and `test-repo/node_modules` (reconstructable). The manager does not encrypt backups; store them off-host encrypted (e.g. `age`, `restic`, encrypted object storage).

Run inside the container (compiled CLI is in the image):

```bash
docker compose -f docker-compose.prod.yml exec manager node dist/backupCli.js backup
# or from the host with repo dependencies:
npm run backup -- --backup-dir /path/to/backups
# paths/retention can be set with DATA_DIR, DB_PATH, ARTIFACTS_DIR, TEST_REPO_PATH, BACKUP_DIR,
# BACKUP_RETENTION (default 7) or CLI flags (--data-dir, --db-path, --artifacts-dir,
# --test-repo-path, --backup-dir, --retention).
```

Each backup is a timestamped directory under `BACKUP_DIR` (default `<dirname(DB_PATH)>/backups`, i.e. `/data/backups`) containing:

- `database/manager.sqlite` — consistent online snapshot via `VACUUM INTO` from a read-only connection while the manager runs, integrity-checked;
- `artifacts/...` and `test-repo/...` with file modes;
- `manifest.json` — format/version, `createdAt`, schema version, included/excluded paths, per-file SHA-256/size/mode, totals;
- `manifest.sha256` — checksum of `manifest.json`.

Only after a successful new backup are old backups with the same prefix pruned to `BACKUP_RETENTION` (default 7). The CLI prints JSON summary paths/sizes/hashes only — never secret contents.

Scheduling examples:

Cron (daily 02:15, copy off-host encrypted):

```cron
15 2 * * * cd /opt/ainella && docker compose -f docker-compose.prod.yml exec -T manager node dist/backupCli.js backup >>/var/log/ainella-backup.log 2>&1 && restic -r s3:... backup /var/lib/docker/volumes/ainella_manager-data/_data/backups
```

Systemd timer:

```ini
# /etc/systemd/system/ainella-backup.service
[Unit]
Description=Ainella manager backup
[Service]
Type=oneshot
WorkingDirectory=/opt/ainella
ExecStart=/usr/bin/docker compose -f docker-compose.prod.yml exec -T manager node dist/backupCli.js backup

# /etc/systemd/system/ainella-backup.timer
[Unit]
Description=Daily Ainella backup
[Timer]
OnCalendar=*-*-* 02:15:00
Persistent=true
[Install]
WantedBy=timers.target
```

Enable with `systemctl enable --now ainella-backup.timer`. Copy/encrypt backup directories off-host (e.g. `age -r <recipient> backup` or restic). Test a restore drill periodically.

## 7. Restore

1. Stop the manager (required so the DB/WAL is not in use): `docker compose -f docker-compose.prod.yml stop manager`.
2. Verify/dry-run the backup first:
   ```bash
   docker compose -f docker-compose.prod.yml run --rm --no-deps --entrypoint node manager \
     dist/backupCli.js restore /data/backups/ainella-backup-<timestamp> --dry-run
   ```
3. Restore (inside the container or locally):
   ```bash
   docker compose -f docker-compose.prod.yml run --rm --no-deps --entrypoint node manager \
     dist/backupCli.js restore /data/backups/ainella-backup-<timestamp>
   # local: npm run restore -- /path/to/ainella-backup-<timestamp>
   # aliases: --target <backupDir>; options: --dry-run, --force, --backup-dir ...
   ```
   Restore verifies manifest/checksum and every file hash/size, checks the target DB is not locked/in use (refuses unless stopped or `--force`), creates a `ainella-pre-restore-<timestamp>` safety snapshot in `BACKUP_DIR` when existing data is present, restores DB/artifacts/test-repo preserving modes, removes stale SQLite `-wal`/`-shm` sidecars, and verifies DB `PRAGMA integrity_check` and schema version. Backups newer than the running manager's supported schema version are refused.
4. Start the manager: `docker compose -f docker-compose.prod.yml up -d`.
5. Verify `/healthz`, `/api/status`, request/artifact visibility and a small test request.

## 8. Schema migrations and rollback

Project description lifecycle (Phase 13): use MCP `get_project_description` (read-only, current single project description/content/timestamps, no side effects) before optionally updating it with `update_project_description` (plain-language managerial notes; worker structuring + architect fidelity review; replaces the single latest-only description with no versions/history; structured errors/idempotency preserved). The static `how_to_use_this_app` guide encourages saving important discoveries from planning/testing/review in plain language with no selectors/routes/test code/technical details/secrets.

The manager tracks schema version in SQLite `PRAGMA user_version` (current version: 8; see `CURRENT_SCHEMA_VERSION`/`SCHEMA_VERSION_HISTORY` in `src/db.ts`). Migration v7 adds the generic `settings` table (`settings_key_value`) used for persisted allowed hosts; migration v8 (`project_description_update_rename`) rewrites historical `save_project_description` request kinds and their idempotency tool metadata to `update_project_description` while preserving request/result/review/artifact data and idempotency uniqueness. v6/v7→v8 upgrades preserve data and create the pre-migration snapshot first. Migrations are forward-only and idempotent:

- New/empty DB initializes directly at the current version without a snapshot.
- Opening an existing populated DB with `user_version < current` creates a consistent pre-migration snapshot at `<BACKUP_DIR>/pre-migration-v<from>-to-v<to>-<timestamp>.sqlite` (default `BACKUP_DIR` is `<dirname(DB_PATH)>/backups`, i.e. `/data/backups`) before any schema changes.
- Snapshot failure aborts startup clearly before schema changes. Snapshot retention is bounded by `MIGRATION_BACKUP_RETENTION` (default 5, oldest pruned).
- Pending steps run inside a transaction; on failure changes are rolled back and startup fails with a clear error naming the snapshot path. Refuses to open a DB from a newer unsupported schema version.
- Version transitions are logged (`schema_migrated` event with from/to versions and backup path; no secrets). On first startup after upgrading past v7, `settings.allowed_hosts` is seeded from `TEST_ASSET_ALLOWED_HOSTS` (or the non-production `localhost,127.0.0.1` fallback) if absent; existing persisted settings are not overwritten.

Rollback policy is **restore the pre-migration snapshot** (or a full backup): stop the manager, copy the `pre-migration-*.sqlite` snapshot over `/data/manager.sqlite` (remove `-wal`/`-shm`), start the previous image version. The restore CLI can also restore a full backup directory. Take an on-demand backup before upgrades, especially before a version tag deployment.

## 9. Updates and rollback

Update:

```bash
docker pull ghcr.io/festoinc/ainella:latest
docker compose -f docker-compose.prod.yml up -d
docker compose -f docker-compose.prod.yml logs -f manager
```

Before updating, run a backup. After updating, verify `/healthz`, `/api/status`, SSE, and a queued test request. Roll back by pinning the previous image digest/tag (`MANAGER_IMAGE=ghcr.io/festoinc/ainella@sha256:...`) or restoring the pre-upgrade backup/pre-migration snapshot if a schema change was applied.

## 10. Monitoring and ops

- Health probe: `GET /healthz` (public, 503 on DB failure) — inspect queue/worker/database fields.
- Status: `GET /api/status` (Basic Auth) — worker/recovery/queue/delivery/rate-limit/logging state, no secrets/paths.
- Logs: structured JSON lines on stdout (`docker compose logs`), redacting configured secrets/credentials. No log files are written (read-only rootfs safe).
- Operational checks: disk usage for `/data` and backups, container healthcheck, worker queue age, 429 rate-limit counts, backup freshness, GHCR cleanup workflow success, TLS certificate expiry.
- Run `scripts/security-check.mjs` and optional external vulnerability scans on your cadence.
