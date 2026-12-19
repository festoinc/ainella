# Phase 14 — Remove Demo Assets, Demo Code & Demo Instructions

## Goal

Remove every demonstration artifact, demo-only mode, sample/demo project seed, demo credentials/defaults, demo fixture, demo client, demo walkthrough/instruction and stale demo reference from the project. Leave a clean, generic, production-ready single-project manager with neutral defaults and first-run initialization.

## Scope / decisions

### Remove demo assets and naming
- Delete `fixtures/demo-app/` entirely (demo Notes API app, source, tests, Dockerfile, docs, package files).
- Replace `fixtures/demo-e2e/` with a generic template directory (e.g. `fixtures/e2e-template/`):
  - Rename package/repository metadata and README to generic E2E template wording.
  - Keep only generic reusable helpers (`helpers/test-assets.ts`, `helpers/playwright-report.ts`), generic `playwright.config.ts` and a generic template sanity test (`tests/test-assets.spec.ts`).
  - Do not ship demo notes tests/assets; `test_assets.yaml` remains untracked/ignored and is generated empty on initialization.
  - Update `.gitignore`, `.dockerignore`, `Dockerfile` (`TEST_REPO_TEMPLATE_PATH`, copy/install paths), config defaults, Compose paths and workspace template commit messages to the generic path and remove demo wording.
- Remove `scripts/demo-client.mjs`, `tests/demo.test.ts`, `src/seed.ts`, `src/cli.ts` (seed-only CLI) and package scripts `seed` / `demo:client`; remove generated `dist` references/rebuild public assets.
- Clean generic UI placeholders/labels: Test Assets placeholders (`demo-ui`, `Demo Notes UI`, `demo-app`, etc.), Settings default label ("Demo default"), App sidebar "Demo" badge, and any demo example text become neutral/generic (e.g. `app-ui`, `My Application UI`, `https://app.example.com`, `Default`).

### Replace demo seeding with clean single-project bootstrap
- Remove `SEED_DEMO`, `ALLOW_DEMO_MODE`, `seedDemo`, demo seed data (`Demo Notes API`, demo scenarios/requests/reviews/test runs/artifacts) and the demo-default production guard (including `demo-password`/`demo-token` special-casing).
- Add clean project bootstrap:
  - `PROJECT_NAME` env (default `My Project`) configures the single project name.
  - On startup, if no project exists, create one clean project (`My Project`/configured name) with empty description/content, no scenarios/requests/test runs/artifacts, and clean default config (`defaultBranch: main`, `testCommand` from config, `testTimeoutSeconds` from config, `testEnvKeys: []`).
  - Existing databases keep their data; no destructive cleanup migration is required (fresh databases never contain demo data). Remove old demo seed IDs/references from product code/tests.
- Update MCP "No project is configured" message (now indicates bootstrap/PROJECT_NAME, not `SEED_DEMO=true`); verify no remaining `SEED_DEMO`/demo project references.
- Default test assets become an empty valid config (`version: 1, assets: []`) instead of demo-assets; remove default demo asset credentials/URLs. Non-production allowlist default removes `demo-app` (e.g. `localhost,127.0.0.1` only); production still requires explicit bootstrap allowlist. All validation/UI behavior for empty assets and Settings works cleanly.
- Remove demo defaults from env/Docker/Compose:
  - `.env.example` / `.env.production.example`: remove demo credentials/defaults, `ALLOW_DEMO_MODE`, `SEED_DEMO`, demo host `demo-app`; use empty required secret placeholders, generic `PROJECT_NAME=My Project`, generic allowlist placeholders.
  - `Dockerfile`: remove `ALLOW_DEMO_MODE`/`SEED_DEMO` and demo paths; use generic template path and neutral env defaults.
  - `docker-compose.yml`/`docker-compose.prod.yml`: remove `demo-app` service/dependency and all demo defaults/flags; keep only generic manager Compose setup (local build and/or production GHCR) requiring real secrets; update `scripts/ci.sh` compose validation accordingly.
  - `.github/workflows/ci.yml` PR smoke container: replace demo opt-in/default creds with generic random/test secrets, `PROJECT_NAME`, clean bootstrap, no `ALLOW_DEMO_MODE`/`SEED_DEMO`.
- Update `scripts/security-check.mjs` to remove demo-mode assertions and add checks that forbidden demo assets/identifiers/defaults are absent (paths like `fixtures/demo-app`, `fixtures/demo-e2e`, `scripts/demo-client.mjs`, `src/seed.ts`, and forbidden strings like `SEED_DEMO`, `ALLOW_DEMO_MODE`, `demo-password`, `demo-token`, `prj_demo_notes`, `Demo Notes`, `demo-app` in source/config/compose/docs/public/tests except intentional test-only fixture references if any). Keep production/Compose/Dockerfile hardening checks.

### Remove demo instructions and docs cleanup
- `README.md`: keep marketing-only content; remove any demo references/links/examples; update license/links if needed.
- `docs/INSTALLATION.md`: remove Docker demo quick start, demo credentials/defaults, `SEED_DEMO`/demo bootstrap instructions, `ALLOW_DEMO_MODE`, demo host examples, demo app service; replace with clean generic installation for local dev + production GHCR Compose; document `PROJECT_NAME`, clean first-run project creation, empty assets creation, `TEST_ASSET_ALLOWED_HOSTS` generic bootstrap, real secrets required, and updated env tables without removed variables.
- `docs/TECH_DETAILS.md`: remove Demo walkthrough, demo-app/demo-e2e/demo mode/seed/credentials/sections/instructions and demo limitations; update architecture/config/bootstrap/template paths, tests/verification, project layout, schema version/notes if changed; keep generic technical docs only.
- `docs/PRODUCTION_DEPLOYMENT.md`, `docs/SECURITY_REVIEW.md`, `docs/LAUNCH_CHECKLIST.md`: remove demo vs production table, demo app/seed/defaults/guard references and demo instructions; replace with clean production requirements/checklists (required real secrets, clean project bootstrap, explicit allowlist bootstrap, no demo-mode escape hatch).
- `phases/`: remove obsolete historical phase docs/reports that contain demo assets/code/instructions/versions (e.g., old demo seed/walkthrough/phase reports) from the shipped repo, or purge demo content from them; retain only generic roadmap/current planning docs. Ensure no `phases/` file documents demo seed/data/instructions.
- Remove all remaining repo-wide demo references (including public built assets after rebuild, comments, placeholders, scripts, tests, `.dockerignore`, `.gitignore`, example configs, docs). If any reference is intentionally needed only in tests for regression guarding (e.g. security scan patterns), keep it isolated and clearly non-shipping.

### Tests/verification
- Refactor tests so test data is created by test helpers/fixtures only (no product demo seed); remove/replace `tests/demo.test.ts` with clean bootstrap/fresh-project tests.
- Update all Phase 2–13 tests that reference `fixtures/demo-e2e`, `fixtures/demo-app`, `prj_demo_notes`, demo scenarios/requests/seed, `SEED_DEMO`, `ALLOW_DEMO_MODE`, demo credentials/defaults, demo host allowlist and template paths.
- Add/adjust Phase 14 tests (`tests/phase14.test.ts`):
  - repository/assets scan: demo files/identifiers/defaults absent from source/config/compose/docs/scripts/public/tracked files (with explicit allowlist only for test fixture strings if essential)
  - fresh runtime creates clean `My Project`/configured `PROJECT_NAME` project with empty description and zero scenarios/requests/runs/artifacts
  - empty default test assets validate; Test Assets UI/API can create generic asset; allowed-host bootstrap/default behavior without `demo-app`
  - security-check updated checks pass; CI smoke style env with real non-demo secrets starts cleanly; all Phase 2–13 behavior regressions pass with test-owned fixtures
- Verify `npm run typecheck`, `npm test` (full suite), `npm run build`, `npm --prefix web run build`, `scripts/security-check.mjs`, `docker compose config` (generic Compose only; no demo service), Docker build/container smoke with generic non-demo env on alternate port, fixture E2E template check (if applicable). Update docs/report (`phases/phase_14_report.md` if implemented), commit/push to origin main with CI green and new GHCR image.

## Acceptance criteria

1. No demo app, demo E2E fixture, demo seed data/code, demo client, demo credentials/defaults, demo-only modes (`SEED_DEMO`, `ALLOW_DEMO_MODE`), demo UI placeholders, demo walkthroughs or demo instructions remain anywhere in the shipped project.
2. Fresh manager start creates a clean generic single project (`PROJECT_NAME`, default `My Project`) with empty description and zero scenarios/requests/test runs/artifacts; empty test assets are valid; project can be configured via Settings/Test Assets/MCP.
3. Production/Compose/Dockerfile/CI/env templates require real secrets, use generic template path/allowlist defaults, and contain no demo defaults/flags/services.
4. Documentation (README, Installation, Tech Details, production/security/launch docs, roadmap) contains generic product/deployment/technical instructions only, with no demo references or demo assets.
5. Automated tests/security checks guard against reintroducing demo files/identifiers; full test suite, typecheck, builds, Compose/Docker smoke, CI/GHCR publish all pass.
