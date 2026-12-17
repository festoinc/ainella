import { useEffect, useRef, useState } from 'react'

export const APP_VIEWS = [
  'overview',
  'scenarios',
  'requests',
  'runs',
  'artifacts',
  'operations',
  'assets',
  'settings',
] as const

export type AppView = (typeof APP_VIEWS)[number]

export function isAppView(value: string | null): value is AppView {
  return Boolean(value && (APP_VIEWS as readonly string[]).includes(value))
}

export function readViewFromUrl(): AppView {
  if (typeof window === 'undefined') return 'overview'
  const view = new URLSearchParams(window.location.search).get('view')
  return isAppView(view) ? view : 'overview'
}

export function buildViewUrl(
  view: AppView,
  params: Record<string, string | undefined> = {},
): string {
  const search = new URLSearchParams()
  search.set('view', view)
  for (const key of Object.keys(params).sort()) {
    const value = params[key]
    if (value === undefined || value === '' || value === 'all') continue
    search.set(key, value)
  }
  const pathname = typeof window === 'undefined' ? '/' : window.location.pathname
  const hash = typeof window === 'undefined' ? '' : window.location.hash
  return `${pathname}?${search.toString()}${hash}`
}

export function pushViewUrl(
  view: AppView,
  params: Record<string, string | undefined> = {},
): void {
  window.history.pushState({ view }, '', buildViewUrl(view, params))
  // pushState does not dispatch popstate; notify App/view listeners explicitly.
  window.dispatchEvent(new PopStateEvent('popstate'))
}

export function navigateToView(
  view: AppView,
  params: Record<string, string | undefined> = {},
): void {
  pushViewUrl(view, params)
}

export function replaceUrlParams(
  keys: readonly string[],
  values: Record<string, string | undefined>,
  defaults: Record<string, string>,
): void {
  const search = new URLSearchParams(window.location.search)
  for (const key of keys) {
    const value = values[key]
    if (value === undefined || value === '' || value === defaults[key]) {
      search.delete(key)
    } else {
      search.set(key, value)
    }
  }
  if (!search.get('view')) search.set('view', readViewFromUrl())
  const query = search.toString()
  const url = `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`
  window.history.replaceState({}, '', url)
}

export function useUrlFilters<T extends Record<string, string>>(
  keys: readonly (keyof T & string)[],
  defaults: T,
) {
  const read = (): T => {
    if (typeof window === 'undefined') return { ...defaults }
    const search = new URLSearchParams(window.location.search)
    const out = { ...defaults }
    for (const key of keys) {
      const value = search.get(key)
      if (value !== null) out[key] = value as T[typeof key]
    }
    return out
  }

  const [values, setValues] = useState<T>(read)
  const valuesRef = useRef<T>(values)
  valuesRef.current = values

  useEffect(() => {
    const onPopState = () => {
      const next = read()
      valuesRef.current = next
      setValues(next)
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const update = (patch: Partial<T>, mode: 'replace' | 'push' = 'replace') => {
    const next = { ...valuesRef.current, ...patch }
    valuesRef.current = next
    if (mode === 'push') {
      const search = new URLSearchParams(window.location.search)
      for (const key of keys) {
        const value = next[key]
        if (value === undefined || value === '' || value === defaults[key]) {
          search.delete(key)
        } else {
          search.set(key, value)
        }
      }
      const query = search.toString()
      window.history.pushState(
        {},
        '',
        `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`,
      )
    } else {
      replaceUrlParams(keys, next, defaults)
    }
    setValues(next)
  }

  return [values, update] as const
}

export function useDebouncedValue<T>(value: T, delayMs = 250): T {
  const [debounced, setDebounced] = useState(value)
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), delayMs)
    return () => window.clearTimeout(timer)
  }, [value, delayMs])
  return debounced
}
