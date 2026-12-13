# Ainella improvements after the RevPal authentication trial

Trial date 2026-12-12 · Container `ainella-test` · Local repository mode · Playwright TypeScript

## Trial results

A manager subagent used MCP to set up RevPal at https://demo-stable.therevpal.com/login/code and request two authentication tests. Ainella handled browser interaction and code generation. The manager used the configured `repal_user` profile by name. Demo logins came from the mounted `credentials.yaml`. The trial allowed normal login on the frontend origin only.

| Stage | Observed outcome |
| --- | --- |
| MCP and credentials | Connection succeeded and the configured demo profile was discoverable. |
| Setup | The first job requested policies. The manager resumed it with login-only restrictions. Project setup completed. |
| Investigation | Chromium reached the login form. Clicking a disabled button timed out. The agent continued. |
| Planning | Both YAML scenarios were saved. The job failed after two attempts to write TypeScript during planning. |
| Recovery | Pending YAML blocked the next job. The manager obtained review and used MCP to commit both scenarios locally. |
| REVPAL-AUTH-001 | Required-fields verification passed on attempt three after correcting a redirect assumption and a field locator. The test checks the empty and username-only states. It swallows a forced click error and never checks the promised absence of a login request. |
| REVPAL-AUTH-002 | The test checked departure from the login screen without positive proof of authentication. Playwright timed out after 30 seconds. The page displayed “Network Error”. The job was cancelled after reviewing the trace. Successful login remains unverified. |
| Retry limits | No endless loop was observed. Planning stopped after the repeated error. |
| Logs | Docker showed four startup lines. Detailed monitoring required the SQLite job events and retained Playwright artifacts. |
| Git | The scenario commit and passing test were saved locally. No push occurred. No active jobs remained. |

### Evidence and handoff

The browser normalized `/login/code` to `/login`. The first required-fields test assumed the original path and the next attempt used an exact label that did not resolve. The passing implementation accepted both paths and used a role locator.

| Host | Evidence from the failed sign-in run |
| --- | --- |
| `demo-stable.therevpal.com` | Configured frontend origin |
| `demo-stable-plus.therevpal.com` | One POST returned HTTP 200. Its recorded body contained a literal match for a configured demo credential value. |
| `m.stripe.com` and `r.stripe.com` | Two and four POSTs respectively. No literal demo credential matches were found in those six recorded bodies. |

The browser exploration route guard and the Playwright runner applied different restrictions. An HTTP 200 response does not establish a successful session. The cause of “Network Error” remains unknown. The trace contains sensitive data. Keep it private and out of Git, logs and model prompts. Observed hosts do not automatically become approved origins.

| Job | ID |
| --- | --- |
| Setup resumed | `97c8ac0b-d034-414d-983c-d57bfd315aa4` |
| Planning | `5fa61ec2-3ed1-4bc5-ad64-18a94022ad76` |
| Implementation blocked by pending files | `93524238-ea0b-42f3-ad3e-ec94d136e01a` |
| Reviewed scenario commit | `b7dfd45f-62ce-4ab2-bc7e-c41edba27d9d` |
| Required fields | `d73978c0-f54f-4c49-b679-df60ddc6d4e1` |
| Sign-in cancelled | `f194df9f-5770-4716-827c-d08f4a3aeaf8` |

At handoff the container repository was on `ainella/f35155a5-63ce-4faa-94c8-44d007c3e5bb` at `d4c8889`. The shared file `tests/ui/revpal-login.spec.ts` had uncommitted sign-in changes. Preserve that work for review. The passing test was verified before the shared file changed.

## Implementation queue

Work through one task per change. Suggested order is **1 → 2 → 7 → 3 → 4 → 5 → 6 → 8 → 9**. Task 7 makes recovery in task 3 easier to review. Each task below includes a test that can run against a local fixture without the demo account. Check off the task after the acceptance criteria pass and record the commit and test result under its heading.

### P0 — Reliable execution and recovery

#### 1. Enforce the same network policy during exploration and verification

- [x] Support allow-all exploration, verification and standalone execution for trusted QA environments.
- [x] Report effective policies in setup and project_status. Preserve legacy exploration restrictions and stop restricted automation before repository execution.
- [ ] Support automated tests under an enforced restricted policy if required. This needs isolation that covers arbitrary repository code.

**Updated scope on 2026-12-12.** The developer requested unrestricted networking for the test container. New environments default to `allow-all` unless they supply allowedMethods or explicitly select `restricted`. Existing projects require an explicit switch. In restricted exploration mode, browser redirects are blocked and API redirects are returned without following them. The original restricted-runner criteria below remain a follow-up.

**Local verification.** TypeScript and dashboard builds passed. `TEST_INSTALL=1 npm test` passed all nine tests. Local servers verified cross-origin resources, redirects, additional HTTP methods and a generated Playwright PATCH during edit verification and standalone execution. Restricted execution stopped before another PATCH reached the server. An isolated MCP setup and status smoke test confirmed both modes. RevPal was not rerun.

**Start in** `src/agent.ts`, `src/verification.ts`, `src/core.ts` and the setup schema in `src/server.ts`.

- Derive one policy from the selected environment's existing webUrl, apiUrl and allowedMethods. Match complete origins including scheme and port. Show the effective policy during setup.
- Apply it before navigation in exploration, implementation verification, fixes and standalone runs. Cover browser subrequests, redirects, new contexts and Playwright API requests. Account for service workers and direct network calls that page routing cannot control. Fail closed if enforcement is unavailable.
- Keep existing repository fixtures usable. Report blocked origins and methods with a clear next step. Never expand permissions from observed traffic. Require explicit approval for a separate API origin.
- Keep requests and credential-bearing artifacts private. Avoid attaching raw traces to MCP responses or build output.

**Acceptance test.** Use two local origins and a third request recorder. Run identical UI and API cases through exploration and verification. Prove the unapproved server receives zero requests, including redirected POSTs. Approve only the second origin and verify login works there while the third remains blocked. Repeat with a disallowed method.

#### 2. Restrict planning to scenario writes

- [x] Implement and verify task 2.

**Start in** `src/actions.ts`, `src/agent.ts` and `tests/workflow.test.ts`.

- The SDK currently changes the write tool description during planning. Constrain its input schema to scenario YAML under `.ainella/scenarios/` and retain runtime path and observation checks.
- Give planning its own instructions to investigate, save each requested scenario, return saved IDs and finish. Keep implementation, fixture reuse and verification instructions in their relevant phases.
- Validate YAML before publishing it. Distinguish a proposed implementation path from a verified test. Preserve multi-scenario planning without finishing after the first write.

**Acceptance test.** Simulate one investigation and two valid YAML saves. Expect two discoverable IDs and a completed job with no spec created. Reject a TypeScript write, a path outside the scenario directory and a save before investigation. Verify implementation can still write and run a spec.

#### 3. Recover from partially completed jobs

- [x] Implement and verify task 3.

**Start in** `src/core.ts`, `src/agent.ts`, `src/server.ts` and `src/instructions.ts`. Use task 7 for review.

- Record files created or modified by each job and distinguish them from pre-existing changes. On failure or cancellation, report saved IDs, verification state, pending paths and available MCP actions.
- Allow review and local commit of valid scenario-only changes, or resume the owning task on its branch. Never silently commit failed tests, discard edits or include unrelated files. Respect the auto-commit setting and keep push confirmation separate.
- Return a clear decision when review is needed. Set `shouldPoll: false` while waiting and provide the exact next MCP call. Recheck the working tree before recovery.

**Acceptance test.** Inject failure after two YAML saves and separately cancel after a spec edit. Recover the first through MCP and start implementation. Confirm the cancelled spec stays unverified and unrelated edits survive. Repeat with auto-commit disabled and with a file changed after review.

### P1 — Evidence and test quality

#### 4. Explain network failures without exposing secrets

- [x] Implement and verify task 4.

**Start in** `src/agent.ts`, `src/verification.ts`, `src/core.ts` and `tests/verification.test.ts`. Reuse policy decisions from task 1.

- Collect a bounded summary per attempt with method, origin, status, duration, failed request category and policy decision. Separate policy blocks, transport errors, HTTP failures, timeouts and visible application errors.
- Correlate browser errors with the failed step. Include the sanitized summary in the next model observation, MCP job result and Activity details. Preserve uncertainty when evidence conflicts.
- Exclude credentials, headers, cookies, bodies, query strings, sensitive path segments and raw console output. Limit repeated identical events.

**Acceptance test.** Simulate a blocked request, a timeout and an HTTP 200 response followed by a visible application error. Verify distinct explanations and no invented root cause. Seed dummy secrets in each input and check every output for leakage.

#### 5. Require positive evidence for successful authentication

- [x] Implement and verify task 5.

**Start in** `src/agent.ts`, `src/verification.ts` and `tests/workflow.test.ts`.

- During planning identify an authenticated-only UI landmark or an approved session check. Record the observed success criterion in YAML. Avoid assumptions about a dashboard, exact URL or specific account data.
- Require the implementation to assert that criterion. A missing login form, changed URL or HTTP 200 alone is insufficient. Reuse fixtures and the selected YAML profile through runtime injection.
- Treat OTP or an unapproved dependency as a blocker when it prevents verification. Report the needed action and stop polling. Keep product failures visible and avoid repeated login submissions.

**Acceptance test.** Only a confirmed authenticated session passes. A blank redirect, error page, OTP challenge and HTTP 200 with a visible login error must each produce an appropriate non-passing outcome.

#### 6. Keep scenario expectations and test assertions aligned

- [x] Implement and verify task 6.

**Start in** `src/agent.ts`, `src/verification.ts` and `tests/workflow.test.ts`.

- Compare each saved step's expected result with the generated assertion or observable evidence before reporting completion. Flag unverified expectations instead of silently weakening them.
- Use the required-fields case as the regression example. Check disabled state without swallowing forced-click errors. Observe login requests during the empty submission attempt and assert none occurred. Check the username-only state separately.
- Reconcile observed route normalization with the scenario explicitly. Preserve both IDs when editing a shared spec and rerun affected tests before marking it verified.

**Acceptance test.** Use a local form that appears disabled but sends a login request. The test must catch it. Verify the corrected form passes, missing assertions are reported and both scenario IDs remain runnable after a shared-file edit.

#### 7. Include new files in MCP repository review

- [x] Implement and verify task 7.

**Start in** `src/server.ts` under `repository_diff`, `src/core.ts` and `tests/local.test.ts`.

- Preserve existing working and commits fields. Add a list of untracked paths and bounded, sanitized previews for eligible managed text files. Git diff against HEAD alone misses new scenarios.
- Handle empty repositories, staged changes, deletions, spaces in names and large files. Flag omitted content explicitly. Exclude ignored files, secrets, binary artifacts and symlink targets outside the repository.
- Keep review read-only. Report the files a subsequent local commit would include.

**Acceptance test.** Create two untracked scenario files alongside a tracked edit, ignored credentials file and external symlink. Verify both scenarios are reviewable, no secret or external content appears and Git status and index are unchanged.

### P2 — Operational clarity

#### 8. Make job progress visible in Docker logs

- [x] Implement and verify task 8.

**Start in** `src/core.ts` under `log`, `src/server.ts` and `src/agent.ts`.

- Emit structured stdout records alongside existing Activity events for job start, phase, verification attempts, retries, waiting, cancellation and completion.
- Include UTC time, job ID, tool, status, duration and a safe error category where relevant. Use an allowlist of safe fields. Keep screenshots, raw prompts, source code and secret values out.
- Avoid duplicate lifecycle records and keep verbose detail optional. Preserve existing Activity history.

**Acceptance test.** Follow a successful job, a waiting job and a cancelled job through `docker logs ainella-test` without querying SQLite. Match each ID and final state to MCP. Check that dummy secrets never appear.

#### 9. Return actionable errors to the manager and QA agent

- [x] Implement and verify task 9.

**Start in** `src/agent.ts`, `src/actions.ts`, `src/server.ts`, `src/instructions.ts` and `tests/activity.mjs`.

- Split the current “Investigate before saving YAML” guard into missing investigation and disallowed file type. Use stable error codes with a short explanation, safe path, phase and next action.
- For a TypeScript write during planning, instruct the agent to finish with saved scenario IDs and call test_implementation separately. For pending changes, point the manager to repository_status and repository_diff.
- Keep the same explanation across MCP, Activity and agent feedback. Distinguish retryable failures from terminal states and requests for input. Retain the existing retry limits.

**Acceptance test.** Trigger both planning errors, pending changes, a blocked origin and a repeated failure. Confirm each yields the correct next action. Ensure the manager stops polling on waiting and terminal states.

## Verification and final replay

For each change run the relevant focused tests, then `npm run check` and `npm test`. Run `npm run build` for dashboard changes. Record any skipped checks and why. Use synthetic credentials and local test servers for automated regression coverage.

After the tasks pass, repeat the trial in a separate clean workspace. Preserve the existing local project and uncommitted spec.

- [ ] Start a fresh local-mode container using the existing provider configuration and read-only YAML mount. Confirm the manager sees profile metadata only.
- [ ] Use MCP for setup, planning, implementation and execution. Keep the manager out of browser discovery. Confirm any additional API origin before enabling it. Leave unrelated third-party origins blocked.
- [ ] Request both authentication scenarios. Verify planning ends cleanly, both IDs are searchable and the manager can review all files through MCP.
- [ ] Run both tests against the final shared spec. Require positive sign-in evidence and a verified absence of empty login submissions. Record external blockers separately from test failures.
- [ ] Compare retries, manual interventions, blocked requests, elapsed time, commit state and final results with the trial above. Confirm Docker logs and MCP agree, no secrets appear and no remote push occurs.
