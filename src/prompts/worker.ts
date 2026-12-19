import type { RequestRecord, WorkerContext } from '../types.js';
import type { PreparedWorkspace } from '../workspace.js';
import {
  NO_APP_SOURCE_BOUNDARY,
  MANAGERIAL_TASK_GUIDANCE,
  formatPreviousReviews,
  formatProvidedDocs,
} from './common.js';

export interface WorkerPromptInput {
  request: RequestRecord;
  context: WorkerContext;
  workspace: PreparedWorkspace;
  resultPath: string;
}

const SHARED_RESULT_SHAPE = `{
  "summary": "Short result summary",
  "scenarios": [],
  "tests": [],
  "description": null,
  "notes": []
}`;

function updateTargetInstructions(request: RequestRecord): string {
  const targets = Array.isArray(request.input.scenario_ids)
    ? (request.input.scenario_ids as unknown[]).filter((id): id is string => typeof id === 'string')
    : [];
  if (targets.length === 0) {
    return '- No scenario_ids update targets were requested: return new scenarios without an "id" field.';
  }
  return `- Update ONLY these existing target scenario IDs in place (preserve each id, no duplicates, one scenario entry per target, no unrequested IDs): ${targets.join(', ')}.`;
}

function jobInstructions(request: RequestRecord): string {
  if (request.kind === 'plan_scenario') {
    const mode = request.mode || 'tdd';
    if (mode === 'direct_testing') {
      return `Job: plan_scenario (mode: direct_testing).
- Use Playwright to investigate the specific requested flow against the running application: use a browser for "ui" assets and Playwright request/HTTP context for "api" assets.
- Read all URLs and credentials at runtime from ./test_assets.yaml and consider all configured assets ("ui" and "api") relevant to the requested flow. Never print, echo, log or hardcode credentials; use the configured test credentials only.
- No application source code is available; interact with the app ONLY through configured URLs, browser interactions and HTTP requests.
- Mutations are allowed: create, update and delete application data as needed to exercise the requested flow safely using configured test credentials.
- Record observed behavior as scenarios with mode "direct_testing", classifying each scenario surface as "ui" or "api" based on your Playwright investigation.
- Capture observed preconditions, steps and expected_result, plus evidence notes and openQuestions. Clearly distinguish observed behavior from assumptions/intended behavior.
- Do not modify tracked files in this E2E test repository merely for exploration; use temporary files outside tracked paths or clean them up. Only scenario output is applied unless the job explicitly changes tests.
${updateTargetInstructions(request)}
- Return at least one scenario in the "scenarios" array of result.json.`;
    }
    return `Job: plan_scenario (mode: tdd).
- Use the MCP-provided docs document objects ({ title, content, source? }) in the request input as the authoritative source of expected behavior. Do not look for a docs filesystem or rely on path-based docs; application source code and repository docs are NOT available in this workspace.
- Also use the current project description and the request context supplied below.
- Do not inspect application source code; none exists in this workspace/container.
- Derive testable contract scenarios with contract.preconditions, contract.steps and contract.expected_result (and actions/expected_results if useful), and classify each scenario surface as "ui" or "api".
- Every expected behavior must cite the provided document title and/or source (with section/heading when available) in sourceRefs. Only cite documentation actually supplied in docs; never cite unavailable files or app source.
- If docs are missing, incomplete, ambiguous or conflicting, record openQuestions instead of inventing requirements.
${updateTargetInstructions(request)}
- Return at least one scenario in the "scenarios" array of result.json with mode "tdd".`;
  }

  if (request.kind === 'create_test') {
    return `Job: create_test.
- Create or update Playwright E2E tests under tests/ covering the requested scenario(s).
- UI scenarios must use Playwright browser interactions against the "ui" asset URL. API scenarios must use HTTP requests (for example Playwright's request fixture or fetch) against the "api" asset URL.
- Read URLs and credentials at runtime from ./test_assets.yaml (helpers/test-assets.ts is available). Never hardcode URLs, credentials, tokens or passwords in tests or result files.
- Link each generated test to its existing scenario id in the "tests" array of result.json with scenarioId, testFile (safe relative POSIX path such as tests/notes.spec.ts) and testName (the exact Playwright test title that appears in the test file and parsed report).
- The "tests" array is the COMPLETE desired link set for every scenario mentioned in the result: returning links for a scenario REPLACES all of its existing links. Include every link that should remain for each touched scenario; scenarios you do not mention keep their existing links untouched.
- Do not include per-test pass/fail results; the manager runs the configured test command afterwards and validates links against parsed Playwright results when available.`;
  }

  if (request.kind === 'fix_tests') {
    return `Job: fix_tests.
- Diagnose the failing or broken Playwright tests in this E2E test repository and repair the tests or test helpers as needed.
- Application source code is not available. Reach the app only through the UI/API URLs and credentials in ./test_assets.yaml; never hardcode or print credentials.
- Do not weaken tests merely to hide real application failures.
- Summarize the repair in "summary", list commands you ran in "commandsRun", and include "tests" coverage links for every scenario you touched.
- When you return "tests" links for a scenario, they are the COMPLETE desired link set for that scenario and REPLACE all of its existing links. Include every link that should remain for each mentioned scenario using the exact relative testFile and exact Playwright test title; scenarios not mentioned keep their existing links untouched.`;
  }

  if (request.kind === 'update_project_description') {
    return `Job: update_project_description.
- Structure the raw user notes supplied below into a clear project description without inventing requirements.
- Treat the raw notes as plain-language managerial input; never include selectors, routes, test code, technical implementation steps or credentials/secrets in the description.
- Use the current latest-only project description as context if useful, and replace it with the structured result; do not create or reference version history or old description versions.
- Write "description" as { "content": { ...structured object... }, "markdown": "# Project ..." } in result.json.
- Suggested structured content keys: summary, goals, stack, constraints, testStrategy, glossary, sourceNotes.
- Do not inspect application source code; it is absent from this workspace.`;
  }

  return `Job: ${request.kind}.`;
}

function retryFeedbackSection(request: RequestRecord, context: WorkerContext): string {
  const previousReviews = (context.reviews || []).filter(
    (review) => review.attempt < request.attempt,
  );
  const previousErrors = (context.previousErrors || []).filter(
    (message) => typeof message === 'string' && message.trim().length > 0,
  );
  if (previousReviews.length === 0 && previousErrors.length === 0) return '';

  const sections: string[] = [];
  if (previousErrors.length > 0) {
    sections.push(`PREVIOUS ATTEMPT VALIDATION ERRORS (RETRY)
The worker is retrying this request on the SAME branch ${`ai/${request.id}`} and SAME workspace. Files created or modified by the previous attempt remain in the workspace.
Fix every validation error below before finishing. If test links were invalid, use only the exact relative testFile and exact Playwright test title reported as available parsed results below; do not invent titles or link tests that were not parsed.

${previousErrors.map((message) => `- ${message}`).join('\n')}

Retry requirements:
- Correct every invalid scenario-to-test link using the exact available test file/title from the parsed Playwright report.
- Include the complete desired link set for every scenario you touch in result.json.
- Update result.json to reflect the complete current state of the attempt.`);
  }
  if (previousReviews.length > 0) {
    sections.push(`PREVIOUS REVIEW FEEDBACK (RETRY ATTEMPT)
The worker is retrying this request on the SAME branch ${`ai/${request.id}`} and SAME workspace. The workspace already contains changes and local commits from previous attempts.
Address every blocker and warning finding below. Keep prior good work instead of starting over, and do not repeat the failure.

${formatPreviousReviews(previousReviews)}

Retry requirements:
- Address every blocker and warning finding from the previous review before finishing.
- Do not discard useful work from earlier attempts; continue on the same branch/workspace.
- Update result.json to reflect the complete current state of the attempt.
- Do not weaken tests or invent application source access to satisfy review findings.`);
  }
  return `\n\n${sections.join('\n\n')}`;
}

export function buildWorkerPrompt(input: WorkerPromptInput): string {
  const { request, context, workspace, resultPath } = input;
  const project = context.project;
  const addedScenarios = context.scenarios.slice(0, 12).map((scenario) => ({
    id: scenario.id,
    title: scenario.title,
    description: scenario.description,
    mode: scenario.mode,
    surface: scenario.surface,
    contract: scenario.contract,
  }));
  const links = context.testLinks.slice(0, 40);
  const retrySection = retryFeedbackSection(request, context);

  return `You are an E2E test engineer working only inside the dedicated E2E test repository workspace.
You are running autonomously inside the manager container with normal Pi tools enabled. Work directly in the current directory (${workspace.workspacePath}) on branch ${workspace.branch}.

${NO_APP_SOURCE_BOUNDARY}
${MANAGERIAL_TASK_GUIDANCE}
- Do not push to any remote; the manager creates a local commit after the run.

PROJECT
Name: ${project.name}
Description (current latest-only description; no old description history or versions exist):
${project.descriptionMd || '(no description recorded yet)'}

REQUEST
Request id: ${request.id}
Kind: ${request.kind}
Mode: ${request.mode || '(none)'}
Attempt: ${request.attempt} of ${request.maxAttempts}
Input JSON:
${JSON.stringify(request.input, null, 2)}

PROVIDED DOCUMENTATION (MCP docs input; authoritative for TDD when present)
${formatProvidedDocs(request.input)}

EXISTING SCENARIOS (from manager database, for reference)
${JSON.stringify(addedScenarios, null, 2)}

EXISTING SCENARIO TEST LINKS
${JSON.stringify(links, null, 2)}
${retrySection}

${jobInstructions(request)}

STRUCTURED RESULT
Write a single valid JSON document to this exact absolute path:
${resultPath}

Use this shared envelope (job-specific fields are described above):
${SHARED_RESULT_SHAPE}

Requirements for result.json:
- "summary" is required and must be a non-empty string.
- Use "scenarios" for plan_scenario output, "tests" for create_test/fix_tests links, and "description" for update_project_description.
- For scenario contracts use fields: preconditions, steps, actions, expected_result, expected_results; optional arrays sourceRefs, evidence, openQuestions.
- plan_scenario scenarios include mode "tdd" or "direct_testing" and surface "ui" or "api"; include "id" ONLY when updating an existing scenario requested via scenario_ids.
- Keep "notes" as an array of short strings (no credentials).
- The manager validates result.json with a strict schema; an invalid or missing file fails the job.

Finish by writing result.json, then respond with a brief summary of what you changed.`;
}
