import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as z from 'zod/v4';
import { collectConfigSecretValues, type Config } from './config.js';
import { redactDeepWithSecrets, redactValueWithSecrets } from './security.js';
import {
  addEvent,
  cancelRequest,
  createRequest,
  createRequestIdempotent,
  deleteScenarios,
  getArtifacts,
  getEvents,
  getFirstProject,
  getRequest,
  getReviews,
  getScenario,
  getScenarioWithCoverage,
  isTerminal,
  listRequestsPage,
  listScenariosPage,
  type Db,
} from './db.js';
import { AppError, REQUEST_KINDS, REQUEST_STATUSES, toErrorEnvelope, type ErrorCode } from './errors.js';
import { fingerprintRequestArguments } from './idempotency.js';
import { logger } from './logger.js';
import { HOW_TO_USE_AINELLA } from './usageGuide.js';
import { LiveEventBus } from './liveEvents.js';
import { MAX_PAGE_LIMIT, MCP_DEFAULT_LIMIT, parseCursor, parseLimit } from './pagination.js';
import type { RequestKind, ScenarioMode } from './types.js';

export interface McpDeps {
  db: Db;
  config: Config;
  onQueued: () => void;
  onCancel?: (requestId: string) => void;
  liveEvents?: LiveEventBus;
}

function jsonResult(data: unknown, isError = false) {
  const text = JSON.stringify(data, null, 2);
  return {
    content: [{ type: 'text' as const, text }],
    structuredContent: data as Record<string, unknown>,
    ...(isError ? { isError: true } : {}),
  };
}

function requestDetail(db: Db, id: string) {
  const request = getRequest(db, id);
  if (!request) return null;
  return {
    ...request,
    events: getEvents(db, id),
    reviews: getReviews(db, id),
    artifacts: getArtifacts(db, { requestId: id }),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const idSchema = z.string().trim().min(1).max(200);
const idempotencyKeySchema = z
  .string()
  .trim()
  .min(1, 'idempotency_key must be non-empty')
  .max(200, 'idempotency_key must be at most 200 characters')
  .optional();
const scenarioIdsSchema = z.array(z.string().trim().min(1).max(200)).max(200);

const planningDocumentSchema = z.object({
  title: z
    .string()
    .max(500)
    .refine((value) => value.trim().length > 0, 'Document title must be non-empty')
    .describe('Document title used for citations'),
  content: z
    .string()
    .max(200_000)
    .refine((value) => value.trim().length > 0, 'Document content must be non-empty')
    .describe('Full markdown/text documentation content'),
  source: z
    .string()
    .max(2000)
    .refine((value) => value.trim().length > 0, 'Document source must be non-empty when provided')
    .optional()
    .describe('Optional source label such as docs/API.md or a URL'),
});

export function createManagerMcpServer(deps: McpDeps): McpServer {
  const { db, config, onQueued, onCancel } = deps;
  const liveEvents = deps.liveEvents ?? new LiveEventBus();
  const managerSecrets = collectConfigSecretValues(config);
  const server = new McpServer({
    name: 'remote-ai-manager',
    version: '0.1.0',
  });

  const errorResult = (error: unknown) =>
    jsonResult(toErrorEnvelope(error, { secrets: managerSecrets }).body, true);

  // Ensure SDK-level validation/tool errors also use the structured error envelope.
  (server as unknown as { createToolError: (message: string) => unknown }).createToolError = (
    message: string,
  ) => {
    const raw = String(message || 'Tool error');
    let code: ErrorCode = 'INTERNAL_ERROR';
    if (/Input validation error|Invalid arguments|arguments contain more/i.test(raw)) {
      code = 'VALIDATION_ERROR';
    } else if (/not found/i.test(raw)) {
      code = 'NOT_FOUND';
    }
    const toolMatch = /tool\s+([A-Za-z0-9_-]+)/i.exec(raw);
    logger.info('MCP tool call', {
      event: 'mcp_tool_call',
      tool: toolMatch?.[1] || null,
      durationMs: 0,
      outcome: 'error',
      errorCode: code,
    });
    return jsonResult(
      toErrorEnvelope(new AppError(code, raw), { secrets: managerSecrets }).body,
      true,
    );
  };

  const registerTool = (name: string, definition: any, handler: any) => {
    (server.registerTool as any)(name, definition, async (args: any, extra: any) => {
      const startedMs = Date.now();
      let result: ReturnType<typeof jsonResult>;
      try {
        result = await handler(args, extra);
      } catch (error) {
        result = errorResult(error);
      }
      const structured = result.structuredContent as Record<string, any> | undefined;
      const errorCode = result.isError
        ? structured?.error?.code || 'INTERNAL_ERROR'
        : undefined;
      const requestId =
        structured && typeof structured.request_id === 'string'
          ? structured.request_id
          : name === 'get_request' && typeof structured?.id === 'string'
            ? structured.id
            : null;
      logger.info('MCP tool call', {
        event: 'mcp_tool_call',
        tool: name,
        durationMs: Date.now() - startedMs,
        outcome: result.isError ? 'error' : 'ok',
        ...(errorCode ? { errorCode } : {}),
        ...(requestId ? { request_id: requestId } : {}),
      });
      return result;
    });
  };

  const submit = (
    kind: RequestKind,
    input: Record<string, unknown>,
    mode: ScenarioMode | null = null,
    idempotencyKey?: string,
  ) => {
    const project = getFirstProject(db);
    if (!project) {
      throw new AppError(
        'NOT_FOUND',
        'No project is configured. Ensure PROJECT_NAME bootstrap initialized the project and restart the manager.',
      );
    }
    const safeInput = redactDeepWithSecrets(input, managerSecrets);
    const base = {
      projectId: project.id,
      kind,
      mode,
      input: safeInput,
      maxAttempts: config.maxAttempts,
    };
    if (idempotencyKey) {
      const key = idempotencyKey.trim();
      const hash = fingerprintRequestArguments(input);
      const outcome = createRequestIdempotent(db, base, { key, tool: kind, hash });
      if (!outcome.replayed) {
        addEvent(db, outcome.request.id, 'request_created', `Created via MCP tool (${kind})`);
        liveEvents.emit('requests', { requestId: outcome.request.id });
        liveEvents.emit('status');
        onQueued();
      }
      return jsonResult({
        request_id: outcome.request.id,
        status: outcome.request.status,
        kind: outcome.request.kind,
        mode: outcome.request.mode,
        attempt: outcome.request.attempt,
        max_attempts: outcome.request.maxAttempts,
        ...(outcome.replayed ? { idempotent_replay: true } : {}),
      });
    }
    const request = createRequest(db, base);
    addEvent(db, request.id, 'request_created', `Created via MCP tool (${kind})`);
    liveEvents.emit('requests', { requestId: request.id });
    liveEvents.emit('status');
    onQueued();
    return jsonResult({
      request_id: request.id,
      status: request.status,
      kind: request.kind,
      mode: request.mode,
      attempt: request.attempt,
      max_attempts: request.maxAttempts,
    });
  };

  registerTool(
    'how_to_use_this_app',
    {
      title: 'How to use this app',
      description:
        'Return static guidance on how to use Ainella as a professional QA agent: give managerial outcomes and acceptance criteria in plain language, not technical implementation details or secrets.',
      inputSchema: {},
    },
    async () => jsonResult({ instructions: HOW_TO_USE_AINELLA }),
  );

  registerTool(
    'plan_scenario',
    {
      title: 'Plan scenario',
      description:
        'Queue a scenario planning job from a managerial request (business flow/outcome, positive/negative cases, acceptance criteria; no selectors or technical implementation details). mode=tdd derives expected contracts from MCP-provided documentation objects (docs with title/content/source); mode=direct_testing investigates the running app with Playwright across all configured UI/API test assets. Optionally pass scenario_ids to update existing scenarios in place instead of creating new ones. Supports optional idempotency_key for safe retries.',
      inputSchema: {
        mode: z.enum(['tdd', 'direct_testing']).describe('Planning mode'),
        request: z.string().trim().min(1).max(20_000).describe('Managerial request: desired business flow/outcome and acceptance criteria in plain language; no selectors, routes or technical implementation details'),
        context: z.string().max(50_000).optional().describe('Optional extra context'),
        scenario_ids: scenarioIdsSchema
          .min(1)
          .optional()
          .describe('Existing scenario IDs to update in place instead of creating new scenarios'),
        docs: z
          .array(planningDocumentSchema)
          .max(50)
          .optional()
          .describe('Documentation objects ({ title, content, source? }) used as authoritative TDD contracts'),
        idempotency_key: idempotencyKeySchema.describe(
          'Optional idempotency key (1-200 chars) scoped per project + tool',
        ),
      },
    },
    async ({ mode, request, context, scenario_ids, docs, idempotency_key }: any) => {
      const project = getFirstProject(db);
      if (!project) {
        throw new AppError(
          'NOT_FOUND',
          'No project is configured. Ensure PROJECT_NAME bootstrap initialized the project and restart the manager.',
        );
      }
      if (scenario_ids) {
        const unique = new Set<string>(scenario_ids);
        if (unique.size !== scenario_ids.length) {
          throw new AppError('VALIDATION_ERROR', 'scenario_ids must not contain duplicate IDs');
        }
        const notFoundIds = scenario_ids.filter((scenarioId: string) => {
          const scenario = getScenario(db, scenarioId);
          return !scenario || scenario.projectId !== project.id;
        });
        if (notFoundIds.length > 0) {
          throw new AppError('NOT_FOUND', `Unknown scenario id(s): ${notFoundIds.join(', ')}`, {
            details: { notFoundIds },
          });
        }
      }
      const input: Record<string, unknown> = { mode, request };
      if (context) input.context = context;
      if (scenario_ids) input.scenario_ids = scenario_ids;
      if (docs) input.docs = docs;
      return submit('plan_scenario', input, mode, idempotency_key);
    },
  );

  registerTool(
    'delete_scenarios',
    {
      title: 'Delete scenarios',
      description:
        'Delete existing scenarios by ID directly (no AI/architect job). Linked scenario_tests coverage rows cascade; files in the E2E test repository are left untouched. Returns deleted and missing IDs.',
      inputSchema: {
        scenario_ids: scenarioIdsSchema.min(1).describe('Scenario IDs to delete'),
      },
    },
    async ({ scenario_ids }: any) => {
      const project = getFirstProject(db);
      if (!project) {
        throw new AppError('NOT_FOUND', 'No project configured.');
      }
      const result = deleteScenarios(db, project.id, scenario_ids);
      if (result.deletedIds.length > 0) {
        liveEvents.emit('scenarios');
      }
      return jsonResult(result);
    },
  );

  registerTool(
    'create_test',
    {
      title: 'Create test',
      description:
        'Queue a job that covers scenarios with tests and records scenario-to-test coverage links. Pass a managerial objective/acceptance criteria, not selectors or technical implementation details. Supports optional idempotency_key for safe retries.',
      inputSchema: {
        scenario_ids: scenarioIdsSchema.optional().describe('Scenario IDs to cover'),
        instructions: z.string().max(50_000).optional().describe('Optional managerial objective/acceptance criteria; do not prescribe selectors or test code'),
        test_command: z.string().max(5000).optional().describe('Override the project test command'),
        idempotency_key: idempotencyKeySchema,
      },
    },
    async ({ scenario_ids, instructions, test_command, idempotency_key }: any) => {
      const input: Record<string, unknown> = {};
      if (scenario_ids) input.scenario_ids = scenario_ids;
      if (instructions) input.instructions = instructions;
      if (test_command) input.test_command = test_command;
      return submit('create_test', input, null, idempotency_key);
    },
  );

  registerTool(
    'fix_tests',
    {
      title: 'Fix tests',
      description:
        'Queue a job that diagnoses and fixes failing tests. Supports optional idempotency_key for safe retries.',
      inputSchema: {
        test_command: z.string().max(5000).optional().describe('Override the project test command'),
        failure_output: z.string().max(100_000).optional().describe('Optional failing test output'),
        scenario_ids: scenarioIdsSchema.optional().describe('Optional related scenario IDs'),
        idempotency_key: idempotencyKeySchema,
      },
    },
    async ({ test_command, failure_output, scenario_ids, idempotency_key }: any) => {
      const input: Record<string, unknown> = {};
      if (test_command) input.test_command = test_command;
      if (failure_output) input.failure_output = failure_output;
      if (scenario_ids) input.scenario_ids = scenario_ids;
      return submit('fix_tests', input, null, idempotency_key);
    },
  );

  registerTool(
    'get_project_description',
    {
      title: 'Get project description',
      description:
        'Read the current single latest-only project description, structured content and timestamps without creating a request or changing data.',
      inputSchema: {},
    },
    async () => {
      const project = getFirstProject(db);
      if (!project) {
        throw new AppError('NOT_FOUND', 'No project configured.');
      }
      return jsonResult({
        project_id: project.id,
        project_name: project.name,
        description_md: project.descriptionMd,
        description_content: project.descriptionContent,
        description_updated_at: project.descriptionUpdatedAt,
        updated_at: project.updatedAt,
      });
    },
  );

  registerTool(
    'update_project_description',
    {
      title: 'Update project description',
      description:
        'Queue a job that takes plain-language managerial notes (important business rules, terminology, constraints, acceptance criteria, domain knowledge, conventions or discovered behavior), structures them into the updated project description, has the architect verify fidelity, and replaces the current project description (single latest-only, no version history). Do not include selectors, routes, test code, technical implementation details or credentials/secrets. Read the current description with get_project_description first if useful. Supports optional idempotency_key for safe retries.',
      inputSchema: {
        raw_input: z
          .string()
          .max(100_000)
          .refine((value) => value.trim().length > 0, 'Raw project notes must be non-empty')
          .describe(
            'Plain-language managerial notes describing important business rules, terminology, constraints, acceptance criteria, domain knowledge, conventions or discovered behavior; never selectors, routes, test code, technical steps or secrets',
          ),
        idempotency_key: idempotencyKeySchema,
      },
    },
    async ({ raw_input, idempotency_key }: any) => {
      return submit('update_project_description', { raw_input }, null, idempotency_key);
    },
  );

  registerTool(
    'get_request',
    {
      title: 'Get request',
      description: 'Read the current status, result, review history, events and artifacts for a request.',
      inputSchema: {
        request_id: idSchema,
      },
    },
    async ({ request_id }: any) => {
      const detail = requestDetail(db, request_id);
      if (!detail) {
        throw new AppError('NOT_FOUND', `Request not found: ${request_id}`, {
          details: { request_id },
        });
      }
      return jsonResult(detail);
    },
  );

  registerTool(
    'wait_for_request',
    {
      title: 'Wait for request',
      description:
        'Wait up to 30 seconds for a request to reach a terminal status (approved, rejected, failed, cancelled). Returns the current state if the timeout expires.',
      inputSchema: {
        request_id: idSchema,
        timeout_seconds: z.number().min(0).max(30).optional().default(10),
      },
    },
    async ({ request_id, timeout_seconds }: any) => {
      const deadline = Date.now() + (timeout_seconds ?? 10) * 1000;
      let request = getRequest(db, request_id);
      if (!request) {
        throw new AppError('NOT_FOUND', `Request not found: ${request_id}`, {
          details: { request_id },
        });
      }
      while (!isTerminal(request.status) && Date.now() < deadline) {
        await sleep(150);
        request = getRequest(db, request_id);
        if (!request) {
          throw new AppError('NOT_FOUND', `Request not found: ${request_id}`, {
            details: { request_id },
          });
        }
      }
      return jsonResult({
        request_id: request.id,
        status: request.status,
        terminal: isTerminal(request.status),
        attempt: request.attempt,
        max_attempts: request.maxAttempts,
        summary: typeof request.result?.summary === 'string' ? request.result.summary : null,
        error: request.error,
        finished_at: request.finishedAt,
      });
    },
  );

  registerTool(
    'list_requests',
    {
      title: 'List requests',
      description: 'List recent requests with cursor pagination, optionally filtered by status or kind.',
      inputSchema: {
        status: z.enum(REQUEST_STATUSES).optional(),
        kind: z.enum(REQUEST_KINDS).optional(),
        q: z.string().trim().max(200).optional(),
        limit: z.number().int().min(1).max(MAX_PAGE_LIMIT).optional(),
        cursor: z.string().min(1).optional(),
      },
    },
    async ({ status, kind, q, limit, cursor }: any) => {
      const pageLimit = parseLimit(limit, MCP_DEFAULT_LIMIT);
      const pageCursor = parseCursor(cursor);
      const page = listRequestsPage(
        db,
        { status, kind, q: typeof q === 'string' && q.trim() ? q.trim() : undefined },
        { limit: pageLimit, cursor: pageCursor },
      );
      return jsonResult({
        requests: page.items.map((r) => ({
          request_id: r.id,
          kind: r.kind,
          mode: r.mode,
          status: r.status,
          attempt: r.attempt,
          max_attempts: r.maxAttempts,
          summary: typeof r.result?.summary === 'string' ? r.result.summary : null,
          error: r.error,
          delivery_mode: r.deliveryMode,
          delivery_status: r.deliveryStatus,
          delivery_target_branch: r.deliveryTargetBranch,
          delivery_remote: r.deliveryRemote,
          delivered_commit_sha: r.deliveredCommitSha,
          delivered_at: r.deliveredAt,
          delivery_error: r.deliveryError,
          created_at: r.createdAt,
          updated_at: r.updatedAt,
          finished_at: r.finishedAt,
        })),
        next_cursor: page.nextCursor,
        has_more: page.hasMore,
      });
    },
  );

  registerTool(
    'cancel_request',
    {
      title: 'Cancel request',
      description: 'Cancel a queued, running or reviewing request. Terminal requests are left unchanged.',
      inputSchema: {
        request_id: idSchema,
      },
    },
    async ({ request_id }: any) => {
      const existing = getRequest(db, request_id);
      if (!existing) {
        throw new AppError('NOT_FOUND', `Request not found: ${request_id}`, {
          details: { request_id },
        });
      }
      if (isTerminal(existing.status)) {
        return jsonResult({
          request_id: existing.id,
          status: existing.status,
          cancelled: false,
          note: 'Request is already terminal.',
        });
      }
      const updated = cancelRequest(db, request_id)!;
      liveEvents.emit('requests', { requestId: request_id });
      liveEvents.emit('status');
      onCancel?.(request_id);
      return jsonResult({
        request_id: updated.id,
        status: updated.status,
        cancelled: updated.status === 'cancelled',
      });
    },
  );

  registerTool(
    'list_scenarios',
    {
      title: 'List scenarios',
      description: 'List scenarios with their coverage status and linked tests using cursor pagination.',
      inputSchema: {
        mode: z.enum(['tdd', 'direct_testing']).optional(),
        surface: z.enum(['ui', 'api']).optional(),
        coverage: z.enum(['covered', 'failing', 'uncovered', 'unknown']).optional(),
        q: z.string().trim().max(200).optional(),
        limit: z.number().int().min(1).max(MAX_PAGE_LIMIT).optional(),
        cursor: z.string().min(1).optional(),
      },
    },
    async ({ mode, surface, coverage, q, limit, cursor }: any) => {
      const pageLimit = parseLimit(limit, MCP_DEFAULT_LIMIT);
      const pageCursor = parseCursor(cursor);
      const project = getFirstProject(db);
      if (!project) {
        return jsonResult({ scenarios: [], next_cursor: null, has_more: false });
      }
      const page = listScenariosPage(
        db,
        project.id,
        { mode, surface, coverage, q: typeof q === 'string' && q.trim() ? q.trim() : undefined },
        { limit: pageLimit, cursor: pageCursor },
      );
      return jsonResult({
        scenarios: page.items,
        next_cursor: page.nextCursor,
        has_more: page.hasMore,
      });
    },
  );

  registerTool(
    'get_scenario',
    {
      title: 'Get scenario',
      description: 'Read a scenario with its contract/evidence and linked test coverage.',
      inputSchema: {
        scenario_id: idSchema,
      },
    },
    async ({ scenario_id }: any) => {
      const project = getFirstProject(db);
      if (!project) {
        throw new AppError('NOT_FOUND', 'No project configured.');
      }
      const scenario = getScenarioWithCoverage(db, project.id, scenario_id);
      if (!scenario) {
        throw new AppError('NOT_FOUND', `Scenario not found: ${scenario_id}`, {
          details: { scenario_id },
        });
      }
      return jsonResult(scenario);
    },
  );

  return server;
}
