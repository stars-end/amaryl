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
import { QUOTE_SURFACE_ATTR, quotePlacement, selectableText, selectionVisibleInFeed } from '../lib/transcriptQuote'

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
      const selBox = sel.getRangeAt(0).getBoundingClientRect()
      const paneRect = pane.getBoundingClientRect()
      const feedRect = feed.getBoundingClientRect()
      // The feed clips its content, so a selection scrolled out of it has no visible passage to
      // float beside: offering Quote there would park the action over the pane header or the
      // composer. Only a selection at least partly inside the feed's viewport is offered one.
      if (!selectionVisibleInFeed(selBox, feedRect)) {
        setPopup(hide)
        return
      }
      // The header's height is read off the feed's own top edge (the feed begins where the
      // header ends): it is 60px on the desktop, 64px in a 4-up row and taller on a phone.
      const box = (r: DOMRect) => ({ top: r.top, left: r.left, width: r.width, height: r.height })
      const place = quotePlacement({ sel: box(selBox), pane: box(paneRect), feed: box(feedRect) })
      setPopup((cur) =>
        cur && cur.text === text && cur.top === place.top && cur.left === place.left ? cur : { text, top: place.top, left: place.left },
      )
    }
    // Re-check shortly after the event: the selection is final only once the pointer (or a
    // Shift+arrow run) is released, and a scroll has settled.
    let timer: number | null = null
    const recheck = () => {
      if (timer !== null) window.clearTimeout(timer)
      timer = window.setTimeout(checkSelection, 10)
    }
    // The action is placed against the selection's on-screen box, so it is re-placed whenever
    // that box moves without the selection changing: a scroll carries the passage away (and off
    // screen, where the action is withdrawn), a resize lays it out again. Left alone it would
    // hang where the passage used to be, over the pane header. Scroll events do not bubble, so
    // one capture-phase listener on the document sees the feed's own scroll and any ancestor's.
    feed.addEventListener('mouseup', recheck)
    feed.addEventListener('keyup', recheck)
    document.addEventListener('scroll', recheck, { passive: true, capture: true })
    window.addEventListener('resize', recheck)
    return () => {
      if (timer !== null) window.clearTimeout(timer)
      feed.removeEventListener('mouseup', recheck)
      feed.removeEventListener('keyup', recheck)
      document.removeEventListener('scroll', recheck, { capture: true })
      window.removeEventListener('resize', recheck)
    }
  }, [active, feedRef, paneRef])

  const dismiss = useCallback(() => setPopup(hide), [])

  return { quotePopup: popup, dismissQuote: dismiss }
}
