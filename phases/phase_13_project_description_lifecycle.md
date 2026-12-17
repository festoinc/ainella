# Phase 13 — Project Description Lifecycle

## Goal

Complete the main project description lifecycle through MCP: read the current project description, update/replace it through the reviewed worker/architect flow, and make the main usage guidance encourage managers to save important discoveries into the project description during work.

## Scope / decisions

- **Read tool:** add `get_project_description` (read-only MCP tool, no arguments) returning the current project description without creating a request or modifying data:
  ```json
  {
    "project_id": "...",
    "project_name": "...",
    "description_md": "...",
    "description_content": { "...": "..." },
    "description_updated_at": "ISO-8601 or null",
    "updated_at": "ISO-8601"
  }
  ```
  - Works for seeded/default descriptions as well as descriptions updated through MCP.
  - Uses the authenticated manager project (single-project model); returns structured `NOT_FOUND` if no project is configured.
  - Read-only, no secrets, no side effects; covered by MCP tool list/logging/tests.
- **Rename save → update:** rename the MCP tool `save_project_description` to `update_project_description` and rename the request kind from `save_project_description` to `update_project_description` throughout the manager:
  - New MCP tool `update_project_description` with `raw_input` (plain-language notes) and optional `idempotency_key`; queues worker structuring + architect fidelity review, then replaces the current latest-only description (no version history).
  - Remove `save_project_description` from the MCP tool surface; update worker/architect prompts, request-kind handling, validation, UI labels/types, README/docs and tests to use `update_project_description`.
  - DB migration (schema version v8) updates existing `requests.kind = 'save_project_description'` rows to `update_project_description` (and handles related idempotency tool metadata/seed data consistently) so historical requests remain readable/listed correctly; preserve all existing request/result/review/artifact data.
  - Keep idempotency semantics (`idempotency_key` scoped per project + tool/kind), structured errors, pagination/kind filters and request lifecycle behavior unchanged.
- **Main instruction guidance:** update the static `how_to_use_this_app` guidance (and README/usage docs) to explicitly encourage managers to save important things that come up during work into the main project description:
  - Whenever planning, testing, or review uncovers important business rules, terminology, constraints, acceptance criteria, domain knowledge, conventions, or discovered behavior, record it in the main project description via `update_project_description` so future work has durable context.
  - Describe notes in plain language as a manager; do not include selectors, test code, technical implementation steps or secrets/credentials.
  - Mention reading the current description with `get_project_description` before updating if useful, and that updates replace the single latest-only description (no history/versions).
  - Update `update_project_description` tool description and any usage examples accordingly.
- **Lifecycle consistency:**
  - `get_project_description` returns the latest saved/seed description; `update_project_description` replaces it after worker + architect approval and records `description_updated_at`/request result `descriptionUpdated`.
  - No version history is introduced (latest-only remains the Phase 4 decision).
  - UI/API continue showing the latest description (Overview); update kind labels/types from Save to Update and ensure filtering/labels work.
  - Keep all existing manager behavior and tests passing (single project, MCP auth/validation/idempotency/rate limits/logging/recovery, worker/architect/delivery, UI settings/test assets).

## Implementation plan

1. **MCP tools**
   - Add `get_project_description` read-only tool in `src/mcp.ts` returning current project description fields from `getFirstProject(db)`; no request/event/side effects.
   - Rename `save_project_description` registration to `update_project_description`; update descriptions/schemas/README and tool-call logging.
   - Update MCP tests/tool list assertions; ensure `update_project_description` accepts optional `idempotency_key` and replay/conflict works.
2. **Request kind / migration / types**
   - Update `RequestKind`/validation/constants (`REQUEST_KINDS`), worker/architect prompt branches, result handling, UI kind labels and any request filters/seed history from `save_project_description` to `update_project_description`.
   - Add schema migration v8 to rewrite existing `requests.kind` (and related seed/idempotency metadata where needed) from old to new kind; preserve historical data; update migration tests/pre-migration backup expectations.
   - Update seed demo historical request kind if applicable.
3. **Usage guidance/docs**
   - Update `HOW_TO_USE_AINELLA` in `src/usageGuide.ts` with the encouragement to save important work discoveries into the main project description via `update_project_description` (managerial plain-language notes only; read current description with `get_project_description`).
   - Update README MCP tools section, lifecycle docs, examples/demo client if it references save tool, and phase/roadmap docs.
4. **UI/API consistency**
   - Update `web/src/lib/api.ts` RequestKind type and `kindLabel` mapping (`update_project_description` → "Update project description"; handle legacy if present).
   - Verify Overview/project description display remains latest-only and works after MCP update.
5. **Tests (`tests/phase13.test.ts` + updates)**
   - `get_project_description` returns seeded/current description, content, timestamps; no request/event created; auth/error envelope behavior; no secrets.
   - `update_project_description` queues/approves and replaces latest-only description; `get_project_description` reflects new description; result has `descriptionUpdated`; old `save_project_description` tool is absent; validation/idempotency/conflict/pagination kind filter work.
   - Migration v7/v6 → v8 rewrites historical `save_project_description` requests preserving data; fresh DB/seed uses new kind.
   - `how_to_use_this_app` static guide includes the important-discoveries → project description guidance and remains static/no side effects.
   - Worker/architect prompts handle `update_project_description` kind; existing Phase 2–12 tests updated/passing; frontend build/typecheck and Docker/CI checks as feasible.

## Acceptance criteria

1. MCP exposes read-only `get_project_description` returning the current main description/content/timestamps; and `update_project_description` replacing the current description through worker/architect review (no version history).
2. `save_project_description` is renamed to `update_project_description` across MCP tool surface, request kinds, prompts, UI/types, docs and tests; existing historical requests migrate safely.
3. `how_to_use_this_app` and docs explicitly encourage managers to save important discoveries/rules/constraints from work into the main project description in plain language (no technical instructions or secrets).
4. `update_project_description` supports idempotency/validation/structured errors and latest-only replacement semantics; `get_project_description` reflects updates immediately after approval.
5. Schema migration v8 preserves existing data with pre-migration backup/versioning; all existing functionality/tests/build/CI remain green.
