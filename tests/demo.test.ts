import fs from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { parseTestAssetsYaml } from '../src/testAssets.js';
import {
  authHeaders,
  createTestRuntime,
  resetFakePiEnv,
  runCleanups,
  startServer,
} from './helpers.js';

describe('Remote AI Manager runtime foundation', () => {
  afterEach(async () => {
    resetFakePiEnv();
    await runCleanups();
  });

  it('seeds the demo project and calculates scenario coverage', async () => {
    const { runtime } = await createTestRuntime();
    const base = await startServer(runtime);

    const overviewRes = await fetch(`${base}/api/overview`, { headers: authHeaders() });
    expect(overviewRes.status).toBe(200);
    const overview = (await overviewRes.json()) as any;
    expect(overview.project.name).toBe('Demo Notes API');
    expect(overview.stats.scenarios).toMatchObject({
      total: 6,
      covered: 3,
      failing: 1,
      uncovered: 2,
      unknown: 0,
    });
    expect(overview.config).toMatchObject({
      agentRunner: 'pi',
      provider: 'opencode-go',
      model: 'deepseek-v4.1-flash',
    });
    expect(overview.config.mock).toBeUndefined();

    const uncoveredRes = await fetch(`${base}/api/scenarios?coverage=uncovered`, { headers: authHeaders() });
    const uncovered = (await uncoveredRes.json()) as any;
    expect(uncovered.scenarios).toHaveLength(2);
    expect(uncovered.scenarios.map((s: any) => s.id)).toEqual(['scn_seed_5', 'scn_seed_6']);

    const uiRes = await fetch(`${base}/api/scenarios?surface=ui`, { headers: authHeaders() });
    const uiScenarios = (await uiRes.json()) as any;
    expect(uiScenarios.scenarios).toHaveLength(1);
    expect(uiScenarios.scenarios[0].id).toBe('scn_seed_6');
    expect(uiScenarios.scenarios[0].surface).toBe('ui');

    const directRes = await fetch(`${base}/api/scenarios?mode=direct_testing`, { headers: authHeaders() });
    const direct = (await directRes.json()) as any;
    expect(direct.scenarios.every((s: any) => s.mode === 'direct_testing')).toBe(true);

    // Read-only API rejects non-config mutations.
    const writeRes = await fetch(`${base}/api/scenarios`, { method: 'POST', headers: authHeaders() });
    expect(writeRes.status).toBe(405);

    const healthRes = await fetch(`${base}/healthz`);
    expect(healthRes.status).toBe(200);
    expect((await healthRes.json()) as any).toMatchObject({
      status: 'ok',
      agent_runner: 'pi',
      provider: 'opencode-go',
      model: 'deepseek-v4.1-flash',
    });
  });

  it('validates and atomically writes Test Assets through GET/PUT /api/test-assets', async () => {
    const { runtime, config } = await createTestRuntime();
    const base = await startServer(runtime);

    const initialRes = await fetch(`${base}/api/test-assets`, { headers: authHeaders() });
    expect(initialRes.status).toBe(200);
    const initial = (await initialRes.json()) as any;
    expect(initial.config.version).toBe(1);
    expect(initial.config.assets).toHaveLength(2);
    expect(initial.config.assets.map((asset: any) => asset.id)).toEqual(['demo-ui', 'demo-api']);
    expect(initial.config.assets[0].credentials.username).toBe('demo@example.com');
    expect(initial.preview).toContain('demo-ui');
    expect(initial.preview).not.toContain('demo@example.com');
    expect(initial.preview).not.toContain('demo-password');
    expect(initial.preview).not.toContain('demo-token');

    const updated = {
      version: 1,
      assets: [
        {
          id: 'ui-main',
          label: 'Main UI',
          type: 'ui',
          url: 'http://demo-app:3100',
          credentials: { username: 'editor@example.com', password: 'super-secret-password' },
        },
        {
          id: 'api-main',
          type: 'api',
          url: 'http://demo-app:3100/api',
          credentials: { token: 'super-secret-token', extra: 'extra-secret' },
        },
      ],
    };
    const putRes = await fetch(`${base}/api/test-assets`, {
      method: 'PUT',
      headers: authHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify(updated),
    });
    expect(putRes.status).toBe(200);
    const putBody = (await putRes.json()) as any;
    expect(putBody.config).toEqual(updated);
    expect(putBody.preview).not.toContain('super-secret-password');
    expect(putBody.preview).not.toContain('super-secret-token');

    const onDisk = parseTestAssetsYaml(fs.readFileSync(config.testAssetsPath, 'utf8'));
    expect(onDisk).toEqual(updated);
    const files = fs.readdirSync(config.testRepoPath);
    expect(files.some((name) => name.endsWith('.tmp'))).toBe(false);

    const reloadRes = await fetch(`${base}/api/test-assets`, { headers: authHeaders() });
    const reload = (await reloadRes.json()) as any;
    expect(reload.config).toEqual(updated);

    const duplicate = {
      version: 1,
      assets: [
        { id: 'dup', type: 'api', url: 'http://demo-app:3100', credentials: {} },
        { id: 'dup', type: 'ui', url: 'http://demo-app:3100', credentials: {} },
      ],
    };
    const duplicateRes = await fetch(`${base}/api/test-assets`, {
      method: 'PUT',
      headers: authHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify(duplicate),
    });
    expect(duplicateRes.status).toBe(400);
    expect(((await duplicateRes.json()) as any).error.message).toContain('Duplicate asset id');

    const badUrlRes = await fetch(`${base}/api/test-assets`, {
      method: 'PUT',
      headers: authHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({
        version: 1,
        assets: [{ id: 'bad', type: 'api', url: 'not-a-url', credentials: {} }],
      }),
    });
    expect(badUrlRes.status).toBe(400);

    const badTypeRes = await fetch(`${base}/api/test-assets`, {
      method: 'PUT',
      headers: authHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({
        version: 1,
        assets: [{ id: 'bad', type: 'graphql', url: 'http://demo-app:3100', credentials: {} }],
      }),
    });
    expect(badTypeRes.status).toBe(400);

    // Invalid writes must not modify the canonical file.
    const afterFailures = parseTestAssetsYaml(fs.readFileSync(config.testAssetsPath, 'utf8'));
    expect(afterFailures).toEqual(updated);
  });

  it('rejects MCP calls without a valid bearer token', async () => {
    const { runtime } = await createTestRuntime();
    const base = await startServer(runtime);
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: authHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(res.status).toBe(401);
  });
});
