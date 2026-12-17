import type { Config } from './config.js';
import {
  addEvent,
  addReview,
  addScenarioTest,
  createProject,
  createRequest,
  getFirstProject,
  makeId,
  nowIso,
  openDb,
  type Db,
} from './db.js';

function isoMinutesAgo(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

const DEMO_PROJECT_ID = 'prj_demo_notes';

const DEMO_DESCRIPTION = `# Demo Notes API

## Summary
A small notes API used to demonstrate the Remote AI Manager workflow.

## Goals
- Create, list, read and delete notes
- Reject invalid note titles with a clear validation error
- Keep test scenarios traceable to documentation and observed behavior

## Stack
- Node.js
- Express
- SQLite (in-memory for the demo fixture)

## Constraints
- Must reject empty or whitespace-only titles
- Must never return another tenant's note

## Test strategy
Run \`npx playwright test\` and require a passing run before delivery.

## Glossary
- **Note**: the primary resource managed by the demo API.
`;

const DEMO_DESCRIPTION_CONTENT = {
  summary: 'A small notes API used to demonstrate the Remote AI Manager workflow.',
  goals: ['Create, list, read and delete notes', 'Reject invalid note titles'],
  stack: ['Node.js', 'Express'],
  constraints: ['Must reject empty or whitespace-only titles', 'Must never return another tenant note'],
  testStrategy: 'Run `npx playwright test` and require a passing run before delivery.',
  glossary: [{ term: 'Note', definition: 'The primary resource managed by the demo API.' }],
};

// Public demo documentation copied into MCP input only; no application source is exposed.
const DEMO_DOCS = [
  {
    title: 'Demo Notes API README',
    source: 'README.md',
    content: `# Demo Notes API

## Project overview
A tiny in-memory Notes API used as the target project for the Remote AI Manager demo. It exposes a small HTTP API for creating, listing, reading and deleting notes, plus a health endpoint.

## Endpoints
- GET /health
- GET /notes
- POST /notes
- GET /notes/:id
- DELETE /notes/:id`,
  },
  {
    title: 'Notes API Contract',
    source: 'docs/API.md',
    content: `# Notes API Contract

## Create a note
POST /notes with { "title": "Buy milk", "body": "Optional body text" }.
Success response: 201 Created with generated id and created_at.

## Validation
title is required and must be a non-empty string after trimming. A missing, empty or whitespace-only title returns 422 Unprocessable Entity. Invalid JSON returns 400 Bad Request.

## List notes
GET /notes returns 200 OK with a JSON array of notes ordered newest first.

## Get a note
GET /notes/:id returns 200 OK when found or 404 Not Found with the standard error format.

## Delete a note
DELETE /notes/:id returns 204 No Content when deleted or 404 Not Found with the standard error format.`,
  },
];


export function seedDemo(db: Db, config: Config): boolean {
  const existing = getFirstProject(db);
  if (existing) return false;

  const now = nowIso();
  const tx = db.transaction(() => {
    createProject(db, {
      id: DEMO_PROJECT_ID,
      name: 'Demo Notes API',
      descriptionMd: DEMO_DESCRIPTION,
      descriptionContent: DEMO_DESCRIPTION_CONTENT,
      descriptionUpdatedAt: isoMinutesAgo(120),
      config: {
        defaultBranch: 'main',
        testCommand: config.testCommand,
        testTimeoutSeconds: config.testTimeoutSeconds,
        testEnvKeys: [],
      },
    });

    // Historical approved TDD planning request
    createRequest(db, {
      id: 'req_seed_plan_tdd',
      projectId: DEMO_PROJECT_ID,
      kind: 'plan_scenario',
      mode: 'tdd',
      status: 'approved',
      input: {
        request: 'Plan note creation and validation behavior',
        mode: 'tdd',
        docs: DEMO_DOCS,
      },
      result: {
        summary: 'Prepared 2 TDD contract scenarios from project documentation.',
        meta: { runner: 'pi', mode: 'tdd' },
      },
      review: {
        verdict: 'approved',
        summary: 'Scenario contracts are testable and cite available documentation.',
        findings: [],
      },
      attempt: 1,
      maxAttempts: config.maxAttempts,
      deliveryMode: 'local',
      deliveryStatus: 'not_applicable',
      deliveryTargetBranch: 'main',
      createdAt: isoMinutesAgo(90),
      startedAt: isoMinutesAgo(89),
      reviewStartedAt: isoMinutesAgo(89),
      finishedAt: isoMinutesAgo(88),
    });
    addEvent(db, 'req_seed_plan_tdd', 'worker_started', 'Attempt 1 of 3');
    addEvent(db, 'req_seed_plan_tdd', 'worker_completed', 'Prepared 2 TDD contract scenarios from project documentation.');
    addEvent(db, 'req_seed_plan_tdd', 'review_started', 'Architect is reviewing the job');
    addReview(db, 'req_seed_plan_tdd', 1, {
      verdict: 'approved',
      summary: 'Scenario contracts are testable and cite available documentation.',
      findings: [],
    });
    addEvent(db, 'req_seed_plan_tdd', 'approved', 'Prepared 2 TDD contract scenarios from project documentation.');

    // Historical approved create_test request
    createRequest(db, {
      id: 'req_seed_create_tests',
      projectId: DEMO_PROJECT_ID,
      kind: 'create_test',
      mode: null,
      status: 'approved',
      input: {
        scenario_ids: ['scn_seed_1', 'scn_seed_2', 'scn_seed_3'],
        instructions: 'Add tests for the documented note flows',
      },
      result: {
        summary: 'Added 3 tests linked to scenario coverage.',
        meta: { runner: 'pi' },
      },
      review: {
        verdict: 'approved',
        summary: 'Tests exercise the linked scenarios and pass.',
        findings: [],
      },
      attempt: 1,
      maxAttempts: config.maxAttempts,
      branch: 'ai/req_seed_create_tests',
      deliveryMode: 'local',
      deliveryStatus: 'not_applicable',
      deliveryTargetBranch: 'main',
      createdAt: isoMinutesAgo(60),
      startedAt: isoMinutesAgo(59),
      reviewStartedAt: isoMinutesAgo(58),
      finishedAt: isoMinutesAgo(57),
    });
    addEvent(db, 'req_seed_create_tests', 'worker_started', 'Attempt 1 of 3');
    addEvent(db, 'req_seed_create_tests', 'worker_completed', 'Added 3 tests linked to scenario coverage.');
    addEvent(db, 'req_seed_create_tests', 'review_started', 'Architect is reviewing the job');
    addReview(db, 'req_seed_create_tests', 1, {
      verdict: 'approved',
      summary: 'Tests exercise the linked scenarios and pass.',
      findings: [],
    });
    addEvent(db, 'req_seed_create_tests', 'approved', 'Added 3 tests linked to scenario coverage.');

    // Scenarios
    const scenarioRows: Array<{
      id: string;
      title: string;
      description: string;
      mode: 'tdd' | 'direct_testing';
      surface: 'ui' | 'api';
      contract: Record<string, unknown>;
      refs: string[];
      evidence: string[];
      open: string[];
      request: string;
    }> = [
      {
        id: 'scn_seed_1',
        title: 'Create a note returns 201 with a generated id',
        description: 'Documented contract for creating a valid note.',
        mode: 'tdd',
        surface: 'api',
        contract: {
          preconditions: ['API is running with a known test dataset'],
          steps: [
            'Open the Notes API',
            'Send POST /notes with a valid title and optional body',
            'Read the returned note id, title and timestamps',
          ],
          actions: ['POST /notes with a non-empty title'],
          expected_result: '201 Created — the note is persisted and returned with a generated id.',
          expected_results: ['201 response with the created note and a generated id'],
        },
        refs: ['docs/API.md#create-a-note', 'README.md#project-overview'],
        evidence: [],
        open: [],
        request: 'req_seed_plan_tdd',
      },
      {
        id: 'scn_seed_2',
        title: 'Empty note title is rejected with 422',
        description: 'Documented validation contract for note creation.',
        mode: 'tdd',
        surface: 'api',
        contract: {
          preconditions: ['API is running'],
          steps: [
            'Open the Notes API',
            'Send POST /notes with an empty or whitespace-only title',
            'Inspect the error response and list notes to confirm nothing was created',
          ],
          actions: ['POST /notes with an empty or whitespace-only title'],
          expected_result: '422 Unprocessable Entity with a validation error and no note persisted.',
          expected_results: ['422 response with a validation message'],
        },
        refs: ['docs/API.md#validation', 'docs/API.md#error-format'],
        evidence: [],
        open: [],
        request: 'req_seed_plan_tdd',
      },
      {
        id: 'scn_seed_3',
        title: 'Listing notes returns a JSON array',
        description: 'API behavior observed while investigating the running demo app.',
        mode: 'direct_testing',
        surface: 'api',
        contract: {
          preconditions: ['Demo app is running locally'],
          steps: [
            'Open the running demo app',
            'Send GET /notes',
            'Inspect the status code, content type and response array',
          ],
          actions: ['GET /notes'],
          expected_result: '200 OK with a JSON array of notes.',
          expected_results: ['200 response with a JSON array of notes'],
        },
        refs: ['observed-runtime-behavior'],
        evidence: ['direct-testing-evidence.md'],
        open: ['Confirm pagination expectations if the dataset grows'],
        request: 'req_seed_create_tests',
      },
      {
        id: 'scn_seed_4',
        title: 'Deleting an unknown note returns 404',
        description: 'Documented and observed error behavior for deleting a missing note.',
        mode: 'tdd',
        surface: 'api',
        contract: {
          preconditions: ['API is running and the note id does not exist'],
          steps: [
            'Open the Notes API',
            'Send DELETE /notes/unknown-id',
            'Inspect the status code and error body',
          ],
          actions: ['DELETE /notes/unknown-id'],
          expected_result: '404 Not Found with a not_found error and no server error.',
          expected_results: ['404 response'],
        },
        refs: ['docs/API.md#delete-a-note'],
        evidence: [],
        open: [],
        request: 'req_seed_plan_tdd',
      },
      {
        id: 'scn_seed_5',
        title: 'Notes are returned newest first',
        description: 'Contract scenario waiting for a covering test.',
        mode: 'tdd',
        surface: 'api',
        contract: {
          preconditions: ['At least two notes exist with different creation times'],
          steps: [
            'Create two notes with distinct timestamps',
            'Send GET /notes',
            'Inspect the order of the returned notes',
          ],
          actions: ['GET /notes'],
          expected_result: '200 OK with the most recently created note first.',
          expected_results: ['Most recently created note appears first'],
        },
        refs: ['docs/API.md#list-notes'],
        evidence: [],
        open: ['Confirm whether ordering is by created_at or insertion id'],
        request: 'req_seed_plan_tdd',
      },
      {
        id: 'scn_seed_6',
        title: 'Submit a note from the app form',
        description: 'UI flow observed while investigating the running demo app.',
        mode: 'direct_testing',
        surface: 'ui',
        contract: {
          preconditions: ['Demo app is running locally'],
          steps: [
            'Open the demo app in the browser',
            'Open the new note form',
            'Enter a title and press submit',
          ],
          expected_result: 'The new note appears in the notes list.',
        },
        refs: ['observed-runtime-behavior'],
        evidence: ['direct-testing-evidence.md'],
        open: [],
        request: 'req_seed_plan_tdd',
      },
    ];

    const insertScenario = db.prepare(
      `INSERT INTO scenarios
       (id, project_id, title, description, mode, surface, contract_json, source_refs_json, evidence_json,
        open_questions_json, source_request_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const s of scenarioRows) {
      insertScenario.run(
        s.id,
        DEMO_PROJECT_ID,
        s.title,
        s.description,
        s.mode,
        s.surface,
        JSON.stringify(s.contract),
        JSON.stringify(s.refs),
        JSON.stringify(s.evidence),
        JSON.stringify(s.open),
        s.request,
        isoMinutesAgo(80),
        isoMinutesAgo(80),
      );
    }

    // Link tests to scenarios
    const links = [
      { scenarioId: 'scn_seed_1', file: 'tests/notes.create.test.ts', name: 'creates a note' },
      { scenarioId: 'scn_seed_2', file: 'tests/notes.validation.test.ts', name: 'rejects an empty title' },
      { scenarioId: 'scn_seed_3', file: 'tests/notes.list.test.ts', name: 'lists notes as JSON' },
      { scenarioId: 'scn_seed_4', file: 'tests/notes.delete.test.ts', name: 'returns 404 for an unknown note' },
    ];
    for (const link of links) {
      addScenarioTest(db, link.scenarioId, link.file, link.name);
    }

    // Passing test run covers scenarios 1-3
    const passRunId = makeId('run');
    db.prepare(
      `INSERT INTO test_runs (id, project_id, request_id, command, status, exit_code, output, started_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      passRunId,
      DEMO_PROJECT_ID,
      'req_seed_create_tests',
      config.testCommand,
      'passed',
      0,
      'Running 3 tests using 1 worker\n✓ tests/notes.create.test.ts\n✓ tests/notes.validation.test.ts\n✓ tests/notes.list.test.ts',
      isoMinutesAgo(56),
      isoMinutesAgo(55),
    );
    const insertResult = db.prepare(
      `INSERT INTO test_results (test_run_id, scenario_id, test_file, test_name, status)
       VALUES (?, ?, ?, ?, ?)`,
    );
    insertResult.run(passRunId, 'scn_seed_1', links[0].file, links[0].name, 'passed');
    insertResult.run(passRunId, 'scn_seed_2', links[1].file, links[1].name, 'passed');
    insertResult.run(passRunId, 'scn_seed_3', links[2].file, links[2].name, 'passed');

    // Failing test run for scenario 4
    const failRunId = makeId('run');
    db.prepare(
      `INSERT INTO test_runs (id, project_id, request_id, command, status, exit_code, output, started_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      failRunId,
      DEMO_PROJECT_ID,
      null,
      config.testCommand,
      'failed',
      1,
      'Running 1 test using 1 worker\n✘ tests/notes.delete.test.ts\n  expected 404 for an unknown note, got 200',
      isoMinutesAgo(20),
      isoMinutesAgo(19),
    );
    insertResult.run(failRunId, 'scn_seed_4', links[3].file, links[3].name, 'failed');

    // Historical approved fix_tests request (kept for UI history; no work is queued on startup).
    createRequest(db, {
      id: 'req_seed_fix_tests',
      projectId: DEMO_PROJECT_ID,
      kind: 'fix_tests',
      mode: null,
      status: 'approved',
      input: {
        test_command: config.testCommand,
        failure_output: 'expected 404 for unknown note, got 200',
        scenario_ids: ['scn_seed_4'],
      },
      result: {
        summary: 'Recorded raw test output for the failing delete-note scenario.',
        meta: { runner: 'pi' },
      },
      review: {
        verdict: 'approved',
        summary: 'Historical seed review recorded for the fix_tests request.',
        findings: [],
      },
      attempt: 1,
      maxAttempts: config.maxAttempts,
      branch: 'ai/req_seed_fix_tests',
      deliveryMode: 'local',
      deliveryStatus: 'not_applicable',
      deliveryTargetBranch: 'main',
      createdAt: isoMinutesAgo(15),
      startedAt: isoMinutesAgo(14),
      reviewStartedAt: isoMinutesAgo(13),
      finishedAt: isoMinutesAgo(12),
    });
    addEvent(db, 'req_seed_fix_tests', 'request_created', 'Created by demo seed');
    addEvent(db, 'req_seed_fix_tests', 'worker_started', 'Attempt 1 of 3');
    addEvent(db, 'req_seed_fix_tests', 'worker_completed', 'Recorded raw test output for the failing delete-note scenario.');
    addEvent(db, 'req_seed_fix_tests', 'review_started', 'Architect is reviewing the job');
    addReview(db, 'req_seed_fix_tests', 1, {
      verdict: 'approved',
      summary: 'Historical seed review recorded for the fix_tests request.',
      findings: [],
    });
    addEvent(db, 'req_seed_fix_tests', 'approved', 'Recorded raw test output for the failing delete-note scenario.');
  });

  tx();
  return true;
}

export function seedDemoIfConfigured(db: Db, config: Config): boolean {
  if (!config.seedDemo) return false;
  return seedDemo(db, config);
}

// Allow `npm run seed` to initialize a database only.
if (import.meta.url === `file://${process.argv[1]}`) {
  const { loadConfig, loadEnvFile } = await import('./config.js');
  const { configureLoggerFromConfig, logger } = await import('./logger.js');
  loadEnvFile();
  const config = loadConfig();
  configureLoggerFromConfig(config);
  const db = openDb(config.dbPath);
  const seeded = seedDemoIfConfigured(db, config);
  logger.info(
    seeded ? 'Seeded demo data' : 'Database already contains a project; nothing seeded',
    { event: 'seed_completed', seeded },
  );
  db.close();
}
