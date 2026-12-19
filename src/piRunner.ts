import fs from 'node:fs';
import path from 'node:path';
import { collectConfigSecretValues, type Config } from './config.js';
import { getEffectiveAllowedHosts } from './allowedHosts.js';
import {
  AgentExecutionError,
  ArchitectExecutionError,
  ArchitectTimeoutError,
  PiExecutionError,
  WorkerCancelledError,
  WorkerTimeoutError,
} from './errors.js';
import { buildArchitectPrompt } from './prompts/architect.js';
import { buildWorkerPrompt } from './prompts/worker.js';
import { logger } from './logger.js';
import { runPiSubprocess } from './piSubprocess.js';
import {
  ResultValidationError,
  ReviewValidationError,
  parseResultJson,
  parseReviewJson,
  reviewContainsSecretValue,
  validateReviewResult,
  validateWorkerResult,
} from './result.js';
import {
  PlaywrightReportParseError,
  normalizeTestFile,
  parsePlaywrightReportText,
  type PlaywrightReportParseResult,
} from './playwrightReport.js';
import { buildRestrictedTestEnv } from './testEnv.js';
import { runTestCommand } from './testRunner.js';
import {
  collectCredentialValuesFromFile,
  readTestAssetsFile,
  redactSecrets,
} from './testAssets.js';
import type {
  AgentRunner,
  ArtifactInput,
  RequestRecord,
  ReviewOutput,
  TestRunInput,
  WorkerContext,
  WorkerOutput,
  WorkerRunOptions,
} from './types.js';
import {
  cleanupReviewWorkspace,
  commitWorkspace,
  getCommitInspection,
  getWorkspaceChangedFiles,
  getWorkspaceHead,
  prepareReviewWorkspace,
  prepareWorkspace,
} from './workspace.js';

function scanChangedFilesForSecrets(
  config: Config,
  workspacePath: string,
  secrets: string[],
): string | null {
  if (secrets.length === 0) return null;
  const files = getWorkspaceChangedFiles(config, workspacePath);
  for (const rel of files) {
    if (rel === 'test_assets.yaml' || rel.endsWith('test_assets.yaml')) continue;
    const fullPath = path.join(workspacePath, rel);
    try {
      const stat = fs.statSync(fullPath);
      if (!stat.isFile() || stat.size > 2_000_000) continue;
      const text = fs.readFileSync(fullPath, 'utf8');
      for (const secret of secrets) {
        if (secret && text.includes(secret)) {
          return rel;
        }
      }
    } catch {
      // ignore unreadable/binary files
    }
  }
  return null;
}

function readTextIfExists(filePath: string): string | null {
  try {
    return fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : null;
  } catch {
    return null;
  }
}

function persistArtifactCallback(
  callback: (artifact: ArtifactInput) => void,
  artifact: ArtifactInput,
): void {
  callback(artifact);
}

function redactJsonStrings(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map((item) => redactJsonStrings(item, redact));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = redactJsonStrings(item, redact);
    }
    return out;
  }
  return value;
}

function validateParsedTestLinks(input: {
  output: WorkerOutput;
  parsed: PlaywrightReportParseResult;
  workspacePath: string;
  emit: (type: string, message?: string, data?: unknown) => void;
  redact: (text: string) => string;
}): void {
  const { output, parsed, workspacePath, emit, redact } = input;
  const links = output.tests || [];
  if (links.length === 0) return;
  const parsedKeys = new Set(
    parsed.results.map((result) => `${result.testFile}\u0000${result.testName}`),
  );
  const invalidLinks: Array<{
    scenarioId: string;
    testFile: string;
    testName: string;
    reason: string;
  }> = [];
  for (const link of links) {
    const normalizedFile = normalizeTestFile(link.testFile, workspacePath);
    let fileExists = false;
    if (normalizedFile) {
      const fullPath = path.join(workspacePath, normalizedFile);
      try {
        fileExists = fs.statSync(fullPath).isFile();
      } catch {
        fileExists = false;
      }
    }
    if (!fileExists) {
      invalidLinks.push({
        scenarioId: link.scenarioId,
        testFile: link.testFile,
        testName: link.testName,
        reason: 'test file does not exist in the workspace',
      });
      continue;
    }
    if (!parsedKeys.has(`${normalizedFile}\u0000${link.testName}`)) {
      invalidLinks.push({
        scenarioId: link.scenarioId,
        testFile: link.testFile,
        testName: link.testName,
        reason: 'no matching parsed Playwright test for this exact file and title',
      });
    }
  }
  if (invalidLinks.length === 0) return;

  const availableTestFiles = [...new Set(parsed.results.map((result) => result.testFile))];
  const availableTests = parsed.results.map(
    (result) => `${result.testFile} :: ${result.testName} [${result.status}]`,
  );
  const parsedErrors = parsed.errors;

  const invalidSummary = invalidLinks
    .slice(0, 20)
    .map(
      (link) =>
        `${link.scenarioId} -> ${link.testFile} :: ${link.testName} (${link.reason})`,
    )
    .join('; ');
  const parts = [
    `Invalid scenario-to-test link(s) (${invalidLinks.length}): ${invalidSummary}`,
    `Available parsed test files: ${
      availableTestFiles.length > 0 ? availableTestFiles.slice(0, 30).join(', ') : '(none)'
    }`,
    `Available parsed test titles: ${
      availableTests.length > 0 ? availableTests.slice(0, 60).join('; ') : '(none)'
    }`,
  ];
  if (parsedErrors.length > 0) {
    parts.push(`Parsed Playwright test errors: ${parsedErrors.slice(0, 10).join(' | ')}`);
  }
  let message = parts.join('. ');
  if (message.length > 6000) message = `${message.slice(0, 6000)}…`;
  message = redact(message);

  const safeInvalidLinks = invalidLinks.slice(0, 20).map((link) => ({
    scenarioId: link.scenarioId,
    testFile: redact(link.testFile),
    testName: redact(link.testName),
    reason: link.reason,
  }));
  const safeData = {
    invalidLinks: safeInvalidLinks,
    availableTestFiles: availableTestFiles.slice(0, 30).map(redact),
    availableTests: availableTests.slice(0, 60).map(redact),
    parsedErrors: parsedErrors.slice(0, 10).map(redact),
  };
  emit('test_links_invalid', message, safeData);
  throw new ResultValidationError(
    message,
    safeInvalidLinks.map(
      (link) => `${link.scenarioId}: ${link.testFile} :: ${link.testName} (${link.reason})`,
    ),
    true,
  );
}

export class PiCliRunner implements AgentRunner {
  constructor(private readonly config: Config) {}

  async runWorker(
    request: RequestRecord,
    context: WorkerContext,
    options: WorkerRunOptions = {},
  ): Promise<WorkerOutput> {
    const emit = (type: string, message?: string, data?: unknown) => {
      try {
        options.onEvent?.(type, message, data);
      } catch (error) {
        logger.warn('Pi runner event callback failed', { event: 'pi_event_callback_failed', error: error instanceof Error ? error.message : String(error) });
      }
    };
    const checkAborted = () => {
      if (options.signal?.aborted) {
        throw new WorkerCancelledError(
          `Worker cancelled before completion (${String(options.signal.reason || 'cancelled')})`,
        );
      }
    };

    const workspace = prepareWorkspace(this.config, request.id);
    emit('workspace_prepared', `Prepared test-repo worktree on ${workspace.branch}`, {
      branch: workspace.branch,
      workspacePath: workspace.workspacePath,
      sharedDependenciesLinked: workspace.sharedDependenciesLinked,
    });

    const requestArtifactDir = path.join(this.config.artifactsDir, request.id);
    fs.mkdirSync(requestArtifactDir, { recursive: true });
    const resultPath = path.join(requestArtifactDir, 'result.json');
    const eventLogPath = path.join(requestArtifactDir, 'pi-worker-events.jsonl');
    const stderrLogPath = path.join(requestArtifactDir, 'pi-worker-stderr.log');
    const testOutputPath = path.join(requestArtifactDir, 'test-output.log');
    const testStderrPath = path.join(requestArtifactDir, 'test-stderr.log');
    // A retry must never reuse a previous attempt's result file.
    fs.rmSync(resultPath, { force: true });

    const assetSecrets = collectCredentialValuesFromFile(workspace.testAssetsPath);
    const secrets = [
      ...new Set([...collectConfigSecretValues(this.config), ...assetSecrets]),
    ].sort((a, b) => b.length - a.length);
    const redact = (text: string) => redactSecrets(text, secrets);

    const prompt = redact(
      buildWorkerPrompt({
        request,
        context,
        workspace,
        resultPath,
      }),
    );
    for (const secret of secrets) {
      if (secret && prompt.includes(secret)) {
        throw new ResultValidationError(
          'Credential/secret values must not be included in Pi prompts',
          [],
          false,
        );
      }
    }

    const sessionId =
      request.attempt <= 1 ? request.id : `${request.id}-attempt-${request.attempt}`;
    fs.mkdirSync(this.config.piSessionDir, { recursive: true });

    checkAborted();

    emit(
      'pi_started',
      `Started Pi worker (${this.config.piProvider}/${this.config.piModel})`,
      {
        provider: this.config.piProvider,
        model: this.config.piModel,
        sessionId,
        workspacePath: workspace.workspacePath,
        resultPath,
        eventLogPath,
        stderrLogPath,
      },
    );

    const outcome = await runPiSubprocess({
      config: this.config,
      sessionId,
      prompt,
      cwd: workspace.workspacePath,
      extraEnv: {
        AIN_MANAGER_ROLE: 'worker',
        AIN_MANAGER_REQUEST_ID: request.id,
        AIN_MANAGER_REQUEST_KIND: request.kind,
        AIN_MANAGER_ARTIFACTS_DIR: this.config.artifactsDir,
        AIN_MANAGER_RESULT_PATH: resultPath,
        AIN_MANAGER_WORKSPACE_PATH: workspace.workspacePath,
        AIN_MANAGER_TEST_ASSETS_PATH: workspace.testAssetsPath,
      },
      eventLogPath,
      stderrLogPath,
      timeoutSeconds: this.config.piWorkerTimeoutSeconds,
      signal: options.signal,
      redact,
    });

    const baseData = {
      branch: workspace.branch,
      workspacePath: workspace.workspacePath,
      sessionId,
      exitCode: outcome.exitCode,
      signal: outcome.signal,
      durationMs: outcome.durationMs,
      eventCount: outcome.eventCount,
      invalidJsonLines: outcome.invalidJsonLines,
      eventLogPath,
      stderrLogPath,
    };

    if (outcome.cancelled) {
      emit('pi_cancelled', `Pi worker process group cancelled (${outcome.cancelReason})`, baseData);
      throw new WorkerCancelledError(`Pi worker cancelled (${outcome.cancelReason})`);
    }
    if (outcome.timedOut) {
      const seconds = this.config.piWorkerTimeoutSeconds;
      emit('pi_timed_out', `Pi worker timed out after ${seconds}s and its process group was killed`, baseData);
      throw new WorkerTimeoutError(`Pi worker timed out after ${seconds}s`);
    }
    if (outcome.spawnError) {
      const message = redact(`Failed to start Pi CLI (${this.config.piCommand}): ${outcome.spawnError.message}`);
      emit('pi_error', message, baseData);
      throw new PiExecutionError(message, { retryable: true, cause: outcome.spawnError });
    }
    if (outcome.exitCode !== 0) {
      const message = `Pi exited with code ${outcome.exitCode ?? 'null'}${outcome.signal ? ` (signal ${outcome.signal})` : ''}`;
      emit('pi_error', message, { ...baseData, finalStopReason: outcome.finalStopReason });
      throw new PiExecutionError(message, { retryable: true });
    }
    if (outcome.settledAborted) {
      emit('pi_error', 'Pi reported agent_settled.aborted=true', baseData);
      throw new PiExecutionError('Pi run was aborted (agent_settled.aborted=true)', {
        retryable: true,
      });
    }
    if (outcome.finalStopReason === 'error' || outcome.finalStopReason === 'aborted') {
      const detail = outcome.finalErrorMessage
        ? `: ${redact(outcome.finalErrorMessage)}`
        : '';
      const message = `Pi assistant response ended with stopReason=${outcome.finalStopReason}${detail}`;
      emit('pi_error', message, { ...baseData, stopReason: outcome.finalStopReason });
      throw new PiExecutionError(message, {
        retryable: outcome.finalStopReason !== 'aborted',
      });
    }
    if (!outcome.finalAssistantSeen) {
      const message = 'Pi did not emit a final assistant message';
      emit('pi_error', message, baseData);
      throw new PiExecutionError(message, { retryable: true });
    }

    emit('pi_finished', 'Pi worker finished', {
      ...baseData,
      stopReason: outcome.finalStopReason,
      toolEvents: outcome.toolEvents,
      finalAssistantPreview: redact(outcome.finalAssistantText.slice(0, 300)),
    });

    if (!fs.existsSync(resultPath)) {
      const message = `Missing result.json at ${resultPath}`;
      emit('result_invalid', message, { resultPath });
      throw new ResultValidationError(message);
    }
    const resultText = fs.readFileSync(resultPath, 'utf8');
    for (const secret of secrets) {
      if (secret && resultText.includes(secret)) {
        fs.writeFileSync(resultPath, redact(resultText), 'utf8');
        emit('result_invalid', 'result.json contains credential values or manager secrets', {
          resultPath,
        });
        throw new ResultValidationError(
          'Credential values or manager secrets must not be written to result.json',
          [],
          false,
        );
      }
    }
    let rawResult: unknown;
    try {
      rawResult = parseResultJson(resultText);
    } catch (error) {
      emit('result_invalid', error instanceof Error ? error.message : String(error), {
        resultPath,
      });
      throw error;
    }
    let output: WorkerOutput;
    try {
      output = validateWorkerResult(request, rawResult, context);
    } catch (error) {
      emit('result_invalid', error instanceof Error ? error.message : String(error), {
        resultPath,
      });
      throw error;
    }
    emit('result_validated', 'Validated structured result.json', {
      resultPath,
      summary: output.summary,
    });

    const leakedFile = scanChangedFilesForSecrets(this.config, workspace.workspacePath, secrets);
    if (leakedFile) {
      try {
        const leakedPath = path.join(workspace.workspacePath, leakedFile);
        const stat = fs.statSync(leakedPath);
        if (stat.isFile() && stat.size <= 2_000_000) {
          fs.writeFileSync(leakedPath, redact(fs.readFileSync(leakedPath, 'utf8')), 'utf8');
        }
      } catch {
        // best-effort redaction of leaked workspace file
      }
      emit('result_invalid', `Test code contains credential values or manager secrets: ${leakedFile}`, {
        file: leakedFile,
      });
      throw new ResultValidationError(
        `Credential values or manager secrets must not be written to test files (${leakedFile})`,
        [],
        false,
      );
    }

    checkAborted();

    const testCommand =
      (typeof request.input.test_command === 'string' && request.input.test_command.trim()) ||
      (typeof context.project.config.testCommand === 'string' &&
      context.project.config.testCommand.trim()) ||
      this.config.testCommand;
    const projectTimeout = context.project.config.testTimeoutSeconds;
    const testTimeoutSeconds =
      typeof projectTimeout === 'number' && Number.isFinite(projectTimeout) && projectTimeout > 0
        ? projectTimeout
        : this.config.testTimeoutSeconds;

    const reportPath = path.join(
      requestArtifactDir,
      `playwright-report-attempt-${request.attempt}.json`,
    );
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    fs.rmSync(reportPath, { force: true });

    const testEnv = buildRestrictedTestEnv({
      projectTestEnvKeys: context.project.config.testEnvKeys,
      globalTestEnvKeys: this.config.testEnvKeys,
      testEnvFile: this.config.testEnvFile,
      provider: this.config.piProvider,
      sourceEnv: process.env,
      managerEnv: {
        PLAYWRIGHT_JSON_OUTPUT_FILE: reportPath,
        TEST_ASSETS_PATH: workspace.testAssetsPath,
      },
    });
    const testSecrets = [...new Set([...secrets, ...testEnv.configuredValues])].sort((a, b) =>
      b.length - a.length,
    );
    const testRedact = (text: string) => redactSecrets(text, testSecrets);

    if (testEnv.missingKeys.length > 0) {
      emit(
        'test_env_missing_keys',
        testRedact(
          `Missing configured test environment key(s): ${testEnv.missingKeys.join(', ')} (no values were found; continuing)`,
        ),
        { missingKeys: testEnv.missingKeys },
      );
    }
    if (testEnv.forbiddenKeys.length > 0) {
      emit(
        'test_env_forbidden_keys',
        testRedact(
          `Ignored forbidden test environment key(s): ${testEnv.forbiddenKeys.join(', ')}`,
        ),
        { forbiddenKeys: testEnv.forbiddenKeys },
      );
    }

    emit('test_command_started', `Running test command: ${testRedact(testCommand)}`, {
      command: testRedact(testCommand),
      cwd: workspace.workspacePath,
      timeoutSeconds: testTimeoutSeconds,
      envKeys: testEnv.configuredKeys,
      reportPath,
    });
    const testResult = await runTestCommand({
      command: testCommand,
      cwd: workspace.workspacePath,
      timeoutSeconds: testTimeoutSeconds,
      signal: options.signal,
      secrets: testSecrets,
      env: testEnv.env,
    });
    fs.writeFileSync(testOutputPath, testResult.output, 'utf8');
    fs.writeFileSync(testStderrPath, testResult.stderr, 'utf8');
    emit(
      'test_command_finished',
      `Test command finished with exit code ${testResult.exitCode} (${testResult.status})`,
      {
        command: testResult.command,
        status: testResult.status,
        exitCode: testResult.exitCode,
        durationMs: testResult.durationMs,
        timedOut: testResult.timedOut,
        outputPath: testOutputPath,
        stderrPath: testStderrPath,
      },
    );

    let parsedReport: PlaywrightReportParseResult | null = null;
    let reportParseError: string | null = null;
    let reportArtifact: ArtifactInput | null = null;
    if (fs.existsSync(reportPath)) {
      const rawReportText = fs.readFileSync(reportPath, 'utf8');
      try {
        const parsed = parsePlaywrightReportText(rawReportText, {
          workspacePath: workspace.workspacePath,
        });
        parsedReport = {
          results: parsed.results.map((result) => ({
            ...result,
            testFile: testRedact(result.testFile),
            testName: testRedact(result.testName),
          })),
          summary: parsed.summary,
          errors: parsed.errors.map((message) => testRedact(message)),
        };
        if (testSecrets.some((secret) => secret && rawReportText.includes(secret))) {
          try {
            const safeJson = redactJsonStrings(JSON.parse(rawReportText), testRedact);
            fs.writeFileSync(reportPath, JSON.stringify(safeJson, null, 2), 'utf8');
          } catch {
            fs.writeFileSync(reportPath, testRedact(rawReportText), 'utf8');
          }
        }
        reportArtifact = {
          kind: 'playwright_report',
          title: 'Playwright JSON report',
          path: reportPath,
        };
        emit(
          'test_report_parsed',
          `Parsed Playwright JSON report: ${parsedReport.summary.total} test result(s)`,
          {
            reportPath,
            summary: parsedReport.summary,
            resultCount: parsedReport.results.length,
            errorCount: parsedReport.errors.length,
          },
        );
      } catch (error) {
        reportParseError = testRedact(
          error instanceof PlaywrightReportParseError
            ? error.message
            : error instanceof Error
              ? error.message
              : String(error),
        );
        if (testSecrets.some((secret) => secret && rawReportText.includes(secret))) {
          fs.writeFileSync(reportPath, testRedact(rawReportText), 'utf8');
        }
        reportArtifact = {
          kind: 'playwright_report',
          title: 'Playwright JSON report',
          path: reportPath,
        };
        emit(
          'test_report_invalid',
          `Playwright JSON report could not be parsed: ${reportParseError}`,
          { reportPath, error: reportParseError },
        );
      }
      if (reportArtifact) {
        try {
          if (typeof options.onArtifact === 'function') {
            // Register the raw report immediately so failed/retried attempts keep it too.
            persistArtifactCallback(options.onArtifact, reportArtifact);
          }
        } catch (error) {
          logger.warn('Pi runner report artifact callback failed', {
            event: 'pi_report_artifact_callback_failed',
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    } else {
      emit(
        'test_report_unavailable',
        `Playwright JSON report was not produced at ${reportPath}; continuing with exit-code-level test run results`,
        { reportPath },
      );
    }

    if (parsedReport && output.tests && output.tests.length > 0) {
      validateParsedTestLinks({
        output,
        parsed: parsedReport,
        workspacePath: workspace.workspacePath,
        emit,
        redact: testRedact,
      });
    }

    const testRun: TestRunInput = {
      command: testResult.command,
      status: testResult.status,
      exitCode: testResult.exitCode,
      output: testResult.output,
      stderr: testResult.stderr,
      durationMs: testResult.durationMs,
      startedAt: testResult.startedAt,
      finishedAt: testResult.finishedAt,
      results: parsedReport
        ? parsedReport.results.map((result) => ({
            testFile: result.testFile,
            testName: result.testName,
            status: result.status,
          }))
        : [],
    };

    checkAborted();
    const commit = commitWorkspace(
      this.config,
      request.id,
      request.kind,
      workspace.workspacePath,
    );
    if (commit.committed) {
      emit(
        'local_commit_created',
        `Created local commit ${commit.sha?.slice(0, 10)} on ${commit.branch}`,
        commit,
      );
    } else {
      emit('no_changes', 'No test repository changes to commit', {
        branch: commit.branch,
      });
    }

    const artifacts: ArtifactInput[] = [
      ...(output.artifacts || []),
      ...(reportArtifact ? [reportArtifact] : []),
      {
        kind: 'pi_events',
        title: 'Pi JSONL event log',
        path: eventLogPath,
      },
      {
        kind: 'pi_stderr',
        title: 'Pi stderr log',
        path: stderrLogPath,
      },
      {
        kind: 'result',
        title: 'Structured worker result',
        path: resultPath,
      },
      {
        kind: 'test_output',
        title: 'Test command output',
        path: testOutputPath,
      },
      {
        kind: 'test_stderr',
        title: 'Test command stderr',
        path: testStderrPath,
      },
    ];

    output.testRun = testRun;
    output.artifacts = artifacts;
    output.meta = {
      ...(output.meta || {}),
      runner: 'pi',
      provider: this.config.piProvider,
      model: this.config.piModel,
      branch: workspace.branch,
      workspacePath: workspace.workspacePath,
      sessionId,
      pi: {
        exitCode: outcome.exitCode,
        durationMs: outcome.durationMs,
        eventCount: outcome.eventCount,
        invalidJsonLines: outcome.invalidJsonLines,
        toolEvents: outcome.toolEvents,
        toolNames: outcome.toolNames,
        stopReason: outcome.finalStopReason,
        aborted: outcome.settledAborted,
        eventLogPath,
        stderrLogPath,
        resultPath,
      },
      commit,
      test: {
        command: testResult.command,
        status: testResult.status,
        exitCode: testResult.exitCode,
        durationMs: testResult.durationMs,
        timedOut: testResult.timedOut,
        outputPath: testOutputPath,
        reportPath: reportArtifact ? reportPath : null,
        reportParsed: parsedReport !== null,
        reportSummary: parsedReport?.summary ?? null,
        reportError: reportParseError,
        envKeys: testEnv.configuredKeys,
        missingEnvKeys: testEnv.missingKeys,
        ignoredEnvKeys: testEnv.forbiddenKeys,
      },
    };

    return output;
  }

  async runArchitect(
    request: RequestRecord,
    output: WorkerOutput,
    context: WorkerContext,
    options: WorkerRunOptions = {},
  ): Promise<ReviewOutput> {
    const emit = (type: string, message?: string, data?: unknown) => {
      try {
        options.onEvent?.(type, message, data);
      } catch (error) {
        logger.warn('Pi runner event callback failed', { event: 'pi_event_callback_failed', error: error instanceof Error ? error.message : String(error) });
      }
    };
    const recordArtifact = (artifact: ArtifactInput) => {
      try {
        options.onArtifact?.(artifact);
      } catch (error) {
        logger.warn('Pi runner artifact callback failed', { event: 'pi_artifact_callback_failed', error: error instanceof Error ? error.message : String(error) });
      }
    };

    const attempt = request.attempt;
    const workerWorkspacePath =
      request.workspacePath || path.join(this.config.workspaceRoot, request.id);
    const workerBranch = request.branch || `ai/${request.id}`;
    let baseRef = request.commitSha || '';
    if (!baseRef) {
      try {
        baseRef = getWorkspaceHead(this.config, workerWorkspacePath);
      } catch (error) {
        throw new ArchitectExecutionError(
          `Unable to resolve review base commit from worker workspace: ${error instanceof Error ? error.message : String(error)}`,
          { retryable: false, cause: error },
        );
      }
    }

    const workerAssetsPath = path.join(workerWorkspacePath, 'test_assets.yaml');
    const fallbackAssetsPath = fs.existsSync(workerAssetsPath)
      ? workerAssetsPath
      : this.config.testAssetsPath;
    const assetSecrets = collectCredentialValuesFromFile(fallbackAssetsPath);
    const secrets = [
      ...new Set([...collectConfigSecretValues(this.config), ...assetSecrets]),
    ].sort((a, b) => b.length - a.length);
    const redact = (text: string) => redactSecrets(text, secrets);

    const requestArtifactDir = path.resolve(this.config.artifactsDir, request.id);
    fs.mkdirSync(requestArtifactDir, { recursive: true });
    const reviewWorkspacePath = path.resolve(
      this.config.reviewWorkspaceRoot,
      request.id,
      `attempt-${attempt}`,
    );
    const reviewPath = path.join(requestArtifactDir, `review-attempt-${attempt}.json`);
    const workerArtifactPaths = {
      resultPath: path.join(requestArtifactDir, 'result.json'),
      eventsPath: path.join(requestArtifactDir, 'pi-worker-events.jsonl'),
      stderrPath: path.join(requestArtifactDir, 'pi-worker-stderr.log'),
      testOutputPath: path.join(requestArtifactDir, 'test-output.log'),
      testStderrPath: path.join(requestArtifactDir, 'test-stderr.log'),
    };
    const workerResultJson =
      readTextIfExists(workerArtifactPaths.resultPath) || JSON.stringify(output, null, 2);

    let commitInspection = { changedFiles: [] as string[], stat: '' };
    try {
      commitInspection = getCommitInspection(this.config, workerWorkspacePath, baseRef);
    } catch {
      // Inspection is best-effort context for the reviewer.
    }
    const meta = (output.meta || {}) as Record<string, any>;
    const metaChangedFiles = Array.isArray(meta.changedFiles)
      ? (meta.changedFiles as string[])
      : [];
    const changedFiles =
      commitInspection.changedFiles.length > 0
        ? commitInspection.changedFiles
        : metaChangedFiles;
    const testMeta = (meta.test || {}) as Record<string, any>;
    const testCommand =
      testMeta.command ||
      output.testRun?.command ||
      (typeof request.input.test_command === 'string' ? request.input.test_command : '') ||
      this.config.testCommand;
    const testStatus = testMeta.status || output.testRun?.status || 'not run';
    const testExitCode =
      testMeta.exitCode !== undefined ? testMeta.exitCode : output.testRun?.exitCode ?? 'n/a';
    const testOutputExcerpt =
      readTextIfExists(workerArtifactPaths.testOutputPath) ||
      output.testRun?.output ||
      '';
    let testAssets = null as ReturnType<typeof readTestAssetsFile> | null;
    try {
      testAssets = readTestAssetsFile(fallbackAssetsPath, false, getEffectiveAllowedHosts(this.config));
    } catch {
      testAssets = null;
    }

    const previousReviews = (context.reviews || []).filter(
      (review) => review.attempt < request.attempt,
    );
    const prompt = redact(
      buildArchitectPrompt({
        request,
        context,
        workerOutput: output,
        reviewWorkspacePath,
        reviewPath,
        workerBranch,
        commitSha: request.commitSha || baseRef,
        changedFiles,
        commitStat: commitInspection.stat,
        workerResultJson,
        testCommand,
        testStatus,
        testExitCode,
        testOutputPath: workerArtifactPaths.testOutputPath,
        testOutputExcerpt,
        previousReviews,
        workerArtifacts: workerArtifactPaths,
        testAssets,
      }),
    );

    const maxProcessAttempts = Math.max(1, Math.floor(this.config.architectProcessAttempts));
    const baseSessionId = `architect-${request.id}-attempt-${attempt}`;

    for (let processAttempt = 1; processAttempt <= maxProcessAttempts; processAttempt += 1) {
      const sessionId =
        processAttempt === 1 ? baseSessionId : `${baseSessionId}-p${processAttempt}`;
      const eventLogPath = path.join(
        requestArtifactDir,
        processAttempt === 1
          ? `pi-architect-attempt-${attempt}-events.jsonl`
          : `pi-architect-attempt-${attempt}-p${processAttempt}-events.jsonl`,
      );
      const stderrLogPath = path.join(
        requestArtifactDir,
        processAttempt === 1
          ? `pi-architect-attempt-${attempt}-stderr.log`
          : `pi-architect-attempt-${attempt}-p${processAttempt}-stderr.log`,
      );

      try {
        if (processAttempt > 1 && fs.existsSync(reviewPath)) {
          const preservedPath = path.join(
            requestArtifactDir,
            `review-attempt-${attempt}-p${processAttempt - 1}.json`,
          );
          let preservedText = fs.readFileSync(reviewPath, 'utf8');
          if (reviewContainsSecretValue(preservedText, secrets)) {
            preservedText = redact(preservedText);
          }
          fs.writeFileSync(preservedPath, preservedText, 'utf8');
          recordArtifact({
            kind: 'review_json',
            title: `Architect review JSON (attempt ${attempt}, process ${processAttempt - 1})`,
            path: preservedPath,
          });
          fs.rmSync(reviewPath, { force: true });
        }

        if (options.signal?.aborted) {
          emit('architect_cancelled', `Architect cancelled before process start (${String(options.signal.reason || 'cancelled')})`, {
            processAttempt,
            sessionId,
          });
          throw new WorkerCancelledError(
            `Architect cancelled (${String(options.signal.reason || 'cancelled')})`,
          );
        }

        const reviewWorkspace = prepareReviewWorkspace(
          this.config,
          request.id,
          attempt,
          baseRef,
          fallbackAssetsPath,
        );
        fs.rmSync(reviewPath, { force: true });

        emit(
          'architect_started',
          `Started Pi architect (${this.config.piProvider}/${this.config.piModel})`,
          {
            provider: this.config.piProvider,
            model: this.config.piModel,
            processAttempt,
            sessionId,
            workspacePath: reviewWorkspace.workspacePath,
            reviewPath,
            eventLogPath,
            stderrLogPath,
            branch: workerBranch,
            baseRef,
          },
        );

        const outcome = await runPiSubprocess({
          config: this.config,
          sessionId,
          prompt,
          cwd: reviewWorkspace.workspacePath,
          extraEnv: {
            AIN_MANAGER_ROLE: 'architect',
            AIN_MANAGER_REQUEST_ID: request.id,
            AIN_MANAGER_REQUEST_KIND: request.kind,
            AIN_MANAGER_ARTIFACTS_DIR: this.config.artifactsDir,
            AIN_MANAGER_REVIEW_PATH: reviewPath,
            AIN_MANAGER_WORKSPACE_PATH: reviewWorkspace.workspacePath,
            AIN_MANAGER_TEST_ASSETS_PATH: reviewWorkspace.testAssetsPath,
            AIN_MANAGER_WORKER_WORKSPACE_PATH: workerWorkspacePath,
            AIN_MANAGER_ATTEMPT: String(attempt),
            AIN_MANAGER_PROCESS_ATTEMPT: String(processAttempt),
          },
          eventLogPath,
          stderrLogPath,
          timeoutSeconds: this.config.piArchitectTimeoutSeconds,
          signal: options.signal,
          redact,
        });

        if (fs.existsSync(eventLogPath)) {
          recordArtifact({
            kind: 'architect_events',
            title: `Architect JSONL event log (attempt ${attempt}${processAttempt > 1 ? `, process ${processAttempt}` : ''})`,
            path: eventLogPath,
          });
        }
        if (fs.existsSync(stderrLogPath)) {
          recordArtifact({
            kind: 'architect_stderr',
            title: `Architect stderr log (attempt ${attempt}${processAttempt > 1 ? `, process ${processAttempt}` : ''})`,
            path: stderrLogPath,
          });
        }

        let reviewHadSecret = false;
        if (fs.existsSync(reviewPath)) {
          const rawReviewText = fs.readFileSync(reviewPath, 'utf8');
          if (reviewContainsSecretValue(rawReviewText, secrets)) {
            reviewHadSecret = true;
            fs.writeFileSync(reviewPath, redact(rawReviewText), 'utf8');
          }
        }

        const baseData = {
          processAttempt,
          sessionId,
          workspacePath: reviewWorkspace.workspacePath,
          reviewPath,
          eventLogPath,
          stderrLogPath,
          exitCode: outcome.exitCode,
          signal: outcome.signal,
          durationMs: outcome.durationMs,
          eventCount: outcome.eventCount,
          invalidJsonLines: outcome.invalidJsonLines,
          baseRef,
        };

        if (outcome.cancelled) {
          emit(
            'architect_cancelled',
            `Architect process group cancelled (${outcome.cancelReason})`,
            baseData,
          );
          throw new WorkerCancelledError(`Architect cancelled (${outcome.cancelReason})`);
        }
        if (outcome.timedOut) {
          const seconds = this.config.piArchitectTimeoutSeconds;
          emit(
            'architect_timed_out',
            `Architect timed out after ${seconds}s and its process group was killed`,
            baseData,
          );
          throw new ArchitectTimeoutError(`Architect timed out after ${seconds}s`);
        }

        let processError: string | null = null;
        if (outcome.spawnError) {
          processError = redact(
            `Failed to start Pi CLI (${this.config.piCommand}): ${outcome.spawnError.message}`,
          );
        } else if (outcome.exitCode !== 0) {
          processError = `Pi architect exited with code ${outcome.exitCode ?? 'null'}${outcome.signal ? ` (signal ${outcome.signal})` : ''}`;
        } else if (outcome.settledAborted) {
          processError = 'Pi architect reported agent_settled.aborted=true';
        } else if (
          outcome.finalStopReason === 'error' ||
          outcome.finalStopReason === 'aborted'
        ) {
          const detail = outcome.finalErrorMessage
            ? `: ${redact(outcome.finalErrorMessage)}`
            : '';
          processError = `Pi architect assistant response ended with stopReason=${outcome.finalStopReason}${detail}`;
        } else if (!outcome.finalAssistantSeen) {
          processError = 'Pi architect did not emit a final assistant message';
        }

        emit(
          'architect_finished',
          processError
            ? `Architect process finished with error: ${processError}`
            : 'Pi architect finished',
          {
            ...baseData,
            ok: !processError,
            stopReason: outcome.finalStopReason,
            toolEvents: outcome.toolEvents,
            finalAssistantPreview: redact(outcome.finalAssistantText.slice(0, 300)),
            ...(processError ? { error: processError } : {}),
          },
        );

        if (processError) {
          emit('architect_error', processError, baseData);
          throw new ReviewValidationError(processError);
        }

        if (reviewHadSecret) {
          const message = 'review.json contains credential values or manager secrets';
          emit('review_invalid', message, { reviewPath, processAttempt });
          throw new ReviewValidationError(message);
        }
        if (!fs.existsSync(reviewPath)) {
          const message = `Missing review.json at ${reviewPath}`;
          emit('review_invalid', message, { reviewPath, processAttempt });
          throw new ReviewValidationError(message);
        }
        let reviewText = fs.readFileSync(reviewPath, 'utf8');
        if (reviewContainsSecretValue(reviewText, secrets)) {
          fs.writeFileSync(reviewPath, redact(reviewText), 'utf8');
          const message = 'review.json contains credential values or manager secrets';
          emit('review_invalid', message, { reviewPath, processAttempt });
          throw new ReviewValidationError(message);
        }
        let rawReview: unknown;
        try {
          rawReview = parseReviewJson(reviewText);
        } catch (error) {
          emit(
            'review_invalid',
            error instanceof Error ? error.message : String(error),
            { reviewPath, processAttempt },
          );
          throw error;
        }
        let review: ReviewOutput;
        try {
          review = validateReviewResult(rawReview, { secrets });
        } catch (error) {
          emit(
            'review_invalid',
            error instanceof Error ? error.message : String(error),
            { reviewPath, processAttempt },
          );
          throw error;
        }
        emit('review_validated', `Architect review validated: ${review.verdict}`, {
          reviewPath,
          processAttempt,
          verdict: review.verdict,
          summary: review.summary,
        });
        recordArtifact({
          kind: 'review_json',
          title: `Architect review JSON (attempt ${attempt})`,
          path: reviewPath,
        });
        return review;
      } catch (error) {
        if (error instanceof WorkerCancelledError || error instanceof ArchitectTimeoutError) {
          if (fs.existsSync(reviewPath)) {
            recordArtifact({
              kind: 'review_json',
              title: `Architect review JSON (attempt ${attempt})`,
              path: reviewPath,
            });
          }
          throw error;
        }
        const err = error instanceof Error ? error : new Error(String(error));
        const message = redact(err.message);
        if (processAttempt < maxProcessAttempts) {
          emit(
            'architect_retry',
            `Retrying architect process (${processAttempt + 1}/${maxProcessAttempts}) after failure: ${message}`,
            { processAttempt, nextProcessAttempt: processAttempt + 1, error: message },
          );
          continue;
        }
        if (fs.existsSync(reviewPath)) {
          recordArtifact({
            kind: 'review_json',
            title: `Architect review JSON (attempt ${attempt})`,
            path: reviewPath,
          });
        }
        throw new ArchitectExecutionError(
          `Architect failed after ${processAttempt} process attempt${processAttempt === 1 ? '' : 's'}: ${message}`,
          { retryable: false, cause: err },
        );
      } finally {
        cleanupReviewWorkspace(this.config, reviewWorkspacePath);
      }
    }

    throw new ArchitectExecutionError('Architect failed without producing a review', {
      retryable: false,
    });
  }
}

export { AgentExecutionError };
