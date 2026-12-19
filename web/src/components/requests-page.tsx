import { useEffect, useState } from 'react'
import { ArrowRight, Inbox, RefreshCw, Search, SlidersHorizontal } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent } from '@/components/ui/card'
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
import { ModeBadge, StatusBadge } from '@/components/status-badges'
import { usePagedResource } from '@/lib/use-live-data'
import { useUrlFilters } from '@/lib/url-state'
import {
  kindLabel,
  shortId,
  summaryOf,
  timeAgo,
  type RequestKind,
  type RequestRecord,
  type RequestStatus,
  type RequestsResponse,
} from '@/lib/api'

const REQUEST_STATUS_OPTIONS: RequestStatus[] = [
  'queued',
  'running',
  'reviewing',
  'approved',
  'rejected',
  'failed',
  'cancelled',
]

const REQUEST_KIND_OPTIONS: RequestKind[] = [
  'plan_scenario',
  'create_test',
  'fix_tests',
  'update_project_description',
]

export function RequestsPage({ onOpenRequest }: { onOpenRequest: (id: string) => void }) {
  const [filters, setFilters] = useUrlFilters(['status', 'kind', 'q'], {
    status: '',
    kind: '',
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

  const resource = usePagedResource<RequestRecord, RequestsResponse>({
    endpoint: '/api/requests',
    params: { status: filters.status, kind: filters.kind, q: filters.q },
    limit: 25,
    resources: ['requests'],
    intervalMs: 12_000,
    select: (response) => ({
      items: response.requests,
      nextCursor: response.next_cursor,
      hasMore: response.has_more,
    }),
    getId: (request) => request.id,
  })

  const requests = resource.items
  const hasFilters = Boolean(filters.status || filters.kind || filters.q)

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="space-y-1">
          <h1 className="text-2xl font-semibold tracking-tight">Requests</h1>
          <p className="text-sm text-muted-foreground">
            Every MCP submission flows through worker execution and architect review.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Badge variant="outline" className="w-fit gap-1.5">
            <Inbox className="size-3" />
            {resource.loadedCount} request{resource.loadedCount === 1 ? '' : 's'} loaded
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
              placeholder="Search ID, kind, summary, error…"
              className="h-8 pl-8"
              aria-label="Search requests"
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
              <SelectTrigger className="h-8 w-[155px]">
                <SelectValue placeholder="Status" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All statuses</SelectItem>
                {REQUEST_STATUS_OPTIONS.map((status) => (
                  <SelectItem key={status} value={status}>
                    {status}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select
              value={filters.kind || 'all'}
              onValueChange={(value) => setFilters({ kind: value === 'all' ? '' : value })}
            >
              <SelectTrigger className="h-8 w-[190px]">
                <SelectValue placeholder="Kind" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All kinds</SelectItem>
                {REQUEST_KIND_OPTIONS.map((kind) => (
                  <SelectItem key={kind} value={kind}>
                    {kindLabel(kind)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {hasFilters && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setSearchInput('')
                  setFilters({ status: '', kind: '', q: '' })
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
            Failed to load requests: {resource.error}
          </CardContent>
        </Card>
      )}

      {resource.loading && requests.length === 0 ? (
        <Skeleton className="h-96 rounded-xl" />
      ) : (
        <>
          <Card className="overflow-hidden">
            <CardContent className="overflow-x-auto px-0">
              {requests.length === 0 && resource.loadedOnce ? (
                <div className="py-16 text-center text-sm text-muted-foreground">
                  {hasFilters ? 'No requests match the current filters.' : 'No requests yet.'}
                </div>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="pl-6">Request</TableHead>
                      <TableHead>Mode</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead>Attempt</TableHead>
                      <TableHead>Updated</TableHead>
                      <TableHead className="w-10 pr-6" />
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {requests.map((request) => {
                      const summary = summaryOf(request)
                      return (
                        <TableRow
                          key={request.id}
                          onClick={() => onOpenRequest(request.id)}
                          className="cursor-pointer"
                        >
                          <TableCell className="max-w-md pl-6">
                            <div className="font-medium">{kindLabel(request.kind)}</div>
                            <div className="mt-0.5 flex items-center gap-2 font-mono text-xs text-muted-foreground">
                              {shortId(request.id)}
                              {summary && (
                                <span className="truncate font-sans text-muted-foreground/80">
                                  · {summary}
                                </span>
                              )}
                            </div>
                          </TableCell>
                          <TableCell>
                            {request.mode ? (
                              <ModeBadge mode={request.mode} />
                            ) : (
                              <span className="text-muted-foreground">—</span>
                            )}
                          </TableCell>
                          <TableCell>
                            <StatusBadge status={request.status} />
                          </TableCell>
                          <TableCell className="font-mono text-xs">
                            {request.attempt}/{request.maxAttempts}
                          </TableCell>
                          <TableCell className="text-xs text-muted-foreground">
                            {timeAgo(request.updatedAt)}
                          </TableCell>
                          <TableCell className="pr-6 text-right">
                            <ArrowRight className="size-3.5 text-muted-foreground" />
                          </TableCell>
                        </TableRow>
                      )
                    })}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>
          <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-muted-foreground">
            <span>
              Showing {requests.length} loaded request{requests.length === 1 ? '' : 's'}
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
              <Badge variant="outline">No more requests</Badge>
            )}
          </div>
        </>
      )}
    </div>
  )
}
