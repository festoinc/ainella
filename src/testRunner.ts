import { spawn } from 'node:child_process';
import { WorkerCancelledError } from './errors.js';
import { killProcessGroup } from './processControl.js';

export interface TestCommandResult {
  command: string;
  status: 'passed' | 'failed';
  exitCode: number;
  stdout: string;
  stderr: string;
  output: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  timedOut: boolean;
  cancelled: boolean;
}

export interface RunTestCommandOptions {
  command: string;
  cwd: string;
  timeoutSeconds: number;
  env?: NodeJS.ProcessEnv;
  secrets?: string[];
  signal?: AbortSignal;
  redact?: (text: string) => string;
}

function redactAll(text: string, secrets: string[]): string {
  if (!text || secrets.length === 0) return text;
  let out = text;
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join('[REDACTED]');
  }
  return out;
}

export function runTestCommand(options: RunTestCommandOptions): Promise<TestCommandResult> {
  const redact = options.redact || ((text: string) => redactAll(text, options.secrets || []));
  const started = Date.now();
  const startedAt = new Date(started).toISOString();

  return new Promise<TestCommandResult>((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let timeoutTimer: NodeJS.Timeout | null = null;

    // Never inherit the full manager process environment: only the restricted
    // env explicitly constructed by the caller is exposed to the test command.
    const childEnv: NodeJS.ProcessEnv = options.env
      ? { ...options.env }
      : process.env.PATH
        ? { PATH: process.env.PATH }
        : {};
    const child = spawn(options.command, {
      cwd: options.cwd,
      env: childEnv,
      shell: true,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    const onAbort = () => {
      cancelled = true;
      killProcessGroup(child, 'SIGTERM');
    };

    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
      } else {
        options.signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    const timeoutMs = Math.max(1, options.timeoutSeconds * 1000);
    timeoutTimer = setTimeout(() => {
      timedOut = true;
      killProcessGroup(child, 'SIGTERM');
    }, timeoutMs);
    timeoutTimer.unref?.();

    const cleanup = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      options.signal?.removeEventListener('abort', onAbort);
    };

    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      const finished = Date.now();
      const safeStderr = redact(`Failed to start test command: ${error.message}\n${stderr}`);
      resolve({
        command: options.command,
        status: 'failed',
        exitCode: 127,
        stdout: redact(stdout),
        stderr: safeStderr,
        output: redact(stdout) + (safeStderr ? `\n${safeStderr}` : ''),
        startedAt,
        finishedAt: new Date(finished).toISOString(),
        durationMs: finished - started,
        timedOut: false,
        cancelled: false,
      });
    });

    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      const finished = Date.now();
      if (cancelled) {
        reject(new WorkerCancelledError('Test command cancelled because the worker was cancelled'));
        return;
      }
      const safeStdout = redact(stdout);
      let safeStderr = redact(stderr);
      if (timedOut) {
        safeStderr += `\nTest command timed out after ${options.timeoutSeconds}s and was terminated.`;
      }
      const output = [safeStdout, safeStderr].filter(Boolean).join(safeStdout && safeStderr ? '\n--- stderr ---\n' : '');
      const exitCode = timedOut ? 124 : typeof code === 'number' ? code : signal ? 1 : 1;
      resolve({
        command: options.command,
        status: exitCode === 0 ? 'passed' : 'failed',
        exitCode,
        stdout: safeStdout,
        stderr: safeStderr.trimEnd() ? safeStderr : '',
        output,
        startedAt,
        finishedAt: new Date(finished).toISOString(),
        durationMs: finished - started,
        timedOut,
        cancelled: false,
      });
    });
  });
}
