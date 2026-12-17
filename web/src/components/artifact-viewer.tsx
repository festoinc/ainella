import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import {
  AlertCircle,
  Braces,
  Check,
  Copy,
  FileText,
  RefreshCw,
  Search,
  WrapText,
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet'
import { Skeleton } from '@/components/ui/skeleton'
import { useLiveData } from '@/lib/use-live-data'
import { cn } from '@/lib/utils'
import { fmtDateTime, shortId, type ArtifactContentResponse } from '@/lib/api'

interface ArtifactViewerContextValue {
  openArtifact: (artifactId: string) => void
  closeArtifact: () => void
}

const ArtifactViewerContext = createContext<ArtifactViewerContextValue>({
  openArtifact: () => {},
  closeArtifact: () => {},
})

export function useArtifactViewer(): ArtifactViewerContextValue {
  return useContext(ArtifactViewerContext)
}

export function ArtifactViewerProvider({
  children,
  onOpenRequest,
}: {
  children: ReactNode
  onOpenRequest?: (requestId: string) => void
}) {
  const [artifactId, setArtifactId] = useState<string | null>(null)
  return (
    <ArtifactViewerContext.Provider
      value={{
        openArtifact: (id) => setArtifactId(id),
        closeArtifact: () => setArtifactId(null),
      }}
    >
      {children}
      <ArtifactViewerSheet
        artifactId={artifactId}
        onClose={() => setArtifactId(null)}
        onOpenRequest={onOpenRequest}
      />
    </ArtifactViewerContext.Provider>
  )
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function highlightLine(line: string, needle: string, keyPrefix: string): ReactNode {
  if (!needle) return line || '\u00a0'
  const lowerLine = line.toLowerCase()
  const lowerNeedle = needle.toLowerCase()
  const parts: ReactNode[] = []
  let cursor = 0
  let matchIndex = lowerLine.indexOf(lowerNeedle, cursor)
  let partIndex = 0
  while (matchIndex >= 0) {
    if (matchIndex > cursor) {
      parts.push(line.slice(cursor, matchIndex))
    }
    parts.push(
      <mark
        key={`${keyPrefix}-${partIndex}`}
        className="rounded-sm bg-amber-200 px-0.5 text-foreground"
      >
        {line.slice(matchIndex, matchIndex + lowerNeedle.length)}
      </mark>,
    )
    partIndex += 1
    cursor = matchIndex + lowerNeedle.length
    matchIndex = lowerLine.indexOf(lowerNeedle, cursor)
  }
  if (cursor < line.length) parts.push(line.slice(cursor))
  return parts.length > 0 ? parts : '\u00a0'
}

function ArtifactViewerSheet({
  artifactId,
  onClose,
  onOpenRequest,
}: {
  artifactId: string | null
  onClose: () => void
  onOpenRequest?: (requestId: string) => void
}) {
  return (
    <Sheet open={artifactId !== null} onOpenChange={(open) => !open && onClose()}>
      {artifactId && (
        <ArtifactViewerBody
          key={artifactId}
          artifactId={artifactId}
          onClose={onClose}
          onOpenRequest={onOpenRequest}
        />
      )}
    </Sheet>
  )
}

function ArtifactViewerBody({
  artifactId,
  onClose,
  onOpenRequest,
}: {
  artifactId: string
  onClose: () => void
  onOpenRequest?: (requestId: string) => void
}) {
  const { data, loading, error, errorCode, refreshing, refresh } =
    useLiveData<ArtifactContentResponse>(
      `/api/artifacts/${encodeURIComponent(artifactId)}/content`,
      { resources: ['artifacts', 'requests'], intervalMs: 12_000 },
    )
  const [wrap, setWrap] = useState(false)
  const [prettify, setPrettify] = useState(true)
  const [search, setSearch] = useState('')
  const [copied, setCopied] = useState(false)
  const [copyError, setCopyError] = useState(false)
  const copyTimer = useRef<number | null>(null)

  useEffect(
    () => () => {
      if (copyTimer.current) window.clearTimeout(copyTimer.current)
    },
    [],
  )

  const rawContent = data?.content ?? ''
  const prettyContent = useMemo(() => {
    if (!data?.isJson) return rawContent
    try {
      return JSON.stringify(JSON.parse(rawContent), null, 2)
    } catch {
      return rawContent
    }
  }, [data?.isJson, rawContent])
  const displayContent = data?.isJson && prettify ? prettyContent : rawContent
  const lines = useMemo(() => displayContent.split('\n'), [displayContent])
  const needle = search.trim()
  const matchCount = useMemo(() => {
    if (!needle) return 0
    const lower = displayContent.toLowerCase()
    const lowerNeedle = needle.toLowerCase()
    let count = 0
    let index = lower.indexOf(lowerNeedle)
    while (index >= 0) {
      count += 1
      index = lower.indexOf(lowerNeedle, index + lowerNeedle.length)
    }
    return count
  }, [displayContent, needle])

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(displayContent)
      setCopied(true)
      setCopyError(false)
      if (copyTimer.current) window.clearTimeout(copyTimer.current)
      copyTimer.current = window.setTimeout(() => setCopied(false), 1800)
    } catch {
      setCopyError(true)
      setCopied(false)
    }
  }

  const artifact = data?.artifact
  return (
    <SheetContent className="flex h-full w-full flex-col gap-0 overflow-hidden p-0 sm:max-w-4xl">
      <SheetHeader className="gap-3 border-b px-6 pt-5 pb-4">
        <div className="flex flex-wrap items-center gap-2 pr-8">
          <Badge variant="outline" className="gap-1.5">
            <FileText className="size-3" />
            Artifact viewer
          </Badge>
          {artifact && (
            <Badge
              variant="outline"
              className="font-mono text-[10px] font-normal text-muted-foreground"
            >
              {artifact.kind}
            </Badge>
          )}
          {artifact && (
            <span className="text-xs text-muted-foreground">
              {fmtDateTime(artifact.createdAt)} · {formatBytes(data?.totalBytes ?? 0)}
            </span>
          )}
          {refreshing && (
            <span className="text-xs text-muted-foreground">Refreshing…</span>
          )}
        </div>
        <SheetTitle className="text-lg leading-snug">
          {artifact?.title ?? 'Loading artifact…'}
        </SheetTitle>
        <SheetDescription className="break-all font-mono text-xs">
          {artifact ? artifact.path : artifactId}
        </SheetDescription>
        {artifact?.requestId && (
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span>Request</span>
            {onOpenRequest ? (
              <button
                type="button"
                onClick={() => {
                  const id = artifact.requestId
                  if (!id) return
                  onClose()
                  onOpenRequest(id)
                }}
                className="font-mono text-xs text-foreground underline-offset-2 hover:underline"
              >
                {shortId(artifact.requestId)}
              </button>
            ) : (
              <span className="font-mono">{shortId(artifact.requestId)}</span>
            )}
            <span>·</span>
            <span className="font-mono">{artifact.id}</span>
          </div>
        )}
      </SheetHeader>

      <div className="flex flex-wrap items-center gap-2 border-b px-6 py-3">
        <div className="relative min-w-[180px] flex-1 sm:max-w-xs">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search in content…"
            className="h-8 pl-8"
            aria-label="Search artifact content"
          />
        </div>
        <span className="min-w-[70px] text-xs text-muted-foreground">
          {needle ? `${matchCount} match${matchCount === 1 ? '' : 'es'}` : ' '}
        </span>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            variant={wrap ? 'secondary' : 'outline'}
            size="sm"
            onClick={() => setWrap((value) => !value)}
            aria-pressed={wrap}
          >
            <WrapText className="size-3.5" />
            Wrap
          </Button>
          {data?.isJson && (
            <Button
              variant={prettify ? 'secondary' : 'outline'}
              size="sm"
              onClick={() => setPrettify((value) => !value)}
              aria-pressed={prettify}
            >
              <Braces className="size-3.5" />
              {prettify ? 'Pretty JSON' : 'Raw JSON'}
            </Button>
          )}
          <Button variant="outline" size="sm" onClick={() => void copy()} disabled={!data}>
            {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
            {copied ? 'Copied' : copyError ? 'Copy failed' : 'Copy'}
          </Button>
          <Button variant="outline" size="sm" onClick={refresh}>
            <RefreshCw className="size-3.5" />
            Refresh
          </Button>
        </div>
      </div>

      {data?.truncated && (
        <div className="mx-6 mt-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
          Preview truncated: showing the first {formatBytes(data.bytesRead)} of{' '}
          {formatBytes(data.totalBytes)} (1 MiB preview cap).
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-hidden px-6 py-4">
        {loading && !data ? (
          <div className="space-y-3">
            <Skeleton className="h-8 w-full" />
            <Skeleton className="h-64 w-full" />
            <Skeleton className="h-32 w-full" />
          </div>
        ) : error && !data ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 rounded-xl border border-destructive/30 bg-destructive/5 p-6 text-center">
            <AlertCircle className="size-5 text-destructive" />
            <div className="text-sm font-medium text-destructive">
              Unable to load artifact content
            </div>
            <div className="max-w-md text-sm text-muted-foreground">
              {error}
              {errorCode ? ` (${errorCode})` : ''}
            </div>
            <Button variant="outline" size="sm" onClick={refresh}>
              <RefreshCw className="size-3.5" />
              Try again
            </Button>
          </div>
        ) : data ? (
          <div className="flex h-full min-h-0 flex-col gap-3">
            {error && (
              <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                Refresh failed: {error}. Showing the last loaded preview.
              </div>
            )}
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
              <span className="font-mono">{artifact?.id}</span>
              <span>{lines.length.toLocaleString()} lines</span>
              <span>
                {formatBytes(data.bytesRead)} read of {formatBytes(data.totalBytes)}
              </span>
              <span>Read-only · redacted preview · plain text</span>
            </div>
            <div className="min-h-0 flex-1 overflow-auto rounded-xl border bg-muted/40">
              <pre
                className={cn(
                  'm-0 p-3 font-mono text-xs leading-5',
                  wrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre',
                )}
              >
                {lines.map((line, index) => (
                  <div key={index} className="flex">
                    <span className="w-10 shrink-0 select-none pr-3 text-right text-muted-foreground/60">
                      {index + 1}
                    </span>
                    <span className="min-w-0 flex-1">
                      {highlightLine(line, needle, String(index))}
                    </span>
                  </div>
                ))}
              </pre>
            </div>
          </div>
        ) : null}
      </div>
    </SheetContent>
  )
}
