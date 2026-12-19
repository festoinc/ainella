import type { RequestRecord, ReviewSummary, WorkerContext, WorkerOutput } from '../types.js';
import {
  ARCHITECT_BOUNDARY,
  MANAGERIAL_TASK_GUIDANCE,
  REVIEW_JSON_SCHEMA,
  formatPreviousReviews,
  formatProvidedDocs,
  formatTestAssetsWithoutCredentials,
} from './common.js';
import type { TestAssetsConfig } from '../testAssets.js';

export interface ArchitectPromptInput {
  request: RequestRecord;
  context: WorkerContext;
  workerOutput: WorkerOutput;
  reviewWorkspacePath: string;
  reviewPath: string;
  workerBranch: string;
  commitSha: string | null;
  changedFiles: string[];
  commitStat: string;
  workerResultJson: string;
  testCommand: string;
  testStatus: string;
  testExitCode: number | string;
  testOutputPath: string;
  testOutputExcerpt: string;
  previousReviews: ReviewSummary[];
  workerArtifacts: {
    resultPath: string;
    eventsPath: string;
    stderrPath: string;
    testOutputPath: string;
    testStderrPath: string;
  };
  testAssets: TestAssetsConfig | null;
}

function jobReviewCriteria(request: RequestRecord): string {
  if (request.kind === 'plan_scenario') {
    const updateRule =
      '- Scenario updates: when request.input.scenario_ids is provided, verify result scenario ids match exactly the requested existing target ids (no duplicates, no unrequested or unknown ids), that updates replace those scenarios in place, and that no duplicate scenarios were created. Deletions via delete_scenarios are direct MCP operations and require no architect review.';
    if ((request.mode || 'tdd') === 'direct_testing') {
      return `Review criteria for plan_scenario (direct_testing):
- Scenarios use mode "direct_testing" and valid surface "ui" or "api" classified from the Playwright investigation of the specific requested flow.
- Every claimed behavior is grounded in observed investigation/evidence from Playwright/HTTP against all relevant configured test_assets.yaml ui/api assets; clearly distinguish observed behavior from assumptions/intended behavior.
- Mutation actions (create/update/delete application data) are described safely and use configured test credentials; no credentials are ever hardcoded, printed or leaked.
- Contracts have clear preconditions, steps and expected_result, and ambiguities are recorded in openQuestions.
- Model has no edge-case/acceptance-criteria fields; keep to the supported scenario/contract shape.
${updateRule}`;
    }
    return `Review criteria for plan_scenario (tdd):
- Scenarios use mode "tdd" and valid surface "ui" or "api" classified from the provided docs/context.
- SourceRefs correspond to MCP docs actually supplied in the request input (matching supplied title/source with section/heading when available), not unavailable paths or app source.
- Contracts have testable preconditions, steps and expected_result derived faithfully from the supplied docs and latest-only project description; unsupported or missing/conflicting requirements are recorded in openQuestions rather than invented.
- Model has no edge-case/acceptance-criteria fields; keep to the supported scenario/contract shape.
${updateRule}`;
  }
  if (request.kind === 'create_test') {
    return `Review criteria for create_test:
- Playwright tests cover the requested scenario IDs and are linked in result.json.
- UI tests use the UI asset URL and Playwright browser interactions; API tests use the API asset URL and HTTP requests.
- URLs and credentials are loaded from test_assets.yaml at runtime; no hardcoded secrets or URLs.
- Assertions are meaningful and would fail on incorrect behavior.
- Tests are committed locally in the test repository.`;
  }
  if (request.kind === 'fix_tests') {
    return `Review criteria for fix_tests:
- The repair addresses the actual failure without weakening or deleting meaningful assertions.
- The test command result and local commit support the claimed fix.
- No credential leakage or hidden hardcoded secrets.`;
  }
  if (request.kind === 'update_project_description') {
    return `Review criteria for update_project_description:
- Structured content and markdown faithfully reflect the latest raw input and project facts without inventing requirements.
- The description stays plain-language managerial context (no selectors, routes, test code, technical implementation steps or credentials/secrets).
- The project description is latest-only: the updated description replaces the current one and no version numbering or old description history is produced or referenced.`;
  }
  return `Review criteria for ${request.kind}: validate the result against the request and repository evidence.`;
}

function bounded(text: string, maxChars = 12000): string {
  if (text.length <= maxChars) return text;
  const head = Math.floor(maxChars * 0.7);
  const tail = maxChars - head;
  return `${text.slice(0, head)}\n... [truncated ${text.length - maxChars} chars] ...\n${text.slice(-tail)}`;
}

export function buildArchitectPrompt(input: ArchitectPromptInput): string {
  const {
    request,
    context,
    workerOutput,
    reviewWorkspacePath,
    reviewPath,
    workerBranch,
    commitSha,
    changedFiles,
    commitStat,
    workerResultJson,
    testCommand,
    testStatus,
    testExitCode,
    testOutputPath,
    testOutputExcerpt,
    previousReviews,
    workerArtifacts,
    testAssets,
  } = input;

  const scenarioSummary = context.scenarios.slice(0, 40).map((scenario) => ({
    id: scenario.id,
    title: scenario.title,
    mode: scenario.mode,
    surface: scenario.surface,
    description: scenario.description,
    contract: scenario.contract,
    evidence: scenario.evidence,
    openQuestions: scenario.openQuestions,
  }));
  const testLinks = context.testLinks.slice(0, 80);

  return `You are an independent architecture/quality reviewer ("architect") reviewing an E2E test engineering job.
You are a FRESH reviewer session. Do not assume the worker's reasoning or summary is correct; verify it independently against the repository, diff, commit, tests and raw test output.

${ARCHITECT_BOUNDARY}
${MANAGERIAL_TASK_GUIDANCE}
- Work only in this disposable review workspace: ${reviewWorkspacePath}
- Review the worker branch ${workerBranch} at commit ${commitSha || '(no commit created; using branch HEAD)'}.
- Do not push to any remote and do not attempt to mutate the worker branch. Review commands/tests run in this detached worktree only.

PROJECT
Name: ${context.project.name}
Description (current latest-only description; no old description history or versions exist):
${context.project.descriptionMd || '(no description recorded yet)'}

REQUEST
Request id: ${request.id}
Kind: ${request.kind}
Mode: ${request.mode || '(none)'}
Worker attempt: ${request.attempt} of ${request.maxAttempts}
Input JSON:
${JSON.stringify(request.input, null, 2)}

PROVIDED DOCUMENTATION (MCP docs input; verify TDD sourceRefs against these exact supplied docs)
${formatProvidedDocs(request.input)}

CONFIGURED TEST ASSETS (metadata only; read ./test_assets.yaml at runtime if needed; never print credential values)
${formatTestAssetsWithoutCredentials(testAssets)}

EXISTING SCENARIOS (manager database)
${JSON.stringify(scenarioSummary, null, 2)}

EXISTING SCENARIO TEST LINKS
${JSON.stringify(testLinks, null, 2)}

WORKER RESULT (result.json)
${bounded(workerResultJson)}
Worker summary: ${workerOutput.summary}

GIT / COMMIT CONTEXT
Branch: ${workerBranch}
Commit SHA: ${commitSha || '(no commit created for this attempt; review base is branch HEAD)'}
Changed files:
${changedFiles.length ? changedFiles.map((file) => `- ${file}`).join('\n') : '(none detected)'}
Commit/diff summary:
${commitStat || '(no commit stat available; inspect git log/show/diff HEAD in the review workspace)'}

TEST COMMAND EVIDENCE
Command: ${testCommand}
Status: ${testStatus}
Exit code: ${testExitCode}
Raw test output artifact: ${testOutputPath}
Bounded test output excerpt:
${bounded(testOutputExcerpt, 8000)}

PREVIOUS REVIEW HISTORY (attempts before this one)
${formatPreviousReviews(previousReviews)}

WORKER ARTIFACTS (read-only paths)
- result.json: ${workerArtifacts.resultPath}
- Pi worker events: ${workerArtifacts.eventsPath}
- Pi worker stderr: ${workerArtifacts.stderrPath}
- test output: ${workerArtifacts.testOutputPath}
- test stderr: ${workerArtifacts.testStderrPath}

REVIEW WORKSPACE AND OUTPUT
- Review workspace (disposable detached worktree): ${reviewWorkspacePath}
- Write your review JSON to this exact absolute path: ${reviewPath}
- test_assets.yaml is copied untracked into the review workspace and may be read at runtime. Never leak its credential values.

${jobReviewCriteria(request)}

SHARED CHECKS
- result.json matches the actual workspace changes, local commit and claimed files.
- The raw test command output supports the worker's summary and claims.
- Changed files are in the E2E test repository only; no application source access or application source modifications.
- No credentials from test_assets.yaml appear in test code, result.json, diff, logs or artifacts.
- No remote push occurred during worker execution; delivery (local fast-forward merge or remote push, per global mode) happens only after architect approval.
- On retry attempts, previous review findings were addressed.
- Scenario updates via plan_scenario use only requested existing target IDs (no duplicates/unrequested IDs); direct delete_scenarios operations need no review.

OUTPUT CONTRACT — review.json
Write a single valid JSON document to ${reviewPath} with exactly this shape (no extra fields):
${REVIEW_JSON_SCHEMA}

Verdict rules:
- "approved": work satisfies the request and has no required (blocker) findings. Warnings/info are allowed; blockers are not.
- "changes_requested": fixable issue that should be addressed by a new worker attempt. Requires at least one blocker or warning finding.
- "rejected": fundamental problem (out of scope, unsafe, irreconcilable, or repeatedly wrong) that should not be auto-retried. Requires at least one blocker or warning finding.
- "summary" must be non-empty. Each finding needs valid severity, non-empty message and optional safe relative file path.
- Never include test asset credential values in review.json, summary, findings, logs or output.

Finish by writing review.json, then respond with a brief summary of your verdict.`;
}

export type { ArchitectPromptInput as ArchitectPromptContext };
