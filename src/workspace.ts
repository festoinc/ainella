import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { collectConfigSecretValues, type Config } from './config.js';
import { getEffectiveAllowedHosts } from './allowedHosts.js';
import {
  defaultTestAssets,
  readTestAssetsFile,
  serializeTestAssetsYaml,
} from './testAssets.js';

const DEFAULT_GIT_USER_NAME = 'Remote AI Manager';
const DEFAULT_GIT_USER_EMAIL = 'ai-manager@example.local';
const TEMPLATE_EXCLUDES = new Set([
  'node_modules',
  '.git',
  'test-results',
  'playwright-report',
  'blob-report',
]);

export interface PreparedWorkspace {
  branch: string;
  workspacePath: string;
  testAssetsPath: string;
  sharedDependenciesLinked: boolean;
}

export interface LocalCommitResult {
  committed: boolean;
  sha: string | null;
  branch: string;
  message: string;
}

export interface PreparedReviewWorkspace {
  workspacePath: string;
  testAssetsPath: string;
  sharedDependenciesLinked: boolean;
  baseRef: string;
}

export interface GitExecResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function sanitizeRemoteUrl(remoteUrl: string | null | undefined): string {
  const raw = (remoteUrl || '').trim();
  if (!raw) return '';
  if (raw.includes('://')) {
    try {
      const url = new URL(raw);
      url.password = '';
      if (url.protocol === 'http:' || url.protocol === 'https:') {
        url.username = '';
      }
      url.search = '';
      url.hash = '';
      let sanitized = url.toString();
      if (!raw.endsWith('/') && sanitized.endsWith('/')) {
        sanitized = sanitized.slice(0, -1);
      }
      return sanitized;
    } catch {
      return raw.replace(/\/\/[^/\s@]+@/, '//');
    }
  }
  // SCP-like SSH remotes (git@host:org/repo.git) have no password field.
  return raw;
}

export function redactSensitiveText(config: Config, text: string): string {
  let out = text || '';
  const rawRemote = (config.testRepoRemoteUrl || '').trim();
  if (rawRemote) {
    const safeRemote = sanitizeRemoteUrl(rawRemote);
    out = out.split(rawRemote).join(safeRemote);
  }
  // Strip any URL userinfo (credentials/tokens) from error output.
  out = out.replace(/\b((?:https?|ssh|git):\/\/)[^/\s@]+@/gi, '$1');
  for (const [secretPath, label] of [
    [config.testRepoSshKeyPath, '[ssh-key]'],
    [config.testRepoSshKnownHostsPath, '[known-hosts]'],
    [config.gitSshCommand, '[git-ssh-command]'],
  ] as Array<[string | undefined, string]>) {
    if (secretPath && secretPath.trim()) {
      out = out.split(secretPath.trim()).join(label);
    }
  }
  for (const secret of collectConfigSecretValues(config)) {
    if (secret) out = out.split(secret).join('[REDACTED]');
  }
  return out;
}

export function resolveGitSshCommand(config: Config): string | undefined {
  const keyPath = (config.testRepoSshKeyPath || '').trim();
  if (keyPath) {
    const parts = [
      'ssh',
      '-i',
      shellQuote(keyPath),
      '-o',
      'IdentitiesOnly=yes',
      '-o',
      'BatchMode=yes',
      '-o',
      'StrictHostKeyChecking=yes',
    ];
    let knownHosts = (config.testRepoSshKnownHostsPath || '').trim();
    if (!knownHosts) {
      const candidate = path.join(path.dirname(keyPath), 'known_hosts');
      if (fs.existsSync(candidate)) knownHosts = candidate;
    }
    if (knownHosts) {
      parts.push('-o', `UserKnownHostsFile=${shellQuote(knownHosts)}`);
    }
    return parts.join(' ');
  }
  const explicit = (config.gitSshCommand || '').trim();
  return explicit || undefined;
}

export function buildGitEnv(config: Config): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: config.gitAuthorName || DEFAULT_GIT_USER_NAME,
    GIT_AUTHOR_EMAIL: config.gitAuthorEmail || DEFAULT_GIT_USER_EMAIL,
    GIT_COMMITTER_NAME: config.gitAuthorName || DEFAULT_GIT_USER_NAME,
    GIT_COMMITTER_EMAIL: config.gitAuthorEmail || DEFAULT_GIT_USER_EMAIL,
  };
  const sshCommand = resolveGitSshCommand(config);
  if (sshCommand) env.GIT_SSH_COMMAND = sshCommand;
  return env;
}

export function gitExec(
  config: Config,
  cwd: string,
  args: string[],
  options: { allowFailure?: boolean } = {},
): GitExecResult {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: buildGitEnv(config),
    maxBuffer: 10 * 1024 * 1024,
  });
  return {
    status: result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    error: result.error,
  };
}

export function gitFailureMessage(
  config: Config,
  args: string[],
  result: GitExecResult,
): string {
  const safeArgs = args.map((arg) => redactSensitiveText(config, arg)).join(' ');
  const detail = redactSensitiveText(
    config,
    (result.stderr || result.stdout || result.error?.message || '').trim(),
  );
  return `git ${safeArgs} failed (${result.status ?? 'signal'}): ${detail}`;
}

export function runGit(
  config: Config,
  cwd: string,
  args: string[],
  allowFailure = false,
): string {
  const result = gitExec(config, cwd, args);
  if (result.status !== 0 && !allowFailure) {
    throw new Error(gitFailureMessage(config, args, result));
  }
  return (result.stdout || '').trim();
}

export function gitSucceeds(config: Config, cwd: string, args: string[]): boolean {
  return gitExec(config, cwd, args).status === 0;
}

function assertSafeRequestId(requestId: string): void {
  if (!/^[A-Za-z0-9._-]+$/.test(requestId)) {
    throw new Error(`Invalid request id for workspace branch: ${requestId}`);
  }
}

export function assertSafeBranchName(branch: string): void {
  if (
    !branch ||
    branch.startsWith('-') ||
    branch.startsWith('/') ||
    branch.endsWith('/') ||
    branch.includes('..') ||
    branch.endsWith('.lock') ||
    !/^[A-Za-z0-9._/-]+$/.test(branch)
  ) {
    throw new Error(`Invalid git base branch name: ${branch}`);
  }
}

function copyTemplate(templatePath: string, targetPath: string): void {
  fs.cpSync(templatePath, targetPath, {
    recursive: true,
    filter: (source) => {
      const rel = path.relative(templatePath, source);
      if (!rel) return true;
      const top = rel.split(path.sep)[0];
      return !TEMPLATE_EXCLUDES.has(top);
    },
  });
}

function ensureExcludeEntry(repoPath: string, patterns: string[]): void {
  const excludePath = path.join(repoPath, '.git', 'info', 'exclude');
  fs.mkdirSync(path.dirname(excludePath), { recursive: true });
  const current = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : '';
  const lines = current.split(/\r?\n/);
  const missing = patterns.filter((pattern) => !lines.includes(pattern));
  if (missing.length > 0) {
    fs.writeFileSync(
      excludePath,
      `${current}${current && !current.endsWith('\n') ? '\n' : ''}${missing.join('\n')}\n`,
      'utf8',
    );
  }
}

function linkSharedDependencies(sourceDir: string, targetDir: string): boolean {
  if (fs.existsSync(targetDir)) return true;
  const candidate = path.join(sourceDir, 'node_modules');
  if (!fs.existsSync(candidate)) return false;
  let realCandidate = candidate;
  try {
    realCandidate = fs.realpathSync(candidate);
  } catch {
    // fall back to candidate path
  }
  fs.symlinkSync(realCandidate, targetDir, 'dir');
  return true;
}

function ensureRuntimeDirs(config: Config): void {
  fs.mkdirSync(path.dirname(config.testRepoPath), { recursive: true });
  fs.mkdirSync(config.workspaceRoot, { recursive: true });
  fs.mkdirSync(config.reviewWorkspaceRoot, { recursive: true });
  fs.mkdirSync(config.piSessionDir, { recursive: true });
  fs.mkdirSync(config.artifactsDir, { recursive: true });
}

function ensureCanonicalTestAssets(config: Config, repoPath: string): void {
  const templatePath = config.testRepoTemplatePath;
  if (!fs.existsSync(config.testAssetsPath)) {
    fs.mkdirSync(path.dirname(config.testAssetsPath), { recursive: true });
    const templateAssets = path.join(templatePath, 'test_assets.yaml');
    if (
      fs.existsSync(templateAssets) &&
      path.resolve(templateAssets) !== path.resolve(config.testAssetsPath)
    ) {
      fs.copyFileSync(templateAssets, config.testAssetsPath);
    } else if (!fs.existsSync(config.testAssetsPath)) {
      fs.writeFileSync(config.testAssetsPath, serializeTestAssetsYaml(defaultTestAssets()), 'utf8');
    }
  }
  // Validate the canonical test assets at startup/read using the live persisted allowlist.
  readTestAssetsFile(config.testAssetsPath, false, getEffectiveAllowedHosts(config));

  const repoAssets = path.join(repoPath, 'test_assets.yaml');
  if (
    path.resolve(repoAssets) !== path.resolve(config.testAssetsPath) &&
    !fs.existsSync(repoAssets)
  ) {
    fs.copyFileSync(config.testAssetsPath, repoAssets);
  }
}

function ensureSharedRepoFiles(config: Config, repoPath: string): void {
  ensureExcludeEntry(repoPath, ['test_assets.yaml', 'node_modules', 'node_modules/']);
  if (fs.existsSync(config.testRepoTemplatePath)) {
    linkSharedDependencies(config.testRepoTemplatePath, path.join(repoPath, 'node_modules'));
  }
  ensureCanonicalTestAssets(config, repoPath);
}

export function fetchRemoteBaseBranch(config: Config, repoPath: string): string {
  const remoteUrl = (config.testRepoRemoteUrl || '').trim();
  if (!remoteUrl) {
    throw new Error(
      'DELIVERY_MODE=remote requires TEST_REPO_REMOTE_URL (pre-existing remote repository with the base branch)',
    );
  }
  const baseBranch = (config.testRepoBaseBranch || 'main').trim() || 'main';
  assertSafeBranchName(baseBranch);
  const fetchResult = gitExec(config, repoPath, ['fetch', '--prune', 'origin']);
  if (fetchResult.status !== 0) {
    throw new Error(
      `Unable to fetch remote test repository ${sanitizeRemoteUrl(remoteUrl)}: ${redactSensitiveText(
        config,
        (fetchResult.stderr || fetchResult.stdout || '').trim(),
      )}`,
    );
  }
  const ref = `refs/remotes/origin/${baseBranch}`;
  const verify = gitExec(config, repoPath, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  if (verify.status !== 0) {
    throw new Error(
      `Remote test repository ${sanitizeRemoteUrl(remoteUrl)} is empty or missing base branch '${baseBranch}'`,
    );
  }
  return ref;
}

function ensureRemoteTestRepo(config: Config): string {
  const remoteUrl = (config.testRepoRemoteUrl || '').trim();
  if (!remoteUrl) {
    throw new Error(
      'DELIVERY_MODE=remote requires TEST_REPO_REMOTE_URL (pre-existing remote repository with the base branch)',
    );
  }
  const baseBranch = (config.testRepoBaseBranch || 'main').trim() || 'main';
  assertSafeBranchName(baseBranch);
  const repoPath = config.testRepoPath;
  let freshlyCloned = false;

  const hasRepo = fs.existsSync(path.join(repoPath, '.git'));
  if (!hasRepo) {
    if (fs.existsSync(repoPath)) {
      const entries = fs.readdirSync(repoPath);
      if (entries.length > 0) {
        throw new Error(`TEST_REPO_PATH exists and is not a git repository: ${repoPath}`);
      }
      fs.rmSync(repoPath, { recursive: true, force: true });
    }
    fs.mkdirSync(path.dirname(repoPath), { recursive: true });
    const cloneArgs = ['clone', remoteUrl, repoPath];
    const cloneResult = gitExec(config, path.dirname(repoPath), cloneArgs);
    if (cloneResult.status !== 0) {
      fs.rmSync(repoPath, { recursive: true, force: true });
      throw new Error(gitFailureMessage(config, cloneArgs, cloneResult));
    }
    freshlyCloned = true;
  }

  const originResult = gitExec(config, repoPath, ['remote', 'get-url', 'origin']);
  if (originResult.status !== 0) {
    runGit(config, repoPath, ['remote', 'add', 'origin', remoteUrl]);
  } else if ((originResult.stdout || '').trim() !== remoteUrl) {
    runGit(config, repoPath, ['remote', 'set-url', 'origin', remoteUrl]);
  }
  // Keep fetch and push URLs aligned with the configured remote.
  runGit(config, repoPath, ['remote', 'set-url', '--push', 'origin', remoteUrl]);

  try {
    fetchRemoteBaseBranch(config, repoPath);
  } catch (error) {
    if (freshlyCloned) fs.rmSync(repoPath, { recursive: true, force: true });
    throw error;
  }

  ensureSharedRepoFiles(config, repoPath);
  return repoPath;
}

export function ensureTestRepo(config: Config): string {
  const baseBranch = (config.testRepoBaseBranch || 'main').trim() || 'main';
  if (config.deliveryMode === 'remote') {
    assertSafeBranchName(baseBranch);
    ensureRuntimeDirs(config);
    return ensureRemoteTestRepo(config);
  }

  const templatePath = config.testRepoTemplatePath;
  if (!fs.existsSync(templatePath) || !fs.statSync(templatePath).isDirectory()) {
    throw new Error(`Test repository template not found: ${templatePath}`);
  }
  assertSafeBranchName(baseBranch);

  ensureRuntimeDirs(config);

  const hasRepo = fs.existsSync(path.join(config.testRepoPath, '.git'));
  if (!hasRepo) {
    fs.rmSync(config.testRepoPath, { recursive: true, force: true });
    copyTemplate(templatePath, config.testRepoPath);
    runGit(config, config.testRepoPath, ['init']);
    runGit(config, config.testRepoPath, ['symbolic-ref', 'HEAD', `refs/heads/${baseBranch}`]);
    runGit(config, config.testRepoPath, ['config', 'user.name', config.gitAuthorName || DEFAULT_GIT_USER_NAME]);
    runGit(config, config.testRepoPath, ['config', 'user.email', config.gitAuthorEmail || DEFAULT_GIT_USER_EMAIL]);
  }

  ensureExcludeEntry(config.testRepoPath, ['test_assets.yaml', 'node_modules', 'node_modules/']);
  linkSharedDependencies(templatePath, path.join(config.testRepoPath, 'node_modules'));

  // Ensure the canonical test_assets.yaml exists and is initialized from template/defaults.
  ensureCanonicalTestAssets(config, config.testRepoPath);

  if (!hasRepo) {
    runGit(config, config.testRepoPath, ['add', '-A']);
    const staged = runGit(config, config.testRepoPath, ['diff', '--cached', '--name-only']);
    if (staged) {
      runGit(config, config.testRepoPath, ['commit', '-m', 'chore: initialize E2E test repository']);
    }
  }

  // Ensure initial commit exists even if the template was empty.
  if (!gitSucceeds(config, config.testRepoPath, ['rev-parse', '--verify', 'HEAD'])) {
    fs.writeFileSync(path.join(config.testRepoPath, '.gitkeep'), '', 'utf8');
    runGit(config, config.testRepoPath, ['add', '-A']);
    runGit(config, config.testRepoPath, ['commit', '-m', 'chore: initialize E2E test repository']);
  }

  return config.testRepoPath;
}

export function prepareWorkspace(config: Config, requestId: string): PreparedWorkspace {
  assertSafeRequestId(requestId);
  const repoPath = ensureTestRepo(config);
  const branch = `ai/${requestId}`;
  const workspacePath = path.join(config.workspaceRoot, requestId);
  const baseBranch = (config.testRepoBaseBranch || 'main').trim() || 'main';

  if (fs.existsSync(workspacePath)) {
    const isWorktree = fs.existsSync(path.join(workspacePath, '.git'));
    if (!isWorktree) {
      const entries = fs.readdirSync(workspacePath);
      if (entries.length > 0) {
        throw new Error(`Workspace path exists and is not a git worktree: ${workspacePath}`);
      }
      fs.rmdirSync(workspacePath);
    }
  }

  if (!fs.existsSync(workspacePath)) {
    runGit(config, repoPath, ['worktree', 'prune'], true);
    const branchExists = gitSucceeds(config, repoPath, ['rev-parse', '--verify', 'refs/heads/' + branch]);
    if (branchExists) {
      runGit(config, repoPath, ['worktree', 'add', workspacePath, branch]);
    } else {
      let base: string;
      if (config.deliveryMode === 'remote') {
        // Fetch immediately before creating the branch so new work starts from latest origin/<base>.
        base = fetchRemoteBaseBranch(config, repoPath);
      } else {
        base = gitSucceeds(config, repoPath, ['rev-parse', '--verify', `refs/heads/${baseBranch}`])
          ? `refs/heads/${baseBranch}`
          : gitSucceeds(config, repoPath, ['rev-parse', '--verify', 'refs/heads/main'])
            ? 'refs/heads/main'
            : 'HEAD';
      }
      runGit(config, repoPath, ['worktree', 'add', '-b', branch, workspacePath, base]);
    }
  } else {
    const currentBranch = runGit(config, workspacePath, ['rev-parse', '--abbrev-ref', 'HEAD'], true);
    if (currentBranch && currentBranch !== branch) {
      throw new Error(
        `Workspace ${workspacePath} is on branch ${currentBranch}, expected ${branch}`,
      );
    }
  }

  // Canonical test assets are copied untracked into the workspace and ignored by git.
  const canonicalAssets = fs.existsSync(config.testAssetsPath)
    ? config.testAssetsPath
    : path.join(repoPath, 'test_assets.yaml');
  const workspaceAssets = path.join(workspacePath, 'test_assets.yaml');
  if (!fs.existsSync(workspaceAssets)) {
    fs.copyFileSync(canonicalAssets, workspaceAssets);
    fs.chmodSync(workspaceAssets, 0o600);
  }
  // Validate the copied file early; this catches a corrupt/invalid canonical config before spawning Pi.
  readTestAssetsFile(workspaceAssets, false, getEffectiveAllowedHosts(config));

  const sharedDependenciesLinked = linkSharedDependencies(
    repoPath,
    path.join(workspacePath, 'node_modules'),
  );

  return {
    branch,
    workspacePath,
    testAssetsPath: workspaceAssets,
    sharedDependenciesLinked,
  };
}

export function getWorkspaceChangedFiles(config: Config, workspacePath: string): string[] {
  const staged = runGit(config, workspacePath, ['diff', '--cached', '--name-only'], true);
  const unstaged = runGit(config, workspacePath, ['diff', '--name-only'], true);
  const untracked = runGit(
    config,
    workspacePath,
    ['ls-files', '--others', '--exclude-standard'],
    true,
  );
  return [...new Set([...staged.split('\n'), ...unstaged.split('\n'), ...untracked.split('\n')])]
    .map((line) => line.trim())
    .filter(Boolean);
}

export function commitWorkspace(
  config: Config,
  requestId: string,
  kind: string,
  workspacePath: string,
): LocalCommitResult {
  // test_assets.yaml is ignored via .gitignore and .git/info/exclude, so git add -A skips it.
  runGit(config, workspacePath, ['add', '-A']);
  const staged = runGit(config, workspacePath, ['diff', '--cached', '--name-only']);
  const branch = runGit(config, workspacePath, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!staged) {
    return {
      committed: false,
      sha: null,
      branch,
      message: 'No test repository changes to commit',
    };
  }
  const message = `ai(${kind}): ${requestId}`;
  runGit(config, workspacePath, [
    '-c',
    `user.name=${config.gitAuthorName || DEFAULT_GIT_USER_NAME}`,
    '-c',
    `user.email=${config.gitAuthorEmail || DEFAULT_GIT_USER_EMAIL}`,
    'commit',
    '-m',
    message,
  ]);
  const sha = runGit(config, workspacePath, ['rev-parse', 'HEAD']);
  return { committed: true, sha, branch, message };
}

function copyTestAssetsIntoWorkspace(
  workerTestAssetsPath: string | undefined,
  config: Config,
  targetWorkspace: string,
): string {
  const candidates = [workerTestAssetsPath, config.testAssetsPath].filter(
    (value): value is string => Boolean(value),
  );
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      const target = path.join(targetWorkspace, 'test_assets.yaml');
      fs.copyFileSync(candidate, target);
      fs.chmodSync(target, 0o600);
      readTestAssetsFile(target, false, getEffectiveAllowedHosts(config));
      return target;
    }
  }
  throw new Error('Unable to copy test_assets.yaml into the review workspace');
}

export function getWorkspaceHead(config: Config, workspacePath: string): string {
  return runGit(config, workspacePath, ['rev-parse', 'HEAD']);
}

export function getCommitInspection(
  config: Config,
  workspacePath: string,
  commitSha: string,
): { changedFiles: string[]; stat: string } {
  const stat = runGit(
    config,
    workspacePath,
    ['show', '--stat', '--oneline', '--no-renames', commitSha],
    true,
  );
  const names = runGit(
    config,
    workspacePath,
    ['show', '--pretty=format:', '--name-only', '--no-renames', commitSha],
    true,
  );
  const changedFiles = names
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  return { changedFiles, stat };
}

export function prepareReviewWorkspace(
  config: Config,
  requestId: string,
  attempt: number,
  baseRef: string,
  workerTestAssetsPath?: string,
): PreparedReviewWorkspace {
  assertSafeRequestId(requestId);
  const repoPath = ensureTestRepo(config);
  const workspacePath = path.resolve(
    config.reviewWorkspaceRoot,
    requestId,
    `attempt-${attempt}`,
  );
  if (fs.existsSync(workspacePath)) {
    runGit(config, repoPath, ['worktree', 'remove', '--force', workspacePath], true);
    fs.rmSync(workspacePath, { recursive: true, force: true });
    runGit(config, repoPath, ['worktree', 'prune'], true);
  }
  fs.mkdirSync(path.dirname(workspacePath), { recursive: true });
  runGit(config, repoPath, ['worktree', 'add', '--detach', workspacePath, baseRef]);
  const testAssetsPath = copyTestAssetsIntoWorkspace(
    workerTestAssetsPath,
    config,
    workspacePath,
  );
  const sharedDependenciesLinked = linkSharedDependencies(
    repoPath,
    path.join(workspacePath, 'node_modules'),
  );
  return { workspacePath, testAssetsPath, sharedDependenciesLinked, baseRef };
}

export function cleanupReviewWorkspace(
  config: Config,
  workspacePath: string | null | undefined,
): void {
  if (!workspacePath) return;
  try {
    if (fs.existsSync(config.testRepoPath) && fs.existsSync(path.join(config.testRepoPath, '.git'))) {
      runGit(config, config.testRepoPath, ['worktree', 'remove', '--force', workspacePath], true);
      runGit(config, config.testRepoPath, ['worktree', 'prune'], true);
    }
  } catch {
    // fall through to filesystem cleanup
  }
  try {
    fs.rmSync(workspacePath, { recursive: true, force: true });
    const parent = path.dirname(workspacePath);
    const reviewRoot = path.resolve(config.reviewWorkspaceRoot);
    if (
      parent !== reviewRoot &&
      (parent === reviewRoot || parent.startsWith(`${reviewRoot}${path.sep}`)) &&
      fs.existsSync(parent) &&
      fs.readdirSync(parent).length === 0
    ) {
      fs.rmdirSync(parent);
    }
  } catch {
    // ignore cleanup errors
  }
}

export function commitExistsOnBranch(
  config: Config,
  testRepoPath: string,
  branch: string,
  sha: string,
): boolean {
  return gitSucceeds(config, testRepoPath, [
    'merge-base',
    '--is-ancestor',
    sha,
    `refs/heads/${branch}`,
  ]);
}
