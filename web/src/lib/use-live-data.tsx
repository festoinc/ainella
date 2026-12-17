import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { ApiError, apiGet, type LiveRefreshHint, type PaginatedResponse } from './api'

export type LiveConnectionState =
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'polling'
  | 'offline'

interface LiveContextValue {
  connectionState: LiveConnectionState
  lastUpdated: string | null
  subscribeHints: (listener: (hint: LiveRefreshHint) => void) => () => void
  refreshTick: number
  refreshAll: () => void
}

const LiveContext = createContext<LiveContextValue | null>(null)

const STREAM_RETRY_BASE_MS = 1000
const STREAM_RETRY_MAX_MS = 30_000

function isRefreshHint(value: unknown): value is LiveRefreshHint {
  if (!value || typeof value !== 'object') return false
  const candidate = value as { resource?: unknown; requestId?: unknown; timestamp?: unknown }
  return (
    typeof candidate.resource === 'string' &&
    (candidate.requestId === null ||
      candidate.requestId === undefined ||
      typeof candidate.requestId === 'string') &&
    (candidate.timestamp === undefined || typeof candidate.timestamp === 'string')
  )
}

export function LiveProvider({ children }: { children: ReactNode }) {
  const [connectionState, setConnectionState] = useState<LiveConnectionState>('connecting')
  const [lastUpdated, setLastUpdated] = useState<string | null>(null)
  const [refreshTick, setRefreshTick] = useState(0)
  const listenersRef = useRef(new Set<(hint: LiveRefreshHint) => void>())

  const subscribeHints = useCallback((listener: (hint: LiveRefreshHint) => void) => {
    listenersRef.current.add(listener)
    return () => {
      listenersRef.current.delete(listener)
    }
  }, [])

  const notifyHint = useCallback((hint: LiveRefreshHint) => {
    for (const listener of [...listenersRef.current]) {
      try {
        listener(hint)
      } catch {
        // A broken subscriber must never break live updates for other views.
      }
    }
    if (hint.timestamp) setLastUpdated(hint.timestamp)
  }, [])

  const refreshAll = useCallback(() => {
    setLastUpdated(new Date().toISOString())
    setRefreshTick((tick) => tick + 1)
  }, [])

  useEffect(() => {
    if (typeof window === 'undefined') return
    let disposed = false
    let controller: AbortController | null = null
    let reconnectTimer: number | null = null
    let attempt = 0
    let authFailed = false

    const clearReconnect = () => {
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer)
        reconnectTimer = null
      }
    }

    const scheduleReconnect = () => {
      if (disposed || document.hidden) return
      clearReconnect()
      attempt = Math.min(attempt + 1, 8)
      const base = Math.min(
        STREAM_RETRY_MAX_MS,
        STREAM_RETRY_BASE_MS * Math.pow(2, Math.max(0, attempt - 1)),
      )
      const jittered = base * (0.8 + Math.random() * 0.4)
      const delay = Math.min(STREAM_RETRY_MAX_MS, Math.round(jittered))
      if (navigator.onLine === false || authFailed) {
        setConnectionState('offline')
      } else {
        setConnectionState('polling')
      }
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null
        void connect()
      }, delay)
    }

    const connect = async (): Promise<void> => {
      if (disposed || document.hidden) return
      if (navigator.onLine === false) {
        setConnectionState('offline')
        return
      }
      clearReconnect()
      controller?.abort()
      const current = new AbortController()
      controller = current
      setConnectionState(attempt > 0 ? 'reconnecting' : 'connecting')
      try {
        const res = await fetch('/api/stream', {
          method: 'GET',
          headers: { Accept: 'text/event-stream' },
          cache: 'no-store',
          credentials: 'same-origin',
          signal: current.signal,
        })
        if (res.status === 401 || res.status === 403) {
          authFailed = true
        }
        if (!res.ok || !res.body) {
          throw new Error(`Live stream unavailable (${res.status})`)
        }
        authFailed = false
        if (disposed || current.signal.aborted) return
        setConnectionState('connected')
        attempt = 0

        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        let eventName = 'refresh'
        let dataLines: string[] = []

        const dispatchEvent = () => {
          if (eventName === 'refresh' && dataLines.length > 0) {
            try {
              const parsed: unknown = JSON.parse(dataLines.join('\n'))
              if (isRefreshHint(parsed)) {
                notifyHint({
                  resource: parsed.resource,
                  requestId: parsed.requestId ?? null,
                  timestamp: parsed.timestamp ?? new Date().toISOString(),
                })
              }
            } catch {
              // Ignore malformed stream hints rather than reconnecting in a loop.
            }
          }
          eventName = 'refresh'
          dataLines = []
        }

        const processLine = (rawLine: string) => {
          let line = rawLine
          if (line.endsWith('\r')) line = line.slice(0, -1)
          if (line === '') {
            dispatchEvent()
            return
          }
          if (line.startsWith(':')) return
          const separator = line.indexOf(':')
          const field = separator >= 0 ? line.slice(0, separator) : line
          let value = separator >= 0 ? line.slice(separator + 1) : ''
          if (value.startsWith(' ')) value = value.slice(1)
          if (field === 'event') eventName = value
          else if (field === 'data') dataLines.push(value)
        }

        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          let newlineIndex = buffer.indexOf('\n')
          while (newlineIndex >= 0) {
            const line = buffer.slice(0, newlineIndex)
            buffer = buffer.slice(newlineIndex + 1)
            processLine(line)
            newlineIndex = buffer.indexOf('\n')
          }
        }
        if (!disposed && !current.signal.aborted) {
          scheduleReconnect()
        }
      } catch {
        if (disposed || current.signal.aborted) return
        scheduleReconnect()
      }
    }

    const onVisibilityChange = () => {
      if (document.hidden) {
        clearReconnect()
        controller?.abort()
        controller = null
        return
      }
      attempt = 0
      notifyHint({ resource: '*', requestId: null, timestamp: new Date().toISOString() })
      void connect()
    }

    const onOnline = () => {
      if (document.hidden) return
      attempt = 0
      notifyHint({ resource: '*', requestId: null, timestamp: new Date().toISOString() })
      void connect()
    }

    const onOffline = () => {
      clearReconnect()
      controller?.abort()
      controller = null
      setConnectionState('offline')
    }

    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('online', onOnline)
    window.addEventListener('offline', onOffline)

    if (document.hidden) {
      setConnectionState('polling')
    } else if (navigator.onLine === false) {
      setConnectionState('offline')
    } else {
      void connect()
    }

    return () => {
      disposed = true
      clearReconnect()
      controller?.abort()
      controller = null
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('online', onOnline)
      window.removeEventListener('offline', onOffline)
    }
  }, [notifyHint])

  return (
    <LiveContext.Provider
      value={{ connectionState, lastUpdated, subscribeHints, refreshTick, refreshAll }}
    >
      {children}
    </LiveContext.Provider>
  )
}

export function useLiveConnection() {
  const ctx = useContext(LiveContext)
  return {
    connectionState: ctx?.connectionState ?? ('polling' as LiveConnectionState),
    lastUpdated: ctx?.lastUpdated ?? null,
    refreshAll: ctx?.refreshAll ?? (() => {}),
    subscribeHints: ctx?.subscribeHints ?? (() => () => {}),
  }
}

export interface UseLiveDataOptions {
  /** Polling fallback interval when the SSE stream is not connected (default 12s). */
  intervalMs?: number
  /** Hint resource names that should trigger a revalidation; omit for any hint. */
  resources?: string[]
  /** When set, ignore hints that carry a different specific requestId. */
  requestId?: string | null
}

function hintMatches(
  hint: LiveRefreshHint,
  resourcesKey: string,
  requestId: string | null,
): boolean {
  if (hint.resource !== '*' && resourcesKey !== '*') {
    if (!resourcesKey.split(',').includes(hint.resource)) return false
  }
  if (requestId && hint.requestId && hint.requestId !== requestId) return false
  return true
}

export function useLiveData<T>(
  path: string | null,
  options: UseLiveDataOptions | number = {},
) {
  const opts: UseLiveDataOptions = typeof options === 'number' ? { intervalMs: options } : options
  const intervalMs = opts.intervalMs ?? 12_000
  const resourcesKey = opts.resources ? [...opts.resources].sort().join(',') : '*'
  const requestId = opts.requestId ?? null
  const ctx = useContext(LiveContext)

  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [errorCode, setErrorCode] = useState<string | null>(null)
  const [loading, setLoading] = useState(Boolean(path))
  const [refreshing, setRefreshing] = useState(false)
  const [lastUpdated, setLastUpdated] = useState<string | null>(null)

  const pathRef = useRef(path)
  const seqRef = useRef(0)
  const abortRef = useRef<AbortController | null>(null)

  const load = useCallback(async (mode: 'initial' | 'refresh') => {
    const currentPath = pathRef.current
    if (!currentPath) return
    const seq = ++seqRef.current
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    if (mode === 'initial') {
      setLoading(true)
      setError(null)
      setErrorCode(null)
    } else {
      setRefreshing(true)
    }
    try {
      const next = await apiGet<T>(currentPath, { signal: controller.signal })
      if (seq !== seqRef.current || pathRef.current !== currentPath) return
      setData(next)
      setError(null)
      setErrorCode(null)
      setLastUpdated(new Date().toISOString())
    } catch (caught) {
      if (controller.signal.aborted) return
      if (seq !== seqRef.current || pathRef.current !== currentPath) return
      if (caught instanceof ApiError) {
        setError(caught.message)
        setErrorCode(caught.code)
      } else {
        setError(caught instanceof Error ? caught.message : String(caught))
        setErrorCode(null)
      }
    } finally {
      if (seq === seqRef.current) {
        setLoading(false)
        setRefreshing(false)
      }
    }
  }, [])

  useEffect(() => {
    pathRef.current = path
    seqRef.current += 1
    abortRef.current?.abort()
    abortRef.current = null
    if (!path) {
      setData(null)
      setError(null)
      setErrorCode(null)
      setLoading(false)
      setRefreshing(false)
      setLastUpdated(null)
      return
    }
    setData(null)
    setError(null)
    setErrorCode(null)
    setLoading(true)
    setRefreshing(false)
    void load('initial')
    return () => {
      seqRef.current += 1
      abortRef.current?.abort()
      abortRef.current = null
    }
  }, [path, load])

  const subscribeHints = ctx?.subscribeHints
  useEffect(() => {
    if (!path || !subscribeHints) return
    return subscribeHints((hint) => {
      if (!hintMatches(hint, resourcesKey, requestId)) return
      void load('refresh')
    })
  }, [path, subscribeHints, resourcesKey, requestId, load])

  const refreshTick = ctx?.refreshTick ?? 0
  const lastTickRef = useRef(refreshTick)
  useEffect(() => {
    if (refreshTick === lastTickRef.current) return
    lastTickRef.current = refreshTick
    if (pathRef.current) void load('refresh')
  }, [refreshTick, load])

  const connectionState = ctx?.connectionState ?? 'polling'
  useEffect(() => {
    if (!path) return
    if (connectionState === 'connected' || connectionState === 'offline') return
    const wheel = Math.max(1000, intervalMs)
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return
      void load('refresh')
    }, wheel)
    return () => window.clearInterval(timer)
  }, [path, intervalMs, connectionState, load])

  const refresh = useCallback(() => {
    void load('refresh')
  }, [load])

  return {
    data,
    error,
    errorCode,
    loading,
    refreshing,
    lastUpdated,
    refresh,
  }
}

export interface PagedResourceOptions<TItem, TResponse extends PaginatedResponse> {
  endpoint: string
  params: Record<string, string | undefined>
  limit?: number
  resources?: string[]
  intervalMs?: number
  select: (response: TResponse) => {
    items: TItem[]
    nextCursor: string | null
    hasMore: boolean
  }
  getId: (item: TItem) => string
}

function buildQuery(params: Record<string, string | undefined>, limit: number): string {
  const search = new URLSearchParams()
  for (const key of Object.keys(params).sort()) {
    const value = params[key]
    if (value === undefined || value === '' || value === 'all') continue
    search.set(key, value)
  }
  search.set('limit', String(limit))
  return search.toString()
}

export function usePagedResource<TItem, TResponse extends PaginatedResponse>(
  options: PagedResourceOptions<TItem, TResponse>,
) {
  const { endpoint, limit = 25 } = options
  const resourcesKey = options.resources ? [...options.resources].sort().join(',') : '*'
  const intervalMs = options.intervalMs ?? 12_000
  const query = buildQuery(options.params, limit)
  const ctx = useContext(LiveContext)

  const [items, setItems] = useState<TItem[]>([])
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [hasMore, setHasMore] = useState(false)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [loadedOnce, setLoadedOnce] = useState(false)
  const [lastUpdated, setLastUpdated] = useState<string | null>(null)

  const endpointRef = useRef(endpoint)
  const queryRef = useRef(query)
  const selectRef = useRef(options.select)
  const getIdRef = useRef(options.getId)
  selectRef.current = options.select
  getIdRef.current = options.getId

  const seqRef = useRef(0)
  const abortRef = useRef<AbortController | null>(null)
  const itemsRef = useRef<TItem[]>([])
  const nextCursorRef = useRef<string | null>(null)
  const hasMoreRef = useRef(false)
  const loadingRef = useRef(true)
  const loadingMoreRef = useRef(false)

  const updateItems = useCallback((next: TItem[]) => {
    itemsRef.current = next
    setItems(next)
  }, [])
  const updateCursor = useCallback((next: string | null) => {
    nextCursorRef.current = next
    setNextCursor(next)
  }, [])
  const updateHasMore = useCallback((next: boolean) => {
    hasMoreRef.current = next
    setHasMore(next)
  }, [])
  const updateLoading = useCallback((next: boolean) => {
    loadingRef.current = next
    setLoading(next)
  }, [])

  const setCaughtError = useCallback((caught: unknown) => {
    if (caught instanceof ApiError) {
      setError(caught.message)
    } else {
      setError(caught instanceof Error ? caught.message : String(caught))
    }
  }, [])

  const loadPage = useCallback(
    async (mode: 'initial' | 'refresh') => {
      const currentQuery = queryRef.current
      const currentEndpoint = endpointRef.current
      const seq = ++seqRef.current
      abortRef.current?.abort()
      const controller = new AbortController()
      abortRef.current = controller
      if (mode === 'initial') {
        updateLoading(true)
        setError(null)
      } else {
        setRefreshing(true)
      }
      try {
        const response = await apiGet<TResponse>(
          `${currentEndpoint}?${currentQuery}`,
          { signal: controller.signal },
        )
        if (seq !== seqRef.current || queryRef.current !== currentQuery) return
        const page = selectRef.current(response)
        if (mode === 'initial') {
          updateItems(page.items)
          updateCursor(page.nextCursor)
          updateHasMore(page.hasMore)
        } else {
          const existing = itemsRef.current
          if (!page.hasMore) {
            updateItems(page.items)
            updateCursor(page.nextCursor)
            updateHasMore(page.hasMore)
          } else {
            const firstPageIds = new Set(page.items.map((item) => getIdRef.current(item)))
            const merged = [
              ...page.items,
              ...existing.filter((item) => !firstPageIds.has(getIdRef.current(item))),
            ]
            updateItems(merged)
            updateCursor(page.nextCursor)
            updateHasMore(page.hasMore)
          }
        }
        setError(null)
        setLoadedOnce(true)
        setLastUpdated(new Date().toISOString())
      } catch (caught) {
        if (controller.signal.aborted) return
        if (seq !== seqRef.current || queryRef.current !== currentQuery) return
        setCaughtError(caught)
      } finally {
        if (seq === seqRef.current) {
          updateLoading(false)
          setRefreshing(false)
        }
      }
    },
    [setCaughtError, updateCursor, updateHasMore, updateItems, updateLoading],
  )

  useEffect(() => {
    endpointRef.current = endpoint
    queryRef.current = query
    seqRef.current += 1
    abortRef.current?.abort()
    abortRef.current = null
    itemsRef.current = []
    nextCursorRef.current = null
    hasMoreRef.current = false
    loadingMoreRef.current = false
    loadingRef.current = true
    setItems([])
    setNextCursor(null)
    setHasMore(false)
    setLoadingMore(false)
    setError(null)
    setLoadedOnce(false)
    setLoading(true)
    setRefreshing(false)
    void loadPage('initial')
    return () => {
      seqRef.current += 1
      abortRef.current?.abort()
      abortRef.current = null
    }
  }, [endpoint, query, loadPage])

  const subscribeHints = ctx?.subscribeHints
  useEffect(() => {
    if (!subscribeHints) return
    return subscribeHints((hint) => {
      if (!hintMatches(hint, resourcesKey, null)) return
      void loadPage('refresh')
    })
  }, [subscribeHints, resourcesKey, loadPage])

  const refreshTick = ctx?.refreshTick ?? 0
  const lastTickRef = useRef(refreshTick)
  useEffect(() => {
    if (refreshTick === lastTickRef.current) return
    lastTickRef.current = refreshTick
    void loadPage('refresh')
  }, [refreshTick, loadPage])

  const connectionState = ctx?.connectionState ?? 'polling'
  useEffect(() => {
    if (connectionState === 'connected' || connectionState === 'offline') return
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return
      void loadPage('refresh')
    }, Math.max(1000, intervalMs))
    return () => window.clearInterval(timer)
  }, [intervalMs, connectionState, loadPage])

  const loadMore = useCallback(async () => {
    const cursor = nextCursorRef.current
    if (!cursor || loadingRef.current || loadingMoreRef.current || !hasMoreRef.current) return
    const currentQuery = queryRef.current
    const currentEndpoint = endpointRef.current
    const seq = ++seqRef.current
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    loadingMoreRef.current = true
    setLoadingMore(true)
    try {
      const response = await apiGet<TResponse>(
        `${currentEndpoint}?${currentQuery}&cursor=${encodeURIComponent(cursor)}`,
        { signal: controller.signal },
      )
      if (seq !== seqRef.current || queryRef.current !== currentQuery) return
      const page = selectRef.current(response)
      const seen = new Set(itemsRef.current.map((item) => getIdRef.current(item)))
      const appended = page.items.filter((item) => !seen.has(getIdRef.current(item)))
      updateItems([...itemsRef.current, ...appended])
      updateCursor(page.nextCursor)
      updateHasMore(page.hasMore)
      setError(null)
      setLastUpdated(new Date().toISOString())
    } catch (caught) {
      if (controller.signal.aborted) return
      if (seq !== seqRef.current || queryRef.current !== currentQuery) return
      setCaughtError(caught)
    } finally {
      if (seq === seqRef.current) {
        loadingMoreRef.current = false
        setLoadingMore(false)
      }
    }
  }, [setCaughtError, updateCursor, updateHasMore, updateItems])

  const refresh = useCallback(() => {
    void loadPage('refresh')
  }, [loadPage])

  return {
    items,
    loadedCount: items.length,
    nextCursor,
    hasMore,
    loading,
    loadingMore,
    refreshing,
    loadedOnce,
    error,
    lastUpdated,
    loadMore,
    refresh,
  }
}
