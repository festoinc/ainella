# Phase 9 — Production UI & Operations

## Goal

Turn the read-only shadcn dashboard into a production operations surface: authenticated artifact/log viewing, reliable live updates with SSE + polling fallback, server-backed search/filter/pagination with URL-synced state, and operational health views for worker/queue/recovery/delivery status. Preserve the existing read-only dashboard model (only Test Assets remains writable), browser-native Basic Auth and the hardened container constraints.

## Decisions locked

- **UI auth:** keep existing Phase 7 browser-native HTTP Basic Auth for all UI/static/API routes. New artifact content and live-stream endpoints use the same auth; no custom login/logout page or cookie sessions.
- **Artifact/log viewer + Artifacts page:** add authenticated read-only `GET /api/artifacts/:id/content` with strict artifact-storage confinement, text/UTF-8 handling, size cap + truncation metadata, secret/credential redaction, and clear structured errors. Add a dedicated **Artifacts** nav page with server-backed filters (`kind`, `requestId`, title/path search `q`) + cursor pagination; make artifact rows in Request/Scenario/Overview views clickable to open a read-only viewer sheet/dialog with line numbers, wrap toggle, in-artifact search, JSON pretty-print toggle when applicable, copy button, size/truncation metadata and refresh. No arbitrary file path access and no raw unredacted download.
- **Reliable live updates:** add in-process change notifier + authenticated SSE-style stream `GET /api/stream` sending lightweight `refresh`/invalidation hints (resource names/request IDs, no payloads/secrets). Browser client uses streaming `fetch`, auto-reconnect with exponential backoff, heartbeat, visibility pause/resume, connection status, manual refresh, and periodic polling fallback (~10–15s) when streaming is unavailable. UI revalidates existing REST endpoints; no duplicated stream data. Cleanly close stream clients/timers on shutdown/tests.
- **Richer filters and pagination:** server-side search/filter + “Load more” cursor pagination with loaded result counts and clear loading/no-more states across:
  - Scenarios: text search, mode, surface, coverage
  - Requests: status, kind, text search (ID/summary/kind)
  - Test runs: status, request ID, text search (command/test names)
  - Artifacts: kind, request ID, text search (title/path/ID)
  Filter state persists in the URL query string (shareable/back-forward) using lightweight history/popstate handling; no new routing dependency required. Existing array responses keep `next_cursor`/`has_more`; filters are additive API query params.
- **Operations / operational health view:** add an **Operations** nav page consuming `/api/status` with worker state/active request link, queue counts, oldest queued age, last recovery summary, delivery/provider/model config, DB status, rate-limit config summary, uptime and live connection health. Clicking queue counts jumps to filtered Requests. Add a compact health/status strip on Overview. Do not expose host stdout logs or secrets; request/artifact logs are viewed through the artifact viewer.
- Keep Phase 2–8 behavior, structured errors, auth/rate limits, idempotency/recovery, shadcn styling, read-only API except Test Assets, deterministic tests and container read-only compatibility.

## Artifact content API and security

`GET /api/artifacts/:id/content` (UI Basic Auth, API rate limit):

- Look up artifact by ID from read DB; missing artifact → structured `NOT_FOUND` 404. Validate path param.
- Resolve file safely:
  - Resolve relative paths under `config.artifactsDir`; for absolute record paths, verify realpath is still inside `config.artifactsDir`.
  - Use `fs.realpath`/`path.resolve` and require the real path to equal or be inside the real `artifactsDir` root; reject missing/non-regular files and symlink escapes. Out-of-root or missing files return structured `NOT_FOUND` 404 (do not expose filesystem paths).
- Read only regular text files up to a bounded preview cap (e.g. 1 MiB): return `{ artifact, content, truncated, totalBytes, bytesRead, isJson }` or equivalent typed shape; never read unbounded files. Detect binary (e.g. NUL bytes) and return a clear structured error instead of serving binary garbage. Handle invalid UTF-8 safely.
- Redact manager config secrets and test asset credential values from returned content before sending; set `Cache-Control: no-store`. Never log artifact content.
- Artifact list filters: extend `GET /api/artifacts` with `kind?`, `requestId?`, `q?` (case-insensitive match title/path/id/requestId) while preserving cursor pagination/ordering and validation errors. Add matching filter support to page query in `db.ts`.
- UI viewer: load metadata list + content lazily on open; show title/kind/path/request link/time, size/truncation notice, loading/error states with structured error message, line-numbered monospace text, wrap toggle, search box highlighting/matches within content, pretty-print toggle for JSON artifacts (`isJson`/parse attempt; keep raw option or format indented), copy button with feedback, refresh button; do not render unsafe HTML/markdown from artifact content (plain text only). Handle large/truncated/binary errors gracefully.
- Reuse a shared artifact viewer component from RequestSheet, ScenarioSheet, Overview artifacts, and new Artifacts page; avoid duplicated viewers.

## Live updates (SSE + fallback)

Backend:

- Add a small in-process change notifier/event bus (e.g. `src/liveEvents.ts`) created in runtime/app deps and shared with worker/MCP/app. Emit coarse refresh hints on meaningful mutations: request queued/cancelled/recovered, worker stage/status/event/result/review/delivery changes, Test Assets save, scenario/test run/artifact updates. Payloads are minimal hints (e.g. `resource` list / `requestId`, timestamp), never content, tokens, credentials or full payloads.
- `GET /api/stream` (UI Basic Auth, inside `/api`, no generic JSON body):
  - Headers: `Content-Type: text/event-stream`, `Cache-Control: no-cache, no-transform`, `Connection: keep-alive`, `X-Accel-Buffering: no`; disable proxy buffering if applicable.
  - Send initial connected comment/event, periodic heartbeat comments (~15s), and SSE `event: refresh`/`data:` JSON hints when changes occur; include event `id`/retry guidance as useful.
  - Track connected clients, remove on close/abort/error; close all streams cleanly on `runtime.stop()`/server shutdown so process/tests exit promptly; cleanup heartbeat timers (unref/bound).
  - Rate limiting: ensure SSE route doesn't consume/refill API bucket continuously; handle initial request under existing middleware appropriately and document. Do not allow SSE to hang test teardown.
- Keep `/api/status` (Phase 8) and all existing endpoints working; status can include connection/worker info as already provided.

Frontend:

- Replace/augment `web/src/lib/use-live-data.ts` with shared live client/provider:
  - One stream subscription per app/tab using `fetch('/api/stream', { headers: { Accept: 'text/event-stream' } })` (same-origin browser Basic credentials) and `ReadableStream` line parsing; do not use EventSource if auth/abort handling is less reliable.
  - On refresh hint matching current resource or coarse refresh, re-fetch active data; keep current data during refresh (no blank flicker); avoid stale response overwrites via cancellation/sequence guards.
  - Auto-reconnect with exponential backoff (e.g. 1s → 30s jitter capped), reset after success; pause when document hidden and refetch/resume on visibility; periodic polling fallback (~10–15s) when stream disconnected/unsupported (configure per page e.g. 10–15s) and normal initial load; manual refresh control triggers active refetch.
  - Expose connection state (`connected`, `reconnecting`, `polling`, `offline`/fallback), last updated time, refresh function; handle auth/network errors without infinite tight loops.
  - Add a compact live/connection indicator + manual Refresh button in app chrome/Operations; preserve open request/scenario sheets and user selections across live updates.
- Ensure current pages (Overview, Scenarios, Requests, Test runs, Test Assets, request/scenario sheets) continue to load and refresh reliably; Test Assets save should invalidate relevant view state.

## Server-side filters, pagination and URL-synced state

Extend API/query layer while preserving Phase 8 pagination and structured `VALIDATION_ERROR` behavior:

- Scenarios (`GET /api/scenarios`, MCP `list_scenarios` if filter parity is easy): add `q` text search over title/description/id (case-insensitive); keep `mode`, `surface`, `coverage`, `limit`, `cursor`, stable ordering/cursor logic; combine filters + search + cursor correctly.
- Requests (`GET /api/requests`, MCP `list_requests`): add `q` search over id/kind/summary/error (case-insensitive, bounded length); keep status/kind/limit/cursor.
- Test runs (`GET /api/test-runs`): add `status` enum (`passed|failed`), `requestId`, and `q` search over command/request id and linked test result names/files; preserve cursor/order.
- Artifacts (`GET /api/artifacts`): add `kind`, `requestId`, `q` as above.
- Validate all new query params (enum, ID bounded, q trimmed/max length e.g. 200 chars) and return structured `VALIDATION_ERROR`; SQL parameters must remain parameterized (no injection); filters must work with cursor pagination and produce deterministic non-overlapping complete pages in tests.
- UI list pages:
  - Scenarios: remove client-only search; send search/filter params to API; debounce search input (e.g. 200–300ms); Load more appends next page (dedupe by ID, reset on filter change); loaded count badge/no-more state; keep responsive filter bar.
  - Requests: add status + kind selects + search input; Load more; URL-synced filters; open request sheet preserved.
  - Test runs: add status/request ID/search filters + Load more; preserve accordion/test details and live updates.
  - Artifacts: new page with kind/request ID/search filters + Load more; click opens artifact viewer.
  - Use URL query params for view + filter/search values (history replace/push + popstate support) so refresh/back/forward/share links restore view and filters; Operations queue-count clicks navigate to Requests with status filter in URL.
- Keep lists usable on mobile and preserve shadcn components/style.

## Operations / health UI

- Add `Operations` nav page (new icon/label, responsive mobile nav) using typed `/api/status` response:
  - Overall/banner health: status, uptime, DB check, live connection status, last updated; error state if status endpoint fails.
  - Worker card: enabled/started, active request ID (link opens RequestSheet), active stage, queue counts per status (queued/running/reviewing/terminal totals), oldest queued age/created time; queue-count buttons navigate to filtered Requests.
  - Recovery card: last recovery summary/timestamp (recovered/failed counts if provided), graceful shutdown/requeue note if available.
  - Configuration card: runner/provider/model, delivery mode/target branch/sanitized remote (read-only), rate-limit enabled/config summary, no secrets/paths.
  - Manual refresh + auto live refresh; clear loading/error/empty states.
- Add compact operational health/status strip/card on Overview (worker state, queue/active counts, DB health, link to Operations) using `/api/status` or overview/status data; keep existing overview stats/tables.
- Update `web/src/lib/api.ts` types for status/filter/artifact content/SSE events and error envelope handling.

## Documentation and compatibility

- Update README with artifact viewer/API, SSE live updates/fallback behavior, filter/URL behavior, Operations page, auth note (Basic Auth required for stream/content) and any operational caveats (SSE proxy buffering/reconnect, read-only container compatibility).
- No new external frontend dependency required; keep existing React/Tailwind/shadcn/Radix stack. Ensure `npm run build` in `web` passes.
- Keep artifact content endpoint and SSE stream protected by Basic Auth and safe with rate limits; no secrets/credentials in responses/logs/events.

## Tests planned

Add `tests/phase9.test.ts` (and update helpers/existing tests as needed):

1. Artifact content/security:
   - authenticated content read returns text/JSON + metadata/truncation flag; missing artifact -> structured 404; missing file/out-of-root path/symlink escape/traversal -> 404; binary or unreadable returns structured error; large file truncates at cap; config secret and test-asset credential values redacted; unauthenticated request -> 401.
   - artifact list filters (`kind`, `requestId`, `q`) + pagination + invalid filters.
2. Filters/pagination:
   - scenarios q + mode/surface/coverage combined with cursor pages disjoint/complete; requests q + status/kind; test runs status/requestId/q (command/test names); artifacts kind/requestId/q; invalid query params/cursor -> structured `VALIDATION_ERROR`; existing cursor fields preserved.
3. SSE live stream:
   - `/api/stream` requires Basic Auth; returns `text/event-stream` headers; initial connect/heartbeat; refresh event emitted when request queued/updated/Test Assets saved; event contains no secrets/credentials/large payloads; client abort removes listener; runtime stop closes stream and leaves no hanging timers; rate limit/route behavior doesn't break existing API tests.
   - Verify event bus emits refresh hints for worker/MCP/app mutations (test via runtime/app or injected emitter).
4. Operations/status:
   - `/api/status` typed data used by UI; existing Phase 8 status remains correct; UI build/typecheck passes with new components; new artifact/stream endpoints auth + error envelopes.
5. Regressions:
   - all Phase 2–8 tests still pass (auth headers, structured errors, pagination, rate limits, recovery, logs), fixture E2E unaffected; frontend build succeeds; Docker build/container health smoke if feasible (read-only rootfs, no new writable paths).

## Acceptance criteria

1. Authenticated artifact content endpoint safely serves redacted text/JSON previews with size cap/truncation and strict artifact-root confinement (no traversal/symlink escape/arbitrary paths); dedicated Artifacts page + shared viewer works from request/scenario/overview lists with line numbers, wrap/search/JSON/copy/refresh/error states.
2. SSE `/api/stream` works under Basic Auth with lightweight refresh hints, heartbeats, reconnect/backoff, visibility pause/resume, connection indicator, manual refresh and polling fallback; clean teardown/no hanging connections; no secrets in events.
3. Server-side filtering + cursor “Load more” works for scenarios, requests, test runs and artifacts; URL query state restores view/filters across refresh/back/forward; counts/no-more/reset states correct; existing pagination contracts preserved.
4. New Operations nav page + Overview health strip show worker/queue/active request/oldest queued/recovery/delivery/DB/rate-limit/uptime/live status from `/api/status`; queue counts navigate to filtered Requests; no secrets/host logs exposed.
5. Existing read-only dashboard behavior (except Test Assets writes), Basic Auth, structured errors, shadcn styling and Phase 2–8 regressions remain intact.
6. Typecheck, full tests (new Phase 9 + all existing), frontend build/lint if configured, fixture E2E, and Docker/container smoke checks pass; README updated.
