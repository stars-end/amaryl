/**
 * The React hook that reads the inbox's session tails. Which sessions to read
 * and when lives in inboxTailsModel.ts; see the note there for the cost bound.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { getAgySession, getOpenCodeMessages } from '../api'
import type { ReviewTarget } from '../types'
import type { InboxSessionBundle } from '../inbox/inboxUnifiedModel'
import { bundleFromTail, sourcesToRead, tailSources, POLL_MS, TAIL_LIMIT } from '../inbox/inboxTailsModel'

/**
 * The lead-session tails that currently hold messages, in target order. Pass
 * `enabled = false` off the inbox routes so nothing is read there.
 */
export function useInboxTails(targets: ReviewTarget[], enabled: boolean): InboxSessionBundle[] {
  const sources = useMemo(() => tailSources(targets), [targets])
  // One comparable value: the effect re-runs only when the set of sessions or their stamps change.
  const key = sources.map((s) => `${s.targetName}=${s.stamp}`).join('\n')
  const [bundles, setBundles] = useState<InboxSessionBundle[]>([])
  const [pollTick, setPollTick] = useState(0)
  const stampsRef = useRef(new Map<string, string>())

  // The 30s visible-only poll, with the same focus / visibility wake-ups as the scopes poll.
  useEffect(() => {
    if (!enabled) return
    const wake = () => {
      if (document.visibilityState === 'visible') setPollTick((n) => n + 1)
    }
    const timer = window.setInterval(wake, POLL_MS)
    document.addEventListener('visibilitychange', wake)
    window.addEventListener('focus', wake)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', wake)
      window.removeEventListener('focus', wake)
    }
  }, [enabled])

  useEffect(() => {
    if (!enabled) return
    // A poll re-reads every tail (a new widget does not change a target's stamp);
    // between polls only sessions whose identity or output changed are re-read.
    const list = sourcesToRead(stampsRef.current, sources, pollTick > 0)
    if (list.length === 0) return
    let cancelled = false
    const reads = list.map(async (source) => {
      try {
        const payload =
          source.harness === 'agy'
            ? await getAgySession(source.targetName)
            : await getOpenCodeMessages(source.sessionId, { limit: TAIL_LIMIT })
        return { source, payload, ok: true }
      } catch {
        return { source, payload: null, ok: false }
      }
    })
    void Promise.all(reads).then((results) => {
      if (cancelled) return
      for (const r of results) stampsRef.current.set(r.source.targetName, r.source.stamp)
      setBundles((prev) => {
        const byTarget = new Map(prev.map((b) => [b.targetName, b] as const))
        for (const r of results) {
          if (r.ok && r.payload) byTarget.set(r.source.targetName, bundleFromTail(r.source, r.payload))
        }
        // Keep source order; drop sessions that no longer exist.
        return sources.map((s) => byTarget.get(s.targetName)).filter((b): b is InboxSessionBundle => Boolean(b))
      })
    })
    return () => {
      cancelled = true
    }
  }, [key, sources, pollTick, enabled])

  return enabled ? bundles : []
}
