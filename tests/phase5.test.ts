import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  addEvent,
  applyWorkerOutput,
  createRequest,
  getArtifacts,
  getEvents,
  getRequest,
  getScenarioWithCoverage,
  getTestRuns,
  replaceScenarioTestLinks,
} from '../src/db.js';
import {
  PlaywrightReportParseError,
  mapPlaywrightStatus,
  normalizeTestFile,
  parsePlaywrightReport,
  parsePlaywrightReportText,
} from '../src/playwrightReport.js';
import {
  buildRestrictedTestEnv,
  isForbiddenTestEnvKey,
  parseTestEnvFileText,
  parseEnvKeyList,
} from '../src/testEnv.js';
import type { WorkerOutput } from '../src/types.js';
import {
  authHeaders,
  createTestRuntime,
  resetFakePiEnv,
  runCleanups,
  startServer,
  waitFor,
} from './helpers.js';

const FAKE_TEST_SCRIPT = path.resolve('tests/fake-test-command.mjs');

const TEST_ENV_KEYS_TO_CLEAN = [
  'TEST_API_KEY',
  'OTHER_TEST_VAR',
  'GLOBAL_TEST_VAR',
  'MISSING_TEST_KEY',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'UNRELATED_SECRET',
  'PLAYWRIGHT_JSON_OUTPUT_FILE',
];

let planCounter = 0;

function writeTestPlan(dir: string, plan: Record<string, unknown>): string {
  planCounter += 1;
  const planPath = path.join(dir, `phase5-test-plan-${planCounter}.json`);
  fs.writeFileSync(planPath, JSON.stringify(plan, null, 2), 'utf8');
  return planPath;
}

function fakeTestCommand(planPath: string, capturePath?: string): string {
  const args = [planPath, ...(capturePath ? [capturePath] : [])]
    .map((value) => `"${value}"`)
    .join(' ');
  return `${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_TEST_SCRIPT)} ${args}`;
}

function setProjectConfig(runtime: any, patch: Record<string, unknown>): void {
  const row = runtime.db
    .prepare('SELECT config_json FROM projects WHERE id = ?')
    .get('prj_test_app') as { config_json: string };
  const current = JSON.parse(row.config_json || '{}');
  const next = { ...current, ...patch };
  runtime.db
    .prepare('UPDATE projects SET config_json = ?, updated_at = ? WHERE id = ?')
    .run(JSON.stringify(next), new Date().toISOString(), 'prj_test_app');
}

function submitRequest(
  runtime: any,
  kind: string,
  input: Record<string, unknown>,
  maxAttempts = 1,
  extra: Record<string, unknown> = {},
): string {
  const request = createRequest(runtime.db, {
    projectId: 'prj_test_app',
    kind: kind as any,
    input,
    maxAttempts,
    ...extra,
  });
  addEvent(runtime.db, request.id, 'request_created', 'Created by phase5 test');
  runtime.worker.wake();
  return request.id;
}

function submitCreateTest(runtime: any, scenarioId: string, maxAttempts = 1, extraInput: Record<string, unknown> = {}): string {
  return submitRequest(
    runtime,
    'create_test',
    { scenario_ids: [scenarioId], instructions: 'Add focused coverage', ...extraInput },
    maxAttempts,
  );
}

function captureFile(envDir: string, role: 'worker' | 'architect', sessionId: string): any {
  const file = path.join(envDir, `${role}-${sessionId}.json`);
  expect(fs.existsSync(file), `missing capture ${file}`).toBe(true);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function listFilesWithContent(root: string): Array<{ file: string; content: string }> {
  const out: Array<{ file: string; content: string }> = [];
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        try {
          out.push({ file: full, content: fs.readFileSync(full, 'utf8') });
        } catch {
          // ignore binaries/unreadable files
        }
      }
    }
  };
  walk(root);
  return out;
}

let runClock = 0;
function nextRunTimes(): { startedAt: string; finishedAt: string } {
  runClock += 1;
  const base = Date.now() + runClock * 2000;
  return {
    startedAt: new Date(base).toISOString(),
    finishedAt: new Date(base + 500).toISOString(),
  };
}

function applyLinksAndResults(
  runtime: any,
  scenarioId: string,
  links: Array<{ testFile: string; testName: string }>,
  results: Array<{ testFile: string; testName: string; status: 'passed' | 'failed' | 'skipped' }>,
): void {
  const request = createRequest(runtime.db, {
    projectId: 'prj_test_app',
    kind: 'fix_tests',
    status: 'reviewing',
    input: { scenario_ids: [scenarioId] },
    maxAttempts: 1,
  });
  const { startedAt, finishedAt } = nextRunTimes();
  const output: WorkerOutput = {
    summary: 'Coverage test output',
    tests: links.map((link) => ({ scenarioId, ...link })),
    testRun: {
      command: 'fake-cov-command',
      status: results.some((result) => result.status === 'failed') ? 'failed' : 'passed',
      exitCode: results.some((result) => result.status === 'failed') ? 1 : 0,
      output: '',
      startedAt,
      finishedAt,
      results,
    },
  };
  applyWorkerOutput(runtime.db, request, output, runtime.config.artifactsDir);
}

describe('Phase 5 Playwright JSON report parser', () => {
  it('traverses nested suites, normalizes relative files, maps statuses and aggregates projects', () => {
    const report = {
      suites: [
        {
          title: 'root',
          file: 'tests/root.spec.ts',
          specs: [
            {
              title: 'passes',
              file: 'tests/root.spec.ts',
              tests: [{ status: 'expected', results: [{ status: 'passed' }] }],
            },
            {
              title: 'timed out',
              file: 'tests/root.spec.ts',
              tests: [
                {
                  status: 'unexpected',
                  results: [{ status: 'timedOut', error: { message: 'test timed out badly' } }],
                },
              ],
            },
          ],
          suites: [
            {
              title: 'nested',
              file: 'tests/nested\\sub.spec.ts',
              specs: [
                {
                  title: 'interrupted',
                  tests: [{ results: [{ status: 'interrupted' }] }],
                },
                {
                  title: 'flaky',
                  tests: [
                    { status: 'flaky', results: [{ status: 'failed' }, { status: 'passed' }] },
                  ],
                },
                {
                  title: 'skipped',
                  tests: [{ status: 'skipped', results: [{ status: 'skipped' }] }],
                },
                {
                  title: 'not run',
                  tests: [{ results: [{ status: 'notRun' }] }],
                },
              ],
            },
          ],
        },
        {
          title: 'absolute',
          file: '/workspace/tests/abs.spec.ts',
          specs: [
            {
              title: 'absolute file',
              file: '/workspace/tests/abs.spec.ts',
              tests: [{ results: [{ status: 'passed' }] }],
            },
            {
              title: 'windows file',
              file: 'tests\\win\\path.spec.ts',
              tests: [{ results: [{ status: 'passed' }] }],
            },
          ],
        },
        {
          title: 'duplicate project',
          file: 'tests/root.spec.ts',
          specs: [
            {
              title: 'passes',
              file: 'tests/root.spec.ts',
              tests: [{ status: 'unexpected', results: [{ status: 'failed' }] }],
            },
            {
              title: 'passes across projects with skipped',
              file: 'tests/root.spec.ts',
              tests: [
                { projectName: 'a', results: [{ status: 'passed' }] },
                { projectName: 'b', results: [{ status: 'skipped' }] },
              ],
            },
          ],
        },
      ],
      errors: [{ message: 'global report warning' }],
      stats: { duration: 1234 },
    };

    const parsed = parsePlaywrightReport(report, { workspacePath: '/workspace' });
    const byKey = new Map(
      parsed.results.map((result) => [`${result.testFile}::${result.testName}`, result.status]),
    );
    expect(byKey.get('tests/root.spec.ts::passes')).toBe('failed');
    expect(byKey.get('tests/root.spec.ts::timed out')).toBe('failed');
    expect(byKey.get('tests/nested/sub.spec.ts::interrupted')).toBe('failed');
    expect(byKey.get('tests/nested/sub.spec.ts::flaky')).toBe('failed');
    expect(byKey.get('tests/nested/sub.spec.ts::skipped')).toBe('skipped');
    expect(byKey.get('tests/nested/sub.spec.ts::not run')).toBe('skipped');
    expect(byKey.get('tests/abs.spec.ts::absolute file')).toBe('passed');
    expect(byKey.get('tests/win/path.spec.ts::windows file')).toBe('passed');
    expect(byKey.get('tests/root.spec.ts::passes across projects with skipped')).toBe('passed');
    expect(parsed.summary).toMatchObject({
      total: 9,
      passed: 3,
      failed: 4,
      skipped: 2,
      durationMs: 1234,
    });
    expect(parsed.errors).toEqual(
      expect.arrayContaining(['test timed out badly', 'global report warning']),
    );

    // Real Playwright reports store spec.file relative to config.rootDir (usually <workspace>/tests).
    const withRootDir = parsePlaywrightReport(
      {
        config: { rootDir: '/workspace/tests' },
        suites: [
          {
            title: 'foo.spec.ts',
            file: 'foo.spec.ts',
            specs: [
              {
                title: 'rootDir relative test',
                file: 'foo.spec.ts',
                tests: [{ status: 'expected', results: [{ status: 'passed' }] }],
              },
            ],
          },
        ],
      },
      { workspacePath: '/workspace' },
    );
    expect(withRootDir.results).toEqual([
      { testFile: 'tests/foo.spec.ts', testName: 'rootDir relative test', status: 'passed' },
    ]);
  });

  it('maps every supported Playwright status and ignores malformed entries safely', () => {
    expect(mapPlaywrightStatus('passed')).toBe('passed');
    expect(mapPlaywrightStatus('expected')).toBe('passed');
    expect(mapPlaywrightStatus('failed')).toBe('failed');
    expect(mapPlaywrightStatus('unexpected')).toBe('failed');
    expect(mapPlaywrightStatus('timedOut')).toBe('failed');
    expect(mapPlaywrightStatus('interrupted')).toBe('failed');
    expect(mapPlaywrightStatus('flaky')).toBe('failed');
    expect(mapPlaywrightStatus('skipped')).toBe('skipped');
    expect(mapPlaywrightStatus('notRun')).toBe('skipped');
    expect(mapPlaywrightStatus('mystery')).toBeNull();

    expect(normalizeTestFile('.\\tests\\a.spec.ts')).toBe('tests/a.spec.ts');
    expect(normalizeTestFile('/tmp/ws/tests/a.spec.ts', '/tmp/ws')).toBe('tests/a.spec.ts');

    const parsed = parsePlaywrightReport({
      suites: [
        null,
        'bad',
        {
          specs: [
            null,
            { title: '', file: 'tests/a.spec.ts', tests: [] },
            {
              title: 'good',
              file: 'tests/good.spec.ts',
              tests: [
                { status: 'expected', results: [{ status: 'passed' }] },
                null,
                { results: [{ status: 'unknown-status' }] },
              ],
            },
          ],
        },
      ],
    });
    expect(parsed.results).toEqual([
      { testFile: 'tests/good.spec.ts', testName: 'good', status: 'passed' },
    ]);

    expect(() => parsePlaywrightReport({})).toThrow(PlaywrightReportParseError);
    expect(() => parsePlaywrightReportText('{ not json')).toThrow(/not valid JSON/);
    expect(() => parsePlaywrightReportText('[]')).toThrow(/must be a JSON object/);
  });
});

describe('Phase 5 restricted test environment', () => {
  it('parses key lists and env files, merges project/global keys, and filters secrets', () => {
    expect(parseEnvKeyList('A, B,A, ,C')).toEqual(['A', 'B', 'C']);
    expect(parseTestEnvFileText('# comment\nexport A=one\nB="two words"\nC=\'three\'\n')).toEqual({
      A: 'one',
      B: 'two words',
      C: 'three',
    });
    expect(isForbiddenTestEnvKey('PI_PROVIDER_API_KEY', 'opencode-go')).toBe(true);
    expect(isForbiddenTestEnvKey('OPENCODE_API_KEY', 'opencode-go')).toBe(true);
    expect(isForbiddenTestEnvKey('MCP_AUTH_TOKEN', 'opencode-go')).toBe(true);
    expect(isForbiddenTestEnvKey('TEST_API_KEY', 'opencode-go')).toBe(false);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ainella-phase5-env-'));
    try {
      const envFile = path.join(dir, 'test.env');
      fs.writeFileSync(
        envFile,
        'OTHER_TEST_VAR=from-file-value\nGLOBAL_TEST_VAR=global-file-value\nTEST_API_KEY=file-should-not-win\n',
        'utf8',
      );
      const built = buildRestrictedTestEnv({
        projectTestEnvKeys: ['TEST_API_KEY', 'OTHER_TEST_VAR', 'MISSING_KEY'],
        globalTestEnvKeys: ['OTHER_TEST_VAR', 'GLOBAL_TEST_VAR', 'PI_PROVIDER_API_KEY'],
        testEnvFile: envFile,
        provider: 'opencode-go',
        sourceEnv: {
          PATH: '/usr/bin',
          HOME: '/home/test',
          TEST_API_KEY: 'process-value',
          PI_PROVIDER_API_KEY: 'provider-secret',
          OPENCODE_API_KEY: 'opencode-secret',
          MCP_AUTH_TOKEN: 'mcp-secret',
          UNRELATED_SECRET: 'unrelated-secret',
        },
        managerEnv: {
          PLAYWRIGHT_JSON_OUTPUT_FILE: '/tmp/report.json',
          TEST_ASSETS_PATH: '/tmp/test_assets.yaml',
        },
      });
      expect(built.env.PATH).toBe('/usr/bin');
      expect(built.env.HOME).toBe('/home/test');
      expect(built.env.TEST_API_KEY).toBe('process-value');
      expect(built.env.OTHER_TEST_VAR).toBe('from-file-value');
      expect(built.env.GLOBAL_TEST_VAR).toBe('global-file-value');
      expect(built.env.PLAYWRIGHT_JSON_OUTPUT_FILE).toBe('/tmp/report.json');
      expect(built.env.TEST_ASSETS_PATH).toBe('/tmp/test_assets.yaml');
      expect(built.env.PI_PROVIDER_API_KEY).toBeUndefined();
      expect(built.env.OPENCODE_API_KEY).toBeUndefined();
      expect(built.env.MCP_AUTH_TOKEN).toBeUndefined();
      expect(built.env.UNRELATED_SECRET).toBeUndefined();
      expect(built.configuredKeys).toEqual([
        'TEST_API_KEY',
        'OTHER_TEST_VAR',
        'GLOBAL_TEST_VAR',
      ]);
      expect(built.missingKeys).toEqual(['MISSING_KEY']);
      expect(built.forbiddenKeys).toEqual(['PI_PROVIDER_API_KEY']);
      expect(built.configuredValues).toEqual(
        expect.arrayContaining(['process-value', 'from-file-value', 'global-file-value']),
      );
      expect(built.envFileLoaded).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Phase 5 worker pipeline, validation and coverage', () => {
  beforeEach(() => {
    resetFakePiEnv();
  });

  afterEach(async () => {
    resetFakePiEnv();
    for (const key of TEST_ENV_KEYS_TO_CLEAN) delete process.env[key];
    for (const key of ['PI_PROVIDER_API_KEY', 'OPENCODE_API_KEY', 'MCP_AUTH_TOKEN']) {
      // Only delete values this test file may set; existing environment is intentionally not changed elsewhere.
      if (process.env[key] && process.env[key].startsWith('phase5-')) delete process.env[key];
    }
    await runCleanups();
  });

  it(
    'parses Playwright JSON into test_results, saves the report artifact and updates coverage/API',
    async () => {
      const { runtime, dir } = await createTestRuntime({ workerEnabled: true, maxAttempts: 1 });
      const planPath = writeTestPlan(dir, {
        report: 'workspace',
        stdout: 'manager playwright list output\n',
      });
      setProjectConfig(runtime, {
        testCommand: fakeTestCommand(planPath),
        testTimeoutSeconds: 10,
        testEnvKeys: [],
      });
      const base = await startServer(runtime);
      runtime.startWorker();
      const requestId = submitCreateTest(runtime, 'scn_fixture_5', 1);
      await waitFor(
        () => getRequest(runtime.db, requestId)?.status === 'approved',
        15000,
        'phase5 parsed report approval',
      );

      const runs = getTestRuns(runtime.db, 'prj_test_app', 50).filter(
        (run) => run.requestId === requestId,
      );
      expect(runs).toHaveLength(1);
      const run = runs[0];
      const generatedFile = `tests/generated-${requestId}.spec.ts`;
      expect(run.status).toBe('passed');
      expect(run.exitCode).toBe(0);
      expect(run.results.length).toBeGreaterThanOrEqual(2);
      expect(run.results).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            testFile: generatedFile,
            testName: 'fake generated coverage for scn_fixture_5',
            status: 'passed',
          }),
          expect.objectContaining({
            testFile: 'tests/test-assets.spec.ts',
            testName: 'test_assets.yaml is valid and loaded from the workspace',
            status: 'passed',
          }),
        ]),
      );

      const scenario = getScenarioWithCoverage(runtime.db, 'prj_test_app', 'scn_fixture_5')!;
      expect(scenario.links).toHaveLength(1);
      expect(scenario.links[0]).toMatchObject({
        testFile: generatedFile,
        testName: 'fake generated coverage for scn_fixture_5',
        latestStatus: 'passed',
      });
      expect(scenario.coverage).toBe('covered');

      const artifacts = getArtifacts(runtime.db, { requestId });
      const reportArtifact = artifacts.find((artifact) => artifact.kind === 'playwright_report');
      expect(reportArtifact).toBeTruthy();
      expect(reportArtifact!.path).toBe(
        path.join(runtime.config.artifactsDir, requestId, 'playwright-report-attempt-1.json'),
      );
      expect(fs.existsSync(reportArtifact!.path)).toBe(true);
      const rawReport = JSON.parse(fs.readFileSync(reportArtifact!.path, 'utf8'));
      expect(Array.isArray(rawReport.suites)).toBe(true);

      const request = getRequest(runtime.db, requestId)!;
      const testMeta = (request.result?.meta as any).test;
      expect(testMeta.reportParsed).toBe(true);
      expect(testMeta.reportSummary.total).toBe(run.results.length);
      expect(testMeta.reportError).toBeNull();
      const eventTypes = getEvents(runtime.db, requestId).map((event) => event.type);
      expect(eventTypes).toEqual(
        expect.arrayContaining(['test_report_parsed', 'test_command_started', 'test_command_finished']),
      );

      const apiRuns = (await (await fetch(`${base}/api/test-runs`, { headers: authHeaders() })).json()) as any;
      const apiRun = apiRuns.runs.find((item: any) => item.id === run.id);
      expect(apiRun.results).toHaveLength(run.results.length);
      expect(apiRun.results.some((item: any) => item.status === 'passed')).toBe(true);
      const detail = (await (await fetch(`${base}/api/requests/${requestId}`, { headers: authHeaders() })).json()) as any;
      expect(detail.artifacts.some((artifact: any) => artifact.kind === 'playwright_report')).toBe(
        true,
      );
    },
    30000,
  );

  it(
    'fails invalid links with parsed-title feedback, retries with that feedback, then applies the corrected link',
    async () => {
      const { runtime, dir } = await createTestRuntime({ workerEnabled: true, maxAttempts: 2 });
      const envDir = path.join(dir, 'captures');
      process.env.FAKE_PI_ENV_DIR = envDir;
      process.env.FAKE_PI_MODE = 'link-validation-retry';
      const planPath = writeTestPlan(dir, { report: 'workspace' });
      setProjectConfig(runtime, {
        testCommand: fakeTestCommand(planPath),
        testTimeoutSeconds: 10,
        testEnvKeys: [],
      });
      runtime.startWorker();
      const requestId = submitCreateTest(runtime, 'scn_fixture_5', 2);
      await waitFor(
        () => getRequest(runtime.db, requestId)?.status === 'approved',
        20000,
        'link validation retry approval',
      );

      const request = getRequest(runtime.db, requestId)!;
      expect(request.attempt).toBe(2);
      expect(request.status).toBe('approved');

      const events = getEvents(runtime.db, requestId);
      const invalidEvent = events.find((event) => event.type === 'test_links_invalid');
      expect(invalidEvent).toBeTruthy();
      expect(invalidEvent?.message).toContain('Invalid scenario-to-test link');
      expect(invalidEvent?.message).toContain('wrong title');
      expect(invalidEvent?.message).toContain('Available parsed test titles');
      expect(invalidEvent?.message).toContain('fake generated coverage for scn_fixture_5');
      const invalidData = invalidEvent?.data as any;
      expect(invalidData.invalidLinks[0].testName).toContain('wrong title');
      expect(
        invalidData.availableTests.some((item: string) =>
          item.includes('fake generated coverage for scn_fixture_5'),
        ),
      ).toBe(true);
      expect(events.map((event) => event.type)).toEqual(
        expect.arrayContaining(['worker_error', 'retry_scheduled']),
      );

      const worker1 = captureFile(envDir, 'worker', requestId);
      const worker2 = captureFile(envDir, 'worker', `${requestId}-attempt-2`);
      expect(worker1.prompt).toContain('COMPLETE desired link set');
      expect(worker2.prompt).toContain('PREVIOUS ATTEMPT VALIDATION ERRORS');
      expect(worker2.prompt).toContain('wrong title');
      expect(worker2.prompt).toContain('fake generated coverage for scn_fixture_5');
      expect(worker2.prompt).toContain('Available parsed test titles');

      const scenario = getScenarioWithCoverage(runtime.db, 'prj_test_app', 'scn_fixture_5')!;
      expect(scenario.links).toHaveLength(1);
      expect(scenario.links[0].testName).toBe('fake generated coverage for scn_fixture_5');
      expect(scenario.links[0].latestStatus).toBe('passed');
      expect(scenario.coverage).toBe('covered');
      const runs = getTestRuns(runtime.db, 'prj_test_app', 50).filter(
        (run) => run.requestId === requestId,
      );
      expect(runs).toHaveLength(1);
    },
    40000,
  );

  it(
    'exhausts invalid-link retries to failed without applying invalid links and preserves report artifacts',
    async () => {
      const { runtime, dir } = await createTestRuntime({ workerEnabled: true, maxAttempts: 2 });
      const envDir = path.join(dir, 'captures');
      process.env.FAKE_PI_ENV_DIR = envDir;
      process.env.FAKE_PI_MODE = 'link-validation-always';
      const planPath = writeTestPlan(dir, { report: 'workspace' });
      setProjectConfig(runtime, {
        testCommand: fakeTestCommand(planPath),
        testTimeoutSeconds: 10,
        testEnvKeys: [],
      });
      runtime.startWorker();
      const requestId = submitCreateTest(runtime, 'scn_fixture_5', 2);
      await waitFor(
        () => getRequest(runtime.db, requestId)?.status === 'failed',
        20000,
        'link validation exhaustion failure',
      );

      const request = getRequest(runtime.db, requestId)!;
      expect(request.status).toBe('failed');
      expect(request.attempt).toBe(2);
      expect(request.error).toContain('Invalid scenario-to-test link');
      expect(request.error).toContain('wrong title');
      expect(request.error).toContain('fake generated coverage for scn_fixture_5');

      const scenario = getScenarioWithCoverage(runtime.db, 'prj_test_app', 'scn_fixture_5')!;
      expect(scenario.links).toHaveLength(0);
      expect(scenario.coverage).toBe('uncovered');
      expect(
        getTestRuns(runtime.db, 'prj_test_app', 50).filter((run) => run.requestId === requestId),
      ).toHaveLength(0);

      const events = getEvents(runtime.db, requestId);
      expect(events.filter((event) => event.type === 'test_links_invalid')).toHaveLength(2);
      expect(events.map((event) => event.type)).toEqual(
        expect.arrayContaining(['worker_error', 'failed']),
      );
      const worker2 = captureFile(envDir, 'worker', `${requestId}-attempt-2`);
      expect(worker2.prompt).toContain('PREVIOUS ATTEMPT VALIDATION ERRORS');
      expect(worker2.prompt).toContain('fake generated coverage for scn_fixture_5');

      const artifacts = getArtifacts(runtime.db, { requestId });
      const reports = artifacts.filter((artifact) => artifact.kind === 'playwright_report');
      expect(reports.length).toBeGreaterThanOrEqual(1);
      for (const report of reports) {
        expect(fs.existsSync(report.path), report.path).toBe(true);
      }
      expect(
        fs.existsSync(path.join(runtime.config.artifactsDir, requestId, 'result.json')),
      ).toBe(true);
      expect(
        fs.existsSync(path.join(runtime.config.artifactsDir, requestId, 'test-output.log')),
      ).toBe(true);
    },
    40000,
  );

  it('replaces links only for mentioned scenarios, dedupes and recalculates coverage', async () => {
    const { runtime } = await createTestRuntime();
    const beforeScenario2 = getScenarioWithCoverage(runtime.db, 'prj_test_app', 'scn_fixture_2')!
      .links.map((link) => `${link.testFile}::${link.testName}`)
      .sort();
    const beforeScenario1 = getScenarioWithCoverage(runtime.db, 'prj_test_app', 'scn_fixture_1')!
      .links.map((link) => link.testFile);
    expect(beforeScenario1).toContain('tests/app.create.test.ts');

    const request = createRequest(runtime.db, {
      projectId: 'prj_test_app',
      kind: 'create_test',
      status: 'reviewing',
      input: { scenario_ids: ['scn_fixture_1'] },
      maxAttempts: 1,
    });
    const { startedAt, finishedAt } = nextRunTimes();
    const output: WorkerOutput = {
      summary: 'Replacement links',
      tests: [
        { scenarioId: 'scn_fixture_1', testFile: 'tests/replacement.spec.ts', testName: 'new replacement test' },
        { scenarioId: 'scn_fixture_1', testFile: 'tests/replacement.spec.ts', testName: 'new replacement test' },
        { scenarioId: 'scn_fixture_1', testFile: 'tests/replacement-two.spec.ts', testName: 'second replacement test' },
      ],
      testRun: {
        command: 'fake',
        status: 'passed',
        exitCode: 0,
        output: '',
        startedAt,
        finishedAt,
        results: [
          { testFile: 'tests/replacement.spec.ts', testName: 'new replacement test', status: 'passed' },
          { testFile: 'tests/replacement-two.spec.ts', testName: 'second replacement test', status: 'passed' },
        ],
      },
    };
    applyWorkerOutput(runtime.db, request, output, runtime.config.artifactsDir);

    const afterScenario1 = getScenarioWithCoverage(runtime.db, 'prj_test_app', 'scn_fixture_1')!;
    expect(
      afterScenario1.links.map((link) => `${link.testFile}::${link.testName}`).sort(),
    ).toEqual([
      'tests/replacement-two.spec.ts::second replacement test',
      'tests/replacement.spec.ts::new replacement test',
    ]);
    expect(afterScenario1.links.every((link) => link.latestStatus === 'passed')).toBe(true);
    expect(afterScenario1.coverage).toBe('covered');

    const afterScenario2 = getScenarioWithCoverage(runtime.db, 'prj_test_app', 'scn_fixture_2')!;
    expect(
      afterScenario2.links.map((link) => `${link.testFile}::${link.testName}`).sort(),
    ).toEqual(beforeScenario2);

    // Helper can also explicitly clear/replace links for a scenario.
    replaceScenarioTestLinks(runtime.db, 'scn_fixture_1', []);
    expect(getScenarioWithCoverage(runtime.db, 'prj_test_app', 'scn_fixture_1')!.coverage).toBe(
      'uncovered',
    );
  });

  it('implements exact coverage semantics including skipped, no result and latest-per-test wins', async () => {
    const { runtime } = await createTestRuntime();
    expect(getScenarioWithCoverage(runtime.db, 'prj_test_app', 'scn_fixture_6')!.coverage).toBe(
      'uncovered',
    );

    const links = [
      { testFile: 'tests/cov-a.spec.ts', testName: 'test A' },
      { testFile: 'tests/cov-b.spec.ts', testName: 'test B' },
    ];
    applyLinksAndResults(runtime, 'scn_fixture_5', links, [
      { ...links[0], status: 'passed' },
      { ...links[1], status: 'failed' },
    ]);
    let scenario = getScenarioWithCoverage(runtime.db, 'prj_test_app', 'scn_fixture_5')!;
    expect(scenario.links.map((link) => link.latestStatus)).toEqual(['passed', 'failed']);
    expect(scenario.coverage).toBe('failing');

    // Latest result per test file+name wins: B now passes, so all linked tests pass.
    applyLinksAndResults(runtime, 'scn_fixture_5', links, [
      { ...links[0], status: 'skipped' },
      { ...links[1], status: 'passed' },
    ]);
    scenario = getScenarioWithCoverage(runtime.db, 'prj_test_app', 'scn_fixture_5')!;
    expect(scenario.links.map((link) => link.latestStatus)).toEqual(['skipped', 'passed']);
    expect(scenario.coverage).toBe('unknown');

    // Newer passed result for A wins over older skipped, and B's latest passed remains -> covered.
    applyLinksAndResults(runtime, 'scn_fixture_5', links, [
      { ...links[0], status: 'passed' },
      { ...links[1], status: 'passed' },
    ]);
    scenario = getScenarioWithCoverage(runtime.db, 'prj_test_app', 'scn_fixture_5')!;
    expect(scenario.links.every((link) => link.latestStatus === 'passed')).toBe(true);
    expect(scenario.coverage).toBe('covered');

    // One linked test has no parsed result -> unknown.
    const linksWithNoResult = [
      ...links,
      { testFile: 'tests/not-run.spec.ts', testName: 'never executed' },
    ];
    applyLinksAndResults(runtime, 'scn_fixture_5', linksWithNoResult, [
      { ...links[0], status: 'passed' },
      { ...links[1], status: 'passed' },
    ]);
    scenario = getScenarioWithCoverage(runtime.db, 'prj_test_app', 'scn_fixture_5')!;
    expect(scenario.links.find((link) => link.testFile === 'tests/not-run.spec.ts')?.latestStatus).toBeNull();
    expect(scenario.coverage).toBe('unknown');

    // A newer failure (including a flaky/failed outcome parsed earlier) makes coverage failing.
    applyLinksAndResults(runtime, 'scn_fixture_5', links, [
      { ...links[0], status: 'passed' },
      { ...links[1], status: 'failed' },
    ]);
    scenario = getScenarioWithCoverage(runtime.db, 'prj_test_app', 'scn_fixture_5')!;
    expect(scenario.coverage).toBe('failing');
  });

  it(
    'passes only configured test env keys, supports TEST_ENV_FILE, filters provider/MCP secrets and redacts values',
    async () => {
      process.env.TEST_API_KEY = 'phase5-test-api-secret-123';
      process.env.PI_PROVIDER_API_KEY = 'phase5-provider-secret-123';
      process.env.OPENCODE_API_KEY = 'phase5-opencode-secret-123';
      process.env.MCP_AUTH_TOKEN = 'phase5-mcp-secret-123';
      process.env.ANTHROPIC_API_KEY = 'phase5-anthropic-secret-123';
      process.env.UNRELATED_SECRET = 'phase5-unrelated-secret-999';
      const { runtime, dir } = await createTestRuntime({
        workerEnabled: true,
        maxAttempts: 1,
        piProviderApiKey: 'phase5-provider-secret-123',
        testEnvKeys: ['OTHER_TEST_VAR', 'MCP_AUTH_TOKEN'],
      });
      const capturePath = path.join(dir, 'test-env-capture.json');
      const envFile = path.join(dir, 'test.env');
      fs.writeFileSync(
        envFile,
        'OTHER_TEST_VAR=phase5-from-file-secret-456\nTEST_API_KEY=phase5-file-should-lose\n',
        'utf8',
      );
      runtime.config.testEnvFile = envFile;
      const planPath = writeTestPlan(dir, {
        report: 'missing',
        stdoutEnvKeys: ['TEST_API_KEY', 'OTHER_TEST_VAR'],
        exitCode: 0,
      });
      setProjectConfig(runtime, {
        testCommand: fakeTestCommand(planPath, capturePath),
        testTimeoutSeconds: 10,
        testEnvKeys: ['TEST_API_KEY', 'MISSING_TEST_KEY'],
      });
      runtime.startWorker();
      const requestId = submitRequest(runtime, 'plan_scenario', {
        request: 'Env filtering test',
        mode: 'tdd',
      }, 1);
      await waitFor(
        () => getRequest(runtime.db, requestId)?.status === 'approved',
        15000,
        'test env run approval',
      );

      const captured = JSON.parse(fs.readFileSync(capturePath, 'utf8')) as {
        env: Record<string, string>;
      };
      expect(captured.env.TEST_API_KEY).toBe('phase5-test-api-secret-123');
      expect(captured.env.OTHER_TEST_VAR).toBe('phase5-from-file-secret-456');
      expect(captured.env.PLAYWRIGHT_JSON_OUTPUT_FILE).toContain(
        `playwright-report-attempt-1.json`,
      );
      expect(captured.env.TEST_ASSETS_PATH).toContain('test_assets.yaml');
      expect(captured.env.PI_PROVIDER_API_KEY).toBeUndefined();
      expect(captured.env.OPENCODE_API_KEY).toBeUndefined();
      expect(captured.env.MCP_AUTH_TOKEN).toBeUndefined();
      expect(captured.env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(captured.env.UNRELATED_SECRET).toBeUndefined();

      const events = getEvents(runtime.db, requestId);
      const missingEvent = events.find((event) => event.type === 'test_env_missing_keys');
      expect(missingEvent).toBeTruthy();
      expect(missingEvent?.message).toContain('MISSING_TEST_KEY');
      expect((missingEvent?.data as any).missingKeys).toEqual(['MISSING_TEST_KEY']);
      const forbiddenEvent = events.find((event) => event.type === 'test_env_forbidden_keys');
      expect(forbiddenEvent).toBeTruthy();
      expect(forbiddenEvent?.message).toContain('MCP_AUTH_TOKEN');
      expect(events.map((event) => event.type)).toContain('test_report_unavailable');

      const runs = getTestRuns(runtime.db, 'prj_test_app', 50).filter(
        (run) => run.requestId === requestId,
      );
      expect(runs).toHaveLength(1);
      expect(runs[0].results).toEqual([]);
      expect(runs[0].output).toContain('[REDACTED]');
      const secrets = [
        'phase5-test-api-secret-123',
        'phase5-from-file-secret-456',
        'phase5-provider-secret-123',
        'phase5-opencode-secret-123',
        'phase5-mcp-secret-123',
        'phase5-anthropic-secret-123',
        'phase5-unrelated-secret-999',
      ];
      const persisted = [
        JSON.stringify(getRequest(runtime.db, requestId)),
        JSON.stringify(getEvents(runtime.db, requestId)),
        JSON.stringify(getTestRuns(runtime.db, 'prj_test_app', 50)),
        JSON.stringify(getArtifacts(runtime.db, { requestId })),
        ...listFilesWithContent(path.join(runtime.config.artifactsDir, requestId)).map(
          (entry) => entry.content,
        ),
      ].join('\n');
      for (const secret of secrets) {
        expect(persisted).not.toContain(secret);
      }
    },
    30000,
  );

  it(
    'honors request/project/global test command precedence and project timeout precedence',
    async () => {
      const { runtime, dir } = await createTestRuntime({
        workerEnabled: true,
        maxAttempts: 1,
        testCommand: `node -e "console.log('global-command')"`,
        testTimeoutSeconds: 5,
      });
      setProjectConfig(runtime, {
        testCommand: `node -e "console.log('project-command')"`,
        testTimeoutSeconds: 0.6,
      });
      runtime.startWorker();

      const requestCommand = `node -e "console.log('request-command')"`;
      const overrideId = submitRequest(
        runtime,
        'plan_scenario',
        { request: 'Command override', mode: 'tdd', test_command: requestCommand },
        1,
      );
      await waitFor(
        () => getRequest(runtime.db, overrideId)?.status === 'approved',
        12000,
        'request command override',
      );
      const overrideRun = getTestRuns(runtime.db, 'prj_test_app', 50).find(
        (run) => run.requestId === overrideId,
      )!;
      expect(overrideRun.command).toBe(requestCommand);
      expect(overrideRun.output).toContain('request-command');
      expect(overrideRun.output).not.toContain('project-command');
      expect(overrideRun.output).not.toContain('global-command');

      const projectId = submitRequest(
        runtime,
        'plan_scenario',
        { request: 'Project command', mode: 'tdd' },
        1,
      );
      await waitFor(
        () => getRequest(runtime.db, projectId)?.status === 'approved',
        12000,
        'project command precedence',
      );
      const projectRun = getTestRuns(runtime.db, 'prj_test_app', 50).find(
        (run) => run.requestId === projectId,
      )!;
      expect(projectRun.command).toContain('project-command');
      expect(projectRun.output).toContain('project-command');
      expect(projectRun.output).not.toContain('global-command');

      const slowCommand = `node -e "console.log('slow-start'); setTimeout(() => {}, 5000)"`;
      const timeoutId = submitRequest(
        runtime,
        'plan_scenario',
        { request: 'Project timeout', mode: 'tdd', test_command: slowCommand },
        1,
      );
      await waitFor(
        () => getRequest(runtime.db, timeoutId)?.status === 'approved',
        12000,
        'project timeout run',
      );
      const timeoutRun = getTestRuns(runtime.db, 'prj_test_app', 50).find(
        (run) => run.requestId === timeoutId,
      )!;
      expect(timeoutRun.status).toBe('failed');
      expect(timeoutRun.exitCode).toBe(124);
      expect(timeoutRun.output).toContain('timed out after 0.6s');
    },
    30000,
  );

  it(
    'falls back to exit-code-level runs with empty results for missing and invalid reports without failing jobs',
    async () => {
      const { runtime, dir } = await createTestRuntime({ workerEnabled: true, maxAttempts: 1 });
      const missingPlan = writeTestPlan(dir, {
        report: 'missing',
        stdout: 'custom missing-report stdout\n',
        stderr: 'custom missing-report stderr\n',
        exitCode: 0,
      });
      const invalidPlan = writeTestPlan(dir, {
        report: 'invalid',
        stdout: 'invalid report stdout\n',
        exitCode: 2,
      });
      setProjectConfig(runtime, { testEnvKeys: [], testTimeoutSeconds: 10 });
      runtime.startWorker();

      const missingId = submitCreateTest(runtime, 'scn_fixture_5', 1, {
        test_command: fakeTestCommand(missingPlan),
      });
      await waitFor(
        () => getRequest(runtime.db, missingId)?.status === 'approved',
        12000,
        'missing report fallback approval',
      );
      const missingRequest = getRequest(runtime.db, missingId)!;
      expect(missingRequest.status).toBe('approved');
      const missingRun = getTestRuns(runtime.db, 'prj_test_app', 50).find(
        (run) => run.requestId === missingId,
      )!;
      expect(missingRun.status).toBe('passed');
      expect(missingRun.exitCode).toBe(0);
      expect(missingRun.results).toEqual([]);
      expect(missingRun.output).toContain('custom missing-report stdout');
      expect(missingRun.output).toContain('custom missing-report stderr');
      expect(getEvents(runtime.db, missingId).map((event) => event.type)).toContain(
        'test_report_unavailable',
      );
      expect(
        getArtifacts(runtime.db, { requestId: missingId }).some(
          (artifact) => artifact.kind === 'playwright_report',
        ),
      ).toBe(false);
      const scenarioAfterMissing = getScenarioWithCoverage(runtime.db, 'prj_test_app', 'scn_fixture_5')!;
      expect(scenarioAfterMissing.links).toHaveLength(1);
      expect(scenarioAfterMissing.links[0].latestStatus).toBeNull();
      expect(scenarioAfterMissing.coverage).toBe('unknown');

      const invalidId = submitCreateTest(runtime, 'scn_fixture_6', 1, {
        test_command: fakeTestCommand(invalidPlan),
      });
      await waitFor(
        () => getRequest(runtime.db, invalidId)?.status === 'approved',
        12000,
        'invalid report fallback approval',
      );
      const invalidRequest = getRequest(runtime.db, invalidId)!;
      expect(invalidRequest.status).toBe('approved');
      const invalidRun = getTestRuns(runtime.db, 'prj_test_app', 50).find(
        (run) => run.requestId === invalidId,
      )!;
      expect(invalidRun.status).toBe('failed');
      expect(invalidRun.exitCode).toBe(2);
      expect(invalidRun.results).toEqual([]);
      expect(invalidRun.output).toContain('invalid report stdout');
      const invalidEvents = getEvents(runtime.db, invalidId);
      expect(invalidEvents.map((event) => event.type)).toContain('test_report_invalid');
      const invalidArtifacts = getArtifacts(runtime.db, { requestId: invalidId });
      const invalidReport = invalidArtifacts.find(
        (artifact) => artifact.kind === 'playwright_report',
      );
      expect(invalidReport).toBeTruthy();
      expect(fs.existsSync(invalidReport!.path)).toBe(true);
    },
    30000,
  );

  it(
    'keeps manager test runs authoritative when the architect runs tests in its review workspace',
    async () => {
      const { runtime, dir } = await createTestRuntime({ workerEnabled: true, maxAttempts: 1 });
      const managerPlan = writeTestPlan(dir, { report: 'workspace', stdout: 'manager run\n' });
      setProjectConfig(runtime, {
        testCommand: fakeTestCommand(managerPlan),
        testTimeoutSeconds: 10,
        testEnvKeys: [],
      });
      const architectPlan = writeTestPlan(dir, {
        report: 'workspace',
        status: 'failed',
        exitCode: 1,
        stdout: 'architect failing test run\n',
      });
      const architectCommand = fakeTestCommand(architectPlan);
      const architectPlanFile = path.join(dir, 'phase5-architect-plan.json');
      fs.writeFileSync(
        architectPlanFile,
        JSON.stringify([
          {
            verdict: 'approved',
            summary: 'Approved after running review-workspace tests',
            runCommand: architectCommand,
          },
        ]),
        'utf8',
      );
      process.env.FAKE_PI_ARCHITECT_PLAN_FILE = architectPlanFile;
      process.env.FAKE_PI_ARCHITECT_STATE_FILE = path.join(dir, 'phase5-architect-state.json');
      const initialRunCount = (
        runtime.db.prepare('SELECT COUNT(*) AS count FROM test_runs').get() as { count: number }
      ).count;
      runtime.startWorker();
      const requestId = submitCreateTest(runtime, 'scn_fixture_5', 1);
      await waitFor(
        () => getRequest(runtime.db, requestId)?.status === 'approved',
        15000,
        'architect non-authority approval',
      );

      const request = getRequest(runtime.db, requestId)!;
      expect(request.status).toBe('approved');
      const runs = getTestRuns(runtime.db, 'prj_test_app', 50).filter(
        (run) => run.requestId === requestId,
      );
      expect(runs).toHaveLength(1);
      expect(runs[0].results.length).toBeGreaterThan(0);
      expect(runs[0].results.every((result) => result.status === 'passed')).toBe(true);
      const finalRunCount = (
        runtime.db.prepare('SELECT COUNT(*) AS count FROM test_runs').get() as { count: number }
      ).count;
      expect(finalRunCount).toBe(initialRunCount + 1);
      const scenario = getScenarioWithCoverage(runtime.db, 'prj_test_app', 'scn_fixture_5')!;
      expect(scenario.links).toHaveLength(1);
      expect(scenario.links[0].latestStatus).toBe('passed');
      expect(scenario.coverage).toBe('covered');
    },
    30000,
  );
});
