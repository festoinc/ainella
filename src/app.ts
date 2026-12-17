import path from 'node:path';
import { randomUUID } from 'node:crypto';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { collectConfigSecretValues, redactConfigSecrets, type Config } from './config.js';
import {
  addAllowedHost,
  buildAllowedHostsResponse,
  deleteAllowedHost,
  getEffectiveAllowedHosts,
} from './allowedHosts.js';
import {
  getArtifact,
  getArtifacts,
  getArtifactsPage,
  getEvents,
  getFirstProject,
  getRequest,
  getReviews,
  getScenarioWithCoverage,
  getTestRuns,
  getTestRunsPage,
  listRequests,
  listRequestsPage,
  listScenariosPage,
  listScenariosWithCoverage,
  type Db,
} from './db.js';
import {
  AppError,
  REQUEST_KINDS,
  REQUEST_STATUSES,
  toErrorEnvelope,
  type ErrorCode,
} from './errors.js';
import { configureLoggerFromConfig, logger, registerLogSecrets } from './logger.js';
import { createManagerMcpServer } from './mcp.js';
import { readArtifactContent } from './artifactContent.js';
import { LiveEventBus, type LiveRefreshHint } from './liveEvents.js';
import { HTTP_DEFAULT_LIMIT, parseCursor, parseLimit } from './pagination.js';
import { createRateLimitMiddleware, WindowRateLimiter } from './rateLimit.js';
import {
  redactDeepWithSecrets,
  secureCompare,
  validateTestAssetUrlsResolved,
} from './security.js';
import {
  TestAssetsValidationError,
  browserSafeTestAssets,
  collectCredentialValuesFromFile,
  readTestAssetsFile,
  validateTestAssets,
  writeTestAssetsFileAtomic,
} from './testAssets.js';
import type { Worker } from './worker.js';
import { sanitizeRemoteUrl } from './workspace.js';

export interface AppDeps {
  db: Db;
  readDb: Db;
  config: Config;
  worker: Worker;
  liveEvents?: LiveEventBus;
}

const REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const SCENARIO_MODES = ['tdd', 'direct_testing'] as const;
const SCENARIO_SURFACES = ['ui', 'api'] as const;
const COVERAGE_STATUSES = ['covered', 'failing', 'uncovered', 'unknown'] as const;
const TEST_RUN_STATUSES = ['passed', 'failed'] as const;
const MAX_SEARCH_QUERY_LENGTH = 200;

function querySearch(req: Request): string | undefined {
  const raw = queryValue(req, 'q');
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length > MAX_SEARCH_QUERY_LENGTH) {
    throw new AppError('VALIDATION_ERROR', `Query parameter 'q' must be at most ${MAX_SEARCH_QUERY_LENGTH} characters`, {
      details: { field: 'q', max: MAX_SEARCH_QUERY_LENGTH },
    });
  }
  return trimmed.length > 0 ? trimmed : undefined;
}

function queryBoundedToken(
  req: Request,
  name: string,
  options: { max?: number; allowInnerSpaces?: boolean } = {},
): string | undefined {
  const raw = queryValue(req, name);
  if (raw === undefined) return undefined;
  const max = options.max ?? 200;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > max || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new AppError('VALIDATION_ERROR', `Invalid ${name} query parameter`, {
      details: { field: name, max },
    });
  }
  if (!options.allowInnerSpaces && /\s/.test(trimmed)) {
    throw new AppError('VALIDATION_ERROR', `Invalid ${name} query parameter`, {
      details: { field: name, max },
    });
  }
  return trimmed;
}

function asyncRoute(
  handler: (req: Request, res: Response, next: NextFunction) => Promise<unknown>,
) {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(handler(req, res, next)).catch(next);
  };
}

function queryValue(req: Request, name: string): string | undefined {
  const raw = req.query[name];
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    throw new AppError('VALIDATION_ERROR', `Query parameter '${name}' must be a single string`, {
      details: { field: name },
    });
  }
  return raw;
}

function queryEnum<T extends string>(
  req: Request,
  name: string,
  allowed: readonly T[],
): T | undefined {
  const raw = queryValue(req, name);
  if (raw === undefined) return undefined;
  if (!allowed.includes(raw as T)) {
    throw new AppError('VALIDATION_ERROR', `Invalid ${name}; expected one of: ${allowed.join(', ')}`, {
      details: { field: name, allowed: [...allowed] },
    });
  }
  return raw as T;
}

function pathId(req: Request, name = 'id'): string {
  const raw = req.params?.[name];
  if (typeof raw !== 'string') {
    throw new AppError('VALIDATION_ERROR', `Invalid ${name} path parameter`, {
      details: { field: name },
    });
  }
  if (
    raw.trim().length === 0 ||
    raw.trim() !== raw ||
    raw.length > 200 ||
    /[\u0000-\u001f\u007f]/.test(raw)
  ) {
    throw new AppError('VALIDATION_ERROR', `Invalid ${name} path parameter`, {
      details: { field: name },
    });
  }
  return raw;
}

function statusCounts(db: Db): Record<string, number> {
  const counts: Record<string, number> = {
    queued: 0,
    running: 0,
    reviewing: 0,
    approved: 0,
    rejected: 0,
    failed: 0,
    cancelled: 0,
  };
  const rows = db
    .prepare('SELECT status, COUNT(*) AS count FROM requests GROUP BY status')
    .all() as Array<{ status: string; count: number }>;
  for (const row of rows) counts[row.status] = Number(row.count);
  return counts;
}

export function createApp(deps: AppDeps): Express {
  const { db, readDb, config, worker } = deps;
  const liveEvents = deps.liveEvents ?? new LiveEventBus();
  configureLoggerFromConfig(config);
  const app = express();
  app.locals.liveEvents = liveEvents;
  app.disable('x-powered-by');
  if (config.trustProxy !== false) {
    app.set('trust proxy', config.trustProxy);
  }

  const managerSecrets = collectConfigSecretValues(config);
  const limiter = new WindowRateLimiter();
  app.locals.rateLimiter = limiter;

  // Request IDs and structured HTTP access logging (no bodies/query strings/secrets).
  app.use((req: Request, res: Response, next: NextFunction) => {
    const incoming = req.header('x-request-id');
    const requestId =
      typeof incoming === 'string' && REQUEST_ID_RE.test(incoming) ? incoming : randomUUID();
    res.locals.requestId = requestId;
    (req as Request & { requestId?: string }).requestId = requestId;
    res.setHeader('X-Request-Id', requestId);
    const started = process.hrtime.bigint();
    res.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - started) / 1_000_000;
      const extended = req as Request & { authCategory?: string };
      logger.info('HTTP request', {
        event: 'http_access',
        requestId,
        method: req.method,
        path: req.path || '/',
        status: res.statusCode,
        durationMs: Math.round(durationMs * 100) / 100,
        principal: extended.authCategory || 'anonymous',
      });
    });
    next();
  });

  app.use(express.json({ limit: '2mb' }));

  const mcpRateLimit = createRateLimitMiddleware({
    bucket: 'mcp',
    limit: config.rateLimitMcpPerMinute,
    config,
    limiter,
    transport: 'mcp',
  });
  const apiRateLimit = createRateLimitMiddleware({
    bucket: 'api',
    limit: config.rateLimitApiPerMinute,
    config,
    limiter,
    transport: 'api',
  });
  const testAssetsWriteRateLimit = createRateLimitMiddleware({
    bucket: 'test-assets-writes',
    limit: config.rateLimitTestAssetsWritesPerMinute,
    config,
    limiter,
    transport: 'api',
  });
  const settingsWriteRateLimit = createRateLimitMiddleware({
    bucket: 'settings-writes',
    limit: config.rateLimitSettingsWritesPerMinute,
    config,
    limiter,
    transport: 'api',
  });

  const requireMcpAuth = (req: Request, res: Response, next: NextFunction) => {
    if (!config.mcpAuthToken) {
      if (config.allowInsecureMcp) {
        (req as Request & { authCategory?: string }).authCategory = 'mcp';
        return next();
      }
      res.setHeader('WWW-Authenticate', 'Bearer realm="Remote AI Manager"');
      res.status(401).json({
        jsonrpc: '2.0',
        error: { code: -32001, message: 'Unauthorized: invalid or missing MCP bearer token' },
        id: null,
      });
      return;
    }
    const header = (req.header('authorization') || '').trim();
    const match = /^Bearer\s+(.+)$/i.exec(header);
    const token = match ? match[1].trim() : '';
    if (!token || !secureCompare(token, config.mcpAuthToken)) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="Remote AI Manager"');
      res.status(401).json({
        jsonrpc: '2.0',
        error: { code: -32001, message: 'Unauthorized: invalid or missing MCP bearer token' },
        id: null,
      });
      return;
    }
    (req as Request & { authCategory?: string }).authCategory = 'mcp';
    next();
  };

  app.get('/healthz', (_req, res) => {
    try {
      readDb.prepare('SELECT 1').get();
      const counts = statusCounts(readDb);
      const workerStatus = worker.status();
      res.json({
        status: 'ok',
        agent_runner: 'pi',
        provider: config.piProvider,
        model: config.piModel,
        delivery_mode: config.deliveryMode,
        worker_enabled: config.workerEnabled,
        database: { status: 'ok' },
        worker: {
          enabled: workerStatus.enabled,
          started: workerStatus.started,
          active: workerStatus.active,
          active_stage: workerStatus.activeStage,
        },
        queue: {
          queued: counts.queued,
          running: counts.running,
          reviewing: counts.reviewing,
        },
        time: new Date().toISOString(),
      });
    } catch {
      res.status(503).json({
        status: 'error',
        time: new Date().toISOString(),
        database: { status: 'error' },
        error: { code: 'SERVICE_UNAVAILABLE', message: 'Service unavailable' },
      });
    }
  });

  // -------------------------------------------------------------------------
  // Remote MCP endpoint (Streamable HTTP, stateless per request)
  // -------------------------------------------------------------------------
  app.post(
    '/mcp',
    requireMcpAuth,
    mcpRateLimit,
    asyncRoute(async (req, res) => {
      const server = createManagerMcpServer({
        db,
        config,
        onQueued: () => worker.wake(),
        onCancel: (requestId) => worker.cancelActive(requestId),
        liveEvents,
      });
      try {
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
        res.on('close', () => {
          void transport.close();
          void server.close();
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.error('MCP request failed', {
          event: 'mcp_request_failed',
          requestId: res.locals.requestId,
          error: redactConfigSecrets(config, message),
        });
        if (!res.headersSent) {
          res.status(500).json({
            jsonrpc: '2.0',
            error: { code: -32603, message: 'Internal server error' },
            id: null,
          });
        }
      }
    }),
  );

  const methodNotAllowed = (_req: Request, res: Response) => {
    res.status(405).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed. Use POST /mcp.' },
      id: null,
    });
  };
  app.get('/mcp', requireMcpAuth, mcpRateLimit, methodNotAllowed);
  app.delete('/mcp', requireMcpAuth, mcpRateLimit, methodNotAllowed);

  // Dashboard UI/static assets and all /api/* routes require HTTP Basic Auth.
  // /healthz and /mcp are already handled above and exempt from Basic Auth.
  const requireUiAuth = (req: Request, res: Response, next: NextFunction) => {
    if (req.path === '/healthz' || req.path === '/mcp') return next();
    const header = (req.header('authorization') || '').trim();
    const match = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(header);
    let username = '';
    let password = '';
    if (match) {
      try {
        const decoded = Buffer.from(match[1], 'base64').toString('utf8');
        const separator = decoded.indexOf(':');
        if (separator >= 0) {
          username = decoded.slice(0, separator);
          password = decoded.slice(separator + 1);
        }
      } catch {
        username = '';
        password = '';
      }
    }
    const usernameOk = secureCompare(username, config.uiUsername);
    const passwordOk = secureCompare(password, config.uiPassword);
    if (!match || !usernameOk || !passwordOk) {
      res.setHeader('WWW-Authenticate', 'Basic realm="Remote AI Manager"');
      res.status(401).json({
        error: {
          code: 'UNAUTHORIZED',
          message: 'Unauthorized: invalid or missing dashboard credentials',
        },
      });
      return;
    }
    const extended = req as Request & { authCategory?: string; authPrincipal?: string };
    extended.authCategory = 'ui';
    extended.authPrincipal = username;
    next();
  };

  // Redact resolved manager secrets from JSON API responses. Test Assets GET/PUT
  // intentionally return full asset credential values for the editable UI.
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.path === '/api/test-assets' || managerSecrets.length === 0) return next();
    const originalJson = res.json.bind(res);
    res.json = ((body?: unknown) => originalJson(redactDeepWithSecrets(body, managerSecrets))) as typeof res.json;
    next();
  });

  app.use(requireUiAuth);

  // -------------------------------------------------------------------------
  // Dashboard API (read-only except Test Assets configuration)
  // -------------------------------------------------------------------------
  app.get(
    '/api/status',
    apiRateLimit,
    asyncRoute(async (_req, res) => {
      readDb.prepare('SELECT 1').get();
      const counts = statusCounts(readDb);
      const total = Object.values(counts).reduce((sum, value) => sum + value, 0);
      const oldestRow = readDb
        .prepare(
          `SELECT id, created_at FROM requests WHERE status = 'queued'
           ORDER BY created_at ASC, rowid ASC LIMIT 1`,
        )
        .get() as { id: string; created_at: string } | undefined;
      const nowMs = Date.now();
      const oldestQueued = oldestRow
        ? {
            request_id: oldestRow.id,
            created_at: oldestRow.created_at,
            age_seconds: Math.max(
              0,
              Math.floor((nowMs - new Date(oldestRow.created_at).getTime()) / 1000),
            ),
          }
        : null;
      const ws = worker.status();
      res.json({
        status: 'ok',
        time: new Date(nowMs).toISOString(),
        uptime_seconds: Math.floor(process.uptime()),
        database: { status: 'ok' },
        worker: {
          enabled: ws.enabled,
          started: ws.started,
          active: ws.active,
          activeRequestId: ws.activeRequestId,
          activeStage: ws.activeStage,
          activeAttempt: ws.activeAttempt,
          activeStartedAt: ws.activeStartedAt,
          shutdownRequested: ws.shutdownRequested,
          recovery: ws.recovery,
        },
        queue: {
          ...counts,
          counts,
          total,
          oldest_queued: oldestQueued,
        },
        recovery: ws.recovery,
        delivery: {
          mode: config.deliveryMode,
          provider: config.piProvider,
          model: config.piModel,
          agent_runner: 'pi',
          agentRunner: 'pi',
          runner: 'pi',
          target_branch: config.testRepoBaseBranch,
          targetBranch: config.testRepoBaseBranch,
          remote:
            config.deliveryMode === 'remote'
              ? sanitizeRemoteUrl(config.testRepoRemoteUrl)
              : null,
        },
        live: {
          transport: 'sse',
          sse_clients: liveEvents.connectionCount(),
        },
        recovery_graceful_shutdown: {
          requeues_active_request: true,
          attempt_preserved: true,
        },
        rate_limit: {
          enabled: config.rateLimitEnabled,
          mcp_per_minute: config.rateLimitMcpPerMinute,
          api_per_minute: config.rateLimitApiPerMinute,
          test_assets_writes_per_minute: config.rateLimitTestAssetsWritesPerMinute,
          settings_writes_per_minute: config.rateLimitSettingsWritesPerMinute,
        },
        logging: {
          level: config.logLevel,
          format: config.logFormat,
        },
      });
    }),
  );

  app.get(
    '/api/overview',
    apiRateLimit,
    asyncRoute(async (_req, res) => {
      const project = getFirstProject(readDb);
      if (!project) {
        res.json({ project: null });
        return;
      }
      const scenarios = listScenariosWithCoverage(readDb, project.id);
      const requests = listRequests(readDb, { limit: 100 });
      const runs = getTestRuns(readDb, project.id, 5);
      const coverageCounts = {
        total: scenarios.length,
        covered: scenarios.filter((s) => s.coverage === 'covered').length,
        failing: scenarios.filter((s) => s.coverage === 'failing').length,
        uncovered: scenarios.filter((s) => s.coverage === 'uncovered').length,
        unknown: scenarios.filter((s) => s.coverage === 'unknown').length,
      };
      const modeCounts = {
        tdd: scenarios.filter((s) => s.mode === 'tdd').length,
        direct_testing: scenarios.filter((s) => s.mode === 'direct_testing').length,
      };
      const requestCounts: Record<string, number> = {};
      for (const request of requests) {
        requestCounts[request.status] = (requestCounts[request.status] || 0) + 1;
      }
      res.json({
        project,
        stats: {
          scenarios: coverageCounts,
          modes: modeCounts,
          requests: { total: requests.length, byStatus: requestCounts },
        },
        recentRequests: requests.slice(0, 8),
        recentRuns: runs,
        artifacts: getArtifacts(readDb, { projectId: project.id }).slice(0, 6),
        config: {
          agentRunner: 'pi',
          provider: config.piProvider,
          model: config.piModel,
          deliveryMode: config.deliveryMode,
          deliveryTargetBranch: config.testRepoBaseBranch,
          deliveryRemote:
            config.deliveryMode === 'remote' ? sanitizeRemoteUrl(config.testRepoRemoteUrl) : null,
          workerEnabled: config.workerEnabled,
        },
      });
    }),
  );

  app.get(
    '/api/scenarios',
    apiRateLimit,
    asyncRoute(async (req, res) => {
      const mode = queryEnum(req, 'mode', SCENARIO_MODES);
      const surface = queryEnum(req, 'surface', SCENARIO_SURFACES);
      const coverage = queryEnum(req, 'coverage', COVERAGE_STATUSES);
      const q = querySearch(req);
      const limit = parseLimit(req.query.limit, HTTP_DEFAULT_LIMIT);
      const cursor = parseCursor(req.query.cursor);
      const project = getFirstProject(readDb);
      if (!project) {
        res.json({ scenarios: [], next_cursor: null, has_more: false });
        return;
      }
      const page = listScenariosPage(
        readDb,
        project.id,
        { mode, surface, coverage, q },
        { limit, cursor },
      );
      res.json({
        scenarios: page.items,
        next_cursor: page.nextCursor,
        has_more: page.hasMore,
      });
    }),
  );

  app.get(
    '/api/scenarios/:id',
    apiRateLimit,
    asyncRoute(async (req, res) => {
      const scenarioId = pathId(req, 'id');
      const project = getFirstProject(readDb);
      if (!project) {
        throw new AppError('NOT_FOUND', 'No project configured');
      }
      const scenario = getScenarioWithCoverage(readDb, project.id, scenarioId);
      if (!scenario) {
        throw new AppError('NOT_FOUND', 'Scenario not found', { details: { id: scenarioId } });
      }
      const sourceRequest = scenario.sourceRequestId ? getRequest(readDb, scenario.sourceRequestId) : null;
      const artifacts = getArtifacts(readDb, { projectId: project.id }).filter((a) =>
        scenario.evidence.some((ev) => a.path.endsWith(ev) || a.title === ev),
      );
      res.json({
        scenario,
        sourceRequest: sourceRequest
          ? {
              id: sourceRequest.id,
              kind: sourceRequest.kind,
              mode: sourceRequest.mode,
              status: sourceRequest.status,
              createdAt: sourceRequest.createdAt,
            }
          : null,
        artifacts,
      });
    }),
  );

  app.get(
    '/api/requests',
    apiRateLimit,
    asyncRoute(async (req, res) => {
      const status = queryEnum(req, 'status', REQUEST_STATUSES);
      const kind = queryEnum(req, 'kind', REQUEST_KINDS);
      const q = querySearch(req);
      const limit = parseLimit(req.query.limit, HTTP_DEFAULT_LIMIT);
      const cursor = parseCursor(req.query.cursor);
      const page = listRequestsPage(readDb, { status, kind, q }, { limit, cursor });
      res.json({
        requests: page.items,
        next_cursor: page.nextCursor,
        has_more: page.hasMore,
      });
    }),
  );

  app.get(
    '/api/requests/:id',
    apiRateLimit,
    asyncRoute(async (req, res) => {
      const requestId = pathId(req, 'id');
      const request = getRequest(readDb, requestId);
      if (!request) {
        throw new AppError('NOT_FOUND', 'Request not found', { details: { id: requestId } });
      }
      res.json({
        request,
        events: getEvents(readDb, request.id),
        reviews: getReviews(readDb, request.id),
        artifacts: getArtifacts(readDb, { requestId: request.id }),
        deliveryConfig: {
          mode: config.deliveryMode,
          targetBranch: config.testRepoBaseBranch,
          remote:
            config.deliveryMode === 'remote' ? sanitizeRemoteUrl(config.testRepoRemoteUrl) : null,
        },
      });
    }),
  );

  app.get(
    '/api/test-runs',
    apiRateLimit,
    asyncRoute(async (req, res) => {
      const status = queryEnum(req, 'status', TEST_RUN_STATUSES);
      const requestId = queryBoundedToken(req, 'requestId', { max: 200 });
      const q = querySearch(req);
      const limit = parseLimit(req.query.limit, HTTP_DEFAULT_LIMIT);
      const cursor = parseCursor(req.query.cursor);
      const project = getFirstProject(readDb);
      if (!project) {
        res.json({ runs: [], next_cursor: null, has_more: false });
        return;
      }
      const page = getTestRunsPage(
        readDb,
        project.id,
        { status, requestId, q },
        { limit, cursor },
      );
      res.json({
        runs: page.items,
        next_cursor: page.nextCursor,
        has_more: page.hasMore,
      });
    }),
  );

  app.get(
    '/api/artifacts',
    apiRateLimit,
    asyncRoute(async (req, res) => {
      const kind = queryBoundedToken(req, 'kind', { max: 100 });
      const requestId = queryBoundedToken(req, 'requestId', { max: 200 });
      const q = querySearch(req);
      const limit = parseLimit(req.query.limit, HTTP_DEFAULT_LIMIT);
      const cursor = parseCursor(req.query.cursor);
      const project = getFirstProject(readDb);
      if (!project) {
        res.json({ artifacts: [], next_cursor: null, has_more: false });
        return;
      }
      const page = getArtifactsPage(
        readDb,
        { projectId: project.id, kind, requestId, q },
        { limit, cursor },
      );
      res.json({
        artifacts: page.items,
        next_cursor: page.nextCursor,
        has_more: page.hasMore,
      });
    }),
  );

  app.get(
    '/api/artifacts/:id/content',
    apiRateLimit,
    asyncRoute(async (req, res) => {
      const artifactId = pathId(req, 'id');
      const artifact = getArtifact(readDb, artifactId);
      if (!artifact) {
        throw new AppError('NOT_FOUND', 'Artifact content not found');
      }
      const result = await readArtifactContent(config, artifact);
      res.setHeader('Cache-Control', 'no-store');
      res.json(result);
    }),
  );


  // -------------------------------------------------------------------------
  // Live updates (authenticated SSE-style stream of lightweight hints)
  // -------------------------------------------------------------------------
  app.get('/api/stream', apiRateLimit, (req: Request, res: Response) => {
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    let closed = false;
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    let detachConnection: (() => void) | null = null;
    let unsubscribe: (() => void) | null = null;

    const writeChunk = (chunk: string) => {
      if (closed || res.writableEnded || res.destroyed) return;
      try {
        res.write(chunk);
      } catch {
        cleanup();
      }
    };

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
      unsubscribe?.();
      unsubscribe = null;
      detachConnection?.();
      detachConnection = null;
      if (!res.writableEnded && !res.destroyed) {
        try {
          res.end();
        } catch {
          // ignore stream end failures
        }
      }
    };

    // Bounded, unref'd heartbeat comments keep proxies from buffering/idling.
    heartbeat = setInterval(() => writeChunk(': heartbeat\n\n'), 15_000);
    heartbeat.unref?.();

    unsubscribe = liveEvents.subscribe((hint: LiveRefreshHint, id: number) => {
      writeChunk(`id: ${id}\nevent: refresh\ndata: ${JSON.stringify(hint)}\n\n`);
    });
    detachConnection = liveEvents.registerConnection(cleanup);

    req.on('close', cleanup);
    req.on('error', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);

    writeChunk('retry: 3000\n\n: connected\n\n');
  });

  // -------------------------------------------------------------------------
  // Settings: UI-managed test asset allowed hosts (persisted in SQLite)
  // -------------------------------------------------------------------------
  const auditSettingsMutation = (
    req: Request,
    res: Response,
    action: 'add' | 'delete',
    host: string,
  ) => {
    const extended = req as Request & { authPrincipal?: string };
    logger.info('Settings allowed hosts updated', {
      event: 'settings_audit',
      action,
      resource: 'allowed_hosts',
      host,
      principal: extended.authPrincipal || 'ui',
      requestId: res.locals.requestId,
    });
  };

  app.get(
    '/api/settings/allowed-hosts',
    apiRateLimit,
    asyncRoute(async (_req, res) => {
      res.json(buildAllowedHostsResponse(db, config));
    }),
  );

  app.post(
    '/api/settings/allowed-hosts',
    apiRateLimit,
    settingsWriteRateLimit,
    asyncRoute(async (req, res) => {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const host = (body as { host?: unknown }).host;
      const before = new Set(buildAllowedHostsResponse(db, config).allowedHosts);
      const updated = addAllowedHost(db, config, host);
      const added = updated.allowedHosts.find((entry) => !before.has(entry)) || String(host);
      auditSettingsMutation(req, res, 'add', added);
      liveEvents.emit('settings');
      res.json(updated);
    }),
  );

  app.delete(
    '/api/settings/allowed-hosts/:host',
    apiRateLimit,
    settingsWriteRateLimit,
    asyncRoute(async (req, res) => {
      const rawHost = req.params?.host;
      if (typeof rawHost !== 'string') {
        throw new AppError('VALIDATION_ERROR', 'Invalid host path parameter', {
          details: { field: 'host' },
        });
      }
      const previous = new Set(buildAllowedHostsResponse(db, config).allowedHosts);
      const updated = deleteAllowedHost(db, config, rawHost);
      const removed = [...previous].find((host) => !updated.allowedHosts.includes(host)) || rawHost;
      auditSettingsMutation(req, res, 'delete', removed);
      liveEvents.emit('settings');
      res.json(updated);
    }),
  );

  // -------------------------------------------------------------------------
  // Test Assets configuration (writable dashboard area)
  // -------------------------------------------------------------------------
  app.get(
    '/api/test-assets',
    apiRateLimit,
    asyncRoute(async (_req, res) => {
      try {
        const configValue = readTestAssetsFile(
          config.testAssetsPath,
          true,
          getEffectiveAllowedHosts(config),
        );
        res.json(browserSafeTestAssets(configValue));
      } catch (error) {
        const rawMessage =
          error instanceof Error ? error.message : 'Unable to read test_assets.yaml';
        const message = redactConfigSecrets(config, rawMessage);
        if (error instanceof TestAssetsValidationError) {
          throw new AppError('VALIDATION_ERROR', message, {
            details: {
              issues: error.issues.map((issue) => redactConfigSecrets(config, issue)),
            },
          });
        }
        throw new AppError('INTERNAL_ERROR', message);
      }
    }),
  );

  app.put(
    '/api/test-assets',
    apiRateLimit,
    testAssetsWriteRateLimit,
    asyncRoute(async (req, res) => {
      try {
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const candidate =
          body && typeof body === 'object' && 'config' in body ? (body as { config: unknown }).config : body;
        const effectiveAllowedHosts = getEffectiveAllowedHosts(config);
        const validated = validateTestAssets(candidate, effectiveAllowedHosts);
        const resolvedIssues = await validateTestAssetUrlsResolved(validated.assets, {
          allowedHosts: effectiveAllowedHosts,
        });
        if (resolvedIssues.length > 0) {
          throw new TestAssetsValidationError(
            `Invalid test assets: ${resolvedIssues[0]}`,
            resolvedIssues,
          );
        }
        const saved = writeTestAssetsFileAtomic(
          config.testAssetsPath,
          validated,
          effectiveAllowedHosts,
        );
        registerLogSecrets(collectCredentialValuesFromFile(config.testAssetsPath));
        liveEvents.emit('test-assets');
        res.json(browserSafeTestAssets(saved));
      } catch (error) {
        if (error instanceof TestAssetsValidationError) {
          throw new AppError('VALIDATION_ERROR', redactConfigSecrets(config, error.message), {
            details: {
              issues: error.issues.map((issue) => redactConfigSecrets(config, issue)),
            },
          });
        }
        const rawMessage =
          error instanceof Error ? error.message : 'Unable to write test_assets.yaml';
        throw new AppError('INTERNAL_ERROR', redactConfigSecrets(config, rawMessage));
      }
    }),
  );

  // All other dashboard API routes are read-only.
  app.use('/api', (_req, res) => {
    res.status(405).json({
      error: {
        code: 'METHOD_NOT_ALLOWED',
        message: 'Dashboard API is read-only except /api/test-assets and /api/settings/allowed-hosts',
      },
    });
  });

  // Static dashboard
  app.use(
    express.static(config.publicDir, {
      index: 'index.html',
      setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache'),
    }),
  );
  const sendUi = (_req: Request, res: Response) => {
    res.sendFile(path.join(config.publicDir, 'index.html'));
  };
  app.get('/', sendUi);
  app.get('/ui', sendUi);
  app.get('/ui/*splat', sendUi);

  app.use((error: unknown, req: Request, res: Response, _next: NextFunction) => {
    const isMcp = req.path === '/mcp';
    const envelope = toErrorEnvelope(error, { secrets: managerSecrets });
    if (isMcp) {
      const statusCode = envelope.status >= 400 ? envelope.status : 400;
      const parseError = envelope.body.error.code === 'VALIDATION_ERROR';
      const message = envelope.body.error.message;
      logger.warn('MCP transport request error', {
        event: 'mcp_transport_error',
        requestId: res.locals.requestId,
        status: statusCode,
        errorCode: envelope.body.error.code,
        error: message,
      });
      if (!res.headersSent) {
        res.status(statusCode).json({
          jsonrpc: '2.0',
          error: {
            code: envelope.body.error.code === 'PAYLOAD_TOO_LARGE' ? -32600 : parseError ? -32700 : -32603,
            message,
          },
          id: null,
        });
      }
      return;
    }
    if (envelope.status >= 500) {
      logger.error('HTTP request failed', {
        event: 'http_error',
        requestId: res.locals.requestId,
        method: req.method,
        path: req.path,
        status: envelope.status,
        errorCode: envelope.body.error.code,
        error: envelope.body.error.message,
      });
    } else if (envelope.status !== 404) {
      logger.warn('HTTP request rejected', {
        event: 'http_client_error',
        requestId: res.locals.requestId,
        method: req.method,
        path: req.path,
        status: envelope.status,
        errorCode: envelope.body.error.code,
        error: envelope.body.error.message,
      });
    }
    if (!res.headersSent) {
      if (envelope.status === 413) res.setHeader('Connection', 'close');
      res.status(envelope.status).json(envelope.body);
    }
  });

  return app;
}
