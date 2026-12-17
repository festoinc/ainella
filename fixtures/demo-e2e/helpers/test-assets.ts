import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

export interface TestAsset {
  id: string;
  label?: string;
  type: 'ui' | 'api';
  url: string;
  credentials: Record<string, string>;
}

export interface TestAssetsConfig {
  version: 1;
  assets: TestAsset[];
}

const here = path.dirname(fileURLToPath(import.meta.url));
const workspaceRoot = path.resolve(here, '..');

export function testAssetsPath(): string {
  return process.env.TEST_ASSETS_PATH || path.join(workspaceRoot, 'test_assets.yaml');
}

export function loadTestAssets(): TestAssetsConfig {
  const raw = fs.readFileSync(testAssetsPath(), 'utf8');
  const parsed = parse(raw) as Partial<TestAssetsConfig> | null;
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.assets)) {
    throw new Error('Invalid test_assets.yaml: expected version: 1 and an assets array');
  }
  return {
    version: 1,
    assets: parsed.assets.map((asset) => ({
      id: String(asset.id),
      label: asset.label === undefined ? undefined : String(asset.label),
      type: asset.type === 'ui' ? 'ui' : 'api',
      url: String(asset.url),
      credentials: Object.fromEntries(
        Object.entries(asset.credentials || {}).map(([key, value]) => [key, String(value)]),
      ),
    })),
  };
}

export function getAsset(id: string): TestAsset {
  const asset = loadTestAssets().assets.find((item) => item.id === id);
  if (!asset) throw new Error(`Unknown test asset: ${id}`);
  return asset;
}

export function assetPath(asset: TestAsset, relativePath = ''): string {
  const base = asset.url.replace(/\/+$/, '');
  const suffix = relativePath.startsWith('/') ? relativePath : `/${relativePath}`;
  return relativePath ? `${base}${suffix}` : base;
}

export function authHeaders(asset: TestAsset): Record<string, string> {
  const headers: Record<string, string> = {};
  if (asset.credentials.token) {
    headers.authorization = `Bearer ${asset.credentials.token}`;
  } else if (asset.credentials.username !== undefined || asset.credentials.password !== undefined) {
    const raw = `${asset.credentials.username || ''}:${asset.credentials.password || ''}`;
    headers.authorization = `Basic ${Buffer.from(raw).toString('base64')}`;
  }
  return headers;
}
