import { expect, test } from '@playwright/test';
import { loadTestAssets } from '../helpers/test-assets';

test('test_assets.yaml is valid and loaded from the workspace', () => {
  const config = loadTestAssets();
  expect(config.version).toBe(1);
  expect(config.assets.length).toBeGreaterThan(0);
  for (const asset of config.assets) {
    expect(asset.id.length).toBeGreaterThan(0);
    expect(['ui', 'api']).toContain(asset.type);
    expect(() => new URL(asset.url)).not.toThrow();
  }
});
