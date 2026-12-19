import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import {
  addEvent,
  createRequest,
  getArtifacts,
  getEvents,
  getRequest,
  getReviews,
  openDb,
} from '../src/db.js';
import { createRuntime } from '../src/runtime.js';
import {
  buildGitEnv,
  ensureTestRepo,
  redactSensitiveText,
  resolveGitSshCommand,
  sanitizeRemoteUrl,
} from '../src/workspace.js';
import {
  authHeaders,
  cleanups,
  createTestRuntime,
  makeConfig,
  resetFakePiEnv,
  runCleanups,
  startServer,
  waitFor,
} from './helpers.js';

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Phase Six Tester',
  GIT_AUTHOR_EMAIL: 'phase6@example.local',
  GIT_COMMITTER_NAME: 'Phase Six Tester',
  GIT_COMMITTER_EMAIL: 'phase6@example.local',
  GIT_TERMINAL_PROMPT: '0',
};

function git(cwd: string, args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
  return (result.stdout || '').trim();
}

function gitOk(cwd: string, args: string[]): boolean {
  return spawnSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV }).status === 0;
}

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function seedRemoteMain(
  dir: string,
  options: { branch?: string } = {},
): { remotePath: string; seedDir: string; baseSha: string; branch: string } {
  const branch = options.branch || 'main';
  const remotePath = path.join(dir, `remote-${branch}-${Math.random().toString(36).slice(2, 8)}.git`);
  git(dir, ['init', '--bare', remotePath]);
  git(remotePath, ['symbolic-ref', 'HEAD', `refs/heads/${branch}`]);
  const seedDir = path.join(dir, `seed-${branch}-${Math.random().toString(36).slice(2, 8)}`);
  git(dir, ['init', seedDir]);
  git(seedDir, ['symbolic-ref', 'HEAD', `refs/heads/${branch}`]);
  fs.writeFileSync(
    path.join(seedDir, '.gitignore'),
    'node_modules/\ntest_assets.yaml\ntest-results/\nplaywright-report/\n',
    'utf8',
  );
  fs.writeFileSync(path.join(seedDir, 'README.md'), '# Remote E2E tests\n', 'utf8');
  git(seedDir, ['add', '-A']);
  git(seedDir, ['commit', '-m', 'chore: seed remote base branch']);
  git(seedDir, ['remote', 'add', 'origin', remotePath]);
  git(seedDir, ['push', '-u', 'origin', branch]);
  return { remotePath, seedDir, baseSha: git(seedDir, ['rev-parse', 'HEAD']), branch };
}

function emptyBareRemote(dir: string): string {
  const remotePath = path.join(dir, `empty-${Math.random().toString(36).slice(2, 8)}.git`);
  git(dir, ['init', '--bare', remotePath]);
  return remotePath;
}

let architectPlanCounter = 0;
function useArchitectActions(dir: string, actions: unknown[]): string {
  architectPlanCounter += 1;
  const planFile = path.join(dir, `phase6-architect-plan-${architectPlanCounter}.json`);
  fs.writeFileSync(planFile, JSON.stringify(actions, null, 2), 'utf8');
  process.env.FAKE_PI_ARCHITECT_PLAN_FILE = planFile;
  process.env.FAKE_PI_ARCHITECT_STATE_FILE = path.join(
    dir,
    `phase6-architect-plan-${architectPlanCounter}.state.json`,
  );
  return planFile;
}

function submitRequest(
  runtime: any,
  kind: string,
  input: Record<string, unknown>,
  maxAttempts = 1,
): string {
  const request = createRequest(runtime.db, {
    projectId: 'prj_test_app',
    kind: kind as any,
    input,
    maxAttempts,
  });
  addEvent(runtime.db, request.id, 'request_created', 'Created by phase6 test');
  runtime.worker.wake();
  return request.id;
}

function submitCreateTest(runtime: any, scenarioId: string, maxAttempts = 1): string {
  return submitRequest(
    runtime,
    'create_test',
    { scenario_ids: [scenarioId], instructions: 'Add focused Phase 6 coverage' },
    maxAttempts,
  );
}

async function waitTerminal(runtime: any, requestId: string, timeoutMs = 15000) {
  await waitFor(
    () => {
      const req = getRequest(runtime.db, requestId);
      return Boolean(req && ['approved', 'rejected', 'failed', 'cancelled'].includes(req.status));
    },
    timeoutMs,
    `request ${requestId} terminal`,
  );
  return getRequest(runtime.db, requestId)!;
}

describe('Phase 6 config, SSH and redaction helpers', () => {
  beforeEach(() => {
    resetFakePiEnv();
  });

  afterEach(async () => {
    resetFakePiEnv();
    await runCleanups();
  });

  it('loads delivery/identity env, builds non-interactive SSH env and sanitizes remote URLs', () => {
    const cfg = loadConfig({
      UI_PASSWORD: 'phase6-ui-password',
      MCP_AUTH_TOKEN: 'phase6-mcp-token',
      DELIVERY_MODE: 'remote',
      TEST_REPO_REMOTE_URL: 'https://user:super-secret-token@github.com/org/e2e-tests.git',
      TEST_REPO_BASE_BRANCH: 'release/main',
      TEST_REPO_SSH_KEY_PATH: '/keys/id_ed25519',
      TEST_REPO_SSH_KNOWN_HOSTS_PATH: '/keys/known_hosts',
      GIT_AUTHOR_NAME: 'Delivery Bot',
      GIT_AUTHOR_EMAIL: 'delivery@example.local',
    });
    expect(cfg.deliveryMode).toBe('remote');
    expect(cfg.testRepoBaseBranch).toBe('release/main');
    expect(cfg.gitAuthorName).toBe('Delivery Bot');
    expect(cfg.gitAuthorEmail).toBe('delivery@example.local');
    expect(sanitizeRemoteUrl(cfg.testRepoRemoteUrl)).toBe(
      'https://github.com/org/e2e-tests.git',
    );
    expect(sanitizeRemoteUrl('git@github.com:org/e2e-tests.git')).toBe(
      'git@github.com:org/e2e-tests.git',
    );

    const ssh = resolveGitSshCommand(cfg)!;
    expect(ssh).toContain("ssh -i '/keys/id_ed25519'");
    expect(ssh).toContain('IdentitiesOnly=yes');
    expect(ssh).toContain('BatchMode=yes');
    expect(ssh).toContain('StrictHostKeyChecking=yes');
    expect(ssh).toContain("UserKnownHostsFile='/keys/known_hosts'");

    const gitEnv = buildGitEnv(cfg);
    expect(gitEnv.GIT_TERMINAL_PROMPT).toBe('0');
    expect(gitEnv.GIT_AUTHOR_NAME).toBe('Delivery Bot');
    expect(gitEnv.GIT_COMMITTER_NAME).toBe('Delivery Bot');
    expect(gitEnv.GIT_AUTHOR_EMAIL).toBe('delivery@example.local');
    expect(gitEnv.GIT_COMMITTER_EMAIL).toBe('delivery@example.local');
    expect(gitEnv.GIT_SSH_COMMAND).toBe(ssh);

    const redacted = redactSensitiveText(
      cfg,
      `failed ${cfg.testRepoRemoteUrl} using /keys/id_ed25519 and ssh://token@example.com/repo.git`,
    );
    expect(redacted).not.toContain('super-secret-token');
    expect(redacted).not.toContain('token@');
    expect(redacted).not.toContain('/keys/id_ed25519');
    expect(redacted).toContain('https://github.com/org/e2e-tests.git');
    expect(redacted).toContain('[ssh-key]');

    const explicit = loadConfig({
      UI_PASSWORD: 'phase6-ui-password',
      MCP_AUTH_TOKEN: 'phase6-mcp-token',
      GIT_SSH_COMMAND: 'ssh -o BatchMode=yes custom-host',
    });
    expect(explicit.testRepoSshKeyPath).toBe('');
    expect(resolveGitSshCommand(explicit)).toBe('ssh -o BatchMode=yes custom-host');

    expect(() => loadConfig({ DELIVERY_MODE: 'invalid-mode' })).toThrow(/DELIVERY_MODE/);
  });
});

describe('Phase 6 local delivery mode', () => {
  beforeEach(() => {
    resetFakePiEnv();
  });

  afterEach(async () => {
    resetFakePiEnv();
    await runCleanups();
  });

  it('fast-forward merges an approved request branch into local main, records metadata/events and exposes API fields', async () => {
    const { runtime, config } = await createTestRuntime({
      workerEnabled: true,
      maxAttempts: 1,
      deliveryMode: 'local',
    });
    const base = await startServer(runtime);
    runtime.startWorker();
    const requestId = submitCreateTest(runtime, 'scn_fixture_5');
    const done = await waitTerminal(runtime, requestId);

    expect(done.status).toBe('approved');
    expect(done.deliveryMode).toBe('local');
    expect(done.deliveryStatus).toBe('local_merged');
    expect(done.deliveryTargetBranch).toBe('main');
    expect(done.deliveryRemote).toBeNull();
    expect(done.deliveredCommitSha).toBe(done.commitSha);
    expect(done.deliveredCommitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(done.deliveredAt).toBeTruthy();
    expect(done.deliveryError).toBeNull();

    expect(git(config.testRepoPath, ['rev-parse', 'refs/heads/main'])).toBe(
      done.deliveredCommitSha,
    );
    expect(git(config.testRepoPath, ['rev-parse', `refs/heads/ai/${requestId}`])).toBe(
      done.commitSha,
    );
    const filesOnMain = git(config.testRepoPath, [
      'ls-tree',
      '-r',
      '--name-only',
      'refs/heads/main',
    ]).split('\n');
    expect(filesOnMain).toContain(`tests/generated-${requestId}.spec.ts`);
    expect(git(config.testRepoPath, ['remote', '-v'])).toBe('');
    expect(git(config.testRepoPath, ['log', '-1', '--format=%an <%ae>'])).toBe(
      'Remote AI Manager <ai-manager@example.local>',
    );
    const workspace = path.join(config.workspaceRoot, requestId);
    expect(fs.existsSync(workspace)).toBe(true);
    expect(git(workspace, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe(`ai/${requestId}`);

    const events = getEvents(runtime.db, requestId);
    const types = events.map((event) => event.type);
    expect(types).toEqual(
      expect.arrayContaining([
        'local_commit_created',
        'delivery_started',
        'delivery_completed',
        'approved',
      ]),
    );
    expect(types.indexOf('delivery_completed')).toBeLessThan(types.indexOf('approved'));
    const completed = events.find((event) => event.type === 'delivery_completed')!;
    expect((completed.data as any).deliveryStatus).toBe('local_merged');
    expect((completed.data as any).deliveryRemote).toBeNull();

    const reviews = getReviews(runtime.db, requestId);
    expect(reviews).toHaveLength(1);
    expect(reviews[0].verdict).toBe('approved');
    expect((done.review as any).verdict).toBe('approved');

    const detailRes = await fetch(`${base}/api/requests/${requestId}`, { headers: authHeaders() });
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as any;
    expect(detail.request.deliveryStatus).toBe('local_merged');
    expect(detail.request.deliveryMode).toBe('local');
    expect(detail.request.deliveryTargetBranch).toBe('main');
    expect(detail.request.deliveredCommitSha).toBe(done.commitSha);
    expect(detail.deliveryConfig).toMatchObject({
      mode: 'local',
      targetBranch: 'main',
      remote: null,
    });

    const overviewRes = await fetch(`${base}/api/overview`, { headers: authHeaders() });
    const overview = (await overviewRes.json()) as any;
    expect(overview.config.deliveryMode).toBe('local');
    expect(overview.config.deliveryTargetBranch).toBe('main');
    expect(overview.recentRequests[0].deliveryStatus).toBe('local_merged');
  });

  it('accumulates multiple sequential approved requests on local main', async () => {
    const { runtime, config } = await createTestRuntime({
      workerEnabled: true,
      maxAttempts: 1,
    });
    runtime.startWorker();
    const firstId = submitCreateTest(runtime, 'scn_fixture_5');
    const first = await waitTerminal(runtime, firstId);
    expect(first.status).toBe('approved');
    expect(first.deliveryStatus).toBe('local_merged');

    const secondId = submitCreateTest(runtime, 'scn_fixture_6');
    const second = await waitTerminal(runtime, secondId);
    expect(second.status).toBe('approved');
    expect(second.deliveryStatus).toBe('local_merged');
    expect(second.deliveredCommitSha).not.toBe(first.deliveredCommitSha);

    expect(git(config.testRepoPath, ['rev-parse', 'refs/heads/main'])).toBe(
      second.deliveredCommitSha,
    );
    expect(
      gitOk(config.testRepoPath, [
        'merge-base',
        '--is-ancestor',
        first.deliveredCommitSha!,
        'refs/heads/main',
      ]),
    ).toBe(true);
    const files = git(config.testRepoPath, [
      'ls-tree',
      '-r',
      '--name-only',
      'refs/heads/main',
    ]).split('\n');
    expect(files).toContain(`tests/generated-${firstId}.spec.ts`);
    expect(files).toContain(`tests/generated-${secondId}.spec.ts`);
  });

  it('never delivers rejected or exhausted changes_requested work', async () => {
    const { runtime, dir, config } = await createTestRuntime({
      workerEnabled: true,
      maxAttempts: 1,
    });
    useArchitectActions(dir, [
      { verdict: 'rejected', summary: 'Rejected work must not deliver' },
      { verdict: 'changes_requested', summary: 'Exhausted work must not deliver' },
    ]);
    runtime.startWorker();
    const initialMain = git(config.testRepoPath, ['rev-parse', 'refs/heads/main']);

    const rejectedId = submitCreateTest(runtime, 'scn_fixture_5');
    const rejected = await waitTerminal(runtime, rejectedId);
    expect(rejected.status).toBe('rejected');
    expect(rejected.commitSha).toBeTruthy();
    expect(rejected.deliveryStatus).toBe('pending');
    expect(git(config.testRepoPath, ['rev-parse', 'refs/heads/main'])).toBe(initialMain);
    expect(getEvents(runtime.db, rejectedId).map((event) => event.type)).not.toContain(
      'delivery_started',
    );
    expect(getEvents(runtime.db, rejectedId).map((event) => event.type)).not.toContain(
      'delivery_completed',
    );

    const changesId = submitCreateTest(runtime, 'scn_fixture_6');
    const changes = await waitTerminal(runtime, changesId);
    expect(changes.status).toBe('rejected');
    expect(changes.commitSha).toBeTruthy();
    expect(changes.deliveryStatus).toBe('pending');
    expect(git(config.testRepoPath, ['rev-parse', 'refs/heads/main'])).toBe(initialMain);
    const changeEvents = getEvents(runtime.db, changesId).map((event) => event.type);
    expect(changeEvents).toContain('changes_requested');
    expect(changeEvents).not.toContain('delivery_started');
    expect(changeEvents).not.toContain('delivery_completed');
  });

  it('delivers only the final approved attempt after changes_requested retry', async () => {
    const { runtime, dir, config } = await createTestRuntime({
      workerEnabled: true,
      maxAttempts: 2,
    });
    useArchitectActions(dir, [
      { verdict: 'changes_requested', summary: 'Fix the attempt first' },
      { verdict: 'approved', summary: 'Final attempt approved' },
    ]);
    runtime.startWorker();
    const requestId = submitCreateTest(runtime, 'scn_fixture_5', 2);
    const done = await waitTerminal(runtime, requestId);

    expect(done.status).toBe('approved');
    expect(done.attempt).toBe(2);
    expect(done.deliveryStatus).toBe('local_merged');
    expect(done.deliveredCommitSha).toBe(done.commitSha);
    expect(git(config.testRepoPath, ['rev-parse', 'refs/heads/main'])).toBe(
      done.deliveredCommitSha,
    );
    const events = getEvents(runtime.db, requestId);
    const changesIndex = events.findIndex((event) => event.type === 'changes_requested');
    const deliveryIndex = events.findIndex((event) => event.type === 'delivery_started');
    expect(changesIndex).toBeGreaterThanOrEqual(0);
    expect(deliveryIndex).toBeGreaterThan(changesIndex);
    expect(events.filter((event) => event.type === 'delivery_started')).toHaveLength(1);
    expect(events.filter((event) => event.type === 'delivery_completed')).toHaveLength(1);
    expect(events.filter((event) => event.type === 'approved')).toHaveLength(1);
    expect(getReviews(runtime.db, requestId).map((review) => review.verdict)).toEqual([
      'changes_requested',
      'approved',
    ]);
  });

  it('marks approved requests with no test-repo commit as not_applicable without changing main', async () => {
    const { runtime, config } = await createTestRuntime({
      workerEnabled: true,
      maxAttempts: 1,
    });
    runtime.startWorker();
    const initialMain = git(config.testRepoPath, ['rev-parse', 'refs/heads/main']);
    const requestId = submitRequest(
      runtime,
      'plan_scenario',
      { request: 'Plan note validation behavior', mode: 'tdd' },
      1,
    );
    const done = await waitTerminal(runtime, requestId);
    expect(done.status).toBe('approved');
    expect(done.commitSha).toBeNull();
    expect(done.deliveryStatus).toBe('not_applicable');
    expect(done.deliveryMode).toBe('local');
    expect(done.deliveryTargetBranch).toBe('main');
    expect(done.deliveredCommitSha).toBeNull();
    expect(done.deliveryError).toBeNull();
    expect(git(config.testRepoPath, ['rev-parse', 'refs/heads/main'])).toBe(initialMain);
    const eventTypes = getEvents(runtime.db, requestId).map((event) => event.type);
    expect(eventTypes).toContain('delivery_not_applicable');
    expect(eventTypes).not.toContain('delivery_started');
    expect(eventTypes).not.toContain('delivery_completed');
    expect(eventTypes.indexOf('delivery_not_applicable')).toBeLessThan(
      eventTypes.indexOf('approved'),
    );
  });

  it('fails local fast-forward delivery without force, preserving branch/commit/review/result/artifacts and no retry', async () => {
    const { runtime, dir, config } = await createTestRuntime({
      workerEnabled: true,
      maxAttempts: 1,
    });
    const initialMain = git(config.testRepoPath, ['rev-parse', 'refs/heads/main']);
    const divergeCommand = `git -C ${shellQuote(config.testRepoPath)} commit --allow-empty -m "diverge local main"`;
    useArchitectActions(dir, [
      {
        verdict: 'approved',
        summary: 'Approved but local main diverges before delivery',
        runCommand: divergeCommand,
      },
    ]);
    runtime.startWorker();
    const requestId = submitCreateTest(runtime, 'scn_fixture_5');
    const done = await waitTerminal(runtime, requestId);

    expect(done.status).toBe('failed');
    expect(done.deliveryStatus).toBe('failed');
    expect(done.deliveryMode).toBe('local');
    expect(done.deliveredCommitSha).toBeNull();
    expect(done.deliveryError).toMatch(/fast-forward|diverged/i);
    expect(done.error).toBe(done.deliveryError);
    expect(done.attempt).toBe(1);
    expect(done.commitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(done.branch).toBe(`ai/${requestId}`);
    expect(done.workspacePath).toBe(path.join(config.workspaceRoot, requestId));
    expect(fs.existsSync(done.workspacePath!)).toBe(true);
    expect(done.result?.summary).toBeTruthy();
    expect((done.result as any).applied?.testRunId).toBeTruthy();
    expect((done.review as any).verdict).toBe('approved');
    expect(getReviews(runtime.db, requestId)[0].verdict).toBe('approved');
    expect(getArtifacts(runtime.db, { requestId }).length).toBeGreaterThan(0);

    expect(git(config.testRepoPath, ['rev-parse', `refs/heads/ai/${requestId}`])).toBe(
      done.commitSha,
    );
    const mainHead = git(config.testRepoPath, ['rev-parse', 'refs/heads/main']);
    expect(mainHead).not.toBe(done.commitSha);
    expect(mainHead).not.toBe(initialMain);
    expect(
      gitOk(config.testRepoPath, [
        'merge-base',
        '--is-ancestor',
        done.commitSha!,
        'refs/heads/main',
      ]),
    ).toBe(false);

    const events = getEvents(runtime.db, requestId);
    const types = events.map((event) => event.type);
    expect(types).toContain('delivery_failed');
    expect(types).not.toContain('delivery_completed');
    expect(types).not.toContain('approved');
    expect(events.filter((event) => event.type === 'worker_started')).toHaveLength(1);
  });
});

describe('Phase 6 remote delivery mode', () => {
  beforeEach(() => {
    resetFakePiEnv();
  });

  afterEach(async () => {
    resetFakePiEnv();
    await runCleanups();
  });

  it('fails clearly when remote URL is missing, remote is empty or base branch is missing without template bootstrap/push', () => {
    const dir = makeTempDir('ainella-p6-remote-errors-');

    const missingConfig = makeConfig({
      deliveryMode: 'remote',
      testRepoRemoteUrl: '',
      dbPath: path.join(dir, 'missing.sqlite'),
    });
    expect(() => createRuntime(missingConfig.config)).toThrow(/TEST_REPO_REMOTE_URL/);

    const emptyRemote = emptyBareRemote(dir);
    const emptyConfig = makeConfig({
      deliveryMode: 'remote',
      testRepoRemoteUrl: emptyRemote,
      dbPath: path.join(dir, 'empty.sqlite'),
    });
    expect(() => createRuntime(emptyConfig.config)).toThrow(/empty|base branch|missing/i);
    expect(fs.existsSync(emptyConfig.config.testRepoPath)).toBe(false);
    expect(gitOk(emptyRemote, ['rev-parse', '--verify', 'refs/heads/main'])).toBe(false);

    const onlyDevelopDir = path.join(dir, 'develop-root');
    fs.mkdirSync(onlyDevelopDir, { recursive: true });
    const { remotePath: developRemote } = seedRemoteMain(onlyDevelopDir, { branch: 'develop' });
    const missingBaseConfig = makeConfig({
      deliveryMode: 'remote',
      testRepoRemoteUrl: developRemote,
      testRepoBaseBranch: 'main',
      dbPath: path.join(dir, 'missing-base.sqlite'),
    });
    expect(() => createRuntime(missingBaseConfig.config)).toThrow(
      /empty|missing base branch|base branch/i,
    );
    expect(fs.existsSync(missingBaseConfig.config.testRepoPath)).toBe(false);
    expect(gitOk(developRemote, ['rev-parse', '--verify', 'refs/heads/main'])).toBe(false);
    expect(git(developRemote, ['show-ref', '--heads']).split('\n').some((l) => l.includes('develop'))).toBe(true);
  });

  it('clones a pre-existing remote, pushes approved work to remote main and bases later requests on latest origin/main', async () => {
    const remoteDir = makeTempDir('ainella-p6-remote-success-');
    const { remotePath, baseSha } = seedRemoteMain(remoteDir);
    const { runtime, config } = await createTestRuntime({
      workerEnabled: true,
      maxAttempts: 1,
      deliveryMode: 'remote',
      testRepoRemoteUrl: remotePath,
    });
    const base = await startServer(runtime);
    runtime.startWorker();

    const firstId = submitCreateTest(runtime, 'scn_fixture_5');
    const first = await waitTerminal(runtime, firstId);
    expect(first.status).toBe('approved');
    expect(first.deliveryMode).toBe('remote');
    expect(first.deliveryStatus).toBe('remote_pushed');
    expect(first.deliveryTargetBranch).toBe('main');
    expect(first.deliveryRemote).toBe(sanitizeRemoteUrl(remotePath));
    expect(first.deliveredCommitSha).toBe(first.commitSha);
    expect(first.deliveredCommitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(first.deliveredCommitSha).not.toBe(baseSha);
    expect(first.deliveredAt).toBeTruthy();
    expect(first.deliveryError).toBeNull();
    expect(git(remotePath, ['rev-parse', 'refs/heads/main'])).toBe(first.deliveredCommitSha);
    expect(gitOk(remotePath, ['merge-base', '--is-ancestor', baseSha, 'refs/heads/main'])).toBe(true);
    expect(
      git(remotePath, ['ls-tree', '-r', '--name-only', 'refs/heads/main']).split('\n'),
    ).toContain(`tests/generated-${firstId}.spec.ts`);
    expect(git(config.testRepoPath, ['rev-parse', 'refs/remotes/origin/main'])).toBe(
      first.deliveredCommitSha,
    );
    expect(git(config.testRepoPath, ['rev-parse', `refs/heads/ai/${firstId}`])).toBe(
      first.commitSha,
    );
    expect(git(config.testRepoPath, ['remote', 'get-url', 'origin'])).toBe(remotePath);
    expect(fs.existsSync(path.join(config.workspaceRoot, firstId))).toBe(true);

    const firstEvents = getEvents(runtime.db, firstId);
    const firstTypes = firstEvents.map((event) => event.type);
    expect(firstTypes).toContain('delivery_started');
    expect(firstTypes).toContain('delivery_completed');
    expect(firstTypes.indexOf('delivery_completed')).toBeLessThan(
      firstTypes.indexOf('approved'),
    );
    expect((firstEvents.find((event) => event.type === 'delivery_completed')!.data as any).deliveryStatus).toBe(
      'remote_pushed',
    );

    const detailRes = await fetch(`${base}/api/requests/${firstId}`, { headers: authHeaders() });
    const detail = (await detailRes.json()) as any;
    expect(detail.request.deliveryStatus).toBe('remote_pushed');
    expect(detail.request.deliveryRemote).toBe(sanitizeRemoteUrl(remotePath));
    expect(detail.deliveryConfig).toMatchObject({
      mode: 'remote',
      targetBranch: 'main',
      remote: sanitizeRemoteUrl(remotePath),
    });
    const overview = (await (await fetch(`${base}/api/overview`, { headers: authHeaders() })).json()) as any;
    expect(overview.config.deliveryMode).toBe('remote');
    expect(overview.config.deliveryRemote).toBe(sanitizeRemoteUrl(remotePath));

    // Second request must branch from the updated origin/main containing the first push.
    const secondId = submitCreateTest(runtime, 'scn_fixture_6');
    const second = await waitTerminal(runtime, secondId);
    expect(second.status).toBe('approved');
    expect(second.deliveryStatus).toBe('remote_pushed');
    expect(second.deliveredCommitSha).toBe(second.commitSha);
    expect(
      gitOk(config.testRepoPath, [
        'merge-base',
        '--is-ancestor',
        first.deliveredCommitSha!,
        second.deliveredCommitSha!,
      ]),
    ).toBe(true);
    const secondBranchFiles = git(config.testRepoPath, [
      'ls-tree',
      '-r',
      '--name-only',
      `refs/heads/ai/${secondId}`,
    ]).split('\n');
    expect(secondBranchFiles).toContain(`tests/generated-${firstId}.spec.ts`);
    expect(secondBranchFiles).toContain(`tests/generated-${secondId}.spec.ts`);
    expect(git(remotePath, ['rev-parse', 'refs/heads/main'])).toBe(second.deliveredCommitSha);
    const remoteFiles = git(remotePath, [
      'ls-tree',
      '-r',
      '--name-only',
      'refs/heads/main',
    ]).split('\n');
    expect(remoteFiles).toContain(`tests/generated-${firstId}.spec.ts`);
    expect(remoteFiles).toContain(`tests/generated-${secondId}.spec.ts`);
  });

  it('fails non-fast-forward remote delivery when remote main advanced, preserving local work and remote unchanged', async () => {
    const remoteDir = makeTempDir('ainella-p6-remote-advanced-');
    const { remotePath, seedDir } = seedRemoteMain(remoteDir);
    const { runtime, dir, config } = await createTestRuntime({
      workerEnabled: true,
      maxAttempts: 1,
      deliveryMode: 'remote',
      testRepoRemoteUrl: remotePath,
    });
    const advanceCommand = `git -C ${shellQuote(seedDir)} -c user.name="Phase Six Tester" -c user.email="phase6@example.local" commit --allow-empty -m "advance remote main" && git -C ${shellQuote(seedDir)} push origin main`;
    useArchitectActions(dir, [
      {
        verdict: 'approved',
        summary: 'Approved but remote main advances before delivery',
        runCommand: advanceCommand,
      },
    ]);
    runtime.startWorker();
    const requestId = submitCreateTest(runtime, 'scn_fixture_5');
    const done = await waitTerminal(runtime, requestId);
    const advanceSha = git(seedDir, ['rev-parse', 'HEAD']);

    expect(done.status).toBe('failed');
    expect(done.deliveryStatus).toBe('failed');
    expect(done.deliveryMode).toBe('remote');
    expect(done.deliveryTargetBranch).toBe('main');
    expect(done.deliveryRemote).toBe(sanitizeRemoteUrl(remotePath));
    expect(done.deliveryError).toMatch(/non-fast-forward|advanced|diverged/i);
    expect(done.error).toBe(done.deliveryError);
    expect(done.deliveredCommitSha).toBeNull();
    expect(done.attempt).toBe(1);
    expect(done.commitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(git(config.testRepoPath, ['rev-parse', `refs/heads/ai/${requestId}`])).toBe(
      done.commitSha,
    );
    expect(fs.existsSync(path.join(config.workspaceRoot, requestId))).toBe(true);
    expect((done.review as any).verdict).toBe('approved');
    expect(getReviews(runtime.db, requestId)[0].verdict).toBe('approved');
    expect((done.result as any).applied?.testRunId).toBeTruthy();
    expect(getArtifacts(runtime.db, { requestId }).length).toBeGreaterThan(0);

    expect(git(remotePath, ['rev-parse', 'refs/heads/main'])).toBe(advanceSha);
    expect(git(remotePath, ['rev-parse', 'refs/heads/main'])).not.toBe(done.commitSha);
    expect(
      gitOk(remotePath, ['merge-base', '--is-ancestor', done.commitSha!, 'refs/heads/main']),
    ).toBe(false);
    const events = getEvents(runtime.db, requestId);
    const types = events.map((event) => event.type);
    expect(types).toContain('delivery_failed');
    expect(types).not.toContain('delivery_completed');
    expect(types).not.toContain('approved');
    expect(events.filter((event) => event.type === 'worker_started')).toHaveLength(1);
  });

  it('fails push rejection (hook) with sanitized error and no retry/force, preserving local work', async () => {
    const remoteDir = makeTempDir('ainella-p6-remote-hook-');
    const { remotePath, baseSha } = seedRemoteMain(remoteDir);
    const hookPath = path.join(remotePath, 'hooks', 'pre-receive');
    fs.writeFileSync(
      hookPath,
      '#!/bin/sh\necho "push rejected by phase6 test hook" >&2\nexit 1\n',
      'utf8',
    );
    fs.chmodSync(hookPath, 0o755);
    const { runtime, config } = await createTestRuntime({
      workerEnabled: true,
      maxAttempts: 1,
      deliveryMode: 'remote',
      testRepoRemoteUrl: remotePath,
    });
    runtime.startWorker();
    const requestId = submitCreateTest(runtime, 'scn_fixture_5');
    const done = await waitTerminal(runtime, requestId);

    expect(done.status).toBe('failed');
    expect(done.deliveryStatus).toBe('failed');
    expect(done.deliveryError).toMatch(/push|rejected/i);
    expect(done.error).toBe(done.deliveryError);
    expect(done.attempt).toBe(1);
    expect(done.commitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(git(config.testRepoPath, ['rev-parse', `refs/heads/ai/${requestId}`])).toBe(
      done.commitSha,
    );
    expect(fs.existsSync(path.join(config.workspaceRoot, requestId))).toBe(true);
    expect(getReviews(runtime.db, requestId)[0].verdict).toBe('approved');
    expect(getArtifacts(runtime.db, { requestId }).length).toBeGreaterThan(0);
    expect(git(remotePath, ['rev-parse', 'refs/heads/main'])).toBe(baseSha);
    const eventTypes = getEvents(runtime.db, requestId).map((event) => event.type);
    expect(eventTypes).toContain('delivery_failed');
    expect(eventTypes).not.toContain('approved');
  });

  it('approves remote no-commit requests as not_applicable without pushing', async () => {
    const remoteDir = makeTempDir('ainella-p6-remote-no-commit-');
    const { remotePath, baseSha } = seedRemoteMain(remoteDir);
    const { runtime } = await createTestRuntime({
      workerEnabled: true,
      maxAttempts: 1,
      deliveryMode: 'remote',
      testRepoRemoteUrl: remotePath,
    });
    runtime.startWorker();
    const requestId = submitRequest(
      runtime,
      'update_project_description',
      { raw_input: 'My Notes App\n- manage notes\n- latest-only description' },
      1,
    );
    const done = await waitTerminal(runtime, requestId);
    expect(done.status).toBe('approved');
    expect(done.commitSha).toBeNull();
    expect(done.deliveryStatus).toBe('not_applicable');
    expect(done.deliveryMode).toBe('remote');
    expect(done.deliveryTargetBranch).toBe('main');
    expect(done.deliveryRemote).toBe(sanitizeRemoteUrl(remotePath));
    expect(done.deliveredCommitSha).toBeNull();
    expect(done.deliveryError).toBeNull();
    expect(git(remotePath, ['rev-parse', 'refs/heads/main'])).toBe(baseSha);
    const eventTypes = getEvents(runtime.db, requestId).map((event) => event.type);
    expect(eventTypes).toContain('delivery_not_applicable');
    expect(eventTypes).not.toContain('delivery_started');
    expect(eventTypes).not.toContain('delivery_completed');
    expect(eventTypes.indexOf('delivery_not_applicable')).toBeLessThan(
      eventTypes.indexOf('approved'),
    );
  });
});

describe('Phase 6 DB migration, metadata and UI wiring', () => {
  afterEach(async () => {
    resetFakePiEnv();
    await runCleanups();
  });

  it('migrates old request rows safely with delivery defaults and keeps migration idempotent', () => {
    const dir = makeTempDir('ainella-p6-migration-');
    const dbPath = path.join(dir, 'old.sqlite');
    const old = new Database(dbPath);
    old.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description_md TEXT NOT NULL DEFAULT '',
        config_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE requests (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        mode TEXT,
        status TEXT NOT NULL,
        input_json TEXT NOT NULL DEFAULT '{}',
        result_json TEXT,
        review_json TEXT,
        error TEXT,
        attempt INTEGER NOT NULL DEFAULT 1,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        branch TEXT,
        workspace_path TEXT,
        commit_sha TEXT,
        created_at TEXT NOT NULL,
        started_at TEXT,
        review_started_at TEXT,
        finished_at TEXT,
        updated_at TEXT NOT NULL
      );
      INSERT INTO projects (id, name, description_md, config_json, created_at, updated_at)
      VALUES ('prj_old', 'Old Project', '# Old', '{}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      INSERT INTO requests (
        id, project_id, kind, mode, status, input_json, result_json, review_json, error,
        attempt, max_attempts, branch, workspace_path, commit_sha, created_at, updated_at
      ) VALUES (
        'req_old', 'prj_old', 'create_test', NULL, 'approved', '{}', '{"summary":"old"}', NULL, NULL,
        1, 1, 'ai/req_old', NULL, NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
      );
    `);
    old.close();

    const db = openDb(dbPath);
    const columns = db.prepare('PRAGMA table_info(requests)').all() as Array<{ name: string }>;
    const names = columns.map((column) => column.name);
    for (const column of [
      'delivery_mode',
      'delivery_status',
      'delivery_target_branch',
      'delivery_remote',
      'delivered_commit_sha',
      'delivered_at',
      'delivery_error',
    ]) {
      expect(names).toContain(column);
    }
    const migrated = getRequest(db, 'req_old')!;
    expect(migrated.status).toBe('approved');
    expect(migrated.deliveryStatus).toBe('pending');
    expect(migrated.deliveryMode).toBeNull();
    expect(migrated.deliveryTargetBranch).toBeNull();
    expect(migrated.deliveryRemote).toBeNull();
    expect(migrated.deliveredCommitSha).toBeNull();
    expect(migrated.deliveredAt).toBeNull();
    expect(migrated.deliveryError).toBeNull();
    db.close();

    const reopened = openDb(dbPath);
    expect(getRequest(reopened, 'req_old')!.deliveryStatus).toBe('pending');
    reopened.close();
  });

  it('adds delivery fields to the request detail UI while the dashboard remains read-only', () => {
    const sheet = fs.readFileSync(
      path.resolve('web/src/components/request-sheet.tsx'),
      'utf8',
    );
    const badges = fs.readFileSync(
      path.resolve('web/src/components/status-badges.tsx'),
      'utf8',
    );
    for (const fragment of [
      'Delivery',
      'Target branch',
      'Delivered commit',
      'Delivery error',
      'deliveryStatus',
      'deliveredCommitSha',
    ]) {
      expect(sheet).toContain(fragment);
    }
    for (const label of ['Pending', 'Not needed', 'Local merged', 'Pushed', 'Failed']) {
      expect(badges).toContain(label);
    }
  });
});
