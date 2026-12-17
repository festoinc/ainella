import { CheckCircle2, ExternalLink, FileText, HelpCircle, TestTube2 } from 'lucide-react'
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
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { useArtifactViewer } from '@/components/artifact-viewer'
import { CoverageBadge, ModeBadge, RunStatusBadge, SurfaceBadge } from '@/components/status-badges'
import { useLiveData } from '@/lib/use-live-data'
import { fmtDateTime, kindLabel, timeAgo, type ContractShape, type ScenarioDetail } from '@/lib/api'

function ScenarioFlow({ contract }: { contract: ContractShape }) {
  const steps = contract.steps && contract.steps.length > 0 ? contract.steps : contract.actions || []
  const expectedResults =
    contract.expected_result && contract.expected_result.trim().length > 0
      ? [contract.expected_result]
      : contract.expected_results || []
  const hasContent =
    steps.length > 0 ||
    expectedResults.length > 0 ||
    (contract.preconditions && contract.preconditions.length > 0)

  if (!hasContent) {
    return <p className="text-sm text-muted-foreground">No structured scenario steps recorded.</p>
  }

  return (
    <div className="space-y-5">
      {contract.preconditions && contract.preconditions.length > 0 && (
        <div className="space-y-1.5">
          <h4 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
            Preconditions
          </h4>
          <ul className="list-disc space-y-1 pl-5 text-sm">
            {contract.preconditions.map((item, index) => (
              <li key={index}>{item}</li>
            ))}
          </ul>
        </div>
      )}

      {steps.length > 0 && (
        <div className="space-y-3">
          <h4 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
            Scenario steps
          </h4>
          <ol className="space-y-0">
            {steps.map((step, index) => (
              <li key={index} className="flex gap-3 pb-4 last:pb-0">
                <div className="flex flex-col items-center">
                  <span className="grid size-6 shrink-0 place-items-center rounded-full border bg-background text-[11px] font-semibold">
                    {index + 1}
                  </span>
                  {index < steps.length - 1 && <span className="mt-1 w-px flex-1 bg-border" />}
                </div>
                <span className="pt-0.5 text-sm leading-relaxed">{step}</span>
              </li>
            ))}
          </ol>
        </div>
      )}

      {expectedResults.length > 0 && (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50/60 p-4">
          <div className="flex items-center gap-2 text-xs font-semibold tracking-wide text-emerald-700 uppercase">
            <CheckCircle2 className="size-4" />
            Expected result
          </div>
          {expectedResults.length === 1 ? (
            <p className="mt-1.5 text-sm font-medium text-emerald-950">{expectedResults[0]}</p>
          ) : (
            <ul className="mt-1.5 list-disc space-y-1 pl-5 text-sm text-emerald-950">
              {expectedResults.map((item, index) => (
                <li key={index}>{item}</li>
              ))}
            </ul>
          )}
        </div>
      )}

    </div>
  )
}

export function ScenarioSheet({ scenarioId, onClose }: { scenarioId: string | null; onClose: () => void }) {
  return (
    <Sheet open={scenarioId !== null} onOpenChange={(open) => !open && onClose()}>
      {scenarioId && <ScenarioSheetBody key={scenarioId} scenarioId={scenarioId} />}
    </Sheet>
  )
}

function ScenarioSheetBody({ scenarioId }: { scenarioId: string }) {
  const { openArtifact } = useArtifactViewer()
  const { data, loading, error } = useLiveData<ScenarioDetail>(
    `/api/scenarios/${encodeURIComponent(scenarioId)}`,
    {
      resources: ['scenarios', 'requests', 'test-runs', 'artifacts'],
      intervalMs: 12_000,
    },
  )

  return (
    <SheetContent className="w-full overflow-y-auto sm:max-w-2xl">
      {loading && !data ? (
        <div className="space-y-4 p-6">
          <Skeleton className="h-5 w-40" />
          <Skeleton className="h-7 w-4/5" />
          <Skeleton className="h-20 w-full" />
          <Skeleton className="h-40 w-full" />
        </div>
      ) : error || !data ? (
        <div className="p-6 text-sm text-destructive">{error || 'Scenario not found.'}</div>
      ) : (
        <>
          <SheetHeader className="gap-3 border-b px-6 pb-5">
            <div className="flex flex-wrap items-center gap-2">
              <ModeBadge mode={data.scenario.mode} />
              <SurfaceBadge surface={data.scenario.surface} />
              <CoverageBadge coverage={data.scenario.coverage} />
              <Badge variant="outline" className="font-mono text-[10px] font-normal text-muted-foreground">
                {data.scenario.id}
              </Badge>
            </div>
            <SheetTitle className="text-xl leading-snug">{data.scenario.title}</SheetTitle>
            <SheetDescription>{data.scenario.description}</SheetDescription>
          </SheetHeader>

          <div className="space-y-6 px-6 pb-8">
            <section className="space-y-3">
              <div className="flex items-center gap-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                <TestTube2 className="size-3.5" />
                Scenario flow
              </div>
              <div className="rounded-xl border bg-muted/20 p-4">
                <ScenarioFlow contract={data.scenario.contract} />
              </div>
            </section>

            <Separator />

            <section className="space-y-3">
              <div className="flex items-center gap-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                <FileText className="size-3.5" />
                {data.scenario.mode === 'tdd' ? 'Documentation sources' : 'Observed evidence'}
              </div>
              {data.scenario.mode === 'tdd' ? (
                data.scenario.sourceRefs.length > 0 ? (
                  <div className="flex flex-wrap gap-2">
                    {data.scenario.sourceRefs.map((ref) => (
                      <Badge key={ref} variant="secondary" className="font-mono text-[11px] font-normal">
                        {ref}
                      </Badge>
                    ))}
                  </div>
                ) : (
                  <p className="text-sm text-muted-foreground">No documentation references.</p>
                )
              ) : data.scenario.evidence.length > 0 ? (
                <div className="space-y-2">
                  {data.scenario.evidence.map((item) => (
                    <div key={item} className="flex items-center gap-2 rounded-lg border px-3 py-2 text-sm">
                      <FileText className="size-3.5 text-muted-foreground" />
                      <span className="font-mono text-xs">{item}</span>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-sm text-muted-foreground">No observed evidence attached.</p>
              )}
            </section>

            <Separator />

            <section className="space-y-3">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                  <TestTube2 className="size-3.5" />
                  Linked tests
                </div>
                <Badge variant="secondary">{data.scenario.links.length}</Badge>
              </div>
              {data.scenario.links.length === 0 ? (
                <div className="rounded-lg border border-dashed px-4 py-6 text-center text-sm text-muted-foreground">
                  No tests linked yet. Submit a <span className="font-mono">create_test</span> request
                  through MCP.
                </div>
              ) : (
                <div className="overflow-hidden rounded-xl border">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead className="pl-4">Test</TableHead>
                        <TableHead>Result</TableHead>
                        <TableHead className="pr-4 text-right">Last run</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {data.scenario.links.map((link) => (
                        <TableRow key={`${link.testFile}-${link.testName}`}>
                          <TableCell className="pl-4">
                            <div className="text-sm font-medium">{link.testName}</div>
                            <div className="font-mono text-xs text-muted-foreground">{link.testFile}</div>
                          </TableCell>
                          <TableCell>
                            {link.latestStatus ? (
                              <RunStatusBadge status={link.latestStatus} />
                            ) : (
                              <Badge variant="outline">Not run</Badge>
                            )}
                          </TableCell>
                          <TableCell className="pr-4 text-right text-xs text-muted-foreground">
                            {link.lastRunAt ? timeAgo(link.lastRunAt) : '—'}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}
            </section>

            {data.scenario.openQuestions.length > 0 && (
              <>
                <Separator />
                <section className="space-y-3">
                  <div className="flex items-center gap-2 text-xs font-semibold tracking-wide text-amber-700 uppercase">
                    <HelpCircle className="size-3.5" />
                    Open questions
                  </div>
                  <div className="rounded-xl border border-amber-200 bg-amber-50/60 p-4">
                    <ul className="list-disc space-y-1.5 pl-5 text-sm text-amber-900">
                      {data.scenario.openQuestions.map((question, index) => (
                        <li key={index}>{question}</li>
                      ))}
                    </ul>
                  </div>
                </section>
              </>
            )}

            {(data.sourceRequest || data.artifacts.length > 0) && (
              <>
                <Separator />
                <section className="space-y-4">
                  {data.sourceRequest && (
                    <div className="space-y-2">
                      <div className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                        Source request
                      </div>
                      <div className="grid grid-cols-[110px_1fr] gap-x-4 gap-y-2 text-sm">
                        <span className="text-muted-foreground">Request</span>
                        <span className="font-mono text-xs">{data.sourceRequest.id}</span>
                        <span className="text-muted-foreground">Kind</span>
                        <span>{kindLabel(data.sourceRequest.kind)}</span>
                        <span className="text-muted-foreground">Created</span>
                        <span>{fmtDateTime(data.sourceRequest.createdAt)}</span>
                      </div>
                    </div>
                  )}
                  {data.artifacts.length > 0 && (
                    <div className="space-y-2">
                      <div className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                        Artifacts
                      </div>
                      <div className="space-y-2">
                        {data.artifacts.map((artifact) => (
                          <button
                            key={artifact.id}
                            type="button"
                            onClick={() => openArtifact(artifact.id)}
                            className="flex w-full items-center gap-2 rounded-lg border px-3 py-2 text-left text-sm transition-colors hover:bg-muted/60"
                          >
                            <ExternalLink className="size-3.5 shrink-0 text-muted-foreground" />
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
                    </div>
                  )}
                </section>
              </>
            )}
          </div>
        </>
      )}
    </SheetContent>
  )
}
