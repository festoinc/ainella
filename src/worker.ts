import path from 'node:path';
import { collectConfigSecretValues, type Config } from './config.js';
import { redactDeepWithSecrets, redactValueWithSecrets } from './security.js';
import {
  addEvent,
  addReview,
  applyWorkerOutput,
  buildWorkerContext,
  claimNextQueued,
  completeApprovedRequest,
  failApprovedDelivery,
  getRequest,
  isTerminal,
  markFailedOrRequeueOnError,
  markReviewingRejected,
  nowIso,
  persistArtifacts,
  recoverOrphanedRequests,
  requeueForRetry,
  requeueForShutdown,
  setDraftResult,
  updateRequestRepository,
  type Db,
  type RecoverySummary,
} from './db.js';
import { deliverApprovedWork } from './delivery.js';
import { WorkerCancelledError } from './errors.js';
import { logger } from './logger.js';
import { LiveEventBus } from './liveEvents.js';
import { PiCliRunner } from './piRunner.js';
import type { AgentRunner, RequestRecord } from './types.js';
import { sanitizeRemoteUrl } from './workspace.js';

export function createAgentRunner(config: Config): AgentRunner {
  return new PiCliRunner(config);
}

export interface WorkerStatus {
  enabled: boolean;
  started: boolean;
  active: boolean;
  activeRequestId: string | null;
  activeStage: 'worker' | 'review' | null;
  activeAttempt: number | null;
  activeStartedAt: string | null;
  shutdownRequested: boolean;
  recovery: RecoverySummary | null;
}

export class Worker {
  private stopped = false;
  private loopPromise: Promise<void> | null = null;
  private wakeResolve: (() => void) | null = null;
  private active: {
    requestId: string;
    controller: AbortController;
    stage: 'worker' | 'review';
    attempt: number;
    startedAt: string;
  } | null = null;
  private recoverySummary: RecoverySummary | null = null;

  constructor(
    private readonly db: Db,
    private readonly runner: AgentRunner,
    private readonly config: Config,
    private readonly liveEvents: LiveEventBus = new LiveEventBus(),
  ) {}

  private emitLive(resource: string, requestId?: string | null): void {
    this.liveEvents.emit(resource, { requestId: requestId ?? null });
  }

  private persistArtifactsLive(
    requestId: string,
    projectId: string | null,
    artifacts: Parameters<typeof persistArtifacts>[3],
  ): void {
    persistArtifacts(this.db, requestId, projectId, artifacts, this.config.artifactsDir);
    if (artifacts && artifacts.length > 0) {
      this.emitLive('artifacts', requestId);
      this.emitLive('requests', requestId);
    }
  }

  start(): void {
    if (this.loopPromise || !this.config.workerEnabled) return;
    this.stopped = false;
    this.runStartupRecovery();
    this.loopPromise = this.loop();
    logger.info('Worker started', {
      event: 'worker_started',
      requestId: null,
      workerEnabled: this.config.workerEnabled,
      recovery: this.recoverySummary,
    });
    this.emitLive('status');
  }

  private runStartupRecovery(): void {
    try {
      const summary = recoverOrphanedRequests(this.db);
      this.recoverySummary = summary;
      if (summary.recovered > 0 || summary.failed > 0) {
        this.emitLive('requests');
        this.emitLive('status');
      }
      for (const item of summary.requeued) {
        logger.info('Recovery requeued orphaned request', {
          event: 'recovery_requeued',
          requestId: item.requestId,
          previousStatus: item.previousStatus,
          previousAttempt: item.previousAttempt,
          attempt: item.attempt,
          maxAttempts: item.maxAttempts,
        });
      }
      for (const item of summary.exhausted) {
        logger.warn('Recovery failed orphaned request after attempt exhaustion', {
          event: 'recovery_failed',
          requestId: item.requestId,
          previousStatus: item.previousStatus,
          attempt: item.attempt,
          maxAttempts: item.maxAttempts,
        });
      }
      if (summary.recovered > 0 || summary.failed > 0) {
        logger.warn('Recovered orphaned requests on startup', {
          event: 'recovery_completed',
          recovered: summary.recovered,
          failed: summary.failed,
          requeued: summary.requeued.map((item) => ({
            requestId: item.requestId,
            previousStatus: item.previousStatus,
            previousAttempt: item.previousAttempt,
            attempt: item.attempt,
          })),
          exhausted: summary.exhausted.map((item) => ({
            requestId: item.requestId,
            previousStatus: item.previousStatus,
            attempt: item.attempt,
          })),
        });
      } else {
        logger.info('Startup recovery completed with no orphaned requests', {
          event: 'recovery_completed',
          recovered: 0,
          failed: 0,
        });
      }
    } catch (error) {
      logger.error('Startup recovery failed', {
        event: 'recovery_failed',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.active) {
      logger.info('Graceful shutdown requested for active request', {
        event: 'shutdown_requested',
        requestId: this.active.requestId,
        attempt: this.active.attempt,
        stage: this.active.stage,
      });
      this.active.controller.abort('shutdown');
    }
    this.wake();
    if (this.loopPromise) {
      await this.loopPromise;
      this.loopPromise = null;
    }
    logger.info('Worker stopped', { event: 'worker_stopped' });
    this.emitLive('status');
  }

  wake(): void {
    if (this.wakeResolve) {
      const resolve = this.wakeResolve;
      this.wakeResolve = null;
      resolve();
    }
  }

  cancelActive(requestId: string): void {
    if (this.active && this.active.requestId === requestId) {
      this.active.controller.abort('cancelled');
    }
  }

  status(): WorkerStatus {
    return {
      enabled: this.config.workerEnabled,
      started: Boolean(this.loopPromise) && !this.stopped,
      active: Boolean(this.active),
      activeRequestId: this.active?.requestId ?? null,
      activeStage: this.active?.stage ?? null,
      activeAttempt: this.active?.attempt ?? null,
      activeStartedAt: this.active?.startedAt ?? null,
      shutdownRequested: this.stopped,
      recovery: this.recoverySummary,
    };
  }

  getRecoverySummary(): RecoverySummary | null {
    return this.recoverySummary;
  }

  private idle(): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.wakeResolve = null;
        resolve();
      }, this.config.workerPollMs);
      this.wakeResolve = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  private async loop(): Promise<void> {
    while (!this.stopped) {
      let request: RequestRecord | null = null;
      try {
        request = claimNextQueued(this.db);
      } catch (error) {
        logger.error('Worker claim failed', {
          event: 'worker_claim_failed',
          error: error instanceof Error ? error.message : String(error),
        });
      }
      if (request) {
        await this.process(request);
        continue;
      }
      await this.idle();
    }
  }

  private async process(request: RequestRecord): Promise<void> {
    const controller = new AbortController();
    const startedAt = nowIso();
    const startedMs = Date.now();
    this.active = {
      requestId: request.id,
      controller,
      stage: 'worker',
      attempt: request.attempt,
      startedAt,
    };
    const cancelPoll = setInterval(() => {
      try {
        const current = getRequest(this.db, request.id);
        if (!current || current.status === 'cancelled') {
          controller.abort('cancelled');
        }
      } catch {
        // ignore polling errors during shutdown
      }
    }, 150);
    cancelPoll.unref?.();

    logger.info('Worker processing request', {
      event: 'worker_request_started',
      requestId: request.id,
      kind: request.kind,
      attempt: request.attempt,
      maxAttempts: request.maxAttempts,
    });
    this.emitLive('requests', request.id);
    this.emitLive('status');

    const stageRef: { stage: 'worker' | 'review' } = { stage: 'worker' };
    const setStage = (nextStage: 'worker' | 'review') => {
      stageRef.stage = nextStage;
      if (this.active?.requestId === request.id) this.active.stage = nextStage;
      this.emitLive('requests', request.id);
      this.emitLive('status');
    };
    try {
      const branch = `ai/${request.id}`;
      updateRequestRepository(this.db, request.id, {
        branch,
        workspacePath: path.join(this.config.workspaceRoot, request.id),
      });
      const managerSecrets = collectConfigSecretValues(this.config);
      const emitEvent = (type: string, message?: string, data?: unknown) => {
        addEvent(
          this.db,
          request.id,
          type,
          message === undefined ? message : redactValueWithSecrets(message, managerSecrets),
          data === undefined ? data : redactDeepWithSecrets(data, managerSecrets),
        );
        this.emitLive('requests', request.id);
      };
      const context = buildWorkerContext(this.db, request);
      const output = await this.runner.runWorker(request, context, {
        signal: controller.signal,
        onEvent: emitEvent,
        onArtifact: (artifact) =>
          this.persistArtifactsLive(request.id, request.projectId, [artifact]),
      });
      let current = getRequest(this.db, request.id);
      if (!current || current.status === 'cancelled') return;
      if (current.status !== 'running') return;

      const meta = (output.meta || {}) as Record<string, any>;
      const commit = meta.commit as { sha?: string | null } | undefined;
      updateRequestRepository(this.db, request.id, {
        branch: typeof meta.branch === 'string' ? meta.branch : branch,
        workspacePath:
          typeof meta.workspacePath === 'string'
            ? meta.workspacePath
            : path.join(this.config.workspaceRoot, request.id),
        commitSha: commit?.sha ?? current.commitSha ?? null,
      });

      // Persist worker artifacts immediately so rejected/failed reviews keep them too.
      this.persistArtifactsLive(request.id, request.projectId, output.artifacts || []);
      this.emitLive('requests', request.id);

      setDraftResult(this.db, request.id, output);
      setStage('review');
      logger.info('Worker stage completed; starting architect review', {
        event: 'architect_started',
        requestId: request.id,
        kind: request.kind,
        attempt: request.attempt,
        workerDurationMs: Date.now() - startedMs,
      });

      current = getRequest(this.db, request.id);
      if (!current || current.status !== 'reviewing') return;

      const review = await this.runner.runArchitect(current, output, context, {
        signal: controller.signal,
        onEvent: emitEvent,
        onArtifact: (artifact) =>
          this.persistArtifactsLive(request.id, request.projectId, [artifact]),
      });
      current = getRequest(this.db, request.id);
      if (!current || current.status !== 'reviewing') return;

      const reviewId = addReview(this.db, request.id, current.attempt, review);
      this.emitLive('requests', request.id);
      this.emitLive('status');
      logger.info('Architect review completed', {
        event: 'architect_finished',
        requestId: request.id,
        kind: request.kind,
        attempt: current.attempt,
        verdict: review.verdict,
        durationMs: Date.now() - startedMs,
      });

      if (review.verdict === 'approved') {
        // Persist the review summary before applying output effects.
        this.db
          .prepare('UPDATE requests SET review_json = ?, updated_at = ? WHERE id = ?')
          .run(JSON.stringify(review), nowIso(), request.id);
        const fresh = getRequest(this.db, request.id)!;
        // Apply effects first, but keep status reviewing until delivery completes.
        applyWorkerOutput(this.db, fresh, output, this.config.artifactsDir);
        this.emitLive('requests', request.id);
        this.emitLive('scenarios');
        this.emitLive('test-runs');
        this.emitLive('artifacts', request.id);
        this.emitLive('status');

        const appliedRequest = getRequest(this.db, request.id);
        if (!appliedRequest || appliedRequest.status !== 'reviewing') return;
        const commitSha = appliedRequest.commitSha || commit?.sha || null;
        const targetBranch = (this.config.testRepoBaseBranch || 'main').trim() || 'main';
        const remote =
          this.config.deliveryMode === 'remote'
            ? sanitizeRemoteUrl(this.config.testRepoRemoteUrl)
            : null;
        if (commitSha) {
          addEvent(
            this.db,
            request.id,
            'delivery_started',
            `Delivering commit ${commitSha.slice(0, 10)} via ${this.config.deliveryMode} mode to ${targetBranch}`,
            {
              deliveryMode: this.config.deliveryMode,
              targetBranch,
              remote,
              branch: appliedRequest.branch || branch,
              commitSha,
            },
          );
        }
        logger.info('Delivery starting', {
          event: 'delivery_started',
          requestId: request.id,
          attempt: current.attempt,
          deliveryMode: this.config.deliveryMode,
          targetBranch,
          hasCommit: Boolean(commitSha),
        });
        const outcome = deliverApprovedWork(this.config, {
          requestId: request.id,
          branch: appliedRequest.branch || branch,
          commitSha,
        });
        const delivery = {
          status: outcome.status,
          mode: outcome.mode,
          targetBranch: outcome.targetBranch,
          remote: outcome.remote,
          deliveredCommitSha: outcome.deliveredCommitSha,
          deliveredAt: outcome.deliveredAt,
          error: outcome.error,
        };
        this.emitLive('requests', request.id);
        this.emitLive('status');
        if (outcome.status === 'failed') {
          failApprovedDelivery(this.db, request.id, delivery);
          logger.error('Delivery failed', {
            event: 'delivery_failed',
            requestId: request.id,
            attempt: current.attempt,
            deliveryStatus: outcome.status,
            deliveryMode: outcome.mode,
            error: outcome.error,
          });
        } else {
          completeApprovedRequest(this.db, request.id, output.summary, delivery);
          logger.info('Delivery completed', {
            event: 'delivery_completed',
            requestId: request.id,
            attempt: current.attempt,
            deliveryStatus: outcome.status,
            deliveryMode: outcome.mode,
          });
          logger.info('Request approved and delivered', {
            event: 'request_approved',
            requestId: request.id,
            kind: request.kind,
            attempt: current.attempt,
            deliveryStatus: outcome.status,
            deliveryMode: outcome.mode,
            durationMs: Date.now() - startedMs,
          });
        }
        this.emitLive('requests', request.id);
        this.emitLive('status');
        return;
      }

      if (review.verdict === 'changes_requested') {
        if (current.attempt < current.maxAttempts) {
          requeueForRetry(this.db, current, review, reviewId);
          this.emitLive('requests', request.id);
          this.emitLive('status');
          logger.info('Architect requested changes; retry scheduled', {
            event: 'retry_scheduled',
            requestId: request.id,
            attempt: current.attempt + 1,
            maxAttempts: current.maxAttempts,
          });
          this.wake();
        } else {
          markReviewingRejected(this.db, request.id, review);
          this.emitLive('requests', request.id);
          this.emitLive('status');
          logger.warn('Architect requested changes; retry attempts exhausted', {
            event: 'request_rejected',
            requestId: request.id,
            attempt: current.attempt,
            reason: 'changes_requested',
          });
        }
        return;
      }

      markReviewingRejected(this.db, request.id, review);
      this.emitLive('requests', request.id);
      this.emitLive('status');
      logger.warn('Architect rejected request', {
        event: 'request_rejected',
        requestId: request.id,
        attempt: current.attempt,
        reason: 'rejected',
      });
    } catch (error) {
      const current = getRequest(this.db, request.id);
      if (current?.status === 'cancelled' || (current && isTerminal(current.status))) {
        logger.info('Request reached terminal/cancelled state during processing', {
          event: 'request_cancelled_or_terminal',
          requestId: request.id,
          status: current.status,
          attempt: current.attempt,
        });
        return;
      }
      const abortReason = controller.signal.aborted
        ? String(controller.signal.reason || 'aborted')
        : '';
      if (abortReason === 'shutdown' || (this.stopped && abortReason !== 'cancelled')) {
        const requeued = requeueForShutdown(this.db, request.id);
        if (requeued?.status === 'queued') {
          this.emitLive('requests', request.id);
          this.emitLive('status');
          logger.info('Active request requeued for shutdown', {
            event: 'requeued_for_shutdown',
            requestId: request.id,
            attempt: requeued.attempt,
            maxAttempts: requeued.maxAttempts,
            previousStage: stageRef.stage,
          });
        }
        return;
      }
      if (abortReason === 'cancelled') {
        // Explicit cancel_request updates the DB state first; never overwrite it.
        return;
      }
      const rawErr = error instanceof Error ? error : new Error(String(error));
      const managerSecrets = collectConfigSecretValues(this.config);
      const safeMessage = redactValueWithSecrets(rawErr.message, managerSecrets);
      const err = Object.assign(new Error(safeMessage), {
        retryable: (rawErr as { retryable?: boolean }).retryable,
      });
      logger.error('Worker request failed', {
        event: 'worker_request_failed',
        requestId: request.id,
        kind: request.kind,
        attempt: request.attempt,
        stage: stageRef.stage,
        error: safeMessage,
        durationMs: Date.now() - startedMs,
      });
      // Architect-stage failures must never rerun the worker; they are terminal failures
      // after the bounded architect process retries.
      markFailedOrRequeueOnError(this.db, request.id, err, {
        allowRetry: stageRef.stage !== 'review',
      });
      const updated = getRequest(this.db, request.id);
      this.emitLive('requests', request.id);
      this.emitLive('status');
      if (updated && !isTerminal(updated.status) && updated.status === 'queued') {
        addEvent(this.db, request.id, 'retry_scheduled', `Attempt ${updated.attempt} queued`);
        logger.info('Worker error scheduled retry', {
          event: 'retry_scheduled',
          requestId: request.id,
          attempt: updated.attempt,
          maxAttempts: updated.maxAttempts,
        });
        this.wake();
      }
    } finally {
      clearInterval(cancelPoll);
      if (this.active?.requestId === request.id) this.active = null;
      this.emitLive('status');
    }
  }
}
