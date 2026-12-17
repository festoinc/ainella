import { useEffect, useState, type ComponentType } from 'react'
import {
  Activity,
  Bot,
  ChevronRight,
  Database,
  FileText,
  FlaskConical,
  Gauge,
  KeyRound,
  LayoutDashboard,
  ListChecks,
  Lock,
  RefreshCw,
  Server,
  Settings,
  Wifi,
  WifiOff,
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { ArtifactViewerProvider } from '@/components/artifact-viewer'
import { ArtifactsPage } from '@/components/artifacts-page'
import { OperationsPage } from '@/components/operations-page'
import { OverviewPage } from '@/components/overview-page'
import { RequestsPage } from '@/components/requests-page'
import { RequestSheet } from '@/components/request-sheet'
import { RunsPage } from '@/components/runs-page'
import { ScenarioSheet } from '@/components/scenario-sheet'
import { ScenariosPage } from '@/components/scenarios-page'
import { SettingsPage } from '@/components/settings-page'
import { TestAssetsPage } from '@/components/test-assets-page'
import { LiveProvider, useLiveConnection, useLiveData } from '@/lib/use-live-data'
import { navigateToView, readViewFromUrl, type AppView } from '@/lib/url-state'
import { cn } from '@/lib/utils'
import type { OverviewData } from '@/lib/api'

interface NavItem {
  id: AppView
  label: string
  icon: ComponentType<{ className?: string }>
}

const NAV: NavItem[] = [
  { id: 'overview', label: 'Overview', icon: LayoutDashboard },
  { id: 'scenarios', label: 'Scenarios', icon: ListChecks },
  { id: 'requests', label: 'Requests', icon: Activity },
  { id: 'runs', label: 'Test runs', icon: FlaskConical },
  { id: 'artifacts', label: 'Artifacts', icon: FileText },
  { id: 'operations', label: 'Operations', icon: Gauge },
  { id: 'assets', label: 'Test Assets', icon: KeyRound },
  { id: 'settings', label: 'Settings', icon: Settings },
]

const PAGE_TITLES: Record<AppView, string> = {
  overview: 'Overview',
  scenarios: 'Scenarios',
  requests: 'Requests',
  runs: 'Test runs',
  artifacts: 'Artifacts',
  operations: 'Operations',
  assets: 'Test Assets',
  settings: 'Settings',
}

const CONNECTION_LABEL: Record<string, string> = {
  connected: 'Live',
  connecting: 'Connecting',
  reconnecting: 'Reconnecting',
  polling: 'Polling fallback',
  offline: 'Offline',
}

function AppShell() {
  const [view, setView] = useState<AppView>(() => readViewFromUrl())
  const [selectedScenarioId, setSelectedScenarioId] = useState<string | null>(null)
  const [selectedRequestId, setSelectedRequestId] = useState<string | null>(null)
  const { connectionState, lastUpdated, refreshAll } = useLiveConnection()
  const { data: overview } = useLiveData<OverviewData>('/api/overview', {
    resources: ['requests', 'scenarios', 'test-runs', 'artifacts', 'status', 'test-assets'],
    intervalMs: 12_000,
  })

  useEffect(() => {
    const onPopState = () => setView(readViewFromUrl())
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])

  const navigate = (next: AppView, params: Record<string, string | undefined> = {}) => {
    navigateToView(next, params)
    setView(next)
    window.scrollTo({ top: 0 })
  }

  const connectionClass =
    connectionState === 'connected'
      ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
      : connectionState === 'offline'
        ? 'border-rose-200 bg-rose-50 text-rose-700'
        : 'border-amber-200 bg-amber-50 text-amber-700'

  const sidebar = (
    <aside className="fixed inset-y-0 left-0 z-30 hidden w-64 flex-col border-r bg-sidebar text-sidebar-foreground md:flex">
      <div className="flex h-14 items-center gap-2.5 border-b px-5">
        <div className="grid size-8 place-items-center rounded-lg bg-primary text-primary-foreground">
          <Bot className="size-4" />
        </div>
        <div className="leading-tight">
          <div className="text-sm font-semibold tracking-tight">Remote AI Manager</div>
          <div className="text-[11px] text-muted-foreground">Agent control plane</div>
        </div>
      </div>

      <div className="flex-1 space-y-5 overflow-y-auto p-3">
        <div className="rounded-lg border bg-background p-3">
          <div className="text-[10px] font-semibold tracking-wider text-muted-foreground uppercase">
            Project
          </div>
          <div className="mt-1.5 flex items-center justify-between gap-2">
            <span className="truncate text-sm font-medium">
              {overview?.project.name ?? 'Loading…'}
            </span>
            <Badge variant="secondary" className="text-[10px]">
              Demo
            </Badge>
          </div>
          <div className="mt-1 text-xs text-muted-foreground">
            {overview ? `${overview.config.deliveryMode} delivery` : 'Connecting…'}
          </div>
        </div>

        <nav className="space-y-1">
          {NAV.map((item) => {
            const Icon = item.icon
            const active = view === item.id
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => navigate(item.id)}
                className={cn(
                  'flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-sm transition-colors',
                  active
                    ? 'bg-sidebar-accent font-medium text-sidebar-accent-foreground'
                    : 'text-muted-foreground hover:bg-sidebar-accent/60 hover:text-sidebar-accent-foreground',
                )}
              >
                <Icon className="size-4" />
                {item.label}
              </button>
            )
          })}
        </nav>
      </div>

      <div className="space-y-2.5 border-t p-4 text-xs">
        <div className="flex items-center justify-between">
          <span className="inline-flex items-center gap-1.5 text-muted-foreground">
            <Bot className="size-3.5" />
            Runner
          </span>
          <Badge
            variant="outline"
            className="border-sky-200 bg-sky-50 text-sky-700"
          >
            {overview?.config.agentRunner === 'pi' ? 'Pi' : overview?.config.agentRunner ?? 'pi'}
          </Badge>
        </div>
        <div className="flex items-center justify-between">
          <span className="inline-flex items-center gap-1.5 text-muted-foreground">
            <Database className="size-3.5" />
            Store
          </span>
          <span className="font-mono text-[11px] text-muted-foreground">SQLite</span>
        </div>
        <div className="flex items-center gap-1.5 pt-1 text-muted-foreground">
          <Lock className="size-3" />
          {view === 'assets'
            ? 'Test Assets editor'
            : view === 'settings'
              ? 'Settings editor'
              : 'Read-only dashboard'}
        </div>
      </div>
    </aside>
  )

  const mobileNav = (
    <nav className="flex gap-1 overflow-x-auto border-b bg-background px-4 py-2 md:hidden">
      {NAV.map((item) => {
        const Icon = item.icon
        const active = view === item.id
        return (
          <button
            key={item.id}
            type="button"
            onClick={() => navigate(item.id)}
            className={cn(
              'inline-flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors',
              active
                ? 'bg-muted text-foreground'
                : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground',
            )}
          >
            <Icon className="size-3.5" />
            {item.label}
          </button>
        )
      })}
    </nav>
  )

  return (
    <ArtifactViewerProvider onOpenRequest={(id) => setSelectedRequestId(id)}>
      <div className="min-h-screen bg-background">
        {sidebar}

        <div className="md:pl-64">
          <header className="sticky top-0 z-20 flex h-14 items-center justify-between gap-3 border-b bg-background/85 px-4 backdrop-blur md:px-8">
            <div className="flex min-w-0 items-center gap-2.5">
              <div className="grid size-7 shrink-0 place-items-center rounded-lg bg-primary text-primary-foreground md:hidden">
                <Bot className="size-3.5" />
              </div>
              <div className="hidden items-center gap-1.5 text-sm md:flex">
                <span className="truncate text-muted-foreground">
                  {overview?.project.name ?? 'Remote AI Manager'}
                </span>
                <ChevronRight className="size-3.5 text-muted-foreground/60" />
                <span className="font-medium">{PAGE_TITLES[view]}</span>
              </div>
              <span className="truncate text-sm font-medium md:hidden">{PAGE_TITLES[view]}</span>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Badge
                variant="outline"
                className={cn('gap-1.5', connectionClass)}
                title={lastUpdated ? `Last updated ${new Date(lastUpdated).toLocaleTimeString()}` : undefined}
              >
                {connectionState === 'offline' ? (
                  <WifiOff className="size-3" />
                ) : (
                  <Wifi className="size-3" />
                )}
                <span className="hidden sm:inline">
                  {CONNECTION_LABEL[connectionState] ?? connectionState}
                </span>
                <span className="sm:hidden">
                  {connectionState === 'connected' ? 'Live' : CONNECTION_LABEL[connectionState] ?? connectionState}
                </span>
              </Badge>
              <Button
                variant="outline"
                size="sm"
                onClick={refreshAll}
                aria-label="Refresh dashboard data"
              >
                <RefreshCw className="size-3.5" />
                <span className="hidden sm:inline">Refresh</span>
              </Button>
              {overview?.config.workerEnabled === false && (
                <Badge variant="outline" className="hidden gap-1 border-amber-200 bg-amber-50 text-amber-700 lg:inline-flex">
                  <Server className="size-3" />
                  Worker off
                </Badge>
              )}
              <Badge
                variant="outline"
                className={cn(
                  'gap-1',
                  view === 'assets' || view === 'settings'
                    ? 'border-amber-200 bg-amber-50 text-amber-700'
                    : 'text-muted-foreground',
                )}
              >
                <Lock className="size-3" />
                <span className="hidden sm:inline">
                  {view === 'assets'
                    ? 'Test Assets editable'
                    : view === 'settings'
                      ? 'Settings editable'
                      : 'Read-only'}
                </span>
              </Badge>
            </div>
          </header>

          {mobileNav}

          <main className="mx-auto w-full max-w-[1400px] px-4 py-6 md:px-8 md:py-8">
            {view === 'overview' && (
              <OverviewPage
                overview={overview}
                loading={!overview}
                onOpenOperations={() => navigate('operations')}
                onOpenRequest={(id) => setSelectedRequestId(id)}
                onOpenArtifacts={() => navigate('artifacts')}
              />
            )}
            {view === 'scenarios' && (
              <ScenariosPage onOpenScenario={(id) => setSelectedScenarioId(id)} />
            )}
            {view === 'requests' && (
              <RequestsPage onOpenRequest={(id) => setSelectedRequestId(id)} />
            )}
            {view === 'runs' && <RunsPage />}
            {view === 'artifacts' && <ArtifactsPage />}
            {view === 'operations' && (
              <OperationsPage
                onOpenRequest={(id) => setSelectedRequestId(id)}
                onOpenRequests={(status) =>
                  navigate('requests', status ? { status } : {})
                }
              />
            )}
            {view === 'assets' && (
              <TestAssetsPage onOpenSettings={() => navigate('settings')} />
            )}
            {view === 'settings' && <SettingsPage />}
          </main>
        </div>

        <ScenarioSheet scenarioId={selectedScenarioId} onClose={() => setSelectedScenarioId(null)} />
        <RequestSheet requestId={selectedRequestId} onClose={() => setSelectedRequestId(null)} />
      </div>
    </ArtifactViewerProvider>
  )
}

function App() {
  return (
    <LiveProvider>
      <AppShell />
    </LiveProvider>
  )
}

export default App
