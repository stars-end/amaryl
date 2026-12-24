/**
 * Quote-to-Reply and prompt hopping: pure helpers for the transcript panes.
 *
 * Quote-to-Reply turns a text selection inside an assistant message or a Briefing
 * into a clean Markdown blockquote in the composer. Prompt hopping finds the user
 * turns around the feed's scroll position so Previous / Next can land on them
 * without a manual scroll.
 */

/** Shortest and longest selection that is offered a Quote action. */
export const QUOTE_MIN = 3
export const QUOTE_MAX = 800

/** The attribute a quoteable surface carries (an assistant message body, a Briefing). */
export const QUOTE_SURFACE_ATTR = 'data-quote-surface'

export interface QuotePlacement {
  text: string
  top: number
  left: number
}

/**
 * The floating Quote action's footprint, which components/TranscriptActions.tsx renders to
 * exactly these pixel values (it sets them as inline styles). One label and one icon make the
 * width stable, so the placement maths and the element share a single source of truth: a
 * Tailwind class alone would not do, since the shell's 13px root font turns h-7 into 22.75px
 * and left the old hardcoded 116x28 box centring the action 25px off the selection.
 */
export const QUOTE_PILL = { width: 68, height: 24, gap: 10, margin: 16 } as const

/**
 * Normalize a selected passage into a clean blockquote body: whitespace runs
 * collapse, paragraph breaks are kept, and each line is prefixed. An empty
 * result means the selection was nothing but whitespace.
 */
export function toBlockquote(selection: string): string {
  // A line break inside the selection is part of what was said (a wrapped list item,
  // a verse, a table row): keep it, and only squeeze the spaces within a line.
  const paragraphs = selection
    .split(/\r?\n\s*\r?\n/)
    .map((p) =>
      p
        .split(/\r?\n/)
        .map((line) => line.replace(/[ \t]+/g, ' ').trim())
        .filter(Boolean)
        .join('\n'),
    )
    .filter(Boolean)
  if (paragraphs.length === 0) return ''
  // Lines of one paragraph are quoted edge to edge; a blank quoted line separates paragraphs.
  return paragraphs.map((p) => p.split('\n').map((line) => `> ${line}`).join('\n')).join('\n>\n')
}

/**
 * Join an existing draft and a quote so neither eats the other: the quote follows
 * any text already there, separated by a blank line, and the cursor belongs at
 * the end of the draft for the user's reply.
 */
export function insertQuote(draft: string, quote: string): string {
  const head = draft.replace(/\s+$/, '')
  // A second press on the same selection must not paste the same passage twice.
  if (head === quote || head.endsWith(`\n\n${quote}`)) return `${head}\n\n`
  if (!head) return `${quote}\n\n`
  return `${head}\n\n${quote}\n\n`
}

/** A box in viewport coordinates, as getBoundingClientRect reports it. */
export interface Box {
  top: number
  left: number
  width: number
  height: number
}

export type SelectionBox = Box
export type PaneBox = Box

/**
 * The pane header's real footprint, in pane coordinates. The feed starts exactly where the
 * header ends (both are children of the pane's column), so this is measured, never assumed:
 * it differs by layout (60px on the desktop, 64px in a 4-up row, taller on a phone) and a
 * constant would drift the first time a header row changed size.
 */
export function headerHeight(feedRect: Pick<Box, 'top'>, paneRect: Pick<Box, 'top'>): number {
  return Math.max(0, feedRect.top - paneRect.top)
}

/**
 * True when some of the selection is inside the part of the feed that is on screen. The feed
 * clips its content, so a selection scrolled out of it has no visible passage to attach an
 * action to: one offered there would float over the header or the composer, pointing at
 * nothing. A multi-line selection merely clipped at an edge is still a visible passage.
 */
export function selectionVisibleInFeed(sel: Box, feed: Pick<Box, 'top' | 'height'>): boolean {
  const feedBottom = feed.top + feed.height
  return Math.min(sel.top + sel.height, feedBottom) - Math.max(sel.top, feed.top) > 0
}

export interface QuotePlacementInput {
  sel: SelectionBox
  pane: PaneBox
  /** The feed's box, in the same viewport coordinates (it is what bounds the action). */
  feed: Box
}

/**
 * Where the floating Quote action goes for a selection `sel` in a pane `pane` whose feed is
 * `feed` (all viewport boxes): centred on the selection and clamped to the pane's edges. It
 * goes above the selection, or below it when there is no room above inside the feed, so it
 * never covers the pane header and never leaves the feed. When the selection fills the feed
 * the action overlaps the selection's top line rather than any of the pane's controls.
 */
export function quotePlacement({ sel, pane, feed }: QuotePlacementInput): QuotePlacement {
  const rel = { top: sel.top - pane.top, left: sel.left - pane.left }
  const centre = rel.left + sel.width / 2 - QUOTE_PILL.width / 2
  const maxLeft = Math.max(QUOTE_PILL.margin, pane.width - QUOTE_PILL.width - QUOTE_PILL.margin)
  // Everything in pane coordinates: the feed's visible band is where the action may sit.
  const bandTop = headerHeight(feed, pane)
  const bandBottom = feed.top + feed.height - pane.top
  const above = rel.top - QUOTE_PILL.height - QUOTE_PILL.gap
  const below = rel.top + sel.height + QUOTE_PILL.gap
  const top = above >= bandTop ? above : below + QUOTE_PILL.height <= bandBottom ? below : bandTop
  return {
    text: '',
    top,
    left: Math.min(Math.max(QUOTE_PILL.margin, centre), maxLeft),
  }
}

/** The plain text a selection contributes, or '' when it is too short or long to offer. */
export function selectableText(selection: string): string {
  const text = selection.trim()
  if (text.length < QUOTE_MIN || text.length > QUOTE_MAX) return ''
  return text
}

export interface PromptTurn {
  /** Index of the user turn among all messages (0-based, stable while the list is). */
  index: number
  /** Pixels from the top of the feed's content to where this turn starts. */
  top: number
  /** Pixels the turn occupies. */
  height: number
}

export interface HopInput {
  turns: PromptTurn[]
  /** The feed's current scroll offset and visible height. */
  scrollTop: number
  clientHeight: number
}

export type HopDirection = 'previous' | 'next'

/**
 * The user turn to hop to. "Previous" is the nearest turn that starts above the
 * top edge; "Next" is the first turn that starts below the visible bottom. A turn
 * the user is already looking at is not a destination, so repeated presses walk
 * through the conversation instead of sticking on the visible turn. At the ends
 * it goes no further: Next returns -1 below the last turn, and Previous returns -1
 * only when the feed is at the very top (from lower down it still finds the first
 * turn, which is partly scrolled off). Returns the index among `turns`.
 */
export function hopTarget({ turns, scrollTop, clientHeight }: HopInput, dir: HopDirection): number {
  if (turns.length === 0) return -1
  // A small tolerance, so a turn exactly at the edge counts as on screen.
  const edge = 2
  if (dir === 'previous') {
    // Nearest turn that starts above the top edge. When none does (the first turn is
    // on screen), that first turn is the destination: it is where the conversation
    // begins, and stopping there mirrors the way Next stops at the last turn.
    let above = -1
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      if (turns[i].top < scrollTop - edge) {
        above = i
        break
      }
    }
    if (above >= 0) return above
    return scrollTop > edge ? 0 : -1
  }
  for (let i = 0; i < turns.length; i += 1) {
    if (turns[i].top > scrollTop + clientHeight + edge) return i
  }
  return -1
}

/** True when there is at least one user turn on either side of the viewport. */
export function hopAvailability(input: HopInput): { previous: boolean; next: boolean } {
  return {
    previous: hopTarget(input, 'previous') >= 0,
    next: hopTarget(input, 'next') >= 0,
  }
}

/** Where to scroll so a hopped-to turn sits just below the feed's top edge. */
export function hopScrollTop(turn: Pick<PromptTurn, 'top'>): number {
  return Math.max(0, turn.top - 12)
}

/**
 * The prompt-hop shortcut, read off a keydown: Alt+[ is Previous, Alt+] is Next,
 * and only that exact chord. Without Alt the brackets are ordinary typing, and a
 * further modifier turns the chord into something else, so both are ignored.
 * Returns the direction, or null when the key is not the shortcut.
 */
export function promptHopKey(e: { key: string; altKey: boolean; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean }): HopDirection | null {
  if (!e.altKey || e.metaKey || e.ctrlKey) return null
  if (e.shiftKey) return null
  if (e.key === '[') return 'previous'
  if (e.key === ']') return 'next'
  return null
}

/** One measured row of a virtualized feed, as the virtualizer reports it. */
export interface MeasuredRow {
  index: number
  start: number
  size: number
}

/**
 * The user turns of a virtualized feed, from the virtualizer's measurements. `roles` is the
 * message list the feed renders (only its `role` is read); rows the virtualizer has not
 * measured yet are left out, since a hop must land where the feed will really be. `offset`
 * is how many messages are hidden above the rendered window (the "show earlier" roll-off).
 */
export function promptTurnsFromMeasurements(
  roles: ReadonlyArray<{ role?: string }>,
  rows: ReadonlyArray<MeasuredRow>,
  offset = 0,
): PromptTurn[] {
  const turns: PromptTurn[] = []
  for (const row of rows) {
    if (roles[row.index + offset]?.role !== 'user') continue
    turns.push({ index: row.index + offset, top: row.start, height: row.size })
  }
  return turns.sort((a, b) => a.top - b.top)
}

/** True while a keydown's target is a field, where a shortcut must not fire. */
export function isTypingTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  if (!el || typeof el.tagName !== 'string') return false
  const tag = el.tagName.toLowerCase()
  return tag === 'input' || tag === 'textarea' || tag === 'select' || el.isContentEditable === true
}
