#!/usr/bin/env node
/**
 * Automated security/hardening guard:
 *  - scans tracked shipped files for high-confidence committed secrets/private keys
 *  - ensures the production template has placeholders only and requires real configuration
 *  - asserts Dockerfile + local/prod Compose hardening fields
 *  - asserts the production production-mode guard is implemented and covered by tests
 *  - fails if forbidden legacy fixtures, seed files, modes or identifiers reappear
 * Prints only file paths and rule names, never secret contents.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { parse as parseYaml } from 'yaml';

const ROOT = process.cwd();

const SCAN_DIRS = ['src', 'scripts', '.github', 'docs', 'web/src'];
const SCAN_FILES = [
  'Dockerfile',
  'docker-compose.yml',
  'docker-compose.prod.yml',
  '.env.example',
  '.env.production.example',
  '.dockerignore',
  'package.json',
];
const SKIP_FILES = new Set(['scripts/security-check.mjs']);
const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.json', '.yml', '.yaml', '.sh', '.md', '.example', '.env', '']);

const FORBIDDEN_PATHS = [
  'fixtures/demo-app',
  'fixtures/demo-e2e',
  'scripts/demo-client.mjs',
  'src/seed.ts',
  'src/cli.ts',
  'tests/demo.test.ts',
];
const FORBIDDEN_TEXT_PATTERNS = [
  {
    name: 'legacy-seed/mode-identifier',
    re: /\b(?:SEED_DEMO|ALLOW_DEMO_MODE)\b/i,
  },
  {
    name: 'legacy-credentials',
    re: /demo-password|demo-token/i,
  },
  {
    name: 'legacy-project/fixture-identifier',
    re: /prj_demo_notes|demo-app|demo-e2e|demo-client|demo-ui|demo-api|Demo Notes|Demo default/i,
  },
  {
    name: 'legacy-demo-wording',
    re: /\bdemo\b|demo[-_]/i,
  },
];
// Narrowly scoped exceptions: the guard defines the patterns, its dedicated
// regression test asserts the guard, and the removal plan documents the work.
const DEMO_GUARD_ALLOWLIST = new Set([
  'scripts/security-check.mjs',
  'tests/phase14.test.ts',
  'phases/phase_14_remove_demo.md',
]);

const SECRET_PATTERNS = [
  {
    name: 'private-key-block',
    re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/,
  },
  {
    name: 'github-token',
    re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{30,}\b/,
  },
  {
    name: 'aws-access-key',
    re: /\bAKIA[0-9A-Z]{16}\b/,
  },
  {
    name: 'openai-like-key',
    re: /\bsk-[A-Za-z0-9]{24,}\b/,
  },
  {
    name: 'slack-token',
    re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  },
];

const failures = [];
const notes = [];

function fail(rule, detail) {
  failures.push(`${rule}: ${detail}`);
}

function read(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

function exists(relPath) {
  return fs.existsSync(path.join(ROOT, relPath));
}

function walk(dirRel, out) {
  const full = path.join(ROOT, dirRel);
  if (!fs.existsSync(full)) return;
  for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue;
    const rel = path.posix.join(dirRel, entry.name);
    if (entry.isDirectory()) {
      walk(rel, out);
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
}

function trackedFiles() {
  const result = spawnSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], { cwd: ROOT, encoding: 'utf8' });
  if (result.status === 0 && (result.stdout || '').trim()) {
    return (result.stdout || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => Boolean(line) && fs.existsSync(path.join(ROOT, line)));
  }
  const files = [];
  for (const dir of ['src', 'scripts', '.github', 'docs', 'web/src', 'tests', 'phases', 'public', 'fixtures']) {
    walk(dir, files);
  }
  for (const file of [...SCAN_FILES, 'README.md']) if (exists(file)) files.push(file);
  return files;
}

function isTextFile(relPath) {
  const ext = path.extname(relPath).toLowerCase();
  if (['.woff2', '.woff', '.ttf', '.otf', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.wasm'].includes(ext)) {
    return false;
  }
  return CODE_EXTENSIONS.has(ext) || ext === '.html' || ext === '.css' || ext === '.svg' || ext === '';
}

function scanFiles() {
  const files = [];
  for (const dir of SCAN_DIRS) walk(dir, files);
  for (const file of SCAN_FILES) if (exists(file)) files.push(file);
  for (const rel of files) {
    if (SKIP_FILES.has(rel)) continue;
    const ext = path.extname(rel).toLowerCase();
    if (!CODE_EXTENSIONS.has(ext)) continue;
    let text;
    try {
      text = read(rel);
    } catch {
      continue;
    }
    for (const pattern of SECRET_PATTERNS) {
      if (pattern.re.test(text)) {
        fail('committed-secret', `${rel} matches ${pattern.name}`);
      }
    }
  }
  notes.push(`scanned ${files.length} source/config/doc file(s) for high-confidence secret patterns`);
}

function checkNoLegacyDemoContent() {
  const tracked = trackedFiles();
  const trackedSet = new Set(tracked);
  for (const forbidden of FORBIDDEN_PATHS) {
    if (exists(forbidden)) {
      fail('no-legacy-demo', `forbidden path present: ${forbidden}`);
    }
  }
  if (!exists('fixtures/e2e-template/package.json')) {
    fail('no-legacy-demo', 'generic E2E template fixtures/e2e-template is missing');
  }
  if (exists('fixtures/e2e-template/test_assets.yaml')) {
    fail('no-legacy-demo', 'fixtures/e2e-template/test_assets.yaml must not be shipped');
  }
  let scanned = 0;
  for (const rel of tracked) {
    if (DEMO_GUARD_ALLOWLIST.has(rel)) continue;
    if (!isTextFile(rel) || !exists(rel)) continue;
    let text;
    try {
      text = read(rel);
    } catch {
      continue;
    }
    scanned += 1;
    for (const pattern of FORBIDDEN_TEXT_PATTERNS) {
      if (pattern.re.test(text)) {
        fail('no-legacy-demo', `${rel} matches ${pattern.name}`);
      }
    }
  }
  notes.push(`scanned ${scanned} tracked file(s) for forbidden legacy identifiers`);
}

function envLines(text) {
  const map = new Map();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const idx = line.indexOf('=');
    if (idx <= 0) continue;
    map.set(line.slice(0, idx).trim(), line.slice(idx + 1).trim());
  }
  return map;
}

function checkProductionTemplate() {
  if (!exists('.env.production.example')) {
    fail('prod-template', '.env.production.example is missing');
    return;
  }
  const text = read('.env.production.example');
  const parsed = envLines(text);
  if (!/^\s*ALLOW_INSECURE_MCP\s*=\s*false\s*$/im.test(text)) {
    fail('prod-template', 'ALLOW_INSECURE_MCP=false must be explicit in .env.production.example');
  }
  if (!/^\s*NODE_ENV\s*=\s*production\s*$/im.test(text)) {
    fail('prod-template', 'NODE_ENV=production must be explicit in .env.production.example');
  }
  if (!/^\s*PROJECT_NAME\s*=\s*My Project\s*$/im.test(text)) {
    fail('prod-template', 'PROJECT_NAME=My Project must be documented in .env.production.example');
  }
  if (!/^\s*TEST_ASSET_ALLOWED_HOSTS\s*=\s*$/im.test(text)) {
    fail('prod-template', 'TEST_ASSET_ALLOWED_HOSTS placeholder must be present in .env.production.example');
  }
  for (const key of ['UI_PASSWORD', 'MCP_AUTH_TOKEN', 'PI_PROVIDER_API_KEY']) {
    const value = parsed.get(key);
    if (value === undefined) {
      fail('prod-template', `${key} (or its _FILE variant) must be documented in production template`);
      continue;
    }
    if (value && !/^<.*>$|^change-me/i.test(value)) {
      fail('prod-template', `${key} must be empty/placeholder only in .env.production.example`);
    }
  }
}

function assertHardening(compose, label, options) {
  if (!compose || typeof compose !== 'object') {
    fail('compose', `${label} did not parse to an object`);
    return;
  }
  const services = compose.services || {};
  const manager = services.manager;
  if (!manager) {
    fail('compose', `${label} is missing the manager service`);
    return;
  }
  if (manager.user !== 'node') fail('compose-hardening', `${label} manager.user must be 'node'`);
  if (manager.read_only !== true) fail('compose-hardening', `${label} manager.read_only must be true`);
  if (!Array.isArray(manager.cap_drop) || !manager.cap_drop.includes('ALL')) {
    fail('compose-hardening', `${label} manager.cap_drop must include ALL`);
  }
  if (
    !Array.isArray(manager.security_opt) ||
    !manager.security_opt.some((entry) => String(entry).replace(/\s+/g, '').includes('no-new-privileges:true'))
  ) {
    fail('compose-hardening', `${label} manager must set no-new-privileges:true`);
  }
  for (const key of ['pids_limit', 'mem_limit', 'cpus', 'shm_size']) {
    if (!manager[key]) fail('compose-hardening', `${label} manager must set ${key}`);
  }
  const tmpfsHas = (mount) => Array.isArray(manager.tmpfs) && manager.tmpfs.some((entry) => {
    const value = String(entry);
    return value === mount || value.startsWith(`${mount}:`);
  });
  if (!tmpfsHas('/tmp') || !tmpfsHas('/home/node')) {
    fail('compose-hardening', `${label} manager tmpfs must include /tmp and /home/node`);
  }
  if (!Array.isArray(manager.ports) || manager.ports.length !== 1) {
    fail('compose-hardening', `${label} manager must publish exactly one port`);
  }
  if (!Array.isArray(manager.volumes) || !manager.volumes.includes('manager-data:/data')) {
    fail('compose-hardening', `${label} manager must mount persistent manager-data:/data`);
  }
  if (Object.keys(services).some((name) => name !== 'manager')) {
    fail('compose', `${label} must contain only the manager service`);
  }
  const env = manager.environment || {};
  if (options.prod) {
    if (manager.build) fail('compose-hardening', `${label} manager must not build in production`);
    if (!String(manager.image || '').includes('ghcr.io/festoinc/ainella')) {
      fail('compose-prod', `${label} manager image must default to ghcr.io/festoinc/ainella`);
    }
    if (manager.depends_on) fail('compose-prod', `${label} manager must not have dependencies`);
    if (!String(env.NODE_ENV).includes('production')) {
      fail('compose-prod', `${label} NODE_ENV must be production`);
    }
    if (!String(env.ALLOW_INSECURE_MCP).includes('false')) {
      fail('compose-prod', `${label} ALLOW_INSECURE_MCP must default false`);
    }
  } else {
    if (!String(env.NODE_ENV).includes('production')) {
      fail('compose', `${label} NODE_ENV must default to production`);
    }
    if (!String(env.ALLOW_INSECURE_MCP).includes('false')) {
      fail('compose', `${label} ALLOW_INSECURE_MCP must default false`);
    }
  }
  if (!String(env.TEST_REPO_TEMPLATE_PATH || '').includes('fixtures/e2e-template')) {
    fail('compose', `${label} TEST_REPO_TEMPLATE_PATH must use fixtures/e2e-template`);
  }
  if (!String(env.PROJECT_NAME || '').includes('My Project')) {
    fail('compose', `${label} PROJECT_NAME must default to My Project`);
  }
}

function checkCompose() {
  for (const file of ['docker-compose.yml', 'docker-compose.prod.yml']) {
    if (!exists(file)) {
      fail('compose', `${file} is missing`);
      continue;
    }
    const raw = read(file);
    if (/docker\.sock|\/var\/run\/docker/i.test(raw)) {
      fail('compose-hardening', `${file} must not reference the Docker socket`);
    }
    let parsed;
    try {
      parsed = parseYaml(raw);
    } catch (error) {
      fail('compose', `${file} is not valid YAML: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    assertHardening(parsed, file, { prod: file.includes('.prod.') });
  }
}

function checkDockerfile() {
  if (!exists('Dockerfile')) {
    fail('dockerfile', 'Dockerfile is missing');
    return;
  }
  const dockerfile = read('Dockerfile');
  const runtimeIndex = dockerfile.indexOf('AS runtime');
  const runtime = runtimeIndex >= 0 ? dockerfile.slice(runtimeIndex) : dockerfile;
  if (!/\bUSER\s+node\b/.test(runtime)) fail('dockerfile', 'runtime stage must run as USER node');
  if (/^COPY\s+.*(?:src|tests|docs|data|\.env)/m.test(runtime)) {
    fail('dockerfile', 'runtime stage must not copy source/tests/docs/data/.env');
  }
  if (/MCP_AUTH_TOKEN\s*=\s*\S|UI_PASSWORD\s*=\s*\S|PI_PROVIDER_API_KEY\s*=\s*\S/.test(dockerfile)) {
    fail('dockerfile', 'Dockerfile must not bake secret env values');
  }
  if (!dockerfile.includes('COPY --from=build /app/dist ./dist')) {
    fail('dockerfile', 'runtime stage must copy compiled dist (includes backup CLI)');
  }
  if (!/HEALTHCHECK/.test(runtime)) fail('dockerfile', 'runtime stage should include a HEALTHCHECK');
  if (!dockerfile.includes('COPY fixtures/e2e-template ./fixtures/e2e-template')) {
    fail('dockerfile', 'runtime stage must copy the generic fixtures/e2e-template');
  }
  if (!dockerfile.includes('TEST_REPO_TEMPLATE_PATH=/app/fixtures/e2e-template')) {
    fail('dockerfile', 'TEST_REPO_TEMPLATE_PATH must point at the generic template');
  }
}

function checkDockerignore() {
  if (!exists('.dockerignore')) {
    fail('dockerignore', '.dockerignore is missing');
    return;
  }
  const text = read('.dockerignore');
  for (const required of ['.env', 'docs', '.github', 'tests', 'phases']) {
    if (!text.split(/\r?\n/).some((line) => line.trim() === required || line.trim() === '.env*' && required === '.env')) {
      fail('dockerignore', `.dockerignore should exclude ${required}`);
    }
  }
  if (!text.split(/\r?\n/).includes('fixtures/e2e-template/node_modules')) {
    fail('dockerignore', '.dockerignore should exclude fixtures/e2e-template/node_modules');
  }
}

function checkGuardImplementation() {
  const config = read('src/config.ts');
  if (!config.includes('validateProductionGuard')) {
    fail('prod-guard', 'src/config.ts must implement validateProductionGuard');
  }
  if (!/ALLOW_INSECURE_MCP[\s\S]*?production|production[\s\S]*?ALLOW_INSECURE_MCP/.test(config)) {
    fail('prod-guard', 'src/config.ts must enforce production secret/MCP guardrails');
  }
  if (!exists('tests/phase11.test.ts') || !read('tests/phase11.test.ts').includes('validateProductionGuard')) {
    fail('prod-guard', 'tests/phase11.test.ts must cover production guard behavior');
  }
  if (!read('src/projectBootstrap.ts').includes('ensureDefaultProject')) {
    fail('bootstrap', 'src/projectBootstrap.ts must implement clean default project bootstrap');
  }
}

export function runSecurityCheck() {
  failures.length = 0;
  notes.length = 0;
  scanFiles();
  checkNoLegacyDemoContent();
  checkProductionTemplate();
  checkCompose();
  checkDockerfile();
  checkDockerignore();
  checkGuardImplementation();
  const result = { ok: failures.length === 0, failures: [...failures], notes: [...notes] };
  if (result.ok) {
    for (const note of result.notes) process.stdout.write(`ok: ${note}\n`);
    process.stdout.write('Security/hardening check passed.\n');
  } else {
    for (const note of result.notes) process.stdout.write(`ok: ${note}\n`);
    for (const failure of result.failures) process.stdout.write(`FAIL: ${failure}\n`);
  }
  return result;
}

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(path.resolve(entry)).href;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const result = runSecurityCheck();
  process.exitCode = result.ok ? 0 : 1;
}
