import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { Config } from './config.js';
import { killProcessGroup } from './processControl.js';
import { providerApiKeyEnvName } from './testEnv.js';

export { providerApiKeyEnvName };

export interface PiSubprocessOutcome {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  spawnError: Error | null;
  timedOut: boolean;
  cancelled: boolean;
  cancelReason: string;
  finalAssistantText: string;
  finalAssistantSeen: boolean;
  finalStopReason: string | null;
  finalErrorMessage: string | null;
  settledAborted: boolean;
  eventCount: number;
  invalidJsonLines: number;
  toolEvents: number;
  toolNames: string[];
  stderr: string;
  durationMs: number;
}

export interface PiSubprocessRequest {
  config: Config;
  sessionId: string;
  prompt: string;
  cwd: string;
  extraEnv?: NodeJS.ProcessEnv;
  eventLogPath: string;
  stderrLogPath: string;
  timeoutSeconds: number;
  signal?: AbortSignal;
  redact: (text: string) => string;
  onJsonEvent?: (event: any) => void;
}


export function buildPiArgs(config: Config, sessionId: string, prompt: string): string[] {
  return [
    '--mode',
    'json',
    '--provider',
    config.piProvider,
    '--model',
    config.piModel,
    '--session-dir',
    config.piSessionDir,
    '--session-id',
    sessionId,
    prompt,
  ];
}

export function buildPiChildEnv(
  config: Config,
  extraEnv: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    ...extraEnv,
  };
  // Strip manager/provider/MCP/UI secrets (and their *_FILE pointers) from the
  // inherited environment before mapping the configured provider key.
  for (const key of Object.keys(childEnv)) {
    if (
      key === 'PI_PROVIDER_API_KEY' ||
      key === 'PI_PROVIDER_API_KEY_FILE' ||
      key === 'MCP_AUTH_TOKEN' ||
      key === 'MCP_AUTH_TOKEN_FILE' ||
      key === 'UI_PASSWORD' ||
      key === 'UI_PASSWORD_FILE' ||
      /^(AZURE_OPENAI|OPENCODE|OPENAI|ANTHROPIC|GEMINI|GOOGLE)_API_KEY$/.test(key)
    ) {
      delete childEnv[key];
    }
  }
  if (config.piProviderApiKey) {
    childEnv[providerApiKeyEnvName(config.piProvider)] = config.piProviderApiKey;
  }
  return childEnv;
}

function extractAssistantText(message: any): string {
  if (!message || typeof message !== 'object') return '';
  const content = message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block: any) => {
      if (typeof block === 'string') return block;
      if (block && block.type === 'text' && typeof block.text === 'string') return block.text;
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function safeCallback(callback: (() => void) | undefined): void {
  if (!callback) return;
  try {
    callback();
  } catch {
    // Callbacks must not break subprocess supervision.
  }
}

export async function runPiSubprocess(request: PiSubprocessRequest): Promise<PiSubprocessOutcome> {
  const { config, sessionId, prompt, cwd, timeoutSeconds, signal, redact, eventLogPath, stderrLogPath } = request;
  fs.mkdirSync(config.piSessionDir, { recursive: true });
  fs.mkdirSync(path.dirname(eventLogPath), { recursive: true });
  fs.mkdirSync(path.dirname(stderrLogPath), { recursive: true });
  const args = buildPiArgs(config, sessionId, prompt);
  const childEnv = buildPiChildEnv(config, request.extraEnv);

  const eventStream = fs.createWriteStream(eventLogPath, { flags: 'w' });
  let eventStreamClosed = false;
  const closeEventStream = () =>
    new Promise<void>((resolve) => {
      if (eventStreamClosed) return resolve();
      eventStreamClosed = true;
      eventStream.end(() => resolve());
    });
  eventStream.on('error', () => {
    // Logging failures should not crash the caller.
  });

  const startedAtMs = Date.now();
  const outcome = await new Promise<PiSubprocessOutcome>((resolve) => {
    let stdoutBuffer = '';
    let stderr = '';
    let timedOut = false;
    let cancelled = false;
    let cancelReason = '';
    let finalAssistantText = '';
    let finalAssistantSeen = false;
    let finalStopReason: string | null = null;
    let finalErrorMessage: string | null = null;
    let settledAborted = false;
    let eventCount = 0;
    let invalidJsonLines = 0;
    let toolEvents = 0;
    const toolNames = new Set<string>();
    let outcomeResolved = false;
    let timeoutTimer: NodeJS.Timeout | null = null;

    const child = spawn(config.piCommand, args, {
      cwd,
      env: childEnv,
      shell: false,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const processLine = (rawLine: string) => {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (!line.trim()) return;
      eventCount += 1;
      eventStream.write(`${redact(line)}\n`);
      let event: any;
      try {
        event = JSON.parse(line);
      } catch {
        invalidJsonLines += 1;
        return;
      }
      if (!event || typeof event !== 'object') return;
      safeCallback(() => request.onJsonEvent?.(event));
      if (event.type === 'message_end' && event.message?.role === 'assistant') {
        finalAssistantSeen = true;
        finalAssistantText = extractAssistantText(event.message).trim();
        finalStopReason =
          typeof event.message.stopReason === 'string' ? event.message.stopReason : null;
        if (typeof event.message.errorMessage === 'string') {
          finalErrorMessage = event.message.errorMessage;
        } else if (event.message.errorMessage) {
          finalErrorMessage = String(event.message.errorMessage);
        }
      } else if (event.type === 'agent_settled') {
        if (event.aborted === true) settledAborted = true;
      } else if (event.type === 'tool_execution_start') {
        toolEvents += 1;
        if (typeof event.toolName === 'string') toolNames.add(event.toolName);
      }
    };

    const flushStdoutBuffer = () => {
      if (stdoutBuffer.length > 0) {
        processLine(stdoutBuffer);
        stdoutBuffer = '';
      }
    };

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdoutBuffer += chunk;
      let index = stdoutBuffer.indexOf('\n');
      while (index !== -1) {
        const line = stdoutBuffer.slice(0, index);
        stdoutBuffer = stdoutBuffer.slice(index + 1);
        processLine(line);
        index = stdoutBuffer.indexOf('\n');
      }
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });

    const onAbort = () => {
      if (timedOut || cancelled || outcomeResolved) return;
      cancelled = true;
      cancelReason = String(signal?.reason || 'cancelled');
      killProcessGroup(child, 'SIGTERM');
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    const timeoutMs = Math.max(1, timeoutSeconds * 1000);
    timeoutTimer = setTimeout(() => {
      if (cancelled || outcomeResolved) return;
      timedOut = true;
      killProcessGroup(child, 'SIGTERM');
    }, timeoutMs);
    timeoutTimer.unref?.();

    const finish = (
      exitCode: number | null,
      exitSignal: NodeJS.Signals | null,
      spawnError: Error | null,
    ) => {
      if (outcomeResolved) return;
      outcomeResolved = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      signal?.removeEventListener('abort', onAbort);
      flushStdoutBuffer();
      resolve({
        exitCode,
        signal: exitSignal,
        spawnError,
        timedOut,
        cancelled,
        cancelReason,
        finalAssistantText,
        finalAssistantSeen,
        finalStopReason,
        finalErrorMessage,
        settledAborted,
        eventCount,
        invalidJsonLines,
        toolEvents,
        toolNames: [...toolNames].sort(),
        stderr,
        durationMs: Date.now() - startedAtMs,
      });
    };

    child.on('error', (error) => finish(null, null, error));
    child.on('close', (code, exitSignal) => finish(code, exitSignal, null));
  });

  await closeEventStream();

  const redactedStderr = redact(
    outcome.spawnError
      ? `${outcome.stderr}${outcome.stderr ? '\n' : ''}${outcome.spawnError.message}`
      : outcome.stderr,
  );
  fs.writeFileSync(stderrLogPath, redactedStderr, 'utf8');
  outcome.stderr = redactedStderr;
  return outcome;
}
