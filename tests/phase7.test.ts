import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parse as parseYaml } from 'yaml';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getRequest, createRequest, addEvent } from '../src/db.js';
import { loadConfig } from '../src/config.js';
import { createRuntime } from '../src/runtime.js';
import {
  DEFAULT_TEST_ASSET_ALLOWED_HOSTS,
  addressBlockReason,
  isHostAllowlisted,
  parseAllowedHosts,
  redactDeepWithSecrets,
  redactValueWithSecrets,
  secureCompare,
  validateResolvedHostAddresses,
  validateTestAssetUrl,
  validateTestAssetUrlResolved,
} from '../src/security.js';
import {
  defaultTestAssets,
  parseTestAssetsYaml,
  readTestAssetsFile,
  serializeTestAssetsYaml,
  validateTestAssets,
  writeTestAssetsFileAtomic,
} from '../src/testAssets.js';
import { buildRestrictedTestEnv } from '../src/testEnv.js';
import { prepareWorkspace } from '../src/workspace.js';
import {
  FAKE_PI_PATH,
  authHeaders,
  basicAuthHeader,
  cleanups,
  connectMcp,
  createTestRuntime,
  makeConfig,
  resetFakePiEnv,
  runCleanups,
  startServer,
  TEST_UI_PASSWORD,
  TEST_UI_USERNAME,
  waitFor,
} from './helpers.js';

const FAKE_TEST_SCRIPT = path.resolve('tests/fake-test-command.mjs');

const PHASE7_ENV_TO_CLEAN = [
  'MCP_AUTH_TOKEN',
  'MCP_AUTH_TOKEN_FILE',
  'UI_PASSWORD',
  'UI_PASSWORD_FILE',
  'PI_PROVIDER_API_KEY',
  'PI_PROVIDER_API_KEY_FILE',
  'OPENCODE_API_KEY',
  'ALLOW_INSECURE_MCP',
  'TEST_ASSET_ALLOWED_HOSTS',
  'NODE_ENV',
];

function makeTempDir(prefix = 'ainella-phase7-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function jsonFetch(
  base: string,
  pathname: string,
  init: RequestInit = {},
  authorization: string = basicAuthHeader(),
) {
  const headers = new Headers(init.headers || {});
  if (authorization) headers.set('authorization', authorization);
  return fetch(`${base}${pathname}`, { ...init, headers });
}

describe('Phase 7 config and secret file resolution', () => {
  afterEach(async () => {
    await runCleanups();
  });

  it('validates UI/MCP auth config, production allowlist and parses canonical allowlist entries', () => {
    const minimal = loadConfig({
      UI_PASSWORD: 'phase7-ui-secret',
      MCP_AUTH_TOKEN: 'phase7-mcp-secret',
    });
    expect(minimal.uiUsername).toBe('admin');
    expect(minimal.uiPassword).toBe('phase7-ui-secret');
    expect(minimal.mcpAuthToken).toBe('phase7-mcp-secret');
    expect(minimal.allowInsecureMcp).toBe(false);
    expect(minimal.testAssetAllowedHosts).toEqual(DEFAULT_TEST_ASSET_ALLOWED_HOSTS);

    expect(() =>
      loadConfig({ MCP_AUTH_TOKEN: 'phase7-mcp-secret' }),
    ).toThrow(/UI_PASSWORD/);
    expect(() =>
      loadConfig({ UI_PASSWORD: 'phase7-ui-secret' }),
    ).toThrow(/MCP_AUTH_TOKEN/);
    expect(() =>
      loadConfig({ UI_PASSWORD: 'phase7-ui-secret', MCP_AUTH_TOKEN: '' }),
    ).toThrow(/MCP_AUTH_TOKEN/);

    const insecure = loadConfig({
      UI_PASSWORD: 'phase7-ui-secret',
      ALLOW_INSECURE_MCP: 'true',
    });
    expect(insecure.mcpAuthToken).toBe('');
    expect(insecure.allowInsecureMcp).toBe(true);

    // Production bootstrap env is validated with database state in createRuntime
    // (fresh DB requires non-empty TEST_ASSET_ALLOWED_HOSTS; an existing DB with a
    // persisted settings.allowed_hosts row can start with empty env).
    const productionUnset = loadConfig({
      UI_PASSWORD: 'phase7-ui-secret',
      MCP_AUTH_TOKEN: 'phase7-mcp-secret',
      NODE_ENV: 'production',
      ALLOW_INSECURE_MCP: 'false',
    });
    expect(productionUnset.testAssetAllowedHosts).toEqual([]);
    expect(productionUnset.testAssetAllowedHostsSource).toBe('unset');

    const production = loadConfig({
      UI_PASSWORD: 'phase7-ui-secret',
      MCP_AUTH_TOKEN: 'phase7-mcp-secret',
      NODE_ENV: 'production',
      TEST_ASSET_ALLOWED_HOSTS: ' Test-App , *.Example.COM , .Legacy.Example ',
    });
    expect(production.testAssetAllowedHosts).toEqual([
      'test-app',
      '*.example.com',
      '*.legacy.example',
    ]);
    expect(parseAllowedHosts('test-app,localhost,127.0.0.1')).toEqual([
      'test-app',
      'localhost',
      '127.0.0.1',
    ]);
    expect(() => parseAllowedHosts('http://evil.example')).toThrow();
    expect(() => parseAllowedHosts('foo*bar.example.com')).toThrow();
  });

  it('loads _FILE secrets with precedence, trims trailing CR/LF and reports unreadable/empty files without leaking content', () => {
    const dir = makeTempDir();
    const uiFile = path.join(dir, 'ui-password');
    const mcpFile = path.join(dir, 'mcp-token');
    const providerFile = path.join(dir, 'provider-key');
    fs.writeFileSync(uiFile, 'phase7-file-ui-secret\r\n', 'utf8');
    fs.writeFileSync(mcpFile, 'phase7-file-mcp-secret\n', 'utf8');
    fs.writeFileSync(providerFile, 'phase7-file-provider-secret\n', { encoding: 'utf8', mode: 0o600 });

    const config = loadConfig({
      UI_PASSWORD: 'plain-ui-should-lose',
      UI_PASSWORD_FILE: uiFile,
      MCP_AUTH_TOKEN: 'plain-mcp-should-lose',
      MCP_AUTH_TOKEN_FILE: mcpFile,
      PI_PROVIDER_API_KEY: 'plain-provider-should-lose',
      PI_PROVIDER_API_KEY_FILE: providerFile,
    });
    expect(config.uiPassword).toBe('phase7-file-ui-secret');
    expect(config.mcpAuthToken).toBe('phase7-file-mcp-secret');
    expect(config.piProviderApiKey).toBe('phase7-file-provider-secret');

    const redacted = redactValueWithSecrets(
      `ui=${config.uiPassword} mcp=${config.mcpAuthToken} key=${config.piProviderApiKey}`,
      [config.uiPassword, config.mcpAuthToken, config.piProviderApiKey],
    );
    expect(redacted).not.toContain('phase7-file-ui-secret');
    expect(redacted).not.toContain('phase7-file-mcp-secret');
    expect(redacted).not.toContain('phase7-file-provider-secret');
    expect(redacted).toContain('[REDACTED]');
    const deep = redactDeepWithSecrets(
      { nested: [config.mcpAuthToken], text: `x ${config.uiPassword}` },
      [config.uiPassword, config.mcpAuthToken],
    );
    expect(JSON.stringify(deep)).not.toContain('phase7-file-mcp-secret');
    expect(JSON.stringify(deep)).not.toContain('phase7-file-ui-secret');

    const emptyUi = path.join(dir, 'empty-ui');
    fs.writeFileSync(emptyUi, '\r\n', 'utf8');
    expect(() =>
      loadConfig({
        UI_PASSWORD: 'plain-secret-fallback',
        UI_PASSWORD_FILE: emptyUi,
        MCP_AUTH_TOKEN: 'phase7-mcp-secret',
      }),
    ).toThrow(/UI_PASSWORD_FILE.*empty/i);
    try {
      loadConfig({
        UI_PASSWORD: 'plain-secret-fallback',
        UI_PASSWORD_FILE: emptyUi,
        MCP_AUTH_TOKEN: 'phase7-mcp-secret',
      });
    } catch (error) {
      expect((error as Error).message).not.toContain('plain-secret-fallback');
    }

    const missingProvider = path.join(dir, 'does-not-exist');
    try {
      loadConfig({
        UI_PASSWORD: 'phase7-ui-secret',
        MCP_AUTH_TOKEN: 'phase7-mcp-secret',
        PI_PROVIDER_API_KEY_FILE: missingProvider,
      });
      throw new Error('expected error');
    } catch (error) {
      expect((error as Error).message).toMatch(/PI_PROVIDER_API_KEY_FILE/);
      expect((error as Error).message).not.toContain('phase7-mcp-secret');
    }

    const emptyMcp = path.join(dir, 'empty-mcp');
    fs.writeFileSync(emptyMcp, '\n', 'utf8');
    expect(() =>
      loadConfig({
        UI_PASSWORD: 'phase7-ui-secret',
        MCP_AUTH_TOKEN_FILE: emptyMcp,
      }),
    ).toThrow(/MCP_AUTH_TOKEN_FILE.*empty/i);
  });
});

describe('Phase 7 UI and MCP authentication', () => {
  beforeEach(() => {
    resetFakePiEnv();
  });

  afterEach(async () => {
    resetFakePiEnv();
    await runCleanups();
  });

  it('enforces Basic Auth on UI/static/API, exempts /healthz and /mcp, and keeps authenticated Test Assets full credentials', async () => {
    const { runtime, config } = await createTestRuntime({
      uiPassword: 'phase7-ui-password-secret',
      mcpAuthToken: 'phase7-mcp-token-secret',
    });
    const base = await startServer(runtime);

    for (const route of ['/', '/ui', '/ui/test-assets', '/favicon.svg', '/api/overview', '/api/test-assets']) {
      const res = await fetch(`${base}${route}`);
      expect(res.status, route).toBe(401);
      expect(res.headers.get('www-authenticate')).toBe('Basic realm="Remote AI Manager"');
    }
    const wrong = await fetch(`${base}/api/overview`, {
      headers: authHeaders({}, TEST_UI_USERNAME, 'wrong-password'),
    });
    expect(wrong.status).toBe(401);
    const wrongUser = await fetch(`${base}/api/overview`, {
      headers: authHeaders({}, 'wrong-user', 'phase7-ui-password-secret'),
    });
    expect(wrongUser.status).toBe(401);

    const uiAuth = basicAuthHeader('admin', 'phase7-ui-password-secret');
    const health = await fetch(`${base}/healthz`);
    expect(health.status).toBe(200);
    const api = await jsonFetch(base, '/api/overview', {}, uiAuth);
    expect(api.status).toBe(200);
    const ui = await jsonFetch(base, '/ui', {}, uiAuth);
    expect(ui.status).toBe(200);
    expect(await ui.text()).toContain('<div id="root"');

    const assetsNoAuth = await fetch(`${base}/api/test-assets`);
    expect(assetsNoAuth.status).toBe(401);
    const assetsRes = await jsonFetch(base, '/api/test-assets', {}, uiAuth);
    expect(assetsRes.status).toBe(200);
    const assets = (await assetsRes.json()) as any;
    expect(assets.config.assets[0].credentials.username).toBe('fixture@example.com');
    expect(assets.config.assets[0].credentials.password).toBe('fixture-password');
    expect(assets.config.assets[1].credentials.token).toBe('fixture-token');
    expect(assets.preview).not.toContain('fixture-password');

    const updated = {
      version: 1,
      assets: [
        {
          id: 'phase7-ui',
          label: 'Phase 7 UI',
          type: 'ui',
          url: 'http://test-app:3100',
          credentials: { username: 'phase7-user', password: 'phase7-asset-password' },
        },
      ],
    };
    const putNoAuth = await fetch(`${base}/api/test-assets`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(updated),
    });
    expect(putNoAuth.status).toBe(401);
    const putRes = await jsonFetch(
      base,
      '/api/test-assets',
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(updated),
      },
      uiAuth,
    );
    expect(putRes.status).toBe(200);
    const putBody = (await putRes.json()) as any;
    expect(putBody.config).toEqual(updated);
    expect(
      parseTestAssetsYaml(fs.readFileSync(config.testAssetsPath, 'utf8'), config.testAssetAllowedHosts).assets[0].credentials,
    ).toEqual(updated.assets[0].credentials);

    // /mcp does not use Basic Auth; it requires its own bearer token.
    const mcpNoAuth = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(mcpNoAuth.status).toBe(401);
    expect(mcpNoAuth.headers.get('www-authenticate')).toMatch(/^Bearer/);
    const mcpWithBasicOnly = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: basicAuthHeader(),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(mcpWithBasicOnly.status).toBe(401);
    const mcpWrongBearer = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer wrong-token',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(mcpWrongBearer.status).toBe(401);
    expect(mcpWrongBearer.headers.get('www-authenticate')).toMatch(/^Bearer/);
    const { call } = await connectMcp(base, 'phase7-mcp-token-secret');
    const list = await call('list_scenarios', {});
    expect(Array.isArray(list.scenarios)).toBe(true);
  });

  it('rejects empty MCP tokens at runtime unless ALLOW_INSECURE_MCP is explicitly enabled', async () => {
    const blocked = makeConfig({ mcpAuthToken: '', allowInsecureMcp: false });
    expect(() => createRuntime(blocked.config)).toThrow(/MCP_AUTH_TOKEN/);

    const insecure = makeConfig({ mcpAuthToken: '', allowInsecureMcp: true });
    const runtime = createRuntime(insecure.config);
    cleanups.push(async () => {
      await runtime.stop();
      fs.rmSync(insecure.dir, { recursive: true, force: true });
    });
    const base = await startServer(runtime);
    const res = await fetch(`${base}/mcp`, { method: 'GET' });
    expect(res.status).toBe(405);
  });

  it('uses constant-time comparisons for UI and MCP credentials', () => {
    expect(secureCompare('token-value', 'token-value')).toBe(true);
    expect(secureCompare('token-value', 'token-valuE')).toBe(false);
    expect(secureCompare('short', 'a-much-longer-secret')).toBe(false);
    const securitySource = fs.readFileSync(path.resolve('src/security.ts'), 'utf8');
    expect(securitySource).toContain('timingSafeEqual');
    expect(securitySource).toContain('createHash');
    const appSource = fs.readFileSync(path.resolve('src/app.ts'), 'utf8');
    expect(appSource).toContain('secureCompare');
  });
});

describe('Phase 7 file-loaded secret runtime and redaction', () => {
  beforeEach(() => {
    resetFakePiEnv();
  });

  afterEach(async () => {
    resetFakePiEnv();
    for (const key of ['MAIN', 'MCP_AUTH_TOKEN', 'UI_PASSWORD', 'PI_PROVIDER_API_KEY', 'OPENCODE_API_KEY']) {
      if (process.env[key] && process.env[key].startsWith('phase7-')) delete process.env[key];
    }
    await runCleanups();
  });

  it('authenticates with file secrets, maps the provider key, strips manager secrets from Pi, and redacts leaks everywhere', async () => {
    const dir = makeTempDir();
    const uiFile = path.join(dir, 'ui_password');
    const mcpFile = path.join(dir, 'mcp_token');
    const providerFile = path.join(dir, 'provider_key');
    const fileSecrets = {
      ui: 'phase7-file-ui-secret-value',
      mcp: 'phase7-file-mcp-secret-value',
      provider: 'phase7-file-provider-secret-value',
    };
    fs.writeFileSync(uiFile, `${fileSecrets.ui}\n`, { mode: 0o600 });
    fs.writeFileSync(mcpFile, `${fileSecrets.mcp}\r\n`, { mode: 0o600 });
    fs.writeFileSync(providerFile, `${fileSecrets.provider}\n`, { mode: 0o600 });

    process.env.MCP_AUTH_TOKEN = 'phase7-inherited-mcp-secret';
    process.env.UI_PASSWORD = 'phase7-inherited-ui-secret';
    process.env.PI_PROVIDER_API_KEY = 'phase7-inherited-provider-secret';
    process.env.OPENCODE_API_KEY = 'phase7-inherited-opencode-secret';

    const config = loadConfig({
      UI_USERNAME: 'admin',
      UI_PASSWORD: 'phase7-plain-ui-should-lose',
      UI_PASSWORD_FILE: uiFile,
      MCP_AUTH_TOKEN: 'phase7-plain-mcp-should-lose',
      MCP_AUTH_TOKEN_FILE: mcpFile,
      PI_PROVIDER_API_KEY: 'phase7-plain-provider-should-lose',
      PI_PROVIDER_API_KEY_FILE: providerFile,
      ALLOW_INSECURE_MCP: 'false',
      TEST_ASSET_ALLOWED_HOSTS: 'test-app,localhost,127.0.0.1',
      DB_PATH: path.join(dir, 'manager.sqlite'),
      ARTIFACTS_DIR: path.join(dir, 'artifacts'),
      PI_SESSION_DIR: path.join(dir, 'pi-sessions'),
      PI_COMMAND: FAKE_PI_PATH,
      PI_WORKER_TIMEOUT_SECONDS: '30',
      PI_ARCHITECT_TIMEOUT_SECONDS: '30',
      TEST_COMMAND: `node -e "console.log('phase7 fake tests passed')"`,
      TEST_TIMEOUT_SECONDS: '10',
      TEST_REPO_PATH: path.join(dir, 'test-repo'),
      TEST_REPO_TEMPLATE_PATH: path.resolve('fixtures/e2e-template'),
      WORKSPACE_ROOT: path.join(dir, 'workspaces'),
      REVIEW_WORKSPACE_ROOT: path.join(dir, 'review-workspaces'),
      WORKER_ENABLED: 'true',
      WORKER_POLL_MS: '20',
      MAX_ATTEMPTS: '1',
      LOG_LEVEL: 'silent',
    });
    const runtime = createRuntime(config);
    cleanups.push(async () => {
      await runtime.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const base = await startServer(runtime);

    // File UI password authenticates; superseded plain env password does not.
    expect((await fetch(`${base}/api/overview`)).status).toBe(401);
    expect(
      (
        await fetch(`${base}/api/overview`, {
          headers: authHeaders({}, 'admin', 'phase7-plain-ui-should-lose'),
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await fetch(`${base}/api/overview`, {
          headers: authHeaders({}, 'admin', fileSecrets.ui),
        })
      ).status,
    ).toBe(200);

    const envDir = path.join(dir, 'env-captures');
    process.env.FAKE_PI_ENV_DIR = envDir;
    process.env.FAKE_PI_MODE = 'success';
    const { call } = await connectMcp(base, fileSecrets.mcp);
    runtime.startWorker();
    const submitted = await call('plan_scenario', {
      mode: 'tdd',
      request: 'Phase 7 secret handling regression',
    });
    const done = await call('wait_for_request', {
      request_id: submitted.request_id,
      timeout_seconds: 15,
    });
    expect(done.status).toBe('approved');

    const capture = JSON.parse(
      fs.readFileSync(path.join(envDir, `worker-${submitted.request_id}.json`), 'utf8'),
    );
    expect(capture.opencodeApiKey).toBe(fileSecrets.provider);
    expect(capture.piProviderApiKey).toBeUndefined();
    expect(capture.piProviderApiKeyFile).toBeUndefined();
    expect(capture.mcpAuthToken).toBeUndefined();
    expect(capture.mcpAuthTokenFile).toBeUndefined();
    expect(capture.uiPassword).toBeUndefined();
    expect(capture.uiPasswordFile).toBeUndefined();
    expect(capture.prompt).not.toContain(fileSecrets.provider);
    expect(capture.prompt).not.toContain(fileSecrets.ui);
    expect(capture.prompt).not.toContain(fileSecrets.mcp);

    const request = getRequest(runtime.db, submitted.request_id)!;
    const fileUiAuth = basicAuthHeader('admin', fileSecrets.ui);
    const apiDetail = await jsonFetch(
      base,
      `/api/requests/${submitted.request_id}`,
      {},
      fileUiAuth,
    );
    expect(apiDetail.status).toBe(200);
    const apiOverview = await jsonFetch(base, '/api/overview', {}, fileUiAuth);
    const persisted = [
      JSON.stringify(request),
      JSON.stringify(JSON.parse(JSON.stringify(runtime.db.prepare('SELECT * FROM requests').all()))),
      JSON.stringify(JSON.parse(JSON.stringify(runtime.db.prepare('SELECT * FROM request_events').all()))),
      JSON.stringify(await apiDetail.json()),
      JSON.stringify(await apiOverview.json()),
      ...fs
        .readdirSync(path.join(config.artifactsDir, submitted.request_id))
        .map((name) => fs.readFileSync(path.join(config.artifactsDir, submitted.request_id, name), 'utf8')),
    ].join('\n');
    for (const secret of [
      fileSecrets.ui,
      fileSecrets.mcp,
      fileSecrets.provider,
      'phase7-inherited-mcp-secret',
      'phase7-inherited-ui-secret',
      'phase7-inherited-provider-secret',
      'phase7-inherited-opencode-secret',
      'phase7-plain-ui-should-lose',
      'phase7-plain-mcp-should-lose',
      'phase7-plain-provider-should-lose',
    ]) {
      expect(persisted).not.toContain(secret);
    }

    // Provider secret printed to stderr is redacted in the stderr artifact.
    process.env.FAKE_PI_MODE = 'provider-stderr-secret';
    const leak = await call('plan_scenario', {
      mode: 'tdd',
      request: 'Phase 7 stderr redaction',
    });
    const leakDone = await call('wait_for_request', {
      request_id: leak.request_id,
      timeout_seconds: 15,
    });
    expect(leakDone.status).toBe('approved');
    const stderrLog = fs.readFileSync(
      path.join(config.artifactsDir, leak.request_id, 'pi-worker-stderr.log'),
      'utf8',
    );
    expect(stderrLog).toContain('[REDACTED]');
    expect(stderrLog).not.toContain(fileSecrets.provider);

    // Provider secret written to result.json is rejected and the file is redacted.
    process.env.FAKE_PI_MODE = 'provider-result-secret';
    const leakedResult = await call('plan_scenario', {
      mode: 'tdd',
      request: 'Phase 7 result redaction',
    });
    const failed = await call('wait_for_request', {
      request_id: leakedResult.request_id,
      timeout_seconds: 15,
    });
    expect(failed.status).toBe('failed');
    const failedRequest = getRequest(runtime.db, leakedResult.request_id)!;
    expect(failedRequest.error).toMatch(/must not be written to result\.json/);
    const resultPath = path.join(config.artifactsDir, leakedResult.request_id, 'result.json');
    const resultText = fs.readFileSync(resultPath, 'utf8');
    expect(resultText).toContain('[REDACTED]');
    expect(resultText).not.toContain(fileSecrets.provider);
  });

  it('excludes manager/provider secrets and *_FILE pointers from the child test process environment', async () => {
    const dir = makeTempDir();
    process.env.UI_PASSWORD = 'phase7-child-ui-secret';
    process.env.UI_PASSWORD_FILE = '/run/secrets/ui_password';
    process.env.MCP_AUTH_TOKEN = 'phase7-child-mcp-secret';
    process.env.MCP_AUTH_TOKEN_FILE = '/run/secrets/mcp_token';
    process.env.PI_PROVIDER_API_KEY = 'phase7-child-provider-secret';
    process.env.PI_PROVIDER_API_KEY_FILE = '/run/secrets/provider_key';
    process.env.OPENCODE_API_KEY = 'phase7-child-opencode-secret';

    const built = buildRestrictedTestEnv({
      projectTestEnvKeys: [
        'MCP_AUTH_TOKEN',
        'MCP_AUTH_TOKEN_FILE',
        'UI_PASSWORD',
        'UI_PASSWORD_FILE',
        'PI_PROVIDER_API_KEY',
        'PI_PROVIDER_API_KEY_FILE',
        'TEST_API_KEY',
      ],
      provider: 'opencode-go',
      sourceEnv: { ...process.env, TEST_API_KEY: 'phase7-test-value' },
    });
    expect(built.env.TEST_API_KEY).toBe('phase7-test-value');
    expect(built.forbiddenKeys).toEqual(
      expect.arrayContaining([
        'MCP_AUTH_TOKEN',
        'MCP_AUTH_TOKEN_FILE',
        'UI_PASSWORD',
        'UI_PASSWORD_FILE',
        'PI_PROVIDER_API_KEY',
        'PI_PROVIDER_API_KEY_FILE',
      ]),
    );
    for (const key of [
      'MCP_AUTH_TOKEN',
      'MCP_AUTH_TOKEN_FILE',
      'UI_PASSWORD',
      'UI_PASSWORD_FILE',
      'PI_PROVIDER_API_KEY',
      'PI_PROVIDER_API_KEY_FILE',
      'OPENCODE_API_KEY',
    ]) {
      expect(built.env[key]).toBeUndefined();
    }

    const planPath = path.join(dir, 'phase7-test-plan.json');
    const capturePath = path.join(dir, 'phase7-test-env-capture.json');
    fs.writeFileSync(planPath, JSON.stringify({ report: 'missing', exitCode: 0 }), 'utf8');
    const { runtime } = await createTestRuntime({
      workerEnabled: true,
      maxAttempts: 1,
      testCommand: `${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_TEST_SCRIPT)} "${planPath}" "${capturePath}"`,
    });
    runtime.db
      .prepare('UPDATE projects SET config_json = ? WHERE id = ?')
      .run(
        JSON.stringify({
          defaultBranch: 'main',
          testCommand: runtime.config.testCommand,
          testTimeoutSeconds: 10,
          testEnvKeys: ['MCP_AUTH_TOKEN', 'UI_PASSWORD', 'PI_PROVIDER_API_KEY'],
        }),
        'prj_test_app',
      );
    const request = createRequest(runtime.db, {
      projectId: 'prj_test_app',
      kind: 'plan_scenario',
      mode: 'tdd',
      input: { request: 'Phase 7 child test env', mode: 'tdd' },
      maxAttempts: 1,
    });
    addEvent(runtime.db, request.id, 'request_created', 'Created by phase7 test');
    runtime.startWorker();
    runtime.worker.wake();
    await waitFor(
      () => getRequest(runtime.db, request.id)?.status === 'approved',
      15000,
      'phase7 child env approval',
    );
    const captured = JSON.parse(fs.readFileSync(capturePath, 'utf8')) as {
      env: Record<string, string>;
    };
    for (const key of [
      'MCP_AUTH_TOKEN',
      'MCP_AUTH_TOKEN_FILE',
      'UI_PASSWORD',
      'UI_PASSWORD_FILE',
      'PI_PROVIDER_API_KEY',
      'PI_PROVIDER_API_KEY_FILE',
      'OPENCODE_API_KEY',
    ]) {
      expect(captured.env[key]).toBeUndefined();
    }
    const events = JSON.stringify(
      runtime.db.prepare('SELECT message, data_json FROM request_events WHERE request_id = ?').all(request.id),
    );
    expect(events).toContain('MCP_AUTH_TOKEN');
    for (const secret of [
      'phase7-child-ui-secret',
      'phase7-child-mcp-secret',
      'phase7-child-provider-secret',
      'phase7-child-opencode-secret',
    ]) {
      expect(events).not.toContain(secret);
    }
  });
});

describe('Phase 7 Test Asset URL allowlist and SSRF protection', () => {
  afterEach(async () => {
    await runCleanups();
  });

  it('allows exact hosts and wildcard suffixes, rejects userinfo, non-allowlisted hosts and disallowed IP ranges', () => {
    const defaultHosts = DEFAULT_TEST_ASSET_ALLOWED_HOSTS;
    expect(defaultHosts).toEqual(['localhost', '127.0.0.1']);
    expect(validateTestAssetUrl('http://test-app:3100', defaultHosts).ok).toBe(false);
    expect(validateTestAssetUrl('https://localhost:8443/ui', defaultHosts).ok).toBe(true);
    expect(validateTestAssetUrl('http://127.0.0.1:3100', defaultHosts).ok).toBe(true);
    expect(validateTestAssetUrl('http://::1:3100', defaultHosts).ok).toBe(false);

    const wildcardHosts = parseAllowedHosts('*.example.com,example.org,172.18.0.5,::1');
    expect(isHostAllowlisted('api.example.com', wildcardHosts)).toBe(true);
    expect(isHostAllowlisted('a.b.example.com', wildcardHosts)).toBe(true);
    expect(isHostAllowlisted('example.com', wildcardHosts)).toBe(false);
    expect(isHostAllowlisted('badexample.com', wildcardHosts)).toBe(false);
    expect(validateTestAssetUrl('https://api.example.com/path', wildcardHosts).ok).toBe(true);
    expect(validateTestAssetUrl('https://example.org', wildcardHosts).ok).toBe(true);
    expect(validateTestAssetUrl('https://example.com', wildcardHosts).ok).toBe(false);
    expect(validateTestAssetUrl('https://example.com', parseAllowedHosts('*.example.com')).ok).toBe(false);
    expect(validateTestAssetUrl('https://other.test', wildcardHosts).ok).toBe(false);
    expect(validateTestAssetUrl('https://sub.example.org', wildcardHosts).ok).toBe(false);

    // Private Docker/network IPv4 is allowed only when explicitly allowlisted.
    expect(validateTestAssetUrl('http://172.18.0.5:3100', wildcardHosts).ok).toBe(true);
    expect(validateTestAssetUrl('http://172.18.0.6:3100', wildcardHosts).ok).toBe(false);
    // Explicitly allowlisted IPv6 loopback works; loopback requires explicit allowlist.
    expect(validateTestAssetUrl('http://[::1]:3100', wildcardHosts).ok).toBe(true);

    for (const userinfoUrl of [
      'http://user:secret-pass@test-app:3100',
      'http://user@test-app:3100',
      'http://@test-app:3100',
      'https://token@example.com/',
    ]) {
      const result = validateTestAssetUrl(
        userinfoUrl,
        parseAllowedHosts('test-app,example.com'),
      );
      expect(result.ok, userinfoUrl).toBe(false);
      expect(result.error, userinfoUrl).toMatch(/userinfo|credentials/i);
      expect(result.error, userinfoUrl).not.toContain('secret-pass');
      expect(result.error, userinfoUrl).not.toContain('token');
    }

    // Always-blocked ranges are rejected even when explicitly allowlisted or wildcard-matched.
    const allAllowed = parseAllowedHosts(
      '169.254.169.254,169.254.0.1,0.0.0.0,224.0.0.1,255.255.255.255,100.100.100.200,fe80::1,fd00:ec2::254,::1',
    );
    for (const blockedUrl of [
      'http://169.254.169.254/latest/meta-data/',
      'http://169.254.0.1/',
      'http://0.0.0.0/',
      'http://224.0.0.1/',
      'http://255.255.255.255/',
      'http://100.100.100.200/',
      'http://[fe80::1]/',
      'http://[fd00:ec2::254]/',
      'http://[::]/',
      'http://[ff02::1]/',
    ]) {
      const result = validateTestAssetUrl(blockedUrl, allAllowed);
      expect(result.ok, blockedUrl).toBe(false);
      expect(result.error, blockedUrl).toMatch(/blocked/i);
    }
    expect(addressBlockReason('169.254.169.254')).toMatch(/link-local|metadata/);
    expect(addressBlockReason('fd00:ec2::254')).toMatch(/metadata/);
    expect(addressBlockReason('127.0.0.1')).toBeNull();

    expect(validateTestAssetUrl('ftp://test-app/file', defaultHosts).ok).toBe(false);
    expect(validateTestAssetUrl('not-a-url', defaultHosts).ok).toBe(false);
  });

  it('checks resolved hostnames against blocked and loopback address rules', async () => {
    const hosts = parseAllowedHosts('*.example.com,localhost,127.0.0.1');
    expect(
      validateResolvedHostAddresses('api.example.com', ['169.254.169.254'], hosts),
    ).toMatch(/blocked/);
    expect(
      validateResolvedHostAddresses('api.example.com', ['127.0.0.1'], hosts),
    ).toMatch(/loopback/);
    expect(validateResolvedHostAddresses('localhost', ['127.0.0.1'], hosts)).toBeNull();
    expect(validateResolvedHostAddresses('api.example.com', ['172.18.0.4'], hosts)).toBeNull();

    const metadata = await validateTestAssetUrlResolved('https://api.example.com', {
      allowedHosts: hosts,
      lookup: async () => [{ address: '169.254.169.254' }],
    });
    expect(metadata.ok).toBe(false);
    expect(metadata.error).toMatch(/blocked/);

    const loopbackResolved = await validateTestAssetUrlResolved('https://api.example.com', {
      allowedHosts: hosts,
      lookup: async () => [{ address: '127.0.0.1' }],
    });
    expect(loopbackResolved.ok).toBe(false);
    expect(loopbackResolved.error).toMatch(/loopback/);

    const publicResolved = await validateTestAssetUrlResolved('https://api.example.com', {
      allowedHosts: hosts,
      lookup: async () => [{ address: '93.184.216.34' }],
    });
    expect(publicResolved.ok).toBe(true);

    const lookupFailure = await validateTestAssetUrlResolved('https://api.example.com', {
      allowedHosts: hosts,
      lookup: async () => {
        throw new Error('ENOTFOUND');
      },
    });
    expect(lookupFailure.ok).toBe(true);
  });

  it('validates test assets on API save, canonical startup/read and workspace preparation while keeping fixture assets valid', async () => {
    expect(() => validateTestAssets(defaultTestAssets())).not.toThrow();
    const fixtureDir = makeTempDir('ainella-phase7-assets-');
    const fixtureAssets = path.join(fixtureDir, 'test_assets.yaml');
    fs.writeFileSync(fixtureAssets, serializeTestAssetsYaml(defaultTestAssets()), 'utf8');
    expect(readTestAssetsFile(fixtureAssets, false)).toEqual(
      parseTestAssetsYaml(fs.readFileSync(fixtureAssets, 'utf8')),
    );

    const { runtime, config } = await createTestRuntime();
    const base = await startServer(runtime);
    const beforeDisk = fs.readFileSync(config.testAssetsPath, 'utf8');

    const evilHost = await jsonFetch(base, '/api/test-assets', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 1,
        assets: [
          {
            id: 'evil-api',
            type: 'api',
            url: 'http://evil.example.org:3100',
            credentials: { token: 'phase7-evil-token' },
          },
        ],
      }),
    });
    expect(evilHost.status).toBe(400);
    const evilBody = (await evilHost.json()) as any;
    expect(evilBody.error.code).toBe('VALIDATION_ERROR');
    expect(evilBody.error.message).toContain('evil-api');
    expect(evilBody.error.message).toContain('evil.example.org');
    expect(evilBody.error.message).not.toContain('phase7-evil-token');

    const userinfo = await jsonFetch(base, '/api/test-assets', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 1,
        assets: [
          {
            id: 'userinfo-api',
            type: 'api',
            url: 'http://user:phase7-url-password@test-app:3100',
            credentials: { token: 'phase7-url-token' },
          },
        ],
      }),
    });
    expect(userinfo.status).toBe(400);
    const userinfoBody = (await userinfo.json()) as any;
    expect(userinfoBody.error.message).toContain('userinfo-api');
    expect(userinfoBody.error.message).not.toContain('phase7-url-password');

    const metadata = await jsonFetch(base, '/api/test-assets', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 1,
        assets: [
          {
            id: 'metadata-api',
            type: 'api',
            url: 'http://169.254.169.254/latest/meta-data/',
            credentials: {},
          },
        ],
      }),
    });
    expect(metadata.status).toBe(400);
    expect(((await metadata.json()) as any).error.message).toMatch(/blocked|not allowed/i);
    expect(fs.readFileSync(config.testAssetsPath, 'utf8')).toBe(beforeDisk);

    const allowedLoopback = await jsonFetch(base, '/api/test-assets', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 1,
        assets: [
          {
            id: 'loopback-api',
            type: 'api',
            url: 'http://127.0.0.1:3100',
            credentials: { token: 'phase7-loopback-token' },
          },
        ],
      }),
    });
    expect(allowedLoopback.status).toBe(200);

    // Server always blocks metadata/link-local hosts even if someone allowlists the literal IP.
    const metadataRuntime = await createTestRuntime({
      testAssetAllowedHosts: ['test-app', '169.254.169.254'],
    });
    const metadataBase = await startServer(metadataRuntime.runtime);
    const metadataPut = await jsonFetch(metadataBase, '/api/test-assets', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 1,
        assets: [
          { id: 'meta-listed', type: 'api', url: 'http://169.254.169.254/', credentials: {} },
        ],
      }),
    });
    expect(metadataPut.status).toBe(400);
    expect(((await metadataPut.json()) as any).error.message).toMatch(/blocked/i);

    // Invalid canonical file fails startup clearly.
    const startupDir = makeTempDir();
    const invalidCanonical = path.join(startupDir, 'test_assets.yaml');
    fs.writeFileSync(
      invalidCanonical,
      'version: 1\nassets:\n  - id: bad\n    type: api\n    url: http://evil.example.org\n    credentials: {}\n',
      'utf8',
    );
    const startup = makeConfig({
      testAssetsPath: invalidCanonical,
      testRepoPath: path.join(startupDir, 'repo'),
      workspaceRoot: path.join(startupDir, 'workspaces'),
      reviewWorkspaceRoot: path.join(startupDir, 'reviews'),
      dbPath: path.join(startupDir, 'manager.sqlite'),
    });
    expect(() => createRuntime(startup.config)).toThrow(/not allowed by TEST_ASSET_ALLOWED_HOSTS/);

    // Workspace preparation re-validates canonical assets before any worker run.
    fs.writeFileSync(
      config.testAssetsPath,
      'version: 1\nassets:\n  - id: bad-workspace\n    type: ui\n    url: http://evil.example.org\n    credentials: {}\n',
      'utf8',
    );
    expect(() => prepareWorkspace(config, 'req_phase7_bad_assets')).toThrow(
      /not allowed by TEST_ASSET_ALLOWED_HOSTS/,
    );
    fs.writeFileSync(config.testAssetsPath, beforeDisk, 'utf8');
    // writeTestAssetsFileAtomic also enforces the allowlist when called directly.
    expect(() =>
      writeTestAssetsFileAtomic(config.testAssetsPath, {
        version: 1,
        assets: [{ id: 'direct-bad', type: 'api', url: 'http://evil.example.org', credentials: {} }],
      }),
    ).toThrow(/not allowed by TEST_ASSET_ALLOWED_HOSTS/);
  });
});

describe('Phase 7 container hardening configuration', () => {
  it('hardens the runtime Dockerfile/Compose and keeps app source/secrets out of the manager image', () => {
    const dockerfile = fs.readFileSync(path.resolve('Dockerfile'), 'utf8');
    const composeRaw = fs.readFileSync(path.resolve('docker-compose.yml'), 'utf8');
    const dockerignore = fs.readFileSync(path.resolve('.dockerignore'), 'utf8');
    const compose = parseYaml(composeRaw) as any;
    const manager = compose.services.manager;

    const runtimeStage = dockerfile.slice(dockerfile.indexOf('AS runtime'));
    expect(runtimeStage).toContain('USER node');
    expect(runtimeStage).not.toMatch(/^COPY\s+.*fixtures\/test-app/m);
    expect(runtimeStage).not.toContain('COPY src');
    expect(runtimeStage).not.toContain('COPY --from=build /app/src');
    expect(dockerfile).not.toContain('MCP_AUTH_TOKEN=fixture-token');
    expect(dockerfile).not.toMatch(/UI_PASSWORD=|\bPI_PROVIDER_API_KEY=/);
    expect(dockerignore).toContain('.env');
    expect(dockerignore).toContain('fixtures/e2e-template/node_modules');

    expect(manager.read_only).toBe(true);
    expect(manager.cap_drop).toEqual(['ALL']);
    expect(manager.security_opt).toEqual(['no-new-privileges:true']);
    expect(manager.pids_limit).toBeTruthy();
    expect(manager.mem_limit).toBeTruthy();
    expect(manager.cpus).toBeTruthy();
    expect(manager.shm_size).toBeTruthy();
    expect(manager.tmpfs.some((entry: string) => entry === '/tmp' || entry.startsWith('/tmp:'))).toBe(true);
    expect(manager.tmpfs.some((entry: string) => entry === '/home/node' || entry.startsWith('/home/node:'))).toBe(true);
    expect(manager.volumes).toEqual(['manager-data:/data']);
    expect(manager.user).toBe('node');
    expect(manager.ports).toHaveLength(1);
    expect(manager.environment.UI_USERNAME).toBeTruthy();
    expect(manager.environment.UI_PASSWORD).toBeTruthy();
    expect(manager.environment.MCP_AUTH_TOKEN).toBeTruthy();
    expect(manager.environment.ALLOW_INSECURE_MCP).toContain('false');
    expect(manager.environment.TEST_ASSET_ALLOWED_HOSTS).toBe('${TEST_ASSET_ALLOWED_HOSTS:-}');
    expect(Object.keys(compose.services)).toEqual(['manager']);
    expect(composeRaw).not.toContain('/var/run/docker.sock');
    expect(composeRaw).not.toContain('docker.sock');
    expect(composeRaw).not.toContain(':./src');
    expect(composeRaw).not.toContain('.:/app');
  });

  it('keeps Phase 2-6 baseline behavior working behind the new auth (smoke)', async () => {
    const { runtime } = await createTestRuntime({ workerEnabled: true, maxAttempts: 1 });
    const base = await startServer(runtime);
    const { call } = await connectMcp(base);
    runtime.startWorker();
    const submitted = await call('plan_scenario', {
      mode: 'tdd',
      request: 'Phase 7 baseline regression smoke',
    });
    const done = await call('wait_for_request', {
      request_id: submitted.request_id,
      timeout_seconds: 15,
    });
    expect(done.status).toBe('approved');
    const detailRes = await jsonFetch(base, `/api/requests/${submitted.request_id}`);
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as any;
    expect(detail.request.status).toBe('approved');
    expect(detail.events.length).toBeGreaterThan(0);
    const assetsRes = await jsonFetch(base, '/api/test-assets');
    expect(assetsRes.status).toBe(200);
    expect(((await assetsRes.json()) as any).config.assets.length).toBeGreaterThan(0);
  });
});
