import { useCallback, useEffect, useRef, useState } from 'react'
import { getOpenCodeMessages, getStrategySession, isStrategySessionHandle, normalizeStrategySessionSnapshot } from '../api'
import type { OpenCodeMessage, OpenCodeSessionSnapshot } from '../types'
import {
  readCachedSessionSnapshot,
  writeCachedSessionSnapshot,
} from '../sessions/sessionSnapshotCache'
import { createAgyFrameBatcher } from './agyStreamState'
import {
  appendOptimisticOpenCodeMessage,
  applyOpenCodeDeltaEvents,
  prependEarlierOpenCodeMessages,
  reconcileOpenCodeSnapshot,
  removeOptimisticOpenCodeMessage,
  type OpenCodeDeltaType,
  type OpenCodeStreamDelta,
} from './opencodeStreamState'

const DELTA_EVENT_TYPES: ReadonlyArray<OpenCodeDeltaType> = [
  'user_message',
  'text_delta',
  'text_ended',
  'thought_delta',
  'reasoning_delta',
  'thought_ended',
  'tool_call',
  'tool_call_update',
  'usage_update',
  'state_update',
  'permission_asked',
  'permission_replied',
]

export interface UseOpenCodeSessionStreamOptions {
  sessionId: string
  server: string
  active: boolean
  reloadKey: number
}

export function useOpenCodeSessionStream({
  sessionId,
  server,
  active,
  reloadKey,
}: UseOpenCodeSessionStreamOptions) {
  const [snap, setSnapRaw] = useState<OpenCodeSessionSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')
  const [live, setLive] = useState(false)

  const receivedAnyRef = useRef(false)
  const hasLiveRef = useRef(false)
  const prevKeyRef = useRef(`${sessionId}:${server}`)
  const writeTimerRef = useRef<number | null>(null)
  const lastWrittenKeyRef = useRef('')

  const markLive = useCallback(() => {
    hasLiveRef.current = true
    setLive(true)
  }, [])

  const setSnap = useCallback((next: OpenCodeSessionSnapshot | null) => {
    if (next === null) {
      setSnapRaw(null)
      return
    }
    receivedAnyRef.current = true
    markLive()
    setSnapRaw((prev) => reconcileOpenCodeSnapshot(prev, next))
  }, [markLive])

  const appendOptimistic = useCallback(
    (msg: OpenCodeMessage) => {
      setSnapRaw((prev) => appendOptimisticOpenCodeMessage(prev, msg, { sessionId, server }))
    },
    [sessionId, server],
  )

  const removeOptimistic = useCallback((optId: string, restoreState?: string) => {
    setSnapRaw((prev) => removeOptimisticOpenCodeMessage(prev, optId, restoreState))
  }, [])

  const prependPage = useCallback((page: OpenCodeSessionSnapshot) => {
    setSnapRaw((prev) => prependEarlierOpenCodeMessages(prev, page))
  }, [])

  const applyLocalDelta = useCallback((delta: OpenCodeStreamDelta) => {
    setSnapRaw((prev) => applyOpenCodeDeltaEvents(prev, [delta]))
  }, [])

  const refresh = useCallback(async () => {
    try {
      const data = isStrategySessionHandle(sessionId)
        ? normalizeStrategySessionSnapshot(await getStrategySession(sessionId), sessionId)
        : await getOpenCodeMessages(sessionId, { server })
      receivedAnyRef.current = true
      markLive()
      setSnapRaw((prev) => reconcileOpenCodeSnapshot(prev, data))
      setErr(data.error || '')
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Failed to load OpenCode session')
    } finally {
      setLoading(false)
    }
  }, [sessionId, server, markLive])

  useEffect(() => {
    const key = `${sessionId}:${server}`
    const changed = prevKeyRef.current !== key
    prevKeyRef.current = key
    receivedAnyRef.current = false
    hasLiveRef.current = false
    setErr('')
    if (changed) {
      setSnapRaw(null)
      setLoading(true)
      setLive(false)
    }
  }, [sessionId, server, reloadKey])

  // Stale-while-revalidate: paint the last cached snapshot immediately on a
  // cold launch (before the SSE snapshot arrives), then let the live stream
  // reconcile over it.
  useEffect(() => {
    if (!active || !sessionId || isStrategySessionHandle(sessionId)) return
    let cancelled = false
    const key = `${sessionId}:${server}`
    void readCachedSessionSnapshot(sessionId, server).then((cached) => {
      if (cancelled || !cached || hasLiveRef.current) return
      if (prevKeyRef.current !== key) return
      setSnapRaw((prev) => prev ?? cached)
      setLoading(false)
      setLive(false)
    })
    return () => {
      cancelled = true
    }
  }, [active, sessionId, server])

  // Persist viewed snapshots (bounded LRU in IndexedDB); first snapshot writes
  // immediately, later stream deltas are debounced.
  useEffect(() => {
    if (!snap || !sessionId || isStrategySessionHandle(sessionId)) return
    const key = `${sessionId}:${server}`
    if (writeTimerRef.current !== null) {
      window.clearTimeout(writeTimerRef.current)
      writeTimerRef.current = null
    }
    if (lastWrittenKeyRef.current !== key) {
      lastWrittenKeyRef.current = key
      void writeCachedSessionSnapshot(sessionId, server, snap)
      return
    }
    writeTimerRef.current = window.setTimeout(() => {
      writeTimerRef.current = null
      void writeCachedSessionSnapshot(sessionId, server, snap)
    }, 300)
    return () => {
      if (writeTimerRef.current !== null) {
        window.clearTimeout(writeTimerRef.current)
        writeTimerRef.current = null
      }
    }
  }, [snap, sessionId, server])

  useEffect(() => {
    if (!active || !sessionId) return

    let fallbackTriggered = false
    const batcher = createAgyFrameBatcher(
      ({ snapshotRaw, deltas }) => {
        if (snapshotRaw !== null) {
          try {
            const rawParsed = JSON.parse(snapshotRaw) as OpenCodeSessionSnapshot
            // Strategy streams carry opaque handles only: adapt to the native pane shape.
            const parsed = isStrategySessionHandle(sessionId)
              ? normalizeStrategySessionSnapshot(rawParsed, sessionId)
              : rawParsed
            receivedAnyRef.current = true
            markLive()
            setSnapRaw((prev) => {
              const reconciled = reconcileOpenCodeSnapshot(prev, parsed)
              return deltas.length > 0
                ? applyOpenCodeDeltaEvents(
                    reconciled,
                    deltas as unknown as OpenCodeStreamDelta[],
                  )
                : reconciled
            })
            setErr(parsed.error || '')
            setLoading(false)
          } catch {
            // ignore malformed snapshot frame
          }
          return
        }
        if (deltas.length > 0) {
          markLive()
          setSnapRaw((prev) =>
            applyOpenCodeDeltaEvents(prev, deltas as unknown as OpenCodeStreamDelta[]),
          )
          setLoading(false)
        }
      },
      { minIntervalMs: 50 },
    )

    const strategyHandle = isStrategySessionHandle(sessionId)
    const qs = !strategyHandle && server && server !== 'local' ? `?server=${encodeURIComponent(server)}` : ''
    const es = new EventSource(
      strategyHandle
        ? `/api/strategy/sessions/${encodeURIComponent(sessionId)}/events`
        : `/api/opencode/sessions/${encodeURIComponent(sessionId)}/events${qs}`,
    )

    const onSnap = (ev: MessageEvent) => {
      if (typeof ev.data === 'string' && ev.data) {
        batcher.pushSnapshotRaw(ev.data)
      }
    }
    es.addEventListener('snapshot', onSnap)

    const deltaListeners: Array<[OpenCodeDeltaType, (ev: MessageEvent) => void]> =
      DELTA_EVENT_TYPES.map((evType) => {
        const listener = (ev: MessageEvent) => {
          if (typeof ev.data !== 'string' || !ev.data) return
          try {
            const payload = JSON.parse(ev.data) as Record<string, unknown>
            batcher.pushDelta({ type: evType, payload } as never)
          } catch {
            // ignore malformed delta frame
          }
        }
        es.addEventListener(evType, listener)
        return [evType, listener]
      })

    const onStreamErr = (ev: Event) => {
      hasLiveRef.current = false
      setLive(false)
      const dataStr = (ev as MessageEvent).data
      if (typeof dataStr === 'string' && dataStr) {
        try {
          const parsed = JSON.parse(dataStr) as { detail?: string }
          if (parsed.detail) setErr(parsed.detail)
        } catch {
          // ignore
        }
      }
      if (!receivedAnyRef.current && !fallbackTriggered) {
        fallbackTriggered = true
        void refresh()
      }
    }
    es.addEventListener('error', onStreamErr)

    const onVis = () => {
      if (document.visibilityState === 'visible' && es.readyState !== EventSource.OPEN) {
        void refresh()
      }
    }
    document.addEventListener('visibilitychange', onVis)

    return () => {
      batcher.cancel()
      es.removeEventListener('snapshot', onSnap)
      for (const [evType, listener] of deltaListeners) {
        es.removeEventListener(evType, listener)
      }
      es.removeEventListener('error', onStreamErr)
      es.close()
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [active, sessionId, server, reloadKey, refresh, markLive])

  const reconnecting = snap !== null && !live

  return {
    snap,
    setSnap,
    appendOptimistic,
    removeOptimistic,
    prependPage,
    applyLocalDelta,
    loading,
    err,
    setErr,
    refresh,
    reconnecting,
  }
}
