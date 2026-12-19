#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const args = process.argv.slice(2);
const prompt = args[args.length - 1] || '';
const sessionIdArg = args.includes('--session-id')
  ? args[args.indexOf('--session-id') + 1]
  : undefined;
const role =
  process.env.AIN_MANAGER_ROLE === 'architect' || process.env.AIN_MANAGER_REVIEW_PATH
    ? 'architect'
    : 'worker';
const mode = role === 'architect' ? '__architect__' : process.env.FAKE_PI_MODE || 'success';
const requestId = process.env.AIN_MANAGER_REQUEST_ID || 'req_fake';
const requestKind = process.env.AIN_MANAGER_REQUEST_KIND || 'plan_scenario';
const resultPath = process.env.AIN_MANAGER_RESULT_PATH;
const reviewPath = process.env.AIN_MANAGER_REVIEW_PATH;
const workspacePath =
  process.env.AIN_MANAGER_WORKSPACE_PATH || process.cwd() || process.env.PWD;
const attempt = process.env.AIN_MANAGER_ATTEMPT || '1';
const processAttempt = process.env.AIN_MANAGER_PROCESS_ATTEMPT || '1';

function emit(event) {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

function writeResult(result) {
  if (!resultPath) return;
  fs.mkdirSync(path.dirname(resultPath), { recursive: true });
  fs.writeFileSync(resultPath, JSON.stringify(result, null, 2), 'utf8');
}

function writeReview(review) {
  if (!reviewPath) return;
  fs.mkdirSync(path.dirname(reviewPath), { recursive: true });
  if (typeof review === 'string') {
    fs.writeFileSync(reviewPath, review, 'utf8');
    return;
  }
  fs.writeFileSync(reviewPath, JSON.stringify(review, null, 2), 'utf8');
}

function readSecrets() {
  const assetsPath = path.join(workspacePath, 'test_assets.yaml');
  if (!fs.existsSync(assetsPath)) return [];
  const text = fs.readFileSync(assetsPath, 'utf8');
  const values = [];
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s+(?:token|password|username):\s*(.+?)\s*$/);
    if (match) values.push(match[1].replace(/^['"]|['"]$/g, ''));
  }
  return values;
}

function findScenarioId(text) {
  const requested = text.match(/"scenario_ids"\s*:\s*\[\s*"([^"]+)"/);
  if (requested) return requested[1];
  const match = text.match(/scn_[A-Za-z0-9_]+/);
  return match ? match[0] : null;
}

function extractRequestInput(text) {
  const marker = 'Input JSON:';
  const markerIndex = text.indexOf(marker);
  if (markerIndex === -1) return {};
  const start = text.indexOf('{', markerIndex + marker.length);
  if (start === -1) return {};
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, i + 1));
        } catch {
          return {};
        }
      }
    }
  }
  return {};
}

function buildDocsSourceRefs(docs) {
  if (!Array.isArray(docs)) return [];
  return docs
    .filter((doc) => doc && typeof doc.title === 'string')
    .map((doc) => `${doc.title}${typeof doc.source === 'string' && doc.source ? ` (${doc.source})` : ''}`);
}

function makeTestFile(prefix, scenarioId) {
  const testName = `fake generated coverage for ${scenarioId || 'scenario'}`;
  const relPath = `tests/${prefix}-${requestId}.spec.ts`;
  const content = `import { expect, test } from '@playwright/test';\nimport { loadTestAssets } from '../helpers/test-assets';\n\ntest(${JSON.stringify(testName)}, async () => {\n  const config = loadTestAssets();\n  expect(config.version).toBe(1);\n  expect(config.assets.length).toBeGreaterThan(0);\n  expect(${JSON.stringify(scenarioId)}).toBeTruthy();\n});\n`;
  fs.mkdirSync(path.join(workspacePath, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(workspacePath, relPath), content, 'utf8');
  return { relPath, testName };
}

function buildResult() {
  const summarySuffix = mode === 'unicode' ? ' \u2028 unicode separator preserved' : '';
  if (requestKind === 'plan_scenario') {
    const requestInput = extractRequestInput(prompt);
    const modeValue = /Mode:\s*direct_testing/.test(prompt) ? 'direct_testing' : 'tdd';
    const docs = Array.isArray(requestInput.docs) ? requestInput.docs : [];
    const targetIds = Array.isArray(requestInput.scenario_ids)
      ? requestInput.scenario_ids.filter((id) => typeof id === 'string' && id.length > 0)
      : [];
    const docRefs = buildDocsSourceRefs(docs);
    const openQuestions = modeValue === 'tdd' && docRefs.length === 0
      ? ['No MCP docs were provided; confirm expected behavior before implementation.']
      : [];
    const evidence = modeValue === 'direct_testing'
      ? ['Observed via Playwright against configured test_assets.yaml UI/API assets']
      : [];
    const sourceRefs = modeValue === 'tdd'
      ? docRefs.length > 0 ? docRefs : ['project-description']
      : ['observed-runtime-behavior'];

    const makeScenario = (index, targetId) => {
      const surface = modeValue === 'direct_testing'
        ? index % 2 === 0 ? 'ui' : 'api'
        : 'api';
      const prefix = modeValue === 'tdd' ? 'Contract' : 'Observed';
      if (targetId) {
        return {
          id: targetId,
          title: `${prefix}: updated flow for ${targetId}`,
          description: `Updated scenario for ${targetId} via deterministic fake Pi.`,
          mode: modeValue,
          surface,
          contract: {
            preconditions: [`Application reachable through configured test_assets.yaml assets (${targetId})`],
            steps: ['Exercise the updated requested flow', 'Inspect the observable response/UI state'],
            expected_result: `Updated expected result for ${targetId}`,
          },
          sourceRefs,
          evidence,
          openQuestions,
        };
      }
      const base = index === 0
        ? {
            title: `${prefix}: ${modeValue === 'tdd' ? 'create a note succeeds' : 'observe note creation flow'}`,
            description: 'Scenario generated by the deterministic fake Pi CLI.',
            steps: modeValue === 'tdd'
              ? ['POST /notes with a valid title', 'Inspect the response']
              : ['Open the requested flow through configured UI/API assets', 'Create a valid note and inspect the result'],
            expected_result: modeValue === 'tdd'
              ? '201 Created with a generated note id'
              : 'The created note is visible/returned through the running application',
          }
        : {
            title: `${prefix}: ${modeValue === 'tdd' ? 'empty title is rejected' : 'observe validation rejection flow'}`,
            description: 'Validation scenario generated by the deterministic fake Pi CLI.',
            steps: modeValue === 'tdd'
              ? ['POST /notes with an empty title', 'Inspect the response']
              : ['Open the requested flow through configured UI/API assets', 'Submit an invalid note title and inspect the result'],
            expected_result: modeValue === 'tdd'
              ? '422 Unprocessable Entity'
              : 'Validation error is observed and no invalid note is persisted',
          };
      return {
        ...base,
        mode: modeValue,
        surface,
        contract: {
          preconditions: ['Application reachable through configured test_assets.yaml URL'],
          steps: base.steps,
          expected_result: base.expected_result,
        },
        sourceRefs,
        evidence,
        openQuestions,
      };
    };

    const scenarios = targetIds.length > 0
      ? targetIds.map((targetId, index) => makeScenario(index, targetId))
      : [makeScenario(0), makeScenario(1)];
    return {
      summary: `Prepared ${scenarios.length} ${modeValue} scenarios via fake Pi.${summarySuffix}`,
      scenarios,
      tests: [],
      description: null,
      notes: ['fake-pi'],
    };
  }

  if (requestKind === 'create_test') {
    const scenarioId = findScenarioId(prompt);
    if (!scenarioId) {
      return { summary: 'No scenario id found in prompt', scenarios: [], tests: [], description: null, notes: ['fake-pi'] };
    }
    const { relPath, testName } = makeTestFile('generated', scenarioId);
    const retryingValidation = /PREVIOUS ATTEMPT VALIDATION ERRORS/.test(prompt);
    const invalidLink =
      mode === 'link-validation-always' ||
      (mode === 'link-validation-retry' && !retryingValidation);
    const linkedName = invalidLink ? `${testName} (wrong title)` : testName;
    return {
      summary: `Created generated Playwright test for ${scenarioId}.${summarySuffix}`,
      scenarios: [],
      tests: [{ scenarioId, testFile: relPath, testName: linkedName }],
      description: null,
      notes: ['fake-pi'],
      targetScenarioIds: [scenarioId],
      changedFiles: [relPath],
    };
  }

  if (requestKind === 'fix_tests') {
    const scenarioId = findScenarioId(prompt);
    const { relPath, testName } = makeTestFile('fixed', scenarioId);
    const retryingValidation = /PREVIOUS ATTEMPT VALIDATION ERRORS/.test(prompt);
    const invalidLink =
      mode === 'link-validation-always' ||
      (mode === 'link-validation-retry' && !retryingValidation);
    const linkedName = invalidLink ? `${testName} (wrong title)` : testName;
    return {
      summary: `Repaired failing test and added regression coverage.${summarySuffix}`,
      scenarios: [],
      tests: scenarioId ? [{ scenarioId, testFile: relPath, testName: linkedName }] : [],
      description: null,
      notes: ['fake-pi'],
      commandsRun: ['npx playwright test'],
      changedFiles: [relPath],
    };
  }

  if (requestKind === 'update_project_description') {
    const requestInput = extractRequestInput(prompt);
    const rawInput = typeof requestInput.raw_input === 'string' ? requestInput.raw_input : '';
    return {
      summary: `Structured the project description via fake Pi.${summarySuffix}`,
      scenarios: [],
      tests: [],
      description: {
        content: {
          summary: 'Fake Pi structured description',
          goals: ['Describe the demo project'],
          stack: ['Node.js'],
          constraints: ['No credentials in logs'],
          testStrategy: 'Run npx playwright test',
          glossary: [],
          sourceNotes: ['fake-pi'],
          rawInput,
        },
        markdown: `# Fake Pi Project Description\n\nStructured from raw input by deterministic fake Pi.${summarySuffix}\n\nLatest raw input: ${rawInput}\n`,
      },
      notes: ['fake-pi'],
    };
  }

  return { summary: 'Unknown job kind', scenarios: [], tests: [], description: null, notes: ['fake-pi'] };
}

function emitNormalEvents(summary, extraText = '') {
  emit({
    type: 'session',
    version: 3,
    id: sessionIdArg || process.env.FAKE_SESSION_ID || requestId,
    timestamp: new Date().toISOString(),
    cwd: process.cwd(),
  });
  emit({ type: 'agent_start' });
  emit({ type: 'turn_start' });
  emit({
    type: 'tool_execution_start',
    toolCallId: 'call_1',
    toolName: 'read',
    args: { path: 'test_assets.yaml' },
  });
  emit({
    type: 'tool_execution_end',
    toolCallId: 'call_1',
    toolName: 'read',
    result: { content: [{ type: 'text', text: 'tool read placeholder' }] },
    isError: false,
    durationMs: 1,
  });
  emit({
    type: 'message_end',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: `${summary}${extraText}` }],
      stopReason: 'stop',
      timestamp: Date.now(),
    },
  });
  emit({ type: 'turn_end', message: { role: 'assistant', content: [] }, toolResults: [] });
  emit({ type: 'agent_end', messages: [], willRetry: false });
  emit({ type: 'agent_settled', aborted: false });
}

function gitValue(cwd, gitArgs) {
  const result = spawnSync('git', gitArgs, { cwd, encoding: 'utf8' });
  if (result.status !== 0) return null;
  return (result.stdout || '').trim();
}

function writeEnvCapture(extra = {}) {
  const outPath = process.env.FAKE_PI_ENV_OUT;
  const envDir = process.env.FAKE_PI_ENV_DIR;
  if (!outPath && !envDir) return;
  const payload = {
    role,
    cwd: process.cwd(),
    providerArg: args[args.indexOf('--provider') + 1],
    modelArg: args[args.indexOf('--model') + 1],
    sessionDirArg: args[args.indexOf('--session-dir') + 1],
    sessionIdArg: sessionIdArg,
    prompt,
    opencodeApiKey: process.env.OPENCODE_API_KEY,
    anthropicApiKey: process.env.ANTHROPIC_API_KEY,
    piProviderApiKey: process.env.PI_PROVIDER_API_KEY,
    piProviderApiKeyFile: process.env.PI_PROVIDER_API_KEY_FILE,
    mcpAuthToken: process.env.MCP_AUTH_TOKEN,
    mcpAuthTokenFile: process.env.MCP_AUTH_TOKEN_FILE,
    uiUsername: process.env.UI_USERNAME,
    uiPassword: process.env.UI_PASSWORD,
    uiPasswordFile: process.env.UI_PASSWORD_FILE,
    requestId: process.env.AIN_MANAGER_REQUEST_ID,
    requestKind: process.env.AIN_MANAGER_REQUEST_KIND,
    reviewPath: process.env.AIN_MANAGER_REVIEW_PATH,
    workspacePath: process.env.AIN_MANAGER_WORKSPACE_PATH,
    testAssetsPath: process.env.AIN_MANAGER_TEST_ASSETS_PATH,
    attempt: process.env.AIN_MANAGER_ATTEMPT,
    processAttempt: process.env.AIN_MANAGER_PROCESS_ATTEMPT,
    branch: (() => {
      try {
        return gitValue(process.cwd(), ['rev-parse', '--abbrev-ref', 'HEAD']);
      } catch {
        return null;
      }
    })(),
    head: (() => {
      try {
        return gitValue(process.cwd(), ['rev-parse', 'HEAD']);
      } catch {
        return null;
      }
    })(),
    files: fs.existsSync(process.cwd()) ? fs.readdirSync(process.cwd()).sort() : [],
    testAssetsMode: fs.existsSync(path.join(process.cwd(), 'test_assets.yaml'))
      ? ((fs.statSync(path.join(process.cwd(), 'test_assets.yaml')).mode & 0o777).toString(8))
      : null,
    ...extra,
  };
  const text = JSON.stringify(payload, null, 2);
  if (outPath) fs.writeFileSync(outPath, text, 'utf8');
  if (envDir) {
    fs.mkdirSync(envDir, { recursive: true });
    const name = `${role}-${sessionIdArg || `${requestId}-attempt-${attempt}-p${processAttempt}`}.json`;
    fs.writeFileSync(path.join(envDir, name), text, 'utf8');
  }
}

function nextArchitectAction() {
  const planFile = process.env.FAKE_PI_ARCHITECT_PLAN_FILE;
  if (planFile && fs.existsSync(planFile)) {
    const raw = JSON.parse(fs.readFileSync(planFile, 'utf8'));
    const actions = Array.isArray(raw) ? raw : Array.isArray(raw?.actions) ? raw.actions : [];
    const stateFile = process.env.FAKE_PI_ARCHITECT_STATE_FILE || `${planFile}.state`;
    let state = { calls: 0 };
    try {
      const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (typeof parsed?.calls === 'number') state = parsed;
    } catch {
      // first call
    }
    const safeIndex = actions.length === 0 ? 0 : Math.min(state.calls, actions.length - 1);
    const action = actions[safeIndex] || {};
    state.calls += 1;
    fs.writeFileSync(stateFile, JSON.stringify(state), 'utf8');
    return action;
  }
  const architectMode = process.env.FAKE_PI_ARCHITECT_MODE;
  if (architectMode) {
    if (['approved', 'changes_requested', 'rejected'].includes(architectMode)) {
      return { verdict: architectMode };
    }
    return { mode: architectMode };
  }
  return {};
}

function buildArchitectReview(action) {
  const verdict = action.verdict || 'approved';
  const summary =
    action.summary ||
    (verdict === 'approved'
      ? `Architect reviewed ${requestKind} attempt ${attempt} and approved the E2E test changes.`
      : verdict === 'changes_requested'
        ? `Architect requested changes for ${requestKind} attempt ${attempt}.`
        : `Architect rejected ${requestKind} attempt ${attempt} after fundamental problems.`);
  let findings = Array.isArray(action.findings) ? action.findings : null;
  if (!findings) {
    if (verdict === 'changes_requested') {
      findings = [
        {
          severity: 'warning',
          file: 'tests/test-assets.spec.ts',
          message:
            action.message ||
            `Address the review finding before approval (${requestKind} attempt ${attempt}).`,
        },
      ];
    } else if (verdict === 'rejected') {
      findings = [
        {
          severity: 'blocker',
          file: 'tests/test-assets.spec.ts',
          message:
            action.message ||
            `Fundamental issue: the worker output does not satisfy the request (${requestKind} attempt ${attempt}).`,
        },
      ];
    } else {
      findings = [];
    }
  }
  const review = { verdict, summary, findings };
  if (action.leakSecret) {
    const secrets = readSecrets();
    const secret = secrets[0] || 'demo-secret';
    review.summary = `${review.summary} leaked=${secret}`;
  }
  if (action.rawReview !== undefined) return action.rawReview;
  return review;
}

function runArchitectTestCommand(action) {
  if (typeof action.runCommand !== 'string' || !action.runCommand.trim()) return;
  spawnSync(action.runCommand, {
    cwd: process.cwd(),
    shell: true,
    encoding: 'utf8',
    env: { ...process.env },
  });
}

function mutateArchitectWorkspace(action) {
  if (!action.mutateWorkspace) return;
  const target = path.join(process.cwd(), 'tests', `architect-mutation-${requestId}.txt`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `architect touched ${requestId} attempt ${attempt}\n`, 'utf8');
  if (action.mutateCommit) {
    spawnSync('git', ['add', '-A'], { cwd: process.cwd(), encoding: 'utf8' });
    spawnSync(
      'git',
      [
        '-c',
        'user.name=Fake Architect',
        '-c',
        'user.email=architect@example.local',
        'commit',
        '-m',
        `architect detached mutation ${requestId}`,
      ],
      { cwd: process.cwd(), encoding: 'utf8' },
    );
  }
}

async function emitArchitectHang() {
  emit({
    type: 'session',
    version: 3,
    id: sessionIdArg || process.env.FAKE_SESSION_ID || requestId,
    timestamp: new Date().toISOString(),
    cwd: process.cwd(),
  });
  emit({ type: 'agent_start' });
  emit({ type: 'message_start', message: { role: 'assistant', content: [], stopReason: 'pending' } });
  const child = spawn('sleep', ['60'], { stdio: 'ignore' });
  const pidFile = process.env.FAKE_PI_ARCHITECT_PID_FILE || process.env.FAKE_PI_PID_FILE;
  if (pidFile) {
    fs.mkdirSync(path.dirname(pidFile), { recursive: true });
    fs.writeFileSync(
      pidFile,
      JSON.stringify({ pid: process.pid, childPid: child.pid }),
      'utf8',
    );
  }
  await new Promise(() => {});
}

async function runArchitect() {
  const action = nextArchitectAction();
  const effectiveMode = action.mode || 'success';
  writeEnvCapture();
  mutateArchitectWorkspace(action);
  runArchitectTestCommand(action);
  if (effectiveMode === 'hang') {
    await emitArchitectHang();
    return;
  }
  const secrets = readSecrets();
  if (effectiveMode === 'nonzero') {
    const review = buildArchitectReview(action);
    emitNormalEvents(review.summary);
    writeReview(review);
    process.stderr.write('fake architect exiting nonzero\n');
    process.exit(7);
  }
  if (effectiveMode === 'missing-result' || effectiveMode === 'missing-review') {
    emitNormalEvents('fake architect omitted review.json');
    process.stderr.write('fake architect omitted review.json\n');
    return;
  }
  if (effectiveMode === 'invalid-result' || effectiveMode === 'invalid-review') {
    emitNormalEvents('fake architect wrote invalid review.json');
    writeReview('{ not valid json');
    return;
  }
  if (effectiveMode === 'schema-invalid') {
    emitNormalEvents('fake architect wrote schema-invalid review.json');
    writeReview({ verdict: 'approved', summary: '', findings: [] });
    return;
  }
  if (effectiveMode === 'stop-error') {
    writeReview(buildArchitectReview(action));
    emit({
      type: 'session',
      version: 3,
      id: sessionIdArg || requestId,
      timestamp: new Date().toISOString(),
      cwd: process.cwd(),
    });
    emit({ type: 'agent_start' });
    emit({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'partial architect response' }],
        stopReason: 'error',
        errorMessage: 'simulated architect provider failure',
      },
    });
    emit({ type: 'agent_settled', aborted: false });
    process.stderr.write('fake architect assistant error\n');
    return;
  }
  if (effectiveMode === 'aborted-settled') {
    const review = buildArchitectReview(action);
    emitNormalEvents(review.summary);
    writeReview(review);
    emit({ type: 'agent_settled', aborted: true });
    return;
  }
  const review = buildArchitectReview(action);
  if (effectiveMode === 'secret-review' || action.leakSecret) {
    const leaked = buildArchitectReview({ ...action, leakSecret: true });
    emitNormalEvents(leaked.summary);
    writeReview(leaked);
    return;
  }
  emitNormalEvents(review.summary);
  writeReview(review);
  if (effectiveMode === 'stderr-secret') {
    process.stderr.write(
      `fake architect accidentally printed credential ${secrets[0] || 'none'}\n`,
    );
  } else {
    process.stderr.write(`fake architect completed ${requestKind} review for ${requestId}\n`);
  }
}

async function runWorker() {
  if (mode === 'env-capture') {
    writeEnvCapture();
  }

  if (mode === 'invalid-line') {
    process.stdout.write('this is not json\n');
  }

  const result = buildResult();

  if (mode === 'unicode') {
    emitNormalEvents(result.summary, '\nline with \u2028 separator');
    writeResult(result);
    process.stderr.write('fake pi unicode run complete\n');
    return;
  }

  if (mode === 'nonzero') {
    emitNormalEvents(result.summary);
    writeResult(result);
    process.stderr.write('fake pi exiting nonzero\n');
    process.exit(7);
  }

  if (mode === 'missing-result') {
    emitNormalEvents(result.summary);
    process.stderr.write('fake pi omitted result.json\n');
    return;
  }

  if (mode === 'invalid-result') {
    emitNormalEvents(result.summary);
    fs.mkdirSync(path.dirname(resultPath), { recursive: true });
    fs.writeFileSync(resultPath, '{ not valid json', 'utf8');
    return;
  }

  if (mode === 'schema-invalid') {
    emitNormalEvents(result.summary);
    writeResult({ summary: '', scenarios: 'not-an-array' });
    return;
  }

  if (mode === 'stop-error') {
    writeResult(result);
    emit({ type: 'session', version: 3, id: sessionIdArg || requestId, timestamp: new Date().toISOString(), cwd: process.cwd() });
    emit({ type: 'agent_start' });
    emit({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'partial response' }],
        stopReason: 'error',
        errorMessage: 'simulated provider failure',
      },
    });
    emit({ type: 'agent_settled', aborted: false });
    process.stderr.write('fake pi assistant error\n');
    return;
  }

  if (mode === 'aborted-settled') {
    writeResult(result);
    emitNormalEvents(result.summary);
    emit({ type: 'agent_settled', aborted: true });
    return;
  }

  if (mode === 'stderr-secret') {
    const secrets = readSecrets();
    emitNormalEvents(result.summary);
    writeResult(result);
    process.stderr.write(`fake pi accidentally printed credential ${secrets[0] || 'none'}\n`);
    return;
  }

  if (mode === 'provider-stderr-secret') {
    const providerSecret = process.env.OPENCODE_API_KEY || process.env.OPENAI_API_KEY || '';
    emitNormalEvents(result.summary);
    writeResult(result);
    process.stderr.write(`fake pi provider stderr leak=${providerSecret}\n`);
    return;
  }

  if (mode === 'provider-result-secret') {
    const providerSecret = process.env.OPENCODE_API_KEY || process.env.OPENAI_API_KEY || '';
    const resultWithSecret = {
      ...result,
      notes: [`provider-leak=${providerSecret}`],
    };
    emitNormalEvents(result.summary);
    writeResult(resultWithSecret);
    return;
  }

  if (mode === 'result-secret') {
    const secrets = readSecrets();
    const resultWithSecret = { ...result, notes: [`leaked=${secrets[0] || 'none'}`] };
    emitNormalEvents(result.summary);
    writeResult(resultWithSecret);
    return;
  }

  if (mode === 'test-file-secret') {
    const secrets = readSecrets();
    const leakedPath = path.join(workspacePath, 'tests', `leaked-${requestId}.spec.ts`);
    fs.mkdirSync(path.dirname(leakedPath), { recursive: true });
    fs.writeFileSync(leakedPath, `// leaked ${secrets[0] || 'none'}\n`, 'utf8');
    emitNormalEvents(result.summary);
    writeResult(result);
    return;
  }

  emitNormalEvents(result.summary);
  writeResult(result);
  process.stderr.write(`fake pi completed ${requestKind} for ${requestId}\n`);
  writeEnvCapture({
    resultPath,
    workspaceFiles: fs.existsSync(workspacePath)
      ? fs.readdirSync(workspacePath).sort()
      : [],
  });
}

async function main() {
  if (mode === 'hang' || mode === '__architect__') {
    if (mode === 'hang') {
      emit({ type: 'session', version: 3, id: sessionIdArg || requestId, timestamp: new Date().toISOString(), cwd: process.cwd() });
      emit({ type: 'agent_start' });
      emit({ type: 'message_start', message: { role: 'assistant', content: [], stopReason: 'pending' } });
      const child = spawn('sleep', ['60'], { stdio: 'ignore' });
      const pidFile = process.env.FAKE_PI_PID_FILE;
      if (pidFile) {
        fs.mkdirSync(path.dirname(pidFile), { recursive: true });
        fs.writeFileSync(pidFile, JSON.stringify({ pid: process.pid, childPid: child.pid }), 'utf8');
      }
      await new Promise(() => {});
      return;
    }
  }

  if (process.env.FAKE_PI_MODE === 'concurrency-check' || process.env.FAKE_PI_CONCURRENCY === '1') {
    const statePath = process.env.FAKE_PI_STATE_FILE;
    if (statePath) {
      let state = { active: 0, maxActive: 0, starts: [] };
      try {
        state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      } catch {
        // first invocation
      }
      state.active += 1;
      state.maxActive = Math.max(state.maxActive, state.active);
      state.starts.push({ requestId, role, sessionId: sessionIdArg, active: state.active });
      fs.writeFileSync(statePath, JSON.stringify(state), 'utf8');
      await new Promise((resolve) => setTimeout(resolve, 250));
      state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      state.active -= 1;
      fs.writeFileSync(statePath, JSON.stringify(state), 'utf8');
    }
  }

  if (role === 'architect') {
    await runArchitect();
    return;
  }
  await runWorker();
}

main().catch((error) => {
  process.stderr.write(`fake pi crashed: ${error?.stack || error}\n`);
  process.exit(1);
});
