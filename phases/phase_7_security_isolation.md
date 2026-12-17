# Phase 7 — Security & Isolation

## Goal

Harden the manager's authentication, secret handling, URL/asset boundaries and container isolation without changing Pi's YOLO-in-container execution model. Protect the dashboard and its writable Test Assets area, require strong MCP auth, support file-based secrets, enforce test-asset host allowlisting / SSRF protections, and harden the Docker runtime boundary.

## Decisions locked

- **UI auth:** HTTP Basic Auth for dashboard pages, static assets and all `/api/*` routes using `UI_USERNAME` and `UI_PASSWORD` (with `_FILE` support). `/healthz` remains public. `/mcp` remains bearer-token protected (no Basic Auth on `/mcp`). Browser's native Basic Auth prompt is sufficient; no custom login UI.
- **MCP auth:** require non-empty bearer token; use constant-time comparison; single token for now; empty token is rejected unless an explicit `ALLOW_INSECURE_MCP=true` dev opt-out is set. Demo Compose may keep a demo default token but production must configure a real token.
- **Test Assets credentials:** keep the existing alternative behavior — authenticated `GET /api/test-assets` may return full credential values so the editable form keeps working. UI auth protects access; no masked/write-only redesign in this phase.
- **Secret injection:** support `*_FILE` variants for secret env vars (`PI_PROVIDER_API_KEY_FILE`, `MCP_AUTH_TOKEN_FILE`, `UI_PASSWORD_FILE`) with normal env fallback; file contents trimmed of trailing newline; no secret logging.
- **URL allowlist / SSRF protection:** add `TEST_ASSET_ALLOWED_HOSTS` allowlist validation (exact hosts or domain suffix patterns), reject URLs with embedded credentials, and always block link-local/cloud-metadata/unspecified/multicast addresses. Demo defaults allow `demo-app`, `localhost`, `127.0.0.1`; production requires explicit config. Direct_Testing mutations remain allowed per Phase 4.
- **Pi permissions:** keep YOLO permissions inside the container; do not disable Pi tools/extensions/skills/MCP. Harden the container boundary instead (non-root, capabilities, no-new-privileges, resource limits, read-only rootfs with writable data/tmpfs where verified, no Docker socket, no extra host mounts).
- **Network:** standard container networking is acceptable for now; expose only the manager port needed for UI/MCP; keep internal demo app not publicly published; document the container isolation boundary.

## Authentication

### Dashboard / API Basic Auth

Configure:

```text
UI_USERNAME=admin
UI_PASSWORD=...
UI_PASSWORD_FILE=...
```

Behavior:

- Apply Basic Auth middleware to all dashboard/static/UI routes (`/`, `/ui`, assets) and `/api/*`.
- Exempt `/healthz` and `/mcp` (MCP has its own bearer auth).
- Validate the `Authorization: Basic ...` header; decode username/password; compare using constant-time comparison (e.g. SHA-256 digest + `timingSafeEqual` or equivalent) to avoid timing leaks.
- On missing/invalid credentials return `401` with `WWW-Authenticate: Basic realm="Remote AI Manager"`.
- `UI_PASSWORD` is required non-empty at startup; `UI_USERNAME` defaults to `admin`. For local demo Compose, pass a default demo password (documented as insecure/change-me); `.env.example` documents values.
- Support `UI_PASSWORD_FILE`; when set, read password from file (trim trailing `\r\n`), with clear error if unreadable/empty. Never log password.
- Keep HTTP Basic over HTTPS/reverse proxy in production; document that TLS termination belongs in front of the manager.

### MCP bearer auth hardening

Configure:

```text
MCP_AUTH_TOKEN=...
MCP_AUTH_TOKEN_FILE=...
ALLOW_INSECURE_MCP=false
```

Behavior:

- Resolve `MCP_AUTH_TOKEN` / `MCP_AUTH_TOKEN_FILE` at startup.
- Require non-empty token unless `ALLOW_INSECURE_MCP=true` (explicit dev-only escape hatch; default false); fail startup with clear error if missing/empty.
- Compare presented bearer token to configured token using constant-time comparison.
- Return `401` JSON-RPC error with `WWW-Authenticate: Bearer` on invalid/missing token.
- Keep single-token model; no rotation/multiple tokens in Phase 7.
- Compose may use `${MCP_AUTH_TOKEN:-demo-token}` for demo; README warns to replace in production.

## Secret injection

Add file-resolution support for secret config values:

- `PI_PROVIDER_API_KEY` / `PI_PROVIDER_API_KEY_FILE`
- `MCP_AUTH_TOKEN` / `MCP_AUTH_TOKEN_FILE`
- `UI_PASSWORD` / `UI_PASSWORD_FILE`

Rules:

- If a `*_FILE` variable is set, read that file; trim trailing newline/CR; use its contents. Document/define precedence clearly (`_FILE` takes precedence when present; otherwise env value).
- If a configured secret file is unreadable/empty, fail startup or validation clearly without printing contents.
- Resolved raw secret values must be redacted from logs, errors, stderr, events, artifacts, API responses and request records.
- Existing `PI_PROVIDER_API_KEY` child mapping (`OPENCODE_API_KEY` for opencode-go) and env stripping stay intact; child test process must not receive manager/provider secrets.
- Document Docker secrets / mounted-file examples in README/Compose comments; do not bake secrets into images or commit `.env`.

## Test asset URL allowlist / SSRF protection

Configure:

```text
TEST_ASSET_ALLOWED_HOSTS=demo-app,localhost,127.0.0.1
```

Rules:

- Comma-separated list; trim/lowercase entries. Support:
  - exact hostname/IP entries (e.g. `demo-app`, `localhost`, `127.0.0.1`)
  - subdomain/wildcard suffix entries (e.g. `*.example.com` or `.example.com` — define and document one canonical form)
- In production (`NODE_ENV=production`), require explicit allowlist; in local/dev fallback to demo hosts `demo-app,localhost,127.0.0.1` for convenience. Compose passes the demo default explicitly.
- Validate test asset URLs:
  - on `PUT /api/test-assets` save
  - when reading canonical test_assets.yaml at startup
  - when copying/validating workspace test assets before worker/architect runs
- Validation checks:
  - URL protocol must be http/https (existing)
  - reject URLs containing username/password/userinfo
  - hostname must match allowlist
  - parse literal IPs and root domains and block always-disallowed ranges:
    - link-local IPv4 `169.254.0.0/16` and cloud metadata `169.254.169.254`
    - IPv6 link-local `fe80::/10` and metadata/loopback-equivalent special addresses such as `fd00:ec2::254`
    - unspecified `0.0.0.0`/`::`, multicast ranges
    - loopback (`127.0.0.1`/`::1`) allowed only if explicitly allowlisted (demo allows it)
  - where feasible resolve hostname and block if resolved to disallowed link-local/metadata ranges; do not block private Docker/network addresses needed by internal apps unless disallowed by allowlist.
- Return clear validation errors (asset id/host) without echoing credentials.
- Existing Test Assets UI shows validation errors; update UI copy if needed to mention allowlist.
- Direct_Testing mutations remain allowed; this phase only constrains destinations/URL safety.

## Container hardening and Pi permissions

Keep Pi YOLO permissions inside the container as decided. Harden runtime boundary in Dockerfile/Compose:

- Ensure non-root `node` user (already present).
- Compose manager service hardening:
  - `cap_drop: ["ALL"]`
  - `security_opt: ["no-new-privileges:true"]`
  - `pids_limit` (adequate for Node + Playwright Chromium processes)
  - memory / CPU limits (configurable via env with sensible defaults)
  - `shm_size` adequate for headless Chromium (e.g. 1gb) if needed
  - `read_only: true` root filesystem where compatible, with writable `/data` volume and tmpfs `/tmp` (plus any verified required writable runtime temp/cache paths under tmpfs or `/data`); verify Node, Pi CLI, Playwright/Chromium, git and tests still work in the read-only container. If a specific runtime path must be writable, mount it as tmpfs or under `/data` documented.
  - no Docker socket mount; no host application source mounts; only `/data` volume and optional read-only SSH key mount.
  - only manager port published (`8787`/configured); demo app remains internal `expose` only.
  - standard container networking (no egress firewall/proxy in this phase); document isolation boundary.
- Keep existing read-only SQLite UI API connection (`PRAGMA query_only=ON`) and separate write logic.
- Keep manager image free of application source.
- Document security limitations and deployment recommendations (TLS reverse proxy, non-root volume permissions, SSH key mode 600, replace demo tokens/passwords).

## Tests planned

Add `tests/phase7.test.ts` and update helpers/config:

1. UI Basic Auth:
   - `/api/overview`, `/api/test-assets`, `/ui`, `/` require Basic Auth; missing/wrong credentials → 401 with `WWW-Authenticate`.
   - correct credentials allow access; `/healthz` and `/mcp` do not require Basic Auth (MCP still requires bearer).
   - constant-time-ish comparison code path tested; `UI_PASSWORD_FILE` loaded; missing UI_PASSWORD fails config/startup clearly.
   - existing API tests updated with auth headers via helper.
2. MCP auth:
   - empty token rejected at config/startup unless `ALLOW_INSECURE_MCP=true`; valid/invalid token behavior; constant-time comparison path; `MCP_AUTH_TOKEN_FILE` loaded; 401 has bearer challenge.
3. Secret file injection/redaction:
   - `_FILE` values loaded for provider key/MCP token/UI password, trailing newlines trimmed; precedence vs env documented/tested; unreadable/empty file errors clearly without content; resolved secrets redacted from logs/errors/events/artifacts/API/requests; child test process doesn't receive provider/MCP secrets.
4. URL allowlist/SSRF:
   - allowed exact hosts and wildcard suffix; non-allowlisted host rejected on PUT and workspace validation.
   - credentials/userinfo URL rejected.
   - link-local/metadata/unspecified/multicast literal IP hosts blocked even if wildcard; loopback allowed only when explicitly allowed.
   - existing demo assets valid with default demo allowlist; production missing allowlist fails clearly.
   - error messages clear, no credentials echoed.
5. Test Assets auth/exposure:
   - unauthenticated GET/PUT rejected; authenticated GET continues returning full credential values (alternative choice) and PUT works; existing UI form behavior unchanged.
6. Container hardening verification:
   - Dockerfile/Compose config includes `cap_drop: ALL`, `no-new-privileges`, limits, read-only/tmpfs, no Docker socket; container starts non-root and health endpoint/API/MCP/Playwright command smoke works under read-only rootfs if feasible; document any required writable tmpfs.
   - verify manager image has no app source and no baked secrets.
7. Existing Phase 2–6 tests (57 tests) remain green with updated auth/config helpers.

## Acceptance criteria

1. All dashboard pages and `/api/*` routes require configured Basic Auth; `/healthz` remains public; `/mcp` keeps bearer auth.
2. `UI_PASSWORD`/`UI_PASSWORD_FILE`, `MCP_AUTH_TOKEN`/`MCP_AUTH_TOKEN_FILE`, `PI_PROVIDER_API_KEY`/`PI_PROVIDER_API_KEY_FILE` resolve securely; empty MCP token fails unless explicit insecure flag; secrets never appear in logs/artifacts/API/DB.
3. MCP bearer and Basic Auth comparisons are constant-time; errors include correct auth responses; single token requirement documented.
4. Test asset URLs validated against allowlist, reject userinfo, block link-local/metadata/unspecified/multicast addresses; allowlist behavior works on save/read/workspace validation; demo defaults work; production requires explicit allowlist.
5. Authenticated Test Assets GET still returns full credentials for editing as chosen; unauthenticated access denied; existing UI flow works.
6. Pi remains YOLO inside container; container hardening applied/verified (non-root, capabilities dropped, no-new-privileges, resource limits, read-only rootfs+tmpfs/writable data, no Docker socket, only manager port published).
7. Manager image remains free of application source and baked secrets; docs cover TLS/reverse-proxy/SSH key/demo credential warnings.
8. Existing Phase 2–6 functionality/tests, typecheck, frontend build, fixture E2E tests and Docker/compose verification remain green.

## Implementation checklist

1. Config resolution for UI credentials, MCP token, `_FILE` secret support, allowlist hosts, and startup validation defaults/errors.
2. Basic Auth middleware and MCP bearer hardening/constant-time comparisons; exempt routes `/healthz`, `/mcp` appropriately; update static/API ordering.
3. Add `TEST_ASSET_ALLOWED_HOSTS` parsing/validation including URL/userinfo and disallowed IP ranges; wire into test asset save/read/workspace paths and UI error presentation.
4. Keep Test Assets full credential GET behavior behind auth; update docs/tests.
5. Secret redaction coverage across new secret values and file-loaded values; verify child env filtering.
6. Dockerfile/Compose hardening (cap drop, no-new-privileges, limits, read-only/tmpfs/shm, no socket, port exposure) and verify container runtime.
7. Update `.env.example`, README, Compose comments and deployment/security notes.
8. Add/update tests and helpers for auth headers, file secrets, allowlist/SSRF, redaction, and regressions; run full verification.
