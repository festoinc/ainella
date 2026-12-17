import {
  Activity,
  AlertCircle,
  CheckCircle2,
  CircleDashed,
  Clock,
  Database,
  FileText,
  Layers,
  ListChecks,
  Server,
  Wifi,
  WifiOff,
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Skeleton } from '@/components/ui/skeleton'
import { Markdown } from '@/components/markdown'
import { useArtifactViewer } from '@/components/artifact-viewer'
import { RunStatusBadge } from '@/components/status-badges'
import { useLiveConnection, useLiveData } from '@/lib/use-live-data'
import { cn } from '@/lib/utils'
import { timeAgo, type OverviewData, type SystemStatus } from '@/lib/api'

interface StatCardProps {
  label: string
  value: number | string
  hint: string
  icon: React.ComponentType<{ className?: string }>
  tone?: 'default' | 'green' | 'red' | 'amber'
}

function StatCard({ label, value, hint, icon: Icon, tone = 'default' }: StatCardProps) {
  const toneClass =
    tone === 'green'
      ? 'text-emerald-600 bg-emerald-50'
      : tone === 'red'
        ? 'text-rose-600 bg-rose-50'
        : tone === 'amber'
          ? 'text-amber-600 bg-amber-50'
          : 'text-muted-foreground bg-muted'
  return (
    <Card size="sm">
      <CardContent className="flex items-start justify-between gap-3 px-4">
        <div className="space-y-1">
          <div className="text-xs font-medium tracking-wide text-muted-foreground uppercase">{label}</div>
          <div className="text-2xl font-semibold tracking-tight">{value}</div>
          <div className="text-xs text-muted-foreground">{hint}</div>
        </div>
        <div className={`grid size-9 shrink-0 place-items-center rounded-lg ${toneClass}`}>
          <Icon className="size-4" />
        </div>
      </CardContent>
    </Card>
  )
}

function OverviewSkeleton() {
  return (
    <div className="space-y-6">
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {Array.from({ length: 4 }).map((_, i) => (
          <Card key={i} size="sm">
            <CardContent className="space-y-3 px-4">
              <Skeleton className="h-3 w-20" />
              <Skeleton className="h-7 w-12" />
              <Skeleton className="h-3 w-28" />
            </CardContent>
          </Card>
        ))}
      </div>
      <div className="grid gap-6 lg:grid-cols-12">
        <Skeleton className="h-[420px] rounded-xl lg:col-span-7" />
        <Skeleton className="h-[420px] rounded-xl lg:col-span-5" />
      </div>
    </div>
  )
}

function OverviewHealthStrip({
  onOpenOperations,
  onOpenRequest,
}: {
  onOpenOperations: () => void
  onOpenRequest: (id: string) => void
}) {
  const { connectionState } = useLiveConnection()
  const { data: status, loading } = useLiveData<SystemStatus>('/api/status', {
    resources: ['status', 'requests', 'scenarios', 'test-runs', 'artifacts'],
    intervalMs: 12_000,
  })
  const worker = status?.worker
  const queue = status?.queue
  const activeCount =
    (queue?.counts?.queued ?? queue?.queued ?? 0) +
    (queue?.counts?.running ?? queue?.running ?? 0) +
    (queue?.counts?.reviewing ?? queue?.reviewing ?? 0)
  const healthy = status?.status === 'ok' && status.database?.status === 'ok'

  return (
    <Card size="sm" className={cn(healthy ? 'border-emerald-200' : 'border-amber-200')}>
      <CardContent className="flex flex-col gap-3 px-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <Badge
            variant="outline"
            className={cn(
              'gap-1.5',
              healthy
                ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                : 'border-amber-200 bg-amber-50 text-amber-700',
            )}
          >
            <Activity className="size-3" />
            {loading && !status ? 'Status loading…' : healthy ? 'Systems healthy' : 'Degraded'}
          </Badge>
          <Badge variant="outline" className="gap-1.5">
            <Database className="size-3" />
            DB {status?.database?.status ?? '…'}
          </Badge>
          <Badge variant="outline" className="gap-1.5">
            <Server className="size-3" />
            Worker{' '}
            {worker
              ? !worker.enabled
                ? 'disabled'
                : worker.active
                  ? `active${worker.activeStage ? ` · ${worker.activeStage}` : ''}`
                  : worker.started
                    ? 'idle'
                    : 'stopped'
              : '…'}
          </Badge>
          <Badge variant="outline" className="gap-1.5">
            Queue {queue ? queue.total : '…'} · active {queue ? activeCount : '…'}
          </Badge>
          <Badge
            variant="outline"
            className={cn(
              'gap-1.5',
              connectionState === 'connected'
                ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                : 'border-amber-200 bg-amber-50 text-amber-700',
            )}
          >
            {connectionState === 'offline' ? (
              <WifiOff className="size-3" />
            ) : (
              <Wifi className="size-3" />
            )}
            {connectionState}
          </Badge>
          {worker?.activeRequestId && (
            <button
              type="button"
              onClick={() => {
                if (worker.activeRequestId) onOpenRequest(worker.activeRequestId)
              }}
              className="font-mono text-[11px] underline-offset-2 hover:underline"
            >
              Active {worker.activeRequestId.slice(0, 14)}
            </button>
          )}
        </div>
        <Button variant="outline" size="sm" onClick={onOpenOperations}>
          Operations
          <Activity className="size-3.5" />
        </Button>
      </CardContent>
    </Card>
  )
}

export function OverviewPage({
  overview,
  loading,
  onOpenOperations,
  onOpenRequest,
  onOpenArtifacts,
}: {
  overview: OverviewData | null
  loading: boolean
  onOpenOperations: () => void
  onOpenRequest: (id: string) => void
  onOpenArtifacts: () => void
}) {
  const { openArtifact } = useArtifactViewer()
  if (!overview && loading) return <OverviewSkeleton />
  if (!overview) {
    return (
      <Card>
        <CardContent className="py-10 text-center text-sm text-muted-foreground">
          No project configured.
        </CardContent>
      </Card>
    )
  }

  const { stats, project, recentRuns, artifacts, config } = overview
  const s = stats.scenarios
  const total = Math.max(1, s.total)
  const hasDescription = project.descriptionMd.trim().length > 0
  const activeRequests =
    (stats.requests.byStatus.queued || 0) +
    (stats.requests.byStatus.running || 0) +
    (stats.requests.byStatus.reviewing || 0)

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="space-y-1">
          <h1 className="text-2xl font-semibold tracking-tight">Overview</h1>
          <p className="text-sm text-muted-foreground">
            Monitor scenario coverage, agent requests and test evidence for {project.name}.
          </p>
        </div>
        <div className="flex items-center gap-2">
          {activeRequests > 0 ? (
            <Badge variant="outline" className="gap-1.5 border-sky-200 bg-sky-50 text-sky-700">
              <span className="size-1.5 animate-pulse rounded-full bg-sky-500" />
              {activeRequests} active
            </Badge>
          ) : (
            <Badge variant="outline" className="gap-1.5 text-muted-foreground">
              <CheckCircle2 className="size-3" />
              Queue idle
            </Badge>
          )}
          <Badge variant="outline" className="gap-1.5">
            <Layers className="size-3" />
            {config.deliveryMode} delivery
          </Badge>
        </div>
      </div>

      <OverviewHealthStrip
        onOpenOperations={onOpenOperations}
        onOpenRequest={onOpenRequest}
      />

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <StatCard
          label="Scenarios"
          value={s.total}
          hint={`${stats.modes.tdd} TDD · ${stats.modes.direct_testing} Direct`}
          icon={ListChecks}
        />
        <StatCard label="Covered" value={s.covered} hint="linked test passed" icon={CheckCircle2} tone="green" />
        <StatCard label="Failing" value={s.failing} hint="linked test failed" icon={AlertCircle} tone="red" />
        <StatCard label="Uncovered" value={s.uncovered} hint="no linked tests" icon={CircleDashed} tone="amber" />
      </div>

      <div className="grid gap-6 lg:grid-cols-12">
        <Card className="lg:col-span-12">
          <CardHeader>
            <div>
              <CardTitle>Project description</CardTitle>
              <CardDescription>Structured context used by planning and review agents.</CardDescription>
            </div>
            <CardAction>
              {hasDescription ? (
                <div className="flex flex-col items-end gap-1">
                  <Badge variant="secondary">Current</Badge>
                  {project.descriptionUpdatedAt && (
                    <span className="text-[11px] text-muted-foreground">
                      Updated {timeAgo(project.descriptionUpdatedAt)}
                    </span>
                  )}
                </div>
              ) : (
                <Badge variant="outline">Not set</Badge>
              )}
            </CardAction>
          </CardHeader>
          <CardContent className="space-y-5">
            <div className="space-y-2">
              <div className="flex justify-between text-xs text-muted-foreground">
                <span>Coverage breakdown</span>
                <span>
                  {s.covered}/{s.total} covered
                </span>
              </div>
              <div className="flex h-2 overflow-hidden rounded-full bg-muted">
                <div className="bg-emerald-500" style={{ width: `${(s.covered / total) * 100}%` }} />
                <div className="bg-rose-500" style={{ width: `${(s.failing / total) * 100}%` }} />
                <div className="bg-amber-400" style={{ width: `${(s.uncovered / total) * 100}%` }} />
                <div className="bg-zinc-300" style={{ width: `${(s.unknown / total) * 100}%` }} />
              </div>
              <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
                <span className="inline-flex items-center gap-1.5">
                  <span className="size-1.5 rounded-full bg-emerald-500" /> Covered {s.covered}
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="size-1.5 rounded-full bg-rose-500" /> Failing {s.failing}
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="size-1.5 rounded-full bg-amber-400" /> Uncovered {s.uncovered}
                </span>
                {s.unknown > 0 && (
                  <span className="inline-flex items-center gap-1.5">
                    <span className="size-1.5 rounded-full bg-zinc-300" /> Unknown {s.unknown}
                  </span>
                )}
              </div>
            </div>
            <ScrollArea className="h-[330px] pr-4">
              <Markdown content={project.descriptionMd} />
            </ScrollArea>
          </CardContent>
        </Card>

      </div>

      <div className="grid gap-6 lg:grid-cols-12">
        <Card className="lg:col-span-7">
          <CardHeader>
            <div>
              <CardTitle>Recent test runs</CardTitle>
              <CardDescription>Test evidence used to compute scenario coverage.</CardDescription>
            </div>
          </CardHeader>
          <CardContent className="px-0">
            {recentRuns.length === 0 ? (
              <div className="px-6 py-8 text-center text-sm text-muted-foreground">No test runs yet.</div>
            ) : (
              <div className="divide-y">
                {recentRuns.slice(0, 4).map((run) => (
                  <div key={run.id} className="flex items-center justify-between gap-4 px-6 py-3">
                    <div className="min-w-0">
                      <div className="truncate font-mono text-sm">{run.command}</div>
                      <div className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
                        <Clock className="size-3" />
                        {timeAgo(run.finishedAt)} · {run.results.length} result
                        {run.results.length === 1 ? '' : 's'}
                      </div>
                    </div>
                    <RunStatusBadge status={run.status} />
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>

        <Card className="lg:col-span-5">
          <CardHeader>
            <div>
              <CardTitle>Artifacts</CardTitle>
              <CardDescription>Evidence and plans produced by approved jobs.</CardDescription>
            </div>
            <CardAction>
              <div className="flex items-center gap-2">
                <Badge variant="secondary">{artifacts.length}</Badge>
                <Button variant="ghost" size="sm" onClick={onOpenArtifacts}>
                  View all
                </Button>
              </div>
            </CardAction>
          </CardHeader>
          <CardContent>
            {artifacts.length === 0 ? (
              <p className="text-sm text-muted-foreground">No artifacts yet.</p>
            ) : (
              <div className="space-y-2">
                {artifacts.slice(0, 5).map((artifact) => (
                  <button
                    key={artifact.id}
                    type="button"
                    onClick={() => openArtifact(artifact.id)}
                    className="flex w-full items-center gap-3 rounded-lg border bg-muted/30 px-3 py-2 text-left transition-colors hover:bg-muted/60"
                  >
                    <FileText className="size-4 shrink-0 text-muted-foreground" />
                    <div className="min-w-0">
                      <div className="truncate text-sm font-medium">{artifact.title}</div>
                      <div className="truncate text-xs text-muted-foreground">
                        {artifact.kind} · {artifact.path}
                      </div>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  )
}
