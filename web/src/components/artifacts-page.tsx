import { useEffect, useState } from 'react'
import { Eye, FileSearch, FileText, RefreshCw, Search } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { useArtifactViewer } from '@/components/artifact-viewer'
import { usePagedResource } from '@/lib/use-live-data'
import { useUrlFilters } from '@/lib/url-state'
import { fmtDateTime, shortId, type ArtifactRecord, type ArtifactsResponse } from '@/lib/api'

export function ArtifactsPage() {
  const { openArtifact } = useArtifactViewer()
  const [filters, setFilters] = useUrlFilters(['kind', 'requestId', 'q'], {
    kind: '',
    requestId: '',
    q: '',
  })
  const [kindInput, setKindInput] = useState(filters.kind)
  const [requestIdInput, setRequestIdInput] = useState(filters.requestId)
  const [searchInput, setSearchInput] = useState(filters.q)

  useEffect(() => {
    setKindInput(filters.kind)
    setRequestIdInput(filters.requestId)
    setSearchInput(filters.q)
  }, [filters.kind, filters.requestId, filters.q])

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const nextKind = kindInput.trim()
      const nextRequestId = requestIdInput.trim()
      const nextQ = searchInput.trim()
      if (
        nextKind !== filters.kind ||
        nextRequestId !== filters.requestId ||
        nextQ !== filters.q
      ) {
        setFilters({ kind: nextKind, requestId: nextRequestId, q: nextQ })
      }
    }, 250)
    return () => window.clearTimeout(timer)
  }, [kindInput, requestIdInput, searchInput, filters.kind, filters.requestId, filters.q, setFilters])

  const resource = usePagedResource<ArtifactRecord, ArtifactsResponse>({
    endpoint: '/api/artifacts',
    params: { kind: filters.kind, requestId: filters.requestId, q: filters.q },
    limit: 20,
    resources: ['artifacts'],
    intervalMs: 12_000,
    select: (response) => ({
      items: response.artifacts,
      nextCursor: response.next_cursor,
      hasMore: response.has_more,
    }),
    getId: (artifact) => artifact.id,
  })

  const artifacts = resource.items
  const hasFilters = Boolean(filters.kind || filters.requestId || filters.q)

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="space-y-1">
          <h1 className="text-2xl font-semibold tracking-tight">Artifacts</h1>
          <p className="text-sm text-muted-foreground">
            Read-only previews of worker, architect and test evidence. Content is redacted and
            capped at 1 MiB per preview.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Badge variant="outline" className="w-fit gap-1.5">
            <FileText className="size-3" />
            {resource.loadedCount} artifact{resource.loadedCount === 1 ? '' : 's'} loaded
          </Badge>
          <Button variant="outline" size="sm" onClick={resource.refresh}>
            <RefreshCw className="size-3.5" />
            Refresh
          </Button>
        </div>
      </div>

      <Card size="sm">
        <CardContent className="flex flex-col gap-3 px-4 lg:flex-row lg:items-center">
          <div className="relative flex-1 lg:max-w-sm">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={searchInput}
              onChange={(event) => setSearchInput(event.target.value)}
              placeholder="Search title, path, ID, request ID…"
              className="h-8 pl-8"
              aria-label="Search artifacts"
            />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              value={kindInput}
              onChange={(event) => setKindInput(event.target.value)}
              placeholder="Kind (e.g. result)"
              className="h-8 w-[170px] font-mono text-xs"
              aria-label="Filter by artifact kind"
            />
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
                  setKindInput('')
                  setRequestIdInput('')
                  setSearchInput('')
                  setFilters({ kind: '', requestId: '', q: '' })
                }}
              >
                Clear filters
              </Button>
            )}
          </div>
        </CardContent>
      </Card>

      {resource.error && (
        <Card>
          <CardContent className="py-6 text-sm text-destructive">
            Failed to load artifacts: {resource.error}
          </CardContent>
        </Card>
      )}

      {resource.loading && artifacts.length === 0 ? (
        <Skeleton className="h-80 rounded-xl" />
      ) : artifacts.length === 0 && resource.loadedOnce ? (
        <Card>
          <CardContent className="flex flex-col items-center gap-2 py-14 text-center">
            <div className="grid size-10 place-items-center rounded-full bg-muted">
              <FileSearch className="size-5 text-muted-foreground" />
            </div>
            <div className="font-medium">No artifacts found</div>
            <p className="max-w-sm text-sm text-muted-foreground">
              {hasFilters
                ? 'Try clearing the filters or using a different search term.'
                : 'Artifacts appear here as worker and architect runs complete.'}
            </p>
          </CardContent>
        </Card>
      ) : artifacts.length > 0 ? (
        <>
          <Card className="overflow-hidden">
            <CardContent className="overflow-x-auto px-0">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="pl-6">Artifact</TableHead>
                    <TableHead>Kind</TableHead>
                    <TableHead>Request</TableHead>
                    <TableHead>Created</TableHead>
                    <TableHead className="w-10 pr-6" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {artifacts.map((artifact) => (
                    <TableRow
                      key={artifact.id}
                      onClick={() => openArtifact(artifact.id)}
                      className="cursor-pointer"
                    >
                      <TableCell className="max-w-md pl-6">
                        <div className="truncate font-medium">{artifact.title}</div>
                        <div className="truncate font-mono text-xs text-muted-foreground">
                          {artifact.path}
                        </div>
                      </TableCell>
                      <TableCell>
                        <Badge
                          variant="outline"
                          className="font-mono text-[10px] font-normal"
                        >
                          {artifact.kind}
                        </Badge>
                      </TableCell>
                      <TableCell className="font-mono text-xs text-muted-foreground">
                        {artifact.requestId ? shortId(artifact.requestId) : '—'}
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        {fmtDateTime(artifact.createdAt)}
                      </TableCell>
                      <TableCell className="pr-6 text-right">
                        <Eye className="size-3.5 text-muted-foreground" />
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
          <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-muted-foreground">
            <span>
              Showing {artifacts.length} loaded artifact{artifacts.length === 1 ? '' : 's'}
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
              <Badge variant="outline">No more artifacts</Badge>
            )}
          </div>
        </>
      ) : null}
    </div>
  )
}
