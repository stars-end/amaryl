/**
 * Quote-to-Reply, wired: one selection tracker for every transcript pane.
 *
 * Both session panes used to carry their own copy of a "Highlight-to-Cite" listener.
 * This is that listener, once, built on the pure helpers in lib/transcriptQuote.ts, and
 * it offers a single floating **Quote** action: the selection becomes a Markdown
 * blockquote in the composer. There is exactly one quote control per pane, so a
 * selection can never surface two.
 *
 * The surface is any element carrying `data-quote-surface` (an assistant message body,
 * a Briefing): a selection that starts or ends outside one — in a user turn, in the
 * composer, across two panes — offers nothing.
 */
import { useCallback, useEffect, useState, type RefObject } from 'react'
import { QUOTE_SURFACE_ATTR, quotePlacement, selectableText } from '../lib/transcriptQuote'

export interface QuotePopup {
  /** The selection, trimmed. */
  text: string
  /** Placement inside the pane (relative to `pane`). */
  top: number
  left: number
}

export interface TranscriptQuoteOptions {
  /** The scroll container the selection lives in (the feed). */
  feedRef: RefObject<HTMLElement | null>
  /** The positioned ancestor the floating action is placed in. */
  paneRef: RefObject<HTMLElement | null>
  /** Only track while the pane is the one on screen. */
  active: boolean
}

const hide = (cur: QuotePopup | null) => (cur === null ? cur : null)

/**
 * Track text selections inside `feedRef` that sit within a quote surface. Returns the
 * floating action's state (null when nothing is offered) and `dismiss`.
 */
export function useTranscriptQuote({ feedRef, paneRef, active }: TranscriptQuoteOptions) {
  const [popup, setPopup] = useState<QuotePopup | null>(null)

  useEffect(() => {
    if (!active) return
    const feed = feedRef.current
    if (!feed) return
    let timer: number | null = null
    const checkSelection = () => {
      timer = null
      const sel = window.getSelection()
      const pane = paneRef.current
      if (!sel || sel.isCollapsed || sel.rangeCount === 0 || !pane) {
        setPopup(hide)
        return
      }
      const anchor = sel.anchorNode
      const focus = sel.focusNode
      if (!anchor || !focus || !feed.contains(anchor) || !feed.contains(focus)) {
        setPopup(hide)
        return
      }
      // Both ends must be inside a quote surface: a drag from a user turn into an assistant
      // message would otherwise quote text the user wrote themselves.
      const surfaceOf = (node: Node) =>
        (node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement)?.closest(`[${QUOTE_SURFACE_ATTR}]`) ?? null
      const surface = surfaceOf(anchor)
      if (!surface || surface !== surfaceOf(focus)) {
        setPopup(hide)
        return
      }
      const text = selectableText(sel.toString())
      if (!text) {
        setPopup(hide)
        return
      }
      const rect = sel.getRangeAt(0).getBoundingClientRect()
      const paneRect = pane.getBoundingClientRect()
      const place = quotePlacement(
        { top: rect.top, left: rect.left, width: rect.width, height: rect.height },
        { top: paneRect.top, left: paneRect.left, width: paneRect.width, height: paneRect.height },
      )
      setPopup((cur) =>
        cur && cur.text === text && cur.top === place.top && cur.left === place.left ? cur : { text, top: place.top, left: place.left },
      )
    }
    // The selection is final only after the pointer (or Shift+arrow run) is released.
    const onUp = () => {
      if (timer !== null) window.clearTimeout(timer)
      timer = window.setTimeout(checkSelection, 10)
    }
    feed.addEventListener('mouseup', onUp)
    feed.addEventListener('keyup', onUp)
    return () => {
      if (timer !== null) window.clearTimeout(timer)
      feed.removeEventListener('mouseup', onUp)
      feed.removeEventListener('keyup', onUp)
    }
  }, [active, feedRef, paneRef])

  const dismiss = useCallback(() => setPopup(hide), [])

  return { quotePopup: popup, dismissQuote: dismiss }
}
