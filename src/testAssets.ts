import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import * as z from 'zod/v4';
import { parse, stringify } from 'yaml';
import {
  DEFAULT_TEST_ASSET_ALLOWED_HOSTS,
  validateTestAssetUrl,
} from './security.js';

export type TestAssetType = 'ui' | 'api';

export interface TestAsset {
  id: string;
  label?: string;
  type: TestAssetType;
  url: string;
  credentials: Record<string, string>;
}

export interface TestAssetsConfig {
  version: 1;
  assets: TestAsset[];
}

export class TestAssetsValidationError extends Error {
  constructor(
    message: string,
    public readonly issues: string[] = [],
  ) {
    super(message);
    this.name = 'TestAssetsValidationError';
  }
}

const assetSchema = z.object({
  id: z
    .string()
    .min(1, 'Asset id is required')
    .max(80)
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/, 'Asset id must use letters, numbers, dashes or underscores'),
  label: z.string().max(160).optional(),
  type: z.enum(['ui', 'api'], { message: 'Asset type must be "ui" or "api"' }),
  url: z
    .string()
    .min(1, 'Asset URL is required')
    .refine((value) => {
      try {
        const parsed = new URL(value);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
      } catch {
        return false;
      }
    }, 'Asset URL must be a valid http(s) URL'),
  credentials: z
    .record(z.string().max(200), z.string().max(10000))
    .optional()
    .refine((value) => !value || Object.keys(value).length <= 100, 'Too many credential entries'),
});

const configSchema = z
  .object({
    version: z.literal(1, { message: 'test_assets.yaml version must be 1' }),
    assets: z.array(assetSchema).max(100, 'Too many test assets'),
  })
  .superRefine((raw, ctx) => {
    const seen = new Set<string>();
    raw.assets.forEach((asset, index) => {
      if (seen.has(asset.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['assets', index, 'id'],
          message: `Duplicate asset id: ${asset.id}`,
        });
      }
      seen.add(asset.id);
      for (const key of Object.keys(asset.credentials || {})) {
        if (!key.trim()) {
          ctx.addIssue({
            code: 'custom',
            path: ['assets', index, 'credentials'],
            message: 'Credential keys must be non-empty strings',
          });
        }
      }
    });
  });

function issuesFromZod(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const where = issue.path.length ? `${issue.path.join('.')}: ` : '';
    return `${where}${issue.message}`;
  });
}

function normalizeConfig(
  input: unknown,
  allowedHosts: string[] | null = DEFAULT_TEST_ASSET_ALLOWED_HOSTS,
): TestAssetsConfig {
  const parsed = configSchema.safeParse(input);
  if (!parsed.success) {
    const issues = issuesFromZod(parsed.error);
    throw new TestAssetsValidationError(`Invalid test assets: ${issues[0] || 'validation failed'}`, issues);
  }
  const normalized: TestAssetsConfig = {
    version: 1,
    assets: parsed.data.assets.map((asset) => {
      const entry: TestAsset = {
        id: asset.id,
        type: asset.type,
        url: asset.url,
        credentials: Object.fromEntries(
          Object.entries(asset.credentials || {}).map(([key, value]) => [key, String(value)]),
        ),
      };
      if (asset.label !== undefined && asset.label !== '') entry.label = asset.label;
      return entry;
    }),
  };
  if (allowedHosts !== null) {
    const issues: string[] = [];
    for (const asset of normalized.assets) {
      const result = validateTestAssetUrl(asset.url, allowedHosts);
      if (!result.ok) {
        issues.push(`Asset "${asset.id}": ${result.error || 'URL is not allowed'}`);
      }
    }
    if (issues.length > 0) {
      throw new TestAssetsValidationError(
        `Invalid test assets: ${issues[0]}`,
        issues,
      );
    }
  }
  return normalized;
}

export function validateTestAssets(
  input: unknown,
  allowedHosts: string[] = DEFAULT_TEST_ASSET_ALLOWED_HOSTS,
): TestAssetsConfig {
  return normalizeConfig(input, allowedHosts);
}

export function parseTestAssetsYaml(
  text: string,
  allowedHosts: string[] | null = DEFAULT_TEST_ASSET_ALLOWED_HOSTS,
): TestAssetsConfig {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (error) {
    const message = error instanceof Error ? error.message.split('\n')[0] : 'invalid YAML';
    throw new TestAssetsValidationError(`test_assets.yaml is not valid YAML: ${message}`);
  }
  return normalizeConfig(raw, allowedHosts);
}

export function serializeTestAssetsYaml(
  configInput: TestAssetsConfig | unknown,
  allowedHosts: string[] | null = null,
): string {
  const config = normalizeConfig(configInput, allowedHosts);
  const doc = {
    version: 1,
    assets: config.assets.map((asset) => {
      const out: Record<string, unknown> = { id: asset.id };
      if (asset.label) out.label = asset.label;
      out.type = asset.type;
      out.url = asset.url;
      out.credentials = Object.fromEntries(
        Object.entries(asset.credentials || {}).sort(([a], [b]) => a.localeCompare(b)),
      );
      return out;
    }),
  };
  return stringify(doc, { lineWidth: 0 });
}

export function defaultTestAssets(): TestAssetsConfig {
  return {
    version: 1,
    assets: [
      {
        id: 'demo-ui',
        label: 'Demo Notes UI',
        type: 'ui',
        url: 'http://demo-app:3100',
        credentials: { username: 'demo@example.com', password: 'demo-password' },
      },
      {
        id: 'demo-api',
        label: 'Demo Notes API',
        type: 'api',
        url: 'http://demo-app:3100',
        credentials: { token: 'demo-token' },
      },
    ],
  };
}

export function readTestAssetsFile(
  filePath: string,
  fallbackToDefault = true,
  allowedHosts: string[] = DEFAULT_TEST_ASSET_ALLOWED_HOSTS,
): TestAssetsConfig {
  if (!fs.existsSync(filePath)) {
    if (fallbackToDefault) {
      return normalizeConfig(defaultTestAssets(), allowedHosts);
    }
    throw new TestAssetsValidationError(`test_assets.yaml not found at ${filePath}`);
  }
  return parseTestAssetsYaml(fs.readFileSync(filePath, 'utf8'), allowedHosts);
}

export function writeTestAssetsFileAtomic(
  filePath: string,
  configInput: unknown,
  allowedHosts: string[] = DEFAULT_TEST_ASSET_ALLOWED_HOSTS,
): TestAssetsConfig {
  const config = normalizeConfig(configInput, allowedHosts);
  const yaml = serializeTestAssetsYaml(config, null);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`,
  );
  const fd = fs.openSync(tmpPath, 'w', 0o600);
  try {
    fs.writeFileSync(fd, yaml, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup errors
    }
    throw error;
  }
  return config;
}

export function collectCredentialValues(config: TestAssetsConfig | null | undefined): string[] {
  if (!config) return [];
  const values = new Set<string>();
  for (const asset of config.assets) {
    for (const value of Object.values(asset.credentials || {})) {
      if (typeof value === 'string' && value.length > 0) values.add(value);
    }
  }
  return [...values].sort((a, b) => b.length - a.length);
}

export function collectCredentialValuesFromFile(filePath: string): string[] {
  try {
    if (!fs.existsSync(filePath)) return [];
    return collectCredentialValues(
      parseTestAssetsYaml(fs.readFileSync(filePath, 'utf8'), null),
    );
  } catch {
    return [];
  }
}

export function redactSecrets(text: string, secrets: string[]): string {
  if (!text || secrets.length === 0) return text;
  let out = text;
  for (const secret of secrets) {
    if (!secret) continue;
    out = out.split(secret).join('[REDACTED]');
  }
  return out;
}

export function maskTestAssets(config: TestAssetsConfig): TestAssetsConfig {
  return {
    version: 1,
    assets: config.assets.map((asset) => ({
      ...asset,
      credentials: Object.fromEntries(
        Object.entries(asset.credentials || {}).map(([key]) => [key, '••••••••']),
      ),
    })),
  };
}

export function browserSafeTestAssets(config: TestAssetsConfig): {
  config: TestAssetsConfig;
  preview: string;
} {
  return {
    config,
    preview: serializeTestAssetsYaml(maskTestAssets(config), null),
  };
}
