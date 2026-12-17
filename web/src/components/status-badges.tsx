import { BookOpen, Braces, Monitor, Radar } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { cn } from '@/lib/utils'
import type {
  CoverageStatus,
  DeliveryStatus,
  RequestStatus,
  ScenarioMode,
  ScenarioSurface,
} from '@/lib/api'

const statusStyles: Record<RequestStatus, { label: string; className: string; dot: string }> = {
  queued: {
    label: 'Queued',
    className: 'border-zinc-200 bg-zinc-50 text-zinc-600',
    dot: 'bg-zinc-400',
  },
  running: {
    label: 'Running',
    className: 'border-sky-200 bg-sky-50 text-sky-700',
    dot: 'bg-sky-500 animate-pulse',
  },
  reviewing: {
    label: 'Reviewing',
    className: 'border-violet-200 bg-violet-50 text-violet-700',
    dot: 'bg-violet-500 animate-pulse',
  },
  approved: {
    label: 'Approved',
    className: 'border-emerald-200 bg-emerald-50 text-emerald-700',
    dot: 'bg-emerald-500',
  },
  rejected: {
    label: 'Rejected',
    className: 'border-rose-200 bg-rose-50 text-rose-700',
    dot: 'bg-rose-500',
  },
  failed: {
    label: 'Failed',
    className: 'border-red-200 bg-red-50 text-red-700',
    dot: 'bg-red-500',
  },
  cancelled: {
    label: 'Cancelled',
    className: 'border-zinc-200 bg-zinc-50 text-zinc-500',
    dot: 'bg-zinc-400',
  },
}

export function StatusBadge({ status }: { status: RequestStatus }) {
  const meta = statusStyles[status] || statusStyles.queued
  return (
    <Badge variant="outline" className={cn('gap-1.5', meta.className)}>
      <span className={cn('size-1.5 rounded-full', meta.dot)} />
      {meta.label}
    </Badge>
  )
}

const coverageStyles: Record<CoverageStatus, { label: string; className: string; dot: string }> = {
  covered: {
    label: 'Covered',
    className: 'border-emerald-200 bg-emerald-50 text-emerald-700',
    dot: 'bg-emerald-500',
  },
  failing: {
    label: 'Failing',
    className: 'border-rose-200 bg-rose-50 text-rose-700',
    dot: 'bg-rose-500',
  },
  uncovered: {
    label: 'Uncovered',
    className: 'border-amber-200 bg-amber-50 text-amber-700',
    dot: 'bg-amber-500',
  },
  unknown: {
    label: 'Unknown',
    className: 'border-zinc-200 bg-zinc-50 text-zinc-600',
    dot: 'bg-zinc-400',
  },
}

export function CoverageBadge({ coverage }: { coverage: CoverageStatus }) {
  const meta = coverageStyles[coverage] || coverageStyles.unknown
  return (
    <Badge variant="outline" className={cn('gap-1.5', meta.className)}>
      <span className={cn('size-1.5 rounded-full', meta.dot)} />
      {meta.label}
    </Badge>
  )
}

export function ModeBadge({ mode }: { mode: ScenarioMode }) {
  if (mode === 'tdd') {
    return (
      <Badge variant="outline" className="gap-1 border-blue-200 bg-blue-50 text-blue-700">
        <BookOpen className="size-3" />
        TDD
      </Badge>
    )
  }
  return (
    <Badge variant="outline" className="gap-1 border-violet-200 bg-violet-50 text-violet-700">
      <Radar className="size-3" />
      Direct Testing
    </Badge>
  )
}

export function VerdictBadge({ verdict }: { verdict: string }) {
  const className =
    verdict === 'approved'
      ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
      : verdict === 'rejected'
        ? 'border-rose-200 bg-rose-50 text-rose-700'
        : 'border-amber-200 bg-amber-50 text-amber-700'
  return (
    <Badge variant="outline" className={className}>
      {verdict.replace(/_/g, ' ')}
    </Badge>
  )
}

export function RunStatusBadge({ status }: { status: 'passed' | 'failed' | 'skipped' }) {
  const className =
    status === 'passed'
      ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
      : status === 'skipped'
        ? 'border-amber-200 bg-amber-50 text-amber-700'
        : 'border-rose-200 bg-rose-50 text-rose-700'
  const dotClassName =
    status === 'passed'
      ? 'bg-emerald-500'
      : status === 'skipped'
        ? 'bg-amber-500'
        : 'bg-rose-500'
  return (
    <Badge variant="outline" className={cn('gap-1.5', className)}>
      <span className={cn('size-1.5 rounded-full', dotClassName)} />
      {status}
    </Badge>
  )
}

export function SurfaceBadge({ surface }: { surface: ScenarioSurface }) {
  if (surface === 'ui') {
    return (
      <Badge variant="outline" className="gap-1 border-cyan-200 bg-cyan-50 text-cyan-700">
        <Monitor className="size-3" />
        UI
      </Badge>
    )
  }
  return (
    <Badge variant="outline" className="gap-1 border-zinc-200 bg-zinc-50 text-zinc-700">
      <Braces className="size-3" />
      API
    </Badge>
  )
}

const deliveryStyles: Record<DeliveryStatus, { label: string; className: string; dot: string }> = {
  pending: {
    label: 'Pending',
    className: 'border-zinc-200 bg-zinc-50 text-zinc-600',
    dot: 'bg-zinc-400',
  },
  not_applicable: {
    label: 'Not needed',
    className: 'border-zinc-200 bg-zinc-50 text-zinc-600',
    dot: 'bg-zinc-400',
  },
  local_merged: {
    label: 'Local merged',
    className: 'border-emerald-200 bg-emerald-50 text-emerald-700',
    dot: 'bg-emerald-500',
  },
  remote_pushed: {
    label: 'Pushed',
    className: 'border-emerald-200 bg-emerald-50 text-emerald-700',
    dot: 'bg-emerald-500',
  },
  failed: {
    label: 'Failed',
    className: 'border-rose-200 bg-rose-50 text-rose-700',
    dot: 'bg-rose-500',
  },
}

export function DeliveryBadge({ status }: { status: DeliveryStatus }) {
  const meta = deliveryStyles[status] || deliveryStyles.pending
  return (
    <Badge variant="outline" className={cn('gap-1.5', meta.className)}>
      <span className={cn('size-1.5 rounded-full', meta.dot)} />
      {meta.label}
    </Badge>
  )
}
