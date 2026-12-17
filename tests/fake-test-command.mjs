#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const planPath = args[0];
const capturePathArg = args[1];

function readPlan() {
  if (!planPath) return {};
  try {
    return JSON.parse(fs.readFileSync(planPath, 'utf8'));
  } catch {
    return {};
  }
}

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      walkFiles(full, out);
    } else if (/\.(spec|test)\.(ts|js|mjs|cjs)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function extractTitles(source) {
  const titles = [];
  const callPattern = /\b(?:test|it)\s*(?:\.(?:only|skip|fixme))?\s*\(\s*/g;
  let match;
  while ((match = callPattern.exec(source)) !== null) {
    const start = callPattern.lastIndex;
    const quote = source[start];
    if (quote !== '"' && quote !== "'" && quote !== '`') continue;
    let end = start + 1;
    let raw = '';
    while (end < source.length) {
      const ch = source[end];
      if (ch === '\\') {
        raw += ch + (source[end + 1] || '');
        end += 2;
        continue;
      }
      if (ch === quote) break;
      raw += ch;
      end += 1;
    }
    if (source[end] !== quote) continue;
    let title = raw;
    if (quote === '"') {
      try {
        title = JSON.parse(`"${raw}"`);
      } catch {
        title = raw;
      }
    } else {
      title = raw.replace(/\\(['"`\\])/g, '$1').replace(/\\n/g, '\n');
    }
    if (title.trim()) titles.push(title);
    callPattern.lastIndex = end + 1;
  }
  return titles;
}

function workspaceReport(plan) {
  const cwd = process.cwd();
  const statusInput = plan.status || 'passed';
  const resultStatus =
    statusInput === 'failed'
      ? 'failed'
      : statusInput === 'skipped'
        ? 'skipped'
        : statusInput === 'flaky'
          ? 'passed'
          : statusInput === 'timedOut' || statusInput === 'interrupted'
            ? statusInput
            : 'passed';
  const testStatus =
    statusInput === 'failed'
      ? 'unexpected'
      : statusInput === 'skipped'
        ? 'skipped'
        : statusInput === 'flaky'
          ? 'flaky'
          : 'expected';
  const results = [];
  const suites = [];
  for (const file of walkFiles(path.join(cwd, 'tests'))) {
    const relative = path.relative(cwd, file).split(path.sep).join('/');
    const titles = extractTitles(fs.readFileSync(file, 'utf8'));
    if (titles.length === 0) continue;
    const specs = titles.map((title) => ({
      title,
      ok: statusInput === 'passed',
      tags: [],
      id: `${relative}::${title}`,
      file: relative,
      line: 1,
      column: 1,
      tests: [
        {
          timeout: 30000,
          annotations: [],
          expectedStatus: statusInput === 'skipped' ? 'skipped' : 'passed',
          projectName: 'chromium',
          projectId: 'chromium',
          status: testStatus,
          results:
            statusInput === 'flaky'
              ? [
                  {
                    workerIndex: 0,
                    parallelIndex: 0,
                    status: 'failed',
                    duration: 1,
                    errors: [{ message: 'first attempt failed' }],
                    error: { message: 'first attempt failed' },
                    stdout: [],
                    stderr: [],
                    retry: 0,
                    startTime: new Date().toISOString(),
                    attachments: [],
                    annotations: [],
                  },
                  {
                    workerIndex: 0,
                    parallelIndex: 0,
                    status: 'passed',
                    duration: 1,
                    errors: [],
                    stdout: [],
                    stderr: [],
                    retry: 1,
                    startTime: new Date().toISOString(),
                    attachments: [],
                    annotations: [],
                  },
                ]
              : [
                  {
                    workerIndex: 0,
                    parallelIndex: 0,
                    status: resultStatus,
                    duration: 1,
                    errors:
                      resultStatus === 'failed'
                        ? [{ message: 'synthetic fake test failure' }]
                        : [],
                    stdout: [],
                    stderr: [],
                    retry: 0,
                    startTime: new Date().toISOString(),
                    attachments: [],
                    annotations: [],
                  },
                ],
        },
      ],
    }));
    results.push(...specs);
    suites.push({
      title: relative,
      file: relative,
      column: 1,
      line: 1,
      specs,
      suites: [],
    });
  }
  return {
    config: { rootDir: cwd },
    suites,
    errors: Array.isArray(plan.errors) ? plan.errors : [],
    stats: {
      startTime: new Date().toISOString(),
      duration: typeof plan.durationMs === 'number' ? plan.durationMs : 12,
      expected: results.filter((spec) => spec.ok).length,
      unexpected: results.filter((spec) => !spec.ok).length,
      flaky: statusInput === 'flaky' ? results.length : 0,
      skipped: statusInput === 'skipped' ? results.length : 0,
    },
  };
}

async function main() {
  const plan = readPlan();
  const capturePath = capturePathArg || plan.envCapturePath;
  if (capturePath) {
    fs.mkdirSync(path.dirname(capturePath), { recursive: true });
    fs.writeFileSync(
      capturePath,
      JSON.stringify(
        {
          env: { ...process.env },
          cwd: process.cwd(),
          argv: process.argv.slice(2),
        },
        null,
        2,
      ),
      'utf8',
    );
  }

  if (typeof plan.stdout === 'string') process.stdout.write(plan.stdout);
  if (Array.isArray(plan.stdoutEnvKeys)) {
    for (const key of plan.stdoutEnvKeys) {
      process.stdout.write(`${key}=${process.env[key] ?? ''}\n`);
    }
  }
  if (typeof plan.stderr === 'string') process.stderr.write(plan.stderr);
  if (Array.isArray(plan.stderrEnvKeys)) {
    for (const key of plan.stderrEnvKeys) {
      process.stderr.write(`${key}=${process.env[key] ?? ''}\n`);
    }
  }

  const reportMode = plan.report;
  if (reportMode !== 'missing' && reportMode !== undefined) {
    const reportPath =
      process.env.PLAYWRIGHT_JSON_OUTPUT_FILE ||
      plan.reportPath ||
      path.join(process.cwd(), 'playwright-report.json');
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    if (reportMode === 'invalid') {
      fs.writeFileSync(reportPath, '{ not valid json', 'utf8');
    } else if (reportMode === 'workspace') {
      fs.writeFileSync(reportPath, JSON.stringify(workspaceReport(plan), null, 2), 'utf8');
    } else if (reportMode && typeof reportMode === 'object') {
      fs.writeFileSync(reportPath, JSON.stringify(reportMode, null, 2), 'utf8');
    }
  }

  if (typeof plan.delayMs === 'number' && plan.delayMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, plan.delayMs));
  }
  process.exitCode = typeof plan.exitCode === 'number' ? plan.exitCode : 0;
}

main().catch((error) => {
  process.stderr.write(`fake test command crashed: ${error?.stack || error}\n`);
  process.exit(1);
});
