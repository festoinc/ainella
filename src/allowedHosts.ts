import fs from 'node:fs';
import net from 'node:net';
import type { Config } from './config.js';
import { getSetting, setSetting, type Db } from './db.js';
import { AppError } from './errors.js';
import {
  DEFAULT_TEST_ASSET_ALLOWED_HOSTS,
  addressBlockReason,
  canonicalizeAllowedHost,
  isHostAllowlisted,
  normalizeHostname,
  parseAllowedHosts,
} from './security.js';
import { defaultTestAssets, parseTestAssetsYaml, type TestAsset } from './testAssets.js';

export const ALLOWED_HOSTS_SETTING_KEY = 'allowed_hosts';
export const ALLOWED_HOSTS_SOURCE_SETTING_KEY = 'allowed_hosts_source';

export type AllowedHostsSource = 'settings' | 'env' | 'default';

export interface AllowedHostsUsage {
  host: string;
  assetIds: string[];
}

export interface AllowedHostsResponse {
  allowedHosts: string[];
  usage: AllowedHostsUsage[];
  source: AllowedHostsSource;
}

export interface AllowedHostsInitialization {
  allowedHosts: string[];
  source: AllowedHostsSource;
  seeded: boolean;
}

function parsePersistedSource(raw: string | undefined): AllowedHostsSource {
  if (!raw) return 'settings';
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === 'env' || parsed === 'default' || parsed === 'settings') return parsed;
  } catch {
    // Ignore malformed optional source metadata; allowed_hosts itself is authoritative.
  }
  return 'settings';
}

export function readAllowedHostsSource(db: Db): AllowedHostsSource {
  const row = getSetting(db, ALLOWED_HOSTS_SOURCE_SETTING_KEY);
  return parsePersistedSource(row?.valueJson);
}

/**
 * Read and validate persisted allowed_hosts. Returns null only when the setting
 * has never been initialized. Malformed JSON/shape/entries throw a clear error
 * so startup and validation never silently fall back to a permissive list.
 */
export function readPersistedAllowedHosts(db: Db): string[] | null {
  const row = getSetting(db, ALLOWED_HOSTS_SETTING_KEY);
  if (!row) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.valueJson);
  } catch (error) {
    throw new Error(
      `Invalid persisted settings.${ALLOWED_HOSTS_SETTING_KEY}: value is not valid JSON (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  if (!Array.isArray(parsed)) {
    throw new Error(
      `Invalid persisted settings.${ALLOWED_HOSTS_SETTING_KEY}: expected a JSON array of canonical host strings`,
    );
  }
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of parsed) {
    if (typeof item !== 'string') {
      throw new Error(
        `Invalid persisted settings.${ALLOWED_HOSTS_SETTING_KEY}: all entries must be strings`,
      );
    }
    let canonical: string;
    try {
      canonical = canonicalizeAllowedHost(item);
    } catch (error) {
      throw new Error(
        `Invalid persisted settings.${ALLOWED_HOSTS_SETTING_KEY}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!seen.has(canonical)) {
      seen.add(canonical);
      result.push(canonical);
    }
  }
  return result;
}

/** Write the canonical allowed-host array and its origin metadata. */
export function writePersistedAllowedHosts(
  db: Db,
  hosts: string[],
  source: AllowedHostsSource = 'settings',
): string[] {
  const canonical = parseAllowedHosts(hosts);
  const tx = db.transaction(() => {
    setSetting(db, ALLOWED_HOSTS_SETTING_KEY, canonical);
    setSetting(db, ALLOWED_HOSTS_SOURCE_SETTING_KEY, source);
  });
  tx();
  return canonical;
}

function effectiveConfigHosts(config: Config): string[] {
  if (typeof config.testAssetAllowedHostsProvider === 'function') {
    return config.testAssetAllowedHostsProvider();
  }
  return config.testAssetAllowedHosts || [];
}

export function getEffectiveAllowedHosts(config: Config): string[] {
  const hosts = effectiveConfigHosts(config);
  if (!Array.isArray(hosts)) return [];
  return hosts;
}

/**
 * Seed `allowed_hosts` from env/config only when the setting is absent. Once the
 * setting exists it is authoritative and subsequent env changes are ignored.
 */
export function initializeAllowedHosts(
  db: Db,
  config: Config,
): AllowedHostsInitialization {
  const existing = readPersistedAllowedHosts(db);
  if (existing !== null) {
    config.testAssetAllowedHosts = existing;
    return { allowedHosts: existing, source: readAllowedHostsSource(db), seeded: false };
  }

  const configured = config.testAssetAllowedHosts || [];
  let seed: string[];
  let source: 'env' | 'default';
  if (configured.length > 0) {
    seed = parseAllowedHosts(configured);
    source = config.testAssetAllowedHostsSource === 'default' ? 'default' : 'env';
  } else if ((config.nodeEnv || '').trim().toLowerCase() === 'production') {
    throw new Error(
      'TEST_ASSET_ALLOWED_HOSTS is required in production when no persisted allowed_hosts setting exists (fresh database bootstrap)',
    );
  } else {
    seed = [...DEFAULT_TEST_ASSET_ALLOWED_HOSTS];
    source = 'default';
  }

  const written = writePersistedAllowedHosts(db, seed, source);
  config.testAssetAllowedHosts = written;
  return { allowedHosts: written, source, seeded: true };
}

function loadUsageAssets(config: Config): TestAsset[] {
  try {
    if (!fs.existsSync(config.testAssetsPath)) return defaultTestAssets().assets;
    return parseTestAssetsYaml(fs.readFileSync(config.testAssetsPath, 'utf8'), null).assets;
  } catch {
    // Usage is advisory/guarded by the same canonical file validation elsewhere;
    // never crash the Settings API if the file is temporarily unreadable.
    return [];
  }
}

export function computeAllowedHostsUsage(
  allowedHosts: string[],
  assets: TestAsset[],
): AllowedHostsUsage[] {
  return allowedHosts.map((host) => {
    const assetIds: string[] = [];
    const seen = new Set<string>();
    for (const asset of assets) {
      let normalized: string;
      try {
        normalized = normalizeHostname(new URL(asset.url).hostname);
      } catch {
        continue;
      }
      if (isHostAllowlisted(normalized, [host]) && !seen.has(asset.id)) {
        seen.add(asset.id);
        assetIds.push(asset.id);
      }
    }
    return { host, assetIds };
  });
}

export function currentAllowedHostsForSettings(
  db: Db,
  config: Config,
): { allowedHosts: string[]; source: AllowedHostsSource } {
  const persisted = readPersistedAllowedHosts(db);
  if (persisted !== null) {
    return { allowedHosts: persisted, source: readAllowedHostsSource(db) };
  }
  const hosts = getEffectiveAllowedHosts(config);
  const source: AllowedHostsSource =
    config.testAssetAllowedHostsSource === 'default' ? 'default' : 'env';
  return { allowedHosts: hosts, source };
}

export function buildAllowedHostsResponse(db: Db, config: Config): AllowedHostsResponse {
  const { allowedHosts, source } = currentAllowedHostsForSettings(db, config);
  return {
    allowedHosts,
    usage: computeAllowedHostsUsage(allowedHosts, loadUsageAssets(config)),
    source,
  };
}

/** Validate/canonicalize a user-supplied host entry for POST /api/settings/allowed-hosts. */
export function canonicalizeSettingsAllowedHostInput(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new AppError('VALIDATION_ERROR', 'Host must be a non-empty string', {
      details: { field: 'host' },
    });
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new AppError('VALIDATION_ERROR', 'Host is required', {
      details: { field: 'host' },
    });
  }
  let canonical: string;
  try {
    canonical = canonicalizeAllowedHost(trimmed);
  } catch (error) {
    throw new AppError(
      'VALIDATION_ERROR',
      `Invalid host '${trimmed}': ${error instanceof Error ? error.message : String(error)}`,
      { details: { field: 'host' } },
    );
  }
  if (net.isIP(canonical) !== 0) {
    const blocked = addressBlockReason(canonical);
    if (blocked) {
      throw new AppError(
        'VALIDATION_ERROR',
        `Host '${canonical}' is blocked (${blocked}) and cannot be allowlisted`,
        { details: { field: 'host', host: canonical, reason: blocked } },
      );
    }
  }
  return canonical;
}

function canonicalizeDeleteHostParam(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new AppError('VALIDATION_ERROR', 'Invalid host path parameter', {
      details: { field: 'host' },
    });
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new AppError('VALIDATION_ERROR', 'Invalid host path parameter', {
      details: { field: 'host' },
    });
  }
  try {
    return canonicalizeAllowedHost(trimmed);
  } catch (error) {
    throw new AppError(
      'VALIDATION_ERROR',
      `Invalid host path parameter '${trimmed}': ${error instanceof Error ? error.message : String(error)}`,
      { details: { field: 'host' } },
    );
  }
}

export function addAllowedHost(
  db: Db,
  config: Config,
  rawHost: unknown,
): AllowedHostsResponse {
  const canonical = canonicalizeSettingsAllowedHostInput(rawHost);
  const { allowedHosts } = currentAllowedHostsForSettings(db, config);
  if (allowedHosts.includes(canonical)) {
    throw new AppError('CONFLICT', `Host '${canonical}' is already allowlisted`, {
      details: { host: canonical },
    });
  }
  const next = [...allowedHosts, canonical];
  const written = writePersistedAllowedHosts(db, next, 'settings');
  config.testAssetAllowedHosts = written;
  return buildAllowedHostsResponse(db, config);
}

export function deleteAllowedHost(
  db: Db,
  config: Config,
  rawHost: unknown,
): AllowedHostsResponse {
  const canonical = canonicalizeDeleteHostParam(rawHost);
  const { allowedHosts } = currentAllowedHostsForSettings(db, config);
  if (!allowedHosts.includes(canonical)) {
    throw new AppError('NOT_FOUND', `Host '${canonical}' is not in the allowed hosts list`, {
      details: { host: canonical },
    });
  }
  const assets = loadUsageAssets(config);
  const usage = computeAllowedHostsUsage([canonical], assets)[0];
  if (usage.assetIds.length > 0) {
    throw new AppError(
      'CONFLICT',
      `Host '${canonical}' is in use by test asset${usage.assetIds.length === 1 ? '' : 's'} ${usage.assetIds.join(', ')}; update test_assets.yaml before deleting it`,
      { details: { host: canonical, assetIds: usage.assetIds } },
    );
  }
  const next = allowedHosts.filter((host) => host !== canonical);
  const written = writePersistedAllowedHosts(db, next, 'settings');
  config.testAssetAllowedHosts = written;
  return buildAllowedHostsResponse(db, config);
}
