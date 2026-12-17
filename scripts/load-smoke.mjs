#!/usr/bin/env node
/**
 * Optional dependency-free load/smoke CLI for a running manager.
 *
 * Submits N MCP plan_scenario requests with configurable concurrency (unique
 * idempotency keys), polls them to terminal state within a bounded timeout,
 * verifies /healthz, /api/status and cursor-paginated /api/requests, and prints
 * a JSON summary. Exits non-zero on any failure. No tokens/passwords are logged.
 */
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const TERMINAL = new Set(['approved', 'rejected', 'failed', 'cancelled']);

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Aborted'));
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      cleanup();
      reject(new Error('Aborted'));
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function basicAuthHeader(username, password) {
  return `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`;
}

function retryAfterMs(response, fallbackMs = 500) {
  const header = response.headers.get('retry-after');
  if (!header) return fallbackMs;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 5000);
  const dateMs = Date.parse(header);
  if (Number.isFinite(dateMs)) return Math.min(Math.max(0, dateMs - Date.now()), 5000);
  return fallbackMs;
}

class RateLimitedError extends Error {
  constructor(message, retryMs) {
    super(message);
    this.name = 'RateLimitedError';
    this.retryMs = retryMs;
  }
}

async function fetchWithRateLimitRetry(fetchImpl, url, init, context) {
  const maxRateLimitRetries = context.maxRateLimitRetries ?? 5;
  for (let attempt = 0; attempt <= maxRateLimitRetries; attempt += 1) {
    const response = await fetchImpl(url, init);
    if (response.status !== 429) return response;
    let body = '';
    try {
      body = await response.text();
    } catch {
      // ignore body read failure
    }
    if (attempt === maxRateLimitRetries) {
      throw new RateLimitedError(
        `${context.label} remained rate-limited (HTTP 429) after ${maxRateLimitRetries} retries`,
        retryAfterMs(response),
      );
    }
    const waitMs = retryAfterMs(response);
    if (context.deadline && Date.now() + waitMs > context.deadline) {
      throw new Error(`${context.label} rate-limited beyond smoke timeout`);
    }
    await sleep(waitMs);
  }
  throw new Error(`${context.label} failed rate-limit handling`);
}

function parseMcpBody(text, contentType) {
  const trimmed = (text || '').trim();
  if (!trimmed) throw new Error('Empty MCP response');
  if (contentType && contentType.includes('text/event-stream')) {
    return parseSseJson(trimmed);
  }
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    return JSON.parse(trimmed);
  }
  if (trimmed.includes('data:')) {
    return parseSseJson(trimmed);
  }
  throw new Error(`Unexpected MCP response format (content-type=${contentType || 'unknown'})`);
}

function parseSseJson(text) {
  const dataLines = [];
  for (const rawLine of text.split(/\r?\n/)) {
    if (rawLine.startsWith('data:')) {
      const value = rawLine.slice(5).trim();
      if (value) dataLines.push(value);
    }
  }
  for (let i = dataLines.length - 1; i >= 0; i -= 1) {
    try {
      return JSON.parse(dataLines[i]);
    } catch {
      // try earlier data lines
    }
  }
  throw new Error('Unable to parse JSON from MCP SSE response');
}

function createMcpClient(options, state) {
  const baseUrl = options.baseUrl.replace(/\/$/, '');
  const token = options.token;
  const fetchImpl = options.fetchImpl ?? fetch;
  const deadline = options.deadline;
  return async function callTool(name, args) {
    const id = ++state.rpcId;
    const response = await fetchWithRateLimitRetry(
      fetchImpl,
      `${baseUrl}/mcp`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      },
      { label: `MCP tool ${name}`, deadline },
    );
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`MCP tool ${name} failed with HTTP ${response.status}`);
    }
    const payload = parseMcpBody(text, response.headers.get('content-type') || '');
    if (payload.error) {
      const code = payload.error.code;
      const message = payload.error.message || 'MCP JSON-RPC error';
      if (code === -32029) {
        throw new RateLimitedError(message, 1000);
      }
      throw new Error(`MCP tool ${name} JSON-RPC error ${code}: ${message}`);
    }
    const result = payload.result || {};
    if (result.isError) {
      const structured = result.structuredContent;
      const error = structured && structured.error ? structured.error : null;
      if (error && error.code === 'RATE_LIMITED') {
        throw new RateLimitedError(error.message || 'rate limited', 1000);
      }
      let message = error ? `${error.code}: ${error.message}` : 'tool returned isError';
      if (!error && Array.isArray(result.content) && result.content[0]?.text) {
        message = String(result.content[0].text).slice(0, 300);
      }
      throw new Error(`MCP tool ${name} error: ${message}`);
    }
    if (result.structuredContent && typeof result.structuredContent === 'object') {
      return result.structuredContent;
    }
    const textContent = Array.isArray(result.content) ? result.content[0]?.text : undefined;
    if (typeof textContent === 'string') {
      try {
        return JSON.parse(textContent);
      } catch {
        return { raw: textContent };
      }
    }
    return result;
  };
}

async function authGetJson(fetchImpl, url, authHeader, context) {
  const response = await fetchWithRateLimitRetry(
    fetchImpl,
    url,
    { headers: { authorization: authHeader, accept: 'application/json' } },
    context,
  );
  let body = null;
  let text = '';
  try {
    text = await response.text();
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return { response, body, text };
}

export async function runLoadSmoke(inputOptions = {}) {
  const options = {
    baseUrl: inputOptions.baseUrl || 'http://127.0.0.1:8787',
    token: inputOptions.token || '',
    username: inputOptions.username || 'admin',
    password: inputOptions.password ?? '',
    requests: inputOptions.requests ?? 5,
    concurrency: inputOptions.concurrency ?? 2,
    timeoutMs: inputOptions.timeoutMs ?? 60_000,
    pollIntervalMs: inputOptions.pollIntervalMs ?? 250,
    pageSize: inputOptions.pageSize ?? 50,
    idempotencyPrefix: inputOptions.idempotencyPrefix || `load-smoke-${randomUUID().slice(0, 8)}`,
    fetchImpl: inputOptions.fetchImpl ?? fetch,
    now: inputOptions.now ?? (() => Date.now()),
  };
  if (!Number.isInteger(options.requests) || options.requests < 1) {
    throw new Error('requests must be a positive integer');
  }
  if (!Number.isInteger(options.concurrency) || options.concurrency < 1) {
    throw new Error('concurrency must be a positive integer');
  }
  if (!Number.isInteger(options.pageSize) || options.pageSize < 1 || options.pageSize > 100) {
    throw new Error('page size must be between 1 and 100');
  }
  if (!options.token) throw new Error('MCP auth token is required');
  if (!options.password) throw new Error('UI username/password are required for status/list checks');

  const started = options.now();
  options.deadline = started + Math.max(1000, options.timeoutMs);
  const fetchImpl = options.fetchImpl;
  const baseUrl = options.baseUrl.replace(/\/$/, '');
  const authHeader = basicAuthHeader(options.username, options.password);
  const failures = [];
  const state = { rpcId: 0 };
  const callTool = createMcpClient(options, state);

  const result = {
    ok: false,
    baseUrl,
    requests: options.requests,
    concurrency: options.concurrency,
    submitted: 0,
    completed: 0,
    approved: 0,
    statuses: {},
    durationMs: 0,
    health: null,
    status: null,
    pagination: null,
    failures,
  };

  // 1. Health check
  {
    const res = await fetchWithRateLimitRetry(
      fetchImpl,
      `${baseUrl}/healthz`,
      { headers: { accept: 'application/json' } },
      { label: 'GET /healthz', deadline: options.deadline },
    );
    let body = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    if (res.status !== 200 || !body || body.status !== 'ok') {
      failures.push(`health check failed: HTTP ${res.status}`);
    }
    result.health = body
      ? {
          status: body.status,
          database: body.database?.status ?? null,
          queue: body.queue ?? null,
        }
      : null;
  }

  // 2. Authenticated status check
  {
    const { response, body } = await authGetJson(
      fetchImpl,
      `${baseUrl}/api/status`,
      authHeader,
      { label: 'GET /api/status', deadline: options.deadline },
    );
    if (response.status !== 200 || !body || body.status !== 'ok') {
      failures.push(`status check failed: HTTP ${response.status}`);
    }
    result.status = body
      ? {
          status: body.status,
          queue_total: body.queue?.total ?? null,
          worker_active: body.worker?.active ?? null,
          delivery_mode: body.delivery?.mode ?? null,
        }
      : null;
  }

  // 3. Concurrent MCP submissions with unique idempotency keys
  const submitted = new Map();
  let nextIndex = 0;
  const submitOne = async (index) => {
    const key = `${options.idempotencyPrefix}-${index}`;
    const payload = await callTool('plan_scenario', {
      mode: 'tdd',
      request: `Load smoke ${options.idempotencyPrefix} item ${index}`,
      idempotency_key: key,
    });
    if (!payload || typeof payload.request_id !== 'string') {
      throw new Error(`Submission ${index} did not return request_id`);
    }
    submitted.set(payload.request_id, payload.status || 'queued');
    result.submitted += 1;
  };
  const workerCount = Math.min(options.concurrency, options.requests);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      for (;;) {
        const current = nextIndex;
        nextIndex += 1;
        if (current >= options.requests) return;
        try {
          await submitOne(current);
        } catch (error) {
          if (error instanceof RateLimitedError) {
            // Brief backoff then retry this index once within the deadline.
            if (Date.now() + error.retryMs <= options.deadline) {
              await sleep(error.retryMs);
              try {
                await submitOne(current);
                continue;
              } catch (retryError) {
                failures.push(
                  `submission ${current} failed: ${retryError instanceof Error ? retryError.message : String(retryError)}`,
                );
                continue;
              }
            }
          }
          failures.push(
            `submission ${current} failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }),
  );

  // 4. Poll submitted requests to terminal state within bounded timeout
  const pending = new Set(submitted.keys());
  while (pending.size > 0 && options.now() < options.deadline) {
    const ids = [...pending];
    for (const requestId of ids) {
      if (options.now() >= options.deadline) break;
      try {
        const { response, body } = await authGetJson(
          fetchImpl,
          `${baseUrl}/api/requests/${encodeURIComponent(requestId)}`,
          authHeader,
          { label: `GET /api/requests/${requestId}`, deadline: options.deadline },
        );
        if (response.status === 200 && body && body.request) {
          const status = body.request.status;
          submitted.set(requestId, status);
          if (TERMINAL.has(status)) pending.delete(requestId);
        } else {
          failures.push(`poll ${requestId} failed: HTTP ${response.status}`);
          pending.delete(requestId);
        }
      } catch (error) {
        failures.push(
          `poll ${requestId} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        pending.delete(requestId);
      }
    }
    if (pending.size === 0) break;
    if (options.now() >= options.deadline) break;
    await sleep(Math.min(options.pollIntervalMs, Math.max(1, options.deadline - options.now())));
  }
  if (pending.size > 0) {
    failures.push(`timed out waiting for ${pending.size} request(s) to finish within ${options.timeoutMs}ms`);
  }
  for (const status of submitted.values()) {
    result.statuses[status] = (result.statuses[status] || 0) + 1;
    if (TERMINAL.has(status)) result.completed += 1;
    if (status === 'approved') result.approved += 1;
  }
  for (const [id, status] of submitted.entries()) {
    if (status !== 'approved') {
      failures.push(`request ${id} finished with status '${status}' instead of 'approved'`);
    }
  }

  // 5. Verify cursor pagination on /api/requests
  let cursor = null;
  let pages = 0;
  const seen = new Set();
  let total = 0;
  const maxPages = 200;
  let paginationOk = true;
  while (pages < maxPages) {
    const query = new URLSearchParams({ limit: String(options.pageSize) });
    if (cursor) query.set('cursor', cursor);
    const { response, body } = await authGetJson(
      fetchImpl,
      `${baseUrl}/api/requests?${query.toString()}`,
      authHeader,
      { label: 'GET /api/requests', deadline: options.deadline },
    );
    if (response.status !== 200 || !body || !Array.isArray(body.requests)) {
      failures.push(`pagination page ${pages + 1} failed: HTTP ${response.status}`);
      paginationOk = false;
      break;
    }
    pages += 1;
    for (const item of body.requests) {
      if (!item || typeof item.id !== 'string') {
        failures.push(`pagination page ${pages} returned malformed request entry`);
        paginationOk = false;
        continue;
      }
      if (seen.has(item.id)) {
        failures.push(`pagination returned duplicate request id ${item.id}`);
        paginationOk = false;
      }
      seen.add(item.id);
      total += 1;
    }
    if (body.requests.length > options.pageSize) {
      failures.push(`pagination page ${pages} exceeded limit ${options.pageSize}`);
      paginationOk = false;
    }
    if (body.has_more) {
      if (!body.next_cursor || typeof body.next_cursor !== 'string') {
        failures.push('pagination has_more=true without next_cursor');
        paginationOk = false;
        break;
      }
      if (body.next_cursor === cursor) {
        failures.push('pagination cursor did not advance');
        paginationOk = false;
        break;
      }
      cursor = body.next_cursor;
    } else {
      if (body.next_cursor !== null && body.next_cursor !== undefined) {
        failures.push('pagination returned next_cursor when has_more is false');
        paginationOk = false;
      }
      cursor = null;
      break;
    }
  }
  if (cursor !== null) {
    failures.push(`pagination did not finish within ${maxPages} pages`);
    paginationOk = false;
  }
  for (const id of submitted.keys()) {
    if (!seen.has(id)) {
      failures.push(`pagination list missing submitted request ${id}`);
      paginationOk = false;
    }
  }
  result.pagination = { pages, total, unique: seen.size, ok: paginationOk };
  result.durationMs = options.now() - started;
  result.ok = failures.length === 0;
  return result;
}

export function parseLoadSmokeArgs(argv = []) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument: ${arg}`);
    const key = arg.slice(2);
    if (key === 'skip-status' || key === 'dry-run') {
      throw new Error(`Unknown option: --${key}`);
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`Option --${key} requires a value`);
    }
    i += 1;
    const mapping = {
      'base-url': 'baseUrl',
      token: 'token',
      username: 'username',
      password: 'password',
      requests: 'requests',
      concurrency: 'concurrency',
      'timeout-seconds': 'timeoutSeconds',
      'poll-interval-ms': 'pollIntervalMs',
      'page-size': 'pageSize',
      'idempotency-prefix': 'idempotencyPrefix',
    };
    if (!(key in mapping)) throw new Error(`Unknown option: --${key}`);
    options[mapping[key]] = value;
  }
  return options;
}

function intOption(value, label) {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${label} must be a positive integer`);
  }
  return parsed;
}

function usage() {
  return `Ainella load/smoke CLI (no external dependencies)

Usage:
  node scripts/load-smoke.mjs --token <MCP_AUTH_TOKEN> --password <UI_PASSWORD> [options]

Options:
  --base-url <url>            Manager base URL (default env MANAGER_URL/LOAD_SMOKE_BASE_URL or http://127.0.0.1:8787)
  --token <token>             MCP bearer token (default env MCP_AUTH_TOKEN)
  --username <name>           Dashboard Basic Auth username (default env UI_USERNAME or admin)
  --password <password>       Dashboard Basic Auth password (default env UI_PASSWORD)
  --requests <n>              Number of plan_scenario requests to submit (default 5)
  --concurrency <n>           Concurrent submissions (default 2)
  --timeout-seconds <n>       Overall bound for submission/poll/list (default 60)
  --poll-interval-ms <ms>     Poll interval (default 250)
  --page-size <n>             Page size 1..100 for /api/requests pagination (default 50)
  --idempotency-prefix <str>  Prefix for unique idempotency keys
  --help                      Show this help

Environment: MANAGER_URL, MCP_AUTH_TOKEN, UI_USERNAME, UI_PASSWORD, LOAD_SMOKE_REQUESTS,
LOAD_SMOKE_CONCURRENCY, LOAD_SMOKE_TIMEOUT_SECONDS
`;
}

export async function runLoadSmokeCli(argv = process.argv.slice(2), env = process.env) {
  try {
    const parsed = parseLoadSmokeArgs(argv);
    if (parsed.help) {
      process.stdout.write(usage());
      return 0;
    }
    const result = await runLoadSmoke({
      baseUrl:
        parsed.baseUrl ||
        env.MANAGER_URL ||
        env.LOAD_SMOKE_BASE_URL ||
        'http://127.0.0.1:8787',
      token: parsed.token || env.MCP_AUTH_TOKEN || '',
      username: parsed.username || env.UI_USERNAME || 'admin',
      password: parsed.password !== undefined ? parsed.password : env.UI_PASSWORD || '',
      requests:
        intOption(parsed.requests, '--requests') ??
        intOption(env.LOAD_SMOKE_REQUESTS, 'LOAD_SMOKE_REQUESTS') ??
        5,
      concurrency:
        intOption(parsed.concurrency, '--concurrency') ??
        intOption(env.LOAD_SMOKE_CONCURRENCY, 'LOAD_SMOKE_CONCURRENCY') ??
        2,
      timeoutMs:
        (intOption(parsed.timeoutSeconds, '--timeout-seconds') ??
          intOption(env.LOAD_SMOKE_TIMEOUT_SECONDS, 'LOAD_SMOKE_TIMEOUT_SECONDS') ??
          60) * 1000,
      pollIntervalMs: intOption(parsed.pollIntervalMs, '--poll-interval-ms') ?? 250,
      pageSize:
        intOption(parsed.pageSize, '--page-size') ??
        intOption(env.LOAD_SMOKE_PAGE_SIZE, 'LOAD_SMOKE_PAGE_SIZE') ??
        50,
      idempotencyPrefix: parsed.idempotencyPrefix || undefined,
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return result.ok ? 0 : 1;
  } catch (error) {
    process.stderr.write(
      `Load smoke failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }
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
  const code = await runLoadSmokeCli();
  process.exitCode = code;
}
