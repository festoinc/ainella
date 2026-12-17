# Phase 12 — Settings Tab & UI-Managed Allowed Hosts

## Goal

Add a new **Settings** tab to the dashboard where authenticated users can view, add and delete the test-asset host allowlist at runtime. Persist the allowlist in SQLite so changes survive restarts, apply immediately to Test Assets validation and worker/architect workspace preparation, and keep the existing SSRF/host canonicalization rules.

## Decisions / plan

- **UI:** new **Settings** nav tab (gear icon, responsive mobile nav, URL-synced `view=settings`) with an **Allowed Test Asset Hosts** section:
  - List current allowed hosts with exact/wildcard badges and usage information (which configured test assets use each entry).
  - Add host input + button; supports exact hostnames/IP literals and `*.domain` wildcard entries; canonicalize/deduplicate and show clear validation errors.
  - Delete button per host; deletion is blocked with a clear error/disabled state when the host is currently required by an existing canonical test asset URL (prevents breaking `test_assets.yaml` validation on next startup). Unused hosts can be deleted.
  - Loading/saving/error/success/empty states; no secrets displayed; keep existing shadcn style and read-only dashboard model except this Settings control and Test Assets.
  - Explain wildcard semantics: `*.therevpal.com` matches subdomains (e.g. `demo-stable.therevpal.com`) but not apex `therevpal.com`; add apex separately if needed.
- **Persistence:** add a generic `settings` key-value table via schema migration v7:
  - `settings(key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL)`.
  - Store key `allowed_hosts` as a JSON array of canonical host entries.
  - On first run/migration when the key is absent, seed from `TEST_ASSET_ALLOWED_HOSTS` (parsed/canonicalized). After initialization the DB setting is authoritative; env changes do not silently overwrite user-managed hosts. Persisted malformed values fail clearly rather than silently bypassing the allowlist.
  - Fresh production install with no persisted setting still requires a non-empty `TEST_ASSET_ALLOWED_HOSTS` bootstrap value (or explicit non-production demo default); existing DB with persisted hosts can start even if env allowlist is empty. Document env as bootstrap/initial seed; Settings UI is the ongoing source of truth.
- **API (authenticated via existing UI Basic Auth):**
  - `GET /api/settings/allowed-hosts` → `{ allowedHosts: string[], usage: Array<{ host: string, assetIds: string[] }>, source: 'settings' | 'env' | 'default' }` (or equivalent typed shape; canonical sorted/insertion order documented).
  - `POST /api/settings/allowed-hosts` body `{ host: string }`: canonicalize via existing `canonicalizeAllowedHost`/`parseAllowedHosts`; reject empty/invalid/already-present hosts with structured `VALIDATION_ERROR`/`CONFLICT`; reject always-blocked link-local/metadata/unspecified/multicast IP entries; persist and return updated list/usage.
  - `DELETE /api/settings/allowed-hosts/:host` (URL-encoded canonical host, including `%2A.therevpal.com`): reject unknown host with `NOT_FOUND`; reject deletion if any canonical test asset URL currently uses that host entry (`CONFLICT` with details `{ host, assetIds }`); persist and return updated list/usage.
  - Structured errors use existing `{ error: { code, message, details? } }`; add dedicated write rate limit bucket `RATE_LIMIT_SETTINGS_WRITES_PER_MINUTE` (default 30, env-configurable, docs/tests) analogous to Test Assets writes; emit structured audit log (host/action/principal, no secrets) and SSE `settings` refresh hint on mutations.
- **Effective allowlist application:**
  - Add central settings/allowlist helper (e.g. `src/allowedHosts.ts` or `security.ts`/db helper) to seed/read/write/validate persisted hosts and compute usage from canonical `test_assets.yaml`.
  - Resolve effective allowed hosts once at runtime startup and expose a live getter/provider (reading persisted setting) to:
    - `GET/PUT /api/test-assets` validation (`readTestAssetsFile`, `writeTestAssetsFileAtomic`)
    - startup/`ensureTestRepo` canonical test assets validation
    - worker/architect workspace preparation (`prepareRequestWorkspace`, `prepareReviewWorkspace`, test asset copy validation)
  - UI host changes take effect immediately for subsequent API saves/workspace preparation without restarting the manager; live views refresh via existing SSE/live-data mechanism.
  - Keep existing canonicalization/SSRF rules: exact hosts/IPs, `*.domain` wildcard subdomains only, userinfo rejection, blocked link-local/metadata/unspecified/multicast addresses, loopback only when explicitly allowlisted.
- **Migration:** bump schema version to 7 with `settings` table migration; existing pre-migration backup/versioning behavior applies; tests upgrade from v6 preserving data and seeding allowed hosts.
- **Config/docs:** update `.env.example`, `.env.production.example`, Compose/docs/README to document UI-managed hosts, env bootstrap-only behavior, wildcard semantics, deletion-in-use rule, rate limit env; update local deployment docs if needed.

## UI details

- Add `SettingsPage` component under `web/src/components/`; add `Settings` nav item in `App.tsx` (`NAV`, `PAGE_TITLES`, icon e.g. `Settings`/`SlidersHorizontal`), preserve mobile nav and URL state.
- Add API client methods/types in `web/src/lib/api.ts` (`apiPost`, `apiDelete` or equivalent) and `AllowedHostsResponse`/usage types.
- Use live data hook/SSE refresh for host list/usage; Test Assets page should revalidate/handle dynamic allowlist errors and link users to Settings.
- Confirm dialog or clear inline action for delete; disable delete for in-use hosts with tooltip/asset list; show wildcard help text.
- Ensure Settings page remains read/write only for allowed hosts (no other config writes in this phase).

## Tests planned (`tests/phase12.test.ts` + updates)

1. Persistence/settings:
   - Fresh DB seeds allowed hosts from env; GET returns canonical hosts/usage/source.
   - Add exact host and wildcard (`*.therevpal.com`), canonicalization (case/trailing dot/legacy `.domain`), duplicates/invalid/blocked IP errors, delete unused host, delete unknown host, deletion blocked when used by canonical test asset, persistence across manager restart, env changes do not overwrite existing persisted setting, malformed persisted value fails clearly.
   - Migration v6 → v7 creates settings table, preserves data, pre-migration backup works, fresh DB behavior.
2. API/auth/errors/rate limits:
   - GET/POST/DELETE require Basic Auth; structured error envelope; settings write rate limit bucket enforced/429 Retry-After; SSE `settings` refresh event emitted; logs/audit redact secrets.
3. Dynamic enforcement:
   - Add host then PUT Test Assets URL on that host succeeds; delete unused host then saving asset URL on it fails with validation error; existing canonical asset usage blocks deletion; workspace preparation/read validates against current persisted allowlist (no restart needed); wildcard matches subdomain only not apex.
   - Existing Phase 7 URL/SSRF tests remain green.
4. UI/regression:
   - Web build/typecheck includes Settings page; existing dashboard/Test Assets behavior and all Phase 2–11 tests pass; fixture E2E unaffected.
   - Docker/compose smoke if feasible (new image build/publish via CI; public GHCR pull/anonymous check).

## Acceptance criteria

1. New Settings tab lets authenticated users list/add/delete allowed hosts with validation, usage display, in-use deletion protection, wildcard semantics, and clear states; persists in SQLite across restarts.
2. `TEST_ASSET_ALLOWED_HOSTS` seeds first-run settings; persisted setting is authoritative; existing DB starts with empty env if setting exists; fresh production requires bootstrap env.
3. Add/delete APIs use existing Basic Auth, structured errors, rate limiting, audit logging/SSE, and canonicalization/SSRF rules.
4. All test-asset validation paths (API save/read, startup, worker/architect workspace preparation) use the effective persisted allowlist immediately without restart.
5. Migration/versioning/pre-migration backup, docs/env templates, tests, typecheck, builds, CI/GHCR publish and regressions pass.
