import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  addEvent,
  createRequest,
  getArtifacts,
  getEvents,
  getRequest,
  getScenarioWithCoverage,
  getTestRuns,
} from '../src/db.js';
import { writeTestAssetsFileAtomic } from '../src/testAssets.js';
import {
  authHeaders,
  connectMcp,
  createTestRuntime,
  isProcessAlive,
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

function listFilesRecursive(root: string, skip: Set<string> = new Set(['node_modules', '.git', 'test-results'])): string[] {
  const out: string[] = [];
  const walk = (dir: string, prefix = '') => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (skip.has(entry.name)) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, rel);
      else out.push(rel);
    }
  };
  if (fs.existsSync(root)) walk(root);
  return out;
}

function queuePlan(runtime: any, maxAttempts = 2): string {
  const request = createRequest(runtime.db, {
    projectId: 'prj_test_app',
    kind: 'plan_scenario',
    mode: 'tdd',
    input: { request: 'Plan note behavior', mode: 'tdd' },
    maxAttempts,
  });
  addEvent(runtime.db, request.id, 'request_created', 'Created by test');
  runtime.worker.wake();
  return request.id;
}

describe('Phase 2 real Pi worker execution', () => {
  beforeEach(() => {
    resetFakePiEnv();
  });

  afterEach(async () => {
    resetFakePiEnv();
    await runCleanups();
  });

  it(
    'runs all four job kinds through Pi, records raw test output, and creates local commits',
    async () => {
      const { runtime, config } = await createTestRuntime({ workerEnabled: true, maxAttempts: 2 });
      const base = await startServer(runtime);
      const { call } = await connectMcp(base);
      runtime.startWorker();

      const plan = await call('plan_scenario', {
        mode: 'tdd',
        request: 'Plan note creation and validation',
      });
      expect(plan.status).toBe('queued');
      const planDone = await call('wait_for_request', {
        request_id: plan.request_id,
        timeout_seconds: 15,
      });
      expect(planDone.status).toBe('approved');

      const planRequest = getRequest(runtime.db, plan.request_id)!;
      const planReview = runtime.db
        .prepare('SELECT verdict, summary, findings_json FROM reviews WHERE request_id = ?')
        .get(plan.request_id) as { verdict: string; summary: string; findings_json: string };
      expect(planReview.verdict).toBe('approved');
      expect(planReview.summary).toContain('Architect reviewed plan_scenario');
      expect(planReview.summary).not.toContain('placeholder');
      expect(planReview.findings_json).not.toContain('placeholder');
      expect(planRequest.branch).toBe(`ai/${plan.request_id}`);
      expect(planRequest.workspacePath).toBe(path.join(config.workspaceRoot, plan.request_id));
      expect(planRequest.result?.meta).toMatchObject({
        runner: 'pi',
        provider: 'opencode-go',
        model: 'deepseek-v4.1-flash',
        branch: `ai/${plan.request_id}`,
      });

      const planEvents = getEvents(runtime.db, plan.request_id).map((event) => event.type);
      for (const type of [
        'workspace_prepared',
        'pi_started',
        'pi_finished',
        'result_validated',
        'test_command_started',
        'test_command_finished',
        'no_changes',
        'worker_completed',
        'approved',
      ]) {
        expect(planEvents).toContain(type);
      }
      const planWorkspace = path.join(config.workspaceRoot, plan.request_id);
      expect(fs.existsSync(path.join(planWorkspace, 'test_assets.yaml'))).toBe(true);
      expect(git(planWorkspace, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe(
        `ai/${plan.request_id}`,
      );
      expect(git(planWorkspace, ['ls-files', 'test_assets.yaml'])).toBe('');
      expect(git(config.testRepoPath, ['remote', '-v'])).toBe('');

      const planRuns = getTestRuns(runtime.db, 'prj_test_app', 50).filter(
        (run) => run.requestId === plan.request_id,
      );
      expect(planRuns).toHaveLength(1);
      expect(planRuns[0]).toMatchObject({
        command: config.testCommand,
        status: 'passed',
        exitCode: 0,
      });
      expect(planRuns[0].output).toContain('fake test suite passed');
      expect(planRuns[0].results).toEqual([]);

      const scenarios = await call('list_scenarios', { mode: 'tdd' });
      const created = scenarios.scenarios.filter(
        (scenario: any) => scenario.sourceRequestId === plan.request_id,
      );
      expect(created).toHaveLength(2);
      expect(created.every((scenario: any) => scenario.coverage === 'uncovered')).toBe(true);
      const targetId = created[0].id;

      // Update canonical test_assets.yaml; the next workspace must get the latest untracked copy.
      const updatedAssets = {
        version: 1,
        assets: [
          {
            id: 'updated-api',
            label: 'Updated API',
            type: 'api',
            url: 'http://test-app:3100/api',
            credentials: { token: 'updated-secret-token' },
          },
        ],
      };
      writeTestAssetsFileAtomic(config.testAssetsPath, updatedAssets, config.testAssetAllowedHosts);

      const create = await call('create_test', {
        scenario_ids: [targetId],
        instructions: 'Add a focused Playwright test',
      });
      const createDone = await call('wait_for_request', {
        request_id: create.request_id,
        timeout_seconds: 15,
      });
      expect(createDone.status).toBe('approved');

      const createRequestRow = getRequest(runtime.db, create.request_id)!;
      const createMeta = createRequestRow.result?.meta as any;
      expect(createMeta.commit.committed).toBe(true);
      expect(createMeta.commit.branch).toBe(`ai/${create.request_id}`);
      expect(createMeta.commit.sha).toMatch(/^[0-9a-f]{40}$/);
      expect(createRequestRow.commitSha).toBe(createMeta.commit.sha);
      const createWorkspace = path.join(config.workspaceRoot, create.request_id);
      expect(fs.readFileSync(path.join(createWorkspace, 'test_assets.yaml'), 'utf8')).toContain(
        'updated-api',
      );
      expect(git(createWorkspace, ['rev-parse', 'HEAD'])).toBe(createMeta.commit.sha);
      expect(git(createWorkspace, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe(
        `ai/${create.request_id}`,
      );
      expect(git(createWorkspace, ['log', '-1', '--format=%s'])).toContain(create.request_id);
      expect(git(createWorkspace, ['log', '-1', '--format=%s'])).toContain('create_test');
      const committedFiles = git(createWorkspace, ['ls-tree', '-r', '--name-only', 'HEAD']).split('\n');
      expect(committedFiles).toContain(`tests/generated-${create.request_id}.spec.ts`);
      expect(committedFiles).not.toContain('test_assets.yaml');
      expect(git(config.testRepoPath, ['remote', '-v'])).toBe('');

      const createEvents = getEvents(runtime.db, create.request_id).map((event) => event.type);
      expect(createEvents).toContain('local_commit_created');

      const covered = getScenarioWithCoverage(runtime.db, 'prj_test_app', targetId)!;
      expect(covered.links).toHaveLength(1);
      expect(covered.links[0].testFile).toBe(`tests/generated-${create.request_id}.spec.ts`);
      // Raw execution only in Phase 2: no per-test parsing, so linked coverage stays unknown.
      expect(covered.links[0].latestStatus).toBeNull();
      expect(covered.coverage).toBe('unknown');

      const fix = await call('fix_tests', {
        scenario_ids: ['scn_fixture_4'],
        failure_output: 'expected 404 got 200',
      });
      const fixDone = await call('wait_for_request', {
        request_id: fix.request_id,
        timeout_seconds: 15,
      });
      expect(fixDone.status).toBe('approved');
      const fixRequest = getRequest(runtime.db, fix.request_id)!;
      const fixMeta = fixRequest.result?.meta as any;
      expect(fixMeta.commit.committed).toBe(true);
      expect(fixMeta.commit.sha).toMatch(/^[0-9a-f]{40}$/);
      const fixWorkspace = path.join(config.workspaceRoot, fix.request_id);
      expect(git(fixWorkspace, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe(
        `ai/${fix.request_id}`,
      );
      expect(fs.existsSync(path.join(fixWorkspace, `tests/fixed-${fix.request_id}.spec.ts`))).toBe(
        true,
      );

      const desc = await call('update_project_description', {
        raw_input: 'My Notes App\n- manage notes\nBuilt with Node',
      });
      const descDone = await call('wait_for_request', {
        request_id: desc.request_id,
        timeout_seconds: 15,
      });
      expect(descDone.status).toBe('approved');
      const descRequest = getRequest(runtime.db, desc.request_id)!;
      const descMeta = descRequest.result?.meta as any;
      expect(descMeta.commit.committed).toBe(false);
      expect(getEvents(runtime.db, desc.request_id).map((event) => event.type)).toContain(
        'no_changes',
      );
      const overview = (await (await fetch(`${base}/api/overview`, { headers: authHeaders() })).json()) as any;
      expect(overview.descriptionVersions).toBeUndefined();
      expect(overview.project.descriptionContent.summary).toBe(
        'Fake Pi structured description',
      );
      expect(overview.project.descriptionMd).toContain('Fake Pi Project Description');

      for (const requestId of [plan.request_id, create.request_id, fix.request_id, desc.request_id]) {
        const artifacts = getArtifacts(runtime.db, { requestId });
        const kinds = artifacts.map((artifact) => artifact.kind);
        expect(kinds).toEqual(expect.arrayContaining(['pi_events', 'pi_stderr', 'result', 'test_output']));
        const dir = path.join(config.artifactsDir, requestId);
        expect(fs.existsSync(path.join(dir, 'result.json'))).toBe(true);
        expect(fs.existsSync(path.join(dir, 'pi-worker-events.jsonl'))).toBe(true);
        expect(fs.existsSync(path.join(dir, 'pi-worker-stderr.log'))).toBe(true);
      }
    },
    30000,
  );

  it(
    'maps the provider API key to Pi env and enforces the no-app-source prompt boundary',
    async () => {
      const { runtime, dir, config } = await createTestRuntime({
        workerEnabled: true,
        maxAttempts: 1,
        piProviderApiKey: 'sk-provider-secret-123456',
      });
      const envDir = path.join(dir, 'fake-env');
      process.env.FAKE_PI_MODE = 'env-capture';
      process.env.FAKE_PI_ENV_DIR = envDir;
      runtime.startWorker();

      const requestId = queuePlan(runtime, 1);
      await waitFor(
        () => getRequest(runtime.db, requestId)?.status === 'approved',
        8000,
        'env capture request approval',
      );

      const workerCapturePath = path.join(envDir, `worker-${requestId}.json`);
      const captured = JSON.parse(fs.readFileSync(workerCapturePath, 'utf8'));
      expect(captured.role).toBe('worker');
      expect(captured.providerArg).toBe('opencode-go');
      expect(captured.modelArg).toBe('deepseek-v4.1-flash');
      expect(captured.sessionDirArg).toBe(config.piSessionDir);
      expect(captured.sessionIdArg).toBe(requestId);
      expect(captured.requestId).toBe(requestId);
      expect(captured.opencodeApiKey).toBe('sk-provider-secret-123456');
      expect(captured.cwd).toBe(path.join(config.workspaceRoot, requestId));

      expect(captured.prompt).toContain('test_assets.yaml');
      expect(captured.prompt).toContain('There is NO application source code');
      expect(captured.prompt).toContain('Do NOT hardcode URLs');
      expect(captured.prompt).not.toContain('sk-provider-secret-123456');
      expect(captured.prompt).not.toContain('fixture-password');
      expect(captured.prompt).not.toContain('fixture-token');
      expect(captured.prompt).not.toContain('fixture@example.com');

      const workspace = path.join(config.workspaceRoot, requestId);
      expect(fs.existsSync(path.join(workspace, 'src'))).toBe(false);
      const files = listFilesRecursive(workspace);
      expect(files.some((file) => file.includes('test-app'))).toBe(false);
      expect(files.some((file) => file.endsWith('src/app.js'))).toBe(false);
      expect(files).toContain('test_assets.yaml');
      expect(files).toContain('playwright.config.ts');

      const request = getRequest(runtime.db, requestId)!;
      const eventLog = fs.readFileSync(
        path.join(config.artifactsDir, requestId, 'pi-worker-events.jsonl'),
        'utf8',
      );
      const stderrLog = fs.readFileSync(
        path.join(config.artifactsDir, requestId, 'pi-worker-stderr.log'),
        'utf8',
      );
      const resultJson = fs.readFileSync(
        path.join(config.artifactsDir, requestId, 'result.json'),
        'utf8',
      );
      const allPersisted = [
        JSON.stringify(request),
        JSON.stringify(getEvents(runtime.db, requestId)),
        eventLog,
        stderrLog,
        resultJson,
      ].join('\n');
      expect(allPersisted).not.toContain('sk-provider-secret-123456');
      expect(allPersisted).not.toContain('fixture-password');
      expect(allPersisted).not.toContain('fixture-token');
      expect(allPersisted).not.toContain('fixture@example.com');
    },
    20000,
  );

  it(
    'redacts credentials from logs and rejects credential leaks in result/test files',
    async () => {
      const { runtime, config } = await createTestRuntime({
        workerEnabled: true,
        maxAttempts: 1,
      });
      runtime.startWorker();

      process.env.FAKE_PI_MODE = 'stderr-secret';
      const okId = queuePlan(runtime, 1);
      await waitFor(
        () => getRequest(runtime.db, okId)?.status === 'approved',
        8000,
        'stderr redaction run',
      );
      const stderrLog = fs.readFileSync(
        path.join(config.artifactsDir, okId, 'pi-worker-stderr.log'),
        'utf8',
      );
      expect(stderrLog).toContain('[REDACTED]');
      expect(stderrLog).not.toContain('fixture@example.com');
      expect(stderrLog).not.toContain('fixture-password');
      expect(stderrLog).not.toContain('fixture-token');

      process.env.FAKE_PI_MODE = 'result-secret';
      const resultLeakId = queuePlan(runtime, 1);
      await waitFor(
        () => getRequest(runtime.db, resultLeakId)?.status === 'failed',
        8000,
        'result secret failure',
      );
      expect(getRequest(runtime.db, resultLeakId)!.error).toContain(
        'must not be written to result.json',
      );

      process.env.FAKE_PI_MODE = 'test-file-secret';
      const fileLeakId = queuePlan(runtime, 1);
      await waitFor(
        () => getRequest(runtime.db, fileLeakId)?.status === 'failed',
        8000,
        'test file secret failure',
      );
      expect(getRequest(runtime.db, fileLeakId)!.error).toContain('must not be written to test files');
    },
    25000,
  );

  it(
    'detects Pi failures, missing/invalid results, and preserves logs',
    async () => {
      const { runtime, config } = await createTestRuntime({
        workerEnabled: true,
        maxAttempts: 1,
      });
      runtime.startWorker();
      const cases: Array<{ mode: string; pattern: RegExp }> = [
        { mode: 'missing-result', pattern: /Missing result\.json/ },
        { mode: 'invalid-result', pattern: /not valid JSON/ },
        { mode: 'schema-invalid', pattern: /failed validation/ },
        { mode: 'stop-error', pattern: /stopReason=error/ },
        { mode: 'aborted-settled', pattern: /agent_settled\.aborted=true/ },
        { mode: 'nonzero', pattern: /exited with code 7/ },
      ];
      for (const testCase of cases) {
        process.env.FAKE_PI_MODE = testCase.mode;
        const id = queuePlan(runtime, 1);
        await waitFor(
          () => {
            const status = getRequest(runtime.db, id)?.status;
            return status === 'failed' || status === 'approved';
          },
          8000,
          `failure case ${testCase.mode}`,
        );
        const request = getRequest(runtime.db, id)!;
        expect(request.status, testCase.mode).toBe('failed');
        expect(request.error, testCase.mode).toMatch(testCase.pattern);
        expect(request.attempt, testCase.mode).toBe(1);
        const dir = path.join(config.artifactsDir, id);
        expect(fs.existsSync(path.join(dir, 'pi-worker-events.jsonl'))).toBe(true);
        expect(fs.existsSync(path.join(dir, 'pi-worker-stderr.log'))).toBe(true);
        if (testCase.mode === 'stop-error') {
          expect(fs.readFileSync(path.join(dir, 'pi-worker-stderr.log'), 'utf8')).toContain(
            'fake pi assistant error',
          );
          expect(getEvents(runtime.db, id).map((event) => event.type)).toContain('pi_error');
        }
        if (testCase.mode === 'missing-result' || testCase.mode === 'invalid-result') {
          expect(getEvents(runtime.db, id).map((event) => event.type)).toContain('result_invalid');
        }
      }

      // Invalid JSONL lines are captured/counted without breaking a valid result.
      process.env.FAKE_PI_MODE = 'invalid-line';
      const invalidLineId = queuePlan(runtime, 1);
      await waitFor(
        () => getRequest(runtime.db, invalidLineId)?.status === 'approved',
        8000,
        'invalid jsonl line tolerance',
      );
      const invalidLineRequest = getRequest(runtime.db, invalidLineId)!;
      expect((invalidLineRequest.result?.meta as any).pi.invalidJsonLines).toBe(1);
      const log = fs.readFileSync(
        path.join(config.artifactsDir, invalidLineId, 'pi-worker-events.jsonl'),
        'utf8',
      );
      expect(log).toContain('this is not json');
    },
    40000,
  );

  it(
    'consumes JSONL split on LF and preserves unicode line separators',
    async () => {
      const { runtime, config } = await createTestRuntime({
        workerEnabled: true,
        maxAttempts: 1,
      });
      process.env.FAKE_PI_MODE = 'unicode';
      runtime.startWorker();
      const id = queuePlan(runtime, 1);
      await waitFor(
        () => getRequest(runtime.db, id)?.status === 'approved',
        8000,
        'unicode request approval',
      );
      const request = getRequest(runtime.db, id)!;
      expect(request.result?.summary).toContain('\u2028');
      expect((request.result?.meta as any).pi.stopReason).toBe('stop');
      const eventLog = fs.readFileSync(
        path.join(config.artifactsDir, id, 'pi-worker-events.jsonl'),
        'utf8',
      );
      expect(eventLog).toContain('\u2028');
      const lines = eventLog.split('\n').filter(Boolean);
      expect(lines.length).toBeGreaterThanOrEqual(8);
      for (const line of lines) {
        expect(() => JSON.parse(line)).not.toThrow();
      }
    },
    20000,
  );

  it(
    'kills the Pi process group on timeout and marks the request failed',
    async () => {
      const { runtime, dir, config } = await createTestRuntime({
        workerEnabled: true,
        maxAttempts: 3,
        piWorkerTimeoutSeconds: 0.4,
      });
      const pidFile = path.join(dir, 'pids.json');
      process.env.FAKE_PI_MODE = 'hang';
      process.env.FAKE_PI_PID_FILE = pidFile;
      runtime.startWorker();
      const id = queuePlan(runtime, 3);
      await waitFor(() => getRequest(runtime.db, id)?.status === 'failed', 8000, 'timeout failure');

      const request = getRequest(runtime.db, id)!;
      expect(request.status).toBe('failed');
      expect(request.attempt).toBe(1);
      expect(request.error).toContain('timed out');
      expect(getEvents(runtime.db, id).map((event) => event.type)).toContain('pi_timed_out');
      const pids = JSON.parse(fs.readFileSync(pidFile, 'utf8')) as { pid: number; childPid: number };
      await waitFor(
        () => !isProcessAlive(pids.pid) && !isProcessAlive(pids.childPid),
        3000,
        'process group termination',
      );
      const workspace = path.join(config.workspaceRoot, id);
      expect(fs.existsSync(path.join(workspace, 'test_assets.yaml'))).toBe(true);
      expect(
        fs.existsSync(path.join(config.artifactsDir, id, 'pi-worker-events.jsonl')),
      ).toBe(true);
      expect(
        fs.existsSync(path.join(config.artifactsDir, id, 'pi-worker-stderr.log')),
      ).toBe(true);
    },
    20000,
  );

  it(
    'cancels a running request and kills the Pi process group',
    async () => {
      const { runtime, dir, config } = await createTestRuntime({
        workerEnabled: true,
        maxAttempts: 3,
      });
      const base = await startServer(runtime);
      const { call } = await connectMcp(base);
      const pidFile = path.join(dir, 'cancel-pids.json');
      process.env.FAKE_PI_MODE = 'hang';
      process.env.FAKE_PI_PID_FILE = pidFile;
      runtime.startWorker();

      const submitted = await call('plan_scenario', { mode: 'tdd', request: 'Cancel me' });
      await waitFor(() => fs.existsSync(pidFile), 5000, 'running Pi process');
      await waitFor(
        () => getRequest(runtime.db, submitted.request_id)?.status === 'running',
        3000,
        'request running',
      );
      const cancelled = await call('cancel_request', { request_id: submitted.request_id });
      expect(cancelled.cancelled).toBe(true);
      expect(cancelled.status).toBe('cancelled');

      const pids = JSON.parse(fs.readFileSync(pidFile, 'utf8')) as { pid: number; childPid: number };
      await waitFor(
        () => !isProcessAlive(pids.pid) && !isProcessAlive(pids.childPid),
        3000,
        'cancelled process group termination',
      );
      await new Promise((resolve) => setTimeout(resolve, 250));
      const request = getRequest(runtime.db, submitted.request_id)!;
      expect(request.status).toBe('cancelled');
      const eventTypes = getEvents(runtime.db, submitted.request_id).map((event) => event.type);
      expect(eventTypes).toContain('cancelled');
      expect(eventTypes).toContain('pi_cancelled');
      expect(
        fs.existsSync(path.join(config.artifactsDir, submitted.request_id, 'pi-worker-events.jsonl')),
      ).toBe(true);

      process.env.FAKE_PI_MODE = 'success';
      const next = await call('plan_scenario', { mode: 'tdd', request: 'Next job' });
      const done = await call('wait_for_request', {
        request_id: next.request_id,
        timeout_seconds: 15,
      });
      expect(done.status).toBe('approved');
    },
    25000,
  );

  it(
    'runs only one worker job at a time',
    async () => {
      const { runtime, dir } = await createTestRuntime({ workerEnabled: true, maxAttempts: 1 });
      const stateFile = path.join(dir, 'concurrency-state.json');
      process.env.FAKE_PI_MODE = 'concurrency-check';
      process.env.FAKE_PI_STATE_FILE = stateFile;
      runtime.startWorker();
      const first = queuePlan(runtime, 1);
      const second = queuePlan(runtime, 1);
      await waitFor(
        () =>
          getRequest(runtime.db, first)?.status === 'approved' &&
          getRequest(runtime.db, second)?.status === 'approved',
        15000,
        'both jobs complete',
      );
      const state = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as {
        active: number;
        maxActive: number;
        starts: Array<{ requestId: string }>;
      };
      expect(state.maxActive).toBe(1);
      expect(state.active).toBe(0);
      expect(state.starts).toHaveLength(4);
      expect(state.starts.filter((entry: any) => entry.role === 'worker')).toHaveLength(2);
      expect(state.starts.filter((entry: any) => entry.role === 'architect')).toHaveLength(2);
    },
    25000,
  );

  it(
    'stores raw failed test output and does not parse per-test results in Phase 2',
    async () => {
      const { runtime, config } = await createTestRuntime({
        workerEnabled: true,
        maxAttempts: 1,
        testCommand: `node -e "console.log('raw stdout line'); console.error('raw stderr line'); process.exit(2)"`,
      });
      process.env.FAKE_PI_MODE = 'success';
      runtime.startWorker();
      const request = createRequest(runtime.db, {
        projectId: 'prj_test_app',
        kind: 'create_test',
        input: { scenario_ids: ['scn_fixture_5'], test_command: config.testCommand },
        maxAttempts: 1,
      });
      addEvent(runtime.db, request.id, 'request_created', 'Created by test');
      runtime.worker.wake();
      await waitFor(
        () => getRequest(runtime.db, request.id)?.status === 'approved',
        10000,
        'failed test run approved',
      );
      const runs = getTestRuns(runtime.db, 'prj_test_app', 50).filter(
        (run) => run.requestId === request.id,
      );
      expect(runs).toHaveLength(1);
      expect(runs[0].status).toBe('failed');
      expect(runs[0].exitCode).toBe(2);
      expect(runs[0].output).toContain('raw stdout line');
      expect(runs[0].output).toContain('raw stderr line');
      expect(runs[0].stderr).toContain('raw stderr line');
      expect(runs[0].durationMs).toBeGreaterThanOrEqual(0);
      expect(runs[0].results).toEqual([]);

      const scenario = getScenarioWithCoverage(runtime.db, 'prj_test_app', 'scn_fixture_5')!;
      expect(scenario.links.some((link) => link.testFile === `tests/generated-${request.id}.spec.ts`)).toBe(
        true,
      );
      expect(scenario.links.every((link) => link.latestStatus === null)).toBe(true);
      expect(scenario.coverage).toBe('unknown');

      const result = getRequest(runtime.db, request.id)!.result as any;
      expect(result.meta.test).toMatchObject({ status: 'failed', exitCode: 2 });
      const artifacts = getArtifacts(runtime.db, { requestId: request.id });
      const outputArtifact = artifacts.find((artifact) => artifact.kind === 'test_output');
      expect(outputArtifact).toBeTruthy();
      expect(fs.readFileSync((outputArtifact as any).path, 'utf8')).toContain('raw stdout line');
    },
    20000,
  );

  it(
    'times out a long-running configured test command',
    async () => {
      const { runtime } = await createTestRuntime({
        workerEnabled: true,
        maxAttempts: 1,
        testTimeoutSeconds: 0.6,
        testCommand: `node -e "console.log('started'); setTimeout(() => {}, 5000)"`,
      });
      process.env.FAKE_PI_MODE = 'success';
      runtime.startWorker();
      const id = queuePlan(runtime, 1);
      await waitFor(
        () => getRequest(runtime.db, id)?.status === 'approved',
        10000,
        'test timeout run approved',
      );
      const runs = getTestRuns(runtime.db, 'prj_test_app', 50).filter(
        (run) => run.requestId === id,
      );
      expect(runs).toHaveLength(1);
      expect(runs[0].status).toBe('failed');
      expect(runs[0].exitCode).toBe(124);
      expect(runs[0].output).toContain('started');
      expect(runs[0].output).toContain('timed out');
      const finishedEvent = getEvents(runtime.db, id).find(
        (event) => event.type === 'test_command_finished',
      );
      expect((finishedEvent?.data as any).timedOut).toBe(true);
    },
    20000,
  );
});
