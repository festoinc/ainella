# Phase 8 — Production MCP & API

## Goal

Make the remote MCP and dashboard API production-ready: strong input validation, idempotent job submission, cursor pagination, consistent structured errors, per-client rate limits, structured redacted observability and crash/restart recovery with graceful shutdown.

## Decisions locked

- **Idempotency:** optional client `idempotency_key` on job-creating MCP tools (`plan_scenario`, `create_test`, `fix_tests`, `update_project_description`) only. Key 1–200 characters, unique per project + tool/kind, retained with the request (no TTL). Same key + same canonical arguments replays the existing request without creating a duplicate job/event; same key + different arguments returns `IDEMPOTENCY_CONFLICT` with the existing `request_id`. `delete_scenarios` does not take an idempotency key.
- **Structured errors:** standardize HTTP API and MCP tool errors on `{ error: { code, message, details? } }` with stable codes and consistent HTTP status mapping. Update dashboard error parsing and tests. Transport-level `/mcp` JSON-RPC errors (auth/method/rate-limit) remain JSON-RPC error envelopes with proper HTTP status.
- **Pagination:** cursor-based opaque pagination (`limit` + `cursor`) returning existing array fields plus `next_cursor` and `has_more`. Cover MCP `list_requests`, `list_scenarios` and HTTP `/api/scenarios`, `/api/requests`, `/api/test-runs`, `/api/artifacts`. Defaults: 20 where currently 20; other list endpoints default 50; max 100. Invalid limits/cursors return `VALIDATION_ERROR`.
- **Rate limits:** in-memory per-client sliding/fixed-window limits for single-instance manager, keyed by authenticated principal/token + client IP with configurable `TRUST_PROXY`. Separate configurable buckets for `/mcp`, `/api`, and Test Assets writes; `/healthz` exempt. Return HTTP `429`, `Retry-After`, and `RATE_LIMITED` error. Defaults: MCP 120/min, API 300/min, Test Assets writes 30/min; env-configurable and disableable for tests/dev.
- **Observability:** structured JSON logs to stdout with configurable `LOG_LEVEL`/`LOG_FORMAT`, redacted secrets, per-request access logs with correlation/request ID, MCP tool-call logs, worker lifecycle/retry/delivery/recovery logs, and enhanced health + authenticated operational status endpoint. No Prometheus `/metrics` endpoint in Phase 8 (deferred).
- **Crash/restart recovery:** on worker start, detect orphaned `running`/`reviewing` requests and automatically requeue them while preserving request ID, workspace/branch, artifacts, review history and idempotency records; emit a recovery event. Recovery consumes an attempt; if `max_attempts` is exhausted, mark `failed` with a clear recovery error. On graceful `SIGTERM`/`SIGINT`, stop claiming new work, abort the active process group, and requeue the interrupted request for recovery rather than losing it.
- **Compatibility:** preserve Phase 2–7 behavior, schema migrations idempotency, read-only UI DB connection, auth, security redaction, container hardening and deterministic tests. No real provider/network calls in automated tests.

## Configuration

Add env config fields (with `.env.example`, Compose, README updates):

```text
LOG_LEVEL=info                 # debug|info|warn|error|silent
LOG_FORMAT=json                # json|pretty
TRUST_PROXY=false              # false or Express trust proxy value (e.g. 1, loopback)
RATE_LIMIT_ENABLED=true
RATE_LIMIT_MCP_PER_MINUTE=120
RATE_LIMIT_API_PER_MINUTE=300
RATE_LIMIT_TEST_ASSETS_WRITES_PER_MINUTE=30
```

Validation/defaults:

- Validate numeric limits are positive integers (or disabled via `RATE_LIMIT_ENABLED=false`); invalid values fail config load clearly or fall back per existing config conventions (prefer fail-clear for invalid explicit values).
- `TRUST_PROXY` configured on Express `app.set('trust proxy', ...)` only when enabled; default false.
- Keep Phase 7 `_FILE` secret support and redaction intact.
- Logger config must work under read-only container rootfs (stdout only, no log files).

## Structured errors and validation

Create shared error helpers (e.g. `AppError` / `ErrorCode` / `toErrorEnvelope`) and use them across MCP tools and HTTP API.

Envelope:

```json
{ "error": { "code": "VALIDATION_ERROR", "message": "Human readable message", "details": { } } }
```

Stable codes and HTTP status mapping:

- `VALIDATION_ERROR` → 400
- `UNAUTHORIZED` → 401
- `NOT_FOUND` → 404
- `METHOD_NOT_ALLOWED` → 405
- `CONFLICT`, `IDEMPOTENCY_CONFLICT`, `INVALID_STATE` → 409
- `PAYLOAD_TOO_LARGE` → 413
- `RATE_LIMITED` → 429
- `INTERNAL_ERROR` → 500
- `SERVICE_UNAVAILABLE` → 503

Behavior:

- HTTP `/api/*` errors use the envelope; include `details.issues` / field errors for validation where useful; never echo secrets or test asset credentials.
- MCP tool errors use the same envelope inside `isError: true` tool result content. Business/validation errors raised in handlers (unknown scenario, invalid request state, idempotency conflict, invalid cursor, etc.) use structured codes. Preserve existing MCP transport JSON-RPC auth/method errors (rate-limit transport error uses JSON-RPC code `-32029` plus `Retry-After`).
- Validation hardening:
  - Malformed JSON body and oversized body (`express.json` limit) map to structured `VALIDATION_ERROR` / `PAYLOAD_TOO_LARGE` (not generic 500).
  - Validate query params: status/kind enums where applicable, `limit` integer 1..100, `cursor` non-empty string; reject invalid types/values with structured error.
  - Validate IDs/path params non-empty/length-bounded; job inputs and test asset payloads keep reasonable length/array bounds so huge inputs fail cleanly.
  - Preserve existing Zod schemas; add explicit `idempotency_key` schema (string, trimmed non-empty, max 200) and structured errors for conflicts/not-found/invalid states.
  - Update dashboard `web/src/lib/api.ts` and components/tests to read `error.message` from the new envelope while preserving friendly UI errors.

## Idempotency

Schema/migration:

- Add nullable columns to `requests`: `idempotency_key`, `idempotency_tool` (or equivalent tool/kind field), `idempotency_hash`.
- Add partial unique index on `(project_id, idempotency_tool, idempotency_key)` where key is not null.
- Migration must be safe for existing DBs/rows; old requests have null idempotency fields.

Behavior for `plan_scenario`, `create_test`, `fix_tests`, `update_project_description`:

- Compute canonical request fingerprint (stable deep-sorted JSON, SHA-256) from the normalized tool arguments excluding `idempotency_key`.
- In a transaction: look up existing row by project + tool + key.
  - None: create request as today with key/tool/hash; return normal queue response (`{ request_id, status }`).
  - Existing with matching hash: return existing request's current status with same `request_id` and `idempotent_replay: true`; do not create another request/event/job or call `onQueued` queued wake unnecessarily.
  - Existing with different hash: return structured `IDEMPOTENCY_CONFLICT` error with `details.request_id` = existing id and tool/kind context.
- Keys are scoped per project + tool; same key on a different tool is independent. No TTL/expiry; retained with request row.
- Existing jobs/cancel/wait/get/list flows remain untouched.
- Same idempotency key must not duplicate work across retries/restarts; recovery preserves idempotency columns.

## Pagination

Add reusable cursor helpers (opaque base64url cursor with stable sort keys, e.g. `created_at` + id/rowid) and update list queries/API/tools:

- MCP `list_requests`: params `status?`, `kind?`, `limit?` (default 20, max 100), `cursor?`; response `{ requests, next_cursor, has_more }`.
- MCP `list_scenarios`: params `limit?` (default 20, max 100), `cursor?`; response `{ scenarios, next_cursor, has_more }`.
- HTTP `GET /api/scenarios`, `GET /api/requests`, `GET /api/test-runs`, `GET /api/artifacts`: query `limit?` + `cursor?` (preserve existing filters); responses keep existing top-level array keys and add `next_cursor`, `has_more`.
- Default page sizes: 20 for MCP lists; 50 for HTTP list endpoints (including test-runs where previously 50); max 100. Internal overview calls can keep bounded `limit: 100` or equivalent.
- Stable ordering (newest first for requests/runs/artifacts, existing scenario ordering) with deterministic tie-breaker; fetch `limit + 1` to compute `has_more`/`next_cursor`; no duplicates/skips across pages in tests.
- Invalid cursor, negative/zero/too-large/non-integer limit → structured `VALIDATION_ERROR`.
- Keep existing responses valid for existing UI/tests; `next_cursor` null and `has_more` false when no more data.

## Rate limits

Implement reusable in-memory limiter (sliding/fixed window per minute) middleware in app layer; testable with injected/low limits via config. No external store; document single-instance limitation.

Buckets and identity:

- `/mcp` bucket: `RATE_LIMIT_MCP_PER_MINUTE` (default 120/min).
- `/api` bucket: `RATE_LIMIT_API_PER_MINUTE` (default 300/min).
- Test Assets writes (`PUT /api/test-assets`; optionally include POST/PUT writes if any) bucket: `RATE_LIMIT_TEST_ASSETS_WRITES_PER_MINUTE` (default 30/min). Keep API read/other bucket separate or apply write bucket on PUT in addition to API bucket as sensible; tests verify write limit.
- Identity: authenticated principal (UI username for UI/API, token identity/hash for MCP; for single token use token + IP) + client IP (`req.ip` honoring `TRUST_PROXY`). Do not log raw tokens.
- `/healthz` exempt. Rate limiting runs after auth so unauthenticated requests still get auth errors (or avoid leaking bucket behavior); choose consistent ordering and test.
- On limit exceeded: HTTP `429`, `Retry-After` seconds header, optional rate-limit headers; `/api` structured `RATE_LIMITED` JSON envelope; `/mcp` JSON-RPC error code `-32029` with `data: { code: 'RATE_LIMITED', ... }` and message; no job work performed.
- Prune stale buckets to keep memory bounded; unref any cleanup timers.
- Config supports disabling (`RATE_LIMIT_ENABLED=false`) for tests/dev; defaults must not break existing test suites (which make few requests).

## Observability

### Structured logger

Add a small logger module (e.g. `src/logger.ts`) with:

- Levels `debug|info|warn|error|silent`, `LOG_LEVEL` default `info`.
- Formats `json` (one JSON object per line, default) and `pretty` (human-readable for local dev), `LOG_FORMAT` default `json`.
- Redaction of resolved config secrets and known sensitive patterns before writing; never log passwords/tokens/credentials/raw test asset values/SSH key contents.
- Child context fields (e.g. `requestId`, `method`, `path`, `status`, `durationMs`, `tool`, `event`, `attempt`).
- Replace ad-hoc `console.log`/`console.error` operational logging in app/mcp/worker/runtime/piRunner/delivery where practical with logger; avoid duplicate noisy logs.

### Request/correlation IDs and logs

- Accept incoming `X-Request-Id` if safe/truncated (e.g. 1–128 chars `[A-Za-z0-9._-]`) else generate UUID; set `X-Request-Id` response header; include in logs.
- HTTP access log: one structured entry per request with requestId, method, path (without sensitive query values; redact if needed), status, durationMs, authenticated principal category (not credential), no bodies/secrets.
- MCP tool-call logs: tool name, durationMs, outcome/errorCode, request_id when applicable; no raw docs/credentials/tokens.
- Worker/architect/delivery lifecycle logs: queued/wake? worker started/finished, attempt, verdict, retry, delivery result, failure, cancellation, recovery/requeue, graceful shutdown with requestId/attempt/duration; redacted error messages.
- Startup/shutdown logs use logger, redacted; do not print secrets.

### Enhanced health/status

- `GET /healthz` (public): keep existing fields needed for compatibility, add DB check + worker state + queue summary (`queued`, `running`, `reviewing`, `stuck?` minimal counts or safe summary) and time; no secrets, credentials, paths or provider keys. Return 200 healthy / 503 error.
- Add authenticated `GET /api/status` (UI Basic Auth) returning richer operational status: uptime, worker enabled/started/activeRequestId/activeStage, queue counts by status, oldest queued age/createdAt, active request attempt, recent recovery summary/last recovery info, delivery mode/provider/model, DB check, rate-limit enabled config summary (no secrets). No raw request payloads or credentials. UI can ignore for Phase 8 (Phase 9 will surface).
- Expose worker status safely (method on `Worker`), update after start/stop/recovery/active changes.

## Crash/restart recovery and graceful shutdown

### Startup recovery (crash/restart)

When worker starts (workerEnabled true), run recovery before claiming queued work:

- Find requests with non-terminal in-flight statuses `running` or `reviewing` (orphaned from a previous process). Do not touch `queued`, terminal, or `cancelled` requests.
- For each orphaned request:
  - If `attempt < maxAttempts`: transition to `queued`, increment `attempt` by 1, clear transient error if appropriate, reset review/start timestamps only as needed for a clean re-attempt while preserving `result_json`, `review_json`, `branch`, `workspace_path`, `commit_sha`, delivery fields, idempotency columns, artifacts and review history; add event `recovery_requeued` with previous status/attempt/new attempt; log redacted.
  - If `attempt >= maxAttempts`: mark `failed` with clear error (e.g. `Request interrupted by process restart; recovery attempts exhausted`), set `finished_at`/updated timestamps, add event `recovery_failed`, preserve all existing branch/commit/review/result/delivery/artifact/idempotency data; log.
- Recovery runs once per worker start, before loop claims work; idempotent if called again with nothing orphaned. Summary logged and available to status endpoint (e.g. recovered/failed counts, timestamp).
- Worker execution after recovery must handle existing workspace/branch safely (reuse/reset as Phase 2–6 code allows) and existing tests/fake runner paths.

### Graceful shutdown

- `Worker.stop()` / `SIGTERM`/`SIGINT`: stop claiming new queued work, abort active worker/architect controllers with shutdown reason, kill process groups per existing `processControl`, wait for active processing loop to unwind.
- If active request is not terminal and not explicitly cancelled, requeue it for next start: transition to `queued` (keep attempt or follow bounded recovery convention clearly documented) with event `requeued_for_shutdown`; preserve branch/workspace/artifacts/result/review/commit/delivery/idempotency; do not mark failed as a normal shutdown. On next worker start it is claimed from queue (and startup recovery handles any true crash leftovers).
- Explicit user `cancel_request` remains `cancelled`, not requeued. Ensure shutdown abort handling cannot race with failure retry logic to overwrite the requeued/cancelled state.
- Shutdown must complete promptly (process group kill, clear cancel poll/interval timers, close DB only after worker stops in runtime stop).
- `runtime.stop()` / server shutdown closes resources cleanly; `index.ts` logs shutdown without secrets.

## Tests planned

Add `tests/phase8.test.ts` plus update helpers/existing tests for new error envelopes, auth/log settings and pagination fields:

1. Structured errors/validation:
   - HTTP invalid JSON / oversized payload → structured codes/statuses; invalid query/limit/cursor → `VALIDATION_ERROR`; not-found/invalid-state/idempotency-conflict/rate-limit codes.
   - MCP tool validation/business errors return `isError` with `{ error: { code, message, details? } }`.
   - UI error parser handles new envelope; existing tests updated.
   - Error messages redact secrets/credentials.
2. Idempotency:
   - same key + same args returns same `request_id` with `idempotent_replay: true`, no duplicate request/event; different args → `IDEMPOTENCY_CONFLICT` with existing request_id; independent across tools/projects; key length/non-empty validation; persisted across restart/recovery; existing requests without keys unaffected.
   - test across `plan_scenario`, `create_test`, `fix_tests`, `update_project_description`; `delete_scenarios` unchanged.
3. Pagination:
   - MCP `list_requests`, `list_scenarios` and HTTP `/api/scenarios`, `/api/requests`, `/api/test-runs`, `/api/artifacts` with seed > page size: pages disjoint/complete, `next_cursor`/`has_more` accurate, existing array keys preserved, filters + cursor combine, invalid cursor/limit errors, default/max caps.
4. Rate limits:
   - low configured limits per bucket; within limit allowed; exceeding returns 429 + `Retry-After` + structured `RATE_LIMITED` (MCP JSON-RPC -32029), no job created for rate-limited request; separate buckets/identities; `/healthz` exempt; trust-proxy behavior if tested; disabled flag bypasses; cleanup/in-memory.
5. Observability:
   - capture logs/intercept output or inject logger stream: JSON lines parseable, levels/format respected, request ID header/context, access/tool/worker lifecycle entries, no secret/credential values; health/status endpoints return queue/worker/DB info and auth-protected `/api/status`; no secrets/paths.
6. Crash/restart recovery & shutdown:
   - create request in `running`/`reviewing` with attempt < max; worker.start recovers to queued + attempt+1 + `recovery_requeued` event, preserves idempotency/artifacts/branch/result/review and processes with fake runner.
   - attempt == max recovers to `failed` + `recovery_failed`, preserves data.
   - graceful stop while active requeues `queued` with `requeued_for_shutdown` (not failed/cancelled), preserves data; explicit cancel stays cancelled; runtime stop clean/no hangs.
   - idempotent recovery when no orphans; worker disabled behavior documented/tested.
7. Regressions:
   - all previous Phase 2–7 tests updated for new error envelope/auth/log noise and passing; fixture E2E unaffected.

## Acceptance criteria

1. Idempotency keys work for all four job-creating MCP tools with atomic persistence, replay/conflict semantics, no duplicate jobs and restart preservation.
2. Standard structured error envelope used across HTTP API and MCP tool errors with stable codes/status mapping; validation covers malformed JSON, sizes, query/path/tool inputs; UI still shows errors properly.
3. Cursor pagination works on all specified MCP/API list endpoints with stable ordering, existing response keys plus `next_cursor`/`has_more`, defaults/max, and invalid cursor/limit errors.
4. Configurable in-memory rate limits enforce per-client buckets for MCP/API/Test Assets writes with 429/`Retry-After`/structured errors, `/healthz` exempt and `TRUST_PROXY` honored.
5. Structured JSON logging with redaction, request IDs/access logs, MCP tool logs, worker lifecycle logs; `/healthz` enhanced safely and authenticated `/api/status` exposes operational state.
6. Crash/restart recovery requeues orphaned running/reviewing requests within attempt budget or fails cleanly preserving evidence; graceful shutdown requeues active work without loss; explicit cancel untouched; no hangs.
7. `.env.example`, Compose, README document new config/ops behavior; secrets never logged/returned; container read-only compatibility retained.
8. Typecheck, full test suite (updated Phase 2–7 + new Phase 8 tests), frontend build, fixture E2E and Docker/compose verification pass; existing functionality preserved.
