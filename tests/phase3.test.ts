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
  getReviews,
  getScenarioWithCoverage,
  getTestRuns,
} from '../src/db.js';
import {
  ReviewValidationError,
  validateReviewResult,
} from '../src/result.js';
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

let planCounter = 0;

function useArchitectActions(dir: string, actions: unknown[]): string {
  planCounter += 1;
  const planFile = path.join(dir, `architect-plan-${planCounter}.json`);
  fs.writeFileSync(planFile, JSON.stringify(actions, null, 2), 'utf8');
  process.env.FAKE_PI_ARCHITECT_PLAN_FILE = planFile;
  process.env.FAKE_PI_ARCHITECT_STATE_FILE = path.join(
    dir,
    `architect-plan-${planCounter}.state.json`,
  );
  return planFile;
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
          // ignore unreadable
        }
      }
    }
  };
  walk(root);
  return out;
}

function submitPlan(runtime: any, maxAttempts = 2): string {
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

function submitCreateTest(runtime: any, maxAttempts = 2, dir?: string): string {
  const request = createRequest(runtime.db, {
    projectId: 'prj_test_app',
    kind: 'create_test',
    input: { scenario_ids: ['scn_fixture_5'], instructions: 'Add a focused test' },
    maxAttempts,
  });
  addEvent(runtime.db, request.id, 'request_created', 'Created by test');
  if (dir && process.env.FAKE_PI_ARCHITECT_PLAN_FILE) {
    // Each request uses the same scripted plan file; state advances per architect call.
    void dir;
  }
  runtime.worker.wake();
  return request.id;
}

describe('Phase 3 real Pi architect review loop', () => {
  beforeEach(() => {
    resetFakePiEnv();
  });

  afterEach(async () => {
    resetFakePiEnv();
    await runCleanups();
  });

  it(
    'runs all four job kinds through a real fresh-session architect and isolated detached review workspaces',
    async () => {
      const { runtime, dir, config } = await createTestRuntime({
        workerEnabled: true,
        maxAttempts: 1,
        piProviderApiKey: 'sk-phase3-provider-secret',
      });
      const envDir = path.join(dir, 'env-captures');
      process.env.FAKE_PI_ENV_DIR = envDir;
      useArchitectActions(dir, [
        { verdict: 'approved', summary: 'Plan approved by real architect' },
        {
          verdict: 'approved',
          summary: 'Create test approved by real architect',
          mutateWorkspace: true,
          mutateCommit: true,
        },
        { verdict: 'approved', summary: 'Fix tests approved by real architect' },
        { verdict: 'approved', summary: 'Description approved by real architect' },
      ]);
      const base = await startServer(runtime);
      const { call } = await connectMcp(base);
      runtime.startWorker();

      const plan = await call('plan_scenario', {
        mode: 'tdd',
        request: 'Plan note creation and validation',
      });
      const planDone = await call('wait_for_request', {
        request_id: plan.request_id,
        timeout_seconds: 15,
      });
      expect(planDone.status).toBe('approved');

      const create = await call('create_test', {
        scenario_ids: ['scn_fixture_5'],
        instructions: 'Add a focused Playwright test',
      });
      const createDone = await call('wait_for_request', {
        request_id: create.request_id,
        timeout_seconds: 15,
      });
      expect(createDone.status).toBe('approved');

      const fix = await call('fix_tests', {
        scenario_ids: ['scn_fixture_4'],
        failure_output: 'expected 404 got 200',
      });
      const fixDone = await call('wait_for_request', {
        request_id: fix.request_id,
        timeout_seconds: 15,
      });
      expect(fixDone.status).toBe('approved');

      const desc = await call('update_project_description', {
        raw_input: 'My Notes App\n- manage notes\nBuilt with Node',
      });
      const descDone = await call('wait_for_request', {
        request_id: desc.request_id,
        timeout_seconds: 15,
      });
      expect(descDone.status).toBe('approved');

      for (const requestId of [
        plan.request_id,
        create.request_id,
        fix.request_id,
        desc.request_id,
      ]) {
        const request = getRequest(runtime.db, requestId)!;
        expect(request.status).toBe('approved');
        const reviews = getReviews(runtime.db, requestId);
        expect(reviews).toHaveLength(1);
        expect(reviews[0].verdict).toBe('approved');
        expect(reviews[0].summary).toContain('approved by real architect');
        expect(reviews[0].summary).not.toContain('placeholder');
        expect(JSON.stringify(reviews[0])).not.toContain('Phase 2');
        expect(reviews[0].raw).toMatchObject({ verdict: 'approved' });

        const architectCapture = captureFile(
          envDir,
          'architect',
          `architect-${requestId}-attempt-1`,
        );
        expect(architectCapture.role).toBe('architect');
        expect(architectCapture.sessionIdArg).toBe(`architect-${requestId}-attempt-1`);
        expect(architectCapture.providerArg).toBe('opencode-go');
        expect(architectCapture.modelArg).toBe('deepseek-v4.1-flash');
        expect(architectCapture.sessionDirArg).toBe(config.piSessionDir);
        expect(architectCapture.opencodeApiKey).toBe('sk-phase3-provider-secret');
        expect(architectCapture.piProviderApiKey).toBeUndefined();
        expect(architectCapture.reviewPath).toBe(
          path.join(config.artifactsDir, requestId, 'review-attempt-1.json'),
        );
        expect(architectCapture.testAssetsMode).toBe('600');
        expect(architectCapture.files).toContain('test_assets.yaml');
        expect(architectCapture.files).toContain('node_modules');
        expect(architectCapture.files).toContain('tests');
        expect(architectCapture.files).not.toContain('src');
        expect(architectCapture.files.some((f: string) => f.includes('test-app'))).toBe(false);
        expect(architectCapture.files.some((f: string) => f.endsWith('src/app.js'))).toBe(false);

        const expectedReviewCwd = path.join(
          config.reviewWorkspaceRoot,
          requestId,
          'attempt-1',
        );
        expect(architectCapture.cwd).toBe(expectedReviewCwd);
        expect(architectCapture.cwd).not.toBe(path.join(config.workspaceRoot, requestId));
        expect(architectCapture.branch).toBe('HEAD');
        expect(fs.existsSync(expectedReviewCwd)).toBe(false);

        expect(architectCapture.prompt).toContain(requestId);
        expect(architectCapture.prompt).toContain('review-attempt-1.json');
        expect(architectCapture.prompt).toContain('NO APPLICATION SOURCE CODE');
        expect(architectCapture.prompt).toContain('test_assets.yaml');
        expect(architectCapture.prompt).toContain('PREVIOUS REVIEW HISTORY');
        expect(architectCapture.prompt).not.toContain('sk-phase3-provider-secret');
        expect(architectCapture.prompt).not.toContain('fixture-password');
        expect(architectCapture.prompt).not.toContain('fixture-token');
        expect(architectCapture.prompt).not.toContain('fixture@example.com');

        const workerWorkspace = path.join(config.workspaceRoot, requestId);
        const workerHead = git(workerWorkspace, ['rev-parse', 'HEAD']);
        const branchHead = git(config.testRepoPath, ['rev-parse', `refs/heads/ai/${requestId}`]);
        expect(workerHead).toBe(branchHead);
        expect(git(workerWorkspace, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe(
          `ai/${requestId}`,
        );
        if (request.commitSha) {
          expect(workerHead).toBe(request.commitSha);
          expect(branchHead).toBe(request.commitSha);
        }
        expect(architectCapture.head).toBe(workerHead);
        expect(
          fs.existsSync(
            path.join(workerWorkspace, 'tests', `architect-mutation-${requestId}.txt`),
          ),
        ).toBe(false);
        const tree = git(workerWorkspace, ['ls-tree', '-r', '--name-only', 'HEAD']);
        expect(tree).not.toContain(`architect-mutation-${requestId}.txt`);

        const artifacts = getArtifacts(runtime.db, { requestId });
        const kinds = artifacts.map((artifact) => artifact.kind);
        expect(kinds).toEqual(
          expect.arrayContaining([
            'pi_events',
            'pi_stderr',
            'result',
            'test_output',
            'architect_events',
            'architect_stderr',
            'review_json',
          ]),
        );
        const reviewArtifact = artifacts.find((artifact) => artifact.kind === 'review_json')!;
        expect(reviewArtifact.path).toBe(
          path.join(config.artifactsDir, requestId, 'review-attempt-1.json'),
        );
        expect(fs.existsSync(reviewArtifact.path)).toBe(true);
      }
    },
    50000,
  );

  it(
    'auto-retries changes_requested with prior findings in the next worker prompt and applies output once',
    async () => {
      const { runtime, dir, config } = await createTestRuntime({
        workerEnabled: true,
        maxAttempts: 2,
      });
      const envDir = path.join(dir, 'env-captures');
      process.env.FAKE_PI_ENV_DIR = envDir;
      useArchitectActions(dir, [
        {
          verdict: 'changes_requested',
          summary: 'Attempt 1 needs stronger assertions',
          findings: [
            {
              severity: 'warning',
              file: 'tests/generated.spec.ts',
              message: 'Add an assertion for empty title rejection',
            },
            {
              severity: 'blocker',
              file: 'tests/empty.spec.ts',
              message: 'Cover missing validation branch',
            },
          ],
        },
        { verdict: 'approved', summary: 'Retry satisfies all findings' },
      ]);
      const base = await startServer(runtime);
      runtime.startWorker();
      const requestId = submitCreateTest(runtime, 2);
      await waitFor(
        () => getRequest(runtime.db, requestId)?.status === 'approved',
        15000,
        'retry approval',
      );

      const request = getRequest(runtime.db, requestId)!;
      expect(request.attempt).toBe(2);
      expect(request.status).toBe('approved');
      const reviews = getReviews(runtime.db, requestId);
      expect(reviews).toHaveLength(2);
      expect(reviews[0]).toMatchObject({
        attempt: 1,
        verdict: 'changes_requested',
        summary: 'Attempt 1 needs stronger assertions',
      });
      expect(reviews[0].findings).toHaveLength(2);
      expect(reviews[1]).toMatchObject({
        attempt: 2,
        verdict: 'approved',
        summary: 'Retry satisfies all findings',
      });

      const worker1 = captureFile(envDir, 'worker', requestId);
      const worker2 = captureFile(envDir, 'worker', `${requestId}-attempt-2`);
      const architect1 = captureFile(envDir, 'architect', `architect-${requestId}-attempt-1`);
      const architect2 = captureFile(envDir, 'architect', `architect-${requestId}-attempt-2`);
      expect(worker1.cwd).toBe(path.join(config.workspaceRoot, requestId));
      expect(worker2.cwd).toBe(path.join(config.workspaceRoot, requestId));
      expect(worker2.sessionIdArg).toBe(`${requestId}-attempt-2`);
      expect(worker2.prompt).toContain('PREVIOUS REVIEW FEEDBACK');
      expect(worker2.prompt).toContain('Attempt 1 needs stronger assertions');
      expect(worker2.prompt).toContain('Add an assertion for empty title rejection');
      expect(worker2.prompt).toContain('Cover missing validation branch');
      expect(worker2.prompt).toContain('Address every blocker and warning finding');
      expect(worker2.prompt).toContain(`ai/${requestId}`);
      expect(worker2.prompt).toContain('already contains changes and local commits');
      expect(architect1.cwd).toBe(path.join(config.reviewWorkspaceRoot, requestId, 'attempt-1'));
      expect(architect2.cwd).toBe(path.join(config.reviewWorkspaceRoot, requestId, 'attempt-2'));
      expect(architect2.prompt).toContain('Attempt 1 needs stronger assertions');
      expect(architect2.prompt).toContain('Add an assertion for empty title rejection');
      expect(architect2.prompt).toContain('Cover missing validation branch');

      const workspace = path.join(config.workspaceRoot, requestId);
      expect(git(workspace, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe(`ai/${requestId}`);
      expect(request.commitSha).toBeTruthy();
      expect(git(workspace, ['rev-parse', 'HEAD'])).toBe(request.commitSha);
      expect(git(config.testRepoPath, ['rev-parse', `refs/heads/ai/${requestId}`])).toBe(
        request.commitSha,
      );

      const runs = getTestRuns(runtime.db, 'prj_test_app', 50).filter(
        (run) => run.requestId === requestId,
      );
      expect(runs).toHaveLength(1);
      const scenario = getScenarioWithCoverage(runtime.db, 'prj_test_app', 'scn_fixture_5')!;
      expect(
        scenario.links.filter((link) => link.testFile === `tests/generated-${requestId}.spec.ts`),
      ).toHaveLength(1);

      const events = getEvents(runtime.db, requestId);
      const changesEvent = events.find((event) => event.type === 'changes_requested');
      expect(changesEvent).toBeTruthy();
      expect(changesEvent?.message).toContain('retry 2');
      expect((changesEvent?.data as any)?.findings).toHaveLength(2);
      expect(events.map((event) => event.type)).toContain('retry_scheduled');

      const artifacts = getArtifacts(runtime.db, { requestId });
      const reviewArtifacts = artifacts.filter((artifact) => artifact.kind === 'review_json');
      expect(reviewArtifacts.map((artifact) => path.basename(artifact.path)).sort()).toEqual([
        'review-attempt-1.json',
        'review-attempt-2.json',
      ]);
      expect(
        artifacts.filter((artifact) => artifact.kind === 'architect_events'),
      ).toHaveLength(2);
      for (const artifact of reviewArtifacts) {
        expect(fs.existsSync(artifact.path)).toBe(true);
      }

      const detail = (await (await fetch(`${base}/api/requests/${requestId}`, { headers: authHeaders() })).json()) as any;
      expect(detail.reviews).toHaveLength(2);
      expect(detail.reviews[0].raw).toMatchObject({ verdict: 'changes_requested' });
      expect(detail.reviews[1].raw).toMatchObject({ verdict: 'approved' });
      expect(
        detail.artifacts.some((artifact: any) => artifact.kind === 'architect_events'),
      ).toBe(true);
      expect(detail.artifacts.some((artifact: any) => artifact.kind === 'review_json')).toBe(
        true,
      );
      const sheetSource = fs.readFileSync(
        path.resolve('web/src/components/request-sheet.tsx'),
        'utf8',
      );
      expect(sheetSource).toContain('Raw review JSON');
      expect(sheetSource).toContain('review.raw');
    },
    30000,
  );

  it(
    'rejects the request without applying output when changes_requested exhausts max attempts',
    async () => {
      const { runtime, dir, config } = await createTestRuntime({
        workerEnabled: true,
        maxAttempts: 2,
      });
      const envDir = path.join(dir, 'env-captures');
      process.env.FAKE_PI_ENV_DIR = envDir;
      useArchitectActions(dir, [
        { verdict: 'changes_requested', summary: 'First pass incomplete' },
        { verdict: 'changes_requested', summary: 'Still incomplete after retry' },
      ]);
      const base = await startServer(runtime);
      runtime.startWorker();
      const requestId = submitCreateTest(runtime, 2);
      await waitFor(
        () => getRequest(runtime.db, requestId)?.status === 'rejected',
        15000,
        'exhausted rejection',
      );

      const request = getRequest(runtime.db, requestId)!;
      expect(request.status).toBe('rejected');
      expect(request.attempt).toBe(2);
      const reviews = getReviews(runtime.db, requestId);
      expect(reviews).toHaveLength(2);
      expect(reviews.every((review) => review.verdict === 'changes_requested')).toBe(true);
      expect(reviews[1].summary).toBe('Still incomplete after retry');

      expect(captureFile(envDir, 'worker', requestId)).toBeTruthy();
      expect(captureFile(envDir, 'worker', `${requestId}-attempt-2`)).toBeTruthy();
      expect(
        getTestRuns(runtime.db, 'prj_test_app', 50).filter(
          (run) => run.requestId === requestId,
        ),
      ).toHaveLength(0);
      const scenario = getScenarioWithCoverage(runtime.db, 'prj_test_app', 'scn_fixture_5')!;
      expect(
        scenario.links.some((link) => link.testFile === `tests/generated-${requestId}.spec.ts`),
      ).toBe(false);
      expect(request.result).toBeTruthy();
      expect((request.result as any).applied).toBeUndefined();
      expect(request.result?.summary).toContain('Created generated Playwright test');
      expect(request.commitSha).toBeTruthy();
      expect(
        git(config.testRepoPath, ['rev-parse', `refs/heads/ai/${requestId}`]),
      ).toBe(request.commitSha);

      const artifacts = getArtifacts(runtime.db, { requestId });
      expect(
        artifacts.filter((artifact) => artifact.kind === 'architect_events'),
      ).toHaveLength(2);
      expect(artifacts.filter((artifact) => artifact.kind === 'review_json')).toHaveLength(2);
      expect(artifacts.some((artifact) => artifact.kind === 'test_output')).toBe(true);
      for (const artifact of artifacts.filter((a) => a.kind === 'review_json')) {
        expect(fs.existsSync(artifact.path)).toBe(true);
      }
      const events = getEvents(runtime.db, requestId).map((event) => event.type);
      expect(events).toContain('changes_requested');
      expect(events).toContain('rejected');

      const detail = (await (await fetch(`${base}/api/requests/${requestId}`, { headers: authHeaders() })).json()) as any;
      expect(detail.reviews).toHaveLength(2);
      expect(detail.artifacts.some((artifact: any) => artifact.kind === 'review_json')).toBe(
        true,
      );
      expect(JSON.stringify(detail)).not.toContain('placeholder');
    },
    30000,
  );

  it(
    'stops immediately without retry when the architect explicitly rejects',
    async () => {
      const { runtime, dir } = await createTestRuntime({
        workerEnabled: true,
        maxAttempts: 3,
      });
      const envDir = path.join(dir, 'env-captures');
      process.env.FAKE_PI_ENV_DIR = envDir;
      useArchitectActions(dir, [
        {
          verdict: 'rejected',
          summary: 'Out of scope change',
          findings: [
            {
              severity: 'blocker',
              file: 'tests/generated.spec.ts',
              message: 'Worker changed something forbidden',
            },
          ],
        },
      ]);
      runtime.startWorker();
      const requestId = submitCreateTest(runtime, 3);
      await waitFor(
        () => getRequest(runtime.db, requestId)?.status === 'rejected',
        12000,
        'explicit rejection',
      );
      const request = getRequest(runtime.db, requestId)!;
      expect(request.attempt).toBe(1);
      expect(request.status).toBe('rejected');
      const reviews = getReviews(runtime.db, requestId);
      expect(reviews).toHaveLength(1);
      expect(reviews[0].verdict).toBe('rejected');
      expect(reviews[0].summary).toBe('Out of scope change');
      expect(fs.readdirSync(envDir).filter((name) => name.startsWith('worker-'))).toHaveLength(1);
      expect(
        getTestRuns(runtime.db, 'prj_test_app', 50).filter(
          (run) => run.requestId === requestId,
        ),
      ).toHaveLength(0);
      expect((request.result as any)?.applied).toBeUndefined();
      expect(request.commitSha).toBeTruthy();
      const events = getEvents(runtime.db, requestId).map((event) => event.type);
      expect(events).toContain('rejected');
      expect(events).not.toContain('changes_requested');
      const artifacts = getArtifacts(runtime.db, { requestId });
      expect(artifacts.some((artifact) => artifact.kind === 'review_json')).toBe(true);
      expect(artifacts.some((artifact) => artifact.kind === 'architect_events')).toBe(true);
      expect(artifacts.some((artifact) => artifact.kind === 'architect_stderr')).toBe(true);
    },
    25000,
  );

  it(
    'retries an invalid architect review process without rerunning the worker',
    async () => {
      const { runtime, dir, config } = await createTestRuntime({
        workerEnabled: true,
        maxAttempts: 2,
        architectProcessAttempts: 2,
      });
      const envDir = path.join(dir, 'env-captures');
      process.env.FAKE_PI_ENV_DIR = envDir;
      useArchitectActions(dir, [
        { mode: 'invalid-result' },
        { verdict: 'approved', summary: 'Approved after process retry' },
        { mode: 'nonzero' },
        { verdict: 'approved', summary: 'Approved after architect crash retry' },
      ]);
      runtime.startWorker();
      const requestId = submitPlan(runtime, 2);
      await waitFor(
        () => getRequest(runtime.db, requestId)?.status === 'approved',
        12000,
        'approved after architect process retry',
      );
      const request = getRequest(runtime.db, requestId)!;
      expect(request.attempt).toBe(1);
      const reviews = getReviews(runtime.db, requestId);
      expect(reviews).toHaveLength(1);
      expect(reviews[0].summary).toBe('Approved after process retry');
      expect(fs.readdirSync(envDir).filter((name) => name.startsWith('worker-'))).toHaveLength(1);
      const architectFiles = fs
        .readdirSync(envDir)
        .filter((name) => name.startsWith('architect-'))
        .sort();
      expect(architectFiles).toEqual([
        `architect-architect-${requestId}-attempt-1-p2.json`,
        `architect-architect-${requestId}-attempt-1.json`,
      ]);
      const capture2 = captureFile(envDir, 'architect', `architect-${requestId}-attempt-1-p2`);
      expect(capture2.sessionIdArg).toBe(`architect-${requestId}-attempt-1-p2`);
      const events = getEvents(runtime.db, requestId);
      const eventTypes = events.map((event) => event.type);
      expect(eventTypes.filter((type) => type === 'architect_started')).toHaveLength(2);
      expect(eventTypes).toContain('architect_retry');
      expect(eventTypes).toContain('review_invalid');
      expect(eventTypes).toContain('review_validated');
      const artifacts = getArtifacts(runtime.db, { requestId });
      const artifactNames = artifacts.map((artifact) => path.basename(artifact.path));
      expect(artifactNames).toContain('pi-architect-attempt-1-events.jsonl');
      expect(artifactNames).toContain('pi-architect-attempt-1-p2-events.jsonl');
      expect(artifactNames).toContain('pi-architect-attempt-1-stderr.log');
      expect(artifactNames).toContain('pi-architect-attempt-1-p2-stderr.log');
      expect(artifactNames).toContain('review-attempt-1-p1.json');
      expect(artifactNames).toContain('review-attempt-1.json');
      for (const artifact of artifacts) {
        if (artifact.kind === 'review_json' || artifact.kind === 'architect_events') {
          expect(fs.existsSync(artifact.path)).toBe(true);
        }
      }
      expect(fs.existsSync(path.join(config.reviewWorkspaceRoot, requestId, 'attempt-1'))).toBe(
        false,
      );

      const crashRequestId = submitPlan(runtime, 2);
      await waitFor(
        () => getRequest(runtime.db, crashRequestId)?.status === 'approved',
        12000,
        'approved after architect crash retry',
      );
      const crashRequest = getRequest(runtime.db, crashRequestId)!;
      expect(crashRequest.attempt).toBe(1);
      expect(getReviews(runtime.db, crashRequestId)[0].summary).toBe(
        'Approved after architect crash retry',
      );
      expect(
        fs.readdirSync(envDir).filter((name) => name.startsWith(`worker-${crashRequestId}`)),
      ).toHaveLength(1);
      expect(
        fs
          .readdirSync(envDir)
          .filter((name) => name.startsWith(`architect-architect-${crashRequestId}`)),
      ).toHaveLength(2);
      expect(
        getEvents(runtime.db, crashRequestId).map((event) => event.type),
      ).toContain('architect_error');
    },
    30000,
  );

  it(
    'marks the request failed after architect process attempts exhaust, preserving worker commit and artifacts',
    async () => {
      const { runtime, dir, config } = await createTestRuntime({
        workerEnabled: true,
        maxAttempts: 2,
        architectProcessAttempts: 2,
      });
      const envDir = path.join(dir, 'env-captures');
      process.env.FAKE_PI_ENV_DIR = envDir;
      useArchitectActions(dir, [{ mode: 'schema-invalid' }, { mode: 'missing-result' }]);
      runtime.startWorker();
      const requestId = submitCreateTest(runtime, 2);
      await waitFor(
        () => getRequest(runtime.db, requestId)?.status === 'failed',
        12000,
        'architect process exhaustion failure',
      );
      await new Promise((resolve) => setTimeout(resolve, 250));
      const request = getRequest(runtime.db, requestId)!;
      expect(request.status).toBe('failed');
      expect(request.attempt).toBe(1);
      expect(request.error).toContain('Architect failed after 2 process attempts');
      expect(request.error).toContain('Missing review.json');
      expect(request.result?.summary).toContain('Created generated Playwright test');
      expect((request.result as any).applied).toBeUndefined();
      expect(request.commitSha).toBeTruthy();
      expect(
        git(config.testRepoPath, ['rev-parse', `refs/heads/ai/${requestId}`]),
      ).toBe(request.commitSha);
      expect(git(path.join(config.workspaceRoot, requestId), ['rev-parse', 'HEAD'])).toBe(
        request.commitSha,
      );
      expect(getReviews(runtime.db, requestId)).toHaveLength(0);
      expect(fs.readdirSync(envDir).filter((name) => name.startsWith('worker-'))).toHaveLength(1);
      expect(fs.readdirSync(envDir).filter((name) => name.startsWith('architect-'))).toHaveLength(
        2,
      );
      const eventTypes = getEvents(runtime.db, requestId).map((event) => event.type);
      expect(eventTypes).toContain('review_invalid');
      expect(eventTypes).toContain('architect_retry');
      expect(eventTypes).toContain('failed');
      expect(eventTypes.filter((type) => type === 'review_invalid')).toHaveLength(2);

      const artifacts = getArtifacts(runtime.db, { requestId });
      const kinds = artifacts.map((artifact) => artifact.kind);
      expect(kinds).toEqual(
        expect.arrayContaining([
          'pi_events',
          'pi_stderr',
          'result',
          'test_output',
          'architect_events',
          'architect_stderr',
          'review_json',
        ]),
      );
      for (const artifact of artifacts) {
        if (
          artifact.kind === 'review_json' ||
          artifact.kind === 'architect_events' ||
          artifact.kind === 'architect_stderr' ||
          artifact.kind === 'result'
        ) {
          expect(fs.existsSync(artifact.path), artifact.path).toBe(true);
        }
      }
      expect(
        fs.existsSync(
          path.join(config.artifactsDir, requestId, 'pi-architect-attempt-1-p2-events.jsonl'),
        ),
      ).toBe(true);
      expect(
        fs.existsSync(path.join(config.artifactsDir, requestId, 'review-attempt-1-p1.json')),
      ).toBe(true);
    },
    25000,
  );

  it(
    'kills the architect process group on timeout and marks the request failed without rerunning the worker',
    async () => {
      const { runtime, dir, config } = await createTestRuntime({
        workerEnabled: true,
        maxAttempts: 2,
        architectProcessAttempts: 2,
        piArchitectTimeoutSeconds: 0.4,
      });
      const envDir = path.join(dir, 'env-captures');
      const pidFile = path.join(dir, 'architect-pids.json');
      process.env.FAKE_PI_ENV_DIR = envDir;
      process.env.FAKE_PI_ARCHITECT_MODE = 'hang';
      process.env.FAKE_PI_ARCHITECT_PID_FILE = pidFile;
      runtime.startWorker();
      const requestId = submitCreateTest(runtime, 2);
      await waitFor(
        () => getRequest(runtime.db, requestId)?.status === 'failed',
        12000,
        'architect timeout failure',
      );
      const request = getRequest(runtime.db, requestId)!;
      expect(request.status).toBe('failed');
      expect(request.attempt).toBe(1);
      expect(request.error).toContain('Architect timed out');
      expect(request.commitSha).toBeTruthy();
      expect(request.result?.summary).toContain('Created generated Playwright test');
      expect(
        git(config.testRepoPath, ['rev-parse', `refs/heads/ai/${requestId}`]),
      ).toBe(request.commitSha);
      expect(fs.readdirSync(envDir).filter((name) => name.startsWith('worker-'))).toHaveLength(1);
      expect(fs.readdirSync(envDir).filter((name) => name.startsWith('architect-'))).toHaveLength(
        1,
      );
      const eventTypes = getEvents(runtime.db, requestId).map((event) => event.type);
      expect(eventTypes).toContain('architect_timed_out');
      expect(eventTypes).not.toContain('architect_retry');
      expect(eventTypes).toContain('failed');
      const pids = JSON.parse(fs.readFileSync(pidFile, 'utf8')) as {
        pid: number;
        childPid: number;
      };
      await waitFor(
        () => !isProcessAlive(pids.pid) && !isProcessAlive(pids.childPid),
        3000,
        'architect process group termination',
      );
      expect(fs.existsSync(path.join(config.reviewWorkspaceRoot, requestId, 'attempt-1'))).toBe(
        false,
      );
      const kinds = getArtifacts(runtime.db, { requestId }).map((artifact) => artifact.kind);
      expect(kinds).toEqual(
        expect.arrayContaining([
          'result',
          'pi_events',
          'test_output',
          'architect_events',
          'architect_stderr',
        ]),
      );

      delete process.env.FAKE_PI_ARCHITECT_MODE;
      delete process.env.FAKE_PI_ARCHITECT_PID_FILE;
      const nextId = submitPlan(runtime, 2);
      await waitFor(
        () => getRequest(runtime.db, nextId)?.status === 'approved',
        10000,
        'next request after architect timeout',
      );
    },
    30000,
  );

  it(
    'cancels during architect review, kills the process group, and keeps the request cancelled without retry',
    async () => {
      const { runtime, dir, config } = await createTestRuntime({
        workerEnabled: true,
        maxAttempts: 3,
      });
      const envDir = path.join(dir, 'env-captures');
      const pidFile = path.join(dir, 'cancel-architect-pids.json');
      process.env.FAKE_PI_ENV_DIR = envDir;
      process.env.FAKE_PI_ARCHITECT_MODE = 'hang';
      process.env.FAKE_PI_ARCHITECT_PID_FILE = pidFile;
      const base = await startServer(runtime);
      const { call } = await connectMcp(base);
      runtime.startWorker();
      const submitted = await call('create_test', {
        scenario_ids: ['scn_fixture_5'],
        instructions: 'Cancel during architect review',
      });
      await waitFor(
        () =>
          fs.existsSync(pidFile) &&
          getRequest(runtime.db, submitted.request_id)?.status === 'reviewing',
        8000,
        'architect running',
      );
      const cancelled = await call('cancel_request', { request_id: submitted.request_id });
      expect(cancelled.cancelled).toBe(true);
      expect(cancelled.status).toBe('cancelled');
      const pids = JSON.parse(fs.readFileSync(pidFile, 'utf8')) as {
        pid: number;
        childPid: number;
      };
      await waitFor(
        () => !isProcessAlive(pids.pid) && !isProcessAlive(pids.childPid),
        3000,
        'cancelled architect process group termination',
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      const request = getRequest(runtime.db, submitted.request_id)!;
      expect(request.status).toBe('cancelled');
      expect(request.attempt).toBe(1);
      expect(getReviews(runtime.db, submitted.request_id)).toHaveLength(0);
      expect(fs.readdirSync(envDir).filter((name) => name.startsWith('worker-'))).toHaveLength(1);
      expect(
        getEvents(runtime.db, submitted.request_id).map((event) => event.type),
      ).toContain('architect_cancelled');
      expect(
        fs.existsSync(
          path.join(config.reviewWorkspaceRoot, submitted.request_id, 'attempt-1'),
        ),
      ).toBe(false);

      delete process.env.FAKE_PI_ARCHITECT_MODE;
      delete process.env.FAKE_PI_ARCHITECT_PID_FILE;
      const next = await call('plan_scenario', { mode: 'tdd', request: 'Next job after cancel' });
      const done = await call('wait_for_request', {
        request_id: next.request_id,
        timeout_seconds: 15,
      });
      expect(done.status).toBe('approved');
    },
    30000,
  );

  it(
    'redacts credentials from architect prompts, logs, stderr and persisted artifacts',
    async () => {
      const { runtime, dir, config } = await createTestRuntime({
        workerEnabled: true,
        maxAttempts: 1,
      });
      const updatedAssets = {
        version: 1,
        assets: [
          {
            id: 'secure-ui',
            label: 'Secure UI',
            type: 'ui',
            url: 'http://test-app:3100',
            credentials: {
              username: 'arch-user-secret@example.com',
              password: 'arch-secret-pass-98765',
            },
          },
          {
            id: 'secure-api',
            type: 'api',
            url: 'http://test-app:3100/api',
            credentials: { token: 'arch-secret-token-98765' },
          },
        ],
      };
      writeTestAssetsFileAtomic(config.testAssetsPath, updatedAssets, config.testAssetAllowedHosts);
      const envDir = path.join(dir, 'env-captures');
      process.env.FAKE_PI_ENV_DIR = envDir;
      process.env.FAKE_PI_ARCHITECT_MODE = 'stderr-secret';
      runtime.startWorker();
      const requestId = submitCreateTest(runtime, 1);
      await waitFor(
        () => getRequest(runtime.db, requestId)?.status === 'approved',
        12000,
        'architect stderr redaction approval',
      );
      const secrets = [
        'arch-user-secret@example.com',
        'arch-secret-pass-98765',
        'arch-secret-token-98765',
      ];
      const workerCapture = captureFile(envDir, 'worker', requestId);
      const architectCapture = captureFile(
        envDir,
        'architect',
        `architect-${requestId}-attempt-1`,
      );
      expect(workerCapture.prompt).not.toContain(secrets[0]);
      expect(workerCapture.prompt).not.toContain(secrets[1]);
      expect(workerCapture.prompt).not.toContain(secrets[2]);
      expect(architectCapture.prompt).not.toContain(secrets[0]);
      expect(architectCapture.prompt).not.toContain(secrets[1]);
      expect(architectCapture.prompt).not.toContain(secrets[2]);
      expect(architectCapture.prompt).toContain('credentialKeys');

      const stderrLog = fs.readFileSync(
        path.join(config.artifactsDir, requestId, 'pi-architect-attempt-1-stderr.log'),
        'utf8',
      );
      expect(stderrLog).toContain('[REDACTED]');
      for (const secret of secrets) {
        expect(stderrLog).not.toContain(secret);
      }
      const request = getRequest(runtime.db, requestId)!;
      const detail = {
        request,
        events: getEvents(runtime.db, requestId),
        reviews: getReviews(runtime.db, requestId),
        artifacts: getArtifacts(runtime.db, { requestId }).map((artifact) => ({
          ...artifact,
          fileContent: fs.existsSync(artifact.path)
            ? fs.readFileSync(artifact.path, 'utf8')
            : null,
        })),
      };
      const persistedText = [
        JSON.stringify(detail),
        ...listFilesWithContent(path.join(config.artifactsDir, requestId)).map(
          (entry) => entry.content,
        ),
      ].join('\n');
      for (const secret of secrets) {
        expect(persistedText).not.toContain(secret);
      }
      expect(detail.reviews[0].verdict).toBe('approved');
    },
    25000,
  );

  it(
    'rejects and redacts a review that leaks test asset credentials',
    async () => {
      const { runtime, dir, config } = await createTestRuntime({
        workerEnabled: true,
        maxAttempts: 1,
        architectProcessAttempts: 2,
      });
      const updatedAssets = {
        version: 1,
        assets: [
          {
            id: 'secure-api',
            type: 'api',
            url: 'http://test-app:3100/api',
            credentials: { token: 'review-secret-token-abcdef' },
          },
        ],
      };
      writeTestAssetsFileAtomic(config.testAssetsPath, updatedAssets, config.testAssetAllowedHosts);
      const envDir = path.join(dir, 'env-captures');
      process.env.FAKE_PI_ENV_DIR = envDir;
      process.env.FAKE_PI_ARCHITECT_MODE = 'secret-review';
      runtime.startWorker();
      const requestId = submitCreateTest(runtime, 1);
      await waitFor(
        () => getRequest(runtime.db, requestId)?.status === 'failed',
        12000,
        'credential-leaking review failure',
      );
      const request = getRequest(runtime.db, requestId)!;
      expect(request.status).toBe('failed');
      expect(request.attempt).toBe(1);
      expect(request.error).toContain('credential values');
      expect(getReviews(runtime.db, requestId)).toHaveLength(0);
      expect(fs.readdirSync(envDir).filter((name) => name.startsWith('architect-'))).toHaveLength(
        2,
      );
      const secret = 'review-secret-token-abcdef';
      const persistedText = [
        JSON.stringify(request),
        JSON.stringify(getEvents(runtime.db, requestId)),
        JSON.stringify(getArtifacts(runtime.db, { requestId })),
        ...listFilesWithContent(path.join(config.artifactsDir, requestId)).map(
          (entry) => entry.content,
        ),
      ].join('\n');
      expect(persistedText).not.toContain(secret);
      expect(persistedText).toContain('[REDACTED]');
      expect(
        getEvents(runtime.db, requestId).map((event) => event.type),
      ).toContain('review_invalid');
      expect(fs.existsSync(path.join(config.artifactsDir, requestId, 'review-attempt-1.json'))).toBe(
        true,
      );
    },
    25000,
  );

  it(
    'retains one-job-at-a-time concurrency across worker and architect phases',
    async () => {
      const { runtime, dir } = await createTestRuntime({
        workerEnabled: true,
        maxAttempts: 1,
      });
      const stateFile = path.join(dir, 'concurrency-state.json');
      process.env.FAKE_PI_MODE = 'concurrency-check';
      process.env.FAKE_PI_STATE_FILE = stateFile;
      runtime.startWorker();
      const first = submitPlan(runtime, 1);
      const second = submitPlan(runtime, 1);
      await waitFor(
        () =>
          getRequest(runtime.db, first)?.status === 'approved' &&
          getRequest(runtime.db, second)?.status === 'approved',
        20000,
        'both jobs complete with architect',
      );
      const state = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as {
        active: number;
        maxActive: number;
        starts: Array<{ requestId: string; role: string }>;
      };
      expect(state.maxActive).toBe(1);
      expect(state.active).toBe(0);
      expect(state.starts).toHaveLength(4);
      const firstJobStarts = state.starts.filter((entry) => entry.requestId === first);
      expect(firstJobStarts.map((entry) => entry.role)).toEqual(['worker', 'architect']);
      const secondJobStarts = state.starts.filter((entry) => entry.requestId === second);
      expect(secondJobStarts.map((entry) => entry.role)).toEqual(['worker', 'architect']);
    },
    30000,
  );
});

describe('Phase 3 review.json validation', () => {
  it('strictly validates verdict/finding constraints, safe paths and credential leaks', () => {
    expect(
      validateReviewResult({
        verdict: 'approved',
        summary: 'Looks good',
        findings: [{ severity: 'warning', message: 'minor note' }],
      }).verdict,
    ).toBe('approved');
    expect(
      validateReviewResult({
        verdict: 'approved',
        summary: 'Info only',
        findings: [
          {
            severity: 'info',
            file: 'tests/a.spec.ts',
            message: 'informational',
          },
        ],
      }).findings,
    ).toHaveLength(1);

    const expectInvalid = (raw: unknown, pattern: RegExp, secrets: string[] = []) => {
      try {
        validateReviewResult(raw, { secrets });
        throw new Error('Expected ReviewValidationError');
      } catch (error) {
        expect(error).toBeInstanceOf(ReviewValidationError);
        expect((error as Error).message).toMatch(pattern);
      }
    };

    expectInvalid(
      {
        verdict: 'approved',
        summary: 'Has blocker',
        findings: [{ severity: 'blocker', message: 'blocked' }],
      },
      /must not contain blocker/,
    );
    expectInvalid(
      {
        verdict: 'changes_requested',
        summary: 'No actionable finding',
        findings: [{ severity: 'info', message: 'just info' }],
      },
      /require at least one blocker or warning/,
    );
    expectInvalid(
      { verdict: 'rejected', summary: 'No findings', findings: [] },
      /require at least one blocker or warning/,
    );
    expectInvalid(
      { verdict: 'approved', summary: '', findings: [] },
      /failed validation/,
    );
    expectInvalid(
      {
        verdict: 'changes_requested',
        summary: 'Extra field',
        findings: [{ severity: 'warning', message: 'fix' }],
        extra: true,
      },
      /failed validation/,
    );
    expectInvalid(
      {
        verdict: 'changes_requested',
        summary: 'Unsafe path',
        findings: [
          { severity: 'warning', file: '../escape.spec.ts', message: 'fix' },
        ],
      },
      /safe relative path/,
    );
    expectInvalid(
      {
        verdict: 'approved',
        summary: 'Leaks secret-token-value',
        findings: [],
      },
      /credential values/,
      ['secret-token-value'],
    );
  });
});
