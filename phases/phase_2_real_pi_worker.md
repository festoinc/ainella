# Phase 2 — Real Pi Worker Execution

## Goal

Replace the demo mock worker with a real Pi CLI worker, running Playwright E2E tests from an isolated test repository. The worker must never have access to application source code; it interacts with the application only through URLs and credentials declared in `test_assets.yaml`.

## Decisions locked

- Pi runs as a **CLI subprocess** using `pi --mode json`.
- Provider/model/API key come from env:
  - `PI_PROVIDER=opencode-go`
  - `PI_MODEL=deepseek-v4.1-flash`
  - `PI_PROVIDER_API_KEY=<secret>`
- Worker and architect use the same provider/model. Phase 2 only implements the real worker; real architect review is Phase 3.
- **Delete the mock runner** and `AGENT_RUNNER=mock` mode in this phase. Pi is the only runtime worker.
- Implement real Pi execution for all four job kinds:
  - `plan_scenario`
  - `create_test`
  - `fix_tests`
  - `update_project_description`
- Run the configured project test command and store raw output; per-test parsing and accurate coverage updates remain Phase 5.
- One worker job at a time; default worker timeout is **30 minutes**.
- YOLO permissions inside the manager container; do not disable Pi tools, extensions, skills, MCP or prompt templates.
- Worker workspace contains **only the E2E test repository** — no application source code.
- Created tests are committed locally on the request branch; no remote push yet.
- Playwright + Chromium are installed in Phase 2.
- UI gets an editable **Test Assets** form that writes `test_assets.yaml`.
- TDD/Direct Testing prompt refinement, evidence rules and UI/API planning behavior are Phase 4; Phase 2 ships basic functional prompt templates for all job kinds.

## Critical boundary: no app source access

The E2E tester must not see application implementation code.

- The demo app runs as a **separate Docker Compose service** (`demo-app`) accessible over the network.
- Remove application source (`fixtures/demo-app`) from the manager/worker runtime image.
- Do not mount the application repository into the manager container.
- The worker's git workspace is a dedicated **E2E test repository**, not the app repository.
- Pi can inspect and edit only the test workspace and the manager's E2E artifacts; it reaches the target app through URLs in `test_assets.yaml`.
- Base worker prompt must explicitly state:
  - There is no application source code in this workspace.
  - Interact with the application only through configured UI/API URLs.
  - Read URLs and credentials from `test_assets.yaml`; do not hardcode them in tests or result files.

## Test repository and workspace

Create a dedicated demo E2E test repository template, for example `fixtures/demo-e2e/`, initialized into `/data/test-repo` on first start.

Contents:

```text
test-repo/
  package.json             # @playwright/test, yaml
  playwright.config.ts
  tests/                   # generated and existing E2E tests
  helpers/test-assets.ts   # reads test_assets.yaml
  test_assets.yaml         # canonical config copied into workspaces (gitignored)
```

For each request:

1. Create a git worktree/branch from the test repository:
   - branch: `ai/<request-id>`
   - workspace: `/data/workspaces/<request-id>`
2. Copy the project's canonical `test_assets.yaml` into the workspace root if not present.
3. Ensure `test_assets.yaml` is gitignored and never committed.
4. Run Pi in the workspace.
5. Run the configured test command in the workspace.
6. Stage and commit test repository changes locally on the request branch:
   - commit message includes request id and kind
   - record commit SHA in request result/artifact
   - no push; remote delivery is Phase 6
7. Preserve the branch/commit/artifact logs for inspection. Failed attempts stay inspectable.

Dependencies: make Playwright/test-repo dependencies available in each worktree (bake into template repo or symlink a preinstalled shared `node_modules` directory during workspace setup).

## `test_assets.yaml`

Canonical schema:

```yaml
version: 1
assets:
  - id: demo-ui
    label: Demo Notes UI
    type: ui
    url: http://demo-app:3100
    credentials:
      username: demo@example.com
      password: demo-password
  - id: demo-api
    label: Demo Notes API
    type: api
    url: http://demo-app:3100
    credentials:
      token: demo-token
```

Rules:

- Multiple assets are supported.
- Each asset has a stable `id`, a URL, type `ui` or `api`, optional label, and a credentials key/value map.
- Credentials may be username/password, token, or arbitrary named values.
- Validate URL format, unique ids, and type enum.
- Credentials must not be written to logs, Pi prompts, result JSON or test code.
- `test_assets.yaml` is copied into each worker workspace as an untracked file.
- Base Pi prompt explicitly tells Pi that `./test_assets.yaml` exists and describes its schema.

## Test Assets UI

Add a new **Test Assets** page/section in the UI.

- Form supports multiple assets:
  - add/remove asset rows
  - URL input
  - type select: `UI` / `API`
  - label
  - credentials key/value rows with add/remove
- Load existing values from the canonical YAML.
- Save button writes normalized YAML atomically.
- Show validation errors.
- Add backend endpoints:
  - `GET /api/test-assets`
  - `PUT /api/test-assets`
- Only this configuration area becomes writable; the rest of the dashboard stays read-only.
- Optional: display a read-only YAML preview.
- Mask credential values in logs and browser-safe debug output.

## Pi CLI integration

Implement a `PiCliRunner` adapter replacing `MockAgentRunner`.

### Invocation

```text
pi --mode json \
  --provider <PI_PROVIDER> \
  --model <PI_MODEL> \
  --session-dir /data/pi-sessions \
  --session-id <request-id> \
  <worker prompt>
```

- Spawn via `child_process.spawn` with `shell: false`.
- `cwd` = request workspace.
- One fresh session per worker attempt.
- `PI_PROVIDER_API_KEY` is mapped to the provider env variable Pi expects:
  - for `opencode-go`, set `OPENCODE_API_KEY=<PI_PROVIDER_API_KEY>` in the child environment.
- Allow Pi to discover/use its normal tools, extensions, skills, MCP servers and prompt templates (YOLO inside the container).
- Stream and persist the JSONL event log under:
  - `/data/artifacts/<request-id>/pi-worker-events.jsonl`
- Persist stderr under:
  - `/data/artifacts/<request-id>/pi-worker-stderr.log`
- Consume stdout continuously; split JSONL records on LF (not readline).
- Capture final assistant text and tool events for debugging/UI artifacts.

### Success/failure detection

JSON mode does not use a nonzero exit code for a failed/aborted assistant response.

Detect failure from:

- process exit code / spawn errors
- timeout
- `agent_settled.aborted === true`
- final assistant message `stopReason` of `error` or `aborted`
- missing or invalid `result.json`

### Timeout and cancellation

- Default timeout: `PI_WORKER_TIMEOUT_SECONDS=1800` (30 minutes).
- Spawn Pi in its own process group; kill the group on timeout or request cancellation.
- Mark timeout clearly in request error/events and preserve logs.
- Worker concurrency is fixed at one job at a time.

## Worker pipeline

```text
claim queued request
  -> prepare test-repo worktree on branch ai/<request-id>
  -> copy canonical test_assets.yaml into workspace
  -> build job prompt
  -> spawn Pi CLI (JSON mode) in workspace
  -> collect event/stderr logs and validate result.json
  -> run configured test command in workspace (raw output)
  -> commit workspace changes locally on ai/<request-id>
  -> apply worker result via temporary Phase-2 auto-approve reviewer
  -> request approved / failed
```

Phase 2 temporary review behavior:

- Remove `MockAgentRunner` completely.
- Because real architect review is Phase 3, use an explicit temporary auto-approve reviewer adapter that records a simple `approved` review noting it is a Phase 2 placeholder.
- Keep the existing request lifecycle/state machine so Phase 3 can drop in the real Pi architect without changing job/queue flow.

## Prompts and structured results

Store prompt templates in source files, e.g. `src/prompts/`.

Shared worker prompt includes:

- role: E2E test engineer working only in the test repository
- no application source code exists here
- `./test_assets.yaml` exists with UI/API URLs and credentials; read it instead of hardcoding
- use Playwright for UI tests and HTTP requests/tests for API assets
- project description and request input
- artifact output path for structured result
- do not commit `test_assets.yaml` or credentials

Each job writes a JSON result to:

```text
/data/artifacts/<request-id>/result.json
```

Manager validates it with Zod before applying anything.

Result shape (shared envelope plus job-specific fields):

```json
{
  "summary": "Short result summary",
  "scenarios": [],
  "tests": [],
  "description": null,
  "notes": []
}
```

Job-specific expectations:

- `plan_scenario`: scenarios with title, description, mode, surface (`ui`/`api`), contract steps/preconditions/expected result, source refs/evidence/open questions. Phase 2 uses basic prompts; Phase 4 refines TDD vs Direct Testing behavior.
- `create_test`: Playwright test changes, summary, target scenario ids, changed test files.
- `fix_tests`: repaired test changes, summary, commands run.
- `update_project_description`: structured content object + markdown.

## Raw test execution

After Pi finishes:

- Read test command from project config / env (`TEST_COMMAND`; default `npx playwright test`).
- Run in the request workspace with a configurable test timeout.
- Capture stdout, stderr, exit code and duration.
- Store raw output in `test_runs` and artifacts.
- Set run status from exit code (`passed` / `failed`).
- Do **not** parse per-test results or recalculate scenario coverage in Phase 2; Phase 5 handles that.

## Configuration changes

Add/replace environment configuration:

```text
PI_PROVIDER=opencode-go
PI_MODEL=deepseek-v4.1-flash
PI_PROVIDER_API_KEY=...
PI_WORKER_TIMEOUT_SECONDS=1800
PI_SESSION_DIR=/data/pi-sessions
TEST_COMMAND=npx playwright test
TEST_TIMEOUT_SECONDS=600
TEST_REPO_PATH=/data/test-repo
TEST_REPO_TEMPLATE_PATH=/app/fixtures/demo-e2e
WORKSPACE_ROOT=/data/workspaces
WORKER_CONCURRENCY=1
PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
```

Remove:

- `AGENT_RUNNER`
- `MOCK_DELAY_MS`
- `MockAgentRunner` and mock-specific behavior/config

Do not expose/print `PI_PROVIDER_API_KEY` in logs, request records, UI or artifacts.

## Docker, Compose and Playwright

Update the manager image:

- install Pi CLI pinned to a known version
- install Playwright Chromium and required OS dependencies
- set `PLAYWRIGHT_BROWSERS_PATH=/ms-playwright`
- do **not** copy application source (`fixtures/demo-app`) into the manager runtime image
- create/persist `/data` directories for test repo, workspaces, sessions and artifacts

Update `docker-compose.yml`:

- add separate `demo-app` service for the Notes API fixture
- manager reaches it over the compose network via `http://demo-app:3100`
- expose manager UI/MCP as before
- persistent volume for `/data`
- pass Pi env vars and Playwright/test repo config to manager

## Error handling and events

Record request events and artifacts for:

- workspace prepared
- Pi process started / finished / timed out / cancelled
- Pi error/aborted result
- invalid or missing `result.json`
- test command started / finished with exit code
- local commit created (with SHA) or no changes
- worker output applied

Failure behavior:

- timeout/cancel kills Pi process group and leaves request in a clear failed/cancelled state
- preserve workspace, Pi event log, stderr and test output for debugging
- worker crash does not leave a request stuck in `running`

## Acceptance criteria

1. Manager runs with `AGENT_RUNNER`/mock removed; Pi CLI is the only worker.
2. `PI_PROVIDER=opencode-go`, `PI_MODEL=deepseek-v4.1-flash`, `PI_PROVIDER_API_KEY` are used for Pi subprocesses.
3. A real Pi worker run can complete all four job kinds and write valid `result.json`.
4. Pi subprocess runs in a test-repo worktree on branch `ai/<request-id>`.
5. Application source code is absent from the manager container and worker workspace.
6. Playwright Chromium is installed and the demo test command can run inside the container.
7. Configuring multiple assets (URL, type UI/API, credentials) in the UI saves valid `test_assets.yaml`; worker prompts reference `./test_assets.yaml`.
8. New test files are committed locally on the request branch; no remote push occurs.
9. Test command output is stored raw with exit status; coverage parsing remains unchanged for Phase 5.
10. Only one job runs at a time; a 30-minute timeout kills the process group and marks the request failed.
11. Cancelling a running request stops the Pi subprocess group.
12. Automated tests use a fake Pi executable/fake adapter for deterministic execution and verify JSONL handling, timeout, local commit and no-app-source assumptions.

## Implementation checklist

1. Add Pi env/config model and remove mock config.
2. Add `test_assets.yaml` schema, parser, validation, UI form and GET/PUT endpoints.
3. Add demo E2E repository template with Playwright config, helper and `.gitignore`.
4. Add workspace manager: git worktree, branch creation, `test_assets.yaml` copy, local commit.
5. Implement `PiCliRunner`: spawn JSON mode, env mapping, JSONL capture, log files, timeout/kill, result validation.
6. Add prompt templates for all four job kinds with no-app-source and `test_assets.yaml` instructions.
7. Add raw test command execution and artifact storage.
8. Replace mock worker with Pi runner + temporary Phase-2 auto-approve reviewer.
9. Update Docker image for Pi CLI + Playwright and split demo app into separate Compose service.
10. Remove application source from manager runtime image.
11. Add deterministic fake-Pi integration tests and update existing tests.
12. Rebuild, run end-to-end demo against the separate demo app service and verify local test commits.
