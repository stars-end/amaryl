import { useCallback, useEffect, useRef, useState } from 'react'
import { getOpenCodeMessages } from '../api'
import type { OpenCodeMessage, OpenCodeSessionSnapshot } from '../types'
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

  const receivedAnyRef = useRef(false)
  const prevKeyRef = useRef(`${sessionId}:${server}`)

  const setSnap = useCallback((next: OpenCodeSessionSnapshot | null) => {
    if (next === null) {
      setSnapRaw(null)
      return
    }
    receivedAnyRef.current = true
    setSnapRaw((prev) => reconcileOpenCodeSnapshot(prev, next))
  }, [])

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
      const data = await getOpenCodeMessages(sessionId, { server })
      receivedAnyRef.current = true
      setSnapRaw((prev) => reconcileOpenCodeSnapshot(prev, data))
      setErr(data.error || '')
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Failed to load OpenCode session')
    } finally {
      setLoading(false)
    }
  }, [sessionId, server])

  useEffect(() => {
    const key = `${sessionId}:${server}`
    const changed = prevKeyRef.current !== key
    prevKeyRef.current = key
    receivedAnyRef.current = false
    setErr('')
    if (changed) {
      setSnapRaw(null)
      setLoading(true)
    }
  }, [sessionId, server, reloadKey])

  useEffect(() => {
    if (!active || !sessionId) return

    let fallbackTriggered = false
    const batcher = createAgyFrameBatcher(
      ({ snapshotRaw, deltas }) => {
        if (snapshotRaw !== null) {
          try {
            const parsed = JSON.parse(snapshotRaw) as OpenCodeSessionSnapshot
            receivedAnyRef.current = true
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
          setSnapRaw((prev) =>
            applyOpenCodeDeltaEvents(prev, deltas as unknown as OpenCodeStreamDelta[]),
          )
          setLoading(false)
        }
      },
      { minIntervalMs: 50 },
    )

    const qs = server && server !== 'local' ? `?server=${encodeURIComponent(server)}` : ''
    const es = new EventSource(
      `/api/opencode/sessions/${encodeURIComponent(sessionId)}/events${qs}`,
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
  }, [active, sessionId, server, reloadKey, refresh])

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
  }
}
