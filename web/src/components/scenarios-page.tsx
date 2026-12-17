import { useEffect, useState } from 'react'
import { ChevronRight, FileSearch, RefreshCw, Search, SlidersHorizontal } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Separator } from '@/components/ui/separator'
import { Skeleton } from '@/components/ui/skeleton'
import { CoverageBadge, ModeBadge, SurfaceBadge } from '@/components/status-badges'
import { usePagedResource } from '@/lib/use-live-data'
import { useUrlFilters } from '@/lib/url-state'
import type {
  CoverageStatus,
  Scenario,
  ScenarioMode,
  ScenarioSurface,
  ScenariosResponse,
} from '@/lib/api'

export function ScenariosPage({ onOpenScenario }: { onOpenScenario: (id: string) => void }) {
  const [filters, setFilters] = useUrlFilters(['mode', 'surface', 'coverage', 'q'], {
    mode: '',
    surface: '',
    coverage: '',
    q: '',
  })
  const [searchInput, setSearchInput] = useState(filters.q)

  useEffect(() => {
    setSearchInput(filters.q)
  }, [filters.q])

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const next = searchInput.trim()
      if (next !== filters.q) setFilters({ q: next })
    }, 250)
    return () => window.clearTimeout(timer)
  }, [searchInput, filters.q, setFilters])

  const resource = usePagedResource<Scenario, ScenariosResponse>({
    endpoint: '/api/scenarios',
    params: {
      mode: filters.mode,
      surface: filters.surface,
      coverage: filters.coverage,
      q: filters.q,
    },
    limit: 20,
    resources: ['scenarios'],
    intervalMs: 12_000,
    select: (response) => ({
      items: response.scenarios,
      nextCursor: response.next_cursor,
      hasMore: response.has_more,
    }),
    getId: (scenario) => scenario.id,
  })

  const mode = (filters.mode || 'all') as 'all' | ScenarioMode
  const surface = (filters.surface || 'all') as 'all' | ScenarioSurface
  const coverage = (filters.coverage || 'all') as 'all' | CoverageStatus
  const scenarios = resource.items
  const hasFilters = Boolean(filters.mode || filters.surface || filters.coverage || filters.q)

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="space-y-1">
          <h1 className="text-2xl font-semibold tracking-tight">Scenarios</h1>
          <p className="text-sm text-muted-foreground">
            Test scenarios derived from documentation or observed application behavior.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Badge variant="outline" className="w-fit gap-1.5">
            <FileSearch className="size-3" />
            {resource.loadedCount} scenario{resource.loadedCount === 1 ? '' : 's'} loaded
          </Badge>
          <Button variant="outline" size="sm" onClick={resource.refresh}>
            <RefreshCw className="size-3.5" />
            Refresh
          </Button>
        </div>
      </div>

      <Card size="sm">
        <CardContent className="flex flex-col gap-3 px-4 sm:flex-row sm:items-center">
          <div className="relative flex-1 sm:max-w-xs">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={searchInput}
              onChange={(event) => setSearchInput(event.target.value)}
              placeholder="Search scenarios…"
              className="h-8 pl-8"
              aria-label="Search scenarios"
            />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <SlidersHorizontal className="size-3.5 text-muted-foreground" />
            <Select
              value={mode}
              onValueChange={(value) =>
                setFilters({ mode: value === 'all' ? '' : value })
              }
            >
              <SelectTrigger className="h-8 w-[150px]">
                <SelectValue placeholder="Mode" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All modes</SelectItem>
                <SelectItem value="tdd">TDD</SelectItem>
                <SelectItem value="direct_testing">Direct Testing</SelectItem>
              </SelectContent>
            </Select>
            <Select
              value={surface}
              onValueChange={(value) =>
                setFilters({ surface: value === 'all' ? '' : value })
              }
            >
              <SelectTrigger className="h-8 w-[145px]">
                <SelectValue placeholder="Surface" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All surfaces</SelectItem>
                <SelectItem value="ui">UI</SelectItem>
                <SelectItem value="api">API</SelectItem>
              </SelectContent>
            </Select>
            <Select
              value={coverage}
              onValueChange={(value) =>
                setFilters({ coverage: value === 'all' ? '' : value })
              }
            >
              <SelectTrigger className="h-8 w-[155px]">
                <SelectValue placeholder="Coverage" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All coverage</SelectItem>
                <SelectItem value="covered">Covered</SelectItem>
                <SelectItem value="failing">Failing</SelectItem>
                <SelectItem value="uncovered">Uncovered</SelectItem>
                <SelectItem value="unknown">Unknown</SelectItem>
              </SelectContent>
            </Select>
            {hasFilters && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setSearchInput('')
                  setFilters({ mode: '', surface: '', coverage: '', q: '' })
                }}
              >
                Clear
              </Button>
            )}
          </div>
        </CardContent>
      </Card>

      {resource.error && (
        <Card>
          <CardContent className="py-6 text-sm text-destructive">
            Failed to load scenarios: {resource.error}
          </CardContent>
        </Card>
      )}

      {resource.loading && scenarios.length === 0 ? (
        <div className="grid gap-4 lg:grid-cols-2">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} className="h-44 rounded-xl" />
          ))}
        </div>
      ) : scenarios.length === 0 && resource.loadedOnce ? (
        <Card>
          <CardContent className="flex flex-col items-center gap-2 py-14 text-center">
            <div className="grid size-10 place-items-center rounded-full bg-muted">
              <FileSearch className="size-5 text-muted-foreground" />
            </div>
            <div className="font-medium">No scenarios found</div>
            <p className="max-w-sm text-sm text-muted-foreground">
              Try clearing the filters or submit a <span className="font-mono">plan_scenario</span>{' '}
              request through MCP.
            </p>
          </CardContent>
        </Card>
      ) : (
        <>
          <div className="grid gap-4 lg:grid-cols-2">
            {scenarios.map((scenario) => (
              <ScenarioCard
                key={scenario.id}
                scenario={scenario}
                onClick={() => onOpenScenario(scenario.id)}
              />
            ))}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-muted-foreground">
            <span>
              Showing {scenarios.length} loaded scenario{scenarios.length === 1 ? '' : 's'}
              {resource.hasMore ? ' · more available' : ' · all loaded'}
            </span>
            {resource.hasMore ? (
              <Button
                variant="outline"
                size="sm"
                onClick={() => void resource.loadMore()}
                disabled={resource.loadingMore}
              >
                {resource.loadingMore ? 'Loading…' : 'Load more'}
              </Button>
            ) : (
              <Badge variant="outline">No more scenarios</Badge>
            )}
          </div>
        </>
      )}
    </div>
  )
}

function ScenarioCard({ scenario, onClick }: { scenario: Scenario; onClick: () => void }) {
  const sourceLabel =
    scenario.mode === 'tdd'
      ? scenario.sourceRefs.length > 0
        ? scenario.sourceRefs.slice(0, 2).join(', ')
        : 'No documentation references'
      : scenario.evidence.length > 0
        ? scenario.evidence.join(', ')
        : 'No observed evidence'

  return (
    <button type="button" onClick={onClick} className="group text-left">
      <Card className="h-full transition-all group-hover:ring-foreground/20">
        <CardContent className="flex h-full flex-col gap-4 px-5">
          <div className="flex items-start justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <ModeBadge mode={scenario.mode} />
              <SurfaceBadge surface={scenario.surface} />
              <CoverageBadge coverage={scenario.coverage} />
            </div>
            <ChevronRight className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5" />
          </div>
          <div className="space-y-1.5">
            <h3 className="text-base leading-snug font-medium">{scenario.title}</h3>
            <p className="line-clamp-2 text-sm text-muted-foreground">{scenario.description}</p>
          </div>
          <Separator />
          <div className="mt-auto flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <span className="truncate">{sourceLabel}</span>
            </span>
            <span className="shrink-0">
              {scenario.links.length} linked test{scenario.links.length === 1 ? '' : 's'}
              {scenario.openQuestions.length > 0
                ? ` · ${scenario.openQuestions.length} open question${scenario.openQuestions.length === 1 ? '' : 's'}`
                : ''}
            </span>
          </div>
        </CardContent>
      </Card>
    </button>
  )
}
