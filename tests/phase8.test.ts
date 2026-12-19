import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import {
  RECOVERY_EXHAUSTED_MESSAGE,
  addReview,
  createProject,
  createRequest,
  createRequestIdempotent,
  getArtifacts,
  getEvents,
  getRequest,
  getReviews,
  insertScenario,
  openDb,
  persistArtifacts,
  recoverOrphanedRequests,
} from '../src/db.js';
import { AppError, toErrorEnvelope } from '../src/errors.js';
import { fingerprintRequestArguments, canonicalJson } from '../src/idempotency.js';
import { configureLogger, configureLoggerFromConfig, logger } from '../src/logger.js';
import { WindowRateLimiter } from '../src/rateLimit.js';
import {
  authHeaders,
  cleanups,
  connectMcp,
  createLogCapture,
  createTestRuntime,
  isProcessAlive,
  resetFakePiEnv,
  runCleanups,
  startServer,
  waitFor,
} from './helpers.js';
import { extractApiErrorMessage, extractApiErrorCode } from '../web/src/lib/api.js';

const ENV_KEYS = [
  'LOG_LEVEL',
  'LOG_FORMAT',
  'TRUST_PROXY',
  'RATE_LIMIT_ENABLED',
  'RATE_LIMIT_MCP_PER_MINUTE',
  'RATE_LIMIT_API_PER_MINUTE',
  'RATE_LIMIT_TEST_ASSETS_WRITES_PER_MINUTE',
  'RATE_LIMIT_SETTINGS_WRITES_PER_MINUTE',
  'UI_PASSWORD',
  'MCP_AUTH_TOKEN',
  'PI_PROVIDER_API_KEY',
  'TEST_ASSET_ALLOWED_HOSTS',
  'NODE_ENV',
  'DELIVERY_MODE',
];

beforeEach(() => {
  resetFakePiEnv();
});

afterEach(async () => {
  resetFakePiEnv();
  configureLogger({ level: 'silent', format: 'json', secrets: [], stream: process.stdout });
  await runCleanups();
});

function makeTempDir(prefix = 'ainella-phase8-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function apiError(res: Response) {
  const body = (await res.json()) as any;
  expect(body.error, JSON.stringify(body)).toBeTruthy();
  expect(typeof body.error.code).toBe('string');
  expect(typeof body.error.message).toBe('string');
  return body.error as { code: string; message: string; details?: any };
}

async function rawMcpPost(base: string, method: string, params: Record<string, unknown> = {}) {
  return fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer test-token',
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
}

describe('Phase 8 config validation and structured errors', () => {
  afterEach(() => {
    for (const key of ENV_KEYS) delete process.env[key];
  });

  it('validates new observability/rate-limit/proxy config fields and defaults', () => {
    const baseEnv = {
      UI_PASSWORD: 'phase8-ui-secret',
      MCP_AUTH_TOKEN: 'phase8-mcp-secret',
    };
    const defaults = loadConfig(baseEnv);
    expect(defaults.logLevel).toBe('info');
    expect(defaults.logFormat).toBe('json');
    expect(defaults.trustProxy).toBe(false);
    expect(defaults.rateLimitEnabled).toBe(true);
    expect(defaults.rateLimitMcpPerMinute).toBe(120);
    expect(defaults.rateLimitApiPerMinute).toBe(300);
    expect(defaults.rateLimitTestAssetsWritesPerMinute).toBe(30);
    expect(defaults.rateLimitSettingsWritesPerMinute).toBe(30);

    const configured = loadConfig({
      ...baseEnv,
      LOG_LEVEL: 'DEBUG',
      LOG_FORMAT: 'pretty',
      TRUST_PROXY: '2',
      RATE_LIMIT_ENABLED: 'false',
      RATE_LIMIT_MCP_PER_MINUTE: '7',
      RATE_LIMIT_API_PER_MINUTE: '8',
      RATE_LIMIT_TEST_ASSETS_WRITES_PER_MINUTE: '9',
      RATE_LIMIT_SETTINGS_WRITES_PER_MINUTE: '11',
    });
    expect(configured.logLevel).toBe('debug');
    expect(configured.logFormat).toBe('pretty');
    expect(configured.trustProxy).toBe(2);
    expect(configured.rateLimitEnabled).toBe(false);
    expect(configured.rateLimitMcpPerMinute).toBe(7);
    expect(configured.rateLimitApiPerMinute).toBe(8);
    expect(configured.rateLimitTestAssetsWritesPerMinute).toBe(9);
    expect(configured.rateLimitSettingsWritesPerMinute).toBe(11);

    expect(loadConfig({ ...baseEnv, TRUST_PROXY: 'loopback' }).trustProxy).toBe('loopback');
    expect(loadConfig({ ...baseEnv, TRUST_PROXY: 'false' }).trustProxy).toBe(false);

    expect(() => loadConfig({ ...baseEnv, LOG_LEVEL: 'verbose' })).toThrow(/LOG_LEVEL/);
    expect(() => loadConfig({ ...baseEnv, LOG_FORMAT: 'xml' })).toThrow(/LOG_FORMAT/);
    expect(() => loadConfig({ ...baseEnv, TRUST_PROXY: 'not-a-proxy' })).toThrow(/TRUST_PROXY/);
    expect(() => loadConfig({ ...baseEnv, RATE_LIMIT_MCP_PER_MINUTE: '0' })).toThrow(
      /RATE_LIMIT_MCP_PER_MINUTE/,
    );
    expect(() => loadConfig({ ...baseEnv, RATE_LIMIT_API_PER_MINUTE: '-1' })).toThrow(
      /RATE_LIMIT_API_PER_MINUTE/,
    );
    expect(() => loadConfig({ ...baseEnv, RATE_LIMIT_API_PER_MINUTE: 'abc' })).toThrow(
      /RATE_LIMIT_API_PER_MINUTE/,
    );
    expect(() =>
      loadConfig({ ...baseEnv, RATE_LIMIT_TEST_ASSETS_WRITES_PER_MINUTE: '1.5' }),
    ).toThrow(/RATE_LIMIT_TEST_ASSETS_WRITES_PER_MINUTE/);
    expect(() =>
      loadConfig({ ...baseEnv, RATE_LIMIT_SETTINGS_WRITES_PER_MINUTE: '0' }),
    ).toThrow(/RATE_LIMIT_SETTINGS_WRITES_PER_MINUTE/);
  });

  it('standardizes HTTP API and MCP tool error envelopes, validation and redaction', async () => {
    const { runtime, config } = await createTestRuntime();
    const base = await startServer(runtime);

    // Query/path validation and method errors use the structured envelope.
    for (const pathname of [
      '/api/scenarios?limit=0',
      '/api/scenarios?limit=101',
      '/api/scenarios?limit=abc',
      '/api/scenarios?cursor=not-a-cursor',
      '/api/scenarios?cursor=',
      '/api/scenarios?mode=invalid',
      '/api/scenarios?surface=invalid',
      '/api/scenarios?coverage=invalid',
      '/api/requests?status=invalid',
      '/api/requests?kind=invalid',
      '/api/requests?limit=1&limit=2',
      '/api/test-runs?limit=0',
      '/api/artifacts?cursor=%20',
      '/api/requests/%20',
      `/api/requests/${'x'.repeat(201)}`,
    ]) {
      const res = await fetch(`${base}${pathname}`, { headers: authHeaders() });
      expect(res.status, pathname).toBe(400);
      const error = await apiError(res);
      expect(error.code, pathname).toBe('VALIDATION_ERROR');
    }

    const notFound = await fetch(`${base}/api/requests/req_missing`, { headers: authHeaders() });
    expect(notFound.status).toBe(404);
    expect((await apiError(notFound)).code).toBe('NOT_FOUND');

    const scenarioNotFound = await fetch(`${base}/api/scenarios/scn_missing`, {
      headers: authHeaders(),
    });
    expect(scenarioNotFound.status).toBe(404);
    expect((await apiError(scenarioNotFound)).code).toBe('NOT_FOUND');

    const methodNotAllowed = await fetch(`${base}/api/scenarios`, {
      method: 'POST',
      headers: authHeaders(),
    });
    expect(methodNotAllowed.status).toBe(405);
    expect((await apiError(methodNotAllowed)).code).toBe('METHOD_NOT_ALLOWED');

    const unauthorized = await fetch(`${base}/api/status`);
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers.get('www-authenticate')).toMatch(/^Basic/);
    expect((await apiError(unauthorized)).code).toBe('UNAUTHORIZED');

    // Malformed JSON -> VALIDATION_ERROR; oversized body -> PAYLOAD_TOO_LARGE.
    const malformed = await fetch(`${base}/api/test-assets`, {
      method: 'PUT',
      headers: authHeaders({ 'content-type': 'application/json' }),
      body: '{"version":1,',
    });
    expect(malformed.status).toBe(400);
    expect((await apiError(malformed)).code).toBe('VALIDATION_ERROR');

    const oversized = await fetch(`${base}/api/test-assets`, {
      method: 'PUT',
      headers: authHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({ version: 1, assets: [], padding: 'x'.repeat(2_300_000) }),
    });
    expect(oversized.status).toBe(413);
    expect((await apiError(oversized)).code).toBe('PAYLOAD_TOO_LARGE');

    // Test Assets validation includes issues and never leaks credentials.
    const invalidAssets = await fetch(`${base}/api/test-assets`, {
      method: 'PUT',
      headers: authHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({
        version: 1,
        assets: [
          {
            id: 'bad-secret-asset',
            type: 'api',
            url: 'http://user:phase8-url-secret@demo-app:3100',
            credentials: { token: 'phase8-asset-token-secret' },
          },
        ],
      }),
    });
    expect(invalidAssets.status).toBe(400);
    const invalidError = await apiError(invalidAssets);
    expect(invalidError.code).toBe('VALIDATION_ERROR');
    expect(JSON.stringify(invalidError.details?.issues)).toContain('bad-secret-asset');
    expect(JSON.stringify(invalidError)).not.toContain('phase8-url-secret');
    expect(JSON.stringify(invalidError)).not.toContain('phase8-asset-token-secret');

    // Envelope helper redacts configured secrets from AppError message/details and hides internal errors.
    const secretEnvelope = toErrorEnvelope(
      new AppError('VALIDATION_ERROR', 'bad secret phase8-secret-value', {
        details: { note: 'phase8-secret-value' },
      }),
      { secrets: ['phase8-secret-value'] },
    );
    expect(secretEnvelope.status).toBe(400);
    expect(JSON.stringify(secretEnvelope.body)).not.toContain('phase8-secret-value');
    expect(secretEnvelope.body.error.message).toContain('[REDACTED]');
    const internal = toErrorEnvelope(new Error('database path /secret/internal'), {
      secrets: [config.mcpAuthToken],
    });
    expect(internal.status).toBe(500);
    expect(internal.body.error).toEqual({ code: 'INTERNAL_ERROR', message: 'Internal server error' });

    // MCP validation and business errors use the same envelope inside isError tool results.
    const { call, callRaw, listTools } = await connectMcp(base);
    const tools = (await listTools()).tools as any[];
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    expect(byName.has('how_to_use_this_app')).toBe(true);
    const requestCountBefore = (
      runtime.db.prepare('SELECT COUNT(*) AS count FROM requests').get() as { count: number }
    ).count;
    const usage = await call('how_to_use_this_app', {});
    expect(typeof usage.instructions).toBe('string');
    expect(usage.instructions).toContain('professional QA agent');
    expect(usage.instructions).toContain('Act like a manager');
    expect(usage.instructions).toContain('Do NOT prescribe technical implementation details');
    expect(usage.instructions).toContain('Test Assets');
    expect(usage.instructions).toContain('plan_scenario');
    expect(usage.instructions).toContain('create_test');
    expect(usage.instructions).not.toContain(config.mcpAuthToken);
    expect(usage.instructions).not.toContain(config.uiPassword);
    const usageAgain = await call('how_to_use_this_app', {});
    expect(usageAgain.instructions).toBe(usage.instructions);
    expect(
      (
        runtime.db.prepare('SELECT COUNT(*) AS count FROM requests').get() as { count: number }
      ).count,
    ).toBe(requestCountBefore);
    for (const toolName of [
      'plan_scenario',
      'create_test',
      'fix_tests',
      'update_project_description',
    ]) {
      expect(
        Object.keys((byName.get(toolName) as any).inputSchema.properties || {}),
        toolName,
      ).toContain('idempotency_key');
    }
    expect(
      Object.keys((byName.get('delete_scenarios') as any).inputSchema.properties || {}),
    ).not.toContain('idempotency_key');

    const invalidMpc = await callRaw('plan_scenario', { mode: 'tdd' } as any);
    expect(invalidMpc.isError).toBe(true);
    const invalidMcpBody = JSON.parse(invalidMpc.content[0].text);
    expect(invalidMcpBody.error.code).toBe('VALIDATION_ERROR');
    expect(typeof invalidMcpBody.error.message).toBe('string');

    const missingRequest = await call('get_request', { request_id: 'req_missing' });
    expect(missingRequest.error.code).toBe('NOT_FOUND');

    const unknownScenario = await call('plan_scenario', {
      mode: 'tdd',
      request: 'Unknown target',
      scenario_ids: ['scn_missing'],
    });
    expect(unknownScenario.error.code).toBe('NOT_FOUND');
    expect(unknownScenario.error.details.notFoundIds).toEqual(['scn_missing']);

    const invalidCursor = await call('list_requests', { cursor: 'not-a-cursor' });
    expect(invalidCursor.error.code).toBe('VALIDATION_ERROR');

    const invalidLimit = await callRaw('list_requests', { limit: 0 });
    expect(invalidLimit.isError).toBe(true);
    expect(JSON.parse(invalidLimit.content[0].text).error.code).toBe('VALIDATION_ERROR');

    // UI error parser understands both the new envelope and the legacy string shape.
    expect(
      extractApiErrorMessage(
        { error: { code: 'VALIDATION_ERROR', message: 'Friendly envelope message' } },
        'fallback',
      ),
    ).toBe('Friendly envelope message');
    expect(extractApiErrorMessage({ error: 'legacy message' }, 'fallback')).toBe('legacy message');
    expect(extractApiErrorMessage({}, 'fallback')).toBe('fallback');
    expect(
      extractApiErrorCode({ error: { code: 'IDEMPOTENCY_CONFLICT', message: 'conflict' } }),
    ).toBe('IDEMPOTENCY_CONFLICT');
  });
});

describe('Phase 8 idempotency', () => {
  it('replays/conflicts atomically for all four job-creating MCP tools and scopes by project/tool', async () => {
    const { runtime } = await createTestRuntime();
    const base = await startServer(runtime);
    const { call } = await connectMcp(base);

    const requestCount = () =>
      (runtime.db.prepare('SELECT COUNT(*) AS count FROM requests').get() as { count: number })
        .count;
    const eventCount = () =>
      (runtime.db.prepare('SELECT COUNT(*) AS count FROM request_events').get() as {
        count: number;
      }).count;

    const cases = [
      {
        tool: 'plan_scenario',
        args: { mode: 'tdd', request: 'Idempotent plan request' },
        different: { mode: 'tdd', request: 'Idempotent plan request v2' },
      },
      {
        tool: 'create_test',
        args: { scenario_ids: ['scn_seed_1'], instructions: 'Idempotent create test' },
        different: { scenario_ids: ['scn_seed_1'], instructions: 'Idempotent create test v2' },
      },
      {
        tool: 'fix_tests',
        args: { failure_output: 'expected 404 got 200 idem' },
        different: { failure_output: 'expected 404 got 200 idem v2' },
      },
      {
        tool: 'update_project_description',
        args: { raw_input: 'Idempotent project notes' },
        different: { raw_input: 'Idempotent project notes v2' },
      },
    ];
    const keysByTool = new Map<string, string>();
    for (const testCase of cases) {
      const key = `phase8-key-${testCase.tool}`;
      keysByTool.set(testCase.tool, key);
      const beforeRequests = requestCount();
      const beforeEvents = eventCount();
      const first = await call(testCase.tool, { ...testCase.args, idempotency_key: key });
      expect(first.request_id, testCase.tool).toBeTruthy();
      expect(first.idempotent_replay, testCase.tool).toBeUndefined();
      expect(requestCount()).toBe(beforeRequests + 1);
      expect(eventCount()).toBe(beforeEvents + 1);

      const replay = await call(testCase.tool, { ...testCase.args, idempotency_key: key });
      expect(replay.request_id, testCase.tool).toBe(first.request_id);
      expect(replay.idempotent_replay, testCase.tool).toBe(true);
      expect(replay.status).toBe('queued');
      expect(requestCount(), testCase.tool).toBe(beforeRequests + 1);
      expect(eventCount(), testCase.tool).toBe(beforeEvents + 1);
      expect(getEvents(runtime.db, first.request_id as string).filter((e) => e.type === 'request_created')).toHaveLength(1);

      const conflict = await call(testCase.tool, {
        ...testCase.different,
        idempotency_key: key,
      });
      expect(conflict.error.code, testCase.tool).toBe('IDEMPOTENCY_CONFLICT');
      expect(conflict.error.details.request_id).toBe(first.request_id);
      expect(requestCount(), testCase.tool).toBe(beforeRequests + 1);
    }

    // Same key on a different tool is independent.
    const firstPlanKey = keysByTool.get('plan_scenario')!;
    const differentTool = await call('create_test', {
      instructions: 'independent tool key',
      idempotency_key: firstPlanKey,
    });
    expect(differentTool.request_id).toBeTruthy();
    expect(differentTool.error).toBeUndefined();

    // Key validation: trimmed non-empty, max 200 chars; invalid keys create no request.
    const beforeInvalid = requestCount();
    for (const badKey of ['   ', 'k'.repeat(201)]) {
      const bad = await call('plan_scenario', {
        mode: 'tdd',
        request: 'bad key',
        idempotency_key: badKey,
      });
      expect(bad.error.code).toBe('VALIDATION_ERROR');
    }
    expect(requestCount()).toBe(beforeInvalid);

    // Canonical JSON fingerprint is stable across key order.
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe(
      canonicalJson({ a: { c: 3, d: 2 }, b: 1 }),
    );
    expect(fingerprintRequestArguments({ a: 1, idempotency_key: 'ignored' })).toBe(
      fingerprintRequestArguments({ a: 1 }),
    );

    // Project scoping is independent and index/schema persists keys.
    const otherProject = createProject(runtime.db, { id: 'prj_phase8_other', name: 'Other' });
    const hash = fingerprintRequestArguments({ request: 'shared key request' });
    const firstProjectRequest = createRequestIdempotent(
      runtime.db,
      {
        projectId: 'prj_demo_notes',
        kind: 'plan_scenario',
        mode: 'tdd',
        input: { request: 'shared key request' },
        maxAttempts: 3,
      },
      { key: 'shared-project-key', tool: 'plan_scenario', hash },
    );
    const secondProjectRequest = createRequestIdempotent(
      runtime.db,
      {
        projectId: otherProject.id,
        kind: 'plan_scenario',
        mode: 'tdd',
        input: { request: 'shared key request' },
        maxAttempts: 3,
      },
      { key: 'shared-project-key', tool: 'plan_scenario', hash },
    );
    expect(secondProjectRequest.replayed).toBe(false);
    expect(secondProjectRequest.request.id).not.toBe(firstProjectRequest.request.id);
    expect(secondProjectRequest.request.idempotencyKey).toBe('shared-project-key');
    expect(secondProjectRequest.request.idempotencyTool).toBe('plan_scenario');
    expect(secondProjectRequest.request.idempotencyHash).toBe(hash);

    const indexes = runtime.db.prepare("PRAGMA index_list('requests')").all() as Array<{
      name: string;
      unique: number;
      partial: number;
    }>;
    const index = indexes.find((entry) => entry.name === 'idx_requests_idempotency');
    expect(index).toBeTruthy();
    expect(index?.unique).toBe(1);
    expect(index?.partial).toBe(1);
    const seedRequest = getRequest(runtime.db, 'req_seed_plan_tdd')!;
    expect(seedRequest.idempotencyKey).toBeNull();

    // Migrate a pre-Phase-8 database shape safely: opening adds nullable columns/index.
    const dir = makeTempDir();
    const legacyPath = path.join(dir, 'legacy.sqlite');
    const legacy = new Database(legacyPath);
    legacy.exec(`
      CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, description_json TEXT NOT NULL DEFAULT '{}', description_md TEXT NOT NULL DEFAULT '', description_updated_at TEXT, config_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE requests (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, kind TEXT NOT NULL, mode TEXT, status TEXT NOT NULL, input_json TEXT NOT NULL DEFAULT '{}', result_json TEXT, review_json TEXT, error TEXT, attempt INTEGER NOT NULL DEFAULT 1, max_attempts INTEGER NOT NULL DEFAULT 3, branch TEXT, created_at TEXT NOT NULL, started_at TEXT, review_started_at TEXT, finished_at TEXT, updated_at TEXT NOT NULL);
    `);
    legacy.close();
    const migrated = openDb(legacyPath);
    const columns = migrated.prepare('PRAGMA table_info(requests)').all() as Array<{ name: string }>;
    expect(columns.map((column) => column.name)).toEqual(
      expect.arrayContaining(['idempotency_key', 'idempotency_tool', 'idempotency_hash']),
    );
    const migratedIndexes = migrated.prepare("PRAGMA index_list('requests')").all() as Array<{
      name: string;
    }>;
    expect(migratedIndexes.some((entry) => entry.name === 'idx_requests_idempotency')).toBe(true);
    migrated.close();
  });
});

describe('Phase 8 cursor pagination', () => {
  it('paginates MCP and HTTP list endpoints with stable ordering, filters and validation', async () => {
    const { runtime } = await createTestRuntime();
    const base = await startServer(runtime);
    const { call } = await connectMcp(base);
    const db = runtime.db;
    const baseMs = Date.now() + 60_000;

    // Requests: 55 additional rows with timestamp ties to verify deterministic tie-breaker.
    for (let i = 0; i < 55; i += 1) {
      createRequest(db, {
        id: `req_page_${String(i).padStart(2, '0')}`,
        projectId: 'prj_demo_notes',
        kind: i % 2 === 0 ? 'plan_scenario' : 'create_test',
        mode: i % 2 === 0 ? 'tdd' : null,
        status: 'queued',
        input: { request: `pagination ${i}` },
        maxAttempts: 1,
        createdAt: new Date(baseMs - Math.floor(i / 2) * 1000).toISOString(),
      });
    }

    const collectHttp = async (urlBase: string, arrayKey: string, pageSize: number) => {
      const ids: string[] = [];
      let cursor: string | null = null;
      for (let guard = 0; guard < 100; guard += 1) {
        const url = `${base}${urlBase}${urlBase.includes('?') ? '&' : '?'}limit=${pageSize}${
          cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''
        }`;
        const res = await fetch(url, { headers: authHeaders() });
        expect(res.status, url).toBe(200);
        const body = (await res.json()) as any;
        expect(body[arrayKey]).toBeInstanceOf(Array);
        expect(typeof body.has_more).toBe('boolean');
        ids.push(...body[arrayKey].map((item: any) => item.id));
        if (!body.has_more) {
          expect(body.next_cursor).toBeNull();
          break;
        }
        expect(typeof body.next_cursor).toBe('string');
        cursor = body.next_cursor;
      }
      return ids;
    };

    const httpAllRequests = (await (
      await fetch(`${base}/api/requests?limit=100`, { headers: authHeaders() })
    ).json()) as any;
    expect(httpAllRequests.requests.length).toBeGreaterThanOrEqual(55);
    expect(httpAllRequests.has_more).toBe(false);
    expect(httpAllRequests.next_cursor).toBeNull();
    const requestIds = await collectHttp('/api/requests', 'requests', 7);
    expect(requestIds).toHaveLength(httpAllRequests.requests.length);
    expect(new Set(requestIds).size).toBe(requestIds.length);
    expect(requestIds).toEqual(httpAllRequests.requests.map((r: any) => r.id));

    const defaultRequests = (await (
      await fetch(`${base}/api/requests`, { headers: authHeaders() })
    ).json()) as any;
    expect(defaultRequests.requests).toHaveLength(50);
    expect(defaultRequests.has_more).toBe(true);
    expect(defaultRequests.next_cursor).toBeTruthy();

    const filteredHttp = (await (
      await fetch(`${base}/api/requests?kind=plan_scenario&status=queued&limit=100`, {
        headers: authHeaders(),
      })
    ).json()) as any;
    const filteredPages: string[] = [];
    let filterCursor: string | null = null;
    for (let guard = 0; guard < 50; guard += 1) {
      const query = `/api/requests?kind=plan_scenario&status=queued&limit=5${
        filterCursor ? `&cursor=${encodeURIComponent(filterCursor)}` : ''
      }`;
      const body = (await (await fetch(`${base}${query}`, { headers: authHeaders() })).json()) as any;
      filteredPages.push(...body.requests.map((r: any) => r.id));
      if (!body.has_more) break;
      filterCursor = body.next_cursor;
    }
    expect(filteredPages).toEqual(filteredHttp.requests.map((r: any) => r.id));
    expect(filteredPages.every((id) => id.startsWith('req_page_'))).toBe(true);

    // MCP list_requests: default 20, pages of 7 match HTTP ordering; filter+cursor combine.
    const mcpDefaultRequests = await call('list_requests', {});
    expect(mcpDefaultRequests.requests).toHaveLength(20);
    expect(mcpDefaultRequests.has_more).toBe(true);
    expect(typeof mcpDefaultRequests.next_cursor).toBe('string');
    const mcpRequestIds: string[] = [];
    let mcpCursor: string | null = null;
    for (let guard = 0; guard < 100; guard += 1) {
      const body = await call('list_requests', {
        limit: 7,
        ...(mcpCursor ? { cursor: mcpCursor } : {}),
      });
      mcpRequestIds.push(...body.requests.map((r: any) => r.request_id));
      if (!body.has_more) {
        expect(body.next_cursor).toBeNull();
        break;
      }
      mcpCursor = body.next_cursor;
    }
    expect(mcpRequestIds).toEqual(requestIds);

    const mcpFiltered = await call('list_requests', {
      kind: 'plan_scenario',
      status: 'queued',
      limit: 5,
    });
    expect(mcpFiltered.requests.length).toBe(5);
    expect(mcpFiltered.has_more).toBe(true);
    const mcpFilteredNext = await call('list_requests', {
      kind: 'plan_scenario',
      status: 'queued',
      limit: 5,
      cursor: mcpFiltered.next_cursor,
    });
    expect(
      mcpFilteredNext.requests.map((r: any) => r.request_id).some((id: string) =>
        mcpFiltered.requests.some((first: any) => first.request_id === id),
      ),
    ).toBe(false);

    // Scenarios: add rows, force identical created_at so ordering tie-breaker is exercised.
    for (let i = 0; i < 20; i += 1) {
      insertScenario(
        db,
        'prj_demo_notes',
        {
          title: `Phase 8 pagination scenario ${i}`,
          description: 'Pagination test scenario',
          mode: i % 2 === 0 ? 'tdd' : 'direct_testing',
          surface: i % 1 === 0 ? 'api' : 'ui',
          contract: { steps: ['step'], expected_result: 'ok' },
          sourceRefs: [],
          evidence: [],
          openQuestions: [],
        },
        null,
      );
    }
    db.prepare('UPDATE scenarios SET created_at = ? WHERE project_id = ?').run(
      '2025-01-01T00:00:00.000Z',
      'prj_demo_notes',
    );
    const httpScenariosFull = (await (
      await fetch(`${base}/api/scenarios?limit=100`, { headers: authHeaders() })
    ).json()) as any;
    expect(httpScenariosFull.scenarios.length).toBeGreaterThanOrEqual(26);
    const scenarioIds = await collectHttp('/api/scenarios', 'scenarios', 4);
    expect(scenarioIds).toEqual(httpScenariosFull.scenarios.map((s: any) => s.id));
    expect(new Set(scenarioIds).size).toBe(scenarioIds.length);

    const mcpDefaultScenarios = await call('list_scenarios', {});
    expect(mcpDefaultScenarios.scenarios).toHaveLength(20);
    expect(mcpDefaultScenarios.has_more).toBe(true);
    const mcpScenarioIds: string[] = [];
    let scenarioCursor: string | null = null;
    for (let guard = 0; guard < 100; guard += 1) {
      const body = await call('list_scenarios', {
        limit: 4,
        ...(scenarioCursor ? { cursor: scenarioCursor } : {}),
      });
      mcpScenarioIds.push(...body.scenarios.map((s: any) => s.id));
      if (!body.has_more) {
        expect(body.next_cursor).toBeNull();
        break;
      }
      scenarioCursor = body.next_cursor;
    }
    expect(mcpScenarioIds).toEqual(scenarioIds);

    const tddFull = (await (
      await fetch(`${base}/api/scenarios?mode=tdd&limit=100`, { headers: authHeaders() })
    ).json()) as any;
    const tddPaged: string[] = [];
    let tddCursor: string | null = null;
    for (let guard = 0; guard < 50; guard += 1) {
      const query = `/api/scenarios?mode=tdd&limit=3${
        tddCursor ? `&cursor=${encodeURIComponent(tddCursor)}` : ''
      }`;
      const body = (await (await fetch(`${base}${query}`, { headers: authHeaders() })).json()) as any;
      tddPaged.push(...body.scenarios.map((s: any) => s.id));
      if (!body.has_more) break;
      tddCursor = body.next_cursor;
    }
    expect(tddPaged).toEqual(tddFull.scenarios.map((s: any) => s.id));

    // Test runs and artifacts.
    for (let i = 0; i < 12; i += 1) {
      const ts = new Date(baseMs - Math.floor(i / 2) * 1000).toISOString();
      db.prepare(
        `INSERT INTO test_runs (id, project_id, request_id, command, status, exit_code, output, stderr, duration_ms, started_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        `run_page_${String(i).padStart(2, '0')}`,
        'prj_demo_notes',
        null,
        'echo page',
        'passed',
        0,
        '',
        '',
        1,
        ts,
        ts,
      );
      db.prepare(
        `INSERT INTO artifacts (id, request_id, project_id, kind, title, path, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        `art_page_${String(i).padStart(2, '0')}`,
        null,
        'prj_demo_notes',
        'note',
        `Artifact ${i}`,
        `/tmp/art-${i}.txt`,
        ts,
      );
    }
    const runsFull = (await (
      await fetch(`${base}/api/test-runs?limit=100`, { headers: authHeaders() })
    ).json()) as any;
    expect(runsFull.runs.length).toBeGreaterThanOrEqual(12);
    const runIds = await collectHttp('/api/test-runs', 'runs', 5);
    expect(runIds).toEqual(runsFull.runs.map((run: any) => run.id));
    expect(new Set(runIds).size).toBe(runIds.length);

    const artifactsFull = (await (
      await fetch(`${base}/api/artifacts?limit=100`, { headers: authHeaders() })
    ).json()) as any;
    expect(artifactsFull.artifacts.length).toBeGreaterThanOrEqual(12);
    const artifactIds = await collectHttp('/api/artifacts', 'artifacts', 5);
    expect(artifactIds).toEqual(artifactsFull.artifacts.map((artifact: any) => artifact.id));
    expect(new Set(artifactIds).size).toBe(artifactIds.length);

    // Cross-scope/unknown cursor, bad limits and MCP cursor validation.
    const wrongScope = await fetch(
      `${base}/api/requests?cursor=${encodeURIComponent(httpScenariosFull.next_cursor || '')}`,
      { headers: authHeaders() },
    );
    expect(wrongScope.status).toBe(400);
    expect((await apiError(wrongScope)).code).toBe('VALIDATION_ERROR');
    // A valid but cross-scope cursor (scenarios cursor used on requests).
    const scenarioPage = (await (
      await fetch(`${base}/api/scenarios?limit=2`, { headers: authHeaders() })
    ).json()) as any;
    const crossScope = await fetch(
      `${base}/api/requests?cursor=${encodeURIComponent(scenarioPage.next_cursor)}`,
      { headers: authHeaders() },
    );
    expect(crossScope.status).toBe(400);
    expect((await apiError(crossScope)).code).toBe('VALIDATION_ERROR');

    const mcpBadCursor = await call('list_scenarios', { cursor: 'bad-cursor' });
    expect(mcpBadCursor.error.code).toBe('VALIDATION_ERROR');
    const mcpTooLarge = await call('list_requests', { limit: 101 });
    expect(mcpTooLarge.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('Phase 8 rate limits', () => {
  it('enforces MCP/API/Test Assets buckets with 429/Retry-After, identity/trust proxy and disabled flag', async () => {
    // MCP bucket: raw JSON-RPC calls; third request is rate-limited with -32029.
    const mcpRuntime = await createTestRuntime({
      rateLimitMcpPerMinute: 2,
      rateLimitApiPerMinute: 100,
    });
    const mcpBase = await startServer(mcpRuntime.runtime);
    const first = await rawMcpPost(mcpBase, 'tools/list');
    expect(first.status).toBeLessThan(500);
    const second = await rawMcpPost(mcpBase, 'tools/list');
    expect(second.status).toBeLessThan(500);
    const limitedMcp = await rawMcpPost(mcpBase, 'tools/list');
    expect(limitedMcp.status).toBe(429);
    expect(Number(limitedMcp.headers.get('retry-after'))).toBeGreaterThan(0);
    const limitedMcpBody = (await limitedMcp.json()) as any;
    expect(limitedMcpBody.jsonrpc).toBe('2.0');
    expect(limitedMcpBody.error.code).toBe(-32029);
    expect(limitedMcpBody.error.data.code).toBe('RATE_LIMITED');
    expect(limitedMcpBody.error.data.details.bucket).toBe('mcp');
    // API bucket remains separate and is still allowed.
    expect(
      (await fetch(`${mcpBase}/api/status`, { headers: authHeaders() })).status,
    ).toBe(200);

    // Rate-limited MCP job submission performs no work.
    const jobRuntime = await createTestRuntime({ rateLimitMcpPerMinute: 1 });
    const jobBase = await startServer(jobRuntime.runtime);
    const rawJobCall = (requestText: string) =>
      fetch(`${jobBase}/mcp`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer test-token',
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'plan_scenario',
            arguments: { mode: 'tdd', request: requestText },
          },
        }),
      });
    const firstJobRes = await rawJobCall('MCP rate limit no job');
    expect(firstJobRes.status).toBeLessThan(500);
    const before = (
      jobRuntime.runtime.db.prepare('SELECT COUNT(*) AS count FROM requests').get() as {
        count: number;
      }
    ).count;
    expect(before).toBeGreaterThanOrEqual(1);
    const secondJobRes = await rawJobCall('MCP rate limit second job');
    expect(secondJobRes.status).toBe(429);
    const secondJobBody = (await secondJobRes.json()) as any;
    expect(secondJobBody.error.code).toBe(-32029);
    expect(secondJobBody.error.data.code).toBe('RATE_LIMITED');
    const after = (
      jobRuntime.runtime.db.prepare('SELECT COUNT(*) AS count FROM requests').get() as {
        count: number;
      }
    ).count;
    expect(after).toBe(before);

    // API bucket + /healthz exemption + auth ordering.
    const apiRuntime = await createTestRuntime({ rateLimitApiPerMinute: 2 });
    const apiBase = await startServer(apiRuntime.runtime);
    expect((await fetch(`${apiBase}/api/status`, { headers: authHeaders() })).status).toBe(200);
    expect((await fetch(`${apiBase}/api/status`, { headers: authHeaders() })).status).toBe(200);
    const limitedApi = await fetch(`${apiBase}/api/status`, { headers: authHeaders() });
    expect(limitedApi.status).toBe(429);
    expect(Number(limitedApi.headers.get('retry-after'))).toBeGreaterThan(0);
    const apiErrorBody = await apiError(limitedApi);
    expect(apiErrorBody.code).toBe('RATE_LIMITED');
    expect(apiErrorBody.details?.bucket).toBe('api');
    for (let i = 0; i < 4; i += 1) {
      expect((await fetch(`${apiBase}/healthz`)).status).toBe(200);
    }
    // Unauthenticated requests still return 401 (auth runs before rate limiting).
    expect((await fetch(`${apiBase}/api/status`)).status).toBe(401);

    // Test Assets write bucket applies to PUT /api/test-assets.
    const writeRuntime = await createTestRuntime({
      rateLimitApiPerMinute: 100,
      rateLimitTestAssetsWritesPerMinute: 1,
    });
    const writeBase = await startServer(writeRuntime.runtime);
    const payload = {
      version: 1,
      assets: [
        {
          id: 'write-limit-api',
          type: 'api',
          url: 'http://demo-app:3100',
          credentials: { token: 'phase8-write-secret' },
        },
      ],
    };
    const firstPut = await fetch(`${writeBase}/api/test-assets`, {
      method: 'PUT',
      headers: authHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify(payload),
    });
    expect(firstPut.status).toBe(200);
    const secondPut = await fetch(`${writeBase}/api/test-assets`, {
      method: 'PUT',
      headers: authHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify(payload),
    });
    expect(secondPut.status).toBe(429);
    expect(Number(secondPut.headers.get('retry-after'))).toBeGreaterThan(0);
    const writeError = await apiError(secondPut);
    expect(writeError.code).toBe('RATE_LIMITED');
    expect(writeError.details?.bucket).toBe('test-assets-writes');
    // GET /api/test-assets uses the API bucket, not the write bucket.
    expect(
      (await fetch(`${writeBase}/api/test-assets`, { headers: authHeaders() })).status,
    ).toBe(200);

    // TRUST_PROXY honors X-Forwarded-For for per-client identities.
    const proxyRuntime = await createTestRuntime({
      rateLimitApiPerMinute: 1,
      trustProxy: 1,
    });
    const proxyBase = await startServer(proxyRuntime.runtime);
    const proxyOne = await fetch(`${proxyBase}/api/status`, {
      headers: authHeaders({ 'x-forwarded-for': '203.0.113.10' }),
    });
    expect(proxyOne.status).toBe(200);
    const proxyOneAgain = await fetch(`${proxyBase}/api/status`, {
      headers: authHeaders({ 'x-forwarded-for': '203.0.113.10' }),
    });
    expect(proxyOneAgain.status).toBe(429);
    const proxyTwo = await fetch(`${proxyBase}/api/status`, {
      headers: authHeaders({ 'x-forwarded-for': '203.0.113.11' }),
    });
    expect(proxyTwo.status).toBe(200);

    // Disabled flag bypasses limits entirely.
    const disabledRuntime = await createTestRuntime({
      rateLimitEnabled: false,
      rateLimitApiPerMinute: 1,
      rateLimitMcpPerMinute: 1,
      rateLimitTestAssetsWritesPerMinute: 1,
    });
    const disabledBase = await startServer(disabledRuntime.runtime);
    for (let i = 0; i < 4; i += 1) {
      expect((await fetch(`${disabledBase}/api/status`, { headers: authHeaders() })).status).toBe(
        200,
      );
    }
  });

  it('prunes stale buckets, unrefs/disposes timers and resets after the window', () => {
    let now = 1_000_000;
    const limiter = new WindowRateLimiter({
      windowMs: 60_000,
      now: () => now,
      pruneIntervalMs: 0,
    });
    const first = limiter.check('bucket:client', 2);
    expect(first.allowed).toBe(true);
    expect(first.remaining).toBe(1);
    expect(limiter.check('bucket:client', 2).allowed).toBe(true);
    const blocked = limiter.check('bucket:client', 2);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBeGreaterThan(0);
    expect(limiter.size()).toBe(1);
    limiter.prune(now + 61_000);
    expect(limiter.size()).toBe(0);
    now += 61_000;
    expect(limiter.check('bucket:client', 2).allowed).toBe(true);
    limiter.dispose();
    expect(limiter.size()).toBe(0);
    // Default constructor creates an unref'd cleanup timer and disposes cleanly.
    const withTimer = new WindowRateLimiter();
    withTimer.dispose();
  });
});

describe('Phase 8 observability, health and status', () => {
  it('emits structured redacted logs, request IDs, access/tool logs and enhanced health/status', async () => {
    const capture = createLogCapture();
    const { runtime, config } = await createTestRuntime({
      logLevel: 'info',
      logFormat: 'json',
    });
    configureLoggerFromConfig(config, { stream: capture.stream });
    const base = await startServer(runtime);

    const queued = createRequest(runtime.db, {
      projectId: 'prj_demo_notes',
      kind: 'plan_scenario',
      mode: 'tdd',
      input: { request: 'status queued request' },
      maxAttempts: 1,
      createdAt: new Date(Date.now() - 5000).toISOString(),
    });

    const statusRes = await fetch(`${base}/api/status?token=query-secret-should-not-log`, {
      headers: authHeaders({ 'x-request-id': 'phase8-request-id-123' }),
    });
    expect(statusRes.status).toBe(200);
    expect(statusRes.headers.get('x-request-id')).toBe('phase8-request-id-123');
    const status = (await statusRes.json()) as any;
    expect(status.status).toBe('ok');
    expect(typeof status.uptime_seconds).toBe('number');
    expect(status.database).toEqual({ status: 'ok' });
    expect(status.worker).toMatchObject({
      enabled: false,
      started: false,
      active: false,
      activeRequestId: null,
      activeStage: null,
    });
    expect(status.queue.counts.queued).toBeGreaterThanOrEqual(1);
    expect(status.queue.oldest_queued).toMatchObject({
      request_id: queued.id,
    });
    expect(status.queue.oldest_queued.age_seconds).toBeGreaterThanOrEqual(4);
    expect(status.delivery).toMatchObject({
      mode: config.deliveryMode,
      provider: config.piProvider,
      model: config.piModel,
    });
    expect(status.rate_limit).toMatchObject({
      enabled: true,
      mcp_per_minute: config.rateLimitMcpPerMinute,
      api_per_minute: config.rateLimitApiPerMinute,
      test_assets_writes_per_minute: config.rateLimitTestAssetsWritesPerMinute,
      settings_writes_per_minute: config.rateLimitSettingsWritesPerMinute,
    });
    expect(status.logging).toMatchObject({ level: 'info', format: 'json' });
    expect(JSON.stringify(status)).not.toContain(config.uiPassword);
    expect(JSON.stringify(status)).not.toContain(config.mcpAuthToken);
    expect(JSON.stringify(status)).not.toContain(config.piProviderApiKey);
    expect(JSON.stringify(status)).not.toContain(config.dbPath);
    expect(JSON.stringify(status)).not.toContain('status queued request');

    const healthRes = await fetch(`${base}/healthz`);
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get('x-request-id')).toBeTruthy();
    const health = (await healthRes.json()) as any;
    expect(health).toMatchObject({
      status: 'ok',
      agent_runner: 'pi',
      provider: config.piProvider,
      model: config.piModel,
      database: { status: 'ok' },
    });
    expect(health.worker).toMatchObject({
      enabled: false,
      started: false,
      active: false,
    });
    expect(typeof health.queue.queued).toBe('number');
    expect(JSON.stringify(health)).not.toContain(config.dbPath);
    expect(JSON.stringify(health)).not.toContain(config.workspaceRoot);
    expect(JSON.stringify(health)).not.toContain(config.uiPassword);
    expect(JSON.stringify(health)).not.toContain(config.mcpAuthToken);

    const { call } = await connectMcp(base);
    const uniqueInput = 'UNIQUE_REQUEST_TEXT_NOT_FOR_LOGS_123';
    const submitted = await call('plan_scenario', {
      mode: 'tdd',
      request: uniqueInput,
      docs: [{ title: 'Doc', content: 'UNIQUE_DOC_CONTENT_NOT_FOR_LOGS_456' }],
    });
    expect(submitted.request_id).toBeTruthy();

    await waitFor(
      () =>
        capture.lines.some((line) => {
          try {
            const parsed = JSON.parse(line);
            return parsed.event === 'http_access' && parsed.path === '/api/status';
          } catch {
            return false;
          }
        }) &&
        capture.lines.some((line) => {
          try {
            const parsed = JSON.parse(line);
            return parsed.event === 'mcp_tool_call' && parsed.tool === 'plan_scenario';
          } catch {
            return false;
          }
        }),
      2000,
      'structured logs',
    );

    const parsedLines = capture.lines.map((line) => JSON.parse(line));
    const accessLine = parsedLines.find(
      (entry) => entry.event === 'http_access' && entry.requestId === 'phase8-request-id-123',
    );
    expect(accessLine).toMatchObject({
      level: 'info',
      method: 'GET',
      path: '/api/status',
      status: 200,
      principal: 'ui',
    });
    expect(typeof accessLine.durationMs).toBe('number');
    expect(accessLine).not.toHaveProperty('body');
    const toolLine = parsedLines.find(
      (entry) => entry.event === 'mcp_tool_call' && entry.tool === 'plan_scenario',
    );
    expect(toolLine).toMatchObject({ outcome: 'ok', request_id: submitted.request_id });
    const rawLogText = capture.lines.join('\n');
    for (const forbidden of [
      'query-secret-should-not-log',
      config.uiPassword,
      config.mcpAuthToken,
      config.piProviderApiKey,
      'demo-password',
      'demo-token',
      uniqueInput,
      'UNIQUE_DOC_CONTENT_NOT_FOR_LOGS_456',
    ]) {
      expect(rawLogText).not.toContain(forbidden);
    }
  });

  it('supports log levels/formats, redaction and child context', () => {
    const capture = createLogCapture();
    configureLogger({
      level: 'warn',
      format: 'pretty',
      secrets: ['phase8-super-secret'],
      stream: capture.stream,
    });
    logger.debug('debug hidden');
    logger.info('info hidden');
    logger.warn('visible phase8-super-secret', {
      password: 'phase8-password-secret',
      token: 'phase8-token-secret',
      detail: 'value phase8-super-secret',
    });
    expect(capture.lines).toHaveLength(1);
    expect(capture.lines[0]).toContain('WARN');
    expect(capture.lines[0]).toContain('[REDACTED]');
    expect(capture.lines[0]).not.toContain('phase8-super-secret');
    expect(capture.lines[0]).not.toContain('phase8-password-secret');
    expect(capture.lines[0]).not.toContain('phase8-token-secret');

    const jsonCapture = createLogCapture();
    configureLogger({
      level: 'debug',
      format: 'json',
      secrets: ['phase8-json-secret'],
      stream: jsonCapture.stream,
    });
    logger
      .child({ requestId: 'child-request-id', component: 'unit' })
      .debug('debug phase8-json-secret', { note: 'phase8-json-secret' });
    expect(jsonCapture.lines).toHaveLength(1);
    const parsed = JSON.parse(jsonCapture.lines[0]);
    expect(parsed).toMatchObject({
      level: 'debug',
      msg: 'debug [REDACTED]',
      requestId: 'child-request-id',
      component: 'unit',
      note: '[REDACTED]',
    });

    const silentCapture = createLogCapture();
    configureLogger({ level: 'silent', format: 'json', secrets: [], stream: silentCapture.stream });
    logger.error('should not appear');
    expect(silentCapture.lines).toHaveLength(0);

    // AppError envelope redacts secrets from details/message.
    const env = toErrorEnvelope(new AppError('NOT_FOUND', 'missing phase8-json-secret'), {
      secrets: ['phase8-json-secret'],
    });
    expect(env.body.error.message).toBe('missing [REDACTED]');
  });
});

describe('Phase 8 crash recovery and graceful shutdown', () => {
  it('recovers orphaned running/reviewing requests, exhausts attempts cleanly and preserves evidence', async () => {
    const { runtime } = await createTestRuntime({ workerEnabled: false, maxAttempts: 3 });
    const db = runtime.db;

    const input = { mode: 'tdd', request: 'Preserve orphan evidence' };
    const hash = fingerprintRequestArguments(input);
    const orphan = createRequestIdempotent(
      db,
      {
        projectId: 'prj_demo_notes',
        kind: 'plan_scenario',
        mode: 'tdd',
        status: 'running',
        attempt: 1,
        maxAttempts: 3,
        input,
        result: { summary: 'preserved result' },
        review: { verdict: 'changes_requested', summary: 'preserved review' },
        error: 'transient error',
        branch: 'ai/req_preserved_branch',
        workspacePath: '/tmp/preserved-workspace',
        commitSha: 'a'.repeat(40),
        deliveryMode: 'local',
        deliveryStatus: 'pending',
        deliveryTargetBranch: 'main',
        deliveryRemote: null,
        startedAt: '2025-01-01T00:00:00.000Z',
        reviewStartedAt: '2025-01-01T00:01:00.000Z',
      },
      { key: 'preserve-key', tool: 'plan_scenario', hash },
    ).request;
    persistArtifacts(
      db,
      orphan.id,
      'prj_demo_notes',
      [{ kind: 'note', title: 'Evidence', path: 'evidence.txt', content: 'preserve me' }],
      runtime.config.artifactsDir,
    );
    addReview(db, orphan.id, 1, {
      verdict: 'changes_requested',
      summary: 'historical review',
      findings: [],
    });

    const exhausted = createRequestIdempotent(
      db,
      {
        projectId: 'prj_demo_notes',
        kind: 'create_test',
        status: 'reviewing',
        attempt: 3,
        maxAttempts: 3,
        input: { scenario_ids: ['scn_seed_1'] },
        result: { summary: 'exhausted preserved result' },
        review: { verdict: 'approved', summary: 'exhausted preserved review' },
        branch: 'ai/req_exhausted',
        workspacePath: '/tmp/exhausted-workspace',
        commitSha: 'b'.repeat(40),
        deliveryMode: 'remote',
        deliveryStatus: 'pending',
        deliveryTargetBranch: 'main',
        deliveryRemote: 'https://example.invalid/repo.git',
        reviewStartedAt: '2025-01-01T00:02:00.000Z',
      },
      {
        key: 'exhausted-key',
        tool: 'create_test',
        hash: fingerprintRequestArguments({ scenario_ids: ['scn_seed_1'] }),
      },
    ).request;
    persistArtifacts(
      db,
      exhausted.id,
      'prj_demo_notes',
      [{ kind: 'note', title: 'Exhausted evidence', path: 'exhausted.txt', content: 'keep' }],
      runtime.config.artifactsDir,
    );
    addReview(db, exhausted.id, 2, {
      verdict: 'changes_requested',
      summary: 'exhausted history review',
      findings: [],
    });

    const queued = createRequest(db, {
      projectId: 'prj_demo_notes',
      kind: 'fix_tests',
      status: 'queued',
      attempt: 1,
      maxAttempts: 3,
      input: {},
    });
    const cancelled = createRequest(db, {
      projectId: 'prj_demo_notes',
      kind: 'fix_tests',
      status: 'cancelled',
      attempt: 1,
      maxAttempts: 3,
      input: {},
    });

    const summary = recoverOrphanedRequests(db);
    expect(summary.recovered).toBe(1);
    expect(summary.failed).toBe(1);
    expect(summary.requeued).toHaveLength(1);
    expect(summary.exhausted).toHaveLength(1);
    expect(summary.timestamp).toBeTruthy();

    const recovered = getRequest(db, orphan.id)!;
    expect(recovered.status).toBe('queued');
    expect(recovered.attempt).toBe(2);
    expect(recovered.error).toBeNull();
    expect(recovered.startedAt).toBeNull();
    expect(recovered.reviewStartedAt).toBeNull();
    expect(recovered.result).toEqual({ summary: 'preserved result' });
    expect(recovered.review).toEqual({ verdict: 'changes_requested', summary: 'preserved review' });
    expect(recovered.branch).toBe('ai/req_preserved_branch');
    expect(recovered.workspacePath).toBe('/tmp/preserved-workspace');
    expect(recovered.commitSha).toBe('a'.repeat(40));
    expect(recovered.deliveryMode).toBe('local');
    expect(recovered.deliveryStatus).toBe('pending');
    expect(recovered.deliveryTargetBranch).toBe('main');
    expect(recovered.idempotencyKey).toBe('preserve-key');
    expect(recovered.idempotencyTool).toBe('plan_scenario');
    expect(recovered.idempotencyHash).toBe(hash);
    expect(getArtifacts(db, { requestId: orphan.id })).toHaveLength(1);
    expect(getReviews(db, orphan.id)).toHaveLength(1);
    const recoveryEvent = getEvents(db, orphan.id).find(
      (event) => event.type === 'recovery_requeued',
    );
    expect(recoveryEvent).toBeTruthy();
    expect(recoveryEvent?.data).toMatchObject({
      previousStatus: 'running',
      previousAttempt: 1,
      attempt: 2,
      maxAttempts: 3,
    });

    const failed = getRequest(db, exhausted.id)!;
    expect(failed.status).toBe('failed');
    expect(failed.error).toBe(RECOVERY_EXHAUSTED_MESSAGE);
    expect(failed.finishedAt).toBeTruthy();
    expect(failed.attempt).toBe(3);
    expect(failed.result).toEqual({ summary: 'exhausted preserved result' });
    expect(failed.review).toEqual({ verdict: 'approved', summary: 'exhausted preserved review' });
    expect(failed.branch).toBe('ai/req_exhausted');
    expect(failed.workspacePath).toBe('/tmp/exhausted-workspace');
    expect(failed.commitSha).toBe('b'.repeat(40));
    expect(failed.deliveryMode).toBe('remote');
    expect(failed.deliveryRemote).toBe('https://example.invalid/repo.git');
    expect(failed.idempotencyKey).toBe('exhausted-key');
    expect(getArtifacts(db, { requestId: exhausted.id })).toHaveLength(1);
    expect(getReviews(db, exhausted.id)).toHaveLength(1);
    const failedEvent = getEvents(db, exhausted.id).find(
      (event) => event.type === 'recovery_failed',
    );
    expect(failedEvent).toBeTruthy();
    expect(failedEvent?.data).toMatchObject({
      previousStatus: 'reviewing',
      attempt: 3,
      maxAttempts: 3,
    });

    expect(getRequest(db, queued.id)!.status).toBe('queued');
    expect(getRequest(db, cancelled.id)!.status).toBe('cancelled');

    // Recovery is idempotent when there is nothing orphaned left.
    const secondSummary = recoverOrphanedRequests(db);
    expect(secondSummary.recovered).toBe(0);
    expect(secondSummary.failed).toBe(0);
    expect(getRequest(db, orphan.id)!.status).toBe('queued');
    expect(
      getEvents(db, orphan.id).filter((event) => event.type === 'recovery_requeued'),
    ).toHaveLength(1);
  });

  it('runs startup recovery before claiming work and preserves idempotency across recovery', async () => {
    const capture = createLogCapture();
    const { runtime, config } = await createTestRuntime({
      workerEnabled: true,
      maxAttempts: 3,
      logLevel: 'info',
      logFormat: 'json',
    });
    configureLoggerFromConfig(config, { stream: capture.stream });
    const base = await startServer(runtime);
    const { call, callRaw } = await connectMcp(base);

    const submitted = await call('plan_scenario', {
      mode: 'tdd',
      request: 'Recovered startup request',
      idempotency_key: 'startup-recovery-key',
    });
    runtime.db
      .prepare("UPDATE requests SET status = 'running', attempt = 1, error = 'crash residue' WHERE id = ?")
      .run(submitted.request_id);
    runtime.startWorker();
    await waitFor(
      () => getRequest(runtime.db, submitted.request_id)?.status === 'approved',
      20_000,
      'recovered request processed',
    );
    const done = getRequest(runtime.db, submitted.request_id)!;
    expect(done.attempt).toBe(2);
    expect(done.status).toBe('approved');
    expect(done.idempotencyKey).toBe('startup-recovery-key');
    const eventTypes = getEvents(runtime.db, submitted.request_id).map((event) => event.type);
    expect(eventTypes).toContain('recovery_requeued');
    expect(eventTypes).toContain('approved');
    expect(
      getEvents(runtime.db, submitted.request_id).find((event) => event.type === 'worker_started')
        ?.message,
    ).toContain('Attempt 2 of 3');

    // Replaying the idempotency key after recovery returns the same approved request without duplication.
    const replay = await call('plan_scenario', {
      mode: 'tdd',
      request: 'Recovered startup request',
      idempotency_key: 'startup-recovery-key',
    });
    expect(replay.request_id).toBe(submitted.request_id);
    expect(replay.idempotent_replay).toBe(true);
    expect(replay.status).toBe('approved');
    const count = (
      runtime.db
        .prepare('SELECT COUNT(*) AS count FROM requests WHERE idempotency_key = ?')
        .get('startup-recovery-key') as { count: number }
    ).count;
    expect(count).toBe(1);
    const conflict = await callRaw('plan_scenario', {
      mode: 'tdd',
      request: 'Recovered startup request CHANGED',
      idempotency_key: 'startup-recovery-key',
    });
    expect(JSON.parse(conflict.content[0].text).error.code).toBe('IDEMPOTENCY_CONFLICT');

    // Recovery/tool/worker lifecycle logs exist and contain no secrets or raw job input.
    const parsedLogs = capture.lines.map((line) => JSON.parse(line));
    expect(parsedLogs.some((entry) => entry.event === 'recovery_completed')).toBe(true);
    expect(parsedLogs.some((entry) => entry.event === 'worker_started')).toBe(true);
    expect(parsedLogs.some((entry) => entry.event === 'architect_started')).toBe(true);
    expect(parsedLogs.some((entry) => entry.event === 'request_approved')).toBe(true);
    const logText = capture.lines.join('\n');
    expect(logText).not.toContain(config.uiPassword);
    expect(logText).not.toContain(config.mcpAuthToken);
    expect(logText).not.toContain(config.piProviderApiKey);
    expect(logText).not.toContain('Recovered startup request');
  }, 30_000);

  it('does not run startup recovery when worker is disabled', async () => {
    const { runtime } = await createTestRuntime({ workerEnabled: false });
    const request = createRequest(runtime.db, {
      projectId: 'prj_demo_notes',
      kind: 'plan_scenario',
      mode: 'tdd',
      status: 'running',
      attempt: 1,
      maxAttempts: 3,
      input: { request: 'untouched while disabled' },
    });
    runtime.startWorker();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(runtime.worker.status()).toMatchObject({
      enabled: false,
      started: false,
      active: false,
      recovery: null,
    });
    expect(getRequest(runtime.db, request.id)!.status).toBe('running');
  });

  it('gracefully stops active worker, requeues for shutdown, preserves evidence and processes on next start', async () => {
    const { runtime, dir, config } = await createTestRuntime({
      workerEnabled: true,
      maxAttempts: 3,
    });
    const base = await startServer(runtime);
    const { call } = await connectMcp(base);
    const pidFile = path.join(dir, 'worker-hang-pids.json');
    process.env.FAKE_PI_MODE = 'hang';
    process.env.FAKE_PI_PID_FILE = pidFile;

    const submitted = await call('plan_scenario', {
      mode: 'tdd',
      request: 'Graceful shutdown requeue',
      idempotency_key: 'shutdown-key',
    });
    runtime.db
      .prepare(`UPDATE requests SET result_json = ?, review_json = ? WHERE id = ?`)
      .run(
        JSON.stringify({ summary: 'pre-shutdown result' }),
        JSON.stringify({ verdict: 'changes_requested', summary: 'pre-shutdown review' }),
        submitted.request_id,
      );
    persistArtifacts(
      runtime.db,
      submitted.request_id,
      'prj_demo_notes',
      [{ kind: 'note', title: 'Shutdown evidence', path: 'shutdown.txt', content: 'keep me' }],
      config.artifactsDir,
    );

    runtime.startWorker();
    await waitFor(
      () =>
        getRequest(runtime.db, submitted.request_id)?.status === 'running' &&
        fs.existsSync(pidFile),
      10_000,
      'active hanging worker',
    );
    const pids = JSON.parse(fs.readFileSync(pidFile, 'utf8')) as {
      pid: number;
      childPid: number;
    };
    const stopStarted = Date.now();
    await runtime.worker.stop();
    expect(Date.now() - stopStarted).toBeLessThan(5000);
    await waitFor(
      () => !isProcessAlive(pids.pid) && !isProcessAlive(pids.childPid),
      4000,
      'worker process group termination',
    );

    const requeued = getRequest(runtime.db, submitted.request_id)!;
    expect(requeued.status).toBe('queued');
    expect(requeued.attempt).toBe(1);
    expect(requeued.error).toBeNull();
    expect(requeued.result).toEqual({ summary: 'pre-shutdown result' });
    expect(requeued.review).toEqual({
      verdict: 'changes_requested',
      summary: 'pre-shutdown review',
    });
    expect(requeued.branch).toBe(`ai/${submitted.request_id}`);
    expect(requeued.workspacePath).toBe(path.join(config.workspaceRoot, submitted.request_id));
    expect(requeued.idempotencyKey).toBe('shutdown-key');
    expect(getArtifacts(runtime.db, { requestId: submitted.request_id })).toHaveLength(1);
    const requeueEvents = getEvents(runtime.db, submitted.request_id);
    expect(requeueEvents.some((event) => event.type === 'requeued_for_shutdown')).toBe(true);
    expect(requeueEvents.some((event) => event.type === 'failed')).toBe(false);

    // Next worker start claims the queued request and completes it.
    resetFakePiEnv();
    runtime.startWorker();
    await waitFor(
      () => getRequest(runtime.db, submitted.request_id)?.status === 'approved',
      20_000,
      'shutdown requeued request processed',
    );
    const completed = getRequest(runtime.db, submitted.request_id)!;
    expect(completed.status).toBe('approved');
    expect(completed.attempt).toBe(1);
    const finalEvents = getEvents(runtime.db, submitted.request_id).map((event) => event.type);
    expect(finalEvents).toContain('requeued_for_shutdown');
    expect(finalEvents).toContain('approved');
    expect(finalEvents).not.toContain('failed');
  }, 40_000);

  it('keeps explicit cancel cancelled through shutdown and runtime stop closes DB without hanging', async () => {
    const { runtime, dir, config } = await createTestRuntime({
      workerEnabled: true,
      maxAttempts: 3,
    });
    const base = await startServer(runtime);
    const { call } = await connectMcp(base);
    const pidFile = path.join(dir, 'cancel-hang-pids.json');
    process.env.FAKE_PI_MODE = 'hang';
    process.env.FAKE_PI_PID_FILE = pidFile;
    const submitted = await call('plan_scenario', {
      mode: 'tdd',
      request: 'Explicit cancel shutdown',
    });
    runtime.startWorker();
    await waitFor(
      () =>
        getRequest(runtime.db, submitted.request_id)?.status === 'running' &&
        fs.existsSync(pidFile),
      10_000,
      'active request before cancel',
    );
    const pids = JSON.parse(fs.readFileSync(pidFile, 'utf8')) as {
      pid: number;
      childPid: number;
    };
    const cancelled = await call('cancel_request', { request_id: submitted.request_id });
    expect(cancelled.status).toBe('cancelled');
    const stopStarted = Date.now();
    await runtime.stop();
    expect(Date.now() - stopStarted).toBeLessThan(5000);
    await waitFor(
      () => !isProcessAlive(pids.pid) && !isProcessAlive(pids.childPid),
      4000,
      'cancelled process group termination',
    );
    // Runtime stop closed the DB; reopen to verify the explicit cancelled state survived.
    expect(() => runtime.db.prepare('SELECT 1').get()).toThrow();
    const reopened = openDb(config.dbPath);
    try {
      const final = getRequest(reopened, submitted.request_id)!;
      expect(final.status).toBe('cancelled');
      const events = getEvents(reopened, submitted.request_id).map((event) => event.type);
      expect(events).toContain('cancelled');
      expect(events).not.toContain('requeued_for_shutdown');
      expect(events).not.toContain('failed');
    } finally {
      reopened.close();
    }
  }, 30_000);

  it('requeues reviewing-stage work on shutdown while preserving draft result evidence', async () => {
    const { runtime, dir, config } = await createTestRuntime({
      workerEnabled: true,
      maxAttempts: 3,
    });
    const base = await startServer(runtime);
    const { call } = await connectMcp(base);
    const pidFile = path.join(dir, 'architect-hang-pids.json');
    process.env.FAKE_PI_MODE = 'success';
    process.env.FAKE_PI_ARCHITECT_MODE = 'hang';
    process.env.FAKE_PI_ARCHITECT_PID_FILE = pidFile;
    const submitted = await call('plan_scenario', {
      mode: 'tdd',
      request: 'Reviewing shutdown requeue',
    });
    runtime.startWorker();
    await waitFor(
      () =>
        getRequest(runtime.db, submitted.request_id)?.status === 'reviewing' &&
        fs.existsSync(pidFile),
      20_000,
      'architect hanging in reviewing stage',
    );
    const pids = JSON.parse(fs.readFileSync(pidFile, 'utf8')) as {
      pid: number;
      childPid: number;
    };
    const stopStarted = Date.now();
    await runtime.worker.stop();
    expect(Date.now() - stopStarted).toBeLessThan(5000);
    await waitFor(
      () => !isProcessAlive(pids.pid) && !isProcessAlive(pids.childPid),
      4000,
      'architect process group termination',
    );
    const after = getRequest(runtime.db, submitted.request_id)!;
    expect(after.status).toBe('queued');
    expect(after.attempt).toBe(1);
    expect(after.result?.summary).toBeTruthy();
    expect(after.branch).toBe(`ai/${submitted.request_id}`);
    const events = getEvents(runtime.db, submitted.request_id).map((event) => event.type);
    expect(events).toContain('requeued_for_shutdown');
    expect(events).not.toContain('failed');
    expect(after.workspacePath).toBe(path.join(config.workspaceRoot, submitted.request_id));
  }, 35_000);
});
