import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  getEvents,
  getProject,
  getRequest,
  getScenario,
  getScenarioWithCoverage,
  listRequests,
  listScenarios,
  openDb,
} from '../src/db.js';
import { ResultValidationError, validateWorkerResult } from '../src/result.js';
import {
  authHeaders,
  connectMcp,
  createTestRuntime,
  resetFakePiEnv,
  runCleanups,
  startServer,
  waitFor,
} from './helpers.js';

function git(cwd: string, args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
  return (result.stdout || '').trim();
}

function captureFile(envDir: string, role: 'worker' | 'architect', sessionId: string): any {
  const file = path.join(envDir, `${role}-${sessionId}.json`);
  expect(fs.existsSync(file), `missing capture ${file}`).toBe(true);
  return JSON.parse(fs.readFileSync(file, 'utf8')) as any;
}

function scenarioDraft(overrides: Record<string, unknown> = {}) {
  return {
    title: 'Contract scenario',
    description: 'Testable scenario',
    mode: 'tdd',
    surface: 'api',
    contract: {
      preconditions: ['app running'],
      steps: ['do the thing'],
      expected_result: 'works',
    },
    sourceRefs: ['Docs'],
    evidence: [],
    openQuestions: [],
    ...overrides,
  };
}

function assertWorkerResultInvalid(
  requestInput: Record<string, unknown>,
  raw: unknown,
  pattern: RegExp,
  contextScenarios = [
    { id: 'scn_fixture_1' },
    { id: 'scn_fixture_2' },
  ],
): void {
  const request = {
    id: 'req_test',
    projectId: 'prj_test_app',
    kind: 'plan_scenario',
    mode: 'tdd',
    input: requestInput,
  } as any;
  const context = {
    project: { id: 'prj_test_app' } as any,
    scenarios: contextScenarios as any[],
    testLinks: [],
    reviews: [],
  };
  try {
    validateWorkerResult(request, raw, context);
    throw new Error('Expected ResultValidationError');
  } catch (error) {
    expect(error).toBeInstanceOf(ResultValidationError);
    expect((error as Error).message).toMatch(pattern);
  }
}

describe('Phase 4 planning modes and project context', () => {
  beforeEach(() => {
    resetFakePiEnv();
  });

  afterEach(async () => {
    resetFakePiEnv();
    await runCleanups();
  });

  it(
    'validates MCP docs objects and injects docs into TDD worker/architect prompts with citations',
    async () => {
      const { runtime, dir, config } = await createTestRuntime({
        workerEnabled: true,
        maxAttempts: 1,
      });
      const envDir = path.join(dir, 'env-captures');
      process.env.FAKE_PI_ENV_DIR = envDir;
      const base = await startServer(runtime);
      const { call } = await connectMcp(base);
      runtime.startWorker();

      const beforeRequests = listRequests(runtime.db).length;
      const invalidDocsCases: Array<Record<string, unknown>> = [
        { docs: ['README.md'] },
        { docs: [{ title: '', content: 'body' }] },
        { docs: [{ title: 'Title', content: '   ' }] },
        { docs: [{ title: 'Missing content' }] },
        { docs: [{ title: 'Title', content: 'body', source: '   ' }] },
      ];
      for (const invalid of invalidDocsCases) {
        let rejected = false;
        try {
          const response = await call('plan_scenario', {
            mode: 'tdd',
            request: 'Invalid docs should reject',
            ...invalid,
          });
          if (response?.error) rejected = true;
        } catch {
          rejected = true;
        }
        expect(rejected, JSON.stringify(invalid)).toBe(true);
      }
      expect(listRequests(runtime.db).length).toBe(beforeRequests);

      const docTitle = 'Unique Notes API Contract';
      const docSource = 'docs/API.md';
      const docContent =
        'POST /notes creates a note.\n## Validation\nEmpty titles return 422 with a validation error.';
      const submitted = await call('plan_scenario', {
        mode: 'tdd',
        request: 'Plan note creation and validation from provided docs',
        context: 'Use only the supplied public documentation',
        docs: [{ title: docTitle, source: docSource, content: docContent }],
        app_url: 'http://legacy-app-url-should-be-removed',
      });
      expect(submitted.request_id).toBeTruthy();
      const done = await call('wait_for_request', {
        request_id: submitted.request_id,
        timeout_seconds: 15,
      });
      expect(done.status).toBe('approved');

      const request = getRequest(runtime.db, submitted.request_id)!;
      expect(request.input.docs).toEqual([
        { title: docTitle, source: docSource, content: docContent },
      ]);
      expect((request.input as any).app_url).toBeUndefined();

      const workerCapture = captureFile(envDir, 'worker', submitted.request_id);
      const architectCapture = captureFile(
        envDir,
        'architect',
        `architect-${submitted.request_id}-attempt-1`,
      );
      for (const prompt of [workerCapture.prompt, architectCapture.prompt]) {
        expect(prompt).toContain(docTitle);
        expect(prompt).toContain(docSource);
        expect(prompt).toContain(docContent);
        expect(prompt).toContain('MCP docs');
        expect(prompt).not.toContain('app_url');
        expect(prompt).not.toContain('fixture-password');
        expect(prompt).not.toContain('fixture-token');
      }
      expect(workerCapture.prompt).toContain('authoritative source of expected behavior');
      expect(workerCapture.prompt).toContain('sourceRefs');
      expect(workerCapture.prompt).toContain('openQuestions');
      expect(workerCapture.prompt).toContain('latest-only');
      expect(workerCapture.prompt).toContain('Do not inspect application source code');

      expect(architectCapture.prompt).toContain('SourceRefs correspond to MCP docs');
      expect(architectCapture.prompt).toContain('latest-only');
      expect(architectCapture.prompt).toContain('sourceRefs');

      const created = listScenarios(runtime.db, 'prj_test_app').filter(
        (scenario) => scenario.sourceRequestId === submitted.request_id,
      );
      expect(created).toHaveLength(2);
      for (const scenario of created) {
        expect(scenario.mode).toBe('tdd');
        expect(['ui', 'api']).toContain(scenario.surface);
        expect(scenario.sourceRefs.some((ref) => ref.includes(docTitle))).toBe(true);
        expect(scenario.sourceRefs.some((ref) => ref.includes(docSource))).toBe(true);
      }
      expect(fs.readFileSync(path.join(config.artifactsDir, submitted.request_id, 'result.json'), 'utf8'))
        .toContain(docTitle);
    },
    30000,
  );

  it(
    'uses Playwright, all configured UI/API assets, allowed mutations and evidence for Direct_Testing',
    async () => {
      const { runtime, dir } = await createTestRuntime({
        workerEnabled: true,
        maxAttempts: 1,
      });
      const envDir = path.join(dir, 'env-captures');
      process.env.FAKE_PI_ENV_DIR = envDir;
      const base = await startServer(runtime);
      const { call } = await connectMcp(base);
      runtime.startWorker();

      const specificFlow = 'Apply a discount coupon to a note and then delete the note';
      const submitted = await call('plan_scenario', {
        mode: 'direct_testing',
        request: specificFlow,
        context: 'Focus on the requested mutation flow only',
      });
      const done = await call('wait_for_request', {
        request_id: submitted.request_id,
        timeout_seconds: 15,
      });
      expect(done.status).toBe('approved');

      const workerCapture = captureFile(envDir, 'worker', submitted.request_id);
      const architectCapture = captureFile(
        envDir,
        'architect',
        `architect-${submitted.request_id}-attempt-1`,
      );
      const workerPrompt = workerCapture.prompt as string;
      expect(workerPrompt).toContain('mode: direct_testing');
      expect(workerPrompt).toContain(specificFlow);
      expect(workerPrompt).toContain('Use Playwright');
      expect(workerPrompt).toContain('test_assets.yaml');
      expect(workerPrompt).toContain('all configured assets');
      expect(workerPrompt).toContain('"ui" and "api"');
      expect(workerPrompt).toContain('create, update and delete application data');
      expect(workerPrompt).toContain('configured test credentials');
      expect(workerPrompt).toContain('Never print');
      expect(workerPrompt).toContain('No application source code');
      expect(workerPrompt).toContain('MANAGERIAL TASK GUIDANCE');
      expect(workerPrompt).toContain('Callers act like managers');
      expect(workerPrompt).toContain('you must not require or ask them for those technical details');
      expect(workerPrompt).toContain('Do not modify tracked files');
      expect(workerPrompt).toContain('distinguish observed behavior from assumptions');
      expect(workerPrompt).not.toContain('fixture-password');
      expect(workerPrompt).not.toContain('fixture-token');
      expect(workerPrompt).not.toContain('fixture@example.com');

      const architectPrompt = architectCapture.prompt as string;
      expect(architectPrompt).toContain('direct_testing');
      expect(architectPrompt).toContain('Playwright');
      expect(architectPrompt).toContain('Mutation actions');
      expect(architectPrompt).toContain('test_assets.yaml');
      expect(architectPrompt).toContain('MANAGERIAL TASK GUIDANCE');
      expect(architectPrompt).toContain(specificFlow);
      expect(architectPrompt).not.toContain('fixture-password');
      expect(architectPrompt).not.toContain('fixture-token');

      const scenarios = listScenarios(runtime.db, 'prj_test_app').filter(
        (scenario) => scenario.sourceRequestId === submitted.request_id,
      );
      expect(scenarios.length).toBeGreaterThan(0);
      for (const scenario of scenarios) {
        expect(scenario.mode).toBe('direct_testing');
        expect(['ui', 'api']).toContain(scenario.surface);
        expect(scenario.evidence.length).toBeGreaterThan(0);
        expect(scenario.contract.steps?.length || 0).toBeGreaterThan(0);
        expect(scenario.contract.expected_result).toBeTruthy();
      }
      expect(new Set(scenarios.map((scenario) => scenario.surface))).toEqual(
        new Set(['ui', 'api']),
      );
    },
    30000,
  );

  it(
    'updates requested scenarios in place through worker + architect + apply with target validation',
    async () => {
      const { runtime, dir } = await createTestRuntime({
        workerEnabled: true,
        maxAttempts: 1,
      });
      const envDir = path.join(dir, 'env-captures');
      process.env.FAKE_PI_ENV_DIR = envDir;
      const base = await startServer(runtime);
      const { call } = await connectMcp(base);
      runtime.startWorker();

      const before = getScenario(runtime.db, 'scn_fixture_1')!;
      const beforeLinks = getScenarioWithCoverage(runtime.db, 'prj_test_app', 'scn_fixture_1')!
        .links.length;
      expect(beforeLinks).toBeGreaterThan(0);

      const unknown = await call('plan_scenario', {
        mode: 'tdd',
        request: 'Update unknown scenario',
        scenario_ids: ['scn_does_not_exist'],
      });
      expect(unknown.error.message).toContain('Unknown scenario id');
      expect(unknown.error.code).toBe('NOT_FOUND');
      const duplicateTargets = await call('plan_scenario', {
        mode: 'tdd',
        request: 'Duplicate target ids',
        scenario_ids: ['scn_fixture_1', 'scn_fixture_1'],
      });
      expect(duplicateTargets.error.message).toContain('duplicate');
      expect(duplicateTargets.error.code).toBe('VALIDATION_ERROR');

      const doc = {
        title: 'Updated Contract',
        source: 'docs/API.md',
        content: '# Updated Contract\nExisting behavior is refined.',
      };
      const submitted = await call('plan_scenario', {
        mode: 'tdd',
        request: 'Refine the existing scenario in place',
        scenario_ids: ['scn_fixture_1'],
        docs: [doc],
      });
      expect(submitted.request_id).toBeTruthy();
      const done = await call('wait_for_request', {
        request_id: submitted.request_id,
        timeout_seconds: 15,
      });
      expect(done.status).toBe('approved');

      const workerCapture = captureFile(envDir, 'worker', submitted.request_id);
      expect(workerCapture.prompt).toContain('scn_fixture_1');
      expect(workerCapture.prompt).toContain('Update ONLY these existing target scenario IDs');

      const after = getScenario(runtime.db, 'scn_fixture_1')!;
      expect(after.id).toBe('scn_fixture_1');
      expect(after.projectId).toBe(before.projectId);
      expect(after.createdAt).toBe(before.createdAt);
      expect(after.title).not.toBe(before.title);
      expect(after.description).not.toBe(before.description);
      expect(after.contract.expected_result).not.toBe(before.contract.expected_result);
      expect(after.mode).toBe('tdd');
      expect(after.sourceRequestId).toBe(submitted.request_id);
      expect(after.updatedAt >= before.updatedAt).toBe(true);
      expect(after.sourceRefs.some((ref) => ref.includes(doc.title))).toBe(true);
      expect(after.sourceRefs.some((ref) => ref.includes(doc.source))).toBe(true);

      const allScenarios = listScenarios(runtime.db, 'prj_test_app');
      expect(allScenarios).toHaveLength(6);
      expect(new Set(allScenarios.map((scenario) => scenario.id)).size).toBe(6);
      expect(
        allScenarios.filter((scenario) => scenario.sourceRequestId === submitted.request_id),
      ).toEqual([after]);
      expect(
        getScenarioWithCoverage(runtime.db, 'prj_test_app', 'scn_fixture_1')!.links,
      ).toHaveLength(beforeLinks);

      const applied = (getRequest(runtime.db, submitted.request_id)!.result as any).applied;
      expect(applied.updatedScenarioIds).toEqual(['scn_fixture_1']);
      expect(applied.createdScenarioIds).toEqual([]);
      expect(applied.scenarioIds).toEqual(['scn_fixture_1']);

      // Result validation rejects unknown/unrequested/missing/duplicate ids.
      const validScenario = scenarioDraft({ id: 'scn_fixture_1' });
      assertWorkerResultInvalid(
        { scenario_ids: ['scn_fixture_1'] },
        { summary: 'ok', scenarios: [scenarioDraft({ id: 'scn_fixture_2' })] },
        /not in the request's requested scenario_ids/,
      );
      assertWorkerResultInvalid(
        { scenario_ids: ['scn_fixture_1'] },
        { summary: 'ok', scenarios: [validScenario, validScenario] },
        /duplicate scenario id/,
      );
      assertWorkerResultInvalid(
        { scenario_ids: ['scn_fixture_1', 'scn_fixture_2'] },
        { summary: 'ok', scenarios: [validScenario] },
        /missing requested target scenario id: scn_fixture_2/,
      );
      assertWorkerResultInvalid(
        { scenario_ids: ['scn_fixture_1'] },
        { summary: 'ok', scenarios: [scenarioDraft()] },
        /missing an id when updating requested scenario_ids/,
      );
      assertWorkerResultInvalid(
        {},
        { summary: 'ok', scenarios: [scenarioDraft({ id: 'scn_fixture_1' })] },
        /only allowed when request scenario_ids/,
      );

      // Without scenario_ids, planning appends new scenarios and leaves scn_fixture_1 unchanged.
      const beforeAppend = getScenario(runtime.db, 'scn_fixture_1')!;
      const appended = await call('plan_scenario', {
        mode: 'tdd',
        request: 'Plan two brand new scenarios',
        docs: [doc],
      });
      const appendDone = await call('wait_for_request', {
        request_id: appended.request_id,
        timeout_seconds: 15,
      });
      expect(appendDone.status).toBe('approved');
      expect(listScenarios(runtime.db, 'prj_test_app')).toHaveLength(8);
      expect(getScenario(runtime.db, 'scn_fixture_1')).toEqual(beforeAppend);
      const newlyCreated = listScenarios(runtime.db, 'prj_test_app').filter(
        (scenario) => scenario.sourceRequestId === appended.request_id,
      );
      expect(newlyCreated).toHaveLength(2);
      expect(newlyCreated.every((scenario) => !scenario.id.startsWith('scn_seed_'))).toBe(true);
    },
    40000,
  );

  it(
    'delete_scenarios removes existing records and cascades scenario_tests without touching test repo files',
    async () => {
      const { runtime, config } = await createTestRuntime();
      const base = await startServer(runtime);
      const { call } = await connectMcp(base);

      const beforeRequests = listRequests(runtime.db).length;
      const beforeHead = git(config.testRepoPath, ['rev-parse', 'HEAD']);
      const beforeTree = git(config.testRepoPath, ['ls-tree', '-r', '--name-only', 'HEAD']);
      const beforeLinkCount = (
        runtime.db
          .prepare('SELECT COUNT(*) AS count FROM scenario_tests WHERE scenario_id = ?')
          .get('scn_fixture_1') as { count: number }
      ).count;
      expect(beforeLinkCount).toBeGreaterThan(0);

      const result = await call('delete_scenarios', {
        scenario_ids: ['scn_fixture_1', 'scn_missing'],
      });
      expect(result.deletedIds).toEqual(['scn_fixture_1']);
      expect(result.notFoundIds).toEqual(['scn_missing']);
      expect(getScenario(runtime.db, 'scn_fixture_1')).toBeNull();
      expect(getScenario(runtime.db, 'scn_fixture_2')).toBeTruthy();
      const afterLinkCount = (
        runtime.db
          .prepare('SELECT COUNT(*) AS count FROM scenario_tests WHERE scenario_id = ?')
          .get('scn_fixture_1') as { count: number }
      ).count;
      expect(afterLinkCount).toBe(0);
      expect(
        (runtime.db.prepare('SELECT COUNT(*) AS count FROM scenario_tests').get() as { count: number })
          .count,
      ).toBeGreaterThan(0);
      expect(listRequests(runtime.db).length).toBe(beforeRequests);
      expect(git(config.testRepoPath, ['rev-parse', 'HEAD'])).toBe(beforeHead);
      expect(git(config.testRepoPath, ['ls-tree', '-r', '--name-only', 'HEAD'])).toBe(beforeTree);

      const scenariosRes = await fetch(`${base}/api/scenarios`, { headers: authHeaders() });
      const body = (await scenariosRes.json()) as any;
      expect(body.scenarios.some((scenario: any) => scenario.id === 'scn_fixture_1')).toBe(false);
    },
    20000,
  );

  it(
    'keeps project description latest-only across API, database and repeated saves',
    async () => {
      const { runtime } = await createTestRuntime({
        workerEnabled: true,
        maxAttempts: 1,
      });
      const base = await startServer(runtime);
      const { call } = await connectMcp(base);
      runtime.startWorker();

      const tableExists = () =>
        runtime.db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'project_description_versions'",
          )
          .get();
      expect(tableExists()).toBeUndefined();

      const firstRaw = 'FIRST_RAW_DESCRIPTION_UNIQUE_ALPHA';
      const first = await call('update_project_description', { raw_input: firstRaw });
      const firstDone = await call('wait_for_request', {
        request_id: first.request_id,
        timeout_seconds: 15,
      });
      expect(firstDone.status).toBe('approved');
      const firstOverview = (await (await fetch(`${base}/api/overview`, { headers: authHeaders() })).json()) as any;
      expect(firstOverview.descriptionVersions).toBeUndefined();
      expect(firstOverview.project.descriptionMd).toContain(firstRaw);

      const secondRaw = 'SECOND_RAW_DESCRIPTION_UNIQUE_BETA';
      const second = await call('update_project_description', { raw_input: secondRaw });
      const secondDone = await call('wait_for_request', {
        request_id: second.request_id,
        timeout_seconds: 15,
      });
      expect(secondDone.status).toBe('approved');

      const overviewRes = await fetch(`${base}/api/overview`, { headers: authHeaders() });
      const overview = (await overviewRes.json()) as any;
      expect(overview.descriptionVersions).toBeUndefined();
      expect(overview.project.descriptionMd).toContain(secondRaw);
      expect(overview.project.descriptionMd).not.toContain(firstRaw);
      expect(overview.project.descriptionContent.summary).toBe(
        'Fake Pi structured description',
      );
      expect(overview.project.descriptionContent.rawInput).toBe(secondRaw);
      expect(overview.project.descriptionJson).toEqual(overview.project.descriptionContent);
      expect(overview.project.descriptionUpdatedAt).toBeTruthy();
      expect(JSON.stringify(overview.project)).not.toContain(firstRaw);
      expect(tableExists()).toBeUndefined();

      const project = getProject(runtime.db, 'prj_test_app')!;
      expect(project.descriptionMd).toContain(secondRaw);
      expect(project.descriptionContent.rawInput).toBe(secondRaw);
      expect(project.descriptionUpdatedAt).toBeTruthy();
      expect(
        (runtime.db.prepare('SELECT COUNT(*) AS count FROM projects').get() as { count: number })
          .count,
      ).toBe(1);

      const secondRequest = getRequest(runtime.db, second.request_id)!;
      const applied = (secondRequest.result as any).applied;
      expect(applied.descriptionUpdated).toBe(true);
      expect(applied.descriptionVersion).toBeUndefined();
      expect(
        getEvents(runtime.db, second.request_id).map((event) => event.type),
      ).toContain('approved');

      const overviewJson = JSON.stringify(overview);
      expect(overviewJson).not.toContain('fixture-password');
      expect(overviewJson).not.toContain('fixture-token');
    },
    30000,
  );

  it('migrates an old database by preserving the latest description and dropping version history', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ainella-migrate-'));
    const dbPath = path.join(dir, 'old.sqlite');
    const old = new Database(dbPath);
    old.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description_md TEXT NOT NULL DEFAULT '',
        config_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE project_description_versions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        raw_input TEXT NOT NULL,
        content_json TEXT NOT NULL,
        content_md TEXT NOT NULL,
        request_id TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(project_id, version)
      );
      INSERT INTO projects (id, name, description_md, config_json, created_at, updated_at)
      VALUES ('prj_old', 'Old Project', '# Old initial description', '{}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      INSERT INTO projects (id, name, description_md, config_json, created_at, updated_at)
      VALUES ('prj_nodesc', 'No Versions Project', '# Kept description', '{}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      INSERT INTO project_description_versions
        (id, project_id, version, raw_input, content_json, content_md, request_id, created_at)
      VALUES
        ('desc_1', 'prj_old', 1, 'first raw', '{"summary":"v1"}', '# Version 1', 'req_1', '2026-01-01T00:00:00.000Z'),
        ('desc_2', 'prj_old', 2, 'second raw', '{"summary":"v2 latest"}', '# Version 2 Latest', 'req_2', '2026-01-02T00:00:00.000Z');
      INSERT INTO project_description_versions
        (id, project_id, version, raw_input, content_json, content_md, request_id, created_at)
      VALUES
        ('desc_3', 'prj_old', 3, 'out-of-order older timestamp', '{"summary":"not latest by version"}', '# Version 3', 'req_3', '2026-01-03T00:00:00.000Z');
    `);
    old.close();

    const db = openDb(dbPath);
    const migrated = getProject(db, 'prj_old')!;
    // Highest version wins (version 3), content and timestamp are preserved as the current description.
    expect(migrated.descriptionMd).toBe('# Version 3');
    expect(migrated.descriptionContent).toEqual({ summary: 'not latest by version' });
    expect(migrated.descriptionJson).toEqual({ summary: 'not latest by version' });
    expect(migrated.descriptionUpdatedAt).toBe('2026-01-03T00:00:00.000Z');
    expect(migrated.descriptionMd).not.toContain('Version 1');
    expect(migrated.descriptionMd).not.toContain('Version 2');

    const noVersions = getProject(db, 'prj_nodesc')!;
    expect(noVersions.descriptionMd).toBe('# Kept description');
    expect(noVersions.descriptionContent).toEqual({});

    const versionTable = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'project_description_versions'",
      )
      .get();
    expect(versionTable).toBeUndefined();
    expect(() => db.prepare('SELECT * FROM project_description_versions').get()).toThrow();
    db.close();

    // Migration remains idempotent when reopening the migrated database.
    const reopened = openDb(dbPath);
    expect(getProject(reopened, 'prj_old')!.descriptionMd).toBe('# Version 3');
    expect(
      reopened
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'project_description_versions'",
        )
        .get(),
    ).toBeUndefined();
    reopened.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
