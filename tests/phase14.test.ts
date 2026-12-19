import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import {
  createProject,
  getFirstProject,
  getSchemaVersion,
  listProjects,
} from '../src/db.js';
import { createRuntime } from '../src/runtime.js';
import {
  DEFAULT_TEST_ASSET_ALLOWED_HOSTS,
  validateTestAssetUrl,
} from '../src/security.js';
import {
  defaultTestAssets,
  parseTestAssetsYaml,
  serializeTestAssetsYaml,
  validateTestAssets,
} from '../src/testAssets.js';
import {
  FAKE_PI_PATH,
  authHeaders,
  cleanups,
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
  await runCleanups();
});

function tempDir(prefix = 'ainella-phase14-'): string {
  const dir = fs.mkdtempSync(path.join('/tmp', prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const LEGACY_TOKENS = [
  ['SEED', 'DEMO'].join('_'),
  ['ALLOW', 'DEMO', 'MODE'].join('_'),
  ['demo', 'password'].join('-'),
  ['demo', 'token'].join('-'),
  ['prj', 'demo', 'notes'].join('_'),
  ['Demo', 'Notes'].join(' '),
  ['demo', 'app'].join('-'),
  ['demo', 'e2e'].join('-'),
];

const LEGACY_PATHS = [
  ['fixtures', 'demo-app'].join('/'),
  ['fixtures', 'demo-e2e'].join('/'),
  ['scripts', 'demo-client.mjs'].join('/'),
  ['tests', 'demo.test.ts'].join('/'),
];

function walkFiles(root: string, out: string[], skip = new Set(['node_modules', '.git', 'dist', 'test-results', 'playwright-report'])): void {
  if (!fs.existsSync(root)) return;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (skip.has(entry.name)) continue;
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) walkFiles(full, out, skip);
    else if (entry.isFile()) out.push(full);
  }
}

describe('Phase 14 legacy asset and identifier removal', () => {
  it('removes legacy paths and generic template contains only neutral reusable files', () => {
    for (const rel of LEGACY_PATHS) {
      expect(fs.existsSync(path.resolve(rel)), rel).toBe(false);
    }
    expect(fs.existsSync(path.resolve('src/seed.ts'))).toBe(false);
    expect(fs.existsSync(path.resolve('src/cli.ts'))).toBe(false);
    expect(fs.existsSync(path.resolve('fixtures/e2e-template/package.json'))).toBe(true);
    expect(fs.existsSync(path.resolve('fixtures/e2e-template/test_assets.yaml'))).toBe(false);
    const pkg = JSON.parse(fs.readFileSync(path.resolve('fixtures/e2e-template/package.json'), 'utf8'));
    expect(pkg.name).toBe('e2e-template');
    expect(pkg.description.toLowerCase()).not.toContain(['demo'].join(''));
    const spec = fs.readFileSync(path.resolve('fixtures/e2e-template/tests/test-assets.spec.ts'), 'utf8');
    expect(spec).toContain('test_assets.yaml is valid');
    expect(spec).not.toMatch(/assets\.length\)\.toBeGreaterThan/);
    const rootPkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8'));
    expect(rootPkg.scripts.seed).toBeUndefined();
    expect(rootPkg.scripts[['demo', 'client'].join(':')]).toBeUndefined();
  });

  it('contains no legacy identifiers in source, config, compose, docs, public assets or tests', () => {
    const roots = [
      'src',
      'web/src',
      'docs',
      'scripts',
      'public',
      'fixtures/e2e-template',
      'tests',
      '.github/workflows',
    ];
    const extra = [
      'README.md',
      'Dockerfile',
      'docker-compose.yml',
      'docker-compose.prod.yml',
      '.env.example',
      '.env.production.example',
      '.dockerignore',
      '.gitignore',
      'package.json',
    ];
    const files: string[] = [];
    for (const root of roots) walkFiles(path.resolve(root), files);
    for (const rel of extra) files.push(path.resolve(rel));
    const allow = new Set([
      path.resolve('scripts/security-check.mjs'),
      path.resolve('tests/phase14.test.ts'),
    ]);
    const offenders: string[] = [];
    for (const file of files) {
      if (allow.has(file)) continue;
      const ext = path.extname(file).toLowerCase();
      if (['.woff2', '.woff', '.ttf', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.wasm'].includes(ext)) continue;
      const text = fs.readFileSync(file, 'utf8');
      for (const token of LEGACY_TOKENS) {
        if (text.toLowerCase().includes(token.toLowerCase())) {
          offenders.push(`${path.relative(process.cwd(), file)}: ${token}`);
        }
      }
      if (/\bdemo\b|demo[-_]/i.test(text)) {
        offenders.push(`${path.relative(process.cwd(), file)}: demo wording`);
      }
    }
    expect(offenders).toEqual([]);
    for (const rel of LEGACY_PATHS) {
      expect(fs.existsSync(path.resolve(rel)), rel).toBe(false);
    }
  });

  it('removes legacy seed/mode configuration from product source and keeps production guardrails', () => {
    const configSource = fs.readFileSync(path.resolve('src/config.ts'), 'utf8');
    for (const token of LEGACY_TOKENS.slice(0, 2)) {
      expect(configSource).not.toContain(token);
    }
    expect(configSource).not.toContain(['seed', 'Demo'].join(''));
    expect(configSource).not.toContain(['allow', 'Demo', 'Mode'].join(''));
    expect(configSource).toContain('validateProductionGuard');
    expect(configSource).toContain('PROJECT_NAME');
    expect(configSource).toContain("path.join(root, 'fixtures', 'e2e-template')");
  });
});

describe('Phase 14 clean single-project bootstrap', () => {
  it('uses My Project by default and honors PROJECT_NAME from env', () => {
    const defaults = loadConfig({
      UI_PASSWORD: 'phase14-ui-secret',
      MCP_AUTH_TOKEN: 'phase14-mcp-secret',
      PI_PROVIDER_API_KEY: 'phase14-provider-secret',
    });
    expect(defaults.projectName).toBe('My Project');
    const configured = loadConfig({
      UI_PASSWORD: 'phase14-ui-secret',
      MCP_AUTH_TOKEN: 'phase14-mcp-secret',
      PI_PROVIDER_API_KEY: 'phase14-provider-secret',
      PROJECT_NAME: 'Configured QA Project',
    });
    expect(configured.projectName).toBe('Configured QA Project');
  });

  it('creates one clean configured project on a fresh database with empty description and zero data', async () => {
    const { runtime, config } = await createTestRuntime(
      {
        projectName: 'Fresh QA Project',
        testCommand: 'node -e "console.log(1)"',
        testTimeoutSeconds: 123,
        workerEnabled: false,
      },
      { fixture: false },
    );
    const project = getFirstProject(runtime.db)!;
    expect(project.name).toBe('Fresh QA Project');
    expect(project.descriptionMd).toBe('');
    expect(project.descriptionContent).toEqual({});
    expect(project.descriptionUpdatedAt).toBeNull();
    expect(project.config).toEqual({
      defaultBranch: 'main',
      testCommand: 'node -e "console.log(1)"',
      testTimeoutSeconds: 123,
      testEnvKeys: [],
    });
    const count = (table: string) =>
      (runtime.db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count;
    expect(listProjects(runtime.db)).toHaveLength(1);
    expect(count('scenarios')).toBe(0);
    expect(count('requests')).toBe(0);
    expect(count('reviews')).toBe(0);
    expect(count('test_runs')).toBe(0);
    expect(count('artifacts')).toBe(0);
    expect(getSchemaVersion(runtime.db)).toBe(8);

    const base = await startServer(runtime);
    const overview = (await (await fetch(`${base}/api/overview`, { headers: authHeaders() })).json()) as any;
    expect(overview.project.name).toBe('Fresh QA Project');
    expect(overview.project.descriptionMd).toBe('');
    expect(overview.stats.scenarios).toEqual({ total: 0, covered: 0, failing: 0, uncovered: 0, unknown: 0 });
    expect(overview.stats.requests.total).toBe(0);
    expect(overview.recentRuns).toEqual([]);
    expect(overview.artifacts).toEqual([]);

    // Default assets file is generated empty and valid.
    expect(parseTestAssetsYaml(fs.readFileSync(config.testAssetsPath, 'utf8'), null)).toEqual({
      version: 1,
      assets: [],
    });
  });

  it('keeps existing project data untouched on restart with a different PROJECT_NAME', async () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'manager.sqlite');
    const first = makeConfig({
      dbPath,
      artifactsDir: path.join(dir, 'artifacts'),
      piSessionDir: path.join(dir, 'pi-sessions'),
      testRepoPath: path.join(dir, 'test-repo'),
      testAssetsPath: path.join(dir, 'test-repo', 'test_assets.yaml'),
      workspaceRoot: path.join(dir, 'workspaces'),
      reviewWorkspaceRoot: path.join(dir, 'review-workspaces'),
      projectName: 'Existing Project',
      workerEnabled: false,
    }).config;
    const runtime1 = createRuntime(first);
    const original = getFirstProject(runtime1.db)!;
    expect(original.name).toBe('Existing Project');
    createProject(runtime1.db, { id: 'prj_keep_me', name: 'Keep Me' });
    await runtime1.stop();

    const second = makeConfig({
      dbPath,
      artifactsDir: path.join(dir, 'artifacts'),
      piSessionDir: path.join(dir, 'pi-sessions'),
      testRepoPath: path.join(dir, 'test-repo'),
      testAssetsPath: path.join(dir, 'test-repo', 'test_assets.yaml'),
      workspaceRoot: path.join(dir, 'workspaces'),
      reviewWorkspaceRoot: path.join(dir, 'review-workspaces'),
      projectName: 'Different Name',
      workerEnabled: false,
    }).config;
    const runtime2 = createRuntime(second);
    try {
      expect(getFirstProject(runtime2.db)!.id).toBe(original.id);
      expect(getFirstProject(runtime2.db)!.name).toBe('Existing Project');
      expect(listProjects(runtime2.db)).toHaveLength(2);
    } finally {
      await runtime2.stop();
    }
  });

  it('validates empty default assets and supports creating a generic asset through the API', () => {
    expect(defaultTestAssets()).toEqual({ version: 1, assets: [] });
    expect(() => validateTestAssets(defaultTestAssets())).not.toThrow();
    expect(serializeTestAssetsYaml(defaultTestAssets(), null)).toContain('assets: []');

    const hosts = DEFAULT_TEST_ASSET_ALLOWED_HOSTS;
    expect(hosts).toEqual(['localhost', '127.0.0.1']);
    expect(hosts).not.toContain(['demo', 'app'].join('-'));
    expect(validateTestAssetUrl('http://localhost:3100', hosts).ok).toBe(true);
    expect(validateTestAssetUrl('http://127.0.0.1:3100', hosts).ok).toBe(true);
    expect(validateTestAssetUrl('https://app.example.com', hosts).ok).toBe(false);
  });

  it('starts cleanly with generic non-legacy environment values and empty assets via API', async () => {
    const dir = tempDir();
    const config = loadConfig({
      NODE_ENV: 'production',
      PROJECT_NAME: 'Environment Smoke Project',
      UI_USERNAME: 'admin',
      UI_PASSWORD: 'phase14-smoke-ui-secret',
      MCP_AUTH_TOKEN: 'phase14-smoke-mcp-secret',
      ALLOW_INSECURE_MCP: 'false',
      PI_PROVIDER_API_KEY: 'phase14-smoke-provider-secret',
      TEST_ASSET_ALLOWED_HOSTS: 'localhost,127.0.0.1,app.example.com',
      DB_PATH: path.join(dir, 'manager.sqlite'),
      ARTIFACTS_DIR: path.join(dir, 'artifacts'),
      PI_SESSION_DIR: path.join(dir, 'pi-sessions'),
      PI_COMMAND: FAKE_PI_PATH,
      TEST_REPO_PATH: path.join(dir, 'test-repo'),
      TEST_REPO_TEMPLATE_PATH: path.resolve('fixtures/e2e-template'),
      WORKSPACE_ROOT: path.join(dir, 'workspaces'),
      REVIEW_WORKSPACE_ROOT: path.join(dir, 'review-workspaces'),
      WORKER_ENABLED: 'false',
      LOG_LEVEL: 'silent',
      LOG_FORMAT: 'json',
      BACKUP_DIR: path.join(dir, 'backups'),
      RATE_LIMIT_ENABLED: 'false',
    });
    const runtime = createRuntime(config);
    cleanups.push(async () => {
      await runtime.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const base = await startServer(runtime);
    const health = await fetch(`${base}/healthz`);
    expect(health.status).toBe(200);
    const overview = (await (
      await fetch(`${base}/api/overview`, {
        headers: authHeaders({}, 'admin', 'phase14-smoke-ui-secret'),
      })
    ).json()) as any;
    expect(overview.project.name).toBe('Environment Smoke Project');
    expect(overview.project.descriptionMd).toBe('');
    expect(overview.stats.scenarios.total).toBe(0);

    const assetsInitial = (await (
      await fetch(`${base}/api/test-assets`, {
        headers: authHeaders({}, 'admin', 'phase14-smoke-ui-secret'),
      })
    ).json()) as any;
    expect(assetsInitial.config).toEqual({ version: 1, assets: [] });
    expect(assetsInitial.preview).toContain('assets: []');

    const put = await fetch(`${base}/api/test-assets`, {
      method: 'PUT',
      headers: authHeaders(
        { 'content-type': 'application/json' },
        'admin',
        'phase14-smoke-ui-secret',
      ),
      body: JSON.stringify({
        version: 1,
        assets: [
          {
            id: 'app-ui',
            label: 'My Application UI',
            type: 'ui',
            url: 'https://app.example.com',
            credentials: { username: 'app-user', password: 'app-password-secret' },
          },
        ],
      }),
    });
    expect(put.status).toBe(200);
    const body = (await put.json()) as any;
    expect(body.config.assets[0].id).toBe('app-ui');
    expect(body.preview).not.toContain('app-password-secret');
  });

  it('still requires explicit non-empty secrets and allowlist bootstrap in production', () => {
    expect(() =>
      loadConfig({
        NODE_ENV: 'production',
        UI_PASSWORD: '',
        MCP_AUTH_TOKEN: 'phase14-real-mcp-secret',
        PI_PROVIDER_API_KEY: 'phase14-provider-secret',
        TEST_ASSET_ALLOWED_HOSTS: 'localhost',
      }),
    ).toThrow(/UI_PASSWORD/);
    const fresh = tempDir();
    const cfg = makeConfig({
      nodeEnv: 'production',
      uiPassword: 'phase14-real-ui-secret',
      mcpAuthToken: 'phase14-real-mcp-secret',
      piProviderApiKey: 'phase14-real-provider-secret',
      testAssetAllowedHosts: [],
      testAssetAllowedHostsSource: 'unset',
      dbPath: path.join(fresh, 'manager.sqlite'),
      artifactsDir: path.join(fresh, 'artifacts'),
      piSessionDir: path.join(fresh, 'pi-sessions'),
      testRepoPath: path.join(fresh, 'test-repo'),
      testAssetsPath: path.join(fresh, 'test-repo', 'test_assets.yaml'),
      workspaceRoot: path.join(fresh, 'workspaces'),
      reviewWorkspaceRoot: path.join(fresh, 'review-workspaces'),
      workerEnabled: false,
    });
    expect(() => createRuntime(cfg.config)).toThrow(/TEST_ASSET_ALLOWED_HOSTS/);
    expect(fs.existsSync(cfg.config.dbPath)).toBe(true);
  });
});

describe('Phase 14 documentation, roadmap and security guard alignment', () => {
  it('ships generic documentation without legacy instructions and aligns roadmap/report', () => {
    const readme = fs.readFileSync(path.resolve('README.md'), 'utf8');
    expect(readme).toContain('docs/INSTALLATION.md');
    expect(readme).toContain('docs/TECH_DETAILS.md');
    expect(readme).not.toMatch(/\bdemo\b|demo[-_]/i);
    const installation = fs.readFileSync(path.resolve('docs/INSTALLATION.md'), 'utf8');
    expect(installation).toContain('PROJECT_NAME');
    expect(installation).toContain('Clean first-run project bootstrap');
    expect(installation).toContain('test_assets.yaml');
    expect(installation).toContain('version: 1');
    expect(installation).toContain('ALLOW_INSECURE_MCP');
    expect(installation).not.toContain(LEGACY_TOKENS[0]);
    expect(installation).not.toContain(LEGACY_TOKENS[1]);
    expect(installation).not.toMatch(/\bdemo\b|demo[-_]/i);
    const tech = fs.readFileSync(path.resolve('docs/TECH_DETAILS.md'), 'utf8');
    expect(tech).toContain('Clean first-run bootstrap');
    expect(tech).toContain('fixtures/e2e-template');
    expect(tech).toContain('current version 8');
    expect(tech).not.toMatch(/\bdemo\b|demo[-_]/i);
    for (const file of [
      'docs/PRODUCTION_DEPLOYMENT.md',
      'docs/SECURITY_REVIEW.md',
      'docs/LAUNCH_CHECKLIST.md',
    ]) {
      const text = fs.readFileSync(path.resolve(file), 'utf8');
      expect(text, file).not.toMatch(/\bdemo\b|demo[-_]/i);
      expect(text, file).not.toContain(LEGACY_TOKENS[0]);
      expect(text, file).not.toContain(LEGACY_TOKENS[1]);
    }
    const roadmap = fs.readFileSync(path.resolve('phases/phases.md'), 'utf8');
    expect(roadmap).toMatch(/\| 14 \|.*\| Done \|/);
    expect(roadmap).toContain('Phase 14');
    expect(roadmap).not.toMatch(/\bdemo\b|demo[-_]/i);
    expect(fs.existsSync(path.resolve('phases/phase_14_remove_demo.md'))).toBe(true);
    expect(fs.existsSync(path.resolve('phases/phase_14_report.md'))).toBe(true);
    for (const stale of [
      'phases/phase_2_real_pi_worker.md',
      'phases/phase_7_report.md',
      'phases/phase_11_deployment_launch.md',
      'phases/phase_13_report.md',
    ]) {
      expect(fs.existsSync(path.resolve(stale)), stale).toBe(false);
    }
    const license = fs.readFileSync(path.resolve('LICENSE'), 'utf8');
    expect(license).toContain('Elastic License 2.0');
    expect(license).toContain('Anatolii Fesiuk');
  });

  it('passes the security/hardening check including the no-legacy guard', async () => {
    const securityModule = await import('../scripts/security-check.mjs');
    const result = securityModule.runSecurityCheck();
    expect(result.ok, JSON.stringify(result.failures)).toBe(true);
    expect(result.failures).toEqual([]);
    expect(result.notes.join('\n')).toContain('forbidden legacy identifiers');
  });
});
