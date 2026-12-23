import { useCallback, useEffect, useRef, useState } from 'react'
import { getAgySession } from '../api'
import type { AgyMessage, AgyMessagesPage, AgySessionSnapshot } from '../types'
import {
  appendOptimisticUserMessage,
  applyDeltaEvents,
  createAgyFrameBatcher,
  prependEarlierMessages,
  reconcileSnapshot,
  removeOptimisticMessage,
  type AgyStreamDelta,
} from './agyStreamState'

const DELTA_EVENT_TYPES: ReadonlyArray<AgyStreamDelta['type']> = [
  'delta',
  'text_delta',
  'thought_delta',
  'tool_delta',
  'tool_call',
  'tool_call_update',
  'usage_update',
  'state_update',
  'user_message',
  'meta_update',
]

export interface UseAgySessionStreamOptions {
  target: string
  active: boolean
  reloadKey: number
}

export function useAgySessionStream({ target, active, reloadKey }: UseAgySessionStreamOptions) {
  const [snap, setSnapRaw] = useState<AgySessionSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')
  // Bumped whenever the daemon reports that this session's durable schedules changed (a
  // native schedule rescued into the store, or one cancelled), so the schedules list
  // refetches without waiting for an unrelated reload.
  const [schedulesRevision, setSchedulesRevision] = useState(0)

  const receivedAnyRef = useRef(false)
  const prevTargetRef = useRef(target)

  const setSnap = useCallback((next: AgySessionSnapshot | null) => {
    if (next === null) {
      setSnapRaw(null)
      return
    }
    receivedAnyRef.current = true
    setSnapRaw((prev) => reconcileSnapshot(prev, next))
  }, [])

  const appendOptimistic = useCallback(
    (msg: AgyMessage) => {
      setSnapRaw((prev) => appendOptimisticUserMessage(prev, msg, target))
    },
    [target],
  )

  const removeOptimistic = useCallback((optId: string, restoreState?: string) => {
    setSnapRaw((prev) => removeOptimisticMessage(prev, optId, restoreState))
  }, [])

  const prependPage = useCallback((page: AgyMessagesPage) => {
    setSnapRaw((prev) => prependEarlierMessages(prev, page))
  }, [])

  const applyLocalDelta = useCallback((delta: AgyStreamDelta) => {
    setSnapRaw((prev) => applyDeltaEvents(prev, [delta]))
  }, [])

  const refresh = useCallback(async () => {
    try {
      const data = await getAgySession(target)
      receivedAnyRef.current = true
      setSnapRaw((prev) => reconcileSnapshot(prev, data))
      setErr(data.error || '')
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Failed to load Antigravity session')
    } finally {
      setLoading(false)
    }
  }, [target])

  // Reset state when switching targets or explicitly reloading
  useEffect(() => {
    const targetChanged = prevTargetRef.current !== target
    prevTargetRef.current = target
    receivedAnyRef.current = false
    setErr('')
    if (targetChanged) {
      setSnapRaw(null)
      setLoading(true)
    }
  }, [target, reloadKey])

  // Live SSE updates while active, coalesced via ~50ms / requestAnimationFrame batching.
  // Relies on the initial SSE `snapshot` event instead of firing a duplicate GET on mount.
  useEffect(() => {
    if (!active) return

    let fallbackTriggered = false
    const batcher = createAgyFrameBatcher(
      ({ snapshotRaw, deltas }) => {
        if (snapshotRaw !== null) {
          try {
            const parsed = JSON.parse(snapshotRaw) as AgySessionSnapshot
            receivedAnyRef.current = true
            setSnapRaw((prev) => {
              const reconciled = reconcileSnapshot(prev, parsed)
              return deltas.length > 0 ? applyDeltaEvents(reconciled, deltas) : reconciled
            })
            setErr(parsed.error || '')
            setLoading(false)
          } catch {
            // ignore malformed snapshot frame
          }
          return
        }
        if (deltas.length > 0) {
          setSnapRaw((prev) => applyDeltaEvents(prev, deltas))
          setLoading(false)
        }
      },
      { minIntervalMs: 50 },
    )

    const es = new EventSource(`/api/agy/sessions/${encodeURIComponent(target)}/events`)

    const onSnap = (ev: MessageEvent) => {
      if (typeof ev.data === 'string' && ev.data) {
        batcher.pushSnapshotRaw(ev.data)
      }
    }
    es.addEventListener('snapshot', onSnap)

    const onSchedulesChanged = () => setSchedulesRevision((n) => n + 1)
    es.addEventListener('schedules_changed', onSchedulesChanged)

    const deltaListeners: Array<[AgyStreamDelta['type'], (ev: MessageEvent) => void]> =
      DELTA_EVENT_TYPES.map((evType) => {
        const listener = (ev: MessageEvent) => {
          if (typeof ev.data !== 'string' || !ev.data) return
          try {
            const payload = JSON.parse(ev.data) as Record<string, unknown>
            batcher.pushDelta({ type: evType, payload })
          } catch {
            // ignore malformed delta frame
          }
        }
        es.addEventListener(evType, listener)
        return [evType, listener]
      })

    const onError = () => {
      // Only fall back to REST GET if SSE errored before delivering any snapshot
      if (!receivedAnyRef.current && !fallbackTriggered) {
        fallbackTriggered = true
        void refresh()
      }
    }
    es.addEventListener('error', onError)

    const onVis = () => {
      if (document.visibilityState === 'visible' && es.readyState !== EventSource.OPEN) {
        void refresh()
      }
    }
    document.addEventListener('visibilitychange', onVis)

    return () => {
      batcher.cancel()
      es.removeEventListener('snapshot', onSnap)
      es.removeEventListener('schedules_changed', onSchedulesChanged)
      for (const [evType, listener] of deltaListeners) {
        es.removeEventListener(evType, listener)
      }
      es.removeEventListener('error', onError)
      es.close()
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [active, target, reloadKey, refresh])

  return {
    snap,
    setSnap,
    appendOptimistic,
    removeOptimistic,
    prependPage,
    applyLocalDelta,
    loading,
    setLoading,
    err,
    setErr,
    refresh,
    schedulesRevision,
  }
}
