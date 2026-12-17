import { useEffect, useState } from 'react'
import { FlaskConical, RefreshCw, Search, SlidersHorizontal, Terminal } from 'lucide-react'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from '@/components/ui/accordion'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { RunStatusBadge } from '@/components/status-badges'
import { usePagedResource } from '@/lib/use-live-data'
import { useUrlFilters } from '@/lib/url-state'
import { fmtDateTime, shortId, type RunsResponse, type TestRun } from '@/lib/api'

export function RunsPage() {
  const [filters, setFilters] = useUrlFilters(['status', 'requestId', 'q'], {
    status: '',
    requestId: '',
    q: '',
  })
  const [requestIdInput, setRequestIdInput] = useState(filters.requestId)
  const [searchInput, setSearchInput] = useState(filters.q)

  useEffect(() => {
    setRequestIdInput(filters.requestId)
    setSearchInput(filters.q)
  }, [filters.requestId, filters.q])

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const nextRequestId = requestIdInput.trim()
      const nextQ = searchInput.trim()
      if (nextRequestId !== filters.requestId || nextQ !== filters.q) {
        setFilters({ requestId: nextRequestId, q: nextQ })
      }
    }, 250)
    return () => window.clearTimeout(timer)
  }, [requestIdInput, searchInput, filters.requestId, filters.q, setFilters])

  const resource = usePagedResource<TestRun, RunsResponse>({
    endpoint: '/api/test-runs',
    params: { status: filters.status, requestId: filters.requestId, q: filters.q },
    limit: 15,
    resources: ['test-runs'],
    intervalMs: 12_000,
    select: (response) => ({
      items: response.runs,
      nextCursor: response.next_cursor,
      hasMore: response.has_more,
    }),
    getId: (run) => run.id,
  })

  const runs = resource.items
  const hasFilters = Boolean(filters.status || filters.requestId || filters.q)

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="space-y-1">
          <h1 className="text-2xl font-semibold tracking-tight">Test runs</h1>
          <p className="text-sm text-muted-foreground">
            Recorded execution evidence used to calculate scenario coverage.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Badge variant="outline" className="w-fit gap-1.5">
            <FlaskConical className="size-3" />
            {resource.loadedCount} run{resource.loadedCount === 1 ? '' : 's'} loaded
          </Badge>
          <Button variant="outline" size="sm" onClick={resource.refresh}>
            <RefreshCw className="size-3.5" />
            Refresh
          </Button>
        </div>
      </div>

      <Card size="sm">
        <CardContent className="flex flex-col gap-3 px-4 sm:flex-row sm:items-center">
          <div className="relative flex-1 sm:max-w-sm">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={searchInput}
              onChange={(event) => setSearchInput(event.target.value)}
              placeholder="Search command, test name, request…"
              className="h-8 pl-8"
              aria-label="Search test runs"
            />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <SlidersHorizontal className="size-3.5 text-muted-foreground" />
            <Select
              value={filters.status || 'all'}
              onValueChange={(value) =>
                setFilters({ status: value === 'all' ? '' : value })
              }
            >
              <SelectTrigger className="h-8 w-[150px]">
                <SelectValue placeholder="Status" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All results</SelectItem>
                <SelectItem value="passed">Passed</SelectItem>
                <SelectItem value="failed">Failed</SelectItem>
              </SelectContent>
            </Select>
            <Input
              value={requestIdInput}
              onChange={(event) => setRequestIdInput(event.target.value)}
              placeholder="Request ID"
              className="h-8 w-[190px] font-mono text-xs"
              aria-label="Filter by request ID"
            />
            {hasFilters && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setRequestIdInput('')
                  setSearchInput('')
                  setFilters({ status: '', requestId: '', q: '' })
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
            Failed to load test runs: {resource.error}
          </CardContent>
        </Card>
      )}

      {resource.loading && runs.length === 0 ? (
        <div className="space-y-4">
          {Array.from({ length: 3 }).map((_, index) => (
            <Skeleton key={index} className="h-48 rounded-xl" />
          ))}
        </div>
      ) : runs.length === 0 && resource.loadedOnce ? (
        <Card>
          <CardContent className="flex flex-col items-center gap-2 py-14 text-center">
            <div className="grid size-10 place-items-center rounded-full bg-muted">
              <FlaskConical className="size-5 text-muted-foreground" />
            </div>
            <div className="font-medium">
              {hasFilters ? 'No test runs match the current filters' : 'No test runs yet'}
            </div>
            <p className="text-sm text-muted-foreground">
              {hasFilters
                ? 'Try clearing the filters or using a different search term.'
                : 'Test results appear here after a test-related request is approved.'}
            </p>
          </CardContent>
        </Card>
      ) : runs.length > 0 ? (
        <>
          <div className="space-y-4">
            {runs.map((run) => (
              <Card key={run.id}>
                <CardHeader>
                  <div className="min-w-0 space-y-1">
                    <CardTitle className="flex items-center gap-2 font-mono text-sm font-medium">
                      <Terminal className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="break-all">{run.command}</span>
                    </CardTitle>
                    <CardDescription className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span>{fmtDateTime(run.finishedAt)}</span>
                      <span>·</span>
                      <span>exit code {run.exitCode}</span>
                      {run.requestId && (
                        <>
                          <span>·</span>
                          <span className="font-mono text-xs" title={run.requestId}>
                            request {shortId(run.requestId)}
                          </span>
                        </>
                      )}
                    </CardDescription>
                  </div>
                  <CardAction>
                    <RunStatusBadge status={run.status} />
                  </CardAction>
                </CardHeader>
                <CardContent className="space-y-4">
                  <div className="overflow-hidden rounded-xl border">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead className="pl-4">Test</TableHead>
                          <TableHead className="pr-4 text-right">Result</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {run.results.length === 0 ? (
                          <TableRow>
                            <TableCell colSpan={2} className="py-6 text-center text-muted-foreground">
                              No per-test results recorded (Playwright JSON report was not available or not parsed).
                            </TableCell>
                          </TableRow>
                        ) : (
                          run.results.map((result) => (
                            <TableRow key={result.id}>
                              <TableCell className="pl-4">
                                <div className="text-sm font-medium">{result.testName}</div>
                                <div className="font-mono text-xs text-muted-foreground">
                                  {result.testFile}
                                </div>
                              </TableCell>
                              <TableCell className="pr-4 text-right">
                                <RunStatusBadge status={result.status} />
                              </TableCell>
                            </TableRow>
                          ))
                        )}
                      </TableBody>
                    </Table>
                  </div>
                  <Accordion type="single" collapsible className="rounded-xl border px-4">
                    <AccordionItem value="output" className="border-b-0">
                      <AccordionTrigger className="text-sm">Command output</AccordionTrigger>
                      <AccordionContent>
                        <pre className="max-h-72 overflow-auto rounded-lg bg-muted p-3 font-mono text-xs whitespace-pre-wrap">
                          {run.output}
                        </pre>
                      </AccordionContent>
                    </AccordionItem>
                  </Accordion>
                </CardContent>
              </Card>
            ))}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-muted-foreground">
            <span>
              Showing {runs.length} loaded run{runs.length === 1 ? '' : 's'}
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
              <Badge variant="outline">No more test runs</Badge>
            )}
          </div>
        </>
      ) : null}
    </div>
  )
}
