import * as z from 'zod/v4';
import type {
  DescriptionDraft,
  RequestRecord,
  ReviewFinding,
  ReviewOutput,
  ScenarioDraft,
  TestLinkInput,
  WorkerContext,
  WorkerOutput,
} from './types.js';

export class ResultValidationError extends Error {
  retryable: boolean;
  constructor(
    message: string,
    public readonly issues: string[] = [],
    retryable = true,
  ) {
    super(message);
    this.name = 'ResultValidationError';
    this.retryable = retryable;
  }
}

const contractSchema = z
  .object({
    preconditions: z.array(z.string()).optional(),
    steps: z.array(z.string()).optional(),
    actions: z.array(z.string()).optional(),
    expected_result: z.string().optional(),
    expected_results: z.array(z.string()).optional(),
  })
  .loose();

const scenarioSchema = z.object({
  id: z.string().trim().min(1).optional(),
  title: z.string().trim().min(1),
  description: z.string().trim().min(1),
  mode: z.enum(['tdd', 'direct_testing']),
  surface: z.enum(['ui', 'api']),
  contract: contractSchema.default({}),
  sourceRefs: z.array(z.string()).optional(),
  evidence: z.array(z.string()).optional(),
  openQuestions: z.array(z.string()).optional(),
});

const testLinkSchema = z.object({
  scenarioId: z.string().trim().min(1),
  testFile: z.string().trim().min(1),
  testName: z.string().trim().min(1),
});

const descriptionSchema = z.object({
  content: z.record(z.string(), z.unknown()),
  markdown: z.string().trim().min(1),
});

export const workerResultSchema = z.object({
  summary: z.string().trim().min(1),
  scenarios: z.array(scenarioSchema).default([]),
  tests: z.array(testLinkSchema).default([]),
  description: descriptionSchema.nullable().optional(),
  notes: z.array(z.string()).default([]),
  changedFiles: z.array(z.string()).optional(),
  targetScenarioIds: z.array(z.string()).optional(),
  commandsRun: z.array(z.string()).optional(),
});

export type WorkerResultFile = z.infer<typeof workerResultSchema>;

function isSafeRelativePath(value: string): boolean {
  if (pathIsAbsolute(value)) return false;
  const segments = value.replace(/\\/g, '/').split('/');
  return !segments.some((segment) => segment === '..' || segment === '');
}

function pathIsAbsolute(value: string): boolean {
  return value.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(value);
}

function zodIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const where = issue.path.length ? `${issue.path.join('.')}: ` : '';
    return `${where}${issue.message}`;
  });
}

export function parseResultJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new ResultValidationError(
      `result.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function validateWorkerResult(
  request: RequestRecord,
  raw: unknown,
  context: WorkerContext,
): WorkerOutput {
  const parsed = workerResultSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = zodIssues(parsed.error);
    throw new ResultValidationError(
      `result.json failed validation: ${issues[0] || 'invalid schema'}`,
      issues,
    );
  }
  const result = parsed.data;

  if (request.kind === 'plan_scenario') {
    if (result.scenarios.length === 0) {
      throw new ResultValidationError('result.json for plan_scenario must include at least one scenario');
    }
    if (request.mode) {
      const mismatched = result.scenarios.find((scenario) => scenario.mode !== request.mode);
      if (mismatched) {
        throw new ResultValidationError(
          `result.json scenario mode "${mismatched.mode}" does not match request mode "${request.mode}"`,
        );
      }
    }

    const hasRequestedTargets =
      Array.isArray(request.input.scenario_ids) &&
      (request.input.scenario_ids as unknown[]).length > 0;
    if (hasRequestedTargets) {
      const rawTargets = request.input.scenario_ids as unknown[];
      const targets: string[] = [];
      for (const rawTarget of rawTargets) {
        if (typeof rawTarget !== 'string' || !rawTarget.trim()) {
          throw new ResultValidationError('request scenario_ids must contain non-empty string ids');
        }
        targets.push(rawTarget);
      }
      if (new Set(targets).size !== targets.length) {
        throw new ResultValidationError('request scenario_ids contains duplicate scenario ids');
      }
      if (targets.length > 0) {
        const contextScenarioIds = new Set(context.scenarios.map((scenario) => scenario.id));
        const unknownTargets = targets.filter((target) => !contextScenarioIds.has(target));
        if (unknownTargets.length > 0) {
          throw new ResultValidationError(
            `request scenario_ids references unknown scenario id(s): ${unknownTargets.join(', ')}`,
          );
        }
        const targetSet = new Set(targets);
        const seen = new Set<string>();
        for (const scenario of result.scenarios) {
          if (!scenario.id) {
            throw new ResultValidationError(
              'result.json scenario is missing an id when updating requested scenario_ids',
            );
          }
          if (!targetSet.has(scenario.id)) {
            throw new ResultValidationError(
              `result.json scenario id "${scenario.id}" is not in the request's requested scenario_ids`,
            );
          }
          if (seen.has(scenario.id)) {
            throw new ResultValidationError(
              `result.json contains duplicate scenario id: ${scenario.id}`,
            );
          }
          seen.add(scenario.id);
        }
        for (const target of targets) {
          if (!seen.has(target)) {
            throw new ResultValidationError(
              `result.json is missing requested target scenario id: ${target}`,
            );
          }
        }
      }
    } else {
      const withId = result.scenarios.find((scenario) => scenario.id !== undefined);
      if (withId) {
        throw new ResultValidationError(
          `result.json scenario id "${withId.id}" is only allowed when request scenario_ids requests an update`,
        );
      }
    }
  }

  if (request.kind === 'create_test') {
    if (result.tests.length === 0) {
      throw new ResultValidationError('result.json for create_test must include at least one test link');
    }
  }

  if (request.kind === 'update_project_description') {
    if (!result.description) {
      throw new ResultValidationError(
        'result.json for update_project_description must include a description object',
      );
    }
  }

  const scenarioIds = new Set(context.scenarios.map((scenario) => scenario.id));
  for (const test of result.tests) {
    if (!isSafeRelativePath(test.testFile)) {
      throw new ResultValidationError(
        `result.json testFile must be a safe relative path inside the workspace: ${test.testFile}`,
      );
    }
    if (!scenarioIds.has(test.scenarioId)) {
      throw new ResultValidationError(
        `result.json references unknown scenario id: ${test.scenarioId}`,
      );
    }
  }

  const output: WorkerOutput = {
    summary: result.summary,
    scenarios: result.scenarios as ScenarioDraft[],
    tests: result.tests as TestLinkInput[],
    meta: {
      runner: 'pi',
      notes: result.notes,
      ...(result.targetScenarioIds ? { targetScenarioIds: result.targetScenarioIds } : {}),
      ...(result.changedFiles ? { changedFiles: result.changedFiles } : {}),
      ...(result.commandsRun ? { commandsRun: result.commandsRun } : {}),
    },
  };
  if (result.description) {
    output.description = result.description as DescriptionDraft;
  }
  return output;
}

export class ReviewValidationError extends Error {
  retryable = true;
  constructor(
    message: string,
    public readonly issues: string[] = [],
  ) {
    super(message);
    this.name = 'ReviewValidationError';
  }
}

const reviewFindingSchema = z
  .object({
    severity: z.enum(['blocker', 'warning', 'info']),
    file: z.string().trim().min(1).optional(),
    message: z.string().trim().min(1),
  })
  .strict();

const reviewResultSchema = z
  .object({
    verdict: z.enum(['approved', 'changes_requested', 'rejected']),
    summary: z.string().trim().min(1),
    findings: z.array(reviewFindingSchema),
  })
  .strict();

export function parseReviewJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new ReviewValidationError(
      `review.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function reviewContainsSecretValue(raw: unknown, secrets: string[]): boolean {
  if (!secrets.length) return false;
  const text =
    typeof raw === 'string'
      ? raw
      : (() => {
          try {
            return JSON.stringify(raw ?? '');
          } catch {
            return '';
          }
        })();
  return secrets.some((secret) => Boolean(secret) && text.includes(secret));
}

export function validateReviewResult(
  raw: unknown,
  options: { secrets?: string[] } = {},
): ReviewOutput {
  if (reviewContainsSecretValue(raw, options.secrets || [])) {
    throw new ReviewValidationError(
      'review.json contains credential values or manager secrets',
    );
  }
  const parsed = reviewResultSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = zodIssues(parsed.error);
    throw new ReviewValidationError(
      `review.json failed validation: ${issues[0] || 'invalid schema'}`,
      issues,
    );
  }
  const result = parsed.data;
  for (const finding of result.findings) {
    if (finding.file !== undefined && !isSafeRelativePath(finding.file)) {
      throw new ReviewValidationError(
        `review.json finding file must be a safe relative path inside the workspace: ${finding.file}`,
      );
    }
  }
  const blockingOrWarning = result.findings.filter(
    (finding) => finding.severity === 'blocker' || finding.severity === 'warning',
  );
  if (result.verdict === 'approved') {
    if (result.findings.some((finding) => finding.severity === 'blocker')) {
      throw new ReviewValidationError(
        'approved reviews must not contain blocker findings',
      );
    }
  } else if (blockingOrWarning.length === 0) {
    throw new ReviewValidationError(
      `${result.verdict} reviews require at least one blocker or warning finding`,
    );
  }
  const findings: ReviewFinding[] = result.findings.map((finding) =>
    finding.file !== undefined
      ? { severity: finding.severity, file: finding.file, message: finding.message }
      : { severity: finding.severity, message: finding.message },
  );
  return {
    verdict: result.verdict,
    summary: result.summary,
    findings,
  };
}
