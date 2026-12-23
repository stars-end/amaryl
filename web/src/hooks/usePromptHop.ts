/**
 * Jump to Previous / Next user prompt, wired for a virtualized transcript feed.
 *
 * The feed only mounts the rows near the viewport, so turn positions come from the
 * virtualizer's `measurementsCache` (lib/transcriptQuote.ts `promptTurnsFromMeasurements`),
 * never from the DOM. Unmeasured rows keep the estimate size, which is close enough to pick
 * a direction and a destination; the scroll itself lands on the row once it is measured. A hop is a `scrollToIndex` on the virtualizer, so it lands on
 * the user turn wherever it is in the loaded transcript.
 *
 * Shortcuts: Alt+[ (Previous) and Alt+] (Next). They never fire while typing in an
 * input, a textarea or a contenteditable (the composer), and only while the pane is
 * the one on screen.
 */
import { useCallback, useEffect, useState, type RefObject } from 'react'
import { hopAvailability, hopTarget, isTypingTarget, promptHopKey, promptTurnsFromMeasurements, type MeasuredRow } from '../lib/transcriptQuote'

/** What the hook needs from a `@tanstack/react-virtual` virtualizer (both public members). */
export interface HopVirtualizer {
  /** Every row with its measured position, in index order (`measurementsCache`). */
  measurementsCache: ReadonlyArray<{ index: number; start: number; size: number }>
  scrollToIndex(index: number, options?: { align?: 'start' | 'center' | 'end'; behavior?: 'auto' | 'smooth' }): void
}

export interface PromptHopOptions {
  feedRef: RefObject<HTMLElement | null>
  virtualizerRef: RefObject<HopVirtualizer | null>
  /** The messages the feed renders (only `role` is read). */
  messages: ReadonlyArray<{ role?: string }>
  /** How many loaded messages are hidden above the rendered window. */
  hiddenCount: number
  active: boolean
  /** There are earlier messages on the server the pane has not loaded yet. */
  hasEarlier: boolean
  /** Loads one earlier page (the pane's own "Load earlier messages" action). */
  onLoadEarlier: () => void
}

export interface PromptHopState {
  previous: boolean
  next: boolean
  toPrevious: () => void
  toNext: () => void
}

const readRows = (v: HopVirtualizer | null): MeasuredRow[] =>
  v ? v.measurementsCache.map(({ index, start, size }) => ({ index, start, size })) : []

/**
 * Offer Previous / Next over the user turns around the viewport. `hasEarlier` keeps
 * Previous available at the top of the loaded transcript: pressing it then loads the
 * earlier page instead of reporting nowhere to go.
 */
export function usePromptHop({ feedRef, virtualizerRef, messages, hiddenCount, active, hasEarlier, onLoadEarlier }: PromptHopOptions): PromptHopState {
  const [availability, setAvailability] = useState<{ previous: boolean; next: boolean }>({ previous: false, next: false })

  const compute = useCallback(() => {
    const feed = feedRef.current
    const rows = readRows(virtualizerRef.current)
    if (!feed || rows.length === 0) return { previous: false, next: false }
    const turns = promptTurnsFromMeasurements(messages, rows, hiddenCount)
    if (turns.length === 0) return { previous: false, next: false }
    const avail = hopAvailability({ turns, scrollTop: feed.scrollTop, clientHeight: feed.clientHeight })
    // Above the loaded window there may still be an earlier turn the feed cannot see.
    return { previous: avail.previous || hasEarlier, next: avail.next }
  }, [feedRef, virtualizerRef, messages, hiddenCount, hasEarlier])

  const sync = useCallback(() => {
    setAvailability((cur) => {
      const next = compute()
      return cur.previous === next.previous && cur.next === next.next ? cur : next
    })
  }, [compute])

  // Re-measure availability when the layout it depends on changes, and after the
  // virtualizer has measured its rows (one frame later).
  useEffect(() => {
    if (!active) return
    const raf = requestAnimationFrame(sync)
    return () => cancelAnimationFrame(raf)
  }, [active, sync, messages.length, hiddenCount])

  const hop = useCallback(
    (dir: 'previous' | 'next') => {
      const feed = feedRef.current
      const v = virtualizerRef.current
      if (!feed || !v) return
      const rows = readRows(v)
      const turns = promptTurnsFromMeasurements(messages, rows, hiddenCount)
      if (turns.length === 0) return
      const idx = hopTarget({ turns, scrollTop: feed.scrollTop, clientHeight: feed.clientHeight }, dir)
      if (idx < 0) {
        // Previous at the very top of the loaded transcript: go and get what came before.
        if (dir === 'previous' && hasEarlier) onLoadEarlier()
        return
      }
      // The target is a message index; the virtualizer indexes the rendered window.
      v.scrollToIndex(idx - hiddenCount, { align: 'start', behavior: 'smooth' })
    },
    [feedRef, virtualizerRef, messages, hiddenCount, hasEarlier, onLoadEarlier],
  )

  useEffect(() => {
    if (!active) return
    const feed = feedRef.current
    if (!feed) return
    const onScroll = () => sync()
    feed.addEventListener('scroll', onScroll, { passive: true })
    return () => feed.removeEventListener('scroll', onScroll)
  }, [active, feedRef, sync])

  useEffect(() => {
    if (!active) return
    const onKeyDown = (e: KeyboardEvent) => {
      const dir = promptHopKey(e)
      if (!dir) return
      if (isTypingTarget(e.target)) return
      e.preventDefault()
      hop(dir)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [active, hop])

  return {
    previous: availability.previous,
    next: availability.next,
    toPrevious: () => hop('previous'),
    toNext: () => hop('next'),
  }
}
