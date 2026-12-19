# Phase 6 — Git & Delivery Modes

## Goal

Deliver approved E2E test changes according to the configured delivery mode:

- **local**: after architect approval, merge the request branch into the local test repository's base branch (`main`).
- **remote**: after architect approval, push the approved commit to the pre-existing remote repository's base branch (`main`).

No automatic merge for rejected/changes-requested work. No force-push. Delivery failures are explicit and preserve local branches, commits, review records and artifacts.

## Decisions locked

- Delivery mode is configured **globally** via env `DELIVERY_MODE=local|remote`; no per-project or per-request override.
- Local mode: after positive architect review, merge `ai/<request-id>` into local `main` (fast-forward only; fail clearly if it cannot be fast-forwarded).
- Remote mode: push directly to the remote **main** branch after positive architect review.
- Remote repository must be **pre-existing** with the configured base branch; do not bootstrap an empty remote from the template.
- Remote authentication uses a mounted **SSH key** (plus known_hosts); no tokens in DB/UI/logs.
- Push/merge failure: request becomes `failed` with clear delivery error; local branch/commit/artifacts/review/result preserved; no automatic force-push or retry in Phase 6.
- Retry attempts that end in `changes_requested` never deliver; only the final approved attempt delivers.
- UI shows delivery mode, target branch, redacted remote URL, delivered commit SHA, delivery status/error on request details (read-only).
- Existing Phase 2–5 worker, architect, review, scenario, description, test execution and coverage behavior remains intact.

## Current state after Phase 5

- Worker creates request worktree/branch `ai/<request-id>` from the test repo and commits changes locally after test execution.
- Architect reviews in a disposable detached worktree; worker branch is untouched by review.
- On approved review, `applyWorkerOutput` currently applies effects and sets request status `approved`.
- Test repository initialization (`ensureTestRepo`) always bootstraps from the local template; no remote mode.
- Git author/committer identity is hardcoded (`Remote AI Manager <ai-manager@example.local>`).
- Requests store `branch`, `workspacePath`, `commitSha`, but no delivery status/remote/pushed metadata.
- UI sidebar shows delivery mode from overview config; request detail shows branch but no delivery result fields.

## Configuration

Add/update env config (global):

```text
DELIVERY_MODE=local | remote
TEST_REPO_REMOTE_URL=git@github.com:org/e2e-tests.git
TEST_REPO_BASE_BRANCH=main
TEST_REPO_SSH_KEY_PATH=/data/ssh/id_ed25519
TEST_REPO_SSH_KNOWN_HOSTS_PATH=/data/ssh/known_hosts
GIT_AUTHOR_NAME=Remote AI Manager
GIT_AUTHOR_EMAIL=ai-manager@example.local
```

Rules:

- `DELIVERY_MODE` remains global env only; default `local`.
- In `remote` mode, `TEST_REPO_REMOTE_URL` is required; fail clearly at startup/bootstrap/claim if missing.
- `TEST_REPO_BASE_BRANCH` defaults to `main`.
- SSH helper:
  - If `TEST_REPO_SSH_KEY_PATH` is configured, build a non-interactive `GIT_SSH_COMMAND` using:
    - `ssh -i <key> -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes`
    - optional `-o UserKnownHostsFile=<known_hosts>` when configured/default path exists
  - Or pass through an explicitly configured `GIT_SSH_COMMAND` if no key path is provided.
  - Never log key contents or private commands containing secrets; set `GIT_TERMINAL_PROMPT=0`.
- Git author/committer name/email come from env with current defaults as fallback.
- Docker/Compose/README/.env.example document mounting the SSH key read-only with permissions and known_hosts; do not bake keys into the image.

## Git repository initialization and workspace base

### Local mode

- Keep existing behavior: initialize `/data/test-repo` from the E2E template if missing, `git init`, initial `main` commit, canonical `test_assets.yaml` and node_modules link.
- Request worktrees are created from local `main` as today.

### Remote mode

- Do **not** initialize from the template. Require `TEST_REPO_REMOTE_URL`.
- If `/data/test-repo` does not exist:
  - clone the remote into the test repo path (SSH, non-interactive, no prompts)
- If `/data/test-repo` exists:
  - ensure `origin` points to configured remote URL (set/verify clearly; do not silently push to wrong remote)
  - fetch remote branch(es), especially `origin/<TEST_REPO_BASE_BRANCH>`
- Verify `origin/<baseBranch>` exists. If remote is empty or base branch missing, fail with a clear error; do not create/push an initial template commit.
- Request worktrees must be based on the latest `origin/<baseBranch>`:
  - fetch before creating a new request worktree
  - create `ai/<request-id>` from `origin/<baseBranch>` (not stale local main)
- Existing request worktree retry reuses its branch/worktree as today.
- Keep canonical `test_assets.yaml` untracked/ignored and node_modules symlink setup working in both modes.

## Delivery step

Delivery occurs only after a valid architect **approved** verdict for the worker attempt. `changes_requested` (retrying or exhausted) and explicit `rejected` never deliver.

### Effect application and status sequence

Recommended sequence:

1. Persist the approved review record; apply worker effects in DB (scenarios/description/test links/test run results/coverage) without marking request `approved` yet, or split apply from final status update.
2. If there is a test-repo commit (`commitSha` / commit metadata) and delivery applies:
   - local mode → merge local main
   - remote mode → push approved commit to remote main
3. On delivery success:
   - set request status `approved`
   - record delivery fields + success event(s)
   - emit `approved` event only after delivery success
4. On delivery failure:
   - set request status `failed` with delivery error
   - keep `review_json`/approved review record, worker result, local branch/commit/workspace/artifacts in place
   - record `delivery_failed` event
   - do not auto-retry the worker/push and do not force-push
5. If there is no commit / no test repo changes (e.g., plan_scenario with no tracked changes, update_project_description):
   - no merge/push is needed
   - delivery status is `not_applicable` / `no_changes`, request proceeds to `approved` if review approved.

Do not mark `approved` or emit the final `approved` event before delivery succeeds.

### Local delivery (merge to main)

- Work in the test repo main worktree (`TEST_REPO_PATH`) or equivalent safe git command.
- Ensure target branch is local `<baseBranch>` (default `main`) and tracked working tree is clean.
- Verify approved commit/branch:
  - if branch/commit already reachable from target branch → idempotent success
  - merge using fast-forward only: `git merge --ff-only ai/<request-id>` (or update target ref by fast-forward after verifying ancestry)
- If fast-forward is not possible (diverged local main) or merge conflicts:
  - fail delivery clearly; do not create a merge commit; preserve request branch/commit; request `failed`.
- Record target branch (`main`), delivered commit SHA, local delivery timestamp/status.
- Never push in local mode.

### Remote delivery (push to remote main)

- Fetch `origin <baseBranch>` before delivery.
- Verify approved commit is based on/descendant of latest `origin/<baseBranch>` (fast-forward). If remote main advanced/non-fast-forward → fail clearly; no force-push and no auto-rebase of reviewed work.
- Push the approved commit to remote base branch without force:
  - `git push origin <approvedCommitSha>:refs/heads/<baseBranch>`
  - non-interactive SSH env/key, `GIT_TERMINAL_PROMPT=0`
- On success:
  - update local refs/fetch as needed so future remote-mode worktrees see updated `origin/<baseBranch>`
  - record target branch, sanitized remote URL, delivered commit SHA, status/timestamp.
- On auth/network/rejected push failure:
  - mark request `failed` with sanitized error message (redact secrets)
  - preserve local request branch/commit/workspace/artifacts/review/result
  - no retry/force-push.
- Remote URL stored/displayed must be sanitized (no embedded credentials/tokens); never log private key paths/contents or credential env values.

## Request data model / API

Add delivery metadata to `requests` (new columns with migration for existing DBs; defaults for old rows):

- `delivery_status` (`pending` | `not_applicable` | `local_merged` | `remote_pushed` | `failed`, define exact enum/values clearly)
- `delivery_target_branch` (e.g. `main`)
- `delivery_remote` (sanitized remote URL/name for remote mode; null for local)
- `delivered_commit_sha` (approved commit pushed/merged; can align with `commit_sha`)
- `delivered_at`
- `delivery_error`

Update `RequestRecord`, row mapping, create/claim defaults, API `/api/requests/:id` (and list where useful), and UI types accordingly.

- Existing rows default to `pending`/null or `not_applicable` consistently.
- Events capture delivery lifecycle with safe details.

## UI updates

Keep existing shadcn style/read-only dashboard.

Request detail Sheet should show a read-only **Delivery** section:

- Material delivery mode (`local` / `remote`)
- Target branch (`main`)
- Sanitized remote URL/name (remote mode)
- Delivery status badge (e.g., Not needed / Local merged / Pushed / Failed / Pending)
- Delivered commit SHA (short/full copyable text style)
- Delivery error if failed
- Delivery timestamp

Existing branch/commit info can be consolidated or retained. Overview/sidebar already shows current delivery mode; keep accurate.

No new write actions for delivery; delivery is automatic after architect approval.

## README / Docker / env

- Update `.env.example`, README, Docker/Compose docs for:
  - global `DELIVERY_MODE=local|remote`
  - local mode merge-to-main behavior
  - remote mode pre-existing remote requirement, main push behavior, fetch/base branch
  - SSH key mount and known_hosts examples, permissions, no interactive prompts
  - git author env
  - delivery failure semantics/no force-push/no retries
  - UI delivery fields.
- Compose: pass env vars, document optional SSH key bind mount (do not bake keys).
- Keep manager image free of app source.

## Tests planned

Add `tests/phase6.test.ts` and extend helpers/fakes as needed. Use local bare git repositories (`git init --bare`) as remotes for deterministic remote tests; no real SSH/network needed.

1. Local delivery:
   - approved request branch `ai/<id>` fast-forward merges into local `main`; request approved; delivery fields/status correct; `main` contains generated test commit; no remote configured/push.
   - multiple sequential approved requests accumulate commits on local main.
   - rejected/changes_requested-exhausted request does not merge; main unchanged.
   - no-commit request (e.g., description/plan without tracked test changes) succeeds with `not_applicable`/no delivery.
   - local fast-forward failure (main diverged/conflicting) marks request `failed`, preserves branch/commit/review/result/artifacts, main unchanged.
2. Remote delivery:
   - pre-existing bare remote with `main`; remote mode clones/fetches base; approved commit pushed to remote `main`; verified in bare repo; request approved with `remote_pushed`/target/remote/commit fields; local branch/commit preserved.
   - request worktree base uses latest `origin/main` after remote main advances.
   - remote main advances after worktree creation → push is non-fast-forward → request failed, local branch/commit preserved, remote main unchanged, no force-push.
   - missing `TEST_REPO_REMOTE_URL`, empty remote/missing base branch → clear failure without template bootstrap/push.
   - push failure (e.g., unwritable/nonexistent bare repo or hook rejection) marks failed with error preserved, no retry/force.
   - remote mode no-commit request does not push, request approved.
   - auth/key config tests ensure non-interactive env/no prompts and credentials redaction.
3. Status/event/application semantics:
   - `approved` event/status only after delivery success; delivery events on success/failure; no delivery for changes_requested/rejected.
   - delivery failure preserves applied/persisted review record, worker result/commit/artifacts and local branch; no automatic retry (attempt count unchanged).
4. Data/API/UI:
   - request API returns delivery metadata; migration works on old DB; UI types/build pass; Request detail displays delivery section (can verify via API/component build; add minimal tests if practical).
5. Existing Phase 2–5 tests (43 tests) updated/regression green.

## Acceptance criteria

1. `DELIVERY_MODE` is global env; `local` and `remote` behave as specified.
2. Local mode merges approved request branch to local `main` only after architect approval; no merge for rejected/changes_requested/no-review; main updated correctly.
3. Remote mode requires pre-existing remote/base branch, clones/fetches pre-existing repo, pushes approved commit to remote `main` only after approval, never bootstraps empty remotes, never force-pushes.
4. Remote worktree base uses latest `origin/<base>`; non-fast-forward/remote advancement results in clear failed delivery preserving local work.
5. Delivery failure marks request `failed`, records clear error, preserves review/result/commit/branch/artifacts, and does not auto-retry.
6. Delivery metadata persisted/migrated and exposed via API/UI request detail; overview maintains accurate global delivery mode.
7. SSH key auth support, non-interactive git env, configurable author/committer, sanitized remote URL/no credential or key leakage.
8. Existing Phase 2–5 functionality, typecheck, backend tests, frontend build, fixture E2E tests and Docker/compose build remain green.
9. README/.env.example/Docker compose documentation updated.

## Implementation checklist

1. Extend config/env for remote URL/base branch/SSH key/known_hosts/author identity; update `.env.example`, Docker/Compose, README.
2. Update git helpers/workspace initialization for remote pre-existing repo clone/fetch/base handling and local mode compatibility; make git identity configurable/non-interactive SSH.
3. Add delivery metadata columns/migration/types/row mapping/API fields.
4. Implement local delivery (fast-forward merge to local main) and remote delivery (fetch/ancestry check/push to remote main) with sanitized errors/events.
5. Refactor approved-review apply/status flow so delivery occurs after approved review, status/event `approved` only after success, failure marks `failed` preserving all records and no retries.
6. Add delivery UI section in request detail; update types/badges as needed; ensure sidebar/overview mode accurate.
7. Add remote/local git test helpers (bare repos) and `tests/phase6.test.ts` covering acceptance criteria.
8. Update existing tests for delivery defaults/changed apply sequencing and ensure Phase 2–5 regressions pass.
9. Run typecheck, full tests, frontend build, fixture E2E tests and Docker build/compose verification.
