import { useEffect, useState } from 'react'
import { AlertCircle, CheckCircle2, FileCode2, KeyRound, Plus, Save, Settings, Trash2 } from 'lucide-react'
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
import { Separator } from '@/components/ui/separator'
import { Skeleton } from '@/components/ui/skeleton'
import { apiGet, apiPut, type TestAssetsResponse } from '@/lib/api'
import { useLiveConnection } from '@/lib/use-live-data'

type AssetType = 'ui' | 'api'

interface CredentialRow {
  key: string
  value: string
}

interface AssetRow {
  id: string
  label: string
  type: AssetType
  url: string
  credentials: CredentialRow[]
}

function nextAssetId(rows: AssetRow[]): string {
  let index = rows.length + 1
  const existing = new Set(rows.map((row) => row.id))
  while (existing.has(`asset-${index}`)) index += 1
  return `asset-${index}`
}

function toRows(response: TestAssetsResponse): AssetRow[] {
  return response.config.assets.map((asset) => ({
    id: asset.id,
    label: asset.label || '',
    type: asset.type,
    url: asset.url,
    credentials: Object.entries(asset.credentials || {}).map(([key, value]) => ({ key, value })),
  }))
}

function validateRows(rows: AssetRow[]): string | null {
  const seen = new Set<string>()
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]
    const label = row.id || `asset ${index + 1}`
    if (!row.id.trim()) return `Asset ${index + 1}: id is required.`
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(row.id.trim())) {
      return `Asset ${label}: id may use letters, numbers, dashes or underscores.`
    }
    if (seen.has(row.id.trim())) return `Duplicate asset id: ${row.id.trim()}`
    seen.add(row.id.trim())
    if (!row.url.trim()) return `Asset ${label}: URL is required.`
    try {
      const rawUrl = row.url.trim()
      const parsed = new URL(rawUrl)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return `Asset ${label}: URL must start with http:// or https://.`
      }
      const authority = rawUrl.slice(rawUrl.indexOf('://') + 3).split(/[/?#]/)[0]
      if (parsed.username || parsed.password || authority.includes('@')) {
        return `Asset ${label}: URL must not include credentials or userinfo.`
      }
    } catch {
      return `Asset ${label}: URL is not valid.`
    }
    if (row.type !== 'ui' && row.type !== 'api') {
      return `Asset ${label}: type must be UI or API.`
    }
    for (const credential of row.credentials) {
      if (credential.key.trim() === '' && credential.value !== '') {
        return `Asset ${label}: credential keys cannot be blank when a value is set.`
      }
    }
  }
  return null
}

function serializeRows(rows: AssetRow[]) {
  return {
    version: 1,
    assets: rows.map((row) => ({
      id: row.id.trim(),
      ...(row.label.trim() ? { label: row.label.trim() } : {}),
      type: row.type,
      url: row.url.trim(),
      credentials: Object.fromEntries(
        row.credentials
          .filter((credential) => credential.key.trim() !== '')
          .map((credential) => [credential.key.trim(), credential.value]),
      ),
    })),
  }
}

export function TestAssetsPage({ onOpenSettings }: { onOpenSettings?: () => void }) {
  const { refreshAll, subscribeHints } = useLiveConnection()
  const [rows, setRows] = useState<AssetRow[]>([])
  const [preview, setPreview] = useState('')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [savedMessage, setSavedMessage] = useState<string | null>(null)
  const [reloadKey, setReloadKey] = useState(0)

  useEffect(() => {
    return subscribeHints((hint) => {
      if (hint.resource === 'settings' || hint.resource === '*') {
        setReloadKey((key) => key + 1)
      }
    })
  }, [subscribeHints])

  useEffect(() => {
    let cancelled = false
    const load = async () => {
      try {
        const response = await apiGet<TestAssetsResponse>('/api/test-assets')
        if (cancelled) return
        setRows(toRows(response))
        setPreview(response.preview)
        setError(null)
      } catch (err) {
        if (cancelled) return
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [reloadKey])

  const updateRow = (index: number, patch: Partial<AssetRow>) => {
    setRows((current) => current.map((row, i) => (i === index ? { ...row, ...patch } : row)))
    setSavedMessage(null)
  }

  const addAsset = () => {
    setRows((current) => [
      ...current,
      {
        id: nextAssetId(current),
        label: '',
        type: 'api',
        url: '',
        credentials: [],
      },
    ])
    setSavedMessage(null)
  }

  const removeAsset = (index: number) => {
    setRows((current) => current.filter((_, i) => i !== index))
    setSavedMessage(null)
  }

  const addCredential = (assetIndex: number) => {
    setRows((current) =>
      current.map((row, i) =>
        i === assetIndex
          ? { ...row, credentials: [...row.credentials, { key: '', value: '' }] }
          : row,
      ),
    )
    setSavedMessage(null)
  }

  const updateCredential = (
    assetIndex: number,
    credentialIndex: number,
    patch: Partial<CredentialRow>,
  ) => {
    setRows((current) =>
      current.map((row, i) =>
        i === assetIndex
          ? {
              ...row,
              credentials: row.credentials.map((credential, ci) =>
                ci === credentialIndex ? { ...credential, ...patch } : credential,
              ),
            }
          : row,
      ),
    )
    setSavedMessage(null)
  }

  const removeCredential = (assetIndex: number, credentialIndex: number) => {
    setRows((current) =>
      current.map((row, i) =>
        i === assetIndex
          ? { ...row, credentials: row.credentials.filter((_, ci) => ci !== credentialIndex) }
          : row,
      ),
    )
    setSavedMessage(null)
  }

  const save = async () => {
    const validationError = validateRows(rows)
    if (validationError) {
      setError(validationError)
      setSavedMessage(null)
      return
    }
    setSaving(true)
    setError(null)
    setSavedMessage(null)
    try {
      const response = await apiPut<TestAssetsResponse>('/api/test-assets', serializeRows(rows))
      setRows(toRows(response))
      setPreview(response.preview)
      setSavedMessage('Saved test_assets.yaml successfully.')
      // Invalidate other live views immediately (the server also emits a
      // lightweight test-assets hint to all connected streams).
      refreshAll()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="space-y-1">
          <h1 className="text-2xl font-semibold tracking-tight">Test Assets</h1>
          <p className="text-sm text-muted-foreground">
            Configure the UI and API targets Pi workers may reach. Credentials stay in{' '}
            <span className="font-mono text-xs">test_assets.yaml</span> and are copied untracked into each
            workspace. Asset URLs must use an allowed host managed in{' '}
            <button
              type="button"
              className="font-medium text-foreground underline underline-offset-2"
              onClick={onOpenSettings}
              disabled={!onOpenSettings}
            >
              Settings
            </button>{' '}
            (persisted in SQLite; <span className="font-mono text-xs">TEST_ASSET_ALLOWED_HOSTS</span>{' '}
            only seeds a new database). Supports exact hosts or{' '}
            <span className="font-mono text-xs">*.domain</span> wildcard subdomains (not apex).
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {onOpenSettings && (
            <Button variant="outline" size="sm" onClick={onOpenSettings}>
              <Settings className="size-3.5" />
              Allowed hosts
            </Button>
          )}
          <Badge variant="outline" className="w-fit gap-1.5">
            <KeyRound className="size-3" />
            {rows.length} asset{rows.length === 1 ? '' : 's'}
          </Badge>
          <Button onClick={() => void save()} disabled={loading || saving}>
            <Save className="size-3.5" />
            {saving ? 'Saving…' : 'Save'}
          </Button>
        </div>
      </div>

      {error && (
        <Card className="border-destructive/30">
          <CardContent className="flex flex-col gap-2 py-4 text-sm text-destructive sm:flex-row sm:items-start sm:justify-between">
            <span className="flex items-start gap-2">
              <AlertCircle className="mt-0.5 size-4 shrink-0" />
              <span>{error}</span>
            </span>
            {onOpenSettings && (
              <Button variant="outline" size="sm" onClick={onOpenSettings}>
                <Settings className="size-3.5" />
                Manage allowed hosts
              </Button>
            )}
          </CardContent>
        </Card>
      )}
      {savedMessage && (
        <Card className="border-emerald-200">
          <CardContent className="flex items-start gap-2 py-4 text-sm text-emerald-700">
            <CheckCircle2 className="mt-0.5 size-4 shrink-0" />
            <span>{savedMessage}</span>
          </CardContent>
        </Card>
      )}

      {loading ? (
        <div className="space-y-4">
          <Skeleton className="h-64 rounded-xl" />
          <Skeleton className="h-64 rounded-xl" />
        </div>
      ) : (
        <div className="space-y-4">
          {rows.length === 0 && (
            <Card>
              <CardContent className="flex flex-col items-center gap-2 py-12 text-center">
                <div className="grid size-10 place-items-center rounded-full bg-muted">
                  <KeyRound className="size-5 text-muted-foreground" />
                </div>
                <div className="font-medium">No test assets configured</div>
                <p className="text-sm text-muted-foreground">
                  Add a UI or API asset so worker prompts and tests have a target.
                </p>
                <Button variant="outline" size="sm" className="mt-2" onClick={addAsset}>
                  <Plus className="size-3.5" />
                  Add asset
                </Button>
              </CardContent>
            </Card>
          )}

          {rows.map((row, assetIndex) => (
            <Card key={assetIndex}>
              <CardHeader>
                <div className="space-y-1">
                  <CardTitle className="flex items-center gap-2">
                    <span className="font-mono text-sm">{row.id || `asset-${assetIndex + 1}`}</span>
                    <Badge variant="secondary" className="text-[10px] uppercase">
                      {row.type}
                    </Badge>
                  </CardTitle>
                  <CardDescription>
                    URL and credentials are read at test runtime from workspace{' '}
                    <span className="font-mono text-xs">test_assets.yaml</span>.
                  </CardDescription>
                </div>
                <CardAction>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => removeAsset(assetIndex)}
                    aria-label={`Remove ${row.id || 'asset'}`}
                  >
                    <Trash2 className="size-3.5" />
                    Remove
                  </Button>
                </CardAction>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="grid gap-3 md:grid-cols-2">
                  <label className="space-y-1.5 text-xs font-medium text-muted-foreground">
                    Asset ID
                    <Input
                      value={row.id}
                      onChange={(event) => updateRow(assetIndex, { id: event.target.value })}
                      placeholder="app-ui"
                    />
                  </label>
                  <label className="space-y-1.5 text-xs font-medium text-muted-foreground">
                    Label
                    <Input
                      value={row.label}
                      onChange={(event) => updateRow(assetIndex, { label: event.target.value })}
                      placeholder="My Application UI"
                    />
                  </label>
                  <label className="space-y-1.5 text-xs font-medium text-muted-foreground">
                    URL
                    <Input
                      value={row.url}
                      onChange={(event) => updateRow(assetIndex, { url: event.target.value })}
                      placeholder="https://app.example.com"
                    />
                  </label>
                  <label className="space-y-1.5 text-xs font-medium text-muted-foreground">
                    Type
                    <Select
                      value={row.type}
                      onValueChange={(value) => updateRow(assetIndex, { type: value as AssetType })}
                    >
                      <SelectTrigger className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="ui">UI</SelectItem>
                        <SelectItem value="api">API</SelectItem>
                      </SelectContent>
                    </Select>
                  </label>
                </div>

                <Separator />

                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <div className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                      Credentials
                    </div>
                    <Button variant="outline" size="sm" onClick={() => addCredential(assetIndex)}>
                      <Plus className="size-3.5" />
                      Add credential
                    </Button>
                  </div>
                  {row.credentials.length === 0 ? (
                    <p className="text-xs text-muted-foreground">
                      No credentials configured for this asset.
                    </p>
                  ) : (
                    <div className="space-y-2">
                      {row.credentials.map((credential, credentialIndex) => (
                        <div key={credentialIndex} className="flex items-center gap-2">
                          <Input
                            className="max-w-[220px]"
                            value={credential.key}
                            onChange={(event) =>
                              updateCredential(assetIndex, credentialIndex, {
                                key: event.target.value,
                              })
                            }
                            placeholder="username / token"
                            aria-label="Credential name"
                          />
                          <Input
                            type="password"
                            autoComplete="off"
                            value={credential.value}
                            onChange={(event) =>
                              updateCredential(assetIndex, credentialIndex, {
                                value: event.target.value,
                              })
                            }
                            placeholder="credential value"
                            aria-label="Credential value"
                          />
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            onClick={() => removeCredential(assetIndex, credentialIndex)}
                            aria-label="Remove credential"
                          >
                            <Trash2 className="size-3.5" />
                          </Button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </CardContent>
            </Card>
          ))}

          {rows.length > 0 && (
            <Button variant="outline" onClick={addAsset}>
              <Plus className="size-3.5" />
              Add asset
            </Button>
          )}

          <Card>
            <CardHeader>
              <div className="space-y-1">
                <CardTitle className="flex items-center gap-2 text-sm">
                  <FileCode2 className="size-4 text-muted-foreground" />
                  YAML preview
                </CardTitle>
                <CardDescription>
                  Read-only preview of the saved canonical file with credential values masked.
                </CardDescription>
              </div>
            </CardHeader>
            <CardContent>
              <pre className="max-h-72 overflow-auto rounded-lg bg-muted p-3 font-mono text-xs whitespace-pre-wrap">
                {preview || '# Save to write test_assets.yaml'}
              </pre>
            </CardContent>
          </Card>
        </div>
      )}
    </div>
  )
}
