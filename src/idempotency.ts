import { createHash } from 'node:crypto';

/**
 * Stable canonical JSON representation: object keys sorted recursively, undefined
 * object properties omitted, array order preserved. Used for idempotency fingerprints.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'null';
  if (typeof value === 'number') {
    return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  }
  if (typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort();
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(String(value));
}

export function fingerprintRequestArguments(args: Record<string, unknown>): string {
  const { idempotency_key: _ignored, ...rest } = args;
  return createHash('sha256').update(canonicalJson(rest), 'utf8').digest('hex');
}
