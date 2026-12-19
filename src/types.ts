export type RequestKind =
  | 'plan_scenario'
  | 'create_test'
  | 'fix_tests'
  | 'update_project_description';

export type ScenarioMode = 'tdd' | 'direct_testing';

export type ScenarioSurface = 'ui' | 'api';

export type RequestStatus =
  | 'queued'
  | 'running'
  | 'reviewing'
  | 'approved'
  | 'rejected'
  | 'failed'
  | 'cancelled';

export type CoverageStatus = 'covered' | 'failing' | 'uncovered' | 'unknown';

export type DeliveryMode = 'local' | 'remote';

export type DeliveryStatus =
  | 'pending'
  | 'not_applicable'
  | 'local_merged'
  | 'remote_pushed'
  | 'failed';

export interface ProjectConfig {
  repoPath?: string;
  repoRemote?: string;
  defaultBranch?: string;
  testCommand?: string;
  testTimeoutSeconds?: number;
  testEnvKeys?: string[];
}

export interface ProjectRecord {
  id: string;
  name: string;
  descriptionMd: string;
  descriptionContent: Record<string, unknown>;
  descriptionJson: Record<string, unknown>;
  descriptionUpdatedAt: string | null;
  config: ProjectConfig;
  createdAt: string;
  updatedAt: string;
}

export interface RequestRecord {
  id: string;
  projectId: string;
  kind: RequestKind;
  mode: ScenarioMode | null;
  status: RequestStatus;
  input: Record<string, unknown>;
  result: Record<string, unknown> | null;
  review: Record<string, unknown> | null;
  error: string | null;
  attempt: number;
  maxAttempts: number;
  branch: string | null;
  workspacePath: string | null;
  commitSha: string | null;
  deliveryMode: DeliveryMode | null;
  deliveryStatus: DeliveryStatus;
  deliveryTargetBranch: string | null;
  deliveryRemote: string | null;
  deliveredCommitSha: string | null;
  deliveredAt: string | null;
  deliveryError: string | null;
  idempotencyKey: string | null;
  idempotencyTool: string | null;
  idempotencyHash: string | null;
  createdAt: string;
  startedAt: string | null;
  reviewStartedAt: string | null;
  finishedAt: string | null;
  updatedAt: string;
}

export interface ContractShape {
  preconditions?: string[];
  steps?: string[];
  actions?: string[];
  expected_result?: string;
  expected_results?: string[];
}

export interface ScenarioDraft {
  id?: string;
  title: string;
  description: string;
  mode: ScenarioMode;
  surface: ScenarioSurface;
  contract: ContractShape;
  sourceRefs?: string[];
  evidence?: string[];
  openQuestions?: string[];
}

export interface ScenarioRecord {
  id: string;
  projectId: string;
  title: string;
  description: string;
  mode: ScenarioMode;
  surface: ScenarioSurface;
  contract: ContractShape;
  sourceRefs: string[];
  evidence: string[];
  openQuestions: string[];
  sourceRequestId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TestLinkInput {
  scenarioId: string;
  testFile: string;
  testName: string;
}

export interface TestResultInput {
  scenarioId?: string | null;
  testFile: string;
  testName: string;
  status: 'passed' | 'failed' | 'skipped';
}

export interface TestRunInput {
  command: string;
  status: 'passed' | 'failed';
  exitCode: number;
  output: string;
  stderr?: string;
  durationMs?: number;
  startedAt: string;
  finishedAt: string;
  results: TestResultInput[];
}

export interface DescriptionDraft {
  content: Record<string, unknown>;
  markdown: string;
}

export interface PlanningDocument {
  title: string;
  content: string;
  source?: string;
}

export interface ArtifactInput {
  kind: string;
  title: string;
  path: string;
  content?: string;
}

export interface WorkerOutput {
  summary: string;
  scenarios?: ScenarioDraft[];
  tests?: TestLinkInput[];
  testRun?: TestRunInput;
  description?: DescriptionDraft;
  artifacts?: ArtifactInput[];
  meta?: Record<string, unknown>;
}

export interface ReviewFinding {
  severity: 'blocker' | 'warning' | 'info';
  file?: string;
  message: string;
}

export interface ReviewOutput {
  verdict: 'approved' | 'changes_requested' | 'rejected';
  summary: string;
  findings: ReviewFinding[];
}

export interface ReviewSummary {
  attempt: number;
  verdict: string;
  summary: string;
  findings: ReviewFinding[];
  createdAt?: string;
}

export interface WorkerContext {
  project: ProjectRecord;
  scenarios: ScenarioRecord[];
  testLinks: Array<{
    scenarioId: string;
    testFile: string;
    testName: string;
    latestStatus: 'passed' | 'failed' | 'skipped' | null;
  }>;
  reviews: ReviewSummary[];
  previousErrors?: string[];
}

export interface WorkerRunOptions {
  signal?: AbortSignal;
  onEvent?: (type: string, message?: string, data?: unknown) => void;
  onArtifact?: (artifact: ArtifactInput) => void;
}

export interface AgentRunner {
  runWorker(
    request: RequestRecord,
    context: WorkerContext,
    options?: WorkerRunOptions,
  ): Promise<WorkerOutput>;
  runArchitect(
    request: RequestRecord,
    output: WorkerOutput,
    context: WorkerContext,
    options?: WorkerRunOptions,
  ): Promise<ReviewOutput>;
}
