# Phase 14 Completion Report — Legacy Asset Removal & Clean Bootstrap

## Summary

Phase 14 removed all legacy fixtures, sample application fixtures, seed-only code, mode flags, default credentials, UI placeholders, client script and historical instruction documents from the shipped repository. The manager now starts with a clean generic single project and neutral defaults.

## Changes

- Removed the legacy fixture application and old E2E fixture directory; added the generic `fixtures/e2e-template/` containing only reusable Playwright helpers, config and a generic `test_assets.yaml` sanity spec.
- Replaced product seed data with clean single-project bootstrap (`src/projectBootstrap.ts`) using `PROJECT_NAME` (default `My Project`), empty description, zero scenarios/requests/runs/artifacts and clean default config (`main`, configured test command/timeout, empty `testEnvKeys`).
- Removed legacy seed/mode flags, default credential special-casing, legacy seed CLI/client, package scripts, Compose auxiliary service and env defaults. Production still requires real non-empty secrets and explicit allowed-host bootstrap; no bypass mode exists.
- Default test assets are now the empty valid config (`version: 1`, `assets: []`). Non-production allowlist fallback is `localhost,127.0.0.1`; production requires explicit `TEST_ASSET_ALLOWED_HOSTS` on a fresh database.
- Cleaned UI placeholders/labels/badges, Docker/Compose/env templates, CI PR smoke configuration, workspace template path/commit message, prompts and MCP messages.
- Rewrote README, Installation, Technical Details, Production Deployment, Security Review and Launch Checklist with generic instructions only; removed obsolete historical phase documents from `phases/`.
- Updated `scripts/security-check.mjs` with a no-legacy-content guard and updated Compose/Dockerfile/production hold checks; refactored tests to use test-owned generic fixtures (`tests/fixture.ts`) and added `tests/phase14.test.ts`.

## Verification

- `npm run typecheck` — passed.
- `npm test` — 12 test files passed, 133 tests passed (including the 11 new `tests/phase14.test.ts` cases and all Phase 2–13 regressions using test-owned generic fixtures).
- `npm run build` and `npm --prefix web run build` — passed; public dashboard assets rebuilt.
- `node scripts/security-check.mjs` — passed (secret scan, no-legacy-content scan, production template, local/prod Compose, Dockerfile, dockerignore, production guard and bootstrap checks).
- `docker compose config` and `docker compose -f docker-compose.prod.yml config` — passed; each contains only the hardened `manager` service.
- Docker image build (`ainella:phase14-smoke`) — passed.
- Isolated hardened container smoke on alternate port `18814` using temporary generic env values (read-only rootfs, dropped capabilities, no existing manager/volume touched) — `/healthz` ok, overview shows `Phase 14 Smoke Project` with empty description and zero scenarios/requests/runs/artifacts, `/api/test-assets` returns `{ version: 1, assets: [] }`, then container removed.
- Generic E2E template sanity spec (`tests/test-assets.spec.ts`) ran in an isolated container against an empty `test_assets.yaml` — 1 test passed.
- Repository-wide legacy scan — no legacy identifiers/paths remain in shipped tracked/source/config/docs/public files; remaining matches are limited to the intentional guard patterns in `scripts/security-check.mjs`, the regression test in `tests/phase14.test.ts`, the retained removal plan filename/content in `phases/phase_14_remove_demo.md` (and its roadmap link), and an incidental base64 `integrity` hash substring in `package-lock.json`/`web/package-lock.json`.

Residual limitations: browser fixture installation is handled in the Docker image build with network access; local non-container fixture browser tests were not run outside the image. The local Compose stack and production Compose image publish are validated by local checks; CI/GHCR publish status depends on remote GitHub Actions after pushing.
