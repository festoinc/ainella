import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {
  DEFAULT_TEST_ASSET_ALLOWED_HOSTS,
  parseAllowedHosts,
  redactValueWithSecrets,
} from './security.js';
import { parseEnvKeyList } from './testEnv.js';

export interface Config {
  port: number;
  uiUsername: string;
  uiPassword: string;
  mcpAuthToken: string;
  allowInsecureMcp: boolean;
  allowDemoMode: boolean;
  nodeEnv: string;
  /** Bootstrap allowlist from TEST_ASSET_ALLOWED_HOSTS (or non-production demo default). */
  testAssetAllowedHosts: string[];
  /** Where testAssetAllowedHosts came from before settings initialization. */
  testAssetAllowedHostsSource?: 'env' | 'default' | 'unset';
  /**
   * Optional live getter wired by the runtime after SQLite migrations/settings
   * seeding. When present, all Test Assets/workspace validation paths read the
   * current persisted settings value without restarting.
   */
  testAssetAllowedHostsProvider?: () => string[];
  dbPath: string;
  artifactsDir: string;
  publicDir: string;
  piProvider: string;
  piModel: string;
  piProviderApiKey: string;
  piCommand: string;
  piSessionDir: string;
  piWorkerTimeoutSeconds: number;
  piArchitectTimeoutSeconds: number;
  architectProcessAttempts: number;
  testCommand: string;
  testTimeoutSeconds: number;
  testEnvKeys: string[];
  testEnvFile: string;
  testRepoPath: string;
  testRepoTemplatePath: string;
  testAssetsPath: string;
  workspaceRoot: string;
  reviewWorkspaceRoot: string;
  workerConcurrency: 1;
  workerEnabled: boolean;
  workerPollMs: number;
  maxAttempts: number;
  seedDemo: boolean;
  deliveryMode: 'local' | 'remote';
  testRepoRemoteUrl: string;
  testRepoBaseBranch: string;
  testRepoSshKeyPath: string;
  testRepoSshKnownHostsPath: string;
  gitSshCommand: string;
  gitAuthorName: string;
  gitAuthorEmail: string;
  logLevel: 'debug' | 'info' | 'warn' | 'error' | 'silent';
  logFormat: 'json' | 'pretty';
  trustProxy: boolean | number | string;
  rateLimitEnabled: boolean;
  rateLimitMcpPerMinute: number;
  rateLimitApiPerMinute: number;
  rateLimitTestAssetsWritesPerMinute: number;
  rateLimitSettingsWritesPerMinute: number;
}

function numberEnv(value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function boolEnv(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase());
}

function positiveIntEnv(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value === '') return fallback;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${name} '${value}': expected a positive integer`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`Invalid ${name} '${value}': expected a positive integer`);
  }
  return parsed;
}

function parseLogLevel(value: string | undefined): Config['logLevel'] {
  if (value === undefined || value.trim() === '') return 'info';
  const normalized = value.trim().toLowerCase();
  if (['debug', 'info', 'warn', 'error', 'silent'].includes(normalized)) {
    return normalized as Config['logLevel'];
  }
  throw new Error(`Invalid LOG_LEVEL '${value}': expected debug|info|warn|error|silent`);
}

function parseLogFormat(value: string | undefined): Config['logFormat'] {
  if (value === undefined || value.trim() === '') return 'json';
  const normalized = value.trim().toLowerCase();
  if (normalized === 'json' || normalized === 'pretty') return normalized;
  throw new Error(`Invalid LOG_FORMAT '${value}': expected json|pretty`);
}

function validateTrustProxyToken(token: string, raw: string): void {
  const lower = token.toLowerCase();
  if (['loopback', 'linklocal', 'uniquelocal'].includes(lower)) return;
  const [address, prefix, ...rest] = token.split('/');
  if (rest.length > 0) throw new Error(`Invalid TRUST_PROXY '${raw}': invalid proxy entry '${token}'`);
  if (net.isIP(address) === 0) {
    throw new Error(`Invalid TRUST_PROXY '${raw}': invalid proxy entry '${token}'`);
  }
  if (prefix !== undefined && (!/^\d+$/.test(prefix) || Number(prefix) < 0 || Number(prefix) > 128)) {
    throw new Error(`Invalid TRUST_PROXY '${raw}': invalid proxy prefix '${token}'`);
  }
}

function parseTrustProxy(value: string | undefined): Config['trustProxy'] {
  if (value === undefined) return false;
  const raw = value.trim();
  if (raw === '') return false;
  const lower = raw.toLowerCase();
  if (['false', 'off', 'no', '0'].includes(lower)) return false;
  if (['true', 'on', 'yes'].includes(lower)) return true;
  if (/^\d+$/.test(raw)) {
    const hops = Number(raw);
    if (!Number.isSafeInteger(hops) || hops < 0) {
      throw new Error(`Invalid TRUST_PROXY '${value}'`);
    }
    return hops === 0 ? false : hops;
  }
  const entries = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (entries.length === 0) {
    throw new Error(`Invalid TRUST_PROXY '${value}'`);
  }
  for (const entry of entries) validateTrustProxyToken(entry, value);
  return entries.join(',');
}

/**
 * Resolve a secret from `<NAME>_FILE` when set (precedence), otherwise `<NAME>`.
 * File contents have trailing CR/LF trimmed. Errors mention only the variable
 * and file path — never the secret contents.
 */
export function resolveSecretEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  label: string,
  options: { allowEmpty?: boolean } = {},
): string {
  const fileVar = `${name}_FILE`;
  const rawFile = env[fileVar];
  const filePath = typeof rawFile === 'string' ? rawFile.trim() : '';
  let value: string;
  if (filePath) {
    let contents: string;
    try {
      contents = fs.readFileSync(filePath, 'utf8');
    } catch (error) {
      const code =
        error && typeof error === 'object' && 'code' in error
          ? String((error as { code?: unknown }).code || 'read error')
          : 'read error';
      throw new Error(`${fileVar} (${filePath}) could not be read for ${label}: ${code}`);
    }
    value = contents.replace(/[\r\n]+$/, '');
    if (!value) {
      throw new Error(`${fileVar} (${filePath}) is empty; ${label} must be non-empty`);
    }
    return value;
  }
  value = typeof env[name] === 'string' ? env[name] : '';
  if (!value && !options.allowEmpty) {
    throw new Error(`${name} (or ${fileVar}) is required and must be non-empty (${label})`);
  }
  return value;
}

/**
 * Production startup guard: refuse to run with demo defaults unless the operator
 * explicitly opts in with ALLOW_DEMO_MODE=true. Error messages name offending
 * variables/settings only and never include resolved secret values.
 */
export function validateProductionGuard(config: Config): void {
  const nodeEnv = (config.nodeEnv || '').trim().toLowerCase();
  if (nodeEnv !== 'production' || config.allowDemoMode) return;
  const offenders: string[] = [];
  if (config.uiPassword === 'demo-password') {
    offenders.push('UI_PASSWORD (or UI_PASSWORD_FILE) resolves to the demo default');
  }
  if (config.mcpAuthToken === 'demo-token') {
    offenders.push('MCP_AUTH_TOKEN (or MCP_AUTH_TOKEN_FILE) resolves to the demo default');
  }
  if (config.seedDemo) {
    offenders.push('SEED_DEMO=true');
  }
  if (config.allowInsecureMcp) {
    offenders.push('ALLOW_INSECURE_MCP=true');
  }
  if (offenders.length > 0) {
    throw new Error(
      `Refusing to start in production with insecure demo settings: ${offenders.join('; ')}. ` +
        'Replace demo credentials, set SEED_DEMO=false and ALLOW_INSECURE_MCP=false, ' +
        'or explicitly set ALLOW_DEMO_MODE=true only for demo-only deployments.',
    );
  }
}

export function collectConfigSecretValues(config: Config): string[] {
  const values = new Set<string>();
  for (const value of [config.piProviderApiKey, config.mcpAuthToken, config.uiPassword]) {
    if (typeof value === 'string' && value.length > 0) values.add(value);
  }
  return [...values].sort((a, b) => b.length - a.length);
}

export function redactConfigSecrets(config: Config, text: string): string {
  return redactValueWithSecrets(text, collectConfigSecretValues(config));
}

export function loadEnvFile(file = '.env'): void {
  if (!fs.existsSync(file)) return;
  const loader = (process as unknown as { loadEnvFile?: (p: string) => void }).loadEnvFile;
  if (typeof loader === 'function') {
    loader.call(process, file);
    return;
  }
  // Minimal fallback for older Node versions.
  for (const rawLine of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || !line.includes('=')) continue;
    const idx = line.indexOf('=');
    const key = line.slice(0, idx).trim();
    const value = line.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
    if (!(key in process.env)) process.env[key] = value;
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const root = process.cwd();
  const rawDeliveryMode = (env.DELIVERY_MODE || 'local').trim();
  if (rawDeliveryMode !== 'local' && rawDeliveryMode !== 'remote') {
    throw new Error(
      `Invalid DELIVERY_MODE '${env.DELIVERY_MODE}': expected 'local' or 'remote'`,
    );
  }
  const deliveryMode: 'local' | 'remote' = rawDeliveryMode;

  const uiUsername = (env.UI_USERNAME || 'admin').trim() || 'admin';
  if (uiUsername.includes(':')) {
    throw new Error('UI_USERNAME must not contain a colon');
  }
  const uiPassword = resolveSecretEnv(env, 'UI_PASSWORD', 'dashboard Basic Auth password', {
    allowEmpty: false,
  });

  const allowInsecureMcp = boolEnv(env.ALLOW_INSECURE_MCP, false);
  const mcpAuthToken = resolveSecretEnv(env, 'MCP_AUTH_TOKEN', 'MCP bearer token', {
    allowEmpty: true,
  });
  if (!mcpAuthToken && !allowInsecureMcp) {
    throw new Error(
      'MCP_AUTH_TOKEN (or MCP_AUTH_TOKEN_FILE) is required and must be non-empty; set ALLOW_INSECURE_MCP=true only for local development',
    );
  }

  const piProviderApiKey = resolveSecretEnv(env, 'PI_PROVIDER_API_KEY', 'Pi provider API key', {
    allowEmpty: true,
  });

  const nodeEnv = (env.NODE_ENV || '').trim().toLowerCase();
  const allowDemoMode = boolEnv(env.ALLOW_DEMO_MODE, false);
  const rawAllowedHosts = (env.TEST_ASSET_ALLOWED_HOSTS ?? '').trim();
  let testAssetAllowedHosts: string[];
  let testAssetAllowedHostsSource: 'env' | 'default' | 'unset';
  if (rawAllowedHosts) {
    try {
      testAssetAllowedHosts = parseAllowedHosts(rawAllowedHosts);
    } catch (error) {
      throw new Error(
        `Invalid TEST_ASSET_ALLOWED_HOSTS: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (testAssetAllowedHosts.length === 0) {
      throw new Error('Invalid TEST_ASSET_ALLOWED_HOSTS: at least one host entry is required');
    }
    testAssetAllowedHostsSource = 'env';
  } else if (nodeEnv === 'production') {
    // The database may already contain a persisted allowed_hosts setting. A fresh
    // production database with no persisted setting is rejected in createRuntime
    // before ensureTestRepo, where DB state is known.
    testAssetAllowedHosts = [];
    testAssetAllowedHostsSource = 'unset';
  } else {
    testAssetAllowedHosts = [...DEFAULT_TEST_ASSET_ALLOWED_HOSTS];
    testAssetAllowedHostsSource = 'default';
  }

  const dbPath = env.DB_PATH || path.join(root, 'data', 'manager.sqlite');
  const testRepoPath = env.TEST_REPO_PATH || path.join(root, 'data', 'test-repo');
  const workspaceRoot = env.WORKSPACE_ROOT || path.join(root, 'data', 'workspaces');
  const reviewWorkspaceRoot =
    env.REVIEW_WORKSPACE_ROOT || path.join(root, 'data', 'review-workspaces');
  const testRepoTemplatePath =
    env.TEST_REPO_TEMPLATE_PATH || path.join(root, 'fixtures', 'demo-e2e');
  const logLevel = parseLogLevel(env.LOG_LEVEL);
  const logFormat = parseLogFormat(env.LOG_FORMAT);
  const trustProxy = parseTrustProxy(env.TRUST_PROXY);
  const rateLimitEnabled = boolEnv(env.RATE_LIMIT_ENABLED, true);
  const rateLimitMcpPerMinute = positiveIntEnv(
    env.RATE_LIMIT_MCP_PER_MINUTE,
    120,
    'RATE_LIMIT_MCP_PER_MINUTE',
  );
  const rateLimitApiPerMinute = positiveIntEnv(
    env.RATE_LIMIT_API_PER_MINUTE,
    300,
    'RATE_LIMIT_API_PER_MINUTE',
  );
  const rateLimitTestAssetsWritesPerMinute = positiveIntEnv(
    env.RATE_LIMIT_TEST_ASSETS_WRITES_PER_MINUTE,
    30,
    'RATE_LIMIT_TEST_ASSETS_WRITES_PER_MINUTE',
  );
  const rateLimitSettingsWritesPerMinute = positiveIntEnv(
    env.RATE_LIMIT_SETTINGS_WRITES_PER_MINUTE,
    30,
    'RATE_LIMIT_SETTINGS_WRITES_PER_MINUTE',
  );
  const config: Config = {
    port: numberEnv(env.PORT, 8787),
    uiUsername,
    uiPassword,
    mcpAuthToken,
    allowInsecureMcp,
    allowDemoMode,
    nodeEnv,
    testAssetAllowedHosts,
    testAssetAllowedHostsSource,
    dbPath,
    artifactsDir: env.ARTIFACTS_DIR || path.join(root, 'data', 'artifacts'),
    publicDir: env.PUBLIC_DIR || path.join(root, 'public'),
    piProvider: env.PI_PROVIDER || 'opencode-go',
    piModel: env.PI_MODEL || 'deepseek-v4.1-flash',
    piProviderApiKey,
    piCommand: env.PI_COMMAND || 'pi',
    piSessionDir: env.PI_SESSION_DIR || path.join(root, 'data', 'pi-sessions'),
    piWorkerTimeoutSeconds: numberEnv(env.PI_WORKER_TIMEOUT_SECONDS, 1800),
    piArchitectTimeoutSeconds: numberEnv(env.PI_ARCHITECT_TIMEOUT_SECONDS, 1800),
    architectProcessAttempts: Math.max(1, Math.floor(numberEnv(env.ARCHITECT_PROCESS_ATTEMPTS, 2))),
    testCommand: env.TEST_COMMAND || 'npx playwright test',
    testTimeoutSeconds: numberEnv(env.TEST_TIMEOUT_SECONDS, 600),
    testEnvKeys: parseEnvKeyList(env.TEST_ENV_KEYS),
    testEnvFile: env.TEST_ENV_FILE || '',
    testRepoPath,
    testRepoTemplatePath,
    testAssetsPath: env.TEST_ASSETS_PATH || path.join(testRepoPath, 'test_assets.yaml'),
    workspaceRoot,
    reviewWorkspaceRoot,
    // Worker concurrency is intentionally fixed at one job at a time.
    workerConcurrency: 1,
    workerEnabled: boolEnv(env.WORKER_ENABLED, true),
    workerPollMs: numberEnv(env.WORKER_POLL_MS, 300),
    maxAttempts: Math.max(1, numberEnv(env.MAX_ATTEMPTS, 3)),
    seedDemo: boolEnv(env.SEED_DEMO, true),
    deliveryMode,
    testRepoRemoteUrl: (env.TEST_REPO_REMOTE_URL || '').trim(),
    testRepoBaseBranch: (env.TEST_REPO_BASE_BRANCH || 'main').trim() || 'main',
    testRepoSshKeyPath: (env.TEST_REPO_SSH_KEY_PATH || '').trim(),
    testRepoSshKnownHostsPath: (env.TEST_REPO_SSH_KNOWN_HOSTS_PATH || '').trim(),
    gitSshCommand: (env.GIT_SSH_COMMAND || '').trim(),
    gitAuthorName: (env.GIT_AUTHOR_NAME || 'Remote AI Manager').trim() || 'Remote AI Manager',
    gitAuthorEmail:
      (env.GIT_AUTHOR_EMAIL || 'ai-manager@example.local').trim() ||
      'ai-manager@example.local',
    logLevel,
    logFormat,
    trustProxy,
    rateLimitEnabled,
    rateLimitMcpPerMinute,
    rateLimitApiPerMinute,
    rateLimitTestAssetsWritesPerMinute,
    rateLimitSettingsWritesPerMinute,
  };
  validateProductionGuard(config);
  return config;
}
