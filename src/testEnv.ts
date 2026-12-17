import fs from 'node:fs';

export function providerApiKeyEnvName(provider: string): string {
  const normalized = provider.toLowerCase();
  if (normalized === 'opencode-go' || normalized === 'opencode') return 'OPENCODE_API_KEY';
  if (normalized === 'openai') return 'OPENAI_API_KEY';
  if (normalized === 'anthropic') return 'ANTHROPIC_API_KEY';
  if (normalized === 'google' || normalized === 'gemini') return 'GEMINI_API_KEY';
  return `${provider.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`;
}

// Only these runtime variables are inherited from the manager process by the
// configured test command. Everything else must be explicitly allowed by the
// project/global testEnvKeys configuration.
export const SAFE_TEST_RUNTIME_ENV_KEYS = [
  'PATH',
  'HOME',
  'TMPDIR',
  'TMP',
  'TEMP',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LC_MESSAGES',
  'TZ',
  'CI',
  'PLAYWRIGHT_BROWSERS_PATH',
  'NODE_ENV',
  'NO_COLOR',
  'FORCE_COLOR',
  'XDG_CACHE_HOME',
  'XDG_CONFIG_HOME',
  'SYSTEMROOT',
  'COMSPEC',
  'PATHEXT',
] as const;

const HARD_BLOCKED_TEST_ENV_KEYS = new Set([
  'PI_PROVIDER_API_KEY',
  'PI_PROVIDER_API_KEY_FILE',
  'OPENCODE_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'MCP_AUTH_TOKEN',
  'MCP_AUTH_TOKEN_FILE',
  'UI_PASSWORD',
  'UI_PASSWORD_FILE',
]);

const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function parseEnvKeyList(value: string | string[] | undefined | null): string[] {
  if (value === undefined || value === null) return [];
  const raw = Array.isArray(value) ? value : String(value).split(',');
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const key = String(item).trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push(key);
  }
  return result;
}

export function isForbiddenTestEnvKey(key: string, provider = ''): boolean {
  if (HARD_BLOCKED_TEST_ENV_KEYS.has(key)) return true;
  if (key.startsWith('PI_') || key.startsWith('MCP_')) return true;
  if (provider && key === providerApiKeyEnvName(provider)) return true;
  if (/^(AZURE_OPENAI|OPENCODE|OPENAI|ANTHROPIC|GEMINI|GOOGLE)_API_KEY$/.test(key)) return true;
  return false;
}

export function parseTestEnvFileText(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const rawLine of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const line = trimmed.startsWith('export ') ? trimmed.slice('export '.length).trim() : trimmed;
    const index = line.indexOf('=');
    if (index <= 0) continue;
    const key = line.slice(0, index).trim();
    if (!ENV_KEY_PATTERN.test(key)) continue;
    let value = line.slice(index + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

export function readTestEnvFile(filePath: string | undefined | null): Record<string, string> {
  if (!filePath || !filePath.trim()) return {};
  try {
    if (!fs.existsSync(filePath)) return {};
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return {};
    return parseTestEnvFileText(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return {};
  }
}

export interface RestrictedTestEnvOptions {
  projectTestEnvKeys?: string[];
  globalTestEnvKeys?: string[];
  testEnvFile?: string;
  provider: string;
  managerEnv?: NodeJS.ProcessEnv;
  sourceEnv?: NodeJS.ProcessEnv;
}

export interface RestrictedTestEnvResult {
  env: NodeJS.ProcessEnv;
  configuredKeys: string[];
  missingKeys: string[];
  forbiddenKeys: string[];
  /** Values resolved for configured keys. Used only for redaction, never log or persist them. */
  configuredValues: string[];
  envFileLoaded: boolean;
}

export function buildRestrictedTestEnv(
  options: RestrictedTestEnvOptions,
): RestrictedTestEnvResult {
  const sourceEnv = options.sourceEnv || process.env;
  const env: NodeJS.ProcessEnv = {};

  for (const key of SAFE_TEST_RUNTIME_ENV_KEYS) {
    const value = sourceEnv[key];
    if (value !== undefined) env[key] = value;
  }
  env.CI = sourceEnv.CI && sourceEnv.CI.length > 0 ? sourceEnv.CI : '1';

  const envFileValues = readTestEnvFile(options.testEnvFile);
  const envFileLoaded = Object.keys(envFileValues).length > 0;

  const configuredKeys: string[] = [];
  const missingKeys: string[] = [];
  const forbiddenKeys: string[] = [];
  const configuredValues: string[] = [];
  const seenKeys = new Set<string>();

  const requestedKeys = [
    ...parseEnvKeyList(options.projectTestEnvKeys),
    ...parseEnvKeyList(options.globalTestEnvKeys),
  ];
  for (const key of requestedKeys) {
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    if (!ENV_KEY_PATTERN.test(key)) continue;
    if (isForbiddenTestEnvKey(key, options.provider)) {
      forbiddenKeys.push(key);
      continue;
    }
    let value = sourceEnv[key];
    if (value === undefined && Object.prototype.hasOwnProperty.call(envFileValues, key)) {
      value = envFileValues[key];
    }
    if (value === undefined) {
      missingKeys.push(key);
      continue;
    }
    env[key] = value;
    configuredKeys.push(key);
    if (value.length > 0) configuredValues.push(value);
  }

  // Manager-provided runtime variables (paths only; never secrets).
  for (const [key, value] of Object.entries(options.managerEnv || {})) {
    if (value !== undefined) env[key] = value;
  }

  return {
    env,
    configuredKeys,
    missingKeys,
    forbiddenKeys,
    configuredValues,
    envFileLoaded,
  };
}
