/**
 * The React hook that reads the inbox's session tails. Which sessions to read
 * and when lives in inboxTailsModel.ts; see the note there for the cost bound.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { getAgySession, getOpenCodeMessages } from '../api'
import type { AgySessionSnapshot, OpenCodeSessionSnapshot, ReviewTarget } from '../types'
import type { InboxSessionBundle } from '../inbox/inboxUnifiedModel'
import {
  bundleFromTail,
  forgetDeparted,
  reconcileBundles,
  sourcesToRead,
  tailSources,
  POLL_MS,
  TAIL_LIMIT,
} from '../inbox/inboxTailsModel'

/** The two endpoints a tail is read through. Injectable so a test can count the reads. */
export interface TailReaders {
  agy: (targetName: string) => Promise<Pick<AgySessionSnapshot, 'messages' | 'updated_at'>>
  opencode: (sessionId: string, opts: { limit: number }) => Promise<Pick<OpenCodeSessionSnapshot, 'messages' | 'updated_at'>>
}

const defaultReaders: TailReaders = {
  agy: (targetName) => getAgySession(targetName),
  opencode: (sessionId, opts) => getOpenCodeMessages(sessionId, opts),
}

/**
 * The lead-session tails that currently hold messages, in target order. Pass
 * `enabled = false` off the inbox routes so nothing is read there.
 *
 * Cost bound. The tails are read when a session is new or its output changed
 * (its stamp), and otherwise once per 30s poll. A board refresh that hands
 * back the same sessions with the same stamps re-reads nothing: the effect
 * keys on the stamps and the poll tick, not on the targets array, so the
 * board's own refresh rhythm is never an amplifier.
 */
export function useInboxTails(
  targets: ReviewTarget[],
  enabled: boolean,
  readers: TailReaders = defaultReaders,
): InboxSessionBundle[] {
  // One comparable value: a read is due only when the set of sessions or their stamps change.
  const sources = useMemo(() => tailSources(targets), [targets])
  const key = useMemo(() => sources.map((s) => `${s.targetName}=${s.stamp}`).join('\n'), [sources])
  const [bundles, setBundles] = useState<InboxSessionBundle[]>([])
  const [pollTick, setPollTick] = useState(0)
  const stampsRef = useRef(new Map<string, string>())
  const lastPollTickRef = useRef(0)
  // The effect below depends on `key`, not on `sources`, so it reads them through a ref:
  // a board refresh that rebuilds the array with the same stamps must not re-run it.
  const sourcesRef = useRef(sources)
  sourcesRef.current = sources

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
    // The sessions on screen follow the targets in their order, and a session that is gone
    // takes its bundle with it, whether or not anything needed reading.
    setBundles((prev) => reconcileBundles(prev, sourcesRef.current))
    // A poll re-reads every tail (a new widget does not change a target's stamp);
    // between polls only sessions whose identity or output changed are re-read.
    const isPoll = pollTick !== lastPollTickRef.current
    lastPollTickRef.current = pollTick
    const list = sourcesToRead(forgetDeparted(stampsRef.current, sourcesRef.current), sourcesRef.current, isPoll)
    if (list.length === 0) return
    let cancelled = false
    const reads = list.map(async (source) => {
      try {
        const payload =
          source.harness === 'agy'
            ? await readers.agy(source.targetName)
            : await readers.opencode(source.sessionId, { limit: TAIL_LIMIT })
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
        return reconcileBundles(Array.from(byTarget.values()), sourcesRef.current)
      })
    })
    return () => {
      cancelled = true
    }
    // `key` stands in for `sources`: it changes exactly when a session or its stamp does.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, pollTick, enabled])

  return enabled ? bundles : []
}
