# Phase 10 — Multi-Project Configuration (No Changes Needed)

## Decision

The product intentionally supports **one project only for now**. The Phase 10 multi-project scope is not required and no implementation changes are made in this phase.

The existing single-project architecture is retained:

- `getFirstProject()` / single project record seeded or configured by the manager.
- One project description, test repository, test assets file, scenario set, queue, worker loop and delivery configuration.
- Existing MCP tools and dashboard APIs/UI continue to operate on the single configured project.
- No project selector, project CRUD endpoints/tools, per-project repositories/test environments, or project-scoped routing/authorization are added.
- The existing database schema remains compatible with one project; no multi-project migration is introduced.

## Rationale

- Current deployment and workflow are centered on one dedicated E2E test repository and one managed application.
- Phase 1–9 features (MCP auth/validation/idempotency/pagination, queue/review/delivery, security/allowlist, UI/operations, SSE, artifact viewer, filters) already work against the single-project model.
- Avoiding speculative multi-project complexity keeps the data model, queue semantics, configuration and UI simple and avoids regressions.

## Consequences / Limitations

- One manager instance manages one project at a time.
- Running additional projects requires separate manager instances/deployments with their own data directory, config and credentials.
- Multi-project support is explicitly out of scope for the current roadmap; it would require a separate future design covering project CRUD, per-project config/env/test assets, routing, IDs in every MCP tool/API request, authorization boundaries, worker queue isolation, delivery targets and UI project switching.

## Changes

- No code, schema, API, MCP tool, UI, Docker/Compose or test changes.
- README/docs need no multi-project changes.

## Acceptance

- Confirm all existing single-project behavior/tests remain green (`npm run typecheck`, `npm test`, frontend build, fixture E2E, Docker smoke as previously verified for Phase 9).
- Mark Phase 10 as completed/no changes needed in the roadmap.
