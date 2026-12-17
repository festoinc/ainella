# Phase 12 Report — Settings Tab & UI-Managed Allowed Hosts

## Summary

Implemented the authenticated Settings tab and persisted, runtime-effective test-asset host allowlist. Schema migration v7 adds a generic `settings(key, value_json, updated_at)` table; `allowed_hosts` stores the canonical host array and is seeded from `TEST_ASSET_ALLOWED_HOSTS` only when absent. Settings mutations apply immediately to Test Assets API validation, startup canonical validation, and worker/architect workspace preparation without restarting the manager.

## Files changed

### Backend / persistence
- `src/db.ts` — schema v7 (`CURRENT_SCHEMA_VERSION = 7`), `settings_key_value` migration step, `settings` table in base schema, `SCHEMA_VERSION_HISTORY`, `getSetting`/`setSetting`.
- `src/allowedHosts.ts` (new) — canonical settings read/write/seed, source metadata (`settings`/`env`/`default`), clear malformed-setting failures, usage computation from canonical `test_assets.yaml`, add/delete validation, always-blocked IP rejection on add, in-use delete conflict with `{ host, assetIds }`, live config provider helper.
- `src/config.ts` — `testAssetAllowedHostsSource`, live `testAssetAllowedHostsProvider`, `rateLimitSettingsWritesPerMinute` (`RATE_LIMIT_SETTINGS_WRITES_PER_MINUTE`, default 30, positive integer validation); production empty bootstrap env deferred to runtime where persisted DB state is known.
- `src/runtime.ts` — resolves/seeds allowed hosts after `openDb`/migrations and before `ensureTestRepo`; wires live persisted provider; fresh production DB without persisted setting fails clearly; existing DB with persisted hosts starts with empty env.
- `src/workspace.ts`, `src/piRunner.ts` — all canonical asset validation/copy paths read the live effective allowlist (`ensureTestRepo`, `prepareWorkspace`, `prepareReviewWorkspace`, `copyTestAssetsIntoWorkspace`, architect prompt asset read).
- `src/app.ts` — `GET/POST/DELETE /api/settings/allowed-hosts`, dynamic Test Assets GET/PUT validation, dedicated `settings-writes` rate-limit middleware, structured audit logs (`event: settings_audit`, action/host/principal/requestId, no secrets), SSE `settings` refresh hints, status rate-limit metadata.
- `src/rateLimit.ts` — `settings-writes` bucket type.

### Frontend
- `web/src/components/settings-page.tsx` (new) — Settings page with Allowed Test Asset Hosts list, exact/wildcard badges, in-use/unused usage + asset IDs, add form, delete with disabled in-use state/clear conflict text, source badge, loading/saving/error/success/empty states, wildcard `*.therevpal.com` vs apex help text, responsive layout.
- `web/src/App.tsx`, `web/src/lib/url-state.ts` — Settings nav item/gear icon, `view=settings`, page title, editable label; mobile nav preserved.
- `web/src/lib/api.ts` — `AllowedHostsResponse`/`AllowedHostsUsage`/`AllowedHostsSource` types, `apiPost`, `apiDelete`, status `settings_writes_per_minute`.
- `web/src/lib/use-live-data.tsx` — expose `subscribeHints` from `useLiveConnection`.
- `web/src/components/test-assets-page.tsx` — Settings guidance/link, revalidate on SSE `settings` hints, manage-allowed-hosts error action.
- `public/*` — rebuilt dashboard assets.

### Docs / env / Compose / tests
- `.env.example`, `.env.production.example`, `docker-compose.yml`, `docker-compose.prod.yml` — `RATE_LIMIT_SETTINGS_WRITES_PER_MINUTE=30` pass-through and bootstrap-only/persisted authority comments.
- `README.md`, `docs/SECURITY_REVIEW.md`, `docs/PRODUCTION_DEPLOYMENT.md`, `docs/LAUNCH_CHECKLIST.md` — Settings UI/API, schema v7, persistence/bootstrap semantics, wildcard semantics, in-use delete rule, rate-limit env, limitations.
- `tests/phase12.test.ts` (new), `tests/helpers.ts`, `tests/phase7.test.ts`, `tests/phase8.test.ts`, `tests/phase11.test.ts` — full Phase 12 coverage plus updated version/env/rate-limit expectations.

## Decisions

- **Persistence ordering/source:** canonical hosts are stored in deterministic insertion order (env seed order, appended adds, deletes remove; duplicates removed). Origin is stored in `allowed_hosts_source` (same `settings` table) and reported as `env`/`default` until the first Settings mutation, then `settings`.
- **Bootstrap authority:** `TEST_ASSET_ALLOWED_HOSTS` seeds only when `allowed_hosts` is absent. `loadConfig` records `unset` in production when env is empty; `createRuntime` rejects a fresh production DB with no persisted setting and allows an existing DB with persisted hosts and empty env. Non-production empty env falls back to `demo-app,localhost,127.0.0.1` with source `default`.
- **Malformed persisted values:** invalid JSON, non-array shape, non-string entries, or invalid host entries throw a clear `Invalid persisted settings.allowed_hosts` error at startup/provider reads; no silent fallback.
- **API shape:** `GET/POST/DELETE /api/settings/allowed-hosts` return `{ allowedHosts: string[], usage: Array<{ host: string, assetIds: string[] }>, source: 'settings' | 'env' | 'default' }`. `POST` expects `{ host }`; `DELETE /api/settings/allowed-hosts/:host` accepts URL-encoded canonical hosts including `%2A.therevpal.com` and raw `*.domain`.
- **Validation/conflict semantics:** invalid/empty/always-blocked IP (`169.254.0.0/16`, cloud metadata, unspecified, multicast, etc.) → `VALIDATION_ERROR`; canonical duplicate → `CONFLICT`; unknown delete → `NOT_FOUND`; delete referenced by canonical test asset → `CONFLICT` with details `{ host, assetIds }`. Loopback remains allowed only when explicitly listed.
- **Rate limit/SSE/audit:** Settings writes are charged to `settings-writes` in addition to the API bucket, returning structured `RATE_LIMITED` + `Retry-After` with details `{ bucket: 'settings-writes', retry_after_seconds }`. Mutations emit SSE refresh hint `{ resource: 'settings', requestId: null, timestamp }` and log structured `settings_audit` entries with canonical host, action (`add`/`delete`), principal and request ID, never secrets/credentials.
- **Usage/deletion protection:** usage matches each canonical asset URL host against each allowlist entry (exact or wildcard subdomain-only; apex is not matched by wildcard). Deletion is blocked conservatively whenever the entry has matching canonical asset IDs, preventing breaking next-startup validation.
- **Dynamic enforcement:** runtime config carries a live provider closure reading `settings.allowed_hosts` from SQLite. All server validation paths use `getEffectiveAllowedHosts(config)` so add/delete applies to subsequent API saves and workspace/review preparation immediately; `config.testAssetAllowedHosts` remains a compatible snapshot updated on mutations.

## Verification evidence

All run locally on Node 24 workspace after implementation:

- `npm run typecheck` — passed.
- `npm test` — passed: 11 test files, 114 tests (includes new `tests/phase12.test.ts` 11 tests + all Phase 2–11 regressions).
- `npm run build` — passed (server TypeScript + web `tsc -b` + Vite production build into `public/`).
- `npm --prefix web run build` — passed (includes Settings page; Vite only advisory chunk-size warning).
- `node scripts/security-check.mjs` — passed (`scanned 85 source/config/doc file(s)`; no failures).
- `docker compose config` and `docker compose -f docker-compose.prod.yml config` — both valid.
- Docker build + container smoke: built `ainella:phase12-smoke`; ran hardened read-only container with `--tmpfs /data`, alternate port `127.0.0.1:18789`, demo opt-in, no named volume/persistent data. Verified `/healthz`, authenticated `GET /api/settings/allowed-hosts` (returned `demo-app` usage for `demo-ui`/`demo-api`, `source: "env"`) and `/api/status` (`settings_writes_per_minute: 30`); container removed. Existing running manager container/volume was untouched.
- Phase 12 coverage details: seed/usage/source, non-production default source, restart persistence + env change ignored, fresh-production missing env failure vs existing persisted DB empty env via `loadConfig`, malformed persisted values (invalid JSON/non-array/invalid entry/non-string), v6→v7 migration with pre-migration snapshot/data preservation/settings table columns, Basic Auth 401s, canonicalization/duplicates/blocked IPs, encoded `%2A` and raw wildcard delete paths, in-use conflict details, unknown delete 404, settings write bucket 429 + Retry-After on POST/DELETE while GET stays available, SSE `settings` hint, audit logs redaction, dynamic Test Assets/wildcard subdomain-only/apex rejection/workspace preparation without restart, UI/API-client/docs/env/Compose wiring.

## Limitations / skipped checks

- Fixture Playwright E2E (`fixtures/demo-e2e`) was not run because Phase 12 changes do not touch fixture tests and no app/browser dependency environment change was made; fixture behavior is unaffected by the manager tests.
- External vulnerability scan/signing and real GHCR publish visibility checks are CI/operator responsibilities; CI workflow on push to `main` will run verification and publish/clean up the GHCR image.
- Allowed-host Settings are global to authenticated dashboard users (no roles or UI audit history beyond structured `settings_audit` stdout logs).
- Deletion protection is conservative per entry: an asset matching both an exact entry and a wildcard blocks deleting either entry until `test_assets.yaml` is updated.
- Pre-existing running Pi processes are not interrupted when hosts change; subsequent API saves and workspace preparation use the live persisted list.
