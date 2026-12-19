import { redactDeepWithSecrets, redactValueWithSecrets } from './security.js';

export class AgentExecutionError extends Error {
  retryable: boolean;
  constructor(message: string, options: { retryable?: boolean; cause?: unknown } = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = this.constructor.name;
    this.retryable = options.retryable ?? true;
  }
}

export class WorkerCancelledError extends AgentExecutionError {
  constructor(message = 'Worker was cancelled', cause?: unknown) {
    super(message, { retryable: false, cause });
  }
}

export class WorkerTimeoutError extends AgentExecutionError {
  constructor(message = 'Worker timed out', cause?: unknown) {
    super(message, { retryable: false, cause });
  }
}

export class PiExecutionError extends AgentExecutionError {
  constructor(message: string, options: { retryable?: boolean; cause?: unknown } = {}) {
    super(message, options);
  }
}

export class ArchitectTimeoutError extends AgentExecutionError {
  constructor(message = 'Architect timed out', cause?: unknown) {
    super(message, { retryable: false, cause });
  }
}

export class ArchitectExecutionError extends AgentExecutionError {
  constructor(message: string, options: { retryable?: boolean; cause?: unknown } = {}) {
    super(message, { retryable: options.retryable ?? false, cause: options.cause });
  }
}

export const ERROR_CODES = [
  'VALIDATION_ERROR',
  'UNAUTHORIZED',
  'NOT_FOUND',
  'METHOD_NOT_ALLOWED',
  'CONFLICT',
  'IDEMPOTENCY_CONFLICT',
  'INVALID_STATE',
  'PAYLOAD_TOO_LARGE',
  'RATE_LIMITED',
  'INTERNAL_ERROR',
  'SERVICE_UNAVAILABLE',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export const ERROR_STATUS: Record<ErrorCode, number> = {
  VALIDATION_ERROR: 400,
  UNAUTHORIZED: 401,
  NOT_FOUND: 404,
  METHOD_NOT_ALLOWED: 405,
  CONFLICT: 409,
  IDEMPOTENCY_CONFLICT: 409,
  INVALID_STATE: 409,
  PAYLOAD_TOO_LARGE: 413,
  RATE_LIMITED: 429,
  INTERNAL_ERROR: 500,
  SERVICE_UNAVAILABLE: 503,
};

export interface ErrorEnvelope {
  error: {
    code: ErrorCode;
    message: string;
    details?: Record<string, unknown> | unknown;
  };
}

export interface AppErrorOptions {
  details?: Record<string, unknown> | unknown;
  cause?: unknown;
  headers?: Record<string, string>;
}

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly statusCode: number;
  readonly details?: Record<string, unknown> | unknown;
  readonly headers?: Record<string, string>;

  constructor(code: ErrorCode, message: string, options: AppErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'AppError';
    this.code = code;
    this.statusCode = ERROR_STATUS[code];
    this.details = options.details;
    this.headers = options.headers;
  }
}

export function isAppError(error: unknown): error is AppError {
  return error instanceof AppError;
}

function statusFromUnknown(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const record = error as { status?: unknown; statusCode?: unknown };
  const value = record.status ?? record.statusCode;
  return typeof value === 'number' && Number.isInteger(value) ? value : undefined;
}

/**
 * Normalize any thrown value into the shared `{ error: { code, message, details? } }`
 * envelope and its HTTP status. Known secrets are redacted from both message and details.
 * Unexpected errors never expose their raw internal message.
 */
export function toErrorEnvelope(
  error: unknown,
  options: { secrets?: string[] } = {},
): { status: number; body: ErrorEnvelope } {
  const secrets = options.secrets || [];
  const redactText = (text: string) => redactValueWithSecrets(text, secrets);
  const redactDetails = (details: unknown) => redactDeepWithSecrets(details, secrets);

  let code: ErrorCode = 'INTERNAL_ERROR';
  let message = 'Internal server error';
  let details: unknown = undefined;
  let status = 500;
  let headers: Record<string, string> | undefined;

  if (error instanceof AppError) {
    code = error.code;
    status = error.statusCode;
    message = error.message;
    details = error.details;
    headers = error.headers;
  } else if (error && typeof error === 'object') {
    const record = error as {
      type?: unknown;
      status?: unknown;
      statusCode?: unknown;
      message?: unknown;
      issues?: unknown;
    };
    const statusCode = statusFromUnknown(error);
    if (
      record.type === 'entity.too.large' ||
      statusCode === 413 ||
      (error instanceof Error && error.name === 'PayloadTooLargeError')
    ) {
      code = 'PAYLOAD_TOO_LARGE';
      status = 413;
      message = 'Request body is too large';
    } else if (
      record.type === 'entity.parse.failed' ||
      (error instanceof SyntaxError && statusCode === 400) ||
      (statusCode === 400 && /json/i.test(String(record.message || '')))
    ) {
      code = 'VALIDATION_ERROR';
      status = 400;
      message = 'Malformed JSON request body';
    } else if (statusCode && statusCode >= 400 && statusCode < 600) {
      const mappedByStatus: Record<number, ErrorCode> = {
        400: 'VALIDATION_ERROR',
        401: 'UNAUTHORIZED',
        404: 'NOT_FOUND',
        405: 'METHOD_NOT_ALLOWED',
        409: 'CONFLICT',
        413: 'PAYLOAD_TOO_LARGE',
        429: 'RATE_LIMITED',
        503: 'SERVICE_UNAVAILABLE',
      };
      code = mappedByStatus[statusCode] || (statusCode >= 500 ? 'INTERNAL_ERROR' : 'VALIDATION_ERROR');
      status = ERROR_STATUS[code];
      message =
        typeof record.message === 'string' && record.message.trim()
          ? record.message
          : code === 'INTERNAL_ERROR'
            ? 'Internal server error'
            : code
                 .toLowerCase()
                 .split('_')
                 .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
                 .join(' ');
      if (code === 'INTERNAL_ERROR') message = 'Internal server error';
    }
  }

  message = redactText(message || 'Internal server error');
  const safeDetails = details === undefined ? undefined : redactDetails(details);
  const envelope: ErrorEnvelope = {
    error: {
      code,
      message,
      ...(safeDetails !== undefined ? { details: safeDetails } : {}),
    },
  };
  return { status, body: envelope, ...(headers ? { headers } : {}) } as {
    status: number;
    body: ErrorEnvelope;
  };
}

/** Shared list of request/kind enums used by validation and pagination. */
export const REQUEST_STATUSES = [
  'queued',
  'running',
  'reviewing',
  'approved',
  'rejected',
  'failed',
  'cancelled',
] as const;

export const REQUEST_KINDS = [
  'plan_scenario',
  'create_test',
  'fix_tests',
  'update_project_description',
] as const;
