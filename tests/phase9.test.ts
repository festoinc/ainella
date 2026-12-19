import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MAX_ARTIFACT_PREVIEW_BYTES } from '../src/artifactContent.js';
import {
  createProject,
  createRequest,
  getArtifacts,
  getRequest,
  insertScenario,
  makeId,
  persistArtifacts,
} from '../src/db.js';
import { configureLogger, configureLoggerFromConfig } from '../src/logger.js';
import { DEFAULT_TEST_ASSET_ALLOWED_HOSTS } from '../src/security.js';
import {
  authHeaders,
  cleanups,
  connectMcp,
  createLogCapture,
  createTestRuntime,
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
  configureLogger({ level: 'silent', format: 'json', secrets: [], stream: process.stdout });
  await runCleanups();
});

async function apiError(res: Response) {
  const body = (await res.json()) as any;
  expect(body.error, JSON.stringify(body)).toBeTruthy();
  expect(typeof body.error.code).toBe('string');
  expect(typeof body.error.message).toBe('string');
  return body.error as { code: string; message: string; details?: any };
}

interface SseFrame {
  id?: string;
  event?: string;
  data?: string;
  comment?: string;
  raw: string;
}

async function openSse(
  base: string,
  options: { headers?: Record<string, string> } = {},
) {
  const controller = new AbortController();
  const res = await fetch(`${base}/api/stream`, {
    headers: { Accept: 'text/event-stream', ...authHeaders(), ...(options.headers || {}) },
    signal: controller.signal,
  });
  const frames: SseFrame[] = []
  if (!res.ok || !res.body) {
    return {
      res,
      frames,
      controller,
      isClosed: () => true,
      close: async () => controller.abort(),
      waitForFrame: async () => {
        throw new Error(`SSE failed with status ${res.status}`);
      },
    };
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let closed = false;

  const parseFrame = (raw: string) => {
    const frame: SseFrame = { raw };
    const data: string[] = [];
    for (const rawLine of raw.split('\n')) {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (!line) continue;
      if (line.startsWith(':')) {
        frame.comment = line.slice(1).trim();
        continue;
      }
      const index = line.indexOf(':');
      const field = index >= 0 ? line.slice(0, index) : line;
      let value = index >= 0 ? line.slice(index + 1) : '';
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'id') frame.id = value;
      else if (field === 'event') frame.event = value;
      else if (field === 'data') data.push(value);
      else if (field === 'retry') frame.raw = `${frame.raw}`;
    }
    if (data.length > 0) frame.data = data.join('\n');
    frames.push(frame);
  };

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
          if (raw.trim()) parseFrame(raw);
          separator = buffer.indexOf('\n\n');
        }
      }
    } catch {
      // abort/disconnect errors are expected during test cleanup
    } finally {
      closed = true;
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }
  })();

  const waitForFrame = async (predicate: (frame: SseFrame) => boolean, timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = frames.find(predicate);
      if (found) return found;
      if (closed) break;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    throw new Error(
      `Timed out waiting for SSE frame. Saw: ${frames.map((frame) => frame.raw).join(' | ')}`,
    );
  };

  const close = async () => {
    controller.abort();
    try {
      await reader.cancel();
    } catch {
      // ignore
    }
    await Promise.race([
      pump,
      new Promise((resolve) => setTimeout(resolve, 250)),
    ]);
  };

  return { res, frames, controller, isClosed: () => closed, close, waitForFrame };
}

function insertArtifactRow(
  db: any,
  row: {
    id?: string;
    requestId: string | null;
    projectId?: string | null;
    kind: string;
    title: string;
    path: string;
    createdAt?: string;
  },
): string {
  const id = row.id || makeId('art');
  db.prepare(
    `INSERT INTO artifacts (id, request_id, project_id, kind, title, path, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    row.requestId,
    row.projectId === undefined ? 'prj_test_app' : row.projectId,
    row.kind,
    row.title,
    row.path,
    row.createdAt || new Date().toISOString(),
  );
  return id;
}

describe('Phase 9 artifact content API and security', () => {
  it('serves bounded redacted text/JSON previews, rejects escapes/binary/missing and lists filters', async () => {
    const capture = createLogCapture();
    const { runtime, dir } = await createTestRuntime({ workerEnabled: false });
    configureLoggerFromConfig(runtime.config, { stream: capture.stream });
    const base = await startServer(runtime);
    const db = runtime.db;
    const artifactsDir = runtime.config.artifactsDir;

    const request1 = createRequest(db, {
      id: 'req_phase9_content',
      projectId: 'prj_test_app',
      kind: 'plan_scenario',
      mode: 'tdd',
      input: { request: 'phase9 content request secret body' },
      maxAttempts: 1,
    });
    const request2 = createRequest(db, {
      id: 'req_phase9_other',
      projectId: 'prj_test_app',
      kind: 'create_test',
      input: { request: 'phase9 other request' },
      maxAttempts: 1,
    });

    const bodyMarker = 'ARTIFACT_UNIQUE_BODY_MARKER_PHASE9';
    const secretText =
      `marker=${bodyMarker}\n` +
      `ui=${runtime.config.uiPassword}\n` +
      `mcp=${runtime.config.mcpAuthToken}\n` +
      `provider=${runtime.config.piProviderApiKey}\n` +
      `asset-user=fixture@example.com asset-pass=fixture-password asset-token=fixture-token`;
    persistArtifacts(
      db,
      request1.id,
      request1.projectId,
      [
        { kind: 'result', title: 'Secret text result', path: 'result.txt', content: secretText },
        {
          kind: 'review_json',
          title: 'JSON review',
          path: 'review.json',
          content: JSON.stringify(
            {
              summary: 'json artifact',
              password: runtime.config.uiPassword,
              rawAsset: 'fixture-password',
              marker: 'JSON_ARTIFACT_MARKER',
            },
            null,
            2,
          ),
        },
        {
          kind: 'test_output',
          title: 'Large output',
          path: 'large.txt',
          content: 'L'.repeat(MAX_ARTIFACT_PREVIEW_BYTES + 4096),
        },
      ],
      artifactsDir,
    );

    // Binary, directory, missing, traversal and symlink-escape artifact rows.
    const reqDir = path.join(artifactsDir, request1.id);
    const binaryPath = path.join(reqDir, 'binary.dat');
    fs.writeFileSync(binaryPath, Buffer.from([0x41, 0x00, 0x42, 0x43]));
    const binaryId = insertArtifactRow(db, {
      requestId: request1.id,
      kind: 'binary',
      title: 'Binary artifact',
      path: binaryPath,
    });

    const outsidePath = path.join(dir, 'outside-secret-file.txt');
    fs.writeFileSync(outsidePath, 'OUTSIDE_SECRET_CONTENT_NEVER_SERVED', 'utf8');
    const outsideId = insertArtifactRow(db, {
      requestId: request1.id,
      kind: 'escape',
      title: 'Outside absolute',
      path: outsidePath,
    });

    const symlinkPath = path.join(reqDir, 'escape-link.txt');
    fs.symlinkSync(outsidePath, symlinkPath);
    const symlinkId = insertArtifactRow(db, {
      requestId: request1.id,
      kind: 'escape',
      title: 'Outside symlink',
      path: symlinkPath,
    });

    const traversalId = insertArtifactRow(db, {
      requestId: request1.id,
      kind: 'escape',
      title: 'Traversal',
      path: '../outside-secret-file.txt',
    });

    const missingFileId = insertArtifactRow(db, {
      requestId: request1.id,
      kind: 'missing',
      title: 'Missing file',
      path: path.join(reqDir, 'does-not-exist.log'),
    });

    const dirPath = path.join(reqDir, 'directory.dat');
    fs.mkdirSync(dirPath, { recursive: true });
    const directoryId = insertArtifactRow(db, {
      requestId: request1.id,
      kind: 'directory',
      title: 'Directory path',
      path: dirPath,
    });

    // Additional note artifacts for filtering/pagination.
    const noteArtifacts = Array.from({ length: 7 }, (_, index) => ({
      kind: 'note',
      title: index === 3 ? 'Note with Needle in title' : `Note artifact ${index}`,
      path: `notes/note-${index}.txt`,
      content: `note body ${index}`,
    }));
    persistArtifacts(db, request2.id, request2.projectId, noteArtifacts, artifactsDir);

    const allArtifacts = getArtifacts(db, { projectId: request1.projectId });
    const byTitle = (title: string) => allArtifacts.find((item) => item.title === title)!;

    // Auth required for content.
    const noAuth = await fetch(`${base}/api/artifacts/${byTitle('Secret text result').id}/content`);
    expect(noAuth.status).toBe(401);
    expect(noAuth.headers.get('www-authenticate')).toMatch(/^Basic/);

    const textRes = await fetch(`${base}/api/artifacts/${byTitle('Secret text result').id}/content`, {
      headers: authHeaders(),
    });
    expect(textRes.status).toBe(200);
    expect(textRes.headers.get('cache-control')).toBe('no-store');
    const textBody = (await textRes.json()) as any;
    expect(textBody.artifact.id).toBe(byTitle('Secret text result').id);
    expect(textBody.truncated).toBe(false);
    expect(textBody.totalBytes).toBe(Buffer.byteLength(secretText, 'utf8'));
    expect(textBody.bytesRead).toBe(textBody.totalBytes);
    expect(textBody.isJson).toBe(false);
    expect(textBody.content).toContain(bodyMarker);
    expect(textBody.content).toContain('[REDACTED]');
    for (const secret of [
      runtime.config.uiPassword,
      runtime.config.mcpAuthToken,
      runtime.config.piProviderApiKey,
      'fixture-password',
      'fixture-token',
      'fixture@example.com',
    ]) {
      expect(JSON.stringify(textBody)).not.toContain(secret);
    }

    // JSON is valid, detected and redacted.
    const jsonRes = await fetch(`${base}/api/artifacts/${byTitle('JSON review').id}/content`, {
      headers: authHeaders(),
    });
    expect(jsonRes.status).toBe(200);
    const jsonBody = (await jsonRes.json()) as any;
    expect(jsonBody.isJson).toBe(true);
    expect(jsonBody.content).toContain('JSON_ARTIFACT_MARKER');
    expect(jsonBody.content).not.toContain(runtime.config.uiPassword);
    expect(jsonBody.content).not.toContain('fixture-password');
    expect(() => JSON.parse(jsonBody.content)).not.toThrow();

    // Large file truncates at the 1 MiB preview cap.
    const largeRes = await fetch(`${base}/api/artifacts/${byTitle('Large output').id}/content`, {
      headers: authHeaders(),
    });
    expect(largeRes.status).toBe(200);
    const largeBody = (await largeRes.json()) as any;
    expect(largeBody.truncated).toBe(true);
    expect(largeBody.totalBytes).toBe(MAX_ARTIFACT_PREVIEW_BYTES + 4096);
    expect(largeBody.bytesRead).toBe(MAX_ARTIFACT_PREVIEW_BYTES);
    expect(largeBody.content.length).toBe(MAX_ARTIFACT_PREVIEW_BYTES);

    // Binary -> clear structured error, not garbage content.
    const binaryRes = await fetch(`${base}/api/artifacts/${binaryId}/content`, {
      headers: authHeaders(),
    });
    expect(binaryRes.status).toBe(400);
    const binaryErr = await apiError(binaryRes);
    expect(binaryErr.code).toBe('VALIDATION_ERROR');
    expect(binaryErr.message).toMatch(/binary/i);

    // Missing artifact ID and every escape/missing/non-regular case -> generic 404.
    const missingArtifact = await fetch(`${base}/api/artifacts/art_missing_phase9/content`, {
      headers: authHeaders(),
    });
    expect(missingArtifact.status).toBe(404);
    expect((await apiError(missingArtifact)).code).toBe('NOT_FOUND');
    for (const artifactId of [outsideId, symlinkId, traversalId, missingFileId, directoryId]) {
      const res = await fetch(`${base}/api/artifacts/${artifactId}/content`, {
        headers: authHeaders(),
      });
      expect(res.status, artifactId).toBe(404);
      const bodyText = await res.text();
      expect(bodyText, artifactId).not.toContain('OUTSIDE_SECRET_CONTENT_NEVER_SERVED');
      expect(bodyText, artifactId).not.toContain('outside-secret-file');
      expect(bodyText, artifactId).not.toContain(artifactsDir);
      const parsed = JSON.parse(bodyText);
      expect(parsed.error.code).toBe('NOT_FOUND');
    }

    // Content/body marker and secrets never appear in logs.
    const logs = capture.lines.join('\n');
    expect(logs).not.toContain(bodyMarker);
    expect(logs).not.toContain(runtime.config.uiPassword);
    expect(logs).not.toContain(runtime.config.piProviderApiKey);
    expect(logs).not.toContain('OUTSIDE_SECRET_CONTENT_NEVER_SERVED');

    // Artifact list filtering: kind, requestId, q, combined with cursor pagination.
    const filteredFull = (await (
      await fetch(
        `${base}/api/artifacts?kind=note&requestId=${request2.id}&q=NOTE&limit=100`,
        { headers: authHeaders() },
      )
    ).json()) as any;
    expect(filteredFull.artifacts).toHaveLength(7);
    expect(filteredFull.has_more).toBe(false);
    expect(filteredFull.next_cursor).toBeNull();

    const paged: string[] = [];
    let cursor: string | null = null;
    for (let guard = 0; guard < 20; guard += 1) {
      const query = `/api/artifacts?kind=note&requestId=${request2.id}&q=note&limit=2${
        cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''
      }`;
      const page = (await (
        await fetch(`${base}${query}`, { headers: authHeaders() })
      ).json()) as any;
      expect(typeof page.has_more).toBe('boolean');
      expect(page.artifacts).toBeInstanceOf(Array);
      paged.push(...page.artifacts.map((artifact: any) => artifact.id));
      if (!page.has_more) {
        expect(page.next_cursor).toBeNull();
        break;
      }
      expect(typeof page.next_cursor).toBe('string');
      cursor = page.next_cursor;
    }
    expect(paged).toEqual(filteredFull.artifacts.map((artifact: any) => artifact.id));
    expect(new Set(paged).size).toBe(paged.length);

    const qByTitle = (await (
      await fetch(`${base}/api/artifacts?q=needle`, { headers: authHeaders() })
    ).json()) as any;
    expect(qByTitle.artifacts).toHaveLength(1);
    expect(qByTitle.artifacts[0].title).toContain('Needle');

    const qByPath = (await (
      await fetch(`${base}/api/artifacts?q=${encodeURIComponent('note-3.txt')}`, {
        headers: authHeaders(),
      })
    ).json()) as any;
    expect(qByPath.artifacts).toHaveLength(1);
    expect(qByPath.artifacts[0].path).toContain('note-3.txt');

    // Invalid new params -> structured VALIDATION_ERROR.
    for (const query of [
      'kind=',
      'kind=bad%20%20kind',
      'kind=a%20b',
      'requestId=has%20space',
      `requestId=${'r'.repeat(201)}`,
      `q=${'q'.repeat(201)}`,
      'kind=a&kind=b',
      'q=a&q=b',
    ]) {
      const res = await fetch(`${base}/api/artifacts?${query}`, { headers: authHeaders() });
      expect(res.status, query).toBe(400);
      expect((await apiError(res)).code).toBe('VALIDATION_ERROR');
    }

    // Parameterized search cannot inject SQL.
    const injection = (await (
      await fetch(`${base}/api/artifacts?q=${encodeURIComponent("' OR 1=1 --")}`, {
        headers: authHeaders(),
      })
    ).json()) as any;
    expect(injection.artifacts).toEqual([]);
  });
});

describe('Phase 9 server-side filters and pagination', () => {
  it('filters scenarios, requests and test runs with validated params and stable cursor pages', async () => {
    const { runtime } = await createTestRuntime({ workerEnabled: false });
    const base = await startServer(runtime);
    const db = runtime.db;
    const { call } = await connectMcp(base);

    // Scenarios: unique searchable title + mode/surface/coverage combination.
    for (let index = 0; index < 8; index += 1) {
      insertScenario(
        db,
        'prj_test_app',
        {
          title: `Phase9 Needle Scenario ${index}`,
          description: index % 2 === 0 ? 'phase9needle desc even' : 'other description',
          mode: index % 2 === 0 ? 'tdd' : 'direct_testing',
          surface: index % 2 === 0 ? 'ui' : 'api',
          contract: { steps: ['step'], expected_result: 'ok' },
          sourceRefs: [],
          evidence: [],
          openQuestions: [],
        },
        null,
      );
    }

    const scenarioFull = (await (
      await fetch(
        `${base}/api/scenarios?q=PHASE9NEEDLE&mode=tdd&surface=ui&coverage=uncovered&limit=100`,
        { headers: authHeaders() },
      )
    ).json()) as any;
    expect(scenarioFull.scenarios).toHaveLength(4);
    expect(scenarioFull.has_more).toBe(false);
    expect(scenarioFull.next_cursor).toBeNull();
    expect(
      scenarioFull.scenarios.every(
        (scenario: any) =>
          scenario.mode === 'tdd' && scenario.surface === 'ui' && scenario.coverage === 'uncovered',
      ),
    ).toBe(true);

    const scenarioPages: string[] = [];
    let scenarioCursor: string | null = null;
    for (let guard = 0; guard < 20; guard += 1) {
      const query = `/api/scenarios?q=phase9needle&mode=tdd&surface=ui&coverage=uncovered&limit=1${
        scenarioCursor ? `&cursor=${encodeURIComponent(scenarioCursor)}` : ''
      }`;
      const page = (await (
        await fetch(`${base}${query}`, { headers: authHeaders() })
      ).json()) as any;
      scenarioPages.push(...page.scenarios.map((scenario: any) => scenario.id));
      if (!page.has_more) {
        expect(page.next_cursor).toBeNull();
        break;
      }
      scenarioCursor = page.next_cursor;
    }
    expect(scenarioPages).toEqual(scenarioFull.scenarios.map((scenario: any) => scenario.id));
    expect(new Set(scenarioPages).size).toBe(scenarioPages.length);

    const scenarioMcp = await call('list_scenarios', {
      q: 'phase9needle',
      mode: 'tdd',
      surface: 'ui',
      coverage: 'uncovered',
      limit: 2,
    });
    expect(scenarioMcp.scenarios).toHaveLength(2);
    expect(scenarioMcp.has_more).toBe(true);
    const scenarioMcpNext = await call('list_scenarios', {
      q: 'phase9needle',
      mode: 'tdd',
      surface: 'ui',
      coverage: 'uncovered',
      limit: 2,
      cursor: scenarioMcp.next_cursor,
    });
    expect(scenarioMcpNext.scenarios).toHaveLength(2);
    expect(
      scenarioMcpNext.scenarios.some((scenario: any) =>
        scenarioMcp.scenarios.some((first: any) => first.id === scenario.id),
      ),
    ).toBe(false);

    const scenarioInjection = (await (
      await fetch(`${base}/api/scenarios?q=${encodeURIComponent("' OR 1=1 --")}`, {
        headers: authHeaders(),
      })
    ).json()) as any;
    expect(scenarioInjection.scenarios).toEqual([]);

    // Requests: search over id/kind/summary/error combined with status/kind.
    for (let index = 0; index < 12; index += 1) {
      const kind = index % 2 === 0 ? 'plan_scenario' : 'create_test';
      const status = index % 3 === 0 ? 'queued' : index % 3 === 1 ? 'approved' : 'failed';
      createRequest(db, {
        id: `req_p9_page_${String(index).padStart(2, '0')}`,
        projectId: 'prj_test_app',
        kind,
        mode: kind === 'plan_scenario' ? 'tdd' : null,
        status,
        input: { request: `phase9 request input ${index}` },
        result: { summary: index % 2 === 1 ? `phase9requestneedle summary ${index}` : 'plain summary' },
        error: status === 'failed' ? `phase9requestneedle error ${index}` : null,
        maxAttempts: 1,
        createdAt: new Date(Date.now() + 120_000 - index * 1000).toISOString(),
      });
    }

    const requestFull = (await (
      await fetch(
        `${base}/api/requests?q=PHASE9REQUESTNEEDLE&status=approved&kind=create_test&limit=100`,
        { headers: authHeaders() },
      )
    ).json()) as any;
    expect(requestFull.requests.length).toBeGreaterThanOrEqual(2);
    expect(
      requestFull.requests.every(
        (request: any) =>
          request.status === 'approved' && request.kind === 'create_test' && request.id.startsWith('req_p9_page_'),
      ),
    ).toBe(true);

    const requestPages: string[] = [];
    let requestCursor: string | null = null;
    for (let guard = 0; guard < 20; guard += 1) {
      const query = `/api/requests?q=phase9requestneedle&status=approved&kind=create_test&limit=1${
        requestCursor ? `&cursor=${encodeURIComponent(requestCursor)}` : ''
      }`;
      const page = (await (
        await fetch(`${base}${query}`, { headers: authHeaders() })
      ).json()) as any;
      requestPages.push(...page.requests.map((request: any) => request.id));
      if (!page.has_more) {
        expect(page.next_cursor).toBeNull();
        break;
      }
      requestCursor = page.next_cursor;
    }
    expect(requestPages).toEqual(requestFull.requests.map((request: any) => request.id));

    const requestByError = (await (
      await fetch(`${base}/api/requests?status=failed&q=${encodeURIComponent('NEEDLE error 2')}`, {
        headers: authHeaders(),
      })
    ).json()) as any;
    expect(requestByError.requests).toHaveLength(1);
    expect(requestByError.requests[0].id).toBe('req_p9_page_02');

    const requestMcp = await call('list_requests', {
      q: 'phase9requestneedle',
      status: 'failed',
      kind: 'plan_scenario',
      limit: 2,
    });
    expect(requestMcp.requests.length).toBeGreaterThanOrEqual(1);
    expect(
      requestMcp.requests.every(
        (request: any) => request.status === 'failed' && request.kind === 'plan_scenario',
      ),
    ).toBe(true);

    // Test runs: status, requestId and q over command/request/linked results.
    const runBase = Date.now() + 240_000;
    for (let index = 0; index < 8; index += 1) {
      const runStatus = index % 2 === 0 ? 'passed' : 'failed';
      const requestId = index < 4 ? 'req_run_alpha' : 'req_run_beta';
      const command = index < 4 ? `echo alpha-suite ${index}` : `echo beta-suite ${index}`;
      const runId = `run_p9_${String(index).padStart(2, '0')}`;
      const ts = new Date(runBase - index * 1000).toISOString();
      db.prepare(
        `INSERT INTO test_runs (id, project_id, request_id, command, status, exit_code, output, stderr, duration_ms, started_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(runId, 'prj_test_app', requestId, command, runStatus, runStatus === 'passed' ? 0 : 1, '', '', 10, ts, ts);
      db.prepare(
        `INSERT INTO test_results (test_run_id, scenario_id, test_file, test_name, status)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(
        runId,
        null,
        'tests/linked-zone.spec.ts',
        `phase9 linked zone test ${index}`,
        runStatus,
      );
    }

    const runStatusRes = (await (
      await fetch(`${base}/api/test-runs?status=failed&limit=100`, { headers: authHeaders() })
    ).json()) as any;
    expect(runStatusRes.runs.length).toBeGreaterThanOrEqual(4);
    expect(runStatusRes.runs.every((run: any) => run.status === 'failed')).toBe(true);

    const runRequestRes = (await (
      await fetch(`${base}/api/test-runs?requestId=req_run_alpha&limit=100`, {
        headers: authHeaders(),
      })
    ).json()) as any;
    expect(runRequestRes.runs).toHaveLength(4);
    expect(runRequestRes.runs.every((run: any) => run.requestId === 'req_run_alpha')).toBe(true);

    const runLinkedTestRes = (await (
      await fetch(`${base}/api/test-runs?q=${encodeURIComponent('linked-zon')}&limit=100`, {
        headers: authHeaders(),
      })
    ).json()) as any;
    expect(runLinkedTestRes.runs).toHaveLength(8);

    const runCombinedFull = (await (
      await fetch(
        `${base}/api/test-runs?status=passed&requestId=req_run_alpha&q=${encodeURIComponent('alpha-suite')}&limit=100`,
        { headers: authHeaders() },
      )
    ).json()) as any;
    expect(runCombinedFull.runs).toHaveLength(2);
    expect(
      runCombinedFull.runs.every(
        (run: any) => run.status === 'passed' && run.requestId === 'req_run_alpha',
      ),
    ).toBe(true);

    const runPages: string[] = [];
    let runCursor: string | null = null;
    for (let guard = 0; guard < 20; guard += 1) {
      const query = `/api/test-runs?status=passed&requestId=req_run_alpha&q=alpha-suite&limit=1${
        runCursor ? `&cursor=${encodeURIComponent(runCursor)}` : ''
      }`;
      const page = (await (
        await fetch(`${base}${query}`, { headers: authHeaders() })
      ).json()) as any;
      runPages.push(...page.runs.map((run: any) => run.id));
      if (!page.has_more) {
        expect(page.next_cursor).toBeNull();
        break;
      }
      runCursor = page.next_cursor;
    }
    expect(runPages).toEqual(runCombinedFull.runs.map((run: any) => run.id));

    // Invalid new query params -> structured VALIDATION_ERROR across endpoints.
    for (const pathname of [
      '/api/scenarios?q=' + 'q'.repeat(201),
      '/api/scenarios?mode=nope',
      '/api/scenarios?surface=nope',
      '/api/scenarios?coverage=nope',
      '/api/requests?q=' + 'q'.repeat(201),
      '/api/requests?status=nope',
      '/api/requests?kind=nope',
      '/api/test-runs?status=skipped',
      '/api/test-runs?requestId=bad%20id',
      '/api/test-runs?requestId=' + 'r'.repeat(201),
      '/api/test-runs?q=' + 'q'.repeat(201),
      '/api/test-runs?cursor=not-a-cursor',
    ]) {
      const res = await fetch(`${base}${pathname}`, { headers: authHeaders() });
      expect(res.status, pathname).toBe(400);
      expect((await apiError(res)).code, pathname).toBe('VALIDATION_ERROR');
    }

    // Existing paginated response contract keys remain intact.
    for (const route of ['/api/scenarios', '/api/requests', '/api/test-runs', '/api/artifacts']) {
      const body = (await (
        await fetch(`${base}${route}?limit=2`, { headers: authHeaders() })
      ).json()) as any;
      expect(typeof body.has_more, route).toBe('boolean');
      expect('next_cursor' in body, route).toBe(true);
    }
  });
});

describe('Phase 9 live events and SSE stream', () => {
  it('requires auth, streams lightweight refresh hints, and cleans up on abort and stop', async () => {
    const { runtime } = await createTestRuntime({ workerEnabled: false });
    const base = await startServer(runtime);
    const { call } = await connectMcp(base);

    const unauth = await fetch(`${base}/api/stream`, { headers: { Accept: 'text/event-stream' } });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get('www-authenticate')).toMatch(/^Basic/);

    const sse = await openSse(base);
    expect(sse.res.status).toBe(200);
    expect(sse.res.headers.get('content-type')).toContain('text/event-stream');
    expect(sse.res.headers.get('cache-control')).toBe('no-cache, no-transform');
    expect(sse.res.headers.get('x-accel-buffering')).toBe('no');

    const connectedFrame = await sse.waitForFrame((frame) => frame.comment === 'connected');
    expect(connectedFrame.comment).toBe('connected');
    expect(sse.frames.some((frame) => frame.raw.includes('retry: 3000'))).toBe(true);
    await waitFor(() => runtime.liveEvents.connectionCount() === 1, 2000, 'SSE connection tracked');

    // Request queue mutation emits a lightweight refresh hint with request ID.
    const submitText = 'UNIQUE_LIVE_REQUEST_TEXT_PHASE9';
    const submitted = await call('plan_scenario', {
      mode: 'tdd',
      request: submitText,
    });
    const requestFrame = await sse.waitForFrame((frame) => {
      if (frame.event !== 'refresh' || !frame.data) return false;
      const data = JSON.parse(frame.data);
      return data.resource === 'requests' && data.requestId === submitted.request_id;
    });
    expect(requestFrame.id).toBeTruthy();
    const requestHint = JSON.parse(requestFrame.data!) as Record<string, unknown>;
    expect(Object.keys(requestHint).sort()).toEqual(['requestId', 'resource', 'timestamp']);
    expect(requestHint.resource).toBe('requests');
    expect(requestHint.requestId).toBe(submitted.request_id);
    expect(typeof requestHint.timestamp).toBe('string');
    expect(requestFrame.raw).not.toContain(submitText);
    expect(requestFrame.raw).not.toContain(runtime.config.uiPassword);
    expect(requestFrame.raw).not.toContain(runtime.config.mcpAuthToken);
    expect(requestFrame.raw).not.toContain(runtime.config.piProviderApiKey);

    // Cancellation emits a request hint for the cancelled request.
    const seenBeforeCancel = sse.frames.length;
    const cancelled = await call('cancel_request', { request_id: submitted.request_id });
    expect(cancelled.cancelled).toBe(true);
    await sse.waitForFrame(
      (frame) =>
        frame.event === 'refresh' &&
        Boolean(frame.data) &&
        JSON.parse(frame.data!).resource === 'requests' &&
        JSON.parse(frame.data!).requestId === submitted.request_id &&
        sse.frames.indexOf(frame) >= seenBeforeCancel,
    );

    // Test Assets save emits a test-assets hint with no credential payload.
    const assetsGet = (await (
      await fetch(`${base}/api/test-assets`, { headers: authHeaders() })
    ).json()) as any;
    const seenBeforeSave = sse.frames.length;
    const putRes = await fetch(`${base}/api/test-assets`, {
      method: 'PUT',
      headers: authHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify(assetsGet.config),
    });
    expect(putRes.status).toBe(200);
    const saveFrame = await sse.waitForFrame(
      (frame) =>
        frame.event === 'refresh' &&
        Boolean(frame.data) &&
        JSON.parse(frame.data!).resource === 'test-assets' &&
        sse.frames.indexOf(frame) >= seenBeforeSave,
    );
    expect(saveFrame.raw).not.toContain('fixture-password');
    expect(saveFrame.raw).not.toContain('fixture-token');
    expect(saveFrame.raw).not.toContain(runtime.config.uiPassword);

    // Initial connected status reports server-side live client count.
    const statusRes = await fetch(`${base}/api/status`, { headers: authHeaders() });
    expect(statusRes.status).toBe(200);
    const status = (await statusRes.json()) as any;
    expect(status.live).toMatchObject({ transport: 'sse' });
    expect(status.live.sse_clients).toBeGreaterThanOrEqual(1);
    expect(status.delivery).toMatchObject({
      mode: runtime.config.deliveryMode,
      provider: runtime.config.piProvider,
      model: runtime.config.piModel,
      agent_runner: 'pi',
      target_branch: runtime.config.testRepoBaseBranch,
      remote: null,
    });
    expect(status.recovery_graceful_shutdown).toMatchObject({
      requeues_active_request: true,
      attempt_preserved: true,
    });
    expect(JSON.stringify(status)).not.toContain(runtime.config.uiPassword);
    expect(JSON.stringify(status)).not.toContain(runtime.config.mcpAuthToken);
    expect(JSON.stringify(status)).not.toContain(runtime.config.piProviderApiKey);
    expect(JSON.stringify(status)).not.toContain(runtime.config.dbPath);

    // Explicit client abort removes listeners/connections.
    await sse.close();
    await waitFor(
      () => runtime.liveEvents.connectionCount() === 0 && runtime.liveEvents.listenerCount() === 0,
      3000,
      'SSE cleanup after abort',
    );

    // runtime.stop closes an open stream promptly without hanging.
    const stoppingSse = await openSse(base);
    await stoppingSse.waitForFrame((frame) => frame.comment === 'connected');
    expect(runtime.liveEvents.connectionCount()).toBe(1);
    await runtime.stop();
    expect(runtime.liveEvents.connectionCount()).toBe(0);
    expect(runtime.liveEvents.listenerCount()).toBe(0);
    await waitFor(() => stoppingSse.isClosed(), 3000, 'SSE stream closes on runtime stop');
  });

  it('emits worker lifecycle, review and applied-output hints through the shared bus', async () => {
    const { runtime } = await createTestRuntime({
      workerEnabled: true,
      maxAttempts: 1,
      testCommand: `node -e "console.log('phase9 worker live hint test')"`,
    });
    const base = await startServer(runtime);
    runtime.startWorker();
    const hints: Array<{ resource: string; requestId: string | null; timestamp: string }> = [];
    const unsubscribe = runtime.liveEvents.subscribe((hint) => hints.push(hint));
    const { call } = await connectMcp(base);
    const submitted = await call('plan_scenario', {
      mode: 'tdd',
      request: 'phase9 worker live hints unique text',
    });
    await waitFor(
      () => getRequest(runtime.db, submitted.request_id)?.status === 'approved',
      15_000,
      'worker request approved',
    );
    await waitFor(
      () => hints.some((hint) => hint.resource === 'scenarios'),
      2000,
      'applied output hint',
    );
    expect(
      hints.some(
        (hint) => hint.resource === 'requests' && hint.requestId === submitted.request_id,
      ),
    ).toBe(true);
    expect(hints.some((hint) => hint.resource === 'status')).toBe(true);
    expect(hints.some((hint) => hint.resource === 'scenarios')).toBe(true);
    for (const hint of hints) {
      expect(Object.keys(hint).sort()).toEqual(['requestId', 'resource', 'timestamp']);
    }
    const serialized = JSON.stringify(hints);
    expect(serialized).not.toContain(runtime.config.uiPassword);
    expect(serialized).not.toContain(runtime.config.mcpAuthToken);
    expect(serialized).not.toContain(runtime.config.piProviderApiKey);
    expect(serialized).not.toContain('phase9 worker live hints unique text');
    unsubscribe();
  });

  it('charges the stream connection as a single API rate-limit request, not a continuous poll', async () => {
    const { runtime } = await createTestRuntime({
      workerEnabled: false,
      rateLimitApiPerMinute: 2,
    });
    const base = await startServer(runtime);
    const sse = await openSse(base);
    await sse.waitForFrame((frame) => frame.comment === 'connected');
    const firstApi = await fetch(`${base}/api/status`, { headers: authHeaders() });
    expect(firstApi.status).toBe(200);
    await firstApi.json();
    const secondApi = await fetch(`${base}/api/status`, { headers: authHeaders() });
    expect(secondApi.status).toBe(429);
    expect((await apiError(secondApi)).code).toBe('RATE_LIMITED');
    await sse.close();
    await waitFor(() => runtime.liveEvents.connectionCount() === 0, 3000, 'rate-limit SSE cleanup');
  });
});
