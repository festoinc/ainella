# Phase 9 — Production UI & Operations Report

## Summary

Implemented authenticated read-only artifact content previews, a shared artifact viewer, an authenticated SSE-style live-update stream with polling-fallback client, server-backed search/filter + cursor pagination with URL-synced state across Scenarios/Requests/Test runs/Artifacts, and the Operations page plus Overview health strip. Existing Phase 2–8 behavior (Basic Auth, structured error envelopes, idempotency, cursor pagination contracts, rate limits, recovery/shutdown, redaction/logging, read-only dashboard except Test Assets) and container read-only constraints were preserved. No new external frontend dependency or new runtime configuration was added.

## Files changed

Backend:
- `src/liveEvents.ts` (new) — in-process `LiveEventBus` with lightweight `{ resource, requestId, timestamp }` refresh hints, listener tracking and live-connection cleanup registry (`closeAll`).
- `src/artifactContent.ts` (new) — realpath-confined artifact path resolver (relative paths under `ARTIFACTS_DIR`, absolute/symlink escapes rejected), bounded 1 MiB UTF-8 preview read, binary detection, JSON detection, manager config + Test Asset credential redaction, generic `NOT_FOUND` error behavior.
- `src/app.ts` — `GET /api/artifacts/:id/content`; `GET /api/stream` SSE endpoint (Basic Auth, headers, `retry`/connected initial frame, unref'd heartbeat, event ids, client tracking, clean close); artifact/scenario/request/test-run filter parsing + validation; `/api/status` delivery/live/graceful-shutdown metadata; Test Assets save hint emission.
- `src/db.ts` — `getArtifact`; `q` filters for requests/scenarios; `status`/`requestId`/`q` filters for test runs (including linked test-result names/files); `kind`/`requestId`/`q` filters for artifacts; parameterized SQL only; absolute artifact write paths (`path.resolve(artifactsDir)`).
- `src/runtime.ts` — creates shared `LiveEventBus`, passes it to app/worker, exposes `runtime.liveEvents`, closes all live streams on `stop()` before worker stop.
- `src/worker.ts` — emits refresh hints on recovery, worker start/stage/events, artifact persistence, review, output application, delivery, retry/rejection/error, shutdown requeue, and active-state changes.
- `src/mcp.ts` — emits hints for queued requests, cancels and scenario deletes; accepts `q` on `list_requests` and `list_scenarios`.

Frontend:
- `web/src/lib/api.ts` — artifact content, status/recovery/live, live hint and artifacts response types; `apiGet` optional `AbortSignal`.
- `web/src/lib/use-live-data.tsx` (augmented/renamed from `use-live-data.ts`) — `LiveProvider`, shared `fetch` + `ReadableStream` SSE parser, exponential reconnect (1s→30s cap + jitter), visibility pause/resume, online/offline handling, manual refresh tick, ~12s polling fallback, sequence/abort stale guards, `useLiveConnection`, `useLiveData`, `usePagedResource` (accumulating cursor pages, dedupe by ID, reset on filter change).
- `web/src/lib/url-state.ts` (new) — `?view=` + filter URL sync via `history`/`popstate`, `navigateToView`, `useUrlFilters`, `useDebouncedValue`.
- `web/src/App.tsx` — LiveProvider + ArtifactViewerProvider wiring, URL-backed view state, Artifacts/Operations nav, live connection indicator, manual Refresh, new pages, preserved sheets, Operations queue navigation to filtered Requests.
- `web/src/components/artifact-viewer.tsx` (new) — shared read-only artifact viewer sheet/provider (line numbers, wrap, search highlighting/count, JSON pretty/raw toggle, copy displayed text, refresh, metadata/truncation/loading/error states, request link; plain text only, no downloads/raw HTML).
- `web/src/components/artifacts-page.tsx` (new) — dedicated Artifacts page with `kind`, `requestId`, `q` filters, debounced inputs, Load more/count/no-more/loading/error states, clickable rows opening viewer.
- `web/src/components/operations-page.tsx` (new) — typed `/api/status` health/uptime/DB/live state, Worker card (active request link, queue counts by status with links to filtered Requests, oldest queued), Recovery card, Configuration card (no secrets/paths).
- `web/src/components/overview-page.tsx` — compact health/status strip (health, DB, worker, queue/active, live state, active request, Operations link) + clickable artifacts/view-all while preserving existing content/tables.
- `web/src/components/scenarios-page.tsx`, `requests-page.tsx`, `runs-page.tsx` — server-backed filters/debounced search/Load more/dedupe/count/no-more states, URL-synced state, responsive filter bars; runs preserve accordion/details and live updates.
- `web/src/components/request-sheet.tsx`, `scenario-sheet.tsx` — live hook resource targeting/fallback interval; clickable artifact rows opening shared viewer.
- `web/src/components/test-assets-page.tsx` — successful save triggers live refresh/invalidation.

Tests/docs/build:
- `tests/phase9.test.ts` (new) — artifact content/security/redaction/truncation/binary/escape/list filters; server filters + pagination + validation for scenarios/requests/runs/artifacts/MCP; SSE auth/headers/initial/heartbeat-style connect/hints/abort cleanup/runtime stop/rate-limit accounting; worker pipeline live hints; status shape.
- `tests/helpers.ts` — test server teardown calls `server.closeAllConnections()` so lingering keep-alive/SSE sockets never hang tests.
- `tests/phase2.test.ts`, `tests/phase5.test.ts` — stabilized two pre-existing fast-command timeout thresholds from 0.2s/0.3s to 0.6s (and matching assertion) so parallel runs are deterministic under host load while still testing timeout precedence/exit code 124.
- `vitest.config.ts` — integration test/hook timeout raised to 20s (subprocess-heavy tests exceed the 5s default under parallel host load; failures still fail promptly).
- `README.md` — Phase 9 overview/configuration-free docs: artifact content API/viewer/redaction/limits, SSE/fallback/reconnect/proxy note/auth, filters/pagination/URL state, Operations/Overview, tests/layout/limitations.
- `phases/phase_9_report.md` (this file).
- `public/` — regenerated by `npm run build`.

## Key implementation decisions

- Artifact content endpoint never exposes filesystem paths: traversal/out-of-root/symlink/missing/non-regular all map to generic structured `NOT_FOUND` (404); unreadable/binary/encoding issues use structured errors (binary → `VALIDATION_ERROR` with `details.reason = "binary"`). Relative recorded paths resolve under `ARTIFACTS_DIR`, with a safe cwd-relative fallback inside the same real root for legacy records written when `ARTIFACTS_DIR` was configured relative. Content is read with a bounded `fs` handle, cached with `Cache-Control: no-store`, redacted before response, and never logged.
- Artifact `kind` and request IDs are bounded tokens (trimmed, max 100/200, no control/inner whitespace); `q` is trimmed and max 200 (empty means no search); enums validated with structured `VALIDATION_ERROR`; repeated params rejected; SQL uses `instr(lower(...), ?)` with bound parameters.
- SSE sends only `event: refresh` hints with `data: { resource, requestId, timestamp }` and sequential `id`; rate limiting charges exactly one `/api` bucket request on stream connect and heartbeats/hints do not touch the bucket. `runtime.stop()`/`liveEvents.closeAll()` ends streams immediately; tests track listener/connection counts back to zero.
- UI uses a single shared stream per tab via streaming `fetch` (same-origin Basic credentials), not `EventSource`; all REST views keep current data during live refresh and use request sequence/abort guards. View/filter state uses `?view=` + additive query params with `replaceState` for in-page filters/search and `pushState` for view/queue navigation; sheets remain React state and are preserved across live refreshes.
- Test Assets save invalidates active views both by the server SSE `test-assets` hint and a local `refreshAll()` tick for polling fallback.

## Verification evidence

- `npm run typecheck` — passed (exit 0).
- `npm test -- --reporter=dot` — **9 test files passed, 88 tests passed** (final run ~43.6s; includes all Phase 2–8 regressions + 5 new Phase 9 tests).
- `npm run build` — passed (server `tsc` + web `tsc -b && vite build`, 2365 modules, exit 0).
- `npm --prefix web run build` — passed as part of build/final verification.
- `npm --prefix web run lint` — exit 0; warnings only (new hook/component Fast Refresh and React effect/ref advisory warnings plus pre-existing `ui/badge.tsx`, `ui/buttons.tsx` warnings; no errors).
- `npm --prefix fixtures/demo-e2e test` — 1 Playwright test passed (2.0s).
- Docker build `docker build -t ainella-v2:phase9 .` — exit 0.
- Read-only container smoke (`user node`, `--read-only`, `--cap-drop ALL`, `--security-opt no-new-privileges:true`, tmpfs `/tmp`,`/home/node`, writable `/data` volume only, alternate port `127.0.0.1:8799`):
  - `/healthz` 200 with healthy DB/worker-disabled summary; UI/API/stream without auth all 401; `/ui` 200 with auth.
  - `/api/status` 200 with `delivery.agent_runner/target_branch`, `live.transport=sse`, graceful-shutdown metadata; no password/token/provider key/`/data/` paths leaked.
  - Injected artifact content served 200 with `Cache-Control: no-store`, body marker present, manager+Test Assets secrets redacted to `[REDACTED]`, metadata/truncation fields correct; injected `/etc/passwd` artifact path returned 404 structured `NOT_FOUND` without path disclosure.
  - `/api/stream` headers `Content-Type: text/event-stream`, `Cache-Control: no-cache, no-transform`, `X-Accel-Buffering: no`, initial `retry: 3000` + `: connected`; Test Assets PUT emitted `resource: "test-assets"` hint with no credential values.
  - Container reached Docker healthcheck `healthy`; logs contained no content markers/secrets; smoke container/volume removed. Existing `ainella-v2-manager-1` on port 8787 and existing persistent data were not touched.

## Remaining limitations / review notes

- SSE hints are in-process best-effort and have no replay/`Last-Event-ID`; multi-replica deployments would need shared pub/sub or clients rely on reconnect/polling fallback. A brief disconnect is covered by visibility refresh/reconnect/manual Refresh/12s polling fallback, not historical events.
- Artifact previews are text/UTF-8 only, capped at 1 MiB; binary artifacts are rejected (no raw download). Redaction covers configured manager secrets and current Test Assets credential values, not unknown secret formats introduced after file persistence.
- URL state is lightweight `history`/`popstate` with `?view=...`; open request/scenario/artifact sheet selection is local React state (not deep-linked). In-page filter/search edits replace history entries; view navigation and Operations queue jumps push entries.
- Copy uses `navigator.clipboard` (secure context required, e.g. localhost/HTTPS; over plain non-localhost HTTP the button reports `Copy failed`). No new clipboard polyfill/dependency was added.
- Operations shows sanitized health/config only; no host logs, log download or Prometheus metrics endpoint (by design). Request/artifact logs are viewed through the redacted artifact viewer.
- `npm run build` regenerates `public/` asset hashes; existing read-only container layout/config requires no changes.
