# Phase 3 — Real Architect Review Loop

## Goal

Replace the Phase 2 placeholder auto-approver with a real, fresh-session Pi architect that reviews each worker attempt inside the isolated E2E test repository environment. The architect validates the worker's result, tests, diff and evidence, returns a structured verdict, and drives automatic retries with actionable feedback.

No application source code is available to the worker or architect. Review happens against the E2E test repository workspace, worker artifacts and test output only.

## Current state after Phase 2

- `src/reviewer.ts` contains `Phase2AutoApproveReviewer`, which approves every result with a placeholder note.
- `PiCliRunner` currently delegates `runArchitect` to that placeholder.
- Worker execution already:
  - runs Pi CLI in JSON mode as a subprocess
  - uses `PI_PROVIDER`, `PI_MODEL`, `PI_PROVIDER_API_KEY`
  - creates worktrees on `ai/<request-id>`
  - copies `test_assets.yaml` untracked
  - runs tests and records raw output
  - creates local commits
  - validates `result.json`
  - supports timeout, cancellation and process-group kill
- Request lifecycle already supports `queued -> running -> reviewing -> approved / rejected / failed / cancelled`, including `requeueForRetry` and `MAX_ATTEMPTS`.
- Reviews are persisted in the `reviews` table and shown in the UI.

## Locked decisions

- Architect runs as a **fresh Pi CLI subprocess** using the same `--mode json` integration as the worker.
- Architect uses the same provider/model/API key env as the worker:
  - `PI_PROVIDER`
  - `PI_MODEL`
  - `PI_PROVIDER_API_KEY`
- Remove `Phase2AutoApproveReviewer` and the placeholder approval behavior.
- Architect runs in a **disposable detached review worktree** at the worker commit, not the worker's branch workspace, so review commands cannot mutate the worker branch.
- YOLO permissions remain inside the container; no Pi tools/resources are disabled.
- No app source code exists in the review workspace or container.
- Architect timeout defaults to 30 minutes and is configurable via env.
- One request/job at a time remains enforced.
- Real provider API smoke tests are optional; automated tests use the deterministic fake Pi CLI.

## Review lifecycle

```text
worker attempt completes
  -> raw test command run
  -> local commit added on ai/<request-id>
  -> draft result stored, status = reviewing
  -> create disposable detached review worktree at worker commit
  -> spawn fresh Pi architect session (JSON mode)
  -> validate review.json + check for credential leakage
  -> persist review record and architect artifacts/events
  -> approved: apply worker output, status = approved
  -> changes_requested:
       attempt < maxAttempts: requeue request, feedback carried into next worker prompt
       attempts exhausted: status = rejected, output not applied
  -> rejected: terminal status = rejected immediately, no retry, output not applied
  -> architect process/validation failure:
       retry architect process up to configured limit without rerunning worker
       still failing: status = failed; worker commit/result preserved for inspection
  -> cancelled: kill active process group, remain cancelled, no retry
```

### Verdict semantics

- `approved`: work satisfies the request and has no required findings. Worker output/effects are applied.
- `changes_requested`: fixable issue that should be addressed by a new worker attempt. Requires at least one `blocker` or `warning` finding.
- `rejected`: fundamental problem (out of scope, unsafe, irreconcilable, or repeatedly wrong) that should not be auto-retried. Requires at least one finding. No retry, output not applied.
- `approved` may contain `warning`/`info` findings, but no `blocker`.

## Architect workspace

Add a workspace helper for reviewers:

- Root: configurable `REVIEW_WORKSPACE_ROOT`, default `/data/review-workspaces`.
- Path per attempt: `<reviewWorkspaceRoot>/<request-id>/attempt-<attempt>`.
- Create with:
  - `git worktree add --detach <path> <workerCommitSha-or-branch-HEAD>` in the test repository
- Copy the worker workspace's `test_assets.yaml` untracked into the review workspace and `chmod 600`.
- Link shared `node_modules` using the existing helper pattern.
- On finish (success or failure), remove the review worktree with `git worktree remove --force` and remove the directory.
- If no commit exists (e.g., no test changes or description-only request), use the worker workspace HEAD as the review base.
- The review workspace is disposable; architect commands/tests run there and cannot alter the worker branch commit.

## Pi architect invocation

Use a shared low-level Pi subprocess helper for worker and architect so JSONL handling, env mapping, secret redaction, logging, timeout and process-group killing stay consistent.

### Invocation

```text
pi --mode json \
  --provider <PI_PROVIDER> \
  --model <PI_MODEL> \
  --session-dir /data/pi-sessions \
  --session-id architect-<request-id>-attempt-<attempt> \
  <architect prompt>
```

- `cwd` = disposable review workspace.
- Fresh session per architect process attempt; do not reuse the worker session.
- Same provider API-key env mapping (`OPENCODE_API_KEY` for `opencode-go`).
- New child env markers for testability and prompt/context:
  - `AIN_MANAGER_ROLE=architect`
  - `AIN_MANAGER_REVIEW_PATH=/data/artifacts/<request-id>/review-attempt-<attempt>.json`
  - keep request id/workspace/artifacts env markers where useful
- Timeout: `PI_ARCHITECT_TIMEOUT_SECONDS`, default `1800`.
- Timeout/cancel kills architect process group; cancel leaves request cancelled.
- Emit request events:
  - `architect_started`
  - `architect_finished` / `architect_timed_out` / `architect_cancelled`
  - `review_invalid` (if validation fails)
  - `review_validated`
  - `review_changes_requested` exists as `changes_requested` retry event
- Store logs as artifacts for every attempt:
  - `/data/artifacts/<request-id>/pi-architect-attempt-<n>-events.jsonl`
  - `/data/artifacts/<request-id>/pi-architect-attempt-<n>-stderr.log`
  - `/data/artifacts/<request-id>/review-attempt-<n>.json`
- Ensure architect log/result artifacts are recorded in DB for rejected and failed attempts too, not only approved requests.

### Failure detection

Same JSON-mode rules as worker:

- nonzero exit/spawn error
- timeout/cancel
- `agent_settled.aborted === true`
- final assistant `stopReason` of `error` or `aborted`
- missing/invalid `review.json`

Distinguish architect process failure from a valid `changes_requested` verdict.

## Architect prompt

Create `src/prompts/architect.ts` (and share common helpers with worker prompts).

The prompt must state:

- Role: independent architect/reviewer reviewing an E2E test engineering job.
- Fresh reviewer session; do not assume the worker's reasoning is correct.
- No application source code exists in this workspace or container; evaluate only through the E2E test repository, tests, worker result, test command output, evidence and configured test asset URLs.
- Do not hardcode, print, copy or leak `test_assets.yaml` credentials into findings, logs or output.
- Work in the disposable review workspace; do not push to any remote.
- You may inspect files, git history/diff, test output and artifacts; you may run commands/tests if useful.
- Review criteria by job kind:
  - `plan_scenario`: scenarios match requested mode/surface; contracts have clear preconditions, steps and expected result; TDD does not invent unsourced behavior; Direct Testing labels observed behavior vs assumptions; no edge-case/acceptance-criteria fields if removed from model; open questions are captured when needed.
  - `create_test`: Playwright tests cover the requested scenario IDs; UI uses UI asset URL/browser interactions; API uses API asset URL/HTTP requests; URLs and credentials come from `test_assets.yaml` at runtime; assertions are meaningful and would fail on incorrect behavior; no hardcoded secrets; tests are committed locally.
  - `fix_tests`: repair addresses the actual failure without weakening or deleting meaningful assertions; test command result and commit support the claimed fix; no credential leakage.
  - `update_project_description`: structured content faithfully reflects raw input/project facts without inventing requirements; markdown matches structured content.
- Shared checks:
  - result.json matches actual workspace changes/commit
  - test command raw output supports worker summary
  - changed files are in the test repository only; no app source access
  - no credentials in test code, result, diff or artifacts
  - no remote push occurred
  - previous review findings were addressed on retry attempts
- Required output schema and absolute `review.json` path.
- Output verdict rules and actionable findings with severity (`blocker`, `warning`, `info`), optional relative file path and message.

### Architect input context

Include in the prompt:

- request id, kind, mode, attempt/maxAttempts, input JSON
- project name and description
- existing scenarios summary and test links
- worker result JSON (`result.json` content)
- branch, commit SHA, changed files/diff summary (or instructions/artifact path to inspect the commit)
- test command, status, exit code and raw output path (or bounded output excerpt)
- previous review attempts and their findings
- paths to worker artifacts (result JSON, Pi events/stderr, test output/stderr)
- review workspace path and output path

## Review result contract

Validate with Zod before storing/applying:

```json
{
  "verdict": "approved | changes_requested | rejected",
  "summary": "Short explanation of the verdict",
  "findings": [
    {
      "severity": "blocker | warning | info",
      "file": "optional relative path",
      "message": "Actionable finding"
    }
  ]
}
```

Validation rules:

- `summary` non-empty.
- `verdict` is one of the three values.
- `findings` array; each item has valid severity, non-empty message and optional safe relative file path.
- `changes_requested` and `rejected` require at least one `blocker` or `warning` finding.
- `approved` must not contain `blocker` findings.
- Unknown/extra fields rejected or stripped consistently; keep strict validation for required shape.
- Reject review output containing credential values from `test_assets.yaml`; redact secrets from logs/stderr/events and never store raw credentials.
- Save valid structured review in `reviews` table with existing `attempt`, `verdict`, `summary`, `findings`, raw review JSON.

## Worker retry feedback

Extend worker context/prompt generation so retry attempts receive prior review feedback:

- Add previous review history to `WorkerContext` (built in `buildWorkerContext` from DB `getReviews`) or pass via worker options.
- On retries, worker prompt includes:
  - previous attempt number/verdict/summary
  - all findings with severity, file and message
  - explicit instruction to address every blocker/warning, keep prior good work and not repeat the failure
  - note that the workspace branch already contains changes/commits from previous attempts
- Worker continues on the same request branch/worktree `ai/<request-id>`; no new branch per retry.
- Retry loop behavior:
  - `changes_requested` + `attempt < maxAttempts`: `requeueForRetry` increments attempt and queues request; worker runs again with feedback.
  - `changes_requested` + attempts exhausted: mark request `rejected`, keep output unapplied and commit/logs for inspection.
  - explicit `rejected`: mark request `rejected` immediately without requeue, output unapplied.
- Do not increment attempts for architect process retries that happen within the same worker attempt.

## Architect process retry handling

Add config:

```text
PI_ARCHITECT_TIMEOUT_SECONDS=1800
ARCHITECT_PROCESS_ATTEMPTS=2
REVIEW_WORKSPACE_ROOT=/data/review-workspaces
```

Behavior:

- If architect fails due to spawn/exit/invalid or missing review output or retryable error:
  - retry architect process up to `ARCHITECT_PROCESS_ATTEMPTS` without rerunning worker
  - each retry is a fresh architect session with a distinct session id (e.g. `architect-<request-id>-attempt-<attempt>-p<processAttempt>`)
  - total process attempts include the first try; default 2 means one retry
- Timeout and cancellation are non-retryable:
  - timeout marks request `failed` with clear error; worker commit/result preserved
  - cancellation keeps request `cancelled`
- If all architect process attempts fail:
  - mark request `failed` (not `rejected` unless a valid review verdict was produced)
  - preserve worker result/commit/logs/artifacts for inspection
  - do not automatically rerun the worker
- If a valid `changes_requested` verdict is produced, that is a review verdict, not a process failure; follow worker retry semantics above.

## Config and env updates

Add to `.env.example`, Dockerfile/Compose and config loader:

```text
PI_ARCHITECT_TIMEOUT_SECONDS=1800
ARCHITECT_PROCESS_ATTEMPTS=2
REVIEW_WORKSPACE_ROOT=/data/review-workspaces
```

Reuse existing:

```text
PI_PROVIDER
PI_MODEL
PI_PROVIDER_API_KEY
PI_SESSION_DIR
MAX_ATTEMPTS
```

Remove/delete:

- `Phase2AutoApproveReviewer`
- placeholder review text/behavior
- any Phase 2 reviewer references in tests/docs

## UI updates

Existing request detail Sheet already renders multiple reviews, findings, events and artifacts. Ensure Phase 3 works there cleanly:

- Show real reviewer verdicts/summaries/findings per attempt.
- Show retry attempts and previous review feedback in request history/timeline.
- Ensure architect artifacts (events/stderr/review JSON) are listed even for changes_requested/rejected/failed attempts.
- Keep all existing shadcn styling and read-only dashboard behavior.
- No new write actions are needed for review.

## Tests planned

Extend `tests/fake-pi.mjs` with an architect role detected via `AIN_MANAGER_ROLE=architect` and `AIN_MANAGER_REVIEW_PATH`, supporting scripted verdicts per attempt/process call (e.g., state file or env) while keeping deterministic runs.

Automated tests to add:

1. All four job kinds run with real architect path using fake Pi; review rows are real verdicts (no Phase 2 placeholder text); fresh architect session ids; workspace is detached/different from worker branch; worker branch commit remains unchanged after review.
2. `changes_requested` on attempt 1 then `approved` on attempt 2:
   - two review rows
   - worker requeued with attempt 2
   - attempt 2 worker prompt contains attempt 1 findings and instruction to address them
   - output applied once after approval.
3. Changes requested exhausted at `maxAttempts`: status `rejected`, no output effects applied, review history preserved.
4. Explicit `rejected` verdict: no retry, one worker execution, status `rejected`, output unapplied.
5. Architect process failures: missing/invalid `review.json` retried without rerunning worker; exhausted process attempts mark request `failed`; worker commit/result preserved.
6. Architect timeout and cancellation kill the process group; cancellation leaves status cancelled and no retry; timeout fails without rerunning worker.
7. Credential safety: architect prompt/logs/review output never leak test asset credentials; review containing credentials is rejected/redacted; no app source in review workspace/container.
8. Existing Phase 2 worker tests updated to account for real architect stage and still passing.
9. One-job-at-a-time concurrency remains enforced.
10. UI/API request detail exposes multiple reviews and architect artifacts.

## Acceptance criteria

1. No Phase 2 auto-approver remains; every reviewing request gets a real fresh-session Pi architect review.
2. Architect runs in a disposable detached worktree and cannot mutate the worker branch.
3. Anthropic/Pi env config is reused; worker and architect use configured provider/model/API key.
4. Architect prompt has no app source access and includes request, project context, worker result, diff/commit, raw test output, previous review history and test asset awareness.
5. `review.json` is strictly validated; invalid review results trigger bounded architect retries/failure, not silent approval.
6. `changes_requested` feeds prior findings into the next worker prompt and requeues up to `MAX_ATTEMPTS`; exhausted attempts become `rejected`.
7. Explicit `rejected` stops immediately without retry.
8. Architect process failures are bounded, do not rerun worker, and preserve worker commit/artifacts.
9. Timeout and cancellation kill the architect process group and produce correct terminal/existing-cancelled state.
10. Credentials are never leaked to review logs, summaries, findings, artifacts or UI.
11. Rejected/failed attempts retain architect logs and review artifacts for inspection.
12. All backend/frontend tests, typecheck and web build pass; Docker image/compose build remains valid.

## Implementation checklist

1. Add shared Pi subprocess helper and refactor worker/architect process handling without regressions.
2. Add config/env fields for architect timeout/process attempts/review workspace root.
3. Add `prepareReviewWorkspace`/cleanup helper for detached review worktrees with test assets and node_modules linking.
4. Add `src/prompts/architect.ts` with job-specific review criteria, no-app-source rules, credential-safety instructions and strict review schema.
5. Implement `src/result.ts` validation for `review.json` and credential-redaction rejection.
6. Replace `Phase2AutoApproveReviewer` with real Pi architect execution and bounded process retries.
7. Capture architect JSONL/stderr/review artifacts per attempt and persist artifacts for non-approved outcomes.
8. Extend worker context/prompt with previous review feedback; keep same branch/workspace on retry.
9. Update Worker review/retry/error/cancel handling to separate worker execution failures, valid verdicts and architect process failures.
10. Update DB/API/UI as needed for review history and artifacts visibility.
11. Extend fake Pi and add/update tests; remove Phase 2 placeholder assertions.
12. Update `.env.example`, Dockerfile/Compose and README; run typecheck, tests, web build and Docker build/compose verification.
