import type { Config } from './config.js';
import type { DeliveryMode, DeliveryStatus } from './types.js';
import {
  assertSafeBranchName,
  ensureTestRepo,
  fetchRemoteBaseBranch,
  gitExec,
  gitSucceeds,
  redactSensitiveText,
  runGit,
  sanitizeRemoteUrl,
} from './workspace.js';

export interface DeliverApprovedWorkInput {
  requestId: string;
  branch: string | null;
  commitSha: string | null;
}

export interface DeliveryOutcome {
  status: DeliveryStatus;
  mode: DeliveryMode;
  targetBranch: string;
  remote: string | null;
  deliveredCommitSha: string | null;
  deliveredAt: string;
  error: string | null;
}

function safeError(config: Config, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const redacted = redactSensitiveText(config, message).trim();
  return redacted || 'Delivery failed';
}

function trimDetail(config: Config, text: string): string {
  return redactSensitiveText(config, text.trim());
}

function verifyLocalRequestCommit(
  config: Config,
  repoPath: string,
  branch: string,
  commitSha: string,
): string | null {
  if (!gitSucceeds(config, repoPath, ['rev-parse', '--verify', '--quiet', `${commitSha}^{commit}`])) {
    return `Approved commit ${commitSha} was not found in the test repository`;
  }
  if (
    !gitSucceeds(config, repoPath, [
      'rev-parse',
      '--verify',
      '--quiet',
      `refs/heads/${branch}^{commit}`,
    ])
  ) {
    return `Request branch '${branch}' was not found in the test repository`;
  }
  if (
    !gitSucceeds(config, repoPath, [
      'merge-base',
      '--is-ancestor',
      commitSha,
      `refs/heads/${branch}`,
    ])
  ) {
    return `Approved commit ${commitSha} is not contained in request branch '${branch}'`;
  }
  return null;
}

function mergeLocalBranch(
  config: Config,
  repoPath: string,
  input: DeliverApprovedWorkInput,
  targetBranch: string,
): string | null {
  const commitSha = input.commitSha!;
  const branch = input.branch || `ai/${input.requestId}`;
  const verifyError = verifyLocalRequestCommit(config, repoPath, branch, commitSha);
  if (verifyError) return verifyError;

  const targetRef = `refs/heads/${targetBranch}`;
  if (!gitSucceeds(config, repoPath, ['rev-parse', '--verify', '--quiet', `${targetRef}^{commit}`])) {
    return `Local target branch '${targetBranch}' was not found in the test repository`;
  }

  // Already reachable from the target branch: idempotent success.
  if (gitSucceeds(config, repoPath, ['merge-base', '--is-ancestor', commitSha, targetRef])) {
    return null;
  }

  const dirty = runGit(config, repoPath, ['status', '--porcelain', '--untracked-files=no'], true);
  if (dirty.trim()) {
    return `Local test repository has uncommitted tracked changes; refusing to merge into '${targetBranch}'`;
  }

  const currentRef = gitExec(config, repoPath, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const currentBranch = currentRef.status === 0 ? currentRef.stdout.trim() : '';
  if (currentBranch !== targetBranch) {
    const checkout = gitExec(config, repoPath, ['checkout', targetBranch]);
    if (checkout.status !== 0) {
      return `Unable to check out local target branch '${targetBranch}': ${trimDetail(
        config,
        checkout.stderr || checkout.stdout,
      )}`;
    }
  }

  if (!gitSucceeds(config, repoPath, ['merge-base', '--is-ancestor', targetRef, commitSha])) {
    return `Local fast-forward merge into '${targetBranch}' is not possible: '${targetBranch}' has diverged from approved commit ${commitSha.slice(0, 10)}`;
  }

  const merge = gitExec(config, repoPath, ['merge', '--ff-only', commitSha]);
  if (merge.status !== 0) {
    return `Local fast-forward merge into '${targetBranch}' failed: ${trimDetail(
      config,
      merge.stderr || merge.stdout,
    )}`;
  }
  return null;
}

function pushRemoteCommit(
  config: Config,
  repoPath: string,
  input: DeliverApprovedWorkInput,
  targetBranch: string,
): string | null {
  const remoteUrl = (config.testRepoRemoteUrl || '').trim();
  if (!remoteUrl) {
    return 'DELIVERY_MODE=remote requires TEST_REPO_REMOTE_URL (pre-existing remote repository with the base branch)';
  }
  const commitSha = input.commitSha!;
  const branch = input.branch || `ai/${input.requestId}`;
  const verifyError = verifyLocalRequestCommit(config, repoPath, branch, commitSha);
  if (verifyError) return verifyError;

  const origin = gitExec(config, repoPath, ['remote', 'get-url', 'origin']);
  if (origin.status !== 0 || !origin.stdout.trim()) {
    return `Remote repository origin is not configured for ${sanitizeRemoteUrl(remoteUrl)}`;
  }

  let originBaseRef: string;
  try {
    originBaseRef = fetchRemoteBaseBranch(config, repoPath);
  } catch (error) {
    return safeError(config, error);
  }

  // Already present on the remote base branch: idempotent success.
  if (gitSucceeds(config, repoPath, ['merge-base', '--is-ancestor', commitSha, originBaseRef])) {
    return null;
  }

  if (!gitSucceeds(config, repoPath, ['merge-base', '--is-ancestor', originBaseRef, commitSha])) {
    return `Remote base branch '${targetBranch}' has advanced or diverged from approved commit ${commitSha.slice(
      0,
      10,
    )} (non-fast-forward); refusing to force-push or auto-rebase`;
  }

  const pushArgs = ['push', 'origin', `${commitSha}:refs/heads/${targetBranch}`];
  const push = gitExec(config, repoPath, pushArgs);
  if (push.status !== 0) {
    const detail = trimDetail(config, push.stderr || push.stdout);
    return `Push to ${sanitizeRemoteUrl(remoteUrl)} branch '${targetBranch}' failed${
      detail ? `: ${detail}` : ''
    }`;
  }

  // Update local remote-tracking refs so subsequent worktrees base on the pushed commit.
  const fetch = gitExec(config, repoPath, ['fetch', '--prune', 'origin']);
  if (fetch.status !== 0) {
    // Push already succeeded; update the tracking ref directly so local state stays usable.
    gitExec(config, repoPath, ['update-ref', originBaseRef, commitSha]);
  }
  return null;
}

export function deliverApprovedWork(
  config: Config,
  input: DeliverApprovedWorkInput,
): DeliveryOutcome {
  const deliveredAt = new Date().toISOString();
  const mode: DeliveryMode = config.deliveryMode;
  const targetBranch = (config.testRepoBaseBranch || 'main').trim() || 'main';
  const remote = mode === 'remote' ? sanitizeRemoteUrl(config.testRepoRemoteUrl) : null;
  const commitSha = (input.commitSha || '').trim() || null;

  if (!commitSha) {
    return {
      status: 'not_applicable',
      mode,
      targetBranch,
      remote,
      deliveredCommitSha: null,
      deliveredAt,
      error: null,
    };
  }

  try {
    assertSafeBranchName(targetBranch);
    const repoPath = ensureTestRepo(config);
    const error =
      mode === 'local'
        ? mergeLocalBranch(config, repoPath, { ...input, commitSha }, targetBranch)
        : pushRemoteCommit(config, repoPath, { ...input, commitSha }, targetBranch);
    if (error) {
      return {
        status: 'failed',
        mode,
        targetBranch,
        remote,
        deliveredCommitSha: null,
        deliveredAt: new Date().toISOString(),
        error: safeError(config, error),
      };
    }
    return {
      status: mode === 'local' ? 'local_merged' : 'remote_pushed',
      mode,
      targetBranch,
      remote,
      deliveredCommitSha: commitSha,
      deliveredAt: new Date().toISOString(),
      error: null,
    };
  } catch (error) {
    return {
      status: 'failed',
      mode,
      targetBranch,
      remote,
      deliveredCommitSha: null,
      deliveredAt: new Date().toISOString(),
      error: safeError(config, error),
    };
  }
}
