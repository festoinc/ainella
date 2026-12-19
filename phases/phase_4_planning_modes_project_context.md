# Phase 4 — Planning Modes & Project Context

## Goal

Implement the real planning modes for `plan_scenario` (TDD document-driven contracts and Direct Testing app investigation), allow scenarios to be updated or deleted through MCP, classify scenarios as `UI` or `API` from MCP input/project context, and make the project description latest-only with no version history.

The manager still has **no access to application source code**. TDD docs are passed explicitly through MCP; Direct Testing explores the running app through configured `test_assets.yaml` URLs using Playwright/HTTP.

## Decisions locked

- Docs for TDD are supplied in the MCP `plan_scenario` call; no docs filesystem or docs UI management in this phase.
- Direct_Testing uses Playwright to investigate the specific requested flow.
- Direct_Testing may create, update and delete application data, using the configured test URLs and credentials.
- Direct_Testing may use all assets configured in `test_assets.yaml` (`ui` and `api`).
- Scenarios can be updated and deleted via MCP.
- Pi classifies scenario `surface` as `ui` or `api` itself from the MCP input, project description/context, docs and investigation; no manual UI override in this phase.
- Project description is latest-only: no old versions/history; saving a new description replaces the existing one.
- Demo/public docs (`README.md`, `docs/API.md`) may be copied separately as demo MCP input content; no app source is exposed.

## MCP interface changes

### `plan_scenario`

Replace path-style docs input with explicit document content and add optional scenario update targets:

```json
{
  "mode": "tdd | direct_testing",
  "request": "Flow/behavior to plan",
  "context": "Optional extra context",
  "scenario_ids": ["scn_existing_id"],
  "docs": [
    {
      "title": "API docs",
      "source": "docs/API.md or URL (optional)",
      "content": "Full markdown/text documentation content"
    }
  ]
}
```

Rules:

- `mode` remains required (`tdd` / `direct_testing`).
- `docs` is an array of document objects with non-empty `title` and `content`; optional `source` label.
- Remove obsolete `app_url` input; Direct_Testing reads URLs from `test_assets.yaml` assets.
- `scenario_ids` is optional:
  - when omitted: `plan_scenario` creates new scenarios (append)
  - when provided: all IDs must exist in the project; the worker updates those scenarios in place rather than creating duplicates
- Docs content is stored in request input/artifacts as needed, included in worker/architect prompts, and must be cited by document title/source in TDD `sourceRefs`.

### `delete_scenarios`

Add an MCP tool for removing scenarios:

```json
{ "scenario_ids": ["scn_a", "scn_b"] }
```

- Validate IDs; delete existing scenarios in a transaction.
- Cascade `scenario_tests` links automatically via FK.
- Return `{ deletedIds, notFoundIds }`.
- Deleting a scenario does not delete generated files in the E2E test repository; it removes manager DB records/links only.
- No AI/architect job is needed for direct scenario deletion; this is a direct MCP tool.

### Scenario update output

Extend structured scenario results with optional `id`:

```json
{
  "id": "scn_existing_id",
  "title": "...",
  "description": "...",
  "mode": "tdd | direct_testing",
  "surface": "ui | api",
  "contract": {
    "preconditions": [],
    "steps": [],
    "expected_result": "..."
  },
  "sourceRefs": [],
  "evidence": [],
  "openQuestions": []
}
```

Validation:

- If `id` is present, it must be in the request's `scenario_ids` target set (if any).
- When `scenario_ids` is provided, require each requested target to appear in the result with matching `id`; no duplicates.
- When `scenario_ids` is omitted, scenario entries should be new (no existing scenario id updates).
- Existing scenario mode/surface/contract fields are replaced from the update; `id`, project id and createdAt are preserved; `sourceRequestId`/`updatedAt` update to the new request/time.

## TDD planning mode

Prompt requirements for `plan_scenario` / `tdd`:

- Use the MCP-provided `docs` as the authoritative source of expected behavior.
- Also use the project description and request context.
- Do not inspect app source code; none exists in the workspace/container.
- Derive testable contracts with `preconditions`, `steps`, `expected_result`, and classify each scenario `surface: ui|api`.
- Every expected behavior should cite the provided document title/source in `sourceRefs` (and note section/heading when available).
- If docs are missing, incomplete or conflicting, record `openQuestions` rather than inventing requirements.
- Return scenarios with `mode: "tdd"` and a `sourceRefs` entry referencing provided docs.

## Direct_Testing planning mode

Prompt requirements for `plan_scenario` / `direct_testing`:

- Use Playwright (browser for `ui` assets; HTTP/request context for `api` assets) to investigate the specific flow requested against the running app.
- Read all URLs and credentials at runtime from `./test_assets.yaml` in the workspace; consider all configured assets (`ui` and `api`).
- No application source code is available; interact only through configured URLs/browser/API.
- Mutations are allowed: create, update and delete application data as needed to exercise the flow; use configured test credentials; do not print/hardcode credentials.
- Record observed behavior as scenarios with `mode: "direct_testing"`, classifying each scenario `surface: ui|api` from the investigation.
- Capture observed steps/preconditions/expected_result, evidence notes and open questions; clearly distinguish observed behavior from assumptions/intended behavior.
- Do not modify the E2E test repository tracked files just for exploration; use temporary files outside tracked paths or clean them up. Only scenario output should be applied unless the job explicitly changes tests.

## Architect review updates

Update architect prompt/review criteria for Phase 4:

- TDD: verify source refs correspond to docs actually supplied in request input; check expected contract/steps/expected result are testable and not invented; check `surface` classification.
- Direct_Testing: verify scenario claims are grounded in observed investigation/evidence, mutation actions are described safely, UI/API surfaces fit the flow, and credentials are never leaked.
- Scenario updates: verify IDs are existing target scenarios and the update replaces them rather than creating duplicates; ensure deleted scenarios via tool are handled as direct operations with no review.
- Project description: verify structured content/markdown faithfully reflects the latest raw input; only current description will be kept.
- Re-run existing architect/worker retry semantics unchanged.

## Project description latest-only

Remove version history and keep only the current project description.

### Data model / migration

- Stop using/remove `project_description_versions` table.
- Store the single current description on `projects` (e.g., `description_json`, `description_md`, `description_updated_at`; keep `description_md`).
- On existing databases: migrate latest description content into project columns if needed, then drop `project_description_versions` / remove old rows so no historical versions remain.
- On approved `update_project_description`:
  - replace `projects.description_json`, `projects.description_md`, `description_updated_at`
  - do not insert version rows; old descriptions are gone
  - preserve latest raw input only if needed in request input/result; no description history stored
- Remove/update DB helpers for description history; no version numbering.

### API / UI

- `/api/overview` returns the single current project description on `project` (no `descriptionVersions` array/history).
- Project type/API clients remove version history fields.
- Overview description card shows current description only; remove version badge/history UI; may show updated timestamp/current indicator.
- Tests update overview/description assertions accordingly.

## Config / Docker / docs

- No new required env vars expected for docs/Playwright; reuse existing Pi/Playwright/test assets config.
- Update MCP tool descriptions/examples and README for docs payload, Direct_Testing Playwright/mutation behavior, scenario update/delete, and latest-only description.
- Update `scripts/demo-client.mjs` demo flow to pass docs content for TDD if useful; keep demo docs public-only (no app source).
- Keep no app source in manager image/review workspace.

## Tests / acceptance criteria

1. `plan_scenario` MCP validates `docs` objects (`title`, `content`, optional `source`) and rejects invalid docs; request input includes docs and worker/architect prompts receive them.
2. TDD fake-Pi prompt/behavior test verifies docs are injected, citations use provided docs, and output scenarios validate with `surface: ui|api`; architect reviews source refs.
3. Direct_Testing prompt test verifies Playwright exploration instruction, `test_assets.yaml` all-assets awareness, specific flow request, mutation allowance (create/update/delete), no app source and scenario surface classification.
4. `plan_scenario` with `scenario_ids` updates existing scenarios in place (same IDs, changed fields, no duplicates); unknown/unrequested IDs rejected; updates work through full worker + architect + apply path.
5. Without `scenario_ids`, planning appends new scenarios and does not update existing IDs.
6. `delete_scenarios` MCP tool deletes existing scenarios, cascades linked `scenario_tests`, reports missing IDs, and leaves test repo files untouched.
7. Saving project description twice leaves only the latest description: `projects` current fields reflect second save, no versions table/history rows remain, `/api/overview` has no `descriptionVersions` history, UI/API types work.
8. Existing migration path preserves latest description when upgrading an old DB and removes old version data.
9. Existing Phase 2/3 worker, architect, retry, timeout/cancel, artifact and credential-safety tests still pass.
10. Typecheck, backend tests, frontend build, fixture E2E tests and Docker/compose build verification pass.
11. UI still renders scenarios list/detail with updated/deleted scenario changes and latest-only description; no UI manual scenario editing required.

## Implementation checklist

1. Update MCP schemas: docs content objects, `scenario_ids`, remove obsolete `app_url`; add `delete_scenarios` tool.
2. Update DB/types/migrations for latest-only project description and scenario update/delete helpers; preserve latest description on migration.
3. Extend `ScenarioDraft`/validation with optional scenario `id` and request-target validation.
4. Update worker prompt for TDD docs, Direct_Testing Playwright/all-assets/mutations, scenario update targeting, and latest-only description semantics.
5. Update architect prompt/criteria for docs citations, Direct_Testing evidence, scenario update IDs and latest-only description.
6. Update apply logic for scenario in-place updates and latest-only project description replacement.
7. Update APIs/UI types/overview description card to remove description version history.
8. Update demo client/README/MCP examples.
9. Extend fake Pi/tests for docs, Direct_Testing prompt, scenario update/delete, description latest-only, migration, and regression suites.
10. Run typecheck, all tests, frontend build, fixture E2E tests and Docker build/compose verification.
