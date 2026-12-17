import {
  Activity,
  AlertCircle,
  CheckCircle2,
  Clock,
  Database,
  Gauge,
  GitBranch,
  History,
  RefreshCw,
  Server,
  ShieldCheck,
  Wifi,
  WifiOff,
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Separator } from '@/components/ui/separator'
import { Skeleton } from '@/components/ui/skeleton'
import { useLiveConnection, useLiveData } from '@/lib/use-live-data'
import { cn } from '@/lib/utils'
import {
  fmtDateTime,
  shortId,
  timeAgo,
  type RequestStatus,
  type SystemStatus,
} from '@/lib/api'

const STATUS_ORDER: RequestStatus[] = [
  'queued',
  'running',
  'reviewing',
  'approved',
  'rejected',
  'failed',
  'cancelled',
]

const TERMINAL_STATUSES: RequestStatus[] = ['approved', 'rejected', 'failed', 'cancelled']

const CONNECTION_LABEL: Record<string, string> = {
  connected: 'Live stream connected',
  connecting: 'Connecting to live stream',
  reconnecting: 'Reconnecting to live stream',
  polling: 'Polling fallback active',
  offline: 'Offline',
}

function formatDuration(totalSeconds: number): string {
  if (!Number.isFinite(totalSeconds) || totalSeconds < 0) return '—'
  const seconds = Math.floor(totalSeconds)
  const days = Math.floor(seconds / 86400)
  const hours = Math.floor((seconds % 86400) / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  const secs = seconds % 60
  if (days > 0) return `${days}d ${hours}h ${minutes}m`
  if (hours > 0) return `${hours}h ${minutes}m`
  if (minutes > 0) return `${minutes}m ${secs}s`
  return `${secs}s`
}

function connectionBadgeClass(state: string): string {
  if (state === 'connected') return 'border-emerald-200 bg-emerald-50 text-emerald-700'
  if (state === 'polling' || state === 'connecting' || state === 'reconnecting') {
    return 'border-amber-200 bg-amber-50 text-amber-700'
  }
  return 'border-rose-200 bg-rose-50 text-rose-700'
}

function queueCount(status: SystemStatus, key: RequestStatus): number {
  const fromCounts = status.queue.counts?.[key]
  if (typeof fromCounts === 'number') return fromCounts
  const direct = (status.queue as unknown as Record<string, unknown>)[key]
  return typeof direct === 'number' ? direct : 0
}

function statusTone(status: RequestStatus): string {
  if (status === 'queued') return 'border-zinc-200 bg-zinc-50 text-zinc-700'
  if (status === 'running') return 'border-sky-200 bg-sky-50 text-sky-700'
  if (status === 'reviewing') return 'border-violet-200 bg-violet-50 text-violet-700'
  if (status === 'approved') return 'border-emerald-200 bg-emerald-50 text-emerald-700'
  if (status === 'failed') return 'border-red-200 bg-red-50 text-red-700'
  if (status === 'rejected') return 'border-rose-200 bg-rose-50 text-rose-700'
  return 'border-zinc-200 bg-zinc-50 text-zinc-600'
}

export function OperationsPage({
  onOpenRequest,
  onOpenRequests,
}: {
  onOpenRequest: (id: string) => void
  onOpenRequests: (status?: string) => void
}) {
  const { connectionState, lastUpdated: liveUpdatedAt } = useLiveConnection()
  const {
    data: status,
    loading,
    error,
    refreshing,
    refresh,
    lastUpdated: statusUpdatedAt,
  } = useLiveData<SystemStatus>(
    '/api/status',
    {
      resources: ['status', 'requests', 'scenarios', 'test-runs', 'artifacts', 'test-assets'],
      intervalMs: 10_000,
    },
  )

  const statusHealthy = status?.status === 'ok' && status?.database?.status === 'ok'
  const recovery = status?.recovery ?? status?.worker?.recovery ?? null
  const recoveryTime = recovery?.timestamp ?? null
  const lastUpdated = statusUpdatedAt ?? liveUpdatedAt

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="space-y-1">
          <h1 className="text-2xl font-semibold tracking-tight">Operations</h1>
          <p className="text-sm text-muted-foreground">
            Read-only operational health for the manager, worker queue, recovery and delivery
            configuration. No secrets, host paths or raw logs are exposed here.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge
            variant="outline"
            className={cn('gap-1.5', connectionBadgeClass(connectionState))}
          >
            {connectionState === 'offline' ? (
              <WifiOff className="size-3" />
            ) : (
              <Wifi className="size-3" />
            )}
            {CONNECTION_LABEL[connectionState] ?? connectionState}
          </Badge>
          <Button
            variant="outline"
            size="sm"
            onClick={refresh}
            disabled={refreshing}
          >
            <RefreshCw className={cn('size-3.5', refreshing && 'animate-spin')} />
            {refreshing ? 'Refreshing…' : 'Refresh'}
          </Button>
        </div>
      </div>

      {error && (
        <Card className="border-destructive/30">
          <CardContent className="flex items-start gap-2 py-4 text-sm text-destructive">
            <AlertCircle className="mt-0.5 size-4 shrink-0" />
            <div className="space-y-1">
              <div className="font-medium">Failed to load /api/status</div>
              <div>{error}</div>
              <Button variant="outline" size="sm" className="mt-2" onClick={refresh}>
                Retry
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {loading && !status ? (
        <div className="space-y-4">
          <Skeleton className="h-24 rounded-xl" />
          <div className="grid gap-4 lg:grid-cols-2">
            <Skeleton className="h-64 rounded-xl" />
            <Skeleton className="h-64 rounded-xl" />
          </div>
          <Skeleton className="h-52 rounded-xl" />
        </div>
      ) : status ? (
        <>
          <Card className={cn(statusHealthy ? 'border-emerald-200' : 'border-amber-200')}>
            <CardContent className="flex flex-col gap-4 py-4 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-start gap-3">
                <div
                  className={cn(
                    'grid size-10 shrink-0 place-items-center rounded-lg',
                    statusHealthy
                      ? 'bg-emerald-50 text-emerald-700'
                      : 'bg-amber-50 text-amber-700',
                  )}
                >
                  {statusHealthy ? (
                    <CheckCircle2 className="size-5" />
                  ) : (
                    <AlertCircle className="size-5" />
                  )}
                </div>
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">
                      {statusHealthy ? 'Manager healthy' : 'Manager degraded'}
                    </span>
                    <Badge variant="outline" className="font-mono text-[10px] uppercase">
                      {status.status}
                    </Badge>
                    <Badge variant="outline" className="gap-1.5">
                      <Database className="size-3" />
                      DB {status.database?.status ?? 'unknown'}
                    </Badge>
                  </div>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                    <span className="inline-flex items-center gap-1">
                      <Clock className="size-3" />
                      Uptime {formatDuration(status.uptime_seconds)}
                    </span>
                    <span>Server time {fmtDateTime(status.time)}</span>
                    {lastUpdated && <span>Updated {timeAgo(lastUpdated)}</span>}
                  </div>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <Badge variant="outline" className="gap-1.5">
                  <Activity className="size-3" />
                  {status.live?.sse_clients ?? 0} live client
                  {(status.live?.sse_clients ?? 0) === 1 ? '' : 's'}
                </Badge>
                <Badge
                  variant="outline"
                  className={cn(connectionBadgeClass(connectionState))}
                >
                  {connectionState}
                </Badge>
              </div>
            </CardContent>
          </Card>

          <div className="grid gap-6 lg:grid-cols-2">
            <Card>
              <CardHeader>
                <div className="space-y-1">
                  <CardTitle className="flex items-center gap-2">
                    <Server className="size-4 text-muted-foreground" />
                    Worker
                  </CardTitle>
                  <CardDescription>
                    Single-concurrency Pi worker state and request queue.
                  </CardDescription>
                </div>
                <CardAction>
                  <Badge
                    variant="outline"
                    className={cn(
                      status.worker.enabled ? 'border-emerald-200 bg-emerald-50 text-emerald-700' : 'border-amber-200 bg-amber-50 text-amber-700',
                    )}
                  >
                    {status.worker.enabled ? 'Enabled' : 'Disabled'}
                  </Badge>
                </CardAction>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="grid gap-x-4 gap-y-2 text-sm sm:grid-cols-[130px_1fr]">
                  <span className="text-muted-foreground">Started</span>
                  <span>{status.worker.started ? 'Yes' : 'No'}</span>
                  <span className="text-muted-foreground">Active state</span>
                  <span className="inline-flex flex-wrap items-center gap-2">
                    {status.worker.active ? (
                      <Badge variant="outline" className="gap-1.5 border-sky-200 bg-sky-50 text-sky-700">
                        <span className="size-1.5 animate-pulse rounded-full bg-sky-500" />
                        Active
                      </Badge>
                    ) : (
                      <Badge variant="outline">Idle</Badge>
                    )}
                    {status.worker.activeStage && (
                      <span className="text-xs text-muted-foreground">
                        stage: {status.worker.activeStage}
                        {status.worker.activeAttempt != null
                          ? ` · attempt ${status.worker.activeAttempt}`
                          : ''}
                      </span>
                    )}
                  </span>
                  {status.worker.activeRequestId && (
                    <>
                      <span className="text-muted-foreground">Active request</span>
                      <button
                        type="button"
                        onClick={() => {
                          if (status.worker.activeRequestId) onOpenRequest(status.worker.activeRequestId)
                        }}
                        className="w-fit font-mono text-xs underline-offset-2 hover:underline"
                      >
                        {shortId(status.worker.activeRequestId)}
                      </button>
                    </>
                  )}
                  {status.worker.activeStartedAt && (
                    <>
                      <span className="text-muted-foreground">Active since</span>
                      <span className="text-xs">{fmtDateTime(status.worker.activeStartedAt)}</span>
                    </>
                  )}
                  {status.worker.shutdownRequested && (
                    <>
                      <span className="text-muted-foreground">Shutdown</span>
                      <span className="text-xs text-amber-700">Shutdown requested</span>
                    </>
                  )}
                </div>

                <Separator />

                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                      <Gauge className="size-3.5" />
                      Queue counts
                    </div>
                    <button
                      type="button"
                      onClick={() => onOpenRequests()}
                      className="text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                    >
                      {status.queue.total} total · view all
                    </button>
                  </div>
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                    {STATUS_ORDER.map((key) => {
                      const count = queueCount(status, key)
                      return (
                        <button
                          key={key}
                          type="button"
                          onClick={() => onOpenRequests(key)}
                          className={cn(
                            'flex flex-col items-start gap-0.5 rounded-lg border px-3 py-2 text-left transition-colors hover:brightness-95',
                            statusTone(key),
                          )}
                          aria-label={`View ${key} requests`}
                        >
                          <span className="text-[10px] font-medium tracking-wide uppercase">
                            {key}
                          </span>
                          <span className="text-lg leading-tight font-semibold">{count}</span>
                        </button>
                      )
                    })}
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/30 px-3 py-2 text-xs">
                    <span className="text-muted-foreground">
                      Terminal total:{' '}
                      <span className="font-medium text-foreground">
                        {TERMINAL_STATUSES.reduce((sum, key) => sum + queueCount(status, key), 0)}
                      </span>
                    </span>
                    <span className="text-muted-foreground">
                      {status.queue.oldest_queued ? (
                        <>
                          Oldest queued{' '}
                          <button
                            type="button"
                            onClick={() => {
                              const oldest = status.queue.oldest_queued
                              if (oldest) onOpenRequest(oldest.request_id)
                            }}
                            className="font-mono text-foreground underline-offset-2 hover:underline"
                          >
                            {shortId(status.queue.oldest_queued.request_id)}
                          </button>{' '}
                          · waiting {formatDuration(status.queue.oldest_queued.age_seconds)}
                          {' · '}created {fmtDateTime(status.queue.oldest_queued.created_at)}
                        </>
                      ) : (
                        'No queued requests'
                      )}
                    </span>
                  </div>
                </div>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <div className="space-y-1">
                  <CardTitle className="flex items-center gap-2">
                    <History className="size-4 text-muted-foreground" />
                    Recovery
                  </CardTitle>
                  <CardDescription>
                    Startup orphan recovery and graceful-shutdown requeue behavior.
                  </CardDescription>
                </div>
                <CardAction>
                  <Badge
                    variant="outline"
                    className={cn(
                      recovery && recovery.failed > 0
                        ? 'border-rose-200 bg-rose-50 text-rose-700'
                        : 'border-emerald-200 bg-emerald-50 text-emerald-700',
                    )}
                  >
                    {recoveryTime ? 'Recorded' : 'No events'}
                  </Badge>
                </CardAction>
              </CardHeader>
              <CardContent className="space-y-4">
                {recovery ? (
                  <>
                    <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                      <div className="rounded-lg border bg-muted/30 px-3 py-2">
                        <div className="text-[10px] tracking-wide text-muted-foreground uppercase">
                          Recovered
                        </div>
                        <div className="text-lg font-semibold">{recovery.recovered}</div>
                      </div>
                      <div className="rounded-lg border bg-muted/30 px-3 py-2">
                        <div className="text-[10px] tracking-wide text-muted-foreground uppercase">
                          Failed
                        </div>
                        <div className="text-lg font-semibold">{recovery.failed}</div>
                      </div>
                      <div className="rounded-lg border bg-muted/30 px-3 py-2">
                        <div className="text-[10px] tracking-wide text-muted-foreground uppercase">
                          Recorded
                        </div>
                        <div className="text-xs font-medium">{fmtDateTime(recovery.timestamp)}</div>
                      </div>
                    </div>
                    {recovery.requeued.length > 0 && (
                      <div className="space-y-1.5">
                        <div className="text-xs font-medium text-muted-foreground">
                          Requeued on startup
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {recovery.requeued.slice(0, 6).map((item) => (
                            <button
                              key={item.requestId}
                              type="button"
                              onClick={() => onOpenRequest(item.requestId)}
                              className="rounded-md border px-2 py-1 font-mono text-[11px] underline-offset-2 hover:underline"
                            >
                              {shortId(item.requestId)} · {item.previousStatus} → queued (attempt{' '}
                              {item.attempt}/{item.maxAttempts})
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                    {recovery.exhausted.length > 0 && (
                      <div className="space-y-1.5">
                        <div className="text-xs font-medium text-muted-foreground">
                          Failed after attempt exhaustion
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {recovery.exhausted.slice(0, 6).map((item) => (
                            <button
                              key={item.requestId}
                              type="button"
                              onClick={() => onOpenRequest(item.requestId)}
                              className="rounded-md border border-rose-200 bg-rose-50 px-2 py-1 font-mono text-[11px] text-rose-700 underline-offset-2 hover:underline"
                            >
                              {shortId(item.requestId)} · attempt {item.attempt}/{item.maxAttempts}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </>
                ) : (
                  <div className="rounded-lg border border-dashed px-4 py-8 text-center text-sm text-muted-foreground">
                    No startup recovery recorded in this process. Orphaned running/reviewing
                    requests are recovered when the worker starts.
                  </div>
                )}
                <div className="rounded-lg border bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
                  <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                    <ShieldCheck className="size-3.5" />
                    Graceful shutdown
                  </span>
                  <p className="mt-1">
                    On stop, the active non-terminal request is requeued with its attempt
                    preserved (no retry consumed); explicit cancellations remain cancelled.
                  </p>
                </div>
              </CardContent>
            </Card>
          </div>

          <Card>
            <CardHeader>
              <div className="space-y-1">
                <CardTitle className="flex items-center gap-2">
                  <GitBranch className="size-4 text-muted-foreground" />
                  Configuration
                </CardTitle>
                <CardDescription>
                  Effective runtime configuration reported by the status API with secrets and host
                  paths omitted.
                </CardDescription>
              </div>
            </CardHeader>
            <CardContent>
              <div className="grid gap-x-8 gap-y-3 text-sm sm:grid-cols-2 lg:grid-cols-3">
                <div className="space-y-0.5">
                  <div className="text-xs text-muted-foreground">Runner / provider / model</div>
                  <div className="break-words font-medium">
                    {status.delivery.agent_runner ?? status.delivery.runner ?? 'pi'} ·{' '}
                    {status.delivery.provider} · {status.delivery.model}
                  </div>
                </div>
                <div className="space-y-0.5">
                  <div className="text-xs text-muted-foreground">Delivery mode</div>
                  <div className="font-medium">{status.delivery.mode}</div>
                </div>
                <div className="space-y-0.5">
                  <div className="text-xs text-muted-foreground">Target branch</div>
                  <div className="font-mono text-xs">
                    {status.delivery.target_branch ?? status.delivery.targetBranch ?? '—'}
                  </div>
                </div>
                <div className="space-y-0.5">
                  <div className="text-xs text-muted-foreground">Remote (sanitized)</div>
                  <div className="break-all font-mono text-xs">
                    {status.delivery.mode === 'remote'
                      ? status.delivery.remote || 'not configured'
                      : '— (local mode)'}
                  </div>
                </div>
                <div className="space-y-0.5">
                  <div className="text-xs text-muted-foreground">Rate limits</div>
                  <div className="text-xs">
                    {status.rate_limit.enabled ? 'Enabled' : 'Disabled'} · MCP{' '}
                    {status.rate_limit.mcp_per_minute}/min · API{' '}
                    {status.rate_limit.api_per_minute}/min · Test Assets writes{' '}
                    {status.rate_limit.test_assets_writes_per_minute}/min
                  </div>
                </div>
                <div className="space-y-0.5">
                  <div className="text-xs text-muted-foreground">Logging</div>
                  <div className="text-xs">
                    {status.logging
                      ? `${status.logging.level} · ${status.logging.format}`
                      : '—'}
                  </div>
                </div>
              </div>
              <p className="mt-4 text-xs text-muted-foreground">
                Request and artifact logs are viewed through the read-only artifact viewer; this
                page never exposes host stdout, environment secrets or filesystem paths.
              </p>
            </CardContent>
          </Card>
        </>
      ) : null}
    </div>
  )
}
