# Ainella

Local QA agent for one developer and one trusted TypeScript Playwright repository. The MCP server accepts actions and the React dashboard displays local results. This is a development preview.

## Download the Docker image

The [publish workflow](https://github.com/festoinc/ainella/actions/workflows/docker.yml) builds Linux amd64 images on main and checks Chromium and server startup. Download the [latest release](https://github.com/festoinc/ainella/releases/latest) without a registry login. Run these commands in the repository directory after configuring .env as described below.

```sh
release=https://github.com/festoinc/ainella/releases/latest/download
curl -fLO "$release/ainella-linux-amd64.tar.gz"
curl -fLO "$release/SHA256SUMS"
sha256sum -c SHA256SUMS
docker load -i ainella-linux-amd64.tar.gz
docker compose up -d --no-build --pull never
```

The workflow also pushes `ghcr.io/festoinc/ainella:latest` and a tag matching the full Git commit SHA. Registry access depends on package visibility.

## Start

Copy .env.example to .env and supply a long random AINELLA_ACCESS_TOKEN, AI_MODEL and matching provider credential. Supported AI_PROVIDER values are openai (OPENAI_API_KEY), anthropic (ANTHROPIC_API_KEY), google (GOOGLE_GENERATIVE_AI_API_KEY), opencode-go (OPENCODE_GO_API_KEY) and compatible (AI_BASE_URL and AI_API_KEY). GIT_TOKEN is optional for public reads and uses HTTPS Basic authentication with username x-access-token. Use credentials.yaml for all demo accounts.

Run `docker compose up --build`. Open http://localhost:3000 and enter the token. Configure your Streamable HTTP MCP client with http://localhost:3000/mcp and an Authorization header containing Bearer followed by a space and your token. Use a secret reference in the client.

For local development use Node 24, Git, npm and Chromium. Run npm ci, npx playwright install chromium, npm run build and then `node --env-file=.env --import tsx src/server.ts`. On Linux export PLAYWRIGHT_BROWSERS_PATH pointing to your browser cache before launching so spawned tests find Chromium. Use localhost only. Data persists in .local or the two Docker volumes.

### Workspace UI

Run `npm run dev` to build the UI and start the application at http://localhost:3000 using `.env`. Docker serves the same UI on port 3000. Run only one of these servers at a time. For frontend hot reload with either server running, use `npm run dev:ui` and open the separate Vite URL. Vite proxies API requests to port 3000. Sign in with the workspace token. The token stays in memory, so a page reload requires signing in again. Use Ctrl+K or ⌘K to find a scenario. Hash links open individual scenarios and runs on the existing Fastify static server.

Scenarios can include optional `displayTitle`, `userSummary` and `prerequisites` (a list of strings). Steps can include `displayAction` and `displayExpected`. These fields give readers plain-language descriptions. Keep the original action and expectation for execution. Existing scenarios use their original text when display fields are absent.

Run `npm run test:ui` for the production build and Chromium checks. The integration checks use a temporary workspace on 127.0.0.2 port 3000.


## OpenCode Go

Set these entries in .env and recreate the container with `docker compose up -d --build`.

```dotenv
AI_PROVIDER=opencode-go
AI_MODEL=kimi-k3
OPENCODE_GO_API_KEY=your-go-key
```

Choose a bare model ID from the [Go model list](https://opencode.ai/inference/go/v1/models). Ainella uses the [Go Chat Completions endpoint](https://opencode.ai/docs/console/go/) via the Vercel AI SDK, identifies itself as Ainella and keeps one session ID per job across steps and resumes. AI_BASE_URL and AI_API_KEY are ignored for this provider.

## Repository mode

Choose `REPO=local` or `REPO=remote` in .env before first startup. Recreate the container when changing settings. Use a separate pair of data and workspace volumes for each mode. A mismatched checkout stops startup to protect existing work.

- **local** initializes a Git repository and Playwright TypeScript starter in /workspace/repo inside Docker. Skip setup_repository and start with setup_project. Files and commits persist in the workspace volume across container replacements. No Git credentials are required. Remote sync and push are disabled. The AI provider, dependency downloads and application under test still require their usual network access.
- **remote** is the default. Call setup_repository with an HTTPS URL. Ainella fetches and fast-forwards from the configured base before new planning, implementation and repair tasks. Dirty or diverged work blocks synchronization. Use repository_sync for explicit updates. Local commits still require confirmation before pushing.

## MCP walkthrough

The connecting assistant manages the request. Ainella performs discovery, planning, implementation and testing. The server sends these instructions during MCP initialization. Clients can also call `how_to_work_with_this_mcp` with `{}` to retrieve them as plain text without starting a job or calling a model. If your client ignores server instructions, add this to its project instructions:

> Before QA work, call Ainella’s how_to_work_with_this_mcp. Delegate the objective to Ainella, monitor its job and summarize its results. Leave browser inspection, API discovery and test code to Ainella.

Call `job_status` with the returned jobId as id. Poll only while `shouldPoll` is true and respect `pollAfterMs`. On `waiting_for_input`, stop polling, show the top-level `question`, then send the answer to `job_resume` and follow only its new jobId. The original job records `resumedJobId`. Check output and error separately from job completion. Calls with partial setup data can be followed by another setup_project call.

Job responses can include an `issues` history and a terminal `problem`. Each entry includes a stable `code`, `phase`, explanation, `nextAction`, `retryable` flag and a relative file path when safe. A retryable issue lets Ainella correct a step within the job. Always use the top-level `shouldPoll` and `nextAction` to decide what the manager does next. For `PENDING_CHANGES`, review `repository_status` and `repository_diff` before requesting more edits.

### Reviewing repository changes

Call `repository_diff` with no arguments for a read-only review. It leaves the working tree and Git index untouched, including files staged independently of Ainella.

- `entries` contains repository-relative paths and two-character Git status codes. `untracked` lists new files Git has not ignored.
- `working` compares tracked files with HEAD. Before the first commit it shows staged additions. `staged` shows the index diff. `commits` shows local history not on remote branches.
- `previews` includes changed managed files and new scenarios, even when they are outside the current job. Each eligible text file is limited to 64,000 bytes. Previews and each patch section have separate 256,000-byte budgets. Check each preview’s `omitted` and `reason` and the top-level `omitted` flags for incomplete patches. Restricted files, symlinks, binary data and suspected secrets are excluded from displayed content.
- `commitPaths` lists changed paths selected for Ainella’s next local commit. Reviewing an unrelated file does not add it to that selection.

### Recovering partial work

When a failed, cancelled or interrupted QA job reports `requiresReview: true`, stop polling. Follow `nextCall` to run `repository_diff` with that job's `id`. Review the saved IDs, verification state, pending paths and previews. Ask the developer which returned action to take. Pass the selected action's exact arguments to `job_recover`.

- **Resume** continues the original objective on the same branch. Follow the new job ID. A successful job respects the current auto-commit setting.
- **Commit** explicitly saves reviewed scenario-only changes locally, even when automatic commits are off. Test edits require resuming and verifying first. Push approval remains separate.

A changed checkout invalidates the review. If a job-owned file was edited or staged externally, reconcile it with the original job version before retrying. Ainella leaves those edits in place.

### Project workflow

1. In remote mode, call setup_repository with a clean HTTPS url. Empty remotes get a starter framework. Use one persistent workspace per remote.
2. Call setup_project with a config object like the following. New test environments default to `allow-all` when no method list is supplied. Choose the [network policy](#network-policy) explicitly when updating an existing environment.

```json
{"config":{"name":"Store","description":"Example store","environments":{"staging":{"webUrl":"https://staging.example.org","apiUrl":"https://api.staging.example.org","networkPolicy":"allow-all"}},"roles":{"customer":{"credentialsRef":"standard_user"}},"policies":{"realPayments":false},"features":["Checkout"]}}
```

3. Call test_planning with objective and environment. Use test_list with an optional query. After investigating the UI or API, planning can only save YAML files under `.ainella/scenarios/`. The result lists `savedIds` and reports `verified: false`. An optional `proposedImplementationFile` suggests a spec path. Use `test_implementation` to link the spec through `implementation.file` and verify it.
4. Call test_implementation or test_run with id, objective and environment. Tests need a .spec.ts filename and the scenario ID in the test title. Automated runs use the repository's TypeScript, lint and Playwright tooling. Manual and evaluation runs use agent actions. Evaluation YAML needs evaluation.passingScore and evaluation.criteria with name, description and positive weight. Use job_resume with id and answer for human observations.
5. Review repository_status and repository_diff. Auto-commit is enabled by default. Disable via project_settings with autoCommit false and use repository_commit explicitly. Task branches build on the current checkout. Call repository_push without arguments to preview. Only after reviewing the branch and commits and obtaining the developer's approval, call again with confirm set to the preview token within five minutes. The MCP client is responsible for collecting human approval. No automatic merges. Sync only supports fast forwards.
6. Use coverage_analyze with an objective for model suggestions. Dashboard gap counts compare configured features with scenarios and automated references with indexed file paths.

## Network policy

Choose `networkPolicy` per environment in `setup_project`. Setup output and `project_status` show the effective mode in `networkPolicies`. Setup saves the choice in `.ainella/project.yaml`.

- **allow-all** is intended for trusted, disposable QA environments. Browser exploration, API actions and automated Playwright tests can reach any host or port accessible from the container, including internal services. Ainella imposes no HTTP method list. Browser redirects, third-party resources, service workers and WebSockets work normally. The API tool accepts HTTP(S) URLs and uppercase methods supported by the HTTP client. Browser security rules, application permissions and project business rules still apply.
- **restricted** supports interactive investigation, planning and manual or evaluation runs. HTTP(S) requests must match the scheme, host and port of `webUrl` or `apiUrl`. GET, HEAD and OPTIONS are enabled alongside any `allowedMethods`, such as `["POST"]`. Interactive browser redirects, service workers and WebSockets are blocked. API calls return redirects without following them. Repository code can make requests outside Playwright hooks, so implementation, repair and automated verification stop before running that code. Use external network isolation if the container needs enforced egress restrictions.

Existing environments without a policy retain restricted exploration. This also stops previously unrestricted automated runs until you explicitly opt in. Supplying `allowedMethods` implies restricted mode and conflicts with an explicit allow-all policy. To switch, pass the complete environments map to `setup_project`, preserve URLs and profile references, remove `allowedMethods` from the chosen environment and set `"networkPolicy":"allow-all"`. Check `project_status` before starting a new job.

## Trust boundaries

Use only trusted repositories, code, models and operators in a disposable isolated environment. Generated tests, project configuration and lint commands execute code with workspace access. This version does not sandbox that code or enforce browser network rules on child processes. Enforce egress restrictions externally. Project business rules guide the model and are not comprehensive execution controls. Do not configure production systems or real payment credentials.

Never supply secrets in MCP arguments, URLs, scenarios or project files. Model requests may include source, page content and API status codes. Redaction and screenshot masking are best effort. Local job history and screenshots can contain sensitive data. Limit access and manage retention manually. Each successful interactive browser action can store a masked screenshot. Keep the data volume private and monitor disk usage. Review changes carefully before publishing. Failed work may leave a dirty checkout requiring manual recovery in the workspace volume.

## Development

Run npm run check, npm run build and npm test. TEST_INSTALL=1 npm test additionally installs dependencies into a temporary test repository and runs a generated UI/API test. The integration fixture uses a real Chromium session, temporary Git remote and local scripted AI endpoint.

Apache-2.0. See LICENSE.

## Credential profile discovery

Copy `credentials.example.yaml` to `credentials.yaml` and fill in the quoted strings locally. Use non-sensitive account names containing letters, digits, underscores or hyphens. Keep the file readable only by the intended operator and container user (UID 1000). The optional Compose override mounts it read-only.

```sh
docker compose -f docker-compose.yml -f compose.credentials.yaml up -d --build
```

For direct Node development, set `CREDENTIALS_FILE` to the file path. The default inside Docker is `/run/secrets/credentials.yaml`.

Call the MCP tool `credentials_list` with `{}` or send a bearer-authenticated `GET /api/v1/credentials`. Both read the file on each request. Before investigation, review every profile and field name. Each field reports whether it is configured and whether Ainella can use it. Username, password and optional static demo OTP are supported. Profile configuration requires both as nonblank strings. For a fixed demo code add a quoted 4–8 digit `OTP` field to the account, preserving leading zeros. Interactive investigation uses `{{credentials.OTP}}` only after a login challenge on the configured web origin. Generated Playwright tests read `process.env.QA_OTP` at runtime. Never request a resend or retry a rejected code. Changing email codes and TOTP generation are unsupported. Other fields are metadata only. Use non-secret identifiers with letters, digits, underscores or hyphens. Report missing fields by name and request a configuration update, never a secret in chat.

```json
{"profiles":[{"name":"standard_user","configured":true,"fields":[{"name":"username","configured":true,"supported":true},{"name":"password","configured":true,"supported":true}]}]}
```

A missing file returns an empty list. Invalid YAML or a missing accounts mapping returns a generic error. Discovery does not test logins. Pass `credentialProfile` on an agent task or set `authentication.profile` on a scenario. The explicit task choice takes priority, followed by the scenario profile and then the environment’s `credentialProfile`. Ainella receives a list of profile names and configuration flags from `credentials.yaml`. For one environment and one configured profile, it can select that profile when there is no conflicting role mapping. Use an explicit profile for multiple accounts. Browser and API tools use `{{credentials.username}}` and `{{credentials.password}}`. Ainella resolves them at execution time. Never paste these placeholders into TypeScript. In generated specs read `process.env.QA_USERNAME` and `process.env.QA_PASSWORD`, check both values exist and pass those variables to Playwright. Ainella supplies them only to the Playwright child process from the selected YAML account. Host login environment variables are ignored. Only mount test credentials in trusted environments since repository code executes in the container.

### Successful authentication

During planning, Ainella records the selected profile and checks for exact visible text that appeared only after sign-in. Choose a stable control available only to signed-in users. For example, a site with a visible sign-out button might use this YAML.

```yaml
authentication:
  profile: standard_user
  success:
    landmark: Sign out
```

For cookie-based sessions, configure an approved GET path such as `sessionCheck: /session` on the environment in `setup_project`. Use `success: { sessionPath: /session }` in place of the landmark. The check uses the API origin, falling back to the web origin, and requires a successful response with JSON `authenticated: true`. Redirects are disabled.

Re-plan existing successful login scenarios that lack a criterion. For generated specs, Ainella expands `// ainella:assert-authenticated` inside the test after login into Playwright assertions and a runtime annotation. Verification requires both the generated check and evidence that it ran. Assert sign-in with the landmark, never with an absolute URL or origin: a cross-origin login or verification call is not a page navigation, so the browser URL can stay on the login origin while the signed-in application loads elsewhere. Manual runs check the live session before accepting a pass. OTP challenges and unapproved dependencies block verification. Review the reported action before starting another run. A failed assertion in a login scenario is reported as an execution failure unless the authenticated landmark itself is missing, so review the reported step before changing credentials.

## Failure diagnosis and the internal resolver

A failed, blocked or inconclusive job can be packaged for the internal resolver with the MCP tool `job_diagnose` and the job id. The response is one secret-safe record: the job, the tail of its events, network summaries, pending previews, the project, the affected scenarios and credential **field names** only, plus a stable fingerprint. Identical failures share a fingerprint, which keeps filed issues deduplicated.

Ainella files the report itself. When a job ends failed, blocked or inconclusive, the internal resolver classifies the failure, files or deduplicates the GitHub issue (or the Jira ticket), and attaches the outcome to the job as `report`. Reporting is non-blocking and never changes the job outcome. Needed configuration: `AINELLA_GITHUB_TOKEN` with repo scope, `AINELLA_ISSUE_REPO` (default `festoinc/ainella`), `AINELLA_ISSUE_LABEL` (default `auto-resolver`); Jira adds `JIRA_BASE_URL`, `JIRA_EMAIL`, `JIRA_API_TOKEN`, `JIRA_PROJECT_KEY`. `AINELLA_ISSUES=off` disables it and `AINELLA_RESOLVER=always` asks the model to review every failure instead of only unclassified ones. The cycle architect reports through the same channel with the MCP tool `report_architecture`. The host scripts under `scripts/resolver/` remain a manual fallback:

| Classified owner | Meaning | Report |
| --- | --- | --- |
| `internal` | Ainella or the generated tests are at fault | GitHub issue in the Ainella repository, deduplicated by fingerprint |
| `setup` | Project data is wrong (credentials, origin approval, missing field) | no ticket; prints the failing action and the reason |
| `target` | The application under test is broken | Jira ticket (`JIRA_BASE_URL`, `JIRA_EMAIL`, `JIRA_API_TOKEN`, `JIRA_PROJECT_KEY`) or a local draft |
| `unknown` | Needs the resolver's judgement | local draft until classified |

### Internal architect

Every created or changed spec is architected **before** it is verified. The review is deterministic and cheap: fixture usage, duplicated sign-in flow, a missing shared helper, hardcoded origins, transient-state assertions and positional row matching. When it finds an issue, one forced-tool model call rewrites the affected files under `tests/`, `fixtures/` or `pages/` — extracting a shared helper or page object, removing duplication and fixing determinism — and the review runs again. A finding that survives the rewrite fails the job with `Architecture review failed after improvement: …`, so it cannot pass silently. Set `AINELLA_ARCHITECT=off` to skip the pass.

After a clean cycle, `scripts/resolver/architecture.mjs` files the same kind of report for an architectural review of the generated tests (fixtures reuse, a shared sign-in helper, page objects, duplication, structure and determinism). Its fingerprint is the sorted category set, so the same architectural defect comments on the existing issue in later cycles.

Classification is a first pass from the problem code and error text. The resolver, an operator-side AI process with access to the container and the application, may override the owner in the envelope before reporting. It first tries to settle the failure with internal resources and continue the run; only then does it file a report describing how the product should have prevented it.

## Docker job logs

Follow the running container with `docker logs -f ainella-test` or use `docker compose logs -f ainella`. Each job record is one JSON line. Filter by the `jobId` returned by MCP.

```sh
docker logs -f ainella-test | jq -R 'fromjson? | select(.jobId == "YOUR_JOB_ID")'
```

Status records follow MCP, including `waiting_for_input` and `cancelled`. A completed job can still have a failed test result. The `time` field uses UTC and `durationMs` measures elapsed time since execution started, or since enqueue for a job that never started. Phase changes, numbered verification attempts, retries and error categories appear between status records.

Set `AINELLA_LOG_VERBOSE=true` to include individual operation names within phases. Both modes exclude prompts, source, paths, URLs, screenshots and raw errors. Use Activity for the detailed timeline. To smoke-test a locally built image, run `node tests/docker-logs.mjs IMAGE_TAG`. It creates and removes an isolated container using dummy settings and a mock provider.

## Activity

Choose a task to review its chronological timeline, AI usage and last browser capture. Use View capture for a historical step and Return to latest to resume automatic preview updates. Artifacts lists saved files, execution results and captures. Technical logs show event records without raw model responses or credential values supplied to browser tools. The dashboard refreshes every 3.5 seconds and shows local times. Historical jobs retain only the screenshots and usage data originally recorded.

### Network evidence

Expand a network observation in Activity to see the action, method, origin, HTTP status, elapsed time and policy decision when available. Ainella groups repeated events, retains up to eight groups per observation and includes the latest six observations in the MCP job. The next model step receives the same summary. A policy block, transport failure, HTTP error, timeout, browser exception and visible error are separate observations. HTTP 200 alone does not establish that the operation succeeded.

Interactive API observations omit response bodies. Network summaries exclude paths, query strings, headers, cookies, payloads and console text. For failed automated checks Ainella looks for the matching Playwright result's local trace and page snapshot. Missing or oversized artifacts can limit the evidence. Visible error detection uses common English messages. Keep local traces private because the original artifacts can contain secrets.

## Agent tool calling

Choose a model supporting native required function calls through the Vercel AI SDK. Ainella supplies Zod schemas for allowed tools, hands tool results back to the model, and executes at most one action per model step. The outer MCP interface is unchanged. Plain-text model output never triggers an action. Three consecutive invalid tool requests stop the job. Activity records distinguish missing calls, unknown tools, invalid arguments, truncation and provider failures. Usage totals omit unavailable metrics.

Planning can save investigated scenarios. Implementation and repair can also verify linked tests. Coverage and interactive runs cannot write project files. Each job caches file reads until a write to that file. The snapshot tool refreshes observations without navigating again.

## Verification and stopping conditions

Use separate role, name and exact fields for interactive click and fill operations, or a label for password fields. CSS selectors remain available as a fallback.

After a change, verification checks the link and scenario ID, runs type and lint checks and reads the Playwright JSON report. The linked test must actually pass. Skips, expected failures, flaky results and missing matches cannot complete verification. The agent receives sanitized failure details with assertion output and source locations when available. It does not need to generate extra evidence files.

A successful verification of an implementation or repair ends the job immediately and follows the configured auto-commit policy. Each job allows one initial verification and up to three repairs. A repeated code fingerprint, a duplicate unchanged write, two identical failures of an operation or a fourth consecutive identical browser action stop the loop. Failed jobs retain uncommitted changes for inspection.

### Matching assertions to scenario steps

For each YAML step with an `expected` result, wrap the corresponding assertion in a top-level Playwright `test.step`. Use the one-based YAML step number followed by a period, a space and the exact expected text. For example, the following scenario distinguishes the empty form from the username-only state.

```yaml
steps:
  - action: Open /login/code
    expected: Normalizes to /login
    expectedPath: /login
  - action: Leave both fields empty
    expected: Submit disabled
  - action: Attempt empty submission
    expected: No login request
    noRequestPath: /session
  - action: Enter only the username
    expected: Submit disabled
```

```ts
await test.step("4. Submit disabled", async () => {
  await username.fill(user)
  await expect(submit).toBeDisabled()
})
```

For path checks, put `// ainella:check N` on its own line inside the step, replacing N with the step number. Ainella expands it when writing the spec. The route check compares the exact pathname. Record `expectedPath` only for a route that actually changed in the same document: never derive a route, host or path from network requests, redirects or another origin. The empty submission check starts observing requests before a forced click on the locator named `submit`, watches for 500 ms after the click and asserts zero requests to the configured pathname. Use the actual login endpoint for your application.

The reporter checks which numbered steps executed successful assertions. It flags missing checks and requires the disabled matcher for disabled states. Review the assertion logic for application-specific expectations. For manual runs Ainella requires a supporting quote from a live observation for each expected step. A screenshot or page snapshot alone cannot establish absence of network requests.

## Editing and deleting scenarios and tests

Use `test_list` to find the scenario ID. Call `test_edit` or `test_delete` with that ID and an explicit `target`. Poll `job_status` using the returned job ID. Both tools use the repository's normal branch and auto-commit settings. They never push. Start with a clean checkout.

| Target | Edit | Delete |
| --- | --- | --- |
| `scenario` | Change YAML fields while preserving the ID and test link | Remove only the YAML. Any linked code stays in the repository and can no longer be managed through that scenario ID. |
| `test` | Change one linked Playwright declaration | Remove that declaration and clear the YAML implementation link. The scenario can be implemented again. |
| `both` | Update the YAML and linked declaration together | Remove the YAML and the linked declaration together. |

For a natural-language request, pass an objective to `test_edit`.

```json
{"id":"checkout","target":"both","objective":"Update the expected page heading and its assertion to Secure checkout."}
```

For direct edits, omit the objective. Supply `changes` for scenario fields, `testSource` for a single complete replacement test declaration, or both for a combined edit. Arrays and objects replace the entire field. Null removes an optional field.

```json
{"id":"checkout","target":"scenario","changes":{"priority":"high","tags":["checkout","regression"]}}
```

Test operations require one static Playwright test title containing the scenario ID as a distinct token in the linked .spec.ts file. Ambiguous matches are rejected. The rest of the spec, including shared imports and fixtures, stays in place. Test edits rerun every scenario linked to the shared spec in the selected environment, using each sibling’s own credential selection. Failed verification restores the edited files. Scenario-only edits validate YAML without running Playwright.

To delete, first call `test_delete` with `{"id":"checkout","target":"both"}`. Review the job's output with the user. After approval, repeat the call with the same ID and target and set `confirm` to the returned `output.token`. The latest preview is valid for five minutes and tied to the reviewed checkout. Deleting a scenario or test preserves historical job records.
