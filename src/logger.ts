import { collectConfigSecretValues, type Config } from './config.js';
import { collectCredentialValuesFromFile } from './testAssets.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';
export type LogFormat = 'json' | 'pretty';

export interface LogStream {
  write(chunk: string): unknown;
}

export interface LoggerOptions {
  level?: LogLevel;
  format?: LogFormat;
  secrets?: string[];
  stream?: LogStream;
}

export interface LogContext {
  [key: string]: unknown;
}

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

const SENSITIVE_KEY_RE =
  /password|passwd|passphrase|secret|credential|authorization|cookie|api[_-]?key|token/i;

interface LoggerSettings {
  level: LogLevel;
  format: LogFormat;
  secrets: string[];
  stream: LogStream;
}

let settings: LoggerSettings = {
  level: 'info',
  format: 'json',
  secrets: [],
  stream: process.stdout,
};

function redactText(text: string, secrets: string[]): string {
  let out = text;
  // Redact common header/credential patterns even if the concrete value is not configured.
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]');
  out = out.replace(/\bBasic\s+[A-Za-z0-9+/=]+/gi, 'Basic [REDACTED]');
  for (const secret of secrets) {
    if (!secret) continue;
    out = out.split(secret).join('[REDACTED]');
  }
  return out;
}

function sanitize(value: unknown, secrets: string[], seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') return redactText(value, secrets);
  if (value === null || value === undefined) return value;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactText(value.message || '', secrets),
    };
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    return value.map((item) => sanitize(item, secrets, seen));
  }
  if (typeof value === 'object') {
    if (seen.has(value as object)) return '[Circular]';
    seen.add(value as object);
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(key)) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = sanitize(item, secrets, seen);
      }
    }
    return out;
  }
  return String(value);
}

function writeLine(level: Exclude<LogLevel, 'silent'>, message: string, context?: LogContext): void {
  if (LEVEL_WEIGHT[level] < LEVEL_WEIGHT[settings.level]) return;
  const time = new Date().toISOString();
  const safeMessage = redactText(String(message ?? ''), settings.secrets);
  const safeContext = context
    ? (sanitize(context, settings.secrets) as Record<string, unknown>)
    : undefined;
  let line: string;
  if (settings.format === 'pretty') {
    const contextText = safeContext && Object.keys(safeContext).length > 0
      ? ` ${JSON.stringify(safeContext)}`
      : '';
    line = `${time} ${level.toUpperCase()} ${safeMessage}${contextText}`;
  } else {
    line = JSON.stringify({
      time,
      level,
      msg: safeMessage,
      ...(safeContext || {}),
    });
  }
  try {
    settings.stream.write(`${line}\n`);
  } catch {
    // Logging must never crash the manager.
  }
}

export interface Logger {
  debug(message: string, context?: LogContext): void;
  info(message: string, context?: LogContext): void;
  warn(message: string, context?: LogContext): void;
  error(message: string, context?: LogContext): void;
  child(base: LogContext): Logger;
}

function makeLogger(base: LogContext = {}): Logger {
  const merge = (context?: LogContext) => ({ ...base, ...(context || {}) });
  return {
    debug: (message, context) => writeLine('debug', message, merge(context)),
    info: (message, context) => writeLine('info', message, merge(context)),
    warn: (message, context) => writeLine('warn', message, merge(context)),
    error: (message, context) => writeLine('error', message, merge(context)),
    child: (extra) => makeLogger(merge(extra)),
  };
}

export const logger: Logger = makeLogger();

export function configureLogger(options: LoggerOptions = {}): LoggerSettings {
  const previous = { ...settings };
  settings = {
    level: options.level ?? settings.level,
    format: options.format ?? settings.format,
    secrets:
      options.secrets !== undefined
        ? [...new Set(options.secrets.filter((value) => typeof value === 'string' && value.length > 0))].sort(
            (a, b) => b.length - a.length,
          )
        : settings.secrets,
    stream: options.stream ?? settings.stream,
  };
  if (options.level === undefined && options.format === undefined && options.secrets === undefined && !options.stream) {
    // no-op call intentionally allowed for introspection
  }
  return previous;
}

export function configureLoggerFromConfig(
  config: Config,
  options: { stream?: LogStream } = {},
): LoggerSettings {
  const secrets = [...collectConfigSecretValues(config)];
  try {
    for (const value of collectCredentialValuesFromFile(config.testAssetsPath)) {
      if (value) secrets.push(value);
    }
  } catch {
    // Ignore unreadable test assets here; startup/workspace validation reports it separately.
  }
  return configureLogger({
    level: config.logLevel,
    format: config.logFormat,
    secrets,
    ...(options.stream ? { stream: options.stream } : { stream: process.stdout }),
  });
}

export function registerLogSecrets(values: string[]): void {
  const merged = new Set<string>(settings.secrets);
  for (const value of values) {
    if (typeof value === 'string' && value.length > 0) merged.add(value);
  }
  settings.secrets = [...merged].sort((a, b) => b.length - a.length);
}

export function redactForLog(text: string, secrets: string[] = settings.secrets): string {
  return redactText(text, secrets);
}
