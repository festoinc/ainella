import fs from 'node:fs';
import path from 'node:path';
import type { Config } from '../src/config.js';
import {
  addEvent,
  addReview,
  addScenarioTest,
  createProject,
  createRequest,
  getFirstProject,
  makeId,
  type Db,
} from '../src/db.js';
import { getEffectiveAllowedHosts } from '../src/allowedHosts.js';
import { isHostAllowlisted } from '../src/security.js';
import { defaultTestAssets, parseTestAssetsYaml, serializeTestAssetsYaml } from '../src/testAssets.js';

export const FIXTURE_PROJECT_ID = 'prj_test_app';
export const FIXTURE_PROJECT_NAME = 'Test Application';
export const FIXTURE_ASSET_HOST = 'test-app';
export const FIXTURE_SCENARIO_IDS = [
  'scn_fixture_1',
  'scn_fixture_2',
  'scn_fixture_3',
  'scn_fixture_4',
  'scn_fixture_5',
  'scn_fixture_6',
] as const;

function isoMinutesAgo(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

const FIXTURE_DESCRIPTION = `# Test Application

## Summary
A small task application used to exercise the QA workflow.

## Goals
- Create, list, read and delete items
- Reject invalid item titles with a clear validation error
- Keep scenarios traceable to documentation and observed behavior

## Stack
- Node.js
- Express
- SQLite (in-memory for the test fixture)

## Constraints
- Must reject empty or whitespace-only titles
- Must never return another tenant item

## Test strategy
Run \`npx playwright test\` and require a passing run before delivery.

## Glossary
- **Item**: the primary resource managed by the test fixture.
`;

const FIXTURE_DESCRIPTION_CONTENT = {
  summary: 'A small task application used to exercise the QA workflow.',
  goals: ['Create, list, read and delete items', 'Reject invalid item titles'],
  stack: ['Node.js', 'Express'],
  constraints: ['Must reject empty or whitespace-only titles', 'Must never return another tenant item'],
  testStrategy: 'Run `npx playwright test` and require a passing run before delivery.',
  glossary: [{ term: 'Item', definition: 'The primary resource managed by the test fixture.' }],
};

const FIXTURE_DOCS = [
  {
    title: 'Test Application README',
    source: 'README.md',
    content: `# Test Application

## Project overview
A small in-memory task API used as the target project for QA workflow tests. It exposes a small HTTP API for creating, listing, reading and deleting items, plus a health endpoint.`,
  },
  {
    title: 'Task API Contract',
    source: 'docs/API.md',
    content: `# Task API Contract

## Create an item
POST /items with { "title": "Example item", "body": "Optional body text" }.

## Validation
title is required and must be a non-empty string after trimming.`,
  },
];

export function writeFixtureAssets(config: Config): void {
  const allowedHosts = getEffectiveAllowedHosts(config);
  const hasHost = isHostAllowlisted(FIXTURE_ASSET_HOST, allowedHosts);
  const assets = hasHost
    ? {
        version: 1 as const,
        assets: [
          {
            id: 'test-ui',
            label: 'Test Application UI',
            type: 'ui' as const,
            url: `http://${FIXTURE_ASSET_HOST}:3100`,
            credentials: { username: 'fixture@example.com', password: 'fixture-password' },
          },
          {
            id: 'test-api',
            label: 'Test Application API',
            type: 'api' as const,
            url: `http://${FIXTURE_ASSET_HOST}:3100`,
            credentials: { token: 'fixture-token' },
          },
        ],
      }
    : defaultTestAssets();
  const yaml = serializeTestAssetsYaml(assets, null);
  fs.mkdirSync(path.dirname(config.testAssetsPath), { recursive: true });
  fs.writeFileSync(config.testAssetsPath, yaml, 'utf8');
  const repoAssets = path.join(config.testRepoPath, 'test_assets.yaml');
  if (path.resolve(repoAssets) !== path.resolve(config.testAssetsPath)) {
    fs.mkdirSync(path.dirname(repoAssets), { recursive: true });
    fs.writeFileSync(repoAssets, yaml, 'utf8');
  }
  parseTestAssetsYaml(yaml, allowedHosts);
}

export function installTestFixture(db: Db, config: Config): void {
  const existing = getFirstProject(db);
  if (!existing) throw new Error('Expected bootstrapped project before installing test fixture');
  const tx = db.transaction(() => {
    db.exec('DELETE FROM artifacts');
    db.exec('DELETE FROM test_results');
    db.exec('DELETE FROM test_runs');
    db.exec('DELETE FROM reviews');
    db.exec('DELETE FROM request_events');
    db.exec('DELETE FROM requests');
    db.exec('DELETE FROM scenario_tests');
    db.exec('DELETE FROM scenarios');
    db.exec('DELETE FROM projects');

    createProject(db, {
      id: FIXTURE_PROJECT_ID,
      name: FIXTURE_PROJECT_NAME,
      descriptionMd: FIXTURE_DESCRIPTION,
      descriptionContent: FIXTURE_DESCRIPTION_CONTENT,
      descriptionUpdatedAt: isoMinutesAgo(120),
      config: {
        defaultBranch: 'main',
        testCommand: config.testCommand,
        testTimeoutSeconds: config.testTimeoutSeconds,
        testEnvKeys: [],
      },
    });

    createRequest(db, {
      id: 'req_fixture_plan',
      projectId: FIXTURE_PROJECT_ID,
      kind: 'plan_scenario',
      mode: 'tdd',
      status: 'approved',
      input: {
        request: 'Plan item creation and validation behavior',
        mode: 'tdd',
        docs: FIXTURE_DOCS,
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
    addEvent(db, 'req_fixture_plan', 'worker_started', 'Attempt 1 of 3');
    addEvent(db, 'req_fixture_plan', 'worker_completed', 'Prepared 2 TDD contract scenarios from project documentation.');
    addEvent(db, 'req_fixture_plan', 'review_started', 'Architect is reviewing the job');
    addReview(db, 'req_fixture_plan', 1, {
      verdict: 'approved',
      summary: 'Scenario contracts are testable and cite available documentation.',
      findings: [],
    });
    addEvent(db, 'req_fixture_plan', 'approved', 'Prepared 2 TDD contract scenarios from project documentation.');

    createRequest(db, {
      id: 'req_fixture_create_tests',
      projectId: FIXTURE_PROJECT_ID,
      kind: 'create_test',
      mode: null,
      status: 'approved',
      input: {
        scenario_ids: ['scn_fixture_1', 'scn_fixture_2', 'scn_fixture_3'],
        instructions: 'Add tests for the documented item flows',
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
      branch: 'ai/req_fixture_create_tests',
      deliveryMode: 'local',
      deliveryStatus: 'not_applicable',
      deliveryTargetBranch: 'main',
      createdAt: isoMinutesAgo(60),
      startedAt: isoMinutesAgo(59),
      reviewStartedAt: isoMinutesAgo(58),
      finishedAt: isoMinutesAgo(57),
    });
    addEvent(db, 'req_fixture_create_tests', 'worker_started', 'Attempt 1 of 3');
    addEvent(db, 'req_fixture_create_tests', 'worker_completed', 'Added 3 tests linked to scenario coverage.');
    addEvent(db, 'req_fixture_create_tests', 'review_started', 'Architect is reviewing the job');
    addReview(db, 'req_fixture_create_tests', 1, {
      verdict: 'approved',
      summary: 'Tests exercise the linked scenarios and pass.',
      findings: [],
    });
    addEvent(db, 'req_fixture_create_tests', 'approved', 'Added 3 tests linked to scenario coverage.');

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
        id: 'scn_fixture_1',
        title: 'Create an item returns 201 with a generated id',
        description: 'Documented contract for creating a valid item.',
        mode: 'tdd',
        surface: 'api',
        contract: {
          preconditions: ['API is running with a known test dataset'],
          steps: [
            'Open the task API',
            'Send POST /items with a valid title and optional body',
            'Read the returned item id, title and timestamps',
          ],
          actions: ['POST /items with a non-empty title'],
          expected_result: '201 Created — the item is persisted and returned with a generated id.',
          expected_results: ['201 response with the created item and a generated id'],
        },
        refs: ['docs/API.md#create-an-item', 'README.md#project-overview'],
        evidence: [],
        open: [],
        request: 'req_fixture_plan',
      },
      {
        id: 'scn_fixture_2',
        title: 'Empty item title is rejected with 422',
        description: 'Documented validation contract for item creation.',
        mode: 'tdd',
        surface: 'api',
        contract: {
          preconditions: ['API is running'],
          steps: [
            'Open the task API',
            'Send POST /items with an empty or whitespace-only title',
            'Inspect the error response and list items to confirm nothing was created',
          ],
          actions: ['POST /items with an empty or whitespace-only title'],
          expected_result: '422 Unprocessable Entity with a validation error and no item persisted.',
          expected_results: ['422 response with a validation message'],
        },
        refs: ['docs/API.md#validation'],
        evidence: [],
        open: [],
        request: 'req_fixture_plan',
      },
      {
        id: 'scn_fixture_3',
        title: 'Listing items returns a JSON array',
        description: 'API behavior observed while investigating the running test app.',
        mode: 'direct_testing',
        surface: 'api',
        contract: {
          preconditions: ['Test app is running locally'],
          steps: [
            'Open the running test app',
            'Send GET /items',
            'Inspect the status code, content type and response array',
          ],
          actions: ['GET /items'],
          expected_result: '200 OK with a JSON array of items.',
          expected_results: ['200 response with a JSON array of items'],
        },
        refs: ['observed-runtime-behavior'],
        evidence: ['direct-testing-evidence.md'],
        open: ['Confirm pagination expectations if the dataset grows'],
        request: 'req_fixture_create_tests',
      },
      {
        id: 'scn_fixture_4',
        title: 'Deleting an unknown item returns 404',
        description: 'Documented and observed error behavior for deleting a missing item.',
        mode: 'tdd',
        surface: 'api',
        contract: {
          preconditions: ['API is running and the item id does not exist'],
          steps: [
            'Open the task API',
            'Send DELETE /items/unknown-id',
            'Inspect the status code and error body',
          ],
          actions: ['DELETE /items/unknown-id'],
          expected_result: '404 Not Found with a not_found error and no server error.',
          expected_results: ['404 response'],
        },
        refs: ['docs/API.md#delete-an-item'],
        evidence: [],
        open: [],
        request: 'req_fixture_plan',
      },
      {
        id: 'scn_fixture_5',
        title: 'Items are returned newest first',
        description: 'Contract scenario waiting for a covering test.',
        mode: 'tdd',
        surface: 'api',
        contract: {
          preconditions: ['At least two items exist with different creation times'],
          steps: [
            'Create two items with distinct timestamps',
            'Send GET /items',
            'Inspect the order of the returned items',
          ],
          actions: ['GET /items'],
          expected_result: '200 OK with the most recently created item first.',
          expected_results: ['Most recently created item appears first'],
        },
        refs: ['docs/API.md#list-items'],
        evidence: [],
        open: ['Confirm whether ordering is by created_at or insertion id'],
        request: 'req_fixture_plan',
      },
      {
        id: 'scn_fixture_6',
        title: 'Submit an item from the app form',
        description: 'UI flow observed while investigating the running test app.',
        mode: 'direct_testing',
        surface: 'ui',
        contract: {
          preconditions: ['Test app is running locally'],
          steps: [
            'Open the test app in the browser',
            'Open the new item form',
            'Enter a title and press submit',
          ],
          expected_result: 'The new item appears in the items list.',
        },
        refs: ['observed-runtime-behavior'],
        evidence: ['direct-testing-evidence.md'],
        open: [],
        request: 'req_fixture_plan',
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
        FIXTURE_PROJECT_ID,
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

    const links = [
      { scenarioId: 'scn_fixture_1', file: 'tests/app.create.test.ts', name: 'creates an item' },
      { scenarioId: 'scn_fixture_2', file: 'tests/app.validation.test.ts', name: 'rejects an empty title' },
      { scenarioId: 'scn_fixture_3', file: 'tests/app.list.test.ts', name: 'lists items as JSON' },
      { scenarioId: 'scn_fixture_4', file: 'tests/app.delete.test.ts', name: 'returns 404 for an unknown item' },
    ];
    for (const link of links) {
      addScenarioTest(db, link.scenarioId, link.file, link.name);
    }

    const passRunId = makeId('run');
    db.prepare(
      `INSERT INTO test_runs (id, project_id, request_id, command, status, exit_code, output, started_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      passRunId,
      FIXTURE_PROJECT_ID,
      'req_fixture_create_tests',
      config.testCommand,
      'passed',
      0,
      'Running 3 tests using 1 worker\n✓ tests/app.create.test.ts\n✓ tests/app.validation.test.ts\n✓ tests/app.list.test.ts',
      isoMinutesAgo(56),
      isoMinutesAgo(55),
    );
    const insertResult = db.prepare(
      `INSERT INTO test_results (test_run_id, scenario_id, test_file, test_name, status)
       VALUES (?, ?, ?, ?, ?)`,
    );
    insertResult.run(passRunId, 'scn_fixture_1', links[0].file, links[0].name, 'passed');
    insertResult.run(passRunId, 'scn_fixture_2', links[1].file, links[1].name, 'passed');
    insertResult.run(passRunId, 'scn_fixture_3', links[2].file, links[2].name, 'passed');

    const failRunId = makeId('run');
    db.prepare(
      `INSERT INTO test_runs (id, project_id, request_id, command, status, exit_code, output, started_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      failRunId,
      FIXTURE_PROJECT_ID,
      null,
      config.testCommand,
      'failed',
      1,
      'Running 1 test using 1 worker\n✘ tests/app.delete.test.ts\n  expected 404 for an unknown item, got 200',
      isoMinutesAgo(20),
      isoMinutesAgo(19),
    );
    insertResult.run(failRunId, 'scn_fixture_4', links[3].file, links[3].name, 'failed');

    createRequest(db, {
      id: 'req_fixture_fix_tests',
      projectId: FIXTURE_PROJECT_ID,
      kind: 'fix_tests',
      mode: null,
      status: 'approved',
      input: {
        test_command: config.testCommand,
        failure_output: 'expected 404 for unknown item, got 200',
        scenario_ids: ['scn_fixture_4'],
      },
      result: {
        summary: 'Recorded raw test output for the failing delete-item scenario.',
        meta: { runner: 'pi' },
      },
      review: {
        verdict: 'approved',
        summary: 'Historical fixture review recorded for the fix_tests request.',
        findings: [],
      },
      attempt: 1,
      maxAttempts: config.maxAttempts,
      branch: 'ai/req_fixture_fix_tests',
      deliveryMode: 'local',
      deliveryStatus: 'not_applicable',
      deliveryTargetBranch: 'main',
      createdAt: isoMinutesAgo(15),
      startedAt: isoMinutesAgo(14),
      reviewStartedAt: isoMinutesAgo(13),
      finishedAt: isoMinutesAgo(12),
    });
    addEvent(db, 'req_fixture_fix_tests', 'request_created', 'Created by test fixture');
    addEvent(db, 'req_fixture_fix_tests', 'worker_started', 'Attempt 1 of 3');
    addEvent(db, 'req_fixture_fix_tests', 'worker_completed', 'Recorded raw test output for the failing delete-item scenario.');
    addEvent(db, 'req_fixture_fix_tests', 'review_started', 'Architect is reviewing the job');
    addReview(db, 'req_fixture_fix_tests', 1, {
      verdict: 'approved',
      summary: 'Historical fixture review recorded for the fix_tests request.',
      findings: [],
    });
    addEvent(db, 'req_fixture_fix_tests', 'approved', 'Recorded raw test output for the failing delete-item scenario.');
  });
  tx();
  writeFixtureAssets(config);
}
