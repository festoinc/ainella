# Phase 13 Report — Project Description Lifecycle

## Summary

Implemented the complete latest-only main project description lifecycle through MCP: added read-only `get_project_description`, renamed `save_project_description` to `update_project_description` across the MCP surface, request kinds, prompts, worker/architect handling, seed/constants, UI types/labels and demo client, and added schema migration v8 to rewrite historical request kind/idempotency tool metadata safely. The static `how_to_use_this_app` guidance and README/docs now explicitly encourage managers to record important discoveries from planning/testing/review into the main project description in plain language, and all Phase 2–12 behavior remains covered and green.

## Files changed

### Backend / MCP / persistence
- `src/mcp.ts` — added no-argument read-only `get_project_description` returning `{ project_id, project_name, description_md, description_content, description_updated_at, updated_at }` for `getFirstProject` with structured `NOT_FOUND` when no project exists and no request/event/side effects; renamed tool registration to `update_project_description` (required `raw_input`, optional `idempotency_key`, plain-language/no-secrets guidance) and removed `save_project_description` from the tool surface.
- `src/types.ts`, `src/errors.ts` — renamed `RequestKind`/`REQUEST_KINDS` to `update_project_description`; query kind validation, pagination filters and result validation use the new kind.
- `src/db.ts` — `CURRENT_SCHEMA_VERSION = 8`, `SCHEMA_VERSION_HISTORY` v8 `project_description_update_rename`, forward-only transactional migration rewriting `requests.kind`/`idempotency_tool` from the old description tool name to `update_project_description` (collision-safe against existing new-tool keys while preserving all request/result/review/artifact/event data and the idempotency unique index). Latest-only project description replacement remains on `applyWorkerOutput` with `applied.descriptionUpdated`/`appliedAt` and no version history table.
- `src/result.ts` — requires a structured `{ content, markdown }` description for `update_project_description`.
- `src/prompts/worker.ts`, `src/prompts/architect.ts` — job/review branches and result-shape instructions use `update_project_description`, require plain-language managerial content without selectors/routes/test code/technical steps/secrets, and review latest-only fidelity with no version history.
- `src/usageGuide.ts` — static `HOW_TO_USE_AINELLA` preserves existing professional QA/managerial/workflow/Test Assets guidance and adds explicit important-discoveries → main project description guidance: business rules, terminology, constraints, acceptance criteria, domain knowledge, conventions and discovered behavior from planning/testing/review; read current description with `get_project_description`; updates replace the single latest-only description with no versions/history; plain-language managerial notes only, no selectors/routes/test code/technical implementation details or credentials/secrets.
- `src/seed.ts` — no historical `save_project_description` request existed in seed data; fresh seed continues to use only `REQUEST_KINDS` (now including `update_project_description`) at schema v8.

### Frontend
- `web/src/lib/api.ts` — `RequestKind` uses `update_project_description`; `kindLabel` returns “Update project description” and keeps a legacy fallback label for pre-v8 cached/historical kind values.
- `web/src/components/requests-page.tsx` — kind filter options use `update_project_description`.
- Overview project description display remains latest-only and reflects updates via `descriptionMd`/`descriptionUpdatedAt`/`descriptionContent` unchanged.
- `public/*` — dashboard asset rebuild from `npm run build`.

### Docs / examples / tests
- `scripts/demo-client.mjs` — reads current description with `get_project_description`, updates with `update_project_description`, then reads it again.
- `README.md`, `docs/PRODUCTION_DEPLOYMENT.md`, `docs/SECURITY_REVIEW.md`, `docs/LAUNCH_CHECKLIST.md`, `phases/phases.md` and historical phase design docs — renamed tool references, documented Phase 13 lifecycle/guidance/tool responses/errors/no-secrets/limits, schema v8 migration/backup/rollback notes and updated verification checklist.
- `tests/fake-pi.mjs` — deterministic worker emits description output for request kind `update_project_description`.
- `tests/phase2.test.ts`, `tests/phase3.test.ts`, `tests/phase4.test.ts`, `tests/phase6.test.ts`, `tests/phase8.test.ts` — updated MCP tool calls/idempotency cases to `update_project_description`.
- `tests/phase11.test.ts`, `tests/phase12.test.ts` — updated schema version/migration step/backup filename/doc assertions for v8 (`v6/v7 -> v8`).
- `tests/phase13.test.ts` (new, 11 tests) — covers read-only `get_project_description` seeded/default fields/content/timestamps/no secrets/no side effects/NOT_FOUND envelope; `update_project_description` queue/approve, worker+architect prompts, result `applied.descriptionUpdated`, latest-only replacement and get/overview reflection, old tool absence, validation/idempotency replay+conflict/kind filters+HTTP/MCP pagination, result schema validation, v6/v7→v8 migration data/review/artifact/idempotency preservation + snapshot/version/reopen + collision handling, fresh/seed current kinds, static usage guidance/no request side effects, and UI/label/demo/README/docs alignment.

## Decisions

- **Read-only tool response:** `get_project_description` returns exactly the project description identity/content/timestamps for the single current project. It performs no request/event/live-event/queue work and never returns config, Test Assets credentials, workspace paths or manager secrets.
- **Rename semantics:** `update_project_description` keeps the existing MCP tool lifecycle (submit returns queued request; worker structures raw notes; architect approves/requests changes/rejects; approved output replaces the single latest-only description; `descriptionUpdated` remains under `result.applied`; `description_updated_at`/`updated_at` update on the project). Validation requires non-empty `raw_input` (up to 100,000 chars) and optional 1–200-char trimmed idempotency key.
- **Migration v8:** migration name `project_description_update_rename`. It rewrites both `requests.kind` and `requests.idempotency_tool` from `save_project_description` to `update_project_description` inside the existing transactional migration pipeline after the pre-migration snapshot, preserving all historical rows/reviews/artifacts/results and the partial unique idempotency index. If a pre-existing new-tool row shares project+key with an old-tool row, the existing new-tool row remains authoritative and the old row's idempotency metadata is cleared while its request data is preserved, preventing migration failure.
- **Seed history:** the Phase 12 seed has no description request row, so no seed historical kind rewrite was needed; fresh/seed data uses only current `REQUEST_KINDS` and schema v8.
- **UI legacy handling:** stored rows are migrated to the new kind; `kindLabel` still maps any pre-v8 `save_project_description` value to the same “Update project description” label as a defensive fallback without listing it as a RequestKind/filter option.
- **Docs/tool descriptions:** emphasize important discoveries → main description using plain-language managerial notes, mention `get_project_description` before updating and latest-only no-history replacement, and explicitly forbid selectors/routes/test code/technical implementation steps/credentials/secrets in description notes.

## Verification evidence

All commands run in `/root/orca/projects/ainella-v2`:

- `npm run typecheck` — passed.
- `npm test` — passed: 12 test files, 125 tests (all Phase 2–12 regressions + 11 new `tests/phase13.test.ts` tests).
- `npm run build` — passed (server `tsc` + web `tsc -b` + Vite production build into `public/`, only advisory chunk-size warning).
- `npm --prefix web run build` — passed.
- `npm --prefix web run lint` — ran; only pre-existing non-blocking warnings (fast-refresh/effect/ref rules), no errors.
- `node scripts/security-check.mjs` — passed (`scanned 85 source/config/doc file(s)`).
- `docker compose config` and `docker compose -f docker-compose.prod.yml config` — both valid.
- Docker build + hardened container smoke: built `ainella:phase13-smoke`; ran read-only/non-root/cap-drop/no-new-privileges container with `--tmpfs /data`, alternate port `127.0.0.1:18790`, demo opt-in and no named volume; verified `/healthz`, authenticated `/api/overview` latest description, MCP tools (only `get_project_description`/`update_project_description`/`how_to_use_this_app` description-related), `get_project_description` response, and `how_to_use_this_app` guidance; container removed. Existing running manager container on port 8787 and its volume were not touched.
- Tests cover: get/update lifecycle; no-side-effect read and NOT_FOUND envelope; old tool absence; validation/idempotency/conflict/pagination/kind filter; worker/architect prompts and result validation; v7→v8 and v6→v8 migration with snapshots preserving data/reviews/artifacts/idempotency/replay; collision-safe migration; fresh/seed kinds; static usage guidance; UI types/labels/docs wiring; all prior Phase 2–12 regressions.

## Limitations / skipped checks

- Fixture Playwright E2E (`fixtures/demo-e2e`) was not executed; Phase 13 does not alter fixture tests or test execution behavior, and fake-Pi integration tests cover manager/worker/architect flows deterministically.
- Project description remains single latest-only with no version history/diff/rollback-to-previous-description UI; only request/review/artifact history for update requests is retained.
- No schema-level PII/secret scanner was added for free-text descriptions; guidance and prompts forbid secrets, and existing manager secret/Test Assets credential redaction applies to logs/events/artifacts, but operators should not submit credentials in `raw_input`.
- `get_project_description` operates on the single first/current project only by design.
- External vulnerability scan/signing and real GHCR publish are CI/operator responsibilities; pushing `main` triggers the existing CI verification/publish/cleanup workflow.
