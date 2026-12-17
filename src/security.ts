import { createHash, timingSafeEqual } from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';

/** Canonical demo/local allowlist. Production must configure TEST_ASSET_ALLOWED_HOSTS explicitly. */
export const DEFAULT_TEST_ASSET_ALLOWED_HOSTS = ['demo-app', 'localhost', '127.0.0.1'];

/**
 * Constant-time string comparison using SHA-256 digests and timingSafeEqual.
 * Both sides are hashed so differing input lengths never short-circuit the compare.
 */
export function secureCompare(a: string, b: string): boolean {
  const digestA = createHash('sha256').update(a, 'utf8').digest();
  const digestB = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(digestA, digestB);
}

export function normalizeHostname(raw: string): string {
  let host = String(raw || '').trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  while (host.endsWith('.')) host = host.slice(0, -1);
  return host;
}

function isValidHostname(host: string): boolean {
  if (!host || host.length > 253) return false;
  // Hostname labels: letters/digits/hyphen, no leading/trailing hyphen.
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/.test(
    host,
  );
}

/**
 * Canonical allowlist entry form:
 * - exact hostname or IP literal (e.g. demo-app, localhost, 127.0.0.1)
 * - wildcard subdomain suffix `*.example.com` (also accepts legacy `.example.com`,
 *   normalized to `*.example.com`). A wildcard matches subdomains only, not the apex.
 */
export function canonicalizeAllowedHost(raw: string): string {
  let entry = String(raw || '').trim().toLowerCase();
  if (!entry) throw new Error('empty host entry');
  if (entry.startsWith('.')) entry = `*${entry}`;
  if (entry.startsWith('*.')) {
    const base = normalizeHostname(entry.slice(2));
    if (!isValidHostname(base) || net.isIP(base) !== 0) {
      throw new Error(`invalid wildcard host '${raw.trim()}'`);
    }
    return `*.${base}`;
  }
  if (entry.includes('*')) throw new Error(`invalid wildcard host '${raw.trim()}'`);
  const normalized = normalizeHostname(entry);
  if (net.isIP(normalized) === 0 && !isValidHostname(normalized)) {
    throw new Error(`invalid host '${raw.trim()}'`);
  }
  return normalized;
}

export function parseAllowedHosts(value: string | string[] | undefined | null): string[] {
  if (value === undefined || value === null) return [];
  const rawEntries = Array.isArray(value) ? value : String(value).split(',');
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of rawEntries) {
    const trimmed = String(item).trim();
    if (!trimmed) continue;
    const canonical = canonicalizeAllowedHost(trimmed);
    if (!seen.has(canonical)) {
      seen.add(canonical);
      result.push(canonical);
    }
  }
  return result;
}

export function isHostAllowlisted(host: string, allowedHosts: string[]): boolean {
  const normalized = normalizeHostname(host);
  if (!normalized) return false;
  for (const rawEntry of allowedHosts || []) {
    let entry: string;
    try {
      entry = canonicalizeAllowedHost(rawEntry);
    } catch {
      continue;
    }
    if (entry.startsWith('*.')) {
      const suffix = entry.slice(1); // ".example.com"
      if (normalized.endsWith(suffix) && normalized.length > suffix.length) return true;
    } else if (normalized === entry) {
      return true;
    }
  }
  return false;
}

function parseIpv4(address: string): number[] | null {
  if (net.isIP(address) !== 4) return null;
  const parts = address.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return null;
  }
  return parts;
}

function parseIpv6(address: string): number[] | null {
  let input = String(address || '').trim().toLowerCase();
  if (input.startsWith('[') && input.endsWith(']')) input = input.slice(1, -1);
  if (input.includes('%')) input = input.split('%')[0];
  if (!input || net.isIP(input) !== 6) return null;

  let working = input;
  const lastColon = working.lastIndexOf(':');
  if (lastColon !== -1 && working.includes('.')) {
    const v4Part = working.slice(lastColon + 1);
    const v4 = parseIpv4(v4Part);
    if (!v4) return null;
    const high = ((v4[0] << 8) | v4[1]).toString(16);
    const low = ((v4[2] << 8) | v4[3]).toString(16);
    working = `${working.slice(0, lastColon + 1)}${high}:${low}`;
  }

  const halves = working.split('::');
  if (halves.length > 2) return null;
  const parseGroups = (side: string): number[] | null =>
    side === ''
      ? []
      : side
          .split(':')
          .map((group) => (/^[0-9a-f]{1,4}$/.test(group) ? parseInt(group, 16) : NaN));
  const left = parseGroups(halves[0]);
  const right = halves.length === 2 ? parseGroups(halves[1]) : [];
  if (!left || !right || left.some(Number.isNaN) || right.some(Number.isNaN)) return null;

  const total = left.length + right.length;
  if (halves.length === 1) {
    if (total !== 8) return null;
  } else if (total >= 8) {
    return null;
  }
  const groups =
    halves.length === 2
      ? [...left, ...new Array<number>(8 - total).fill(0), ...right]
      : left;
  const bytes: number[] = [];
  for (const group of groups) {
    bytes.push((group >> 8) & 0xff, group & 0xff);
  }
  return bytes;
}

function ipv4ToBuffer(bytes: number[]): number {
  return ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0;
}

function mappedIpv4FromIpv6(bytes: number[]): number[] | null {
  const firstTenZero = bytes.slice(0, 10).every((byte) => byte === 0);
  if (!firstTenZero) return null;
  // IPv4-mapped ::ffff:a.b.c.d
  if (bytes[10] === 0xff && bytes[11] === 0xff) return bytes.slice(12, 16);
  // IPv4-compatible ::a.b.c.d (excluding :: and ::1)
  if (bytes[10] === 0 && bytes[11] === 0) {
    if (bytes.slice(12).every((byte) => byte === 0)) return null;
    if (bytes.slice(12, 15).every((byte) => byte === 0) && bytes[15] === 1) return null;
    return bytes.slice(12, 16);
  }
  return null;
}

function ipv4BlockReason(bytes: number[]): string | null {
  const value = ipv4ToBuffer(bytes);
  const inRange = (base: string, prefix: number): boolean => {
    const baseBytes = parseIpv4(base)!;
    const baseValue = ipv4ToBuffer(baseBytes);
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    return (value & mask) === (baseValue & mask);
  };
  if (inRange('0.0.0.0', 8)) return 'unspecified address';
  if (inRange('169.254.0.0', 16)) return 'link-local/cloud metadata address';
  if (bytes[0] === 100 && bytes[1] === 100 && bytes[2] === 100 && bytes[3] === 200) {
    return 'cloud metadata address';
  }
  if (inRange('224.0.0.0', 4)) return 'multicast address';
  if (inRange('240.0.0.0', 4)) return 'reserved/broadcast address';
  return null;
}

function ipv6BlockReason(bytes: number[]): string | null {
  const mapped = mappedIpv4FromIpv6(bytes);
  if (mapped) return ipv4BlockReason(mapped);
  if (bytes.every((byte) => byte === 0)) return 'unspecified address';
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return 'link-local address';
  if (bytes[0] === 0xff) return 'multicast address';
  // AWS IPv6 IMDS endpoint fd00:ec2::254 (prefix fd00:ec2::/32)
  if (bytes[0] === 0xfd && bytes[1] === 0x00 && bytes[2] === 0x0e && bytes[3] === 0xc2) {
    return 'cloud metadata address';
  }
  return null;
}

/** Returns a reason when the IP literal is always blocked (regardless of allowlist). */
export function addressBlockReason(address: string): string | null {
  const normalized = normalizeHostname(address);
  const family = net.isIP(normalized);
  if (family === 4) {
    const bytes = parseIpv4(normalized);
    return bytes ? ipv4BlockReason(bytes) : null;
  }
  if (family === 6) {
    const bytes = parseIpv6(normalized);
    return bytes ? ipv6BlockReason(bytes) : null;
  }
  return null;
}

export function isLoopbackAddress(address: string): boolean {
  const normalized = normalizeHostname(address);
  const family = net.isIP(normalized);
  if (family === 4) {
    const bytes = parseIpv4(normalized);
    return Boolean(bytes && bytes[0] === 127);
  }
  if (family === 6) {
    const bytes = parseIpv6(normalized);
    if (!bytes) return false;
    const mapped = mappedIpv4FromIpv6(bytes);
    if (mapped) return mapped[0] === 127;
    return bytes.slice(0, 15).every((byte) => byte === 0) && bytes[15] === 1;
  }
  return false;
}

function isLoopbackExplicitlyAllowed(host: string, allowedHosts: string[]): boolean {
  const normalized = normalizeHostname(host);
  if (net.isIP(normalized) !== 0) {
    return isLoopbackAddress(normalized) && isHostAllowlisted(normalized, allowedHosts);
  }
  // Hostnames are only treated as loopback when explicitly allowlisted by name (e.g. localhost).
  if (normalized === 'localhost') return isHostAllowlisted('localhost', allowedHosts);
  return false;
}

export interface TestAssetUrlValidationResult {
  ok: boolean;
  host?: string;
  error?: string;
}

function authorityFromRawUrl(rawUrl: string): string {
  const schemeIndex = rawUrl.indexOf('://');
  if (schemeIndex === -1) return '';
  const rest = rawUrl.slice(schemeIndex + 3);
  const end = rest.search(/[/?#]/);
  return end === -1 ? rest : rest.slice(0, end);
}

/**
 * Synchronous validation for test asset URLs:
 * - http/https only
 * - reject embedded userinfo (including empty `@`)
 * - always block link-local/cloud-metadata/unspecified/multicast/reserved literal IPs
 * - loopback only when the host is explicitly allowlisted
 * - hostname/IP must match the allowlist (exact or `*.suffix` subdomain wildcard)
 */
export function validateTestAssetUrl(
  rawUrl: string,
  allowedHosts: string[],
): TestAssetUrlValidationResult {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: 'URL must be a valid http(s) URL' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'URL must use http:// or https://' };
  }
  const authority = authorityFromRawUrl(String(rawUrl || ''));
  if (
    parsed.username ||
    parsed.password ||
    authority.includes('@')
  ) {
    return {
      ok: false,
      host: normalizeHostname(parsed.hostname),
      error: 'URL must not include credentials or userinfo',
    };
  }
  const host = normalizeHostname(parsed.hostname);
  if (!host) return { ok: false, error: 'URL host is required' };

  if (net.isIP(host) !== 0) {
    const blocked = addressBlockReason(host);
    if (blocked) {
      return { ok: false, host, error: `host "${host}" is blocked (${blocked})` };
    }
    if (isLoopbackAddress(host)) {
      if (!isLoopbackExplicitlyAllowed(host, allowedHosts)) {
        return {
          ok: false,
          host,
          error: `host "${host}" is a loopback address and is not explicitly allowlisted (TEST_ASSET_ALLOWED_HOSTS)`,
        };
      }
      return { ok: true, host };
    }
    if (!isHostAllowlisted(host, allowedHosts)) {
      return {
        ok: false,
        host,
        error: `host "${host}" is not allowed by TEST_ASSET_ALLOWED_HOSTS`,
      };
    }
    return { ok: true, host };
  }

  if (!isHostAllowlisted(host, allowedHosts)) {
    return {
      ok: false,
      host,
      error: `host "${host}" is not allowed by TEST_ASSET_ALLOWED_HOSTS`,
    };
  }
  return { ok: true, host };
}

export function validateResolvedHostAddresses(
  host: string,
  addresses: string[],
  allowedHosts: string[],
): string | null {
  const normalizedHost = normalizeHostname(host);
  for (const rawAddress of addresses) {
    const address = normalizeHostname(rawAddress);
    if (!address) continue;
    const blocked = addressBlockReason(address);
    if (blocked) {
      return `host "${normalizedHost}" resolves to blocked address "${address}" (${blocked})`;
    }
    if (isLoopbackAddress(address) && !isLoopbackExplicitlyAllowed(normalizedHost, allowedHosts)) {
      return `host "${normalizedHost}" resolves to loopback address "${address}" which is not explicitly allowlisted (TEST_ASSET_ALLOWED_HOSTS)`;
    }
  }
  return null;
}

type LookupFn = (hostname: string) => Promise<Array<string | { address: string }>>;

async function defaultLookup(hostname: string): Promise<Array<{ address: string }>> {
  return dns.lookup(hostname, { all: true, verbatim: true });
}

/**
 * Optional asynchronous DNS resolution check. Lookup failures are ignored so
 * internal Docker service names that only resolve inside the compose network
 * still pass the synchronous allowlist/IP checks. Resolved link-local,
 * metadata, multicast, unspecified or non-explicitly-allowlisted loopback
 * addresses are rejected.
 */
export async function validateTestAssetUrlResolved(
  rawUrl: string,
  options: {
    allowedHosts: string[];
    lookup?: LookupFn;
    timeoutMs?: number;
  },
): Promise<TestAssetUrlValidationResult> {
  const sync = validateTestAssetUrl(rawUrl, options.allowedHosts);
  if (!sync.ok || !sync.host) return sync;
  const host = sync.host;
  if (net.isIP(host) !== 0) return sync;
  if (host === 'localhost' || host.endsWith('.localhost') || !host.includes('.')) {
    return sync;
  }
  const lookup = options.lookup || (defaultLookup as LookupFn);
  const timeoutMs = options.timeoutMs ?? 750;
  try {
    const lookupPromise = lookup(host);
    const timeout = new Promise<null>((resolve) => {
      const timer = setTimeout(() => resolve(null), timeoutMs);
      timer.unref?.();
    });
    const records = await Promise.race([lookupPromise, timeout]);
    if (!records) return sync;
    const addresses = records
      .map((record) => (typeof record === 'string' ? record : record.address))
      .filter((address): address is string => typeof address === 'string' && address.length > 0);
    const issue = validateResolvedHostAddresses(host, addresses, options.allowedHosts);
    if (issue) return { ok: false, host, error: issue };
  } catch {
    // Resolution failure does not widen the allowlist; synchronous checks still apply.
  }
  return sync;
}

export async function validateTestAssetUrlsResolved(
  assets: Array<{ id: string; url: string }>,
  options: {
    allowedHosts: string[];
    lookup?: LookupFn;
    timeoutMs?: number;
  },
): Promise<string[]> {
  const issues: string[] = [];
  for (const asset of assets) {
    const result = await validateTestAssetUrlResolved(asset.url, options);
    if (!result.ok && result.error) {
      issues.push(`Asset "${asset.id}": ${result.error}`);
    }
  }
  return issues;
}

export function redactValueWithSecrets(text: string, secrets: string[]): string {
  if (!text || !secrets || secrets.length === 0) return text;
  let out = text;
  for (const secret of secrets) {
    if (!secret) continue;
    out = out.split(secret).join('[REDACTED]');
  }
  return out;
}

export function redactDeepWithSecrets<T>(value: T, secrets: string[]): T {
  if (!secrets || secrets.length === 0) return value;
  if (typeof value === 'string') return redactValueWithSecrets(value, secrets) as unknown as T;
  if (Array.isArray(value)) {
    return value.map((item) => redactDeepWithSecrets(item, secrets)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = redactDeepWithSecrets(item, secrets);
    }
    return out as T;
  }
  return value;
}
