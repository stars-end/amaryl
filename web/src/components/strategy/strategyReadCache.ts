import { useCallback, useEffect, useRef, useState } from 'react'
import { getStrategyOverview, getStrategyTopic } from '../../api.ts'
import type { StrategyOverviewResponse, StrategyTopicResponse } from '../../types.ts'

type ResourceLoader<T> = () => Promise<T>

interface ResourceEntry<T> {
  key: string
  loader: ResourceLoader<T> | null
  data: T | null
  error: string | null
  loaded: boolean
  loading: boolean
  consumers: number
  inFlight: Promise<void> | null
  listeners: Set<() => void>
}

export interface StrategyResourceState<T> {
  data: T | null
  error: string | null
  loading: boolean
}

export interface StrategyResourceHandle<T> extends StrategyResourceState<T> {
  refresh: () => void
}

export const STRATEGY_OVERVIEW_KEY = 'overview'

export function strategyTopicResourceKey(topicId: string, checkpoint: number | null | undefined): string {
  return `topic:${topicId}:${checkpoint != null ? String(checkpoint) : 'live'}`
}

const entries = new Map<string, ResourceEntry<unknown>>()

function ensureEntry<T>(key: string): ResourceEntry<T> {
  let entry = entries.get(key) as ResourceEntry<T> | undefined
  if (!entry) {
    entry = {
      key,
      loader: null,
      data: null,
      error: null,
      loaded: false,
      loading: false,
      consumers: 0,
      inFlight: null,
      listeners: new Set<() => void>(),
    }
    entries.set(key, entry as ResourceEntry<unknown>)
  }
  return entry
}

function notify(entry: ResourceEntry<unknown>): void {
  for (const listener of [...entry.listeners]) listener()
}

function evictIfIdle(entry: ResourceEntry<unknown>): void {
  if (entry.consumers === 0 && entry.listeners.size === 0 && !entry.inFlight) {
    if (entries.get(entry.key) === entry) entries.delete(entry.key)
  }
}

function errorText(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback
}

function startFetch<T>(entry: ResourceEntry<T>): Promise<void> {
  if (entry.inFlight) return entry.inFlight
  const loader = entry.loader
  if (!loader) return Promise.resolve()
  entry.loading = true
  entry.error = null
  notify(entry as ResourceEntry<unknown>)
  const fallback = entry.key === STRATEGY_OVERVIEW_KEY ? 'Could not load strategy overview.' : 'Could not load strategy topic.'
  const request = loader()
    .then((data) => {
      entry.data = data
      entry.loaded = true
      entry.error = null
    })
    .catch((err: unknown) => {
      entry.error = errorText(err, fallback)
    })
    .finally(() => {
      entry.inFlight = null
      entry.loading = false
      notify(entry as ResourceEntry<unknown>)
      evictIfIdle(entry as ResourceEntry<unknown>)
    })
  entry.inFlight = request
  return request
}

export function strategyResourceSnapshot<T>(key: string | null): StrategyResourceState<T> {
  if (!key) return { data: null, error: null, loading: false }
  const entry = entries.get(key) as ResourceEntry<T> | undefined
  if (!entry) return { data: null, error: null, loading: true }
  return {
    data: entry.data,
    error: entry.error,
    loading: entry.loading || (!entry.loaded && !entry.error),
  }
}

export function acquireStrategyResource<T>(key: string, loader: ResourceLoader<T>): void {
  const entry = ensureEntry<T>(key)
  entry.loader = loader
  const wasIdle = entry.consumers === 0
  entry.consumers += 1
  if (wasIdle && !entry.inFlight) void startFetch(entry)
}

export function releaseStrategyResource(key: string): void {
  const entry = entries.get(key) as ResourceEntry<unknown> | undefined
  if (!entry) return
  entry.consumers = Math.max(0, entry.consumers - 1)
  evictIfIdle(entry)
}

export function subscribeStrategyResource(key: string, listener: () => void): () => void {
  const entry = ensureEntry<unknown>(key)
  entry.listeners.add(listener)
  return () => {
    entry.listeners.delete(listener)
    evictIfIdle(entry)
  }
}

export function refreshStrategyResource<T>(key: string, loader?: ResourceLoader<T>): Promise<void> {
  const entry = ensureEntry<T>(key)
  if (loader) entry.loader = loader
  return startFetch(entry)
}

export function resetStrategyReadCache(): void {
  entries.clear()
}

export function useStrategyResource<T>(
  key: string | null,
  loader: ResourceLoader<T>,
  refreshKey: string | number = 0,
): StrategyResourceHandle<T> {
  const loaderRef = useRef(loader)
  loaderRef.current = loader
  const [snapshot, setSnapshot] = useState<{ key: string | null; state: StrategyResourceState<T> }>(() => ({
    key,
    state: strategyResourceSnapshot<T>(key),
  }))
  const lastKeyRef = useRef<string | null>(key)
  const lastRefreshRef = useRef<string | number>(refreshKey)

  useEffect(() => {
    if (!key) {
      setSnapshot({ key: null, state: { data: null, error: null, loading: false } })
      return
    }
    const sync = () => setSnapshot({ key, state: strategyResourceSnapshot<T>(key) })
    const unsubscribe = subscribeStrategyResource(key, sync)
    acquireStrategyResource(key, () => loaderRef.current())
    sync()
    return () => {
      unsubscribe()
      releaseStrategyResource(key)
    }
  }, [key])

  useEffect(() => {
    const keyChanged = lastKeyRef.current !== key
    const refreshChanged = lastRefreshRef.current !== refreshKey
    lastKeyRef.current = key
    lastRefreshRef.current = refreshKey
    if (!key || keyChanged || !refreshChanged) return
    void refreshStrategyResource(key, () => loaderRef.current())
  }, [key, refreshKey])

  const refresh = useCallback(() => {
    if (!key) return
    void refreshStrategyResource(key, () => loaderRef.current())
  }, [key])

  const state = snapshot.key === key ? snapshot.state : strategyResourceSnapshot<T>(key)
  return { ...state, refresh }
}

export function useStrategyOverviewResource(refreshKey: string | number = 0) {
  return useStrategyResource<StrategyOverviewResponse>(STRATEGY_OVERVIEW_KEY, getStrategyOverview, refreshKey)
}

export function useStrategyTopicResource(
  topicId: string,
  checkpoint: number | null | undefined,
  refreshKey: string | number = 0,
) {
  const key = strategyTopicResourceKey(topicId, checkpoint)
  return useStrategyResource<StrategyTopicResponse>(
    key,
    () => getStrategyTopic(topicId, checkpoint != null ? checkpoint : undefined),
    refreshKey,
  )
}