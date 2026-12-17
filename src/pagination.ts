import { AppError } from './errors.js';

export const MCP_DEFAULT_LIMIT = 20;
export const HTTP_DEFAULT_LIMIT = 50;
export const MAX_PAGE_LIMIT = 100;

export interface CursorValue {
  sort: string;
  key: string | number;
}

export function parseLimit(
  raw: unknown,
  defaultLimit: number,
  options: { max?: number; field?: string } = {},
): number {
  const max = options.max ?? MAX_PAGE_LIMIT;
  const field = options.field ?? 'limit';
  if (raw === undefined || raw === null) return defaultLimit;
  if (Array.isArray(raw)) {
    throw new AppError('VALIDATION_ERROR', `${field} must be a single integer between 1 and ${max}`, {
      details: { field },
    });
  }
  let value: number;
  if (typeof raw === 'number') {
    value = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new AppError('VALIDATION_ERROR', `${field} must be an integer between 1 and ${max}`, {
        details: { field },
      });
    }
    value = Number(trimmed);
  } else {
    throw new AppError('VALIDATION_ERROR', `${field} must be an integer between 1 and ${max}`, {
      details: { field },
    });
  }
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new AppError('VALIDATION_ERROR', `${field} must be an integer between 1 and ${max}`, {
      details: { field, min: 1, max },
    });
  }
  return value;
}

export function parseCursor(raw: unknown, field = 'cursor'): string | null {
  if (raw === undefined || raw === null) return null;
  if (Array.isArray(raw) || typeof raw !== 'string') {
    throw new AppError('VALIDATION_ERROR', `${field} must be a non-empty string`, {
      details: { field },
    });
  }
  if (raw.trim().length === 0) {
    throw new AppError('VALIDATION_ERROR', `${field} must be a non-empty string`, {
      details: { field },
    });
  }
  return raw;
}

export function encodeCursor(scope: string, sort: string, key: string | number): string {
  return Buffer.from(JSON.stringify({ v: 1, s: scope, t: sort, k: key }), 'utf8').toString(
    'base64url',
  );
}

export function decodeCursor(
  scope: string,
  raw: string,
  options: { keyType?: 'string' | 'number' } = {},
): CursorValue {
  const invalid = () =>
    new AppError('VALIDATION_ERROR', 'Invalid cursor', {
      details: { field: 'cursor' },
    });
  if (typeof raw !== 'string' || raw.length === 0 || !/^[A-Za-z0-9_-]+$/.test(raw)) {
    throw invalid();
  }
  let parsed: unknown;
  try {
    const text = Buffer.from(raw, 'base64url').toString('utf8');
    parsed = JSON.parse(text);
  } catch {
    throw invalid();
  }
  if (!parsed || typeof parsed !== 'object') throw invalid();
  const token = parsed as { v?: unknown; s?: unknown; t?: unknown; k?: unknown };
  if (token.v !== 1 || token.s !== scope || typeof token.t !== 'string') throw invalid();
  if (typeof token.k !== 'string' && typeof token.k !== 'number') throw invalid();
  if (options.keyType === 'number') {
    if (typeof token.k !== 'number' || !Number.isInteger(token.k) || token.k < 0) throw invalid();
  }
  if (options.keyType === 'string') {
    if (typeof token.k !== 'string' || token.k.length === 0) throw invalid();
  }
  return { sort: token.t, key: token.k };
}

export interface ArrayPageResult<T> {
  page: T[];
  nextCursor: string | null;
  hasMore: boolean;
}

export function paginateArray<T>(
  items: T[],
  options: {
    scope: string;
    limit: number;
    cursor?: string | null;
    sortKey: (item: T) => string;
    tieKey: (item: T) => string | number;
  },
): ArrayPageResult<T> {
  let filtered = [...items];
  const rawCursor = parseCursor(options.cursor ?? undefined);
  const cursor = rawCursor ? decodeCursor(options.scope, rawCursor, { keyType: 'string' }) : null;
  if (cursor) {
    const cursorKey = String(cursor.key);
    filtered = filtered.filter((item) => {
      const sort = options.sortKey(item);
      if (sort < cursor.sort) return false;
      if (sort > cursor.sort) return true;
      return String(options.tieKey(item)) > cursorKey;
    });
  }
  const hasMore = filtered.length > options.limit;
  const page = filtered.slice(0, options.limit);
  const last = page[page.length - 1];
  const nextCursor =
    hasMore && last ? encodeCursor(options.scope, options.sortKey(last), options.tieKey(last)) : null;
  return { page, nextCursor, hasMore };
}
