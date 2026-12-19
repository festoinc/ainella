export type ScenarioMode = 'tdd' | 'direct_testing'
export type ScenarioSurface = 'ui' | 'api'
export type CoverageStatus = 'covered' | 'failing' | 'uncovered' | 'unknown'
export type RequestStatus =
  | 'queued'
  | 'running'
  | 'reviewing'
  | 'approved'
  | 'rejected'
  | 'failed'
  | 'cancelled'

export type RequestKind =
  | 'plan_scenario'
  | 'create_test'
  | 'fix_tests'
  | 'update_project_description'

export type DeliveryMode = 'local' | 'remote'

export type DeliveryStatus =
  | 'pending'
  | 'not_applicable'
  | 'local_merged'
  | 'remote_pushed'
  | 'failed'

export interface ProjectConfig {
  repoPath?: string
  defaultBranch?: string
  testCommand?: string
  testTimeoutSeconds?: number
  testEnvKeys?: string[]
}

export interface ProjectRecord {
  id: string
  name: string
  descriptionMd: string
  descriptionContent: Record<string, unknown>
  descriptionJson: Record<string, unknown>
  descriptionUpdatedAt: string | null
  config: ProjectConfig
  createdAt: string
  updatedAt: string
}

export interface ContractShape {
  preconditions?: string[]
  steps?: string[]
  actions?: string[]
  expected_result?: string
  expected_results?: string[]
}

export interface ScenarioLink {
  testFile: string
  testName: string
  latestStatus: 'passed' | 'failed' | 'skipped' | null
  lastRunAt: string | null
}

export interface Scenario {
  id: string
  projectId: string
  title: string
  description: string
  mode: ScenarioMode
  surface: ScenarioSurface
  contract: ContractShape
  sourceRefs: string[]
  evidence: string[]
  openQuestions: string[]
  sourceRequestId: string | null
  createdAt: string
  updatedAt: string
  coverage: CoverageStatus
  links: ScenarioLink[]
}

export interface RequestResult {
  summary?: string
  applied?: {
    scenarioIds?: string[]
    createdScenarioIds?: string[]
    updatedScenarioIds?: string[]
    testRunId?: string | null
    descriptionUpdated?: boolean
    appliedAt?: string
  }
  [key: string]: unknown
}

export interface RequestRecord {
  id: string
  projectId: string
  kind: RequestKind
  mode: ScenarioMode | null
  status: RequestStatus
  input: Record<string, unknown>
  result: RequestResult | null
  review: Record<string, unknown> | null
  error: string | null
  attempt: number
  maxAttempts: number
  branch: string | null
  workspacePath?: string | null
  commitSha?: string | null
  deliveryMode?: DeliveryMode | null
  deliveryStatus?: DeliveryStatus
  deliveryTargetBranch?: string | null
  deliveryRemote?: string | null
  deliveredCommitSha?: string | null
  deliveredAt?: string | null
  deliveryError?: string | null
  idempotencyKey?: string | null
  idempotencyTool?: string | null
  idempotencyHash?: string | null
  createdAt: string
  startedAt: string | null
  reviewStartedAt: string | null
  finishedAt: string | null
  updatedAt: string
}

export interface RequestEvent {
  id: number
  requestId: string
  type: string
  message: string | null
  data: unknown
  createdAt: string
}

export interface ReviewFinding {
  severity: 'blocker' | 'warning' | 'info'
  file?: string
  message: string
}

export interface ReviewRecord {
  id: string
  requestId: string
  attempt: number
  verdict: string
  summary: string
  findings: ReviewFinding[]
  raw: unknown
  createdAt: string
}

export interface ArtifactRecord {
  id: string
  requestId: string | null
  projectId: string | null
  kind: string
  title: string
  path: string
  createdAt: string
}

export interface TestResultRecord {
  id: number
  testRunId: string
  scenarioId: string | null
  testFile: string
  testName: string
  status: 'passed' | 'failed' | 'skipped'
}

export interface TestRun {
  id: string
  projectId: string
  requestId: string | null
  command: string
  status: 'passed' | 'failed'
  exitCode: number
  output: string
  stderr?: string
  durationMs?: number | null
  startedAt: string
  finishedAt: string
  results: TestResultRecord[]
}

export interface TestAsset {
  id: string
  label?: string
  type: 'ui' | 'api'
  url: string
  credentials: Record<string, string>
}

export interface TestAssetsConfig {
  version: 1
  assets: TestAsset[]
}

export interface TestAssetsResponse {
  config: TestAssetsConfig
  preview: string
}

export type AllowedHostsSource = 'settings' | 'env' | 'default'

export interface AllowedHostsUsage {
  host: string
  assetIds: string[]
}

export interface AllowedHostsResponse {
  allowedHosts: string[]
  usage: AllowedHostsUsage[]
  source: AllowedHostsSource
}

export interface ArtifactContentResponse {
  artifact: ArtifactRecord
  content: string
  truncated: boolean
  totalBytes: number
  bytesRead: number
  isJson: boolean
}

export interface RecoverySummary {
  timestamp: string
  recovered: number
  failed: number
  requeued: Array<{
    requestId: string
    previousStatus: RequestStatus
    previousAttempt: number
    attempt: number
    maxAttempts: number
  }>
  exhausted: Array<{
    requestId: string
    previousStatus: RequestStatus
    attempt: number
    maxAttempts: number
  }>
}

export interface SystemStatus {
  status: string
  time: string
  uptime_seconds: number
  database: { status: string }
  worker: {
    enabled: boolean
    started: boolean
    active: boolean
    activeRequestId: string | null
    activeStage: 'worker' | 'review' | null
    activeAttempt: number | null
    activeStartedAt: string | null
    shutdownRequested: boolean
    recovery: RecoverySummary | null
  }
  queue: {
    queued: number
    running: number
    reviewing: number
    approved: number
    rejected: number
    failed: number
    cancelled: number
    counts: Record<string, number>
    total: number
    oldest_queued: {
      request_id: string
      created_at: string
      age_seconds: number
    } | null
  }
  recovery: RecoverySummary | null
  delivery: {
    mode: DeliveryMode | string
    provider: string
    model: string
    agent_runner?: string
    runner?: string
    target_branch?: string
    targetBranch?: string
    remote?: string | null
  }
  live?: {
    transport: string
    sse_clients: number
  }
  rate_limit: {
    enabled: boolean
    mcp_per_minute: number
    api_per_minute: number
    test_assets_writes_per_minute: number
    settings_writes_per_minute?: number
  }
  logging?: {
    level: string
    format: string
  }
}

export interface LiveRefreshHint {
  resource: string
  requestId: string | null
  timestamp: string
}

export interface OverviewData {
  project: ProjectRecord
  stats: {
    scenarios: {
      total: number
      covered: number
      failing: number
      uncovered: number
      unknown: number
    }
    modes: {
      tdd: number
      direct_testing: number
    }
    requests: {
      total: number
      byStatus: Record<string, number>
    }
  }
  recentRequests: RequestRecord[]
  recentRuns: TestRun[]
  artifacts: ArtifactRecord[]
  config: {
    agentRunner: string
    provider: string
    model: string
    deliveryMode: string
    deliveryTargetBranch?: string
    deliveryRemote?: string | null
    workerEnabled: boolean
  }
}

export interface ScenarioDetail {
  scenario: Scenario
  sourceRequest: {
    id: string
    kind: RequestKind
    mode: ScenarioMode | null
    status: RequestStatus
    createdAt: string
  } | null
  artifacts: ArtifactRecord[]
}

export interface RequestDetail {
  request: RequestRecord
  events: RequestEvent[]
  reviews: ReviewRecord[]
  artifacts: ArtifactRecord[]
  deliveryConfig?: {
    mode: DeliveryMode
    targetBranch: string
    remote: string | null
  }
}

export interface PaginatedResponse {
  next_cursor: string | null
  has_more: boolean
}

export interface ScenariosResponse extends PaginatedResponse {
  scenarios: Scenario[]
}

export interface RequestsResponse extends PaginatedResponse {
  requests: RequestRecord[]
}

export interface RunsResponse extends PaginatedResponse {
  runs: TestRun[]
}

export interface ArtifactsResponse extends PaginatedResponse {
  artifacts: ArtifactRecord[]
}

export interface ApiErrorEnvelope {
  error?:
    | string
    | {
        code?: string
        message?: string
        details?: unknown
      }
}

export class ApiError extends Error {
  status: number
  code: string
  details?: unknown

  constructor(message: string, status: number, code = 'INTERNAL_ERROR', details?: unknown) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.details = details
  }
}

export function extractApiErrorMessage(body: unknown, fallback: string): string {
  if (!body || typeof body !== 'object') return fallback
  const error = (body as ApiErrorEnvelope).error
  if (typeof error === 'string' && error.trim()) return error
  if (error && typeof error === 'object' && typeof error.message === 'string' && error.message.trim()) {
    return error.message
  }
  return fallback
}

export function extractApiErrorCode(body: unknown, fallback = 'INTERNAL_ERROR'): string {
  if (!body || typeof body !== 'object') return fallback
  const error = (body as ApiErrorEnvelope).error
  if (error && typeof error === 'object' && typeof error.code === 'string' && error.code.trim()) {
    return error.code
  }
  return fallback
}

async function parseResponse<T>(res: Response): Promise<T> {
  if (!res.ok) {
    let body: unknown = null
    try {
      body = await res.json()
    } catch {
      body = null
    }
    const message = extractApiErrorMessage(body, `Request failed (${res.status})`)
    const code = extractApiErrorCode(body)
    const details =
      body && typeof body === 'object' && (body as ApiErrorEnvelope).error && typeof (body as ApiErrorEnvelope).error === 'object'
        ? ((body as ApiErrorEnvelope).error as { details?: unknown }).details
        : undefined
    throw new ApiError(message, res.status, code, details)
  }
  return (await res.json()) as T
}

export async function apiGet<T>(
  path: string,
  options: { signal?: AbortSignal } = {},
): Promise<T> {
  const res = await fetch(path, {
    headers: { Accept: 'application/json' },
    signal: options.signal,
  })
  return parseResponse<T>(res)
}

export async function apiPut<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(path, {
    method: 'PUT',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  return parseResponse<T>(res)
}

export async function apiPost<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(path, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  return parseResponse<T>(res)
}

export async function apiDelete<T>(path: string): Promise<T> {
  const res = await fetch(path, {
    method: 'DELETE',
    headers: { Accept: 'application/json' },
  })
  return parseResponse<T>(res)
}

export function kindLabel(kind: RequestKind | string): string {
  const labels: Record<string, string> = {
    plan_scenario: 'Plan scenario',
    create_test: 'Create test',
    fix_tests: 'Fix tests',
    update_project_description: 'Update project description',
  }
  if (labels[kind]) return labels[kind]
  // Legacy label fallback for pre-v8 cached/historical rows.
  if (kind === 'save_project_description') return 'Update project description'
  return kind
}

export function fmtDateTime(iso: string | null): string {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

export function fmtTime(iso: string | null): string {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleTimeString(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}

export function timeAgo(iso: string | null): string {
  if (!iso) return '—'
  const diff = Date.now() - new Date(iso).getTime()
  if (!Number.isFinite(diff)) return '—'
  const sec = Math.max(0, Math.floor(diff / 1000))
  if (sec < 5) return 'just now'
  if (sec < 60) return `${sec}s ago`
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min}m ago`
  const hrs = Math.floor(min / 60)
  if (hrs < 24) return `${hrs}h ago`
  return `${Math.floor(hrs / 24)}d ago`
}

export function summaryOf(request: RequestRecord): string | null {
  return typeof request.result?.summary === 'string' ? request.result.summary : null
}

export function isTerminal(status: RequestStatus): boolean {
  return ['approved', 'rejected', 'failed', 'cancelled'].includes(status)
}

export function shortId(id: string): string {
  return id.length > 18 ? `${id.slice(0, 14)}…` : id
}
