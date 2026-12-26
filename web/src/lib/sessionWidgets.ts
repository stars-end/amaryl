// Session widget protocol v1, the display half: which `amaryl-widget` fenced
// blocks of an assistant message render as widgets, and which stay markdown.
//
// The server (amaryl/widgets.py) is the only validator. It reads every
// assistant message, validates each block against the published schema and
// attaches the survivors to the message as `widgets[]` (in document order,
// each with the index of its fence among the message's widget fences). A block
// that fails any rule is NOT in `widgets[]`: per the protocol it stays ordinary
// markdown, "quietly", and never takes neighbouring text or widgets down with it.
//
// So the chat transcript has one job. Hide exactly the fences the server
// promoted, and leave every other line of the message alone. Nothing here
// re-validates JSON: a client-side second opinion would drift from the server
// and show a block the server rejected, or hide one it kept.

import type { AgyMessage, OpenCodeMessage, WidgetEntry } from '../types.ts'


/** The fence language, exactly as the server spells it (no case folding). */
export const WIDGET_FENCE_LANG = 'amaryl-widget'

/** The `widgets[]` entry shape the server attaches to an assistant message. */
export interface WidgetFenceEntry {
  index: number
  widget: unknown
}

export interface WidgetFenceSpan {
  /** Index among the message's widget fences, as the server numbers them. */
  index: number
  /** Line the opening fence is on. */
  start: number
  /** Line after the closing fence (so `end - start` lines are the whole block). */
  end: number
}

/**
 * The complete widget fences of a message, in order, as line spans. The same
 * line-based scan as the server's: a fence opens on a line whose first
 * non-space characters are exactly three backticks and the language, and
 * closes on the next line that starts with three backticks. An unclosed fence
 * is not a widget fence (the markdown parser shows it as a code block).
 */
export function widgetFenceSpans(text: string): WidgetFenceSpan[] {
  const lines = text.split('\n')
  const out: WidgetFenceSpan[] = []
  let i = 0
  while (i < lines.length) {
    const stripped = lines[i].replace(/^[ \t]+/, '')
    const ticks = stripped.length - stripped.replace(/^`+/, '').length
    if (ticks === 3 && stripped.slice(3).trim() === WIDGET_FENCE_LANG) {
      let j = i + 1
      while (j < lines.length && !lines[j].replace(/^[ \t]+/, '').startsWith('```')) j += 1
      if (j < lines.length) out.push({ index: out.length, start: i, end: j + 1 })
      i = j + 1
      continue
    }
    i += 1
  }
  return out
}

/**
 * Split an assistant message into the markdown that stays in the transcript and
 * the widgets the transcript shows for it.
 *
 * `widgets` is the server's `widgets[]` for this message (entries with a
 * numeric `index`); anything else (absent, malformed, a user message) hides
 * nothing. Returns the text with the promoted fences removed, each collapsed
 * to nothing (the blank lines around a block are absorbed so prose above and
 * below does not grow a gap), plus the promoted widgets in document order.
 */
export function splitSessionWidgets(
  text: string,
  widgets: readonly WidgetFenceEntry[] | undefined,
  role?: string,
): { text: string; widgets: WidgetFenceEntry[] } {
  if (role && role !== 'assistant') return { text, widgets: [] }
  const promoted = new Map<number, WidgetFenceEntry>()
  for (const entry of widgets ?? []) {
    if (!entry || typeof entry !== 'object') continue
    const index = (entry as WidgetFenceEntry).index
    if (typeof index === 'number' && Number.isInteger(index) && index >= 0 && !promoted.has(index)) {
      promoted.set(index, entry as WidgetFenceEntry)
    }
  }
  if (promoted.size === 0 || !text.includes(WIDGET_FENCE_LANG)) return { text, widgets: [] }

  const lines = text.split('\n')
  const spans = widgetFenceSpans(text)
  // Drop the promoted spans from the back so earlier line numbers stay valid.
  const kept = [...spans].filter((span) => promoted.has(span.index)).sort((a, b) => b.start - a.start)
  for (const span of kept) {
    let from = span.start
    let to = span.end
    // The blank line under the block goes with it, so prose above and below keeps exactly
    // one separating blank line (the one above) rather than growing a gap. A block at the
    // very top takes the blank under it too; one at the very bottom takes the blank above.
    if (to < lines.length && lines[to].trim() === '') to += 1
    else if (from > 0 && lines[from - 1].trim() === '') from -= 1
    if (from === 0 && to < lines.length && lines[to].trim() === '') to += 1
    lines.splice(from, to - from)
  }
  return {
    text: lines.join('\n'),
    widgets: spans.filter((span) => promoted.has(span.index)).map((span) => promoted.get(span.index) as WidgetFenceEntry),
  }
}

/** True when the message carries at least one server-promoted widget. */
export function hasSessionWidgets(
  widgets: readonly WidgetFenceEntry[] | undefined,
  role?: string,
): boolean {
  if (role && role !== 'assistant') return false
  return Array.isArray(widgets) && widgets.some((w) => w && typeof w === 'object' && typeof w.index === 'number')
}


/** One assistant turn that carries server-validated widgets, as the Stage shows it. */
export interface SessionWidgetTurn {
  messageId: string
  /** The prose left once the promoted fences are hidden. */
  text: string
  /** The promoted widgets, in document order. */
  widgets: WidgetEntry[]
}

/**
 * Every assistant turn of a transcript that carries server-validated widgets,
 * oldest first: the widgets in document order and the prose left once their
 * fences are hidden. A user message is never included, whatever it claims.
 */
export function sessionWidgetTurns(
  messages: ReadonlyArray<AgyMessage | OpenCodeMessage>,
): SessionWidgetTurn[] {
  const turns: SessionWidgetTurn[] = []
  for (const m of messages) {
    if (!m || m.role !== 'assistant' || !Array.isArray(m.widgets) || m.widgets.length === 0) continue
    const shown = splitSessionWidgets(m.text, m.widgets, m.role)
    if (shown.widgets.length === 0) continue
    turns.push({ messageId: m.id, text: shown.text.trim(), widgets: shown.widgets as WidgetEntry[] })
  }
  return turns
}

/**
 * The latest assistant message of a transcript that carries server-validated
 * widgets: the widgets in document order and the prose left once their fences
 * are hidden. Null when no message has any.
 */
export function latestSessionWidgets(
  messages: ReadonlyArray<AgyMessage | OpenCodeMessage>,
): SessionWidgetTurn | null {
  const turns = sessionWidgetTurns(messages)
  return turns.length > 0 ? turns[turns.length - 1] : null
}