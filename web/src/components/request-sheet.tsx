import {
  Clock,
  FileText,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  History,
  MessageSquareText,
} from 'lucide-react'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from '@/components/ui/accordion'
import { Badge } from '@/components/ui/badge'
import { Separator } from '@/components/ui/separator'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet'
import { Skeleton } from '@/components/ui/skeleton'
import { useArtifactViewer } from '@/components/artifact-viewer'
import { DeliveryBadge, ModeBadge, StatusBadge, VerdictBadge } from '@/components/status-badges'
import { useLiveData } from '@/lib/use-live-data'
import {
  fmtDateTime,
  fmtTime,
  isTerminal,
  kindLabel,
  summaryOf,
  type RequestDetail,
  type ReviewFinding,
} from '@/lib/api'

function severityClass(severity: ReviewFinding['severity']): string {
  if (severity === 'blocker') return 'border-rose-200 bg-rose-50 text-rose-700'
  if (severity === 'warning') return 'border-amber-200 bg-amber-50 text-amber-700'
  return 'border-zinc-200 bg-zinc-50 text-zinc-600'
}

function eventFindings(data: unknown): ReviewFinding[] {
  if (!data || typeof data !== 'object') return []
  const findings = (data as { findings?: unknown }).findings
  if (!Array.isArray(findings)) return []
  return findings.filter((finding): finding is ReviewFinding => {
    if (!finding || typeof finding !== 'object') return false
    const candidate = finding as Partial<ReviewFinding>
    return (
      typeof candidate.message === 'string' &&
      (candidate.severity === 'blocker' ||
        candidate.severity === 'warning' ||
        candidate.severity === 'info')
    )
  })
}

export function RequestSheet({ requestId, onClose }: { requestId: string | null; onClose: () => void }) {
  return (
    <Sheet open={requestId !== null} onOpenChange={(open) => !open && onClose()}>
      {requestId && <RequestSheetBody key={requestId} requestId={requestId} />}
    </Sheet>
  )
}

function RequestSheetBody({ requestId }: { requestId: string }) {
  const { data, loading, error } = useLiveData<RequestDetail>(
    `/api/requests/${encodeURIComponent(requestId)}`,
    {
      resources: ['requests', 'artifacts', 'scenarios', 'test-runs'],
      requestId,
      intervalMs: 12_000,
    },
  )

  return (
    <SheetContent className="w-full overflow-y-auto sm:max-w-2xl">
      {loading && !data ? (
        <div className="space-y-4 p-6">
          <Skeleton className="h-5 w-36" />
          <Skeleton className="h-7 w-60" />
          <Skeleton className="h-28 w-full" />
          <Skeleton className="h-40 w-full" />
        </div>
      ) : error || !data ? (
        <div className="p-6 text-sm text-destructive">{error || 'Request not found.'}</div>
      ) : (
        <RequestDetailBody data={data} />
      )}
    </SheetContent>
  )
}

function RequestDetailBody({ data }: { data: RequestDetail }) {
  const { openArtifact } = useArtifactViewer()
  const { request, events, reviews, artifacts, deliveryConfig } = data
  const summary = summaryOf(request)
  const terminal = isTerminal(request.status)
  const deliveryStatus = request.deliveryStatus || 'pending'
  const deliveryMode = request.deliveryMode || deliveryConfig?.mode || null
  const deliveryTargetBranch =
    request.deliveryTargetBranch || deliveryConfig?.targetBranch || null
  const deliveryRemote =
    request.deliveryRemote ??
    (deliveryMode === 'remote' ? deliveryConfig?.remote ?? null : null)

  return (
    <>
      <SheetHeader className="gap-3 border-b px-6 pb-5">
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge status={request.status} />
          {request.mode && <ModeBadge mode={request.mode} />}
          <Badge variant="outline">
            attempt {request.attempt}/{request.maxAttempts}
          </Badge>
          {!terminal && (
            <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
              <span className="size-1.5 animate-pulse rounded-full bg-sky-500" />
              live
            </span>
          )}
        </div>
        <SheetTitle className="text-xl">{kindLabel(request.kind)}</SheetTitle>
        <SheetDescription className="font-mono text-xs">{request.id}</SheetDescription>
      </SheetHeader>

      <div className="space-y-6 px-6 pb-8">
        <section className="space-y-3">
          <div className="grid grid-cols-[110px_1fr] gap-x-4 gap-y-2.5 text-sm">
            <span className="text-muted-foreground">Created</span>
            <span>{fmtDateTime(request.createdAt)}</span>
            <span className="text-muted-foreground">Started</span>
            <span>{fmtDateTime(request.startedAt)}</span>
            <span className="text-muted-foreground">Finished</span>
            <span>{fmtDateTime(request.finishedAt)}</span>
            {request.branch && (
              <>
                <span className="text-muted-foreground">Branch</span>
                <span className="inline-flex items-center gap-1.5 font-mono text-xs">
                  <GitBranch className="size-3" />
                  {request.branch}
                </span>
              </>
            )}
            {summary && (
              <>
                <span className="text-muted-foreground">Summary</span>
                <span>{summary}</span>
              </>
            )}
            {request.error && (
              <>
                <span className="text-muted-foreground">Error</span>
                <span className="text-destructive">{request.error}</span>
              </>
            )}
          </div>
        </section>

        <Separator />

        <section className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
              <GitMerge className="size-3.5" />
              Delivery
            </div>
            <DeliveryBadge status={deliveryStatus} />
          </div>
          <div className="grid grid-cols-[130px_1fr] gap-x-4 gap-y-2.5 text-sm">
            <span className="text-muted-foreground">Mode</span>
            <span className="capitalize">{deliveryMode ?? '—'}</span>
            <span className="text-muted-foreground">Target branch</span>
            <span className="font-mono text-xs">{deliveryTargetBranch ?? '—'}</span>
            {deliveryMode === 'remote' && (
              <>
                <span className="text-muted-foreground">Remote</span>
                <span className="break-all font-mono text-xs">
                  {deliveryRemote || '—'}
                </span>
              </>
            )}
            <span className="text-muted-foreground">Delivery status</span>
            <span className="inline-flex">
              <DeliveryBadge status={deliveryStatus} />
            </span>
            <span className="text-muted-foreground">Delivered commit</span>
            <span className="inline-flex items-center gap-1.5 break-all font-mono text-xs">
              {request.deliveredCommitSha ? (
                <>
                  <GitCommitHorizontal className="size-3 shrink-0" />
                  <span title={request.deliveredCommitSha}>{request.deliveredCommitSha}</span>
                </>
              ) : (
                '—'
              )}
            </span>
            <span className="text-muted-foreground">Delivered at</span>
            <span>{fmtDateTime(request.deliveredAt ?? null)}</span>
            {request.deliveryError && (
              <>
                <span className="text-muted-foreground">Delivery error</span>
                <span className="break-words text-destructive">{request.deliveryError}</span>
              </>
            )}
          </div>
        </section>

        <Accordion type="single" collapsible className="rounded-xl border px-4">
          <AccordionItem value="input">
            <AccordionTrigger className="text-sm">Input payload</AccordionTrigger>
            <AccordionContent>
              <pre className="max-h-72 overflow-auto rounded-lg bg-muted p-3 font-mono text-xs whitespace-pre-wrap">
                {JSON.stringify(request.input, null, 2)}
              </pre>
            </AccordionContent>
          </AccordionItem>
          {request.result && (
            <AccordionItem value="result">
              <AccordionTrigger className="text-sm">Worker result</AccordionTrigger>
              <AccordionContent>
                <pre className="max-h-80 overflow-auto rounded-lg bg-muted p-3 font-mono text-xs whitespace-pre-wrap">
                  {JSON.stringify(request.result, null, 2)}
                </pre>
              </AccordionContent>
            </AccordionItem>
          )}
        </Accordion>

        <Separator />

        <section className="space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
              <MessageSquareText className="size-3.5" />
              Architect reviews
            </div>
            <Badge variant="secondary">{reviews.length}</Badge>
          </div>
          {reviews.length === 0 ? (
            <p className="text-sm text-muted-foreground">No review recorded yet.</p>
          ) : (
            <div className="space-y-3">
              {reviews.map((review) => (
                <div key={review.id} className="rounded-xl border p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <VerdictBadge verdict={review.verdict} />
                    <span className="text-xs text-muted-foreground">
                      attempt {review.attempt} · {fmtDateTime(review.createdAt)}
                    </span>
                  </div>
                  <p className="mt-2.5 text-sm">{review.summary}</p>
                  {review.findings.length > 0 && (
                    <ul className="mt-3 space-y-2">
                      {review.findings.map((finding, index) => (
                        <li key={index} className="flex items-start gap-2 text-sm">
                          <Badge
                            variant="outline"
                            className={`mt-0.5 shrink-0 text-[10px] uppercase ${severityClass(finding.severity)}`}
                          >
                            {finding.severity}
                          </Badge>
                          <span>
                            {finding.file && (
                              <span className="mr-1.5 font-mono text-xs text-muted-foreground">
                                {finding.file}
                              </span>
                            )}
                            {finding.message}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                  <Accordion type="single" collapsible className="mt-3 rounded-lg border px-3">
                    <AccordionItem value="raw-review" className="border-b-0">
                      <AccordionTrigger className="text-xs text-muted-foreground">
                        Raw review JSON
                      </AccordionTrigger>
                      <AccordionContent>
                        <pre className="max-h-64 overflow-auto rounded-lg bg-muted p-3 font-mono text-xs whitespace-pre-wrap">
                          {JSON.stringify(
                            review.raw ?? {
                              verdict: review.verdict,
                              summary: review.summary,
                              findings: review.findings,
                            },
                            null,
                            2,
                          )}
                        </pre>
                      </AccordionContent>
                    </AccordionItem>
                  </Accordion>
                </div>
              ))}
            </div>
          )}
        </section>

        <Separator />

        <section className="space-y-3">
          <div className="flex items-center gap-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
            <History className="size-3.5" />
            Event timeline
          </div>
          <div className="space-y-0">
            {events.map((event, index) => (
              <div key={event.id} className="relative flex gap-3 pb-4 last:pb-0">
                <div className="relative flex flex-col items-center">
                  <span className="mt-1.5 size-2 shrink-0 rounded-full bg-foreground/70 ring-4 ring-background" />
                  {index < events.length - 1 && <span className="mt-1 w-px flex-1 bg-border" />}
                </div>
                <div className="min-w-0 flex-1 pb-0.5">
                  <div className="text-sm font-medium capitalize">
                    {event.type.replace(/_/g, ' ')}
                  </div>
                  {event.message && (
                    <div className="mt-0.5 text-xs text-muted-foreground">{event.message}</div>
                  )}
                  {eventFindings(event.data).length > 0 && (
                    <ul className="mt-2 space-y-1.5">
                      {eventFindings(event.data).map((finding, findingIndex) => (
                        <li key={findingIndex} className="flex items-start gap-2 text-xs">
                          <Badge
                            variant="outline"
                            className={`mt-0.5 shrink-0 text-[10px] uppercase ${severityClass(finding.severity)}`}
                          >
                            {finding.severity}
                          </Badge>
                          <span>
                            {finding.file && (
                              <span className="mr-1.5 font-mono text-[11px] text-muted-foreground">
                                {finding.file}
                              </span>
                            )}
                            {finding.message}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                  <div className="mt-1 flex items-center gap-1 text-[11px] text-muted-foreground/80">
                    <Clock className="size-2.5" />
                    {fmtTime(event.createdAt)}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </section>

        {artifacts.length > 0 && (
          <>
            <Separator />
            <section className="space-y-3">
              <div className="flex items-center gap-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                <FileText className="size-3.5" />
                Artifacts
              </div>
              <div className="space-y-2">
                {artifacts.map((artifact) => (
                  <button
                    key={artifact.id}
                    type="button"
                    onClick={() => openArtifact(artifact.id)}
                    className="flex w-full items-center gap-2 rounded-lg border px-3 py-2 text-left text-sm transition-colors hover:bg-muted/60"
                  >
                    <FileText className="size-3.5 shrink-0 text-muted-foreground" />
                    <span className="truncate font-medium">{artifact.title}</span>
                    <Badge variant="outline" className="shrink-0 font-mono text-[10px] font-normal text-muted-foreground">
                      {artifact.kind}
                    </Badge>
                    <span className="ml-auto hidden truncate font-mono text-xs text-muted-foreground sm:inline">
                      {artifact.path}
                    </span>
                  </button>
                ))}
              </div>
            </section>
          </>
        )}
      </div>
    </>
  )
}
