#!/usr/bin/env node
/**
 * Automated security/hardening guard:
 *  - scans source/config/workflow files for high-confidence committed secrets/private keys
 *  - ensures the production template has no demo defaults/secrets
 *  - asserts Dockerfile + demo/prod Compose hardening fields
 *  - asserts the production demo-default guard is covered in source/tests
 * Prints only file paths and rule names, never secret contents.
 */
import fs from 'node:fs';
import path from 'node:path';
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
  if (/demo-password|demo-token/i.test(text)) {
    fail('prod-template', '.env.production.example contains demo credentials');
  }
  if (/^\s*ALLOW_DEMO_MODE\s*=\s*true\s*$/im.test(text)) {
    fail('prod-template', 'ALLOW_DEMO_MODE must not default to true in production template');
  }
  if (!/^\s*ALLOW_DEMO_MODE\s*=\s*false\s*$/im.test(text)) {
    fail('prod-template', 'ALLOW_DEMO_MODE=false must be explicit in .env.production.example');
  }
  if (!/^\s*SEED_DEMO\s*=\s*false\s*$/im.test(text)) {
    fail('prod-template', 'SEED_DEMO=false must be explicit in .env.production.example');
  }
  if (!/^\s*ALLOW_INSECURE_MCP\s*=\s*false\s*$/im.test(text)) {
    fail('prod-template', 'ALLOW_INSECURE_MCP=false must be explicit in .env.production.example');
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
  if (options.prod) {
    if (manager.build) fail('compose-hardening', `${label} manager must not build in production`);
    if (!String(manager.image || '').includes('ghcr.io/festoinc/ainella')) {
      fail('compose-prod', `${label} manager image must default to ghcr.io/festoinc/ainella`);
    }
    if (services['demo-app']) fail('compose-prod', `${label} must not include demo-app`);
    if (manager.depends_on) fail('compose-prod', `${label} manager must not depend on demo-app`);
    const env = manager.environment || {};
    if (String(env.ALLOW_DEMO_MODE).includes('true') && !String(env.ALLOW_DEMO_MODE).includes('false')) {
      fail('compose-prod', `${label} ALLOW_DEMO_MODE must not default true`);
    }
    if (!String(env.ALLOW_DEMO_MODE).includes('false')) {
      fail('compose-prod', `${label} ALLOW_DEMO_MODE must default false`);
    }
    if (!String(env.SEED_DEMO).includes('false')) {
      fail('compose-prod', `${label} SEED_DEMO must default false`);
    }
    if (!String(env.NODE_ENV).includes('production')) {
      fail('compose-prod', `${label} NODE_ENV must be production`);
    }
  } else if (options.demo) {
    if (!String((manager.environment || {}).ALLOW_DEMO_MODE || '').includes('true')) {
      fail('compose-demo', `${label} must explicitly opt into ALLOW_DEMO_MODE=true`);
    }
    if (!services['demo-app']) fail('compose-demo', `${label} demo service missing`);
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
    assertHardening(parsed, file, { prod: file.includes('.prod.'), demo: !file.includes('.prod.') });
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
  if (/^COPY\s+.*fixtures\/demo-app/m.test(runtime)) {
    fail('dockerfile', 'runtime stage must not copy fixtures/demo-app');
  }
  if (/MCP_AUTH_TOKEN\s*=\s*\S|UI_PASSWORD\s*=\s*\S|PI_PROVIDER_API_KEY\s*=\s*\S/.test(dockerfile)) {
    fail('dockerfile', 'Dockerfile must not bake secret env values');
  }
  if (!dockerfile.includes('COPY --from=build /app/dist ./dist')) {
    fail('dockerfile', 'runtime stage must copy compiled dist (includes backup CLI)');
  }
  if (!/HEALTHCHECK/.test(runtime)) fail('dockerfile', 'runtime stage should include a HEALTHCHECK');
}

function checkDockerignore() {
  if (!exists('.dockerignore')) {
    fail('dockerignore', '.dockerignore is missing');
    return;
  }
  const text = read('.dockerignore');
  for (const required of ['.env', 'docs', '.github', 'tests', 'fixtures/demo-app', 'phases']) {
    if (!text.split(/\r?\n/).some((line) => line.trim() === required || line.trim() === '.env*' && required === '.env')) {
      fail('dockerignore', `.dockerignore should exclude ${required}`);
    }
  }
}

function checkGuardImplementation() {
  const config = read('src/config.ts');
  if (!config.includes('validateProductionGuard') || !config.includes('ALLOW_DEMO_MODE')) {
    fail('prod-guard', 'src/config.ts must implement ALLOW_DEMO_MODE production guard');
  }
  if (!exists('tests/phase11.test.ts') || !read('tests/phase11.test.ts').includes('ALLOW_DEMO_MODE')) {
    fail('prod-guard', 'tests/phase11.test.ts must cover production demo-default guard');
  }
}

export function runSecurityCheck() {
  failures.length = 0;
  notes.length = 0;
  scanFiles();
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
