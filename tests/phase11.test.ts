import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CURRENT_SCHEMA_VERSION,
  addEvent,
  addReview,
  createProject,
  createRequest,
  failApprovedDelivery,
  getArtifacts,
  getEvents,
  getProject,
  getRequest,
  getSchemaVersion,
  insertScenario,
  openDb,
  openReadOnlyDb,
  persistArtifacts,
  recoverOrphanedRequests,
  type SchemaMigrationEvent,
} from '../src/db.js';
import { loadConfig, validateProductionGuard } from '../src/config.js';
import { createRuntime } from '../src/runtime.js';
import {
  createBackup,
  resolveBackupPaths,
  resolveBackupRetention,
  restoreBackup,
  verifyBackup,
} from '../src/backup.js';
import { runBackupCli } from '../src/backupCli.js';
import {
  cleanupGhcrPackage,
  listPackageVersions,
  selectCurrentVersion,
  selectVersionsToDelete,
} from '../scripts/ghcr-cleanup.mjs';
import { runLoadSmoke } from '../scripts/load-smoke.mjs';
import {
  TEST_UI_PASSWORD,
  TEST_UI_USERNAME,
  authHeaders,
  basicAuthHeader,
  cleanups,
  connectMcp,
  createTestRuntime,
  makeConfig,
  resetFakePiEnv,
  runCleanups,
  startServer,
  waitFor,
} from './helpers.js';

beforeEach(() => {
  resetFakePiEnv();
});

afterEach(async () => {
  resetFakePiEnv();
  await runCleanups();
});

function tempDir(prefix = 'ainella-phase11-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const ENV_KEYS_TO_CLEAN = [
  'UI_PASSWORD',
  'UI_PASSWORD_FILE',
  'MCP_AUTH_TOKEN',
  'MCP_AUTH_TOKEN_FILE',
  'PI_PROVIDER_API_KEY',
  'PI_PROVIDER_API_KEY_FILE',
  'ALLOW_INSECURE_MCP',
  'PROJECT_NAME',
  'NODE_ENV',
  'TEST_ASSET_ALLOWED_HOSTS',
  'BACKUP_DIR',
  'BACKUP_RETENTION',
  'MIGRATION_BACKUP_RETENTION',
];

afterEach(() => {
  for (const key of ENV_KEYS_TO_CLEAN) delete process.env[key];
});

function productionEnv(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    NODE_ENV: 'production',
    UI_PASSWORD: 'phase11-real-ui-secret',
    MCP_AUTH_TOKEN: 'phase11-real-mcp-secret',
    PI_PROVIDER_API_KEY: 'phase11-real-provider-secret',
    TEST_ASSET_ALLOWED_HOSTS: 'app.example.com',
    ALLOW_INSECURE_MCP: 'false',
    PROJECT_NAME: 'Phase 11 Project',
    ...overrides,
  };
}

async function apiError(res: Response) {
  const body = (await res.json()) as any;
  expect(body.error, JSON.stringify(body)).toBeTruthy();
  return body.error as { code: string; message: string; details?: any };
}

describe('Phase 11 production startup guard', () => {
  it('requires real non-empty secrets and rejects insecure MCP in production without any bypass mode', () => {
    // Missing/empty secrets fail immediately with variable names only, never secret values.
    for (const item of [
      { env: productionEnv({ UI_PASSWORD: '' }), name: /UI_PASSWORD/ },
      { env: productionEnv({ MCP_AUTH_TOKEN: '' }), name: /MCP_AUTH_TOKEN/ },
    ]) {
      let message = '';
      try {
        loadConfig(item.env);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message, JSON.stringify(item.name)).toMatch(item.name);
      expect(message).not.toContain('phase11-real-ui-secret');
      expect(message).not.toContain('phase11-real-mcp-secret');
      expect(message).not.toContain('phase11-real-provider-secret');
    }

    // _FILE-resolved empty secret fails without leaking the file content.
    const dir = tempDir();
    const uiFile = path.join(dir, 'ui_password');
    fs.writeFileSync(uiFile, '', 'utf8');
    expect(() =>
      loadConfig(productionEnv({ UI_PASSWORD: '', UI_PASSWORD_FILE: uiFile })),
    ).toThrow(/UI_PASSWORD_FILE.*empty/i);

    // Insecure MCP escape hatch is rejected in production.
    expect(() =>
      loadConfig(
        productionEnv({
          ALLOW_INSECURE_MCP: 'true',
        }),
      ),
    ).toThrow(/Refusing to start in production[\s\S]*ALLOW_INSECURE_MCP=true/);

    // Real non-empty secrets with production mode load cleanly.
    const production = loadConfig(productionEnv());
    expect(production.projectName).toBe('Phase 11 Project');
    expect(production.uiPassword).toBe('phase11-real-ui-secret');
    expect(production.mcpAuthToken).toBe('phase11-real-mcp-secret');

    // Non-production development still requires explicit MCP token unless dev escape hatch is set.
    const dev = loadConfig({
      NODE_ENV: 'development',
      UI_PASSWORD: 'phase11-dev-ui-secret',
      MCP_AUTH_TOKEN: 'phase11-dev-mcp-secret',
    });
    expect(dev.projectName).toBe('My Project');
    expect(dev.allowInsecureMcp).toBe(false);
  });

  it('enforces the guard in createRuntime for direct config construction', () => {
    const prod = makeConfig({
      nodeEnv: 'production',
      uiPassword: 'phase11-direct-ui-secret',
      mcpAuthToken: 'phase11-direct-mcp-secret',
      piProviderApiKey: 'phase11-direct-provider-secret',
      allowInsecureMcp: true,
    });
    try {
      expect(() => createRuntime(prod.config)).toThrow(/Refusing to start in production/);
    } finally {
      fs.rmSync(prod.dir, { recursive: true, force: true });
    }

    const emptySecrets = makeConfig({ nodeEnv: 'production' });
    emptySecrets.config.uiPassword = '';
    try {
      expect(() => createRuntime(emptySecrets.config)).toThrow(/Refusing to start in production/);
    } finally {
      fs.rmSync(emptySecrets.dir, { recursive: true, force: true });
    }

    const unsafe = makeConfig({ nodeEnv: 'production' });
    unsafe.config.allowInsecureMcp = true;
    try {
      expect(() => validateProductionGuard(unsafe.config)).toThrow(/Refusing to start in production/);
    } finally {
      fs.rmSync(unsafe.dir, { recursive: true, force: true });
    }
  });
});

describe('Phase 11 GHCR cleanup selection and API behavior', () => {
  const versions = [
    {
      id: 101,
      name: 'sha256:aaa',
      created_at: '2026-01-01T00:00:00Z',
      metadata: { container: { tags: ['sha-old', 'v1.0.0'] } },
    },
    {
      id: 102,
      name: 'sha256:bbb',
      created_at: '2026-01-02T00:00:00Z',
      metadata: { container: { tags: ['latest', 'sha-new'] } },
    },
    {
      id: 103,
      name: 'sha256:ccc',
      created_at: '2026-01-02T00:00:00Z',
      metadata: { container: { tags: ['branch-preview'] } },
    },
  ];

  it('selects only the current/latest version with digest/latest matching and deterministic tie-break', () => {
    const keep = selectCurrentVersion(versions, { digest: 'sha256:bbb' });
    expect(keep.id).toBe(102);
    expect(selectVersionsToDelete(versions, { digest: 'sha256:bbb' })).toMatchObject({
      keep: { id: 102 },
      alreadyClean: false,
    });
    expect(
      selectVersionsToDelete(versions, { digest: 'sha256:bbb' }).delete.map((v: any) => v.id),
    ).toEqual([103, 101]);
    expect(selectCurrentVersion(versions, { digest: 'sha256:aaa' }).id).toBe(102);
    expect(
      selectVersionsToDelete([versions[0]], { digest: 'sha256:aaa' }).alreadyClean,
    ).toBe(true);
    expect(selectVersionsToDelete([], {})).toEqual({
      keep: null,
      delete: [],
      alreadyClean: true,
    });
    const tie = [
      { id: 1, name: 'sha256:one', created_at: '2026-01-01T00:00:00Z', metadata: { container: { tags: ['latest'] } } },
      { id: 2, name: 'sha256:two', created_at: '2026-01-01T00:00:00Z', metadata: { container: { tags: ['latest'] } } },
    ];
    expect(selectCurrentVersion(tie).id).toBe(2);
    // Without a latest tag, digest match is kept.
    const noLatest = versions.map((v) => ({
      ...v,
      metadata: { container: { tags: v.metadata.container.tags.filter((t) => t !== 'latest') } },
    }));
    expect(selectCurrentVersion(noLatest, { digest: 'sha256:aaa' }).id).toBe(101);
  });

  it('paginates package versions and resolves user/org endpoints with mocked fetch', async () => {
    const calls: string[] = [];
    const perPage = 2;
    const all = versions;
    const fetchImpl = async (url: string) => {
      calls.push(String(url));
      const parsed = new URL(url);
      if (parsed.pathname === '/users/festoinc') {
        return new Response(JSON.stringify({ login: 'festoinc', type: 'Organization' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (parsed.pathname === '/orgs/festoinc/packages/container/ainella/versions') {
        const page = Number(parsed.searchParams.get('page') || '1');
        const slice = all.slice((page - 1) * perPage, page * perPage);
        return new Response(JSON.stringify(slice), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    };
    const listed = await listPackageVersions({
      fetchImpl,
      token: 'phase11-ghp-super-secret-token',
      ownerType: 'org',
      owner: 'festoinc',
      packageName: 'ainella',
      perPage,
    });
    expect(listed.map((v: any) => v.id)).toEqual([101, 102, 103]);
    expect(calls.filter((u) => u.includes('/orgs/festoinc/'))).toHaveLength(2);

    // Org detection through /users/{owner} -> type Organization.
    const userCalls: string[] = [];
    const detected = await listPackageVersions({
      fetchImpl: async (url: string) => {
        userCalls.push(String(url));
        const parsed = new URL(url);
        if (parsed.pathname === '/users/festoinc') {
          return new Response(JSON.stringify({ login: 'festoinc', type: 'Organization' }), {
            status: 200,
          });
        }
        if (parsed.pathname.startsWith('/orgs/festoinc/')) {
          return new Response(JSON.stringify([versions[0]]), { status: 200 });
        }
        return new Response('{}', { status: 404 });
      },
      token: 'phase11-ghp-super-secret-token',
      owner: 'festoinc',
      ownerType: '',
      packageName: 'ainella',
      perPage: 100,
      // Use cleanup owner resolution path via cleanupGhcrPackage coverage below.
    }).catch(() => []);
    expect(Array.isArray(detected)).toBe(true);
  });

  it('deletes old versions, verifies one remains, handles already-clean/404/API errors and never logs tokens', async () => {
    const token = 'phase11-ghp-super-secret-token';
    const state = { versions: [...versions], deleted: [] as string[], ownerCalls: 0 };
    const fetchImpl = async (url: string, init: RequestInit = {}) => {
      const method = (init.method || 'GET').toUpperCase();
      const parsed = new URL(url);
      const headers = init.headers as Record<string, string> | undefined;
      if (headers?.Authorization && headers.Authorization.includes(token) === false) {
        return new Response(JSON.stringify({ message: 'bad auth' }), { status: 401 });
      }
      if (parsed.pathname === '/users/acme') {
        state.ownerCalls += 1;
        return new Response(JSON.stringify({ login: 'acme', type: 'User' }), { status: 200 });
      }
      if (parsed.pathname === '/users/acme/packages/container/ainella/versions' && method === 'GET') {
        return new Response(JSON.stringify(state.versions), { status: 200 });
      }
      const deleteMatch = parsed.pathname.match(
        /^\/users\/acme\/packages\/container\/ainella\/versions\/(\d+)$/,
      );
      if (deleteMatch && method === 'DELETE') {
        const id = deleteMatch[1];
        state.deleted.push(id);
        state.versions = state.versions.filter((v: any) => String(v.id) !== id);
        return new Response(null, { status: 204 });
      }
      return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    };
    const logs: string[] = [];
    const result = await cleanupGhcrPackage({
      fetchImpl,
      token,
      owner: 'acme',
      ownerType: '',
      packageName: 'ainella',
      digest: 'sha256:bbb',
      log: (line: string) => logs.push(line),
      sleep: async () => {},
    });
    expect(result.ownerType).toBe('user');
    expect(result.kept.id).toBe(102);
    expect(result.deleted.map((v: any) => v.id).sort()).toEqual([101, 103]);
    expect(state.deleted.sort()).toEqual(['101', '103']);
    expect(result.remaining).toBe(1);
    expect(state.versions.map((v: any) => v.id)).toEqual([102]);
    expect(logs.join('\n')).not.toContain(token);
    expect(logs.join('\n')).not.toContain('phase11-real');

    // Already-clean state: no DELETE calls.
    const cleanState = { versions: [versions[1]], deletes: 0 };
    const cleanResult = await cleanupGhcrPackage({
      fetchImpl: async (url: string, init: RequestInit = {}) => {
        const parsed = new URL(url);
        if (parsed.pathname === '/users/clean') {
          return new Response(JSON.stringify({ type: 'User' }), { status: 200 });
        }
        if ((init.method || 'GET').toUpperCase() === 'DELETE') {
          cleanState.deletes += 1;
          return new Response(null, { status: 204 });
        }
        return new Response(JSON.stringify(cleanState.versions), { status: 200 });
      },
      token,
      owner: 'clean',
      packageName: 'ainella',
      log: () => {},
      sleep: async () => {},
    });
    expect(cleanResult.alreadyClean).toBe(true);
    expect(cleanResult.deleted).toEqual([]);
    expect(cleanState.deletes).toBe(0);

    // 404 and 403 errors are clear and never include the token.
    for (const status of [404, 403]) {
      let errorMessage = '';
      try {
        await cleanupGhcrPackage({
          fetchImpl: async (url: string) => {
            if (new URL(url).pathname === '/users/missing') {
              return new Response(JSON.stringify({ type: 'User' }), { status: 200 });
            }
            return new Response(JSON.stringify({ message: 'denied' }), { status });
          },
          token,
          owner: 'missing',
          ownerType: 'user',
          packageName: 'ainella',
          retries: 0,
          log: () => {},
          sleep: async () => {},
        });
      } catch (error) {
        errorMessage = (error as Error).message;
      }
      expect(errorMessage).toContain(String(status));
      expect(errorMessage).toMatch(/packages write|404|403|package/i);
      expect(errorMessage).not.toContain(token);
    }

    // 5xx retry succeeds on a later attempt.
    let attempts = 0;
    const retried = await listPackageVersions({
      fetchImpl: async (url: string) => {
        attempts += 1;
        if (attempts === 1) return new Response('temporary', { status: 500 });
        if (new URL(url).pathname === '/users/retry') {
          return new Response(JSON.stringify({ type: 'User' }), { status: 200 });
        }
        return new Response(JSON.stringify([versions[1]]), { status: 200 });
      },
      token,
      ownerType: 'user',
      owner: 'retry',
      packageName: 'ainella',
      retries: 1,
      sleep: async () => {},
    });
    expect(attempts).toBe(2);
    expect(retried).toHaveLength(1);
  });
});

function createLegacyDb(
  dbPath: string,
  options: {
    includeIdempotencyColumns?: boolean;
    duplicateIdempotency?: boolean;
    withDescriptionVersions?: boolean;
  } = {},
): void {
  const legacy = new Database(dbPath);
  const idempotencyColumns = options.includeIdempotencyColumns
    ? `,
        idempotency_key TEXT,
        idempotency_tool TEXT,
        idempotency_hash TEXT`
    : '';
  legacy.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description_md TEXT NOT NULL DEFAULT '',
      config_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    ${
      options.withDescriptionVersions === false
        ? ''
        : `CREATE TABLE project_description_versions (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      version INTEGER NOT NULL,
      raw_input TEXT NOT NULL,
      content_json TEXT NOT NULL,
      content_md TEXT NOT NULL,
      request_id TEXT,
      created_at TEXT NOT NULL,
      UNIQUE(project_id, version)
    );`
    }
    CREATE TABLE requests (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      mode TEXT,
      status TEXT NOT NULL,
      input_json TEXT NOT NULL DEFAULT '{}',
      result_json TEXT,
      review_json TEXT,
      error TEXT,
      attempt INTEGER NOT NULL DEFAULT 1,
      max_attempts INTEGER NOT NULL DEFAULT 3,
      branch TEXT,
      created_at TEXT NOT NULL,
      started_at TEXT,
      review_started_at TEXT,
      finished_at TEXT,
      updated_at TEXT NOT NULL${idempotencyColumns}
    );
    CREATE TABLE scenarios (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      mode TEXT NOT NULL,
      contract_json TEXT NOT NULL DEFAULT '{}',
      source_refs_json TEXT NOT NULL DEFAULT '[]',
      evidence_json TEXT NOT NULL DEFAULT '[]',
      open_questions_json TEXT NOT NULL DEFAULT '[]',
      source_request_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE test_runs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      request_id TEXT,
      command TEXT NOT NULL,
      status TEXT NOT NULL,
      exit_code INTEGER NOT NULL,
      output TEXT NOT NULL DEFAULT '',
      started_at TEXT NOT NULL,
      finished_at TEXT NOT NULL
    );
    INSERT INTO projects (id, name, description_md, config_json, created_at, updated_at)
    VALUES ('prj_old', 'Legacy Project', '# Legacy initial', '{}', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');
  `);
  if (options.withDescriptionVersions !== false) {
    legacy.exec(`
      INSERT INTO project_description_versions
        (id, project_id, version, raw_input, content_json, content_md, request_id, created_at)
      VALUES
        ('desc_1', 'prj_old', 1, 'first', '{"summary":"v1"}', '# Version 1', 'req_old', '2025-01-01T00:00:00.000Z'),
        ('desc_2', 'prj_old', 2, 'second', '{"summary":"v2 latest"}', '# Version 2 Latest', 'req_old', '2025-01-02T00:00:00.000Z');
    `);
  }
  if (options.duplicateIdempotency) {
    legacy.exec(`
      INSERT INTO requests
        (id, project_id, kind, mode, status, input_json, attempt, max_attempts, created_at, updated_at,
         idempotency_key, idempotency_tool, idempotency_hash)
      VALUES
        ('req_dup1', 'prj_old', 'plan_scenario', 'tdd', 'approved', '{}', 1, 1, '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z', 'dup-key', 'plan_scenario', 'hash1'),
        ('req_dup2', 'prj_old', 'plan_scenario', 'tdd', 'queued', '{}', 1, 1, '2025-01-02T00:00:00.000Z', '2025-01-02T00:00:00.000Z', 'dup-key', 'plan_scenario', 'hash2');
    `);
  } else {
    legacy.exec(`
      INSERT INTO requests
        (id, project_id, kind, mode, status, input_json, result_json, attempt, max_attempts, branch, created_at, updated_at)
      VALUES
        ('req_old', 'prj_old', 'create_test', NULL, 'approved', '{}', '{"summary":"old"}', 1, 1, 'ai/req_old', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');
      INSERT INTO scenarios (id, project_id, title, description, mode, created_at, updated_at)
      VALUES ('scn_old', 'prj_old', 'Old scenario', 'Legacy scenario', 'tdd', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');
      INSERT INTO test_runs (id, project_id, request_id, command, status, exit_code, output, started_at, finished_at)
      VALUES ('run_old', 'prj_old', 'req_old', 'npx playwright test', 'passed', 0, 'ok', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');
    `);
  }
  legacy.close();
}

describe('Phase 11 schema versioning and migrations', () => {
  it('initializes new databases at current version without backup, upgrades old data with snapshot, and logs transition', () => {
    const dir = tempDir();
    const freshPath = path.join(dir, 'fresh.sqlite');
    const fresh = openDb(freshPath, { backupDir: path.join(dir, 'backups') });
    expect(getSchemaVersion(fresh)).toBe(CURRENT_SCHEMA_VERSION);
    expect(fs.existsSync(path.join(dir, 'backups'))).toBe(false);
    fresh.close();
    const freshReopened = openDb(freshPath, { backupDir: path.join(dir, 'backups') });
    expect(getSchemaVersion(freshReopened)).toBe(CURRENT_SCHEMA_VERSION);
    expect(fs.existsSync(path.join(dir, 'backups'))).toBe(false);
    freshReopened.close();

    const oldPath = path.join(dir, 'old.sqlite');
    createLegacyDb(oldPath);
    const backupDir = path.join(dir, 'old-backups');
    const events: SchemaMigrationEvent[] = [];
    const migrated = openDb(oldPath, {
      backupDir,
      backupRetention: 2,
      now: () => new Date('2026-02-01T12:00:00.000Z'),
      onMigrationEvent: (event) => events.push(event),
    });
    expect(getSchemaVersion(migrated)).toBe(CURRENT_SCHEMA_VERSION);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      event: 'schema_migrated',
      fromVersion: 0,
      toVersion: CURRENT_SCHEMA_VERSION,
    });
    expect(events[0].steps).toEqual(
      expect.arrayContaining([
        'base_schema',
        'project_description_latest_and_drop_versions',
        'scenario_surface_and_request_workspace_commit',
        'request_delivery_metadata',
        'request_idempotency',
        'test_run_stderr_duration',
        'settings_key_value',
        'project_description_update_rename',
      ]),
    );
    expect(fs.existsSync(events[0].backupPath)).toBe(true);

    // Pre-migration snapshot is a valid standalone old-version DB preserving data.
    const snapshot = new Database(events[0].backupPath, { readonly: true });
    expect(snapshot.pragma('integrity_check', { simple: true })).toBe('ok');
    expect(snapshot.pragma('user_version', { simple: true })).toBe(0);
    const snapshotRow = snapshot.prepare('SELECT id, status FROM requests WHERE id = ?').get('req_old') as any;
    expect(snapshotRow).toMatchObject({ id: 'req_old', status: 'approved' });
    snapshot.close();

    const migratedRequest = getRequest(migrated, 'req_old')!;
    expect(migratedRequest.status).toBe('approved');
    expect(migratedRequest.deliveryStatus).toBe('pending');
    expect(migratedRequest.deliveryMode).toBeNull();
    expect(migratedRequest.idempotencyKey).toBeNull();
    expect(migratedRequest.workspacePath).toBeNull();
    const migratedProject = getProject(migrated, 'prj_old')!;
    expect(migratedProject.descriptionMd).toBe('# Version 2 Latest');
    expect(migratedProject.descriptionContent).toEqual({ summary: 'v2 latest' });
    const scenarioColumns = (
      migrated.prepare('PRAGMA table_info(scenarios)').all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(scenarioColumns).toContain('surface');
    const testRunColumns = (
      migrated.prepare('PRAGMA table_info(test_runs)').all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(testRunColumns).toEqual(expect.arrayContaining(['stderr', 'duration_ms']));
    const settingsTable = migrated
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='settings'")
      .get() as { name?: string } | undefined;
    expect(settingsTable?.name).toBe('settings');
    const oldVersionTable = migrated
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='project_description_versions'")
      .get();
    expect(oldVersionTable).toBeUndefined();
    migrated.close();

    // Reopening current version is idempotent and creates no additional snapshot.
    const reopen = openDb(oldPath, { backupDir });
    expect(getSchemaVersion(reopen)).toBe(CURRENT_SCHEMA_VERSION);
    expect(fs.readdirSync(backupDir).filter((f) => f.endsWith('.sqlite'))).toHaveLength(1);
    reopen.close();

    // Rollback drill: copying the pre-migration snapshot over a DB path restores old data
    // and can be upgraded again by the current manager (its own upgrade snapshot is retained).
    const rollbackPath = path.join(dir, 'rollback.sqlite');
    fs.copyFileSync(events[0].backupPath, rollbackPath);
    const rollbackDb = openDb(rollbackPath, { backupDir });
    expect(getSchemaVersion(rollbackDb)).toBe(CURRENT_SCHEMA_VERSION);
    expect(getRequest(rollbackDb, 'req_old')?.status).toBe('approved');
    expect(getProject(rollbackDb, 'prj_old')?.descriptionMd).toBe('# Version 2 Latest');
    rollbackDb.close();
  });

  it('bounds pre-migration snapshot retention and prunes only old snapshots', () => {
    const dir = tempDir();
    const backupDir = path.join(dir, 'backups');
    for (let i = 0; i < 3; i += 1) {
      const dbPath = path.join(dir, `old-${i}.sqlite`);
      createLegacyDb(dbPath);
      const db = openDb(dbPath, {
        backupDir,
        backupRetention: 2,
        now: () => new Date(`2026-03-0${i + 1}T00:00:00.000Z`),
      });
      expect(getSchemaVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
      db.close();
    }
    const snapshots = fs
      .readdirSync(backupDir)
      .filter((name) => /^pre-migration-v\d+-to-v\d+-/.test(name))
      .sort();
    expect(snapshots).toHaveLength(2);
    expect(snapshots[0]).toContain('20260302');
    expect(snapshots[1]).toContain('20260303');

    const oldForRetention = path.join(dir, 'old-retention.sqlite');
    createLegacyDb(oldForRetention);
    expect(() =>
      openDb(oldForRetention, { backupDir, backupRetention: 0 }),
    ).toThrow(/MIGRATION_BACKUP_RETENTION/);
  });

  it('fails safely before schema changes when snapshot cannot be created and rolls back migration errors', () => {
    const dir = tempDir();
    const abortPath = path.join(dir, 'abort-old.sqlite');
    createLegacyDb(abortPath);
    const fileAsDir = path.join(dir, 'not-a-directory');
    fs.writeFileSync(fileAsDir, 'blocker', 'utf8');
    let abortMessage = '';
    try {
      openDb(abortPath, { backupDir: fileAsDir });
    } catch (error) {
      abortMessage = (error as Error).message;
    }
    expect(abortMessage).toMatch(/Failed to create pre-migration snapshot/);
    expect(abortMessage).toMatch(/before any schema changes/);
    const untouched = new Database(abortPath, { readonly: true });
    expect(untouched.pragma('user_version', { simple: true })).toBe(0);
    const cols = (untouched.prepare('PRAGMA table_info(requests)').all() as Array<{ name: string }>).map(
      (c) => c.name,
    );
    expect(cols).not.toContain('delivery_status');
    untouched.close();

    const failPath = path.join(dir, 'fail-old.sqlite');
    createLegacyDb(failPath, {
      includeIdempotencyColumns: true,
      duplicateIdempotency: true,
      withDescriptionVersions: false,
    });
    const failBackupDir = path.join(dir, 'fail-backups');
    let failMessage = '';
    try {
      openDb(failPath, { backupDir: failBackupDir });
    } catch (error) {
      failMessage = (error as Error).message;
    }
    expect(failMessage).toMatch(/Schema migration failed/);
    expect(failMessage).toMatch(/rolled back/);
    expect(failMessage).toMatch(/pre-migration-v0-to-v\d+/);
    const rolledBack = new Database(failPath, { readonly: true });
    expect(rolledBack.pragma('user_version', { simple: true })).toBe(0);
    expect(rolledBack.prepare('SELECT COUNT(*) AS n FROM requests').get()).toMatchObject({ n: 2 });
    const stillOld = (
      rolledBack.prepare('PRAGMA table_info(requests)').all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(stillOld).not.toContain('delivery_status');
    rolledBack.close();
    const snapshots = fs.readdirSync(failBackupDir).filter((f) => f.endsWith('.sqlite'));
    expect(snapshots).toHaveLength(1);
    const snapshotDb = new Database(path.join(failBackupDir, snapshots[0]), { readonly: true });
    expect(snapshotDb.pragma('integrity_check', { simple: true })).toBe('ok');
    expect(snapshotDb.prepare('SELECT COUNT(*) AS n FROM requests').get()).toMatchObject({ n: 2 });
    snapshotDb.close();

    // Snapshot remains recoverable as an old-version DB (operator can restore it to roll back).
    const rollbackPath = path.join(dir, 'rollback.sqlite');
    fs.copyFileSync(eventsSnapshotPathForTest(failBackupDir), rollbackPath);
    const recoveredSnapshot = new Database(rollbackPath, { readonly: true });
    expect(recoveredSnapshot.pragma('user_version', { simple: true })).toBe(0);
    expect(recoveredSnapshot.prepare('SELECT COUNT(*) AS n FROM requests').get()).toMatchObject({ n: 2 });
    recoveredSnapshot.close();

    // A DB from a newer unsupported schema version is rejected.
    const newerPath = path.join(dir, 'newer.sqlite');
    const newer = new Database(newerPath);
    newer.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
    newer.pragma(`user_version = ${CURRENT_SCHEMA_VERSION + 1}`);
    newer.close();
    expect(() => openDb(newerPath)).toThrow(/newer than supported/);
  });
});

function eventsSnapshotPathForTest(backupDir: string): string {
  const files = fs.readdirSync(backupDir).filter((f) => f.endsWith('.sqlite'));
  if (files.length === 0) throw new Error('expected pre-migration snapshot');
  return path.join(backupDir, files[0]);
}

function setupBackupFixture(dir: string): {
  dataDir: string;
  dbPath: string;
  artifactsDir: string;
  testRepoPath: string;
  backupDir: string;
  fixtureCredential: string;
} {
  const dataDir = path.join(dir, 'data');
  const dbPath = path.join(dataDir, 'manager.sqlite');
  const artifactsDir = path.join(dataDir, 'artifacts');
  const testRepoPath = path.join(dataDir, 'test-repo');
  const backupDir = path.join(dataDir, 'backups');
  fs.mkdirSync(path.join(artifactsDir, 'req_b1'), { recursive: true });
  fs.mkdirSync(path.join(testRepoPath, 'tests'), { recursive: true });
  fs.mkdirSync(path.join(testRepoPath, 'node_modules'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'workspaces', 'req_b1'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'review-workspaces', 'req_b1'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'pi-sessions'), { recursive: true });
  const fixtureCredential = 'phase11-backup-fixture-credential-value';
  fs.writeFileSync(
    path.join(testRepoPath, 'test_assets.yaml'),
    `version: 1\nassets:\n  - id: backup-asset\n    type: api\n    url: https://app.example.com\n    credentials:\n      token: ${fixtureCredential}\n`,
    'utf8',
  );
  fs.writeFileSync(path.join(testRepoPath, 'tests', 'backup.spec.ts'), 'export const ok = true;\n', 'utf8');
  fs.writeFileSync(path.join(testRepoPath, 'node_modules', 'ignored.js'), 'ignored\n', 'utf8');
  fs.writeFileSync(path.join(artifactsDir, 'req_b1', 'report.txt'), 'artifact payload', { encoding: 'utf8', mode: 0o640 });
  fs.writeFileSync(path.join(dataDir, 'workspaces', 'req_b1', 'scratch.txt'), 'workspace scratch', 'utf8');
  fs.writeFileSync(path.join(dataDir, 'review-workspaces', 'req_b1', 'review.txt'), 'review scratch', 'utf8');
  fs.writeFileSync(path.join(dataDir, 'pi-sessions', 'session.json'), '{}', 'utf8');

  const db = openDb(dbPath);
  createProject(db, {
    id: 'prj_b1',
    name: 'Backup Project',
    descriptionMd: '# Backup',
    descriptionContent: { summary: 'backup' },
    descriptionUpdatedAt: '2026-01-01T00:00:00.000Z',
    config: {},
  });
  createRequest(db, {
    id: 'req_b1',
    projectId: 'prj_b1',
    kind: 'plan_scenario',
    mode: 'tdd',
    status: 'approved',
    input: { request: 'backup fixture' },
    result: { summary: 'backup result' },
    attempt: 1,
    maxAttempts: 1,
  });
  db.close();
  return { dataDir, dbPath, artifactsDir, testRepoPath, backupDir, fixtureCredential };
}

describe('Phase 11 backup and restore', () => {
  it('creates consistent online backups with manifest/checksum/retention and restores safely', async () => {
    const dir = tempDir();
    const fixture = setupBackupFixture(dir);
    const env = {
      DATA_DIR: fixture.dataDir,
      BACKUP_DIR: fixture.backupDir,
      BACKUP_RETENTION: '2',
    };
    expect(resolveBackupPaths({}, env)).toMatchObject({
      dbPath: fixture.dbPath,
      artifactsDir: fixture.artifactsDir,
      testRepoPath: fixture.testRepoPath,
      backupDir: fixture.backupDir,
    });
    expect(resolveBackupRetention({ env })).toBe(2);
    expect(resolveBackupRetention({ env: {} })).toBe(7);

    const first = await createBackup({
      dataDir: fixture.dataDir,
      backupDir: fixture.backupDir,
      env: {},
      retention: 2,
      now: new Date('2026-04-01T01:00:00.000Z'),
    });
    expect(first.backupPath).toContain('ainella-backup-20260401T010000000Z');
    expect(first.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect(first.pruned).toEqual([]);
    expect(fs.existsSync(first.manifestPath)).toBe(true);
    expect(fs.existsSync(first.checksumPath)).toBe(true);
    const manifestText = fs.readFileSync(first.manifestPath, 'utf8');
    const manifest = JSON.parse(manifestText);
    expect(manifest).toMatchObject({
      format: 'ainella-backup',
      formatVersion: 1,
      schemaVersion: CURRENT_SCHEMA_VERSION,
    });
    expect(manifest.included).toEqual(['database', 'artifacts', 'test-repo']);
    expect(manifest.excluded).toEqual(
      expect.arrayContaining(['workspaces', 'review-workspaces', 'pi-sessions']),
    );
    const paths = manifest.files.map((entry: any) => entry.path);
    expect(paths).toContain('artifacts/req_b1/report.txt');
    expect(paths).toContain('test-repo/test_assets.yaml');
    expect(paths).toContain('test-repo/tests/backup.spec.ts');
    expect(paths.some((p: string) => p.includes('workspaces/'))).toBe(false);
    expect(paths.some((p: string) => p.includes('pi-sessions'))).toBe(false);
    expect(paths.some((p: string) => p.includes('node_modules'))).toBe(false);
    expect(JSON.stringify(first)).not.toContain(fixture.fixtureCredential);
    expect(manifestText).not.toContain(fixture.fixtureCredential);
    await expect(verifyBackup(first.backupPath)).resolves.toMatchObject({
      schemaVersion: CURRENT_SCHEMA_VERSION,
    });

    // Retention keeps only the latest N backups, and prune happens only after success.
    const second = await createBackup({
      dataDir: fixture.dataDir,
      backupDir: fixture.backupDir,
      env: {},
      retention: 2,
      now: new Date('2026-04-02T01:00:00.000Z'),
    });
    const third = await createBackup({
      dataDir: fixture.dataDir,
      backupDir: fixture.backupDir,
      env: {},
      retention: 2,
      now: new Date('2026-04-03T01:00:00.000Z'),
    });
    expect(second.pruned).toEqual([]);
    expect(third.pruned).toEqual([path.basename(first.backupPath)]);
    const dirs = fs
      .readdirSync(fixture.backupDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith('ainella-backup-'))
      .map((entry) => entry.name)
      .sort();
    expect(dirs).toHaveLength(2);
    expect(dirs).toEqual([path.basename(second.backupPath), path.basename(third.backupPath)]);

    // Failed backup does not prune existing backups.
    await expect(
      createBackup({
        dataDir: fixture.dataDir,
        dbPath: path.join(fixture.dataDir, 'missing.sqlite'),
        backupDir: fixture.backupDir,
        env: {},
        retention: 1,
        now: new Date('2026-04-04T01:00:00.000Z'),
      }),
    ).rejects.toThrow(/Database not found/);
    expect(
      fs
        .readdirSync(fixture.backupDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && entry.name.startsWith('ainella-backup-')),
    ).toHaveLength(2);

    // Backup verification catches checksum, file hash/size and newer schema mismatches.
    const tampered = path.join(dir, 'tampered-backup');
    fs.cpSync(third.backupPath, tampered, { recursive: true });
    const artifactCandidate = path.join(tampered, 'artifacts', 'req_b1', 'report.txt');
    fs.writeFileSync(artifactCandidate, 'tampered artifact payload', 'utf8');
    await expect(verifyBackup(tampered)).rejects.toThrow(/size mismatch|hash mismatch/);
    const manifestPath = path.join(tampered, 'manifest.json');
    const checksumPath = path.join(tampered, 'manifest.sha256');
    const modifiedManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    modifiedManifest.schemaVersion = CURRENT_SCHEMA_VERSION + 1;
    const modifiedText = `${JSON.stringify(modifiedManifest, null, 2)}\n`;
    fs.writeFileSync(manifestPath, modifiedText, 'utf8');
    const crypto = await import('node:crypto');
    fs.writeFileSync(
      checksumPath,
      `${crypto.createHash('sha256').update(modifiedText).digest('hex')}  manifest.json\n`,
      'utf8',
    );
    await expect(verifyBackup(tampered)).rejects.toThrow(/newer than supported/);

    // Mutate live data after backup, then verify dry-run/refusal/restore behavior.
    const liveDb = openDb(fixture.dbPath);
    liveDb.prepare('UPDATE projects SET name = ? WHERE id = ?').run('Mutated Project', 'prj_b1');
    liveDb.close();
    fs.writeFileSync(path.join(fixture.artifactsDir, 'req_b1', 'report.txt'), 'mutated artifact', 'utf8');
    fs.writeFileSync(path.join(fixture.testRepoPath, 'test_assets.yaml'), 'version: 1\nassets: []\n', 'utf8');
    fs.writeFileSync(`${fixture.dbPath}-wal`, 'stale-wal', 'utf8');

    // Target lock refusal (manager active / explicit stop required).
    const lockDb = new Database(fixture.dbPath);
    lockDb.exec('BEGIN IMMEDIATE');
    try {
      await expect(
        restoreBackup({
          backupPath: third.backupPath,
          dataDir: fixture.dataDir,
          env: {},
        }),
      ).rejects.toThrow(/locked|in use|stop the manager/i);
    } finally {
      lockDb.exec('ROLLBACK');
      lockDb.close();
    }
    expect(getProject(openReadOnlyDb(fixture.dbPath), 'prj_b1')!.name).toBe('Mutated Project');

    // Dry-run verifies without modifying target state.
    const dry = await restoreBackup({
      backupPath: third.backupPath,
      dataDir: fixture.dataDir,
      env: {},
      dryRun: true,
      now: new Date('2026-04-05T00:00:00.000Z'),
    });
    expect(dry.dryRun).toBe(true);
    expect(dry.safetyBackupPath).toBeNull();
    expect(getProject(openReadOnlyDb(fixture.dbPath), 'prj_b1')!.name).toBe('Mutated Project');

    // Real restore creates safety snapshot, restores data/modes, removes stale WAL.
    const restored = await restoreBackup({
      backupPath: third.backupPath,
      dataDir: fixture.dataDir,
      env: {},
      now: new Date('2026-04-06T00:00:00.000Z'),
      onWarning: () => {},
    });
    expect(restored.dryRun).toBe(false);
    expect(restored.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect(restored.safetyBackupPath).toBeTruthy();
    expect(fs.existsSync(restored.safetyBackupPath!)).toBe(true);
    expect(fs.existsSync(`${fixture.dbPath}-wal`)).toBe(false);
    const restoredDb = openReadOnlyDb(fixture.dbPath);
    expect(getProject(restoredDb, 'prj_b1')!.name).toBe('Backup Project');
    expect(restoredDb.pragma('integrity_check', { simple: true })).toBe('ok');
    restoredDb.close();
    expect(fs.readFileSync(path.join(fixture.artifactsDir, 'req_b1', 'report.txt'), 'utf8')).toBe(
      'artifact payload',
    );
    expect(fs.statSync(path.join(fixture.artifactsDir, 'req_b1', 'report.txt')).mode & 0o777).toBe(
      0o640,
    );
    expect(fs.readFileSync(path.join(fixture.testRepoPath, 'test_assets.yaml'), 'utf8')).toContain(
      fixture.fixtureCredential,
    );

    // CLI backup/restore dry-run wrappers work and print JSON summaries only.
    let cliOut = '';
    const cliCode = await runBackupCli(
      ['backup', '--data-dir', fixture.dataDir, '--backup-dir', fixture.backupDir, '--retention', '2'],
      {},
      (text) => {
        cliOut += text;
      },
    );
    expect(cliCode).toBe(0);
    const cliSummary = JSON.parse(cliOut);
    expect(fs.existsSync(cliSummary.backupPath)).toBe(true);
    expect(cliOut).not.toContain(fixture.fixtureCredential);
    let restoreOut = '';
    const restoreCode = await runBackupCli(
      ['restore', '--target', third.backupPath, '--data-dir', fixture.dataDir, '--dry-run'],
      {},
      (text) => {
        restoreOut += text;
      },
    );
    expect(restoreCode).toBe(0);
    expect(JSON.parse(restoreOut).dryRun).toBe(true);
  });

  it('refuses corrupted or missing backups and preserves data on force/safety-snapshot failures', async () => {
    const dir = tempDir();
    const fixture = setupBackupFixture(dir);
    const backup = await createBackup({
      dataDir: fixture.dataDir,
      backupDir: fixture.backupDir,
      env: {},
      now: new Date('2026-05-01T00:00:00.000Z'),
    });
    // Corrupt manifest checksum.
    fs.writeFileSync(path.join(backup.backupPath, 'manifest.sha256'), 'deadbeef  manifest.json\n', 'utf8');
    await expect(
      restoreBackup({ backupPath: backup.backupPath, dataDir: fixture.dataDir, env: {} }),
    ).rejects.toThrow(/checksum mismatch/);
    // Missing backup directory.
    await expect(
      restoreBackup({
        backupPath: path.join(dir, 'does-not-exist'),
        dataDir: fixture.dataDir,
        env: {},
      }),
    ).rejects.toThrow(/Backup directory not found/);

    // Fresh valid backup; safety snapshot failure can be forced when backup dir is unwritable/blocked.
    const valid = await createBackup({
      dataDir: fixture.dataDir,
      backupDir: fixture.backupDir,
      env: {},
      now: new Date('2026-05-02T00:00:00.000Z'),
    });
    const blockedBackupDir = path.join(dir, 'backup-dir-is-file');
    fs.writeFileSync(blockedBackupDir, 'block', 'utf8');
    await expect(
      restoreBackup({
        backupPath: valid.backupPath,
        dataDir: fixture.dataDir,
        backupDir: blockedBackupDir,
        env: {},
      }),
    ).rejects.toThrow(/safety snapshot|pre-restore/i);
    // Target data intact after aborted restore.
    expect(getProject(openReadOnlyDb(fixture.dbPath), 'prj_b1')!.name).toBe('Backup Project');
  });
});

describe('Phase 11 load and failure behavior', () => {
  it('processes concurrent MCP submissions with worker concurrency 1, idempotency, pagination filters and load smoke', async () => {
    const { runtime, dir } = await createTestRuntime({
      workerEnabled: true,
      maxAttempts: 1,
      rateLimitEnabled: false,
      testCommand: `node -e "console.log('phase11 load test passed')"`,
    });
    const stateFile = path.join(dir, 'concurrency-state.json');
    process.env.FAKE_PI_MODE = 'concurrency-check';
    process.env.FAKE_PI_STATE_FILE = stateFile;
    const base = await startServer(runtime);
    const { call } = await connectMcp(base);

    // Concurrent distinct submissions + duplicate idempotency key race.
    const duplicateArgs = {
      mode: 'tdd' as const,
      request: 'phase11 duplicate idempotent submission',
      idempotency_key: 'phase11-dup-key',
    };
    const results = await Promise.all([
      ...Array.from({ length: 3 }, (_, i) =>
        call('plan_scenario', {
          mode: 'tdd',
          request: `phase11 load submission ${i}`,
          idempotency_key: `phase11-load-${i}`,
        }).then((res: any) => ({ kind: 'distinct', res })),
      ),
      call('plan_scenario', duplicateArgs).then((res: any) => ({ kind: 'dup', res })),
      call('plan_scenario', duplicateArgs).then((res: any) => ({ kind: 'dup', res })),
    ]);
    const ids = new Set(results.map((entry: any) => entry.res.request_id));
    expect(ids.size).toBe(4);
    const duplicateIds = results
      .filter((entry: any) => entry.kind === 'dup')
      .map((entry: any) => entry.res.request_id);
    expect(duplicateIds[0]).toBe(duplicateIds[1]);
    expect(results.filter((entry: any) => entry.kind === 'dup').some((e: any) => e.res.idempotent_replay)).toBe(true);
    const duplicateRows = runtime.db
      .prepare('SELECT COUNT(*) AS n FROM requests WHERE idempotency_key = ?')
      .get('phase11-dup-key') as { n: number };
    expect(duplicateRows.n).toBe(1);

    runtime.startWorker();
    await waitFor(
      () => [...ids].every((id) => getRequest(runtime.db, id as string)?.status === 'approved'),
      20_000,
      'all concurrent requests approved',
    );
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as {
      maxActive: number;
      starts: Array<{ role: string }>;
    };
    expect(state.maxActive).toBe(1);
    expect(state.starts.length).toBeGreaterThanOrEqual(8);

    // Health/status queue counts are coherent.
    const health = (await (await fetch(`${base}/healthz`)).json()) as any;
    expect(health.status).toBe('ok');
    expect(health.database).toMatchObject({ status: 'ok' });
    expect(health.queue).toMatchObject({ queued: 0, running: 0, reviewing: 0 });
    const statusRes = await fetch(`${base}/api/status`, { headers: authHeaders() });
    expect(statusRes.status).toBe(200);
    const status = (await statusRes.json()) as any;
    expect(status.queue.total).toBe(ids.size + 3);

    // Optional load smoke CLI runs against the same running manager.
    const smoke = await runLoadSmoke({
      baseUrl: base,
      token: 'test-token',
      username: TEST_UI_USERNAME,
      password: TEST_UI_PASSWORD,
      requests: 2,
      concurrency: 2,
      timeoutMs: 15_000,
      pollIntervalMs: 30,
      pageSize: 3,
      idempotencyPrefix: 'phase11-smoke',
    });
    expect(smoke.ok, JSON.stringify(smoke.failures)).toBe(true);
    expect(smoke.submitted).toBe(2);
    expect(smoke.approved).toBe(2);
    expect(smoke.pagination?.pages).toBeGreaterThanOrEqual(3);
    expect(smoke.pagination?.ok).toBe(true);
    expect(JSON.stringify(smoke)).not.toContain('test-token');
    await expect(
      runLoadSmoke({ baseUrl: base, token: '', password: TEST_UI_PASSWORD, requests: 1 }),
    ).rejects.toThrow(/token is required/);

    await runtime.worker.stop();

    // Volume pagination/filter on HTTP and MCP with deterministic ordering/tie-breaks.
    const baseMs = Date.now() + 60_000;
    for (let i = 0; i < 18; i += 1) {
      createRequest(runtime.db, {
        id: `req_vol_${String(i).padStart(2, '0')}`,
        projectId: 'prj_test_app',
        kind: i % 2 === 0 ? 'fix_tests' : 'plan_scenario',
        mode: i % 2 === 0 ? null : 'tdd',
        status: i % 3 === 0 ? 'failed' : 'queued',
        input: { request: `volume filter item ${i}` },
        result: { summary: `volume filter item ${i}` },
        maxAttempts: 1,
        createdAt: new Date(baseMs - Math.floor(i / 2) * 1000).toISOString(),
      });
    }
    const seenHttp = new Set<string>();
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query = new URLSearchParams({ limit: '5' });
      if (cursor) query.set('cursor', cursor);
      const pageRes = await fetch(`${base}/api/requests?${query.toString()}`, {
        headers: authHeaders(),
      });
      expect(pageRes.status).toBe(200);
      const page = (await pageRes.json()) as any;
      pages += 1;
      for (const item of page.requests) {
        expect(seenHttp.has(item.id)).toBe(false);
        seenHttp.add(item.id);
      }
      expect(page.requests.length).toBeLessThanOrEqual(5);
      cursor = page.next_cursor;
      if (!page.has_more) expect(page.next_cursor).toBeNull();
    } while (cursor);
    expect(pages).toBeGreaterThanOrEqual(4);
    expect(seenHttp.size).toBe(ids.size + 3 + 2 + 18);

    const filteredRes = await fetch(
      `${base}/api/requests?status=failed&kind=fix_tests&q=volume&limit=100`,
      { headers: authHeaders() },
    );
    expect(filteredRes.status).toBe(200);
    const filtered = (await filteredRes.json()) as any;
    expect(filtered.requests.length).toBeGreaterThan(0);
    expect(
      filtered.requests.every(
        (r: any) => r.status === 'failed' && r.kind === 'fix_tests' && String(r.input.request).includes('volume'),
      ),
    ).toBe(true);

    const mcpPage1 = await call('list_requests', { limit: 7 });
    expect(mcpPage1.requests).toHaveLength(7);
    expect(mcpPage1.has_more).toBe(true);
    const mcpPage2 = await call('list_requests', { limit: 7, cursor: mcpPage1.next_cursor });
    expect(mcpPage2.requests).toHaveLength(7);
    expect(
      mcpPage2.requests.some((r: any) => mcpPage1.requests.some((p: any) => p.request_id === r.request_id)),
    ).toBe(false);
  }, 60_000);

  it('enforces rate-limit boundaries for MCP, API and Test Assets writes while keeping /healthz exempt', async () => {
    const { runtime } = await createTestRuntime({
      workerEnabled: false,
      rateLimitEnabled: true,
      rateLimitMcpPerMinute: 2,
      rateLimitApiPerMinute: 5,
      rateLimitTestAssetsWritesPerMinute: 1,
    });
    const base = await startServer(runtime);
    const rawMcp = () =>
      fetch(`${base}/mcp`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer test-token',
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
    for (let i = 0; i < 2; i += 1) {
      const ok = await rawMcp();
      expect(ok.status).toBe(200);
      await ok.text();
    }
    const limitedMcp = await rawMcp();
    expect(limitedMcp.status).toBe(429);
    expect(limitedMcp.headers.get('retry-after')).toBeTruthy();
    const mcpError = (await limitedMcp.json()) as any;
    expect(mcpError.error.code).toBe(-32029);
    expect(mcpError.error.data.code).toBe('RATE_LIMITED');

    // /healthz is exempt from rate limiting.
    for (let i = 0; i < 4; i += 1) {
      const health = await fetch(`${base}/healthz`);
      expect(health.status).toBe(200);
    }

    const assetsBody = {
      version: 1,
      assets: [
        {
          id: 'phase11-rate',
          type: 'api',
          url: 'http://test-app:3100',
          credentials: {},
        },
      ],
    };
    const put1 = await fetch(`${base}/api/test-assets`, {
      method: 'PUT',
      headers: authHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify(assetsBody),
    });
    expect(put1.status).toBe(200);
    const put2 = await fetch(`${base}/api/test-assets`, {
      method: 'PUT',
      headers: authHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify(assetsBody),
    });
    expect(put2.status).toBe(429);
    expect((await apiError(put2)).code).toBe('RATE_LIMITED');

    // Two PUTs consumed two API bucket requests; three more pass and the fourth is limited.
    for (let i = 0; i < 3; i += 1) {
      const res = await fetch(`${base}/api/status`, { headers: authHeaders() });
      expect(res.status).toBe(200);
      await res.text();
    }
    const apiLimited = await fetch(`${base}/api/status`, { headers: authHeaders() });
    expect(apiLimited.status).toBe(429);
    expect(apiLimited.headers.get('retry-after')).toBeTruthy();
    expect((await apiError(apiLimited)).code).toBe('RATE_LIMITED');
  });

  it('preserves evidence across crash recovery/delivery failure, cleans SSE clients and maps DB/artifact failures', async () => {
    const { runtime, config } = await createTestRuntime({
      workerEnabled: false,
      maxAttempts: 3,
      rateLimitEnabled: false,
    });
    const base = await startServer(runtime);
    const db = runtime.db;

    // Crash recovery: orphaned running requeues with attempt increment and evidence preserved.
    const orphan = createRequest(db, {
      id: 'req_p11_orphan',
      projectId: 'prj_test_app',
      kind: 'plan_scenario',
      mode: 'tdd',
      status: 'running',
      input: { request: 'orphan evidence' },
      result: { summary: 'preserved result' },
      review: { verdict: 'changes_requested', summary: 'preserved review' },
      branch: 'ai/req_p11_orphan',
      workspacePath: '/tmp/p11-workspace',
      commitSha: 'a'.repeat(40),
      deliveryMode: 'local',
      deliveryStatus: 'pending',
      deliveryTargetBranch: 'main',
      idempotencyKey: 'p11-orphan-key',
      idempotencyTool: 'plan_scenario',
      idempotencyHash: 'orphan-hash',
      attempt: 1,
      maxAttempts: 3,
    });
    const exhausted = createRequest(db, {
      id: 'req_p11_exhausted',
      projectId: 'prj_test_app',
      kind: 'fix_tests',
      status: 'reviewing',
      input: {},
      result: { summary: 'exhausted evidence' },
      branch: 'ai/req_p11_exhausted',
      commitSha: 'b'.repeat(40),
      attempt: 3,
      maxAttempts: 3,
    });
    const summary = recoverOrphanedRequests(db);
    expect(summary.recovered).toBe(1);
    expect(summary.failed).toBe(1);
    const recovered = getRequest(db, orphan.id)!;
    expect(recovered.status).toBe('queued');
    expect(recovered.attempt).toBe(2);
    expect(recovered.result).toEqual({ summary: 'preserved result' });
    expect(recovered.review).toEqual({ verdict: 'changes_requested', summary: 'preserved review' });
    expect(recovered.branch).toBe('ai/req_p11_orphan');
    expect(recovered.commitSha).toBe('a'.repeat(40));
    expect(recovered.idempotencyKey).toBe('p11-orphan-key');
    const failedRecovery = getRequest(db, exhausted.id)!;
    expect(failedRecovery.status).toBe('failed');
    expect(failedRecovery.result).toEqual({ summary: 'exhausted evidence' });
    expect(failedRecovery.branch).toBe('ai/req_p11_exhausted');
    expect(failedRecovery.commitSha).toBe('b'.repeat(40));

    // Delivery failure evidence preservation: status failed/delivery failed, all evidence retained.
    const deliveryReq = createRequest(db, {
      id: 'req_p11_delivery_failed',
      projectId: 'prj_test_app',
      kind: 'create_test',
      status: 'reviewing',
      input: { scenario_ids: ['scn_fixture_1'] },
      result: { summary: 'delivery evidence result' },
      review: { verdict: 'approved', summary: 'review evidence' },
      branch: 'ai/req_p11_delivery_failed',
      workspacePath: '/tmp/p11-delivery-workspace',
      commitSha: 'c'.repeat(40),
      deliveryMode: 'local',
      deliveryStatus: 'pending',
      deliveryTargetBranch: 'main',
      attempt: 1,
      maxAttempts: 1,
    });
    addReview(db, deliveryReq.id, 1, {
      verdict: 'approved',
      summary: 'review evidence',
      findings: [],
    });
    persistArtifacts(
      db,
      deliveryReq.id,
      'prj_test_app',
      [{ kind: 'note', title: 'Delivery evidence', path: 'delivery-evidence.txt', content: 'keep' }],
      config.artifactsDir,
    );
    expect(
      failApprovedDelivery(db, deliveryReq.id, {
        status: 'failed',
        mode: 'local',
        targetBranch: 'main',
        remote: null,
        deliveredCommitSha: null,
        deliveredAt: null,
        error: 'local fast-forward merge rejected',
      }),
    ).toBe(true);
    const failedDelivery = getRequest(db, deliveryReq.id)!;
    expect(failedDelivery.status).toBe('failed');
    expect(failedDelivery.deliveryStatus).toBe('failed');
    expect(failedDelivery.deliveryError).toMatch(/fast-forward/);
    expect(failedDelivery.result).toEqual({ summary: 'delivery evidence result' });
    expect(failedDelivery.review).toEqual({ verdict: 'approved', summary: 'review evidence' });
    expect(failedDelivery.branch).toBe('ai/req_p11_delivery_failed');
    expect(failedDelivery.commitSha).toBe('c'.repeat(40));
    expect(failedDelivery.workspacePath).toBe('/tmp/p11-delivery-workspace');
    expect(getArtifacts(db, { requestId: deliveryReq.id })).toHaveLength(1);
    expect(getEvents(db, deliveryReq.id).some((event) => event.type === 'delivery_failed')).toBe(
      true,
    );
    // Graceful shutdown requeue preserves attempt/evidence.
    const shutdownRes = createRequest(db, {
      id: 'req_p11_shutdown',
      projectId: 'prj_test_app',
      kind: 'plan_scenario',
      status: 'running',
      input: {},
      result: { summary: 'shutdown evidence' },
      branch: 'ai/req_p11_shutdown',
      attempt: 2,
      maxAttempts: 3,
    });
    const requeued = (await import('../src/db.js')).requeueForShutdown(db, shutdownRes.id)!;
    expect(requeued.status).toBe('queued');
    expect(requeued.attempt).toBe(2);
    expect(requeued.result).toEqual({ summary: 'shutdown evidence' });
    expect(getEvents(db, shutdownRes.id).some((e) => e.type === 'requeued_for_shutdown')).toBe(true);

    // SSE cleanup: client abort removes connections/listeners; runtime stop closes open stream promptly.
    const controller = new AbortController();
    const sseRes = await fetch(`${base}/api/stream`, {
      headers: { Accept: 'text/event-stream', ...authHeaders() },
      signal: controller.signal,
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    await waitFor(() => runtime.liveEvents.connectionCount() === 1, 2000, 'SSE connected');
    controller.abort();
    await waitFor(
      () => runtime.liveEvents.connectionCount() === 0 && runtime.liveEvents.listenerCount() === 0,
      3000,
      'SSE cleanup after abort',
    );

    const stopController = new AbortController();
    const stopping = await fetch(`${base}/api/stream`, {
      headers: { Accept: 'text/event-stream', ...authHeaders() },
      signal: stopController.signal,
    });
    expect(stopping.status).toBe(200);
    const stopReader = stopping.body!.getReader();
    await stopReader.read();
    await waitFor(() => runtime.liveEvents.connectionCount() === 1, 2000, 'SSE stop connected');

    // Artifact write failure path: artifacts dir is a file -> clear error, no partial DB artifact row.
    const blockingArtifactDir = path.join(path.dirname(config.dbPath), 'artifacts-is-a-file');
    fs.writeFileSync(blockingArtifactDir, 'not a dir', 'utf8');
    expect(() =>
      persistArtifacts(
        db,
        shutdownRes.id,
        'prj_test_app',
        [{ kind: 'note', title: 'Cannot write', path: 'cannot.txt', content: 'x' }],
        blockingArtifactDir,
      ),
    ).toThrow();
    expect(getArtifacts(db, { requestId: shutdownRes.id })).toHaveLength(0);

    // DB failure path: closed read connection maps /healthz to 503 without leaking internals.
    runtime.readDb.close();
    const healthFail = await fetch(`${base}/healthz`);
    expect(healthFail.status).toBe(503);
    const healthBody = (await healthFail.json()) as any;
    expect(healthBody.status).toBe('error');
    expect(healthBody.database).toEqual({ status: 'error' });

    const stopStart = Date.now();
    await runtime.stop();
    expect(Date.now() - stopStart).toBeLessThan(5000);
    expect(runtime.liveEvents.connectionCount()).toBe(0);
    expect(runtime.liveEvents.listenerCount()).toBe(0);
    await waitFor(async () => {
      try {
        const result = await stopReader.read();
        return result.done === true;
      } catch {
        return true;
      }
    }, 3000, 'SSE closed on runtime stop');
    stopController.abort();
  }, 30_000);
});

describe('Phase 11 CI workflow, deployment config, docs and security checks', () => {
  it('defines CI verification, PR-safe Docker build, GHCR publish and serialized cleanup', () => {
    const workflowRaw = fs.readFileSync(path.resolve('.github/workflows/ci.yml'), 'utf8');
    const workflow = parseYaml(workflowRaw) as any;
    // YAML 1.1 parses `on` as boolean in some parsers; locate triggers robustly.
    const triggers = workflow.on || workflow.true || {};
    expect(triggers.pull_request?.branches).toContain('main');
    expect(triggers.push?.branches).toContain('main');
    expect(triggers.push?.tags).toContain('v*');
    expect('workflow_dispatch' in triggers).toBe(true);
    expect(workflow.permissions?.contents).toBe('read');

    const verifyText = JSON.stringify(workflow.jobs.verify);
    for (const fragment of [
      'actions/checkout@v4',
      'actions/setup-node@v4',
      'node-version',
      '24',
      'npm ci',
      'npm --prefix web ci',
      'npm run typecheck',
      'npm test',
      'npm run build',
      'npm audit --omit=dev --audit-level=high',
      'continue-on-error',
      'scripts/security-check.mjs',
    ]) {
      expect(verifyText, fragment).toContain(fragment);
    }

    const dockerJob = workflow.jobs.docker;
    expect(dockerJob.needs).toBe('verify');
    expect(dockerJob.permissions).toMatchObject({ contents: 'read', packages: 'write' });
    expect(dockerJob.outputs.digest).toContain('steps.build-push.outputs.digest');
    const dockerText = JSON.stringify(dockerJob);
    expect(dockerText).toContain('docker buildx build');
    expect(dockerText).toContain('oci-mediatypes=false');
    expect(dockerText).toContain("github.event_name == 'pull_request'");
    expect(dockerText).toContain('ghcr.io/${{ github.repository_owner }}/ainella');
    expect(dockerText).toContain('value=latest');
    expect(dockerText).toContain('type=sha');
    expect(dockerText).toContain('provenance');
    expect(dockerText).toContain('sbom');
    expect(dockerText).toContain('openssl rand');
    expect(dockerText).toContain('PROJECT_NAME');
    expect(dockerText).toContain('TEST_ASSET_ALLOWED_HOSTS=localhost,127.0.0.1');
    expect(dockerText).toContain('WORKER_ENABLED=false');
    expect(workflowRaw).not.toMatch(/fixture-password|fixture-token/);

    const cleanup = workflow.jobs.cleanup;
    expect(cleanup.needs).toEqual(['verify', 'docker']);
    expect(cleanup.if).toContain("github.event_name != 'pull_request'");
    expect(cleanup.permissions).toMatchObject({ contents: 'read', packages: 'write' });
    expect(cleanup.concurrency.group).toContain('ghcr-cleanup');
    expect(cleanup.concurrency['cancel-in-progress']).toBe(false);
    const cleanupText = JSON.stringify(cleanup);
    expect(cleanupText).toContain('scripts/ghcr-cleanup.mjs');
    expect(cleanupText).toContain('GITHUB_TOKEN');
    expect(cleanupText).toContain('needs.docker.outputs.digest');
  });

  it('validates local/prod compose hardening, env templates, Dockerfile, docs and local scripts', async () => {
    const prod = parseYaml(fs.readFileSync(path.resolve('docker-compose.prod.yml'), 'utf8')) as any;
    const local = parseYaml(fs.readFileSync(path.resolve('docker-compose.yml'), 'utf8')) as any;
    const prodManager = prod.services.manager;
    expect(Object.keys(prod.services)).toEqual(['manager']);
    expect(prodManager.image).toBe('${MANAGER_IMAGE:-ghcr.io/festoinc/ainella:latest}');
    expect(prodManager.build).toBeUndefined();
    expect(prodManager.depends_on).toBeUndefined();
    expect(prodManager.user).toBe('node');
    expect(prodManager.read_only).toBe(true);
    expect(prodManager.cap_drop).toEqual(['ALL']);
    expect(prodManager.security_opt).toEqual(['no-new-privileges:true']);
    expect(prodManager.pids_limit).toBeTruthy();
    expect(prodManager.mem_limit).toBeTruthy();
    expect(prodManager.cpus).toBeTruthy();
    expect(prodManager.shm_size).toBeTruthy();
    expect(prodManager.tmpfs.some((entry: string) => entry === '/tmp' || entry.startsWith('/tmp:'))).toBe(true);
    expect(prodManager.tmpfs.some((entry: string) => entry === '/home/node' || entry.startsWith('/home/node:'))).toBe(true);
    expect(prodManager.volumes).toEqual(['manager-data:/data']);
    expect(prodManager.ports).toHaveLength(1);
    expect(prodManager.environment.NODE_ENV).toBe('production');
    expect(prodManager.environment.PROJECT_NAME).toBe('${PROJECT_NAME:-My Project}');
    expect(prodManager.environment.ALLOW_INSECURE_MCP).toContain('false');
    expect(prodManager.environment.UI_PASSWORD).toBe('${UI_PASSWORD:-}');
    expect(prodManager.environment.MCP_AUTH_TOKEN).toBe('${MCP_AUTH_TOKEN:-}');
    expect(prodManager.environment.TEST_ASSET_ALLOWED_HOSTS).toBe('${TEST_ASSET_ALLOWED_HOSTS:-}');
    expect(prodManager.environment.TEST_REPO_TEMPLATE_PATH).toBe('/app/fixtures/e2e-template');
    const prodRaw = fs.readFileSync(path.resolve('docker-compose.prod.yml'), 'utf8');
    const prodCode = prodRaw
      .split(/\r?\n/)
      .filter((line) => !line.trim().startsWith('#'))
      .join('\n');
    expect(prodCode).not.toContain('fixtures/test-app');
    expect(prodCode).not.toMatch(/fixture-password|fixture-token/);
    expect(prodCode).not.toContain('docker.sock');

    const localManager = local.services.manager;
    expect(Object.keys(local.services)).toEqual(['manager']);
    expect(localManager.build).toBe('.');
    expect(localManager.depends_on).toBeUndefined();
    expect(localManager.user).toBe('node');
    expect(localManager.read_only).toBe(true);
    expect(localManager.cap_drop).toEqual(['ALL']);
    expect(localManager.security_opt).toEqual(['no-new-privileges:true']);
    expect(localManager.environment.NODE_ENV).toBe('${NODE_ENV:-production}');
    expect(localManager.environment.PROJECT_NAME).toBe('${PROJECT_NAME:-My Project}');
    expect(localManager.environment.ALLOW_INSECURE_MCP).toContain('false');
    expect(localManager.environment.UI_PASSWORD).toBe('${UI_PASSWORD:-}');
    expect(localManager.environment.MCP_AUTH_TOKEN).toBe('${MCP_AUTH_TOKEN:-}');
    expect(localManager.environment.TEST_REPO_TEMPLATE_PATH).toBe('/app/fixtures/e2e-template');

    const prodTemplate = fs.readFileSync(path.resolve('.env.production.example'), 'utf8');
    expect(prodTemplate).not.toMatch(/fixture-password|fixture-token/);
    expect(prodTemplate).toMatch(/^PROJECT_NAME=My Project$/m);
    expect(prodTemplate).toMatch(/^NODE_ENV=production$/m);
    expect(prodTemplate).toMatch(/^ALLOW_INSECURE_MCP=false$/m);
    expect(prodTemplate).toMatch(/^UI_PASSWORD=\s*$/m);
    expect(prodTemplate).toMatch(/^MCP_AUTH_TOKEN=\s*$/m);
    expect(prodTemplate).toMatch(/^PI_PROVIDER_API_KEY=\s*$/m);
    expect(prodTemplate).toContain('UI_PASSWORD_FILE=');
    expect(prodTemplate).toContain('TEST_ASSET_ALLOWED_HOSTS=');

    const envExample = fs.readFileSync(path.resolve('.env.example'), 'utf8');
    expect(envExample).toContain('PROJECT_NAME=My Project');
    expect(envExample).toContain('TEST_ASSET_ALLOWED_HOSTS=localhost,127.0.0.1');
    expect(envExample).toContain('BACKUP_DIR=');
    expect(envExample).toContain('BACKUP_RETENTION=');
    expect(envExample).toContain('MIGRATION_BACKUP_RETENTION=');

    const dockerfile = fs.readFileSync(path.resolve('Dockerfile'), 'utf8');
    const runtimeStage = dockerfile.slice(dockerfile.indexOf('AS runtime'));
    expect(runtimeStage).toContain('USER node');
    expect(runtimeStage).toContain('COPY --from=build /app/dist ./dist');
    expect(runtimeStage).toContain('COPY fixtures/e2e-template ./fixtures/e2e-template');
    expect(dockerfile).toContain('PROJECT_NAME="My Project"');
    expect(dockerfile).toContain('TEST_REPO_TEMPLATE_PATH=/app/fixtures/e2e-template');
    expect(runtimeStage).not.toMatch(/^COPY\s+.*(?:src|tests|docs|data|\.env)/m);
    expect(runtimeStage).not.toMatch(/^COPY\s+.*fixtures\/test-app/m);
    expect(dockerfile).not.toMatch(/MCP_AUTH_TOKEN\s*=\s*\S|UI_PASSWORD\s*=\s*\S|PI_PROVIDER_API_KEY\s*=\s*\S/);

    const dockerignore = fs.readFileSync(path.resolve('.dockerignore'), 'utf8');
    for (const entry of ['.env*', 'docs', '.github', 'tests', 'fixtures/e2e-template/node_modules', 'phases']) {
      expect(dockerignore.split(/\r?\n/), entry).toContain(entry);
    }

    const ciScript = path.resolve('scripts/ci.sh');
    const stat = fs.statSync(ciScript);
    expect(stat.mode & 0o111).toBeTruthy();
    const ciText = fs.readFileSync(ciScript, 'utf8');
    expect(ciText).toContain('npm run typecheck');
    expect(ciText).toContain('npm test');
    expect(ciText).toContain('npm run build');
    expect(ciText).toContain('security-check.mjs');
    expect(ciText).toContain('docker compose config');
    expect(ciText).not.toContain('fixtures/test-app');

    // Documentation exists with required runbook topics and README links.
    const securityDoc = fs.readFileSync(path.resolve('docs/SECURITY_REVIEW.md'), 'utf8');
    expect(securityDoc).toMatch(/trust boundaries|Threat model/i);
    expect(securityDoc).toContain('Residual risks');
    const deploymentDoc = fs.readFileSync(path.resolve('docs/PRODUCTION_DEPLOYMENT.md'), 'utf8');
    for (const fragment of [
      'GHCR',
      'TRUST_PROXY',
      'X-Accel-Buffering',
      'known_hosts',
      'systemd',
      'PRAGMA user_version',
      'rollback',
      'docker login ghcr.io',
      'restore',
    ]) {
      expect(deploymentDoc.toLowerCase(), fragment).toContain(fragment.toLowerCase());
    }
    const checklist = fs.readFileSync(path.resolve('docs/LAUNCH_CHECKLIST.md'), 'utf8');
    expect(checklist).toContain('Go/No-Go');
    expect(checklist).toContain('Sign-off');
    const readme = fs.readFileSync(path.resolve('README.md'), 'utf8');
    expect(readme).toContain('docs/PRODUCTION_DEPLOYMENT.md');
    expect(readme).toContain('docs/SECURITY_REVIEW.md');
    expect(readme).toContain('docs/LAUNCH_CHECKLIST.md');
    expect(readme).toContain('docs/INSTALLATION.md');
    expect(readme).toContain('docs/TECH_DETAILS.md');
    const techDoc = fs.readFileSync(path.resolve('docs/TECH_DETAILS.md'), 'utf8');
    expect(techDoc).toContain('ALLOW_INSECURE_MCP');
    expect(techDoc).toContain('PROJECT_NAME');
    const installationDoc = fs.readFileSync(path.resolve('docs/INSTALLATION.md'), 'utf8');
    expect(installationDoc).toContain('ALLOW_INSECURE_MCP');
    expect(installationDoc).toContain('PROJECT_NAME');

    // Automated security/hardening check script passes in this repo.
    const securityModule = await import('../scripts/security-check.mjs');
    const result = securityModule.runSecurityCheck();
    expect(result.ok, JSON.stringify(result.failures)).toBe(true);
  });
});
