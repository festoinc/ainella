#!/usr/bin/env node
/**
 * GHCR retention cleanup: keep only the current/latest published package
 * version and delete every older version. Pure selection logic is exported
 * for unit tests; `fetch` can be injected for mocks. Tokens are never logged.
 */
import { pathToFileURL } from 'node:url';
import path from 'node:path';

export const DEFAULT_PACKAGE_NAME = 'ainella';
export const DEFAULT_KEEP_TAG = 'latest';

function normalizeDigest(value) {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!raw) return '';
  return raw.startsWith('sha256:') ? raw : raw.startsWith('sha256-') ? `sha256:${raw.slice(7)}` : raw;
}

export function versionDigest(version) {
  if (!version || typeof version !== 'object') return '';
  const container = version.metadata && version.metadata.container;
  const candidates = [
    version.name,
    version.digest,
    container && container.digest,
  ];
  for (const candidate of candidates) {
    const normalized = normalizeDigest(candidate);
    if (normalized.startsWith('sha256:')) return normalized;
  }
  return normalizeDigest(version.name);
}

export function versionTags(version) {
  if (!version || typeof version !== 'object') return [];
  const container = version.metadata && version.metadata.container;
  const tags = container && Array.isArray(container.tags) ? container.tags : [];
  return tags.filter((tag) => typeof tag === 'string' && tag.length > 0);
}

function createdTime(version) {
  const parsed = Date.parse(String(version && version.created_at ? version.created_at : ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

function versionIdSort(a, b) {
  const aNum = Number(a && a.id);
  const bNum = Number(b && b.id);
  if (Number.isFinite(aNum) && Number.isFinite(bNum) && aNum !== bNum) return aNum - bNum;
  return String(a && a.id).localeCompare(String(b && b.id));
}

/**
 * Choose the single version to keep: newest among versions matching the pushed
 * digest and/or the latest tag (tie-break created_at then id). Falls back to
 * newest version overall when no candidate matches.
 */
export function selectCurrentVersion(versions, options = {}) {
  const list = Array.isArray(versions) ? versions.filter(Boolean) : [];
  if (list.length === 0) return null;
  const digest = normalizeDigest(options.digest || '');
  const keepTag = options.keepTag || DEFAULT_KEEP_TAG;
  const matches = list.filter((version) => {
    const tags = versionTags(version);
    const digestMatch = Boolean(digest) && versionDigest(version) === digest;
    return digestMatch || tags.includes(keepTag);
  });
  const candidates = matches.length > 0 ? matches : list;
  return [...candidates].sort((a, b) => {
    const diff = createdTime(b) - createdTime(a);
    if (diff !== 0) return diff;
    return versionIdSort(b, a);
  })[0];
}

export function selectVersionsToDelete(versions, options = {}) {
  const list = Array.isArray(versions) ? versions.filter(Boolean) : [];
  const keep = selectCurrentVersion(list, options);
  if (!keep) return { keep: null, delete: [], alreadyClean: true };
  const deleteList = list
    .filter((version) => String(version.id) !== String(keep.id))
    .sort((a, b) => {
      const diff = createdTime(b) - createdTime(a);
      return diff !== 0 ? diff : versionIdSort(b, a);
    });
  return { keep, delete: deleteList, alreadyClean: deleteList.length === 0 };
}

export function packageVersionsPath(ownerType, owner, packageName) {
  const scope = ownerType === 'org' ? 'orgs' : 'users';
  return `/${scope}/${encodeURIComponent(owner)}/packages/container/${encodeURIComponent(packageName)}/versions`;
}

function authHeaders(token) {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'ainella-ghcr-cleanup',
  };
}

async function safeErrorBody(response) {
  try {
    const text = await response.text();
    return text.replace(/\s+/g, ' ').slice(0, 240);
  } catch {
    return '';
  }
}

async function apiRequest(fetchImpl, url, { token, method = 'GET', retries = 2, sleep = defaultSleep }) {
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    let response;
    try {
      response = await fetchImpl(url, { method, headers: authHeaders(token) });
    } catch (error) {
      lastError = new Error(
        `GitHub API ${method} ${url} network error: ${error instanceof Error ? error.message : String(error)}`,
      );
      if (attempt < retries) {
        await sleep(250 * (attempt + 1));
        continue;
      }
      throw lastError;
    }
    if (response.status === 404) {
      const body = await safeErrorBody(response);
      throw new Error(
        `GitHub API ${method} ${url} returned 404 Not Found${body ? `: ${body}` : ''}. ` +
          'Check repository/package name and owner type (user vs org), package visibility, and that GITHUB_TOKEN has packages write access to the package.',
      );
    }
    if (response.ok) return response;
    const body = await safeErrorBody(response);
    const message = `GitHub API ${method} ${url} failed with HTTP ${response.status}${body ? `: ${body}` : ''}`;
    lastError = new Error(message);
    if (response.status === 429 || response.status >= 500) {
      if (attempt < retries) {
        await sleep(250 * (attempt + 1));
        continue;
      }
    }
    throw lastError;
  }
  throw lastError || new Error(`GitHub API ${method} ${url} failed`);
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function resolveOwnerType({
  fetchImpl = fetch,
  token,
  owner,
  ownerType,
  apiBase = 'https://api.github.com',
  retries = 2,
  sleep = defaultSleep,
} = {}) {
  const explicit = String(ownerType || '').trim().toLowerCase();
  if (explicit.includes('org')) return 'org';
  if (explicit.includes('user')) return 'user';
  if (!owner) throw new Error('Owner is required for GHCR cleanup');
  const url = `${apiBase.replace(/\/$/, '')}/users/${encodeURIComponent(owner)}`;
  try {
    const response = await apiRequest(fetchImpl, url, { token, retries, sleep });
    const data = await response.json();
    const type = String(data && data.type ? data.type : '').toLowerCase();
    if (type === 'organization') return 'org';
    return 'user';
  } catch (error) {
    throw new Error(
      `Unable to determine whether GHCR package owner '${owner}' is a user or organization: ${error instanceof Error ? error.message : String(error)}. Pass --owner-type user|org or set GITHUB_REPOSITORY_OWNER_TYPE.`,
    );
  }
}

export async function listPackageVersions({
  fetchImpl = fetch,
  token,
  ownerType,
  owner,
  packageName = DEFAULT_PACKAGE_NAME,
  apiBase = 'https://api.github.com',
  perPage = 100,
  maxPages = 1000,
  retries = 2,
  sleep = defaultSleep,
} = {}) {
  if (!token) throw new Error('A GitHub token with packages:write is required for GHCR cleanup');
  const basePath = packageVersionsPath(ownerType, owner, packageName);
  const all = [];
  const seen = new Set();
  for (let page = 1; page <= maxPages; page += 1) {
    const url = `${apiBase.replace(/\/$/, '')}${basePath}?per_page=${perPage}&page=${page}`;
    const response = await apiRequest(fetchImpl, url, { token, retries, sleep });
    const data = await response.json();
    if (!Array.isArray(data)) {
      throw new Error(`GitHub API returned a non-array package versions response for ${basePath}`);
    }
    let added = 0;
    for (const version of data) {
      const id = String(version && version.id);
      if (seen.has(id)) continue;
      seen.add(id);
      all.push(version);
      added += 1;
    }
    if (data.length < perPage || added === 0) break;
  }
  return all;
}

export async function deletePackageVersion({
  fetchImpl = fetch,
  token,
  ownerType,
  owner,
  packageName = DEFAULT_PACKAGE_NAME,
  versionId,
  apiBase = 'https://api.github.com',
  retries = 2,
  sleep = defaultSleep,
}) {
  const url = `${apiBase.replace(/\/$/, '')}${packageVersionsPath(ownerType, owner, packageName)}/${encodeURIComponent(String(versionId))}`;
  await apiRequest(fetchImpl, url, { token, method: 'DELETE', retries, sleep });
}

export async function cleanupGhcrPackage(options = {}) {
  const {
    fetchImpl = fetch,
    token,
    owner,
    ownerType,
    packageName = DEFAULT_PACKAGE_NAME,
    digest = '',
    keepTag = DEFAULT_KEEP_TAG,
    apiBase = 'https://api.github.com',
    dryRun = false,
    retries = 2,
    sleep = defaultSleep,
    log = (message) => process.stdout.write(`${message}\n`),
  } = options;
  if (!token) throw new Error('A GitHub token with packages:write is required for GHCR cleanup');
  if (!owner) throw new Error('Owner is required for GHCR cleanup');
  const resolvedOwnerType = await resolveOwnerType({
    fetchImpl,
    token,
    owner,
    ownerType,
    apiBase,
    retries,
    sleep,
  });
  const listOptions = {
    fetchImpl,
    token,
    ownerType: resolvedOwnerType,
    owner,
    packageName,
    apiBase,
    retries,
    sleep,
  };
  const before = await listPackageVersions(listOptions);
  const plan = selectVersionsToDelete(before, { digest, keepTag });
  if (!plan.keep) {
    log(`GHCR cleanup: no package versions found for ${owner}/${packageName}`);
    return {
      ownerType: resolvedOwnerType,
      owner,
      packageName,
      totalBefore: 0,
      kept: null,
      deleted: [],
      remaining: 0,
      alreadyClean: true,
      dryRun,
    };
  }
  const keptSummary = {
    id: plan.keep.id,
    digest: versionDigest(plan.keep),
    tags: versionTags(plan.keep),
    createdAt: plan.keep.created_at || null,
  };
  log(
    `GHCR cleanup: ${owner}/${packageName} (${resolvedOwnerType}) found ${before.length} version(s); keeping id=${keptSummary.id}${keptSummary.digest ? ` digest=${keptSummary.digest}` : ''}; deleting ${plan.delete.length}`,
  );
  const deleted = [];
  if (!dryRun) {
    for (const version of plan.delete) {
      await deletePackageVersion({
        ...listOptions,
        versionId: version.id,
      });
      deleted.push({
        id: version.id,
        digest: versionDigest(version),
        tags: versionTags(version),
        createdAt: version.created_at || null,
      });
    }
  } else {
    for (const version of plan.delete) {
      deleted.push({
        id: version.id,
        digest: versionDigest(version),
        tags: versionTags(version),
        createdAt: version.created_at || null,
      });
    }
  }

  let remainingVersions = before;
  if (!dryRun) {
    remainingVersions = await listPackageVersions(listOptions);
    const leftover = remainingVersions.filter(
      (version) => String(version.id) !== String(plan.keep.id),
    );
    if (leftover.length > 0) {
      for (const version of leftover) {
        await deletePackageVersion({ ...listOptions, versionId: version.id });
      }
      remainingVersions = await listPackageVersions(listOptions);
      const stillLeft = remainingVersions.filter(
        (version) => String(version.id) !== String(plan.keep.id),
      );
      if (stillLeft.length > 0) {
        throw new Error(
          `GHCR cleanup verification failed: expected only version ${plan.keep.id} to remain, still present: ${stillLeft.map((v) => v.id).join(', ')}`,
        );
      }
    }
  }
  log(
    `GHCR cleanup complete: ${dryRun ? 'dry-run ' : ''}deleted ${deleted.length} old version(s); ${remainingVersions.length} version(s) remain`,
  );
  return {
    ownerType: resolvedOwnerType,
    owner,
    packageName,
    totalBefore: before.length,
    kept: keptSummary,
    deleted,
    remaining: dryRun ? before.length - deleted.length : remainingVersions.length,
    alreadyClean: plan.alreadyClean,
    dryRun,
  };
}

function parseCli(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      options.dryRun = true;
      continue;
    }
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument: ${arg}`);
    const key = arg.slice(2);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`Option --${key} requires a value`);
    }
    i += 1;
    const mapping = {
      owner: 'owner',
      'owner-type': 'ownerType',
      package: 'packageName',
      digest: 'digest',
      tag: 'keepTag',
      'api-base': 'apiBase',
    };
    if (!(key in mapping)) throw new Error(`Unknown option: --${key}`);
    options[mapping[key]] = value;
  }
  return options;
}

export async function runGhcrCleanupCli(argv = process.argv.slice(2), env = process.env) {
  try {
    const cliOptions = parseCli(argv);
    const token = env.GITHUB_TOKEN || env.GH_TOKEN || '';
    const owner = cliOptions.owner || env.GITHUB_REPOSITORY_OWNER || '';
    const ownerType = cliOptions.ownerType || env.GITHUB_REPOSITORY_OWNER_TYPE || '';
    const packageName =
      cliOptions.packageName || env.GHCR_PACKAGE_NAME || DEFAULT_PACKAGE_NAME;
    const digest = cliOptions.digest || env.GHCR_DIGEST || '';
    const result = await cleanupGhcrPackage({
      token,
      owner,
      ownerType,
      packageName,
      digest,
      keepTag: cliOptions.keepTag || DEFAULT_KEEP_TAG,
      apiBase: cliOptions.apiBase || env.GITHUB_API_URL || 'https://api.github.com',
      dryRun: Boolean(cliOptions.dryRun),
      log: (message) => process.stdout.write(`${message}\n`),
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(
      `GHCR cleanup failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }
}

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(path.resolve(entry)).href;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const code = await runGhcrCleanupCli();
  process.exitCode = code;
}
