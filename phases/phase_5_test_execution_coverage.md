# Phase 5 — Test Execution & Coverage

## Goal

Make test execution evidence authoritative and parsed: run the project test command with per-project test environment variables, parse Playwright JSON reporter output into per-test results, validate scenario-to-test links, replace links safely on updates, and calculate scenario coverage accurately.

The manager remains an E2E test controller with no application source access. Playwright JSON parsing is the supported parsing path; non-Playwright/custom commands still run and record exit-code-level raw output without failing the job.

## Decisions locked

- Playwright JSON reporter output is the authoritative parsed test result format.
  - The E2E Playwright config writes JSON to the path from environment variable `PLAYWRIGHT_JSON_OUTPUT_FILE`.
  - Manager sets that env var per test run to a per-request artifact path.
  - Save the raw JSON report as an artifact.
  - If the command is not Playwright or the report is missing/invalid, record exit-code-level run status/output with empty per-test results and continue; do not fail the job solely for missing parseable report.
- Per-project test settings:
  - Project config stores `testCommand`, `testTimeoutSeconds`, and `testEnvKeys` (names only).
  - Values resolve from container/process env (or optional `TEST_ENV_FILE` / `.env`), and only explicitly configured keys plus safe runtime vars are passed to the test subprocess.
  - Secret values stay out of SQLite, UI, logs, events and artifacts.
- Invalid scenario→test links (when a parsed Playwright report is available):
  - Fail validation and retry the worker attempt up to `MAX_ATTEMPTS`.
  - Feedback includes the invalid links and available parsed test files/titles/errors so the next worker prompt can correct them.
  - After retries exhausted, request ends `failed` with the validation error; no invalid links applied.
- Link replacement semantics:
  - `tests` links returned by `create_test` / `fix_tests` are the complete desired link set for the scenario IDs mentioned in that result.
  - For each mentioned scenario, replace all existing `scenario_tests` rows with the returned links for that scenario.
  - Scenarios not mentioned keep their existing links untouched.
  - Worker prompts must instruct Pi to return all desired links for every scenario it touched.
- Coverage rules:
  - No links → `uncovered`
  - Any linked test latest status `failed` → `failing`
  - All linked tests latest status `passed` → `covered`
  - Linked tests exist but at least one is skipped/not executed/has no parsed result → `unknown`
  - Latest result per `testFile + testName` wins.
  - Playwright `flaky` / `failed` / `timedOut` / `interrupted` final outcome maps to `failed`; `skipped` maps to `skipped`; expected/passed maps to `passed`.
- Authoritative run:
  - Manager-run test command after each worker attempt is the source of truth for `test_runs`, `test_results` and coverage.
  - Architect may run tests in its disposable review workspace as review evidence only; architect runs never create `test_runs`/`test_results` or change coverage.
- UI scope:
  - Populate existing Test runs per-test result table, scenario linked-test statuses and coverage badges.
  - Show skipped/not-run appropriately; preserve current shadcn style.
  - List raw Playwright JSON report artifact in artifacts.
  - No new large coverage dashboard in Phase 5.

## Playwright JSON configuration and parsing

### E2E template config

Update `fixtures/demo-e2e/playwright.config.ts` so it includes the JSON reporter when `PLAYWRIGHT_JSON_OUTPUT_FILE` is set, while keeping console output:

```ts
const jsonOutputFile = process.env.PLAYWRIGHT_JSON_OUTPUT_FILE
reporter: jsonOutputFile
  ? [['list'], ['json', { outputFile: jsonOutputFile }]]
  : [['list']]
```

Verify against installed Playwright version syntax/behavior.

### Manager test environment

In the worker test execution step:

1. Resolve command precedence:
   - `request.input.test_command`
   - `project.config.testCommand`
   - `config.testCommand` (global/env default)
2. Resolve timeout precedence:
   - `project.config.testTimeoutSeconds`
   - `config.testTimeoutSeconds`
3. Resolve configured env keys:
   - project config `testEnvKeys`
   - optional global `TEST_ENV_KEYS` comma-separated fallback/default
   - optional `TEST_ENV_FILE` simple dotenv-style key/value file if configured
4. Build a restricted test subprocess env:
   - Safe runtime vars (e.g. `PATH`, `HOME`, `TMPDIR`, `LANG`, locale, `TZ`, `CI`, `PLAYWRIGHT_BROWSERS_PATH`, and configured test env keys)
   - Add `PLAYWRIGHT_JSON_OUTPUT_FILE=<abs path>` and any manager-provided test asset path env if needed
   - Explicitly exclude provider/MCP/manager secrets such as `PI_PROVIDER_API_KEY`, `OPENCODE_API_KEY`, `MCP_AUTH_TOKEN`, auth config values, etc.
   - Never log env values; events may list env key names only.
5. Ensure output path parent exists and remove any stale file for this run before spawning the test command.

### Playwright report parser

Add a dedicated parser module (e.g. `src/playwrightReport.ts`) with unit tests:

- Parse Playwright JSON reporter output:
  - traverse nested `suites`, `specs`, `tests`, `results`
  - normalize `spec.file` to workspace-relative POSIX path (`tests/foo.spec.ts`)
  - use exact Playwright test title (`spec.title`) plus file as test identity
  - aggregate multiple results/projects for the same file+title:
    - any final failed/timedOut/interrupted/flaky outcome → `failed`
    - otherwise any passed → `passed`
    - all skipped → `skipped`
  - ignore malformed entries safely; report parse error with useful message
- Test status mapping:
  - `passed`, `expected` → `passed`
  - `failed`, `unexpected`, `timedOut`, `interrupted`, `flaky` → `failed`
  - `skipped`, `notRun` → `skipped`
- Parser returns normalized per-test results `{ testFile, testName, status }` and safe summary metadata.
- Invalid/missing/unparseable report:
  - emit an event (`test_report_unavailable` / `test_report_invalid`) with safe message
  - keep `testRun.results = []` and exit-code status
  - do not fail worker solely because report was unavailable.

### Raw report artifact

- Write/save the Playwright JSON report under `/data/artifacts/<request-id>/playwright-report-attempt-<attempt>.json` (or equivalent per-run path).
- Register it in artifacts when present with kind `playwright_report` and title e.g. `Playwright JSON report`.
- Do not include huge raw report in logs/DB `output`.

## Test result persistence and data model

- Populate existing `TestRunInput.results` with parsed per-test results instead of always `[]`.
- Extend result status types to allow `skipped`:
  - Backend/TS `TestResultInput.status: 'passed' | 'failed' | 'skipped'`
  - Web `TestResultRecord.status: 'passed' | 'failed' | 'skipped'`
  - Scenario link latest status: `'passed' | 'failed' | 'skipped' | null`
  - DB `test_results.status` stores these strings (no destructive migration needed if TEXT; verify).
- `test_results` rows record `test_file`, `test_name`, `status`, `test_run_id`; optionally populate `scenario_id` when matching known links, but coverage lookup remains by test key.
- `test_runs` stores command, status from exit code, exit code, raw stdout/stderr/output, duration, request id, timestamps.
- Add DB helpers for:
  - replacing scenario test links for mentioned scenarios in the apply transaction
  - deleting links for a scenario / pruning links as needed
  - retrieving test results and coverage with skipped status
- Coverage query:
  - latest result per `testFile + testName` across project runs (existing ordering by latest run finish time)
  - map statuses to coverage rules above
  - latestStatus on links returns `'passed' | 'failed' | 'skipped' | null`
  - `coverageFor`: no links → uncovered; any failed → failing; all passed → covered; otherwise unknown.
- UI badges:
  - Extend `RunStatusBadge`/related types to show `skipped` clearly (neutral/amber distinct from passed/failed).
  - Scenario linked test table shows passed/failed/skipped/not run and coverage.
  - Test runs table displays parsed results; no per-test results message remains for non-parsed runs.

## Link validation and retry feedback

Flow after worker Pi finishes and raw test command runs:

1. Parse Playwright report if available.
2. If parsed results are available and request is `create_test` or `fix_tests` (or any result containing `tests` links):
   - For each link in `output.tests`:
     - `scenarioId` already validated against existing scenarios
     - `testFile` must be a safe relative path that exists in the workspace
     - matching `(testFile, testName)` must exist in parsed results from this run
   - If any link is invalid:
     - emit event `test_links_invalid` with safe details (invalid links + available parsed test names/files, bounded)
     - throw retryable `ResultValidationError` (or dedicated error) including concise invalid-link details and available parsed tests so the worker can fix tests/result.json
     - worker loop retries request up to `MAX_ATTEMPTS`; after exhausted request ends `failed` (no links applied/output not applied)
     - next worker attempt prompt includes previous validation error / invalid link feedback and available parsed test titles, in addition to prior architect review feedback.
3. If no parsed Playwright report was produced:
   - do not fail link validation solely due to missing parse; keep exit-code-level test run with empty results
   - record event; links may be applied but coverage stays unknown until a parsed run.
4. Only after validation passes: create local commit, apply output on architect approval.

### Worker retry feedback extension

- Current worker prompt includes previous architect review feedback; extend context/prompt to also include the latest worker/validation error feedback from the previous attempt (e.g. `test_links_invalid` or ResultValidationError message with available parsed test names).
- Ensure attempt 2 prompt tells Pi to fix invalid test links/names and includes available test titles/files.
- Attempts still run in the same request worktree/branch; uncommitted files from failed validation remain and are visible.

## Link replacement on apply

When approved worker output is applied:

- Group `output.tests` by `scenarioId`.
- Validate all target scenario IDs exist.
- For each scenario ID present in `output.tests`:
  - delete all current `scenario_tests` rows for that scenario
  - insert unique links from that result for that scenario
- Do not touch links for scenarios not present in `output.tests`.
- The worker prompt for `create_test` / `fix_tests` explicitly says:
  - return the complete desired set of links for every scenario touched
  - use the exact relative test file and exact Playwright test title that appears in the test file/report
- Keep deleted scenario cascade behavior from Phase 4 unchanged.
- `create_test` still requires at least one link; `fix_tests` links update only returned scenarios.

## Per-project test configuration

Support project config fields already present in `ProjectConfig`:

- `testCommand?: string`
- `testTimeoutSeconds?: number`
- `testEnvKeys?: string[]`

Add global env support/config:

```text
TEST_COMMAND=npx playwright test
TEST_TIMEOUT_SECONDS=600
TEST_ENV_KEYS=DEMO_API_KEY,OTHER_TEST_VAR
TEST_ENV_FILE=
PLAYWRIGHT_JSON_OUTPUT_FILE  # set dynamically by manager, not user config
```

Rules:

- Values are resolved from `process.env` (loaded `.env` in dev) or `TEST_ENV_FILE`; keys listed in `testEnvKeys` are copied into the test subprocess env.
- If a configured key is missing, record a safe event/warning listing the missing key name (never values) and continue; tests will fail naturally if the variable is required.
- Global `TEST_ENV_KEYS` merges with project `testEnvKeys` (dedupe); project config still controls command/timeout.
- Never pass provider API keys, MCP auth tokens or Pi config secrets to the test process.
- Keep tests deterministic and secret-redacted.

## Authoritative test run / architect behavior

- Manager-run test command in worker execution is authoritative for `test_runs`, `test_results`, coverage and raw report artifacts.
- Architect review workspace test runs (if any) are review evidence only:
  - must not insert `test_runs` / `test_results`
  - must not change coverage
  - existing architect behavior/prompts remain; can mention test output/report artifact paths in review context if useful
- If worker retry happens after architect `changes_requested`, the new worker test run is the latest authoritative run and updates coverage/test results when approved.

## UI updates

- Keep existing shadcn dashboard layout.
- `RunStatusBadge` supports `passed`, `failed`, `skipped`.
- Test runs page displays parsed test names/files and statuses; shows output accordion and artifact listing remains available in request detail.
- Scenario detail linked tests show latest status including skipped/not run and last run time; coverage badge reflects new rules.
- Request detail artifacts list shows `playwright_report` artifact.
- No manual coverage edits or new write actions.

## Config/README/Docker

- Update `.env.example`, README and project config docs:
  - `TEST_ENV_KEYS`, optional `TEST_ENV_FILE`, `PLAYWRIGHT_JSON_OUTPUT_FILE` (manager-set), Playwright reporter behavior, per-project env key filtering, coverage semantics, link validation/retry semantics.
- Ensure Docker image/compose passes test env keys / optional test env file as configured; no secret bake-in.
- Keep fixture E2E template tests passing with updated Playwright config.

## Tests planned

Add `tests/phase5.test.ts` and extend tests/fake Pi/test command helpers for deterministic Playwright JSON reports:

1. Playwright report parser unit tests:
   - nested suites/specs/results
   - relative file normalization
   - passed/failed/timedOut/interrupted/expected/unexpected/flaky/skipped/notRun mapping
   - multiple projects/results same test aggregation
   - malformed/missing report handling
2. Full worker flow with test command emitting Playwright JSON report:
   - parsed `test_results` stored with statuses/file/title
   - raw `playwright_report` artifact saved
   - scenario link latest status and coverage calculated correctly (covered/failing/unknown/uncovered)
   - test runs API returns results
3. Invalid link validation:
   - report lacks worker-linked test → attempt fails/retries; next worker prompt contains invalid link details and available parsed titles
   - corrected attempt 2 passes/approved and applies valid link
   - retries exhausted → request failed, invalid links not applied, previous result/logs preserved
4. Link replacement:
   - old link A replaced by new link B for mentioned scenario; other scenario links unchanged; dedup; coverage updates accordingly
5. Coverage semantics:
   - no links uncovered; failed+passed failing; all passed covered; skipped/no parsed result unknown; latest result per test key wins; flaky maps failing
6. Per-project test env:
   - configured key values passed to test subprocess; provider/MCP secret env not passed; missing key warning with name only; `TEST_ENV_FILE` support; values absent from logs/DB/artifacts
   - project testCommand/testTimeoutSeconds precedence over global; request test_command override
7. Missing/invalid report fallback:
   - non-Playwright/custom command still records run status/output, empty results, no job failure solely due to missing report
8. Architect non-authority:
   - architect workspace test runs do not add test_runs/test_results or alter coverage
9. Regression: existing Phase 2/3/4 worker/architect/review/scenario/description tests pass with updated link replacement/coverage types.
10. UI build/typecheck and API smoke (existing pages render skipped/parsed states).

## Acceptance criteria

1. Playwright JSON report is generated via `PLAYWRIGHT_JSON_OUTPUT_FILE` in E2E config, parsed, and stored as raw artifact.
2. Per-test results are persisted in `test_results` and exposed through existing test run APIs/UI with passed/failed/skipped statuses.
3. Coverage rules exactly match locked semantics, including skipped/unknown and flaky-as-failing.
4. Invalid scenario→test links fail validation, retry worker with feedback and available parsed titles, and exhaust to `failed` without applying invalid links.
5. Parsed-report-unavailable fallback records exit-code-level runs with empty results and does not fail solely due to missing parse.
6. Returned `tests` links replace all links for mentioned scenarios and leave other scenarios untouched; prompts require complete desired link sets.
7. Per-project `testCommand`, `testTimeoutSeconds`, `testEnvKeys` and global/`TEST_ENV_FILE` fallback work; only allowed env vars reach test process; secrets never leak.
8. Manager-run test execution is authoritative; architect runs never mutate coverage/test_runs.
9. Existing Phase 2/3/4 functionality and tests remain green; typecheck, backend tests, frontend build, fixture E2E test and Docker/compose verification pass.
10. README/.env.example document behavior.

## Implementation checklist

1. Update E2E Playwright config and test helpers for JSON reporter via `PLAYWRIGHT_JSON_OUTPUT_FILE`.
2. Add Playwright report parser module with unit tests and status mapping.
3. Extend types/statuses for `skipped` and scenario link latest status; update coverage helper.
4. Add restricted test env construction (project/global keys, env file, secret filtering) and test runner integration.
5. Wire report env/output/artifact and parse into `TestRunInput.results`; handle fallback/errors.
6. Add link validation after parsing with retryable error details/events and available parsed titles; extend worker retry prompt feedback with previous validation errors.
7. Change apply logic to replace links for mentioned scenarios; update worker prompts to require complete link sets.
8. Update UI badges/types/test runs/scenario details for skipped/parsed results; ensure raw report artifact listed.
9. Update .env.example/README/demo configs.
10. Add/extend tests, fake Pi/test command report generation and regressions; run all verification commands.
