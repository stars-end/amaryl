/**
 * Session Hover Preview Card: what the card says about a session, from data the
 * app already holds.
 *
 * Pure: no React, no DOM, no fetch. A hover never requests anything. The card is
 * built from the session model (`/api/review-targets`), the board
 * (`/api/board`: worker Bead titles) and the queue (`/api/queue`: the open gates
 * that block a worker's Bead), all already in memory, so a source that is
 * missing or has failed simply leaves its line out instead of blocking the hover.
 *
 * The card has four lines, each omitted when its source has nothing:
 *   where   : the repo, then the working folder when the payload carries one
 *   status  : running / waiting on you / stopped / done / idle, with elapsed time
 *   gate    : the open gate or blocker in words ('Needs your permission',
 *             'Needs your answer', 'Blocked by <gate title>')
 *   last    : the attention summary (what it waits on), else the session's last
 *             message preview, else the last turn / state
 */
import type { QueueItem, ReviewTarget, WorkerSession } from '../types.ts'
import { isLive, targetLabel } from '../sessions/labels.ts'

export type HoverTone = 'live' | 'attn' | 'risk' | 'idle'

export interface HoverPreview {
  /** The row's title: the Bead's board title when known, else the session title or target label. */
  title: string
  /** `repo · folder`; '' when neither is known. */
  where: string
  /** The state plus its age: `running · 12m in`, `waiting on you · 5m in`, `done · 3h ago`. */
  status: string
  tone: HoverTone
  /** The open gate or blocker in words; '' when none is open. */
  gate: string
  /** The last message or tool summary, one line, already clipped; '' when no source has one. */
  last: string
}

export const HOVER_MAX_CHARS = 160

/** The media query a hover card needs: a pointer that can hover and is fine enough to aim. */
export const HOVER_CAPABLE_QUERY = '(hover: hover) and (pointer: fine)'
/** At or below this width the shell is the phone layout: the sidebar is a sheet and its rows are tapped. */
export const HOVER_MIN_WIDTH_PX = 767

/** Whether a hover card may show: hover-capable pointer only, and never on the phone layout. */
export function hoverCapable(env: { hover: boolean; pointerFine: boolean; width: number }): boolean {
  return env.hover && env.pointerFine && env.width > HOVER_MIN_WIDTH_PX
}

/** One line, clipped at a word boundary with an ellipsis; whitespace collapsed. */
export function clipLine(text: string, max = HOVER_MAX_CHARS): string {
  const flat = String(text || '').replace(/\s+/g, ' ').trim()
  if (flat.length <= max) return flat
  const cut = flat.slice(0, max)
  const space = cut.lastIndexOf(' ')
  return `${space > max * 0.6 ? cut.slice(0, space) : cut}…`
}

/** `12m`, `2h 30m`, `1d 2h`; '' without a parseable timestamp. */
export function elapsedSince(iso: string | undefined | null, nowMs: number): string {
  if (!iso) return ''
  const at = Date.parse(iso)
  if (!Number.isFinite(at)) return ''
  let min = Math.floor((nowMs - at) / 60_000)
  if (min < 0) min = 0
  const d = Math.floor(min / 1440)
  const h = Math.floor((min % 1440) / 60)
  const m = min % 60
  if (d > 0) return `${d}d${h > 0 ? ` ${h}h` : ''}`
  if (h > 0) return `${h}h${m > 0 ? ` ${m}m` : ''}`
  return `${m}m`
}

/** `repo · folder`: the folder only when it is a real path segment and not just the repo again. */
export function whereLine(repo: string | undefined | null, directory: string | undefined | null): string {
  const r = String(repo || '').trim()
  const folder = String(directory || '')
    .trim()
    .split(/[\\/]/)
    .filter(Boolean)
    .pop()
    ?.replace(/\.git$/, '')
  return [r, folder && folder !== r ? folder : ''].filter(Boolean).join(' · ')
}

/** The open gate or blocker in words; '' when nothing is open. */
export function gateText(input: { kind?: string | null; gates?: readonly QueueItem[] }): string {
  const kind = String(input.kind || '').trim()
  if (kind === 'permission') return 'Needs your permission'
  if (kind === 'question') return 'Needs your answer'
  if (kind) return `Needs you: ${kind}`
  const gate = input.gates?.[0]
  return gate ? `Blocked by ${gate.ask_headline || gate.ask || gate.title}` : ''
}

/** What the attention is about, in the worker's own words; '' with no summary. */
export function attentionText(kind: string | undefined | null, summary: string | undefined | null): string {
  const s = String(summary || '').trim()
  if (s) return s
  const k = String(kind || '')
  if (k === 'permission') return 'Waiting for permission'
  if (k === 'question') return 'Waiting for your answer'
  return ''
}

const STALLED = /stalled|stuck|failed|error|exited/i

export interface HoverInput {
  /** The lead or agy target the row opens; for a worker row, its owning target when it has one. */
  target?: ReviewTarget | null
  /** The worker the row is about, when it is a worker row. */
  worker?: WorkerSession | null
  /** The row's own title when the caller already resolved it (the Bead's board title). */
  label?: string | null
  repo?: string | null
  /** The open queue gates (Needs you rows); null when the queue has not loaded. */
  gates?: readonly QueueItem[] | null
  nowMs: number
}

/**
 * The open queue gates that block a worker's Bead: the Needs you rows whose
 * `blocked_work` names it. Empty without a Bead or a queue.
 */
export function gatesBlocking(bead: string | undefined | null, gates?: readonly QueueItem[] | null): QueueItem[] {
  const id = String(bead || '').trim()
  if (!id || !gates) return []
  const out: QueueItem[] = []
  for (const g of gates) {
    if ((g.blocked_work ?? []).some((w) => w?.id === id)) out.push(g)
  }
  return out
}

/** The card for one row. Every line is optional: a source that has nothing leaves its line out. */
export function buildHoverPreview(input: HoverInput): HoverPreview {
  const { target, worker } = input
  const kind = String(worker?.needs_attention || target?.needs_attention || '')
  const summary = worker?.attention_summary || target?.attention_summary || ''
  const stalled = worker ? STALLED.test(String(worker.worker_state || '')) : false
  const live = worker ? worker.active !== false && !stalled : isLive(target?.state)
  const stopped = stalled || (!worker && target?.state === 'exited')
  const tone: HoverTone = kind ? 'attn' : stopped ? 'risk' : live ? 'live' : 'idle'
  const elapsed = elapsedSince(worker?.updated_at || target?.updated_at, input.nowMs)
  const state = kind ? 'waiting on you' : stopped ? 'stopped' : live ? 'running' : worker ? 'done' : 'idle'
  const last = attentionText(kind, summary) || String(target?.last_preview || '').trim()
  const rawTitle = String(input.label || worker?.title || target?.session_title || targetLabel(target?.target_name || '') || worker?.session_id || '')
  return {
    title: rawTitle.replace(/^worker\s+/i, ''),
    where: whereLine(String(input.repo || worker?.repo || ''), target?.directory),
    status: [state, elapsed ? `${elapsed} ${live ? 'in' : 'ago'}` : ''].filter(Boolean).join(' · '),
    tone,
    gate: gateText({ kind, gates: gatesBlocking(worker?.bead, input.gates) }),
    last: clipLine(last),
  }
}

/** Whether a hover card is worth showing for this row: there is something to say beyond a title. */
export function hasPreview(p: HoverPreview): boolean {
  return Boolean(p.where || p.last || p.gate || p.status)
}
