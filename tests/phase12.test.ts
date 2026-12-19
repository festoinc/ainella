import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ALLOWED_HOSTS_SETTING_KEY,
  ALLOWED_HOSTS_SOURCE_SETTING_KEY,
  getEffectiveAllowedHosts,
} from '../src/allowedHosts.js';
import { loadConfig } from '../src/config.js';
import {
  CURRENT_SCHEMA_VERSION,
  createProject,
  createRequest,
  getProject,
  getRequest,
  getSchemaVersion,
  getSetting,
  openDb,
  setSetting,
  type SchemaMigrationEvent,
} from '../src/db.js';
import { configureLogger, configureLoggerFromConfig } from '../src/logger.js';
import { createRuntime, type Runtime } from '../src/runtime.js';
import { DEFAULT_TEST_ASSET_ALLOWED_HOSTS } from '../src/security.js';
import { writeTestAssetsFileAtomic } from '../src/testAssets.js';
import { prepareWorkspace } from '../src/workspace.js';
import { apiDelete, apiPost } from '../web/src/lib/api.js';
import {
  FAKE_PI_PATH,
  TEST_UI_PASSWORD,
  TEST_UI_USERNAME,
  authHeaders,
  basicAuthHeader,
  cleanups,
  createLogCapture,
  createTestRuntime,
  makeConfig,
  resetFakePiEnv,
  runCleanups,
  startServer,
} from './helpers.js';

beforeEach(() => {
  resetFakePiEnv();
});

afterEach(async () => {
  resetFakePiEnv();
  configureLogger({ level: 'silent', format: 'json', secrets: [], stream: process.stdout });
  await runCleanups();
});

function tempDir(prefix = 'ainella-phase12-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function jsonFetch(
  base: string,
  pathname: string,
  init: RequestInit = {},
  authorization: string = basicAuthHeader(),
) {
  const headers = new Headers(init.headers || {});
  if (authorization) headers.set('authorization', authorization);
  return fetch(`${base}${pathname}`, { ...init, headers });
}

async function apiError(res: Response) {
  const body = (await res.json()) as any;
  expect(body.error, JSON.stringify(body)).toBeTruthy();
  expect(typeof body.error.code).toBe('string');
  expect(typeof body.error.message).toBe('string');
  return body.error as { code: string; message: string; details?: any };
}

function postHost(base: string, host: unknown) {
  return jsonFetch(base, '/api/settings/allowed-hosts', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ host }),
  });
}

function deleteHost(base: string, host: string, encoded = false) {
  const segment = encoded ? host.replace(/\*/g, '%2A') : encodeURIComponent(host);
  return jsonFetch(base, `/api/settings/allowed-hosts/${segment}`, { method: 'DELETE' });
}

interface SseFrame {
  event?: string;
  data?: string;
  raw: string;
}

async function openSse(base: string) {
  const controller = new AbortController();
  const res = await fetch(`${base}/api/stream`, {
    headers: { Accept: 'text/event-stream', ...authHeaders() },
    signal: controller.signal,
  });
  const frames: SseFrame[] = [];
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const pump = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let separator = buffer.indexOf('\n\n');
        while (separator >= 0) {
          const raw = buffer.slice(0, separator);
          buffer = buffer.slice(separator + 2);
          if (raw.trim() && !raw.trim().split('\n').every((line) => line.startsWith(':'))) {
            const frame: SseFrame = { raw };
            for (const line of raw.split('\n')) {
              if (line.startsWith('event:')) frame.event = line.slice(6).trim();
              if (line.startsWith('data:')) frame.data = line.slice(5).trim();
            }
            frames.push(frame);
          }
          separator = buffer.indexOf('\n\n');
        }
      }
    } catch {
      // abort expected during cleanup
    }
  })();
  const waitForFrame = async (
    predicate: (frame: SseFrame) => boolean,
    timeoutMs = 4000,
  ): Promise<SseFrame> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = frames.find(predicate);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    throw new Error(`Timed out waiting for SSE frame; saw ${frames.map((f) => f.raw).join(' | ')}`);
  };
  const close = async () => {
    controller.abort();
    try {
      await reader.cancel();
    } catch {
      // ignore
    }
    await Promise.race([pump, new Promise((resolve) => setTimeout(resolve, 200))]);
  };
  cleanups.push(close);
  return { res, frames, waitForFrame, close };
}

function productionEnv(dir: string, overrides: Record<string, string> = {}): Record<string, string> {
  return {
    NODE_ENV: 'production',
    UI_USERNAME: TEST_UI_USERNAME,
    UI_PASSWORD: 'phase12-real-ui-secret',
    MCP_AUTH_TOKEN: 'phase12-real-mcp-secret',
    PI_PROVIDER_API_KEY: 'phase12-real-provider-secret',
    ALLOW_DEMO_MODE: 'false',
    SEED_DEMO: 'false',
    ALLOW_INSECURE_MCP: 'false',
    TEST_ASSET_ALLOWED_HOSTS: '',
    DB_PATH: path.join(dir, 'manager.sqlite'),
    ARTIFACTS_DIR: path.join(dir, 'artifacts'),
    PI_SESSION_DIR: path.join(dir, 'pi-sessions'),
    PI_COMMAND: FAKE_PI_PATH,
    WORKER_ENABLED: 'false',
    TEST_REPO_PATH: path.join(dir, 'test-repo'),
    TEST_REPO_TEMPLATE_PATH: path.resolve('fixtures/demo-e2e'),
    WORKSPACE_ROOT: path.join(dir, 'workspaces'),
    REVIEW_WORKSPACE_ROOT: path.join(dir, 'review-workspaces'),
    DELIVERY_MODE: 'local',
    TEST_REPO_BASE_BRANCH: 'main',
    LOG_LEVEL: 'silent',
    LOG_FORMAT: 'json',
    BACKUP_DIR: path.join(dir, 'backups'),
    ...overrides,
  };
}

describe('Phase 12 settings persistence, seed/bootstrap semantics and migration', () => {
  it('seeds allowed hosts from bootstrap env on a fresh DB and reports canonical hosts/usage/source', async () => {
    const { runtime } = await createTestRuntime({
      testAssetAllowedHosts: ['Demo-App', '*.Example.COM', '.Legacy.Example'],
      testAssetAllowedHostsSource: 'env',
      workerEnabled: false,
    });
    const base = await startServer(runtime);

    const res = await fetch(`${base}/api/settings/allowed-hosts`, { headers: authHeaders() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body).toEqual({
      allowedHosts: ['demo-app', '*.example.com', '*.legacy.example'],
      usage: [
        { host: 'demo-app', assetIds: ['demo-ui', 'demo-api'] },
        { host: '*.example.com', assetIds: [] },
        { host: '*.legacy.example', assetIds: [] },
      ],
      source: 'env',
    });

    const row = getSetting(runtime.db, ALLOWED_HOSTS_SETTING_KEY);
    expect(row).toBeTruthy();
    expect(JSON.parse(row!.valueJson)).toEqual([
      'demo-app',
      '*.example.com',
      '*.legacy.example',
    ]);
    expect(JSON.parse(getSetting(runtime.db, ALLOWED_HOSTS_SOURCE_SETTING_KEY)!.valueJson)).toBe(
      'env',
    );
    expect(runtime.config.testAssetAllowedHosts).toEqual([
      'demo-app',
      '*.example.com',
      '*.legacy.example',
    ]);
  });

  it('uses non-production demo defaults with source=default when bootstrap env is empty', async () => {
    const { runtime } = await createTestRuntime({
      nodeEnv: 'test',
      testAssetAllowedHosts: [],
      testAssetAllowedHostsSource: 'default',
      workerEnabled: false,
    });
    const base = await startServer(runtime);
    const body = (await (
      await fetch(`${base}/api/settings/allowed-hosts`, { headers: authHeaders() })
    ).json()) as any;
    expect(body.allowedHosts).toEqual(DEFAULT_TEST_ASSET_ALLOWED_HOSTS);
    expect(body.source).toBe('default');
  });

  it('persists add/delete changes across restart and ignores changed env once setting exists', async () => {
    const dir = tempDir();
    const config1 = makeConfig({
      dbPath: path.join(dir, 'manager.sqlite'),
      testAssetAllowedHosts: ['demo-app'],
      testAssetAllowedHostsSource: 'env',
      workerEnabled: false,
    }).config;
    const runtime1 = createRuntime(config1);
    try {
      const base1 = await startServer(runtime1);
      expect((await postHost(base1, 'Added.Example.COM.')).status).toBe(200);
      expect((await postHost(base1, '.Wild.Example')).status).toBe(200);
      const get1 = (await (
        await fetch(`${base1}/api/settings/allowed-hosts`, { headers: authHeaders() })
      ).json()) as any;
      expect(get1.allowedHosts).toEqual(['demo-app', 'added.example.com', '*.wild.example']);
      expect(get1.source).toBe('settings');
    } finally {
      await runtime1.stop();
    }

    // Restart with a different env bootstrap list: persisted settings win.
    const config2 = makeConfig({
      dbPath: path.join(dir, 'manager.sqlite'),
      testAssetAllowedHosts: ['other.example.com'],
      testAssetAllowedHostsSource: 'env',
      workerEnabled: false,
    }).config;
    const runtime2 = createRuntime(config2);
    try {
      const base2 = await startServer(runtime2);
      const get2 = (await (
        await fetch(`${base2}/api/settings/allowed-hosts`, { headers: authHeaders() })
      ).json()) as any;
      expect(get2.allowedHosts).toEqual(['demo-app', 'added.example.com', '*.wild.example']);
      expect(get2.source).toBe('settings');
      expect(runtime2.config.testAssetAllowedHosts).toEqual([
        'demo-app',
        'added.example.com',
        '*.wild.example',
      ]);
      expect(getEffectiveAllowedHosts(runtime2.config)).toEqual([
        'demo-app',
        'added.example.com',
        '*.wild.example',
      ]);
    } finally {
      await runtime2.stop();
    }
  });

  it('rejects fresh production DB without bootstrap env but allows existing DB with persisted hosts and empty env', async () => {
    const freshDir = tempDir('ainella-phase12-prod-fresh-');
    const freshConfig = makeConfig({
      nodeEnv: 'production',
      allowDemoMode: false,
      uiPassword: 'phase12-real-ui-secret',
      mcpAuthToken: 'phase12-real-mcp-secret',
      piProviderApiKey: 'phase12-real-provider-secret',
      seedDemo: false,
      testAssetAllowedHosts: [],
      testAssetAllowedHostsSource: 'unset',
      dbPath: path.join(freshDir, 'manager.sqlite'),
      workerEnabled: false,
    });
    expect(() => createRuntime(freshConfig.config)).toThrow(/TEST_ASSET_ALLOWED_HOSTS/);
    expect(() => createRuntime(freshConfig.config)).toThrow(/fresh database bootstrap/i);

    // Seed an existing DB non-production with default demo hosts, stop, then start
    // production with empty TEST_ASSET_ALLOWED_HOSTS via loadConfig.
    const dir = tempDir('ainella-phase12-prod-existing-');
    const seedConfig = makeConfig({
      dbPath: path.join(dir, 'manager.sqlite'),
      artifactsDir: path.join(dir, 'artifacts'),
      piSessionDir: path.join(dir, 'pi-sessions'),
      testRepoPath: path.join(dir, 'test-repo'),
      testAssetsPath: path.join(dir, 'test-repo', 'test_assets.yaml'),
      workspaceRoot: path.join(dir, 'workspaces'),
      reviewWorkspaceRoot: path.join(dir, 'review-workspaces'),
      testAssetAllowedHosts: ['demo-app', 'localhost', '127.0.0.1'],
      testAssetAllowedHostsSource: 'env',
      workerEnabled: false,
    }).config;
    const seeded = createRuntime(seedConfig);
    await seeded.stop();

    const env = productionEnv(dir);
    const productionConfig = loadConfig(env);
    expect(productionConfig.testAssetAllowedHosts).toEqual([]);
    expect(productionConfig.testAssetAllowedHostsSource).toBe('unset');
    const productionRuntime = createRuntime(productionConfig);
    try {
      const base = await startServer(productionRuntime);
      const body = (await (
        await fetch(`${base}/api/settings/allowed-hosts`, { headers: authHeaders({}, TEST_UI_USERNAME, 'phase12-real-ui-secret') })
      ).json()) as any;
      expect(body.allowedHosts).toEqual(['demo-app', 'localhost', '127.0.0.1']);
      expect(body.source).toBe('env');
    } finally {
      await productionRuntime.stop();
    }

    // A fresh production DB with the same env still fails clearly.
    const freshEnvDir = tempDir('ainella-phase12-prod-env-fresh-');
    expect(() => createRuntime(loadConfig(productionEnv(freshEnvDir)))).toThrow(
      /TEST_ASSET_ALLOWED_HOSTS/,
    );
  });

  it('fails clearly on malformed persisted allowed_hosts values without silent fallback', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'manager.sqlite');
    const db = openDb(dbPath);
    db.close();
    const cases: Array<{ raw: string; pattern: RegExp }> = [
      { raw: '{not json', pattern: /not valid JSON/ },
      { raw: '{"hosts":["demo-app"]}', pattern: /expected a JSON array/ },
      { raw: '["http://evil.example"]', pattern: /Invalid persisted settings\.allowed_hosts/ },
      { raw: '[123]', pattern: /all entries must be strings/ },
    ];
    for (const testCase of cases) {
      const handle = new Database(dbPath);
      handle
        .prepare(
          `INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        )
        .run(ALLOWED_HOSTS_SETTING_KEY, testCase.raw, new Date().toISOString());
      handle.close();
      const cfg = makeConfig({
        dbPath,
        testAssetAllowedHosts: ['demo-app'],
        testAssetAllowedHostsSource: 'env',
        workerEnabled: false,
      }).config;
      let message = '';
      try {
        createRuntime(cfg);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message, testCase.raw).toMatch(/Invalid persisted settings\.allowed_hosts/);
      expect(message, testCase.raw).toMatch(testCase.pattern);
    }
  });

  it('migrates schema v6 -> v7 creating settings table with pre-migration snapshot and preserving data', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'v6.sqlite');
    const db = openDb(dbPath);
    createProject(db, {
      id: 'prj_v6',
      name: 'V6 Project',
      descriptionMd: '# V6',
      descriptionContent: { summary: 'v6' },
      config: {},
    });
    createRequest(db, {
      id: 'req_v6',
      projectId: 'prj_v6',
      kind: 'plan_scenario',
      mode: 'tdd',
      status: 'approved',
      input: { request: 'v6 data' },
      result: { summary: 'preserved v6 result' },
      maxAttempts: 1,
    });
    // Simulate a real v6 database shape (settings table did not exist at v6).
    db.exec('DROP TABLE settings');
    db.pragma('user_version = 6');
    expect(getSchemaVersion(db)).toBe(6);
    db.close();

    const backupDir = path.join(dir, 'backups');
    const events: SchemaMigrationEvent[] = [];
    const migrated = openDb(dbPath, {
      backupDir,
      now: () => new Date('2026-05-01T00:00:00.000Z'),
      onMigrationEvent: (event) => events.push(event),
    });
    expect(CURRENT_SCHEMA_VERSION).toBe(8);
    expect(getSchemaVersion(migrated)).toBe(8);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      event: 'schema_migrated',
      fromVersion: 6,
      toVersion: 8,
      steps: ['settings_key_value', 'project_description_update_rename'],
    });
    expect(path.basename(events[0].backupPath)).toMatch(/^pre-migration-v6-to-v8-/);
    expect(fs.existsSync(events[0].backupPath)).toBe(true);

    const snapshot = new Database(events[0].backupPath, { readonly: true });
    expect(snapshot.pragma('integrity_check', { simple: true })).toBe('ok');
    expect(snapshot.pragma('user_version', { simple: true })).toBe(6);
    expect(snapshot.prepare('SELECT name FROM projects WHERE id = ?').get('prj_v6')).toMatchObject({
      name: 'V6 Project',
    });
    expect(
      snapshot.prepare('SELECT status FROM requests WHERE id = ?').get('req_v6'),
    ).toMatchObject({ status: 'approved' });
    expect(
      snapshot
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='settings'")
        .get(),
    ).toBeUndefined();
    snapshot.close();

    expect(getProject(migrated, 'prj_v6')!.name).toBe('V6 Project');
    expect(getRequest(migrated, 'req_v6')!.result).toEqual({ summary: 'preserved v6 result' });
    const columns = (
      migrated.prepare('PRAGMA table_info(settings)').all() as Array<{ name: string }>
    ).map((column) => column.name);
    expect(columns).toEqual(['key', 'value_json', 'updated_at']);
    setSetting(migrated, ALLOWED_HOSTS_SETTING_KEY, ['demo-app']);
    expect(JSON.parse(getSetting(migrated, ALLOWED_HOSTS_SETTING_KEY)!.valueJson)).toEqual([
      'demo-app',
    ]);
    migrated.close();
  });
});

describe('Phase 12 Settings API auth, validation, conflicts, rate limits, SSE and audit', () => {
  it('requires Basic Auth, validates canonical hosts/blocked IPs/duplicates, handles encoded delete and in-use conflict', async () => {
    const { runtime } = await createTestRuntime({ workerEnabled: false });
    const base = await startServer(runtime);

    // Auth required for all settings endpoints with structured 401.
    for (const [method, pathname] of [
      ['GET', '/api/settings/allowed-hosts'],
      ['POST', '/api/settings/allowed-hosts'],
      ['DELETE', '/api/settings/allowed-hosts/localhost'],
    ] as const) {
      const res = await fetch(`${base}${pathname}`, {
        method,
        headers: { 'content-type': 'application/json' },
        body: method === 'POST' ? JSON.stringify({ host: 'x.example' }) : undefined,
      });
      expect(res.status, `${method} ${pathname}`).toBe(401);
      expect(res.headers.get('www-authenticate')).toMatch(/^Basic/);
      expect((await apiError(res)).code).toBe('UNAUTHORIZED');
    }
    const wrongAuth = await jsonFetch(
      base,
      '/api/settings/allowed-hosts',
      {},
      basicAuthHeader(TEST_UI_USERNAME, 'wrong-password'),
    );
    expect(wrongAuth.status).toBe(401);

    // Empty/invalid/blocked input -> structured VALIDATION_ERROR.
    for (const invalid of [
      '',
      '   ',
      undefined,
      123,
      'http://evil.example',
      'foo*bar.example.com',
      '169.254.169.254',
      '0.0.0.0',
      '224.0.0.1',
      'fd00:ec2::254',
      'fe80::1',
    ]) {
      const res = await postHost(base, invalid);
      expect(res.status, String(invalid)).toBe(400);
      const error = await apiError(res);
      expect(error.code, String(invalid)).toBe('VALIDATION_ERROR');
    }
    const blocked = await postHost(base, '169.254.169.254');
    expect((await apiError(blocked)).message).toMatch(/blocked/i);

    // Add exact (case/trailing dot canonicalized), add wildcard (legacy form canonicalized).
    const exactRes = await postHost(base, '  Example.COM.  ');
    expect(exactRes.status).toBe(200);
    const exactBody = (await exactRes.json()) as any;
    expect(exactBody.allowedHosts).toContain('example.com');
    expect(exactBody.source).toBe('settings');
    expect(exactBody.usage).toEqual(
      expect.arrayContaining([{ host: 'example.com', assetIds: [] }]),
    );

    const wildcardRes = await postHost(base, '.TherevPal.com');
    expect(wildcardRes.status).toBe(200);
    const wildcardBody = (await wildcardRes.json()) as any;
    expect(wildcardBody.allowedHosts).toContain('*.therevpal.com');
    expect(
      wildcardBody.usage.find((entry: any) => entry.host === '*.therevpal.com'),
    ).toEqual({ host: '*.therevpal.com', assetIds: [] });

    // Duplicate canonical entries -> 409 CONFLICT.
    for (const duplicate of ['EXAMPLE.COM', 'example.com.', '*.therevpal.com', '.therevpal.com']) {
      const res = await postHost(base, duplicate);
      expect(res.status, duplicate).toBe(409);
      const error = await apiError(res);
      expect(error.code, duplicate).toBe('CONFLICT');
    }

    // In-use canonical test asset host deletion -> 409 CONFLICT with details.
    const inUse = await deleteHost(base, 'demo-app');
    expect(inUse.status).toBe(409);
    const inUseError = await apiError(inUse);
    expect(inUseError.code).toBe('CONFLICT');
    expect(inUseError.details).toMatchObject({ host: 'demo-app' });
    expect(inUseError.details.assetIds).toEqual(expect.arrayContaining(['demo-ui', 'demo-api']));

    // Unknown valid host -> NOT_FOUND.
    const missing = await deleteHost(base, 'missing.example.com');
    expect(missing.status).toBe(404);
    expect((await apiError(missing)).code).toBe('NOT_FOUND');

    // Delete unused exact host and URL-encoded wildcard (%2A.therevpal.com).
    const deleteExact = await deleteHost(base, 'example.com');
    expect(deleteExact.status).toBe(200);
    expect(((await deleteExact.json()) as any).allowedHosts).not.toContain('example.com');
    const deleteWildcard = await deleteHost(base, '*.therevpal.com', true);
    expect(deleteWildcard.status).toBe(200);
    expect(((await deleteWildcard.json()) as any).allowedHosts).not.toContain('*.therevpal.com');

    // Unencoded raw '*' wildcard path (what the browser client sends via encodeURIComponent)
    // also resolves correctly.
    expect((await postHost(base, '*.raw.example')).status).toBe(200);
    const rawWildcardDelete = await jsonFetch(base, '/api/settings/allowed-hosts/*.raw.example', {
      method: 'DELETE',
    });
    expect(rawWildcardDelete.status).toBe(200);
    expect(((await rawWildcardDelete.json()) as any).allowedHosts).not.toContain('*.raw.example');

    // Unused default host can be deleted; subsequent Test Assets save on it fails immediately.
    const deleteLocalhost = await deleteHost(base, 'localhost');
    expect(deleteLocalhost.status).toBe(200);
    const disallowedPut = await jsonFetch(base, '/api/test-assets', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 1,
        assets: [
          { id: 'local-now-blocked', type: 'api', url: 'http://localhost:3100', credentials: {} },
        ],
      }),
    });
    expect(disallowedPut.status).toBe(400);
    expect((await apiError(disallowedPut)).code).toBe('VALIDATION_ERROR');
  });

  it('enforces the dedicated settings write rate-limit bucket with Retry-After while GET remains available', async () => {
    const { runtime } = await createTestRuntime({
      workerEnabled: false,
      rateLimitApiPerMinute: 100,
      rateLimitSettingsWritesPerMinute: 1,
    });
    const base = await startServer(runtime);

    const first = await postHost(base, 'limited-one.example.com');
    expect(first.status).toBe(200);
    const second = await postHost(base, 'limited-two.example.com');
    expect(second.status).toBe(429);
    expect(Number(second.headers.get('retry-after'))).toBeGreaterThan(0);
    const error = await apiError(second);
    expect(error.code).toBe('RATE_LIMITED');
    expect(error.details?.bucket).toBe('settings-writes');

    // GET uses the API bucket, not the settings write bucket.
    const getRes = await fetch(`${base}/api/settings/allowed-hosts`, { headers: authHeaders() });
    expect(getRes.status).toBe(200);
    const status = (await (await fetch(`${base}/api/status`, { headers: authHeaders() })).json()) as any;
    expect(status.rate_limit.settings_writes_per_minute).toBe(1);

    const deleteRuntime = await createTestRuntime({
      workerEnabled: false,
      rateLimitApiPerMinute: 100,
      rateLimitSettingsWritesPerMinute: 1,
    });
    const deleteBase = await startServer(deleteRuntime.runtime);
    const firstDelete = await deleteHost(deleteBase, 'localhost');
    expect(firstDelete.status).toBe(200);
    const secondDelete = await deleteHost(deleteBase, '127.0.0.1');
    expect(secondDelete.status).toBe(429);
    expect((await apiError(secondDelete)).details?.bucket).toBe('settings-writes');
  });

  it('emits SSE settings refresh hints and structured audit logs without secrets', async () => {
    const capture = createLogCapture();
    const { runtime } = await createTestRuntime({
      workerEnabled: false,
      logLevel: 'info',
      logFormat: 'json',
    });
    configureLoggerFromConfig(runtime.config, { stream: capture.stream });
    const base = await startServer(runtime);
    const sse = await openSse(base);
    expect(sse.res.status).toBe(200);

    const addRes = await postHost(base, 'audit-host.example.com');
    expect(addRes.status).toBe(200);
    const addFrame = await sse.waitForFrame((frame) => {
      if (frame.event !== 'refresh' || !frame.data) return false;
      const parsed = JSON.parse(frame.data);
      return parsed.resource === 'settings';
    });
    const addHint = JSON.parse(addFrame.data!) as Record<string, unknown>;
    expect(addHint).toMatchObject({ resource: 'settings', requestId: null });
    expect(Object.keys(addHint).sort()).toEqual(['requestId', 'resource', 'timestamp']);
    expect(addFrame.raw).not.toContain(runtime.config.uiPassword);
    expect(addFrame.raw).not.toContain(runtime.config.mcpAuthToken);

    const seen = sse.frames.length;
    const deleteRes = await deleteHost(base, 'audit-host.example.com');
    expect(deleteRes.status).toBe(200);
    await sse.waitForFrame(
      (frame) =>
        frame.event === 'refresh' &&
        Boolean(frame.data) &&
        JSON.parse(frame.data!).resource === 'settings' &&
        sse.frames.indexOf(frame) >= seen,
    );
    await sse.close();

    const parsedLogs = capture.lines
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, any>;
        } catch {
          return null;
        }
      })
      .filter((entry): entry is Record<string, any> => Boolean(entry));
    const audits = parsedLogs.filter((entry) => entry.event === 'settings_audit');
    expect(audits.map((entry) => entry.action)).toEqual(expect.arrayContaining(['add', 'delete']));
    for (const audit of audits) {
      expect(audit.host).toBe('audit-host.example.com');
      expect(audit.principal).toBe(TEST_UI_USERNAME);
      expect(typeof audit.requestId).toBe('string');
    }
    const logs = capture.lines.join('\n');
    expect(logs).not.toContain(runtime.config.uiPassword);
    expect(logs).not.toContain(runtime.config.piProviderApiKey);
    expect(logs).not.toContain(runtime.config.mcpAuthToken);
    expect(logs).not.toContain(basicAuthHeader().slice('Basic '.length));
  });
});

describe('Phase 12 dynamic allowlist enforcement without restart', () => {
  it('applies added/deleted hosts immediately to Test Assets API, wildcard subdomain-only and workspace preparation', async () => {
    const { runtime, config } = await createTestRuntime({ workerEnabled: false });
    const base = await startServer(runtime);

    // Add exact + wildcard through API, then save assets on those hosts.
    expect((await postHost(base, 'dynamic.example.com')).status).toBe(200);
    expect((await postHost(base, '*.therevpal.com')).status).toBe(200);

    const exactPut = await jsonFetch(base, '/api/test-assets', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 1,
        assets: [
          {
            id: 'dynamic-api',
            type: 'api',
            url: 'http://dynamic.example.com:3100',
            credentials: { token: 'dynamic-token' },
          },
        ],
      }),
    });
    expect(exactPut.status).toBe(200);

    // Wildcard matches subdomains but not apex.
    const wildcardSubPut = await jsonFetch(base, '/api/test-assets', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 1,
        assets: [
          {
            id: 'wildcard-sub-api',
            type: 'api',
            url: 'http://demo-stable.therevpal.com:3100',
            credentials: {},
          },
        ],
      }),
    });
    expect(wildcardSubPut.status).toBe(200);

    const apexPut = await jsonFetch(base, '/api/test-assets', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 1,
        assets: [{ id: 'apex-api', type: 'api', url: 'https://therevpal.com', credentials: {} }],
      }),
    });
    expect(apexPut.status).toBe(400);
    const apexError = await apiError(apexPut);
    expect(apexError.code).toBe('VALIDATION_ERROR');
    expect(apexError.message).toMatch(/not allowed/i);

    // Wildcard entry is now in use by canonical asset -> delete conflict details include asset id.
    const wildcardDelete = await deleteHost(base, '*.therevpal.com', true);
    expect(wildcardDelete.status).toBe(409);
    const wildcardConflict = await apiError(wildcardDelete);
    expect(wildcardConflict.details).toMatchObject({
      host: '*.therevpal.com',
      assetIds: ['wildcard-sub-api'],
    });

    // Unused host add + delete + save fails on next request without restart.
    expect((await postHost(base, 'temp-delete.example.com')).status).toBe(200);
    expect((await deleteHost(base, 'temp-delete.example.com')).status).toBe(200);
    const deletedPut = await jsonFetch(base, '/api/test-assets', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 1,
        assets: [
          { id: 'deleted-api', type: 'api', url: 'http://temp-delete.example.com:3100', credentials: {} },
        ],
      }),
    });
    expect(deletedPut.status).toBe(400);
    expect((await apiError(deletedPut)).message).toMatch(/not allowed/i);

    // Workspace preparation uses live persisted hosts too: add a host, write canonical
    // assets using it, prepare succeeds; delete never possible while canonical uses it,
    // so manually write a deleted host into canonical assets and verify prepare fails.
    expect((await postHost(base, 'workspace-added.example.com')).status).toBe(200);
    fs.writeFileSync(
      config.testAssetsPath,
      'version: 1\nassets:\n  - id: ws-added\n    type: api\n    url: http://workspace-added.example.com:3100\n    credentials: {}\n',
      'utf8',
    );
    const prepared = prepareWorkspace(config, 'req_phase12_ws_added');
    expect(prepared.testAssetsPath).toContain('req_phase12_ws_added');
    expect(fs.readFileSync(prepared.testAssetsPath, 'utf8')).toContain('workspace-added.example.com');

    // Restore a canonical file on a host that is not persisted, and confirm
    // prepareWorkspace/ensureTestRepo rejects it using the live DB setting.
    fs.writeFileSync(
      config.testAssetsPath,
      'version: 1\nassets:\n  - id: ws-deleted\n    type: api\n    url: http://workspace-deleted.example.com:3100\n    credentials: {}\n',
      'utf8',
    );
    expect(() => prepareWorkspace(config, 'req_phase12_ws_deleted')).toThrow(/not allowed/i);

    // Add the host via API; the same canonical file now validates immediately without restart.
    expect((await postHost(base, 'workspace-deleted.example.com')).status).toBe(200);
    const preparedAfterAdd = prepareWorkspace(config, 'req_phase12_ws_added_again');
    expect(preparedAfterAdd.testAssetsPath).toContain('req_phase12_ws_added_again');

    // Restore demo canonical assets so subsequent cleanup/reads stay valid.
    writeTestAssetsFileAtomic(
      config.testAssetsPath,
      {
        version: 1,
        assets: [
          {
            id: 'restored-demo',
            type: 'api',
            url: 'http://demo-app:3100',
            credentials: {},
          },
        ],
      },
      ['demo-app'],
    );
  });
});

describe('Phase 12 UI wiring, docs, env and Compose', () => {
  it('wires the Settings page, URL state, API client, Test Assets guidance and documentation/env/compose', () => {
    expect(typeof apiPost).toBe('function');
    expect(typeof apiDelete).toBe('function');

    const appSource = fs.readFileSync(path.resolve('web/src/App.tsx'), 'utf8');
    expect(appSource).toContain("id: 'settings'");
    expect(appSource).toContain("label: 'Settings'");
    expect(appSource).toContain('SettingsPage');
    expect(appSource).toContain("settings: 'Settings'");
    expect(appSource).toContain('view === \'settings\'');

    const urlState = fs.readFileSync(path.resolve('web/src/lib/url-state.ts'), 'utf8');
    expect(urlState).toContain("'settings'");

    const apiSource = fs.readFileSync(path.resolve('web/src/lib/api.ts'), 'utf8');
    expect(apiSource).toContain('AllowedHostsResponse');
    expect(apiSource).toContain('AllowedHostsUsage');
    expect(apiSource).toContain('export async function apiPost');
    expect(apiSource).toContain('export async function apiDelete');

    const settingsPage = fs.readFileSync(
      path.resolve('web/src/components/settings-page.tsx'),
      'utf8',
    );
    for (const fragment of [
      'Allowed Test Asset Hosts',
      '*.therevpal.com',
      'demo-stable.therevpal.com',
      'therevpal.com',
      'Wildcard',
      'Exact',
      'In use',
      'Unused',
      'Delete',
      "apiPost<AllowedHostsResponse>('/api/settings/allowed-hosts'",
      'apiDelete<AllowedHostsResponse>',
      'useLiveData<AllowedHostsResponse>',
    ]) {
      expect(settingsPage, fragment).toContain(fragment);
    }
    expect(settingsPage).toMatch(/disabled=\{inUse \|\| busy\}/);

    const testAssetsPage = fs.readFileSync(
      path.resolve('web/src/components/test-assets-page.tsx'),
      'utf8',
    );
    expect(testAssetsPage).toContain('onOpenSettings');
    expect(testAssetsPage).toContain('Manage allowed hosts');
    expect(testAssetsPage).toContain("hint.resource === 'settings'");

    const envExample = fs.readFileSync(path.resolve('.env.example'), 'utf8');
    const prodExample = fs.readFileSync(path.resolve('.env.production.example'), 'utf8');
    for (const [label, text] of [
      ['.env.example', envExample],
      ['.env.production.example', prodExample],
    ] as const) {
      expect(text, label).toContain('RATE_LIMIT_SETTINGS_WRITES_PER_MINUTE=30');
      expect(text, label).toMatch(/persisted|Settings/i);
    }
    for (const composeFile of ['docker-compose.yml', 'docker-compose.prod.yml']) {
      const compose = fs.readFileSync(path.resolve(composeFile), 'utf8');
      expect(compose, composeFile).toContain('RATE_LIMIT_SETTINGS_WRITES_PER_MINUTE');
    }

    const readme = fs.readFileSync(path.resolve('README.md'), 'utf8');
    expect(readme).toContain('docs/INSTALLATION.md');
    expect(readme).toContain('docs/TECH_DETAILS.md');
    const techDoc = fs.readFileSync(path.resolve('docs/TECH_DETAILS.md'), 'utf8');
    expect(techDoc).toMatch(/Settings tab & UI-managed allowed hosts/i);
    expect(techDoc).toContain('RATE_LIMIT_SETTINGS_WRITES_PER_MINUTE');
    expect(techDoc).toContain('current version 8');
    expect(techDoc).toContain('settings.allowed_hosts');
    expect(techDoc).toContain('not the apex');
    const installationDoc = fs.readFileSync(path.resolve('docs/INSTALLATION.md'), 'utf8');
    expect(installationDoc).toContain('RATE_LIMIT_SETTINGS_WRITES_PER_MINUTE');
    expect(installationDoc).toContain('TEST_ASSET_ALLOWED_HOSTS');
    expect(installationDoc).toContain('*.therevpal.com');

    const securityDoc = fs.readFileSync(path.resolve('docs/SECURITY_REVIEW.md'), 'utf8');
    expect(securityDoc).toContain('current version 8');
    expect(securityDoc).toContain('settings_audit');
    const deploymentDoc = fs.readFileSync(
      path.resolve('docs/PRODUCTION_DEPLOYMENT.md'),
      'utf8',
    );
    expect(deploymentDoc).toContain('current version: 8');
    expect(deploymentDoc).toContain('RATE_LIMIT_SETTINGS_WRITES_PER_MINUTE');
    expect(deploymentDoc).toContain('settings.allowed_hosts');
  });
});
