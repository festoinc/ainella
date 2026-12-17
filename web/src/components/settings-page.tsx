import { useMemo, useState } from 'react'
import {
  AlertCircle,
  CheckCircle2,
  Globe,
  Info,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import {
  apiDelete,
  apiPost,
  type AllowedHostsResponse,
  type AllowedHostsSource,
} from '@/lib/api'
import { useLiveConnection, useLiveData } from '@/lib/use-live-data'

const SOURCE_LABEL: Record<AllowedHostsSource, string> = {
  settings: 'Persisted settings',
  env: 'Seeded from TEST_ASSET_ALLOWED_HOSTS',
  default: 'Demo default',
}

export function SettingsPage() {
  const { refreshAll } = useLiveConnection()
  const { data, error: loadError, loading, refreshing, refresh } =
    useLiveData<AllowedHostsResponse>('/api/settings/allowed-hosts', {
      resources: ['settings'],
      intervalMs: 12_000,
    })
  const [hostInput, setHostInput] = useState('')
  const [saving, setSaving] = useState(false)
  const [deletingHost, setDeletingHost] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [successMessage, setSuccessMessage] = useState<string | null>(null)

  const allowedHosts = data?.allowedHosts ?? []
  const usageByHost = useMemo(
    () => new Map((data?.usage ?? []).map((entry) => [entry.host, entry.assetIds])),
    [data?.usage],
  )

  const addHost = async () => {
    const candidate = hostInput.trim()
    if (!candidate) {
      setActionError('Enter an exact host/IP or a *.domain wildcard entry.')
      setSuccessMessage(null)
      return
    }
    setSaving(true)
    setActionError(null)
    setSuccessMessage(null)
    try {
      const previous = new Set(allowedHosts)
      const response = await apiPost<AllowedHostsResponse>('/api/settings/allowed-hosts', {
        host: candidate,
      })
      const added =
        response.allowedHosts.find((entry) => !previous.has(entry)) || candidate.toLowerCase()
      setHostInput('')
      setSuccessMessage(`Added allowed host ${added}.`)
      refresh()
      refreshAll()
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const deleteHost = async (host: string) => {
    setDeletingHost(host)
    setActionError(null)
    setSuccessMessage(null)
    try {
      await apiDelete<AllowedHostsResponse>(
        `/api/settings/allowed-hosts/${encodeURIComponent(host)}`,
      )
      setSuccessMessage(`Deleted allowed host ${host}.`)
      refresh()
      refreshAll()
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err))
    } finally {
      setDeletingHost(null)
    }
  }

  const busy = saving || deletingHost !== null
  const errorMessage = actionError || loadError

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="space-y-1">
          <h1 className="text-2xl font-semibold tracking-tight">Settings</h1>
          <p className="text-sm text-muted-foreground">
            Manage runtime manager configuration. Changes are saved in SQLite and apply
            immediately to Test Assets validation and worker/architect workspace preparation
            without restarting the manager.
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => refresh()}
          disabled={loading || refreshing}
          aria-label="Refresh settings"
        >
          <RefreshCw className={refreshing ? 'size-3.5 animate-spin' : 'size-3.5'} />
          Refresh
        </Button>
      </div>

      {errorMessage && (
        <Card className="border-destructive/30">
          <CardContent className="flex items-start gap-2 py-4 text-sm text-destructive">
            <AlertCircle className="mt-0.5 size-4 shrink-0" />
            <span>{errorMessage}</span>
          </CardContent>
        </Card>
      )}
      {successMessage && (
        <Card className="border-emerald-200">
          <CardContent className="flex items-start gap-2 py-4 text-sm text-emerald-700">
            <CheckCircle2 className="mt-0.5 size-4 shrink-0" />
            <span>{successMessage}</span>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <div className="space-y-1">
            <CardTitle className="flex items-center gap-2">
              <ShieldCheck className="size-4 text-muted-foreground" />
              Allowed Test Asset Hosts
            </CardTitle>
            <CardDescription>
              Hosts that canonical <span className="font-mono text-xs">test_assets.yaml</span>{' '}
              URLs may target. Exact hosts/IPs and{' '}
              <span className="font-mono text-xs">*.domain</span> wildcard entries are supported.
              Loopback addresses are reachable only when explicitly listed here; link-local,
              metadata, unspecified and multicast IP literals are always blocked.
            </CardDescription>
          </div>
          <CardAction>
            <div className="flex flex-wrap items-center justify-end gap-2">
              {data?.source && (
                <Badge variant="outline" className="text-[10px]">
                  {SOURCE_LABEL[data.source]}
                </Badge>
              )}
              <Badge variant="outline" className="gap-1.5">
                <Globe className="size-3" />
                {allowedHosts.length} host{allowedHosts.length === 1 ? '' : 's'}
              </Badge>
            </div>
          </CardAction>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex items-start gap-2 rounded-lg border bg-muted/40 p-3 text-xs text-muted-foreground">
            <Info className="mt-0.5 size-3.5 shrink-0" />
            <div className="space-y-1">
              <p>
                Wildcard semantics:{' '}
                <span className="font-mono text-foreground">*.therevpal.com</span> matches
                subdomains such as{' '}
                <span className="font-mono text-foreground">demo-stable.therevpal.com</span>,
                but <strong>not</strong> the apex{' '}
                <span className="font-mono text-foreground">therevpal.com</span>. Add the apex as a
                separate exact entry if needed.
              </p>
              <p>
                Entries are trimmed, lowercased and deduplicated. Legacy{' '}
                <span className="font-mono text-foreground">.domain</span> input is normalized to{' '}
                <span className="font-mono text-foreground">*.domain</span>. Hosts used by a
                canonical test asset cannot be deleted until{' '}
                <span className="font-mono text-foreground">test_assets.yaml</span> is updated.
              </p>
            </div>
          </div>

          <form
            className="flex flex-col gap-2 sm:flex-row"
            onSubmit={(event) => {
              event.preventDefault()
              void addHost()
            }}
          >
            <Input
              value={hostInput}
              onChange={(event) => {
                setHostInput(event.target.value)
                setActionError(null)
                setSuccessMessage(null)
              }}
              placeholder="demo-app, 127.0.0.1 or *.therevpal.com"
              aria-label="New allowed host"
              disabled={saving || loading}
            />
            <Button type="submit" disabled={busy || loading}>
              <Plus className="size-3.5" />
              {saving ? 'Adding…' : 'Add host'}
            </Button>
          </form>

          {loading ? (
            <div className="space-y-2">
              <Skeleton className="h-20 rounded-lg" />
              <Skeleton className="h-20 rounded-lg" />
            </div>
          ) : allowedHosts.length === 0 ? (
            <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed py-10 text-center">
              <div className="grid size-10 place-items-center rounded-full bg-muted">
                <Globe className="size-5 text-muted-foreground" />
              </div>
              <div className="font-medium">No allowed hosts configured</div>
              <p className="max-w-md text-sm text-muted-foreground">
                Add an exact hostname/IP or wildcard subdomain entry above. Without any allowed
                hosts, test asset URLs cannot be saved or validated.
              </p>
            </div>
          ) : (
            <div className="divide-y rounded-lg border">
              {allowedHosts.map((host) => {
                const assetIds = usageByHost.get(host) ?? []
                const isWildcard = host.startsWith('*.')
                const inUse = assetIds.length > 0
                const deleting = deletingHost === host
                return (
                  <div
                    key={host}
                    className="flex flex-col gap-3 p-3 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">
                          {host}
                        </code>
                        <Badge variant={isWildcard ? 'secondary' : 'outline'} className="text-[10px]">
                          {isWildcard ? 'Wildcard' : 'Exact'}
                        </Badge>
                        {inUse ? (
                          <Badge
                            variant="outline"
                            className="border-sky-200 bg-sky-50 text-[10px] text-sky-700"
                          >
                            In use
                          </Badge>
                        ) : (
                          <Badge variant="outline" className="text-[10px] text-muted-foreground">
                            Unused
                          </Badge>
                        )}
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {isWildcard
                          ? `Matches subdomains of ${host.slice(2)} only; apex ${host.slice(2)} is not matched.`
                          : 'Matches this exact host/IP only.'}
                      </p>
                      {inUse ? (
                        <p className="text-xs text-muted-foreground">
                          Used by canonical test asset{assetIds.length === 1 ? '' : 's'}:{' '}
                          <span className="font-mono text-foreground">{assetIds.join(', ')}</span>
                        </p>
                      ) : (
                        <p className="text-xs text-muted-foreground">
                          Not referenced by current canonical test assets.
                        </p>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => void deleteHost(host)}
                        disabled={inUse || busy}
                        title={
                          inUse
                            ? `Cannot delete: still used by ${assetIds.join(', ')}`
                            : `Delete ${host}`
                        }
                        aria-label={`Delete ${host}`}
                      >
                        <Trash2 className="size-3.5" />
                        {deleting ? 'Deleting…' : 'Delete'}
                      </Button>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
