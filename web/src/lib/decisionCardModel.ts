import { detectStaleRevision } from '../hooks/staleRevisionGuard.ts'
import { parseOptionIntent } from './optionIntent.ts'
import type { DecisionContext, EvidenceItem, OptionDetail } from '../types.ts'

/** localStorage key for the last revision the founder saw on each ask. */
export const ASK_LAST_VIEWED_KEY = 'amaryl.ask.last_viewed.v1'

export type StorageLike = Pick<Storage, 'getItem' | 'setItem'>

export function hasUnsentNote(note: string, baseline = ''): boolean {
  const text = String(note || '')
  return text.trim().length > 0 && text !== String(baseline || '')
}

/**
 * Whether a pending ask switch or other card action must ask before dropping
 * unsaved work. Submit and explicit discard never prompt.
 *
 * `unsaved` covers work other than the note that would be lost the same way:
 * a binding draft edited away from its artifact defaults (Group C). It rides
 * the one leave guard, so the founder is asked once, not once per kind.
 */
export function shouldGuardUnsentNote(opts: {
  note: string
  baseline?: string
  submitting?: boolean
  unsaved?: boolean
  intent: 'submit' | 'switch_ask' | 'other_action'
}): boolean {
  if (opts.intent === 'submit' || opts.submitting) return false
  return opts.unsaved === true || hasUnsentNote(opts.note, opts.baseline || '')
}

export interface ContextPill {
  key: 'repo' | 'epic' | 'pr' | 'blocks' | 'ci' | 'reversibility'
  label: string
  tone: 'neutral' | 'accent' | 'live' | 'attn' | 'risk'
}

/** Context strip pills in a fixed order; absent/zero fields produce no chrome. */
export function buildContextPills(context?: DecisionContext | null): ContextPill[] {
  if (!context) return []
  const pills: ContextPill[] = []
  const repo = String(context.repo || '').trim()
  if (repo) pills.push({ key: 'repo', label: repo, tone: 'neutral' })
  const epic = String(context.epic || context.epic_title || '').trim()
  if (epic) pills.push({ key: 'epic', label: epic, tone: 'accent' })
  const pr = String(context.pr || '').trim()
  if (pr) pills.push({ key: 'pr', label: pr, tone: 'accent' })
  const blocks = Number(context.blocks || 0)
  if (Number.isFinite(blocks) && blocks > 0) {
    pills.push({ key: 'blocks', label: `Blocks ${blocks}`, tone: blocks > 0 ? 'attn' : 'neutral' })
  }
  const ci = String(context.ci || '').trim().toLowerCase()
  if (pr && ci) {
    const tone: ContextPill['tone'] =
      ci === 'passing' || ci === 'green' ? 'live' : ci === 'failing' || ci === 'red' ? 'risk' : 'neutral'
    pills.push({ key: 'ci', label: `CI ${ci}`, tone })
  }
  const rev = String(context.reversibility || '').trim().toLowerCase()
  if (rev === 'reversible' || rev === 'irreversible') {
    pills.push({
      key: 'reversibility',
      label: rev === 'irreversible' ? 'Irreversible' : 'Reversible',
      tone: rev === 'irreversible' ? 'risk' : 'neutral',
    })
  }
  return pills
}

/** Per-option detail for exact option label; returns null when absent. */
export function optionDetailFor(
  details: readonly OptionDetail[] | undefined,
  label: string,
): OptionDetail | null {
  if (!details || details.length === 0) return null
  const exact = details.find((row) => row.label === label)
  if (!exact) return null
  const consequence = String(exact.consequence || '').trim()
  const tags = (exact.tags || []).map((tag) => String(tag).trim()).filter(Boolean)
  const intent = parseOptionIntent(exact.intent)
  // An intent alone is a detail too: a Hold option must be drawable as one even
  // when the Bead gave it no consequence or tags.
  if (!consequence && tags.length === 0 && !intent) return null
  return { label: exact.label, consequence, tags, ...(intent ? { intent } : {}) }
}

/** Typed evidence display fallback: legacy strings become plain text items. */
export function evidenceItemsFor(opts: {
  evidence_items?: readonly EvidenceItem[]
  evidence?: readonly string[]
}): EvidenceItem[] {
  const typed = (opts.evidence_items || []).filter((row) => String(row?.text || '').trim())
  if (typed.length > 0) return [...typed]
  return (opts.evidence || [])
    .map((raw) => String(raw || '').trim())
    .filter(Boolean)
    .map((text) => ({ kind: 'text', text }))
}

function parseLastViewedMap(raw: string | null): Record<string, string> {
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, string> = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string' && value.trim()) out[key] = value.trim()
    }
    return out
  } catch {
    return {}
  }
}

export function lastViewedRevision(storage: StorageLike | null | undefined, issueId: string): string {
  if (!storage || !issueId) return ''
  return parseLastViewedMap(storage.getItem(ASK_LAST_VIEWED_KEY))[issueId] || ''
}

export function rememberLastViewedRevision(
  storage: StorageLike | null | undefined,
  issueId: string,
  updatedAt: string,
): void {
  const cleanId = String(issueId || '').trim()
  const rev = String(updatedAt || '').trim()
  if (!storage || !cleanId || !rev) return
  const map = parseLastViewedMap(storage.getItem(ASK_LAST_VIEWED_KEY))
  if (map[cleanId] === rev) return
  map[cleanId] = rev
  try {
    storage.setItem(ASK_LAST_VIEWED_KEY, JSON.stringify(map))
  } catch {
    // Storage may be unavailable (private mode/quota); the card still works without highlight.
  }
}

export interface LastViewChange {
  changed: boolean
  previousUpdatedAt: string
  liveUpdatedAt: string
  reason: string
}

/**
 * Compare the live revision against the revision this browser last viewed for
 * the ask. Uses the existing staleRevisionGuard comparison so the card shows
 * the same "changed since last view" reasoning as the stale guard.
 */
export function detectChangedSinceLastView(opts: {
  previousUpdatedAt: string
  liveUpdatedAt: string
}): LastViewChange {
  const previous = String(opts.previousUpdatedAt || '').trim()
  const live = String(opts.liveUpdatedAt || '').trim()
  if (!previous || !live) {
    return { changed: false, previousUpdatedAt: previous, liveUpdatedAt: live, reason: '' }
  }
  const result = detectStaleRevision({ capturedUpdatedAt: previous, liveUpdatedAt: live })
  return {
    changed: result.stale,
    previousUpdatedAt: previous,
    liveUpdatedAt: live,
    reason: result.reason,
  }
}

/** Evaluate then remember the live revision so the highlight shows once. */
export function evaluateLastView(opts: {
  storage: StorageLike | null | undefined
  issueId: string
  liveUpdatedAt: string
}): LastViewChange {
  const previous = lastViewedRevision(opts.storage, opts.issueId)
  const result = detectChangedSinceLastView({
    previousUpdatedAt: previous,
    liveUpdatedAt: opts.liveUpdatedAt,
  })
  rememberLastViewedRevision(opts.storage, opts.issueId, opts.liveUpdatedAt)
  return result
}

/** Comment prefix the server writes for a "Need more information" reply. */
export const QUESTION_PREFIX = 'FENG_QUESTION'

/**
 * The card revision: `<updated_at>#<comment_count>` when the queue row carries
 * a count (`bd comments add` does not bump updated_at), else the bare stamp.
 */
export function cardRevision(item: { updated_at?: string; revision?: string } | null | undefined): string {
  if (!item) return ''
  if (typeof item.revision === 'string' && item.revision.trim()) return item.revision.trim()
  return String(item.updated_at || '').trim()
}

export function isQuestionComment(comment: { text?: string } | null | undefined): boolean {
  return String(comment?.text || '').trimStart().startsWith(QUESTION_PREFIX)
}

/**
 * The revision a card should treat as "mine" right after its OWN write (a
 * "Need more information" reply). That write moves the row's revision
 * (`T#0` -> `T#1`), so the card must adopt the live revision once it differs
 * from the one the write was composed against, or every later reply is refused
 * as "updated in the background" against itself. Until the queue push for the
 * write lands the live revision still equals `opened`, and the card keeps
 * waiting: it never invents a revision.
 */
export function revisionAfterOwnWrite(openedRevision: string, liveRevision: string): string {
  const opened = String(openedRevision || '').trim()
  const live = String(liveRevision || '').trim()
  return live && live !== opened ? live : ''
}

/**
 * The baseline the card's render-time stale check compares against while one of
 * its OWN writes is armed. The effect adopts the new revision after the commit,
 * but `isStale` is computed DURING the render in which the push arrives, so a
 * baseline of `opened` would paint "Updated in the background" for that one
 * frame about the card's own question. Comparing against the revision the effect
 * is about to adopt keeps that frame clean; nothing else is masked (an ask that
 * is answered by someone else mid-write still reports `needsYou` turning false).
 * Unarmed, or before the push lands, this is simply `captured`.
 */
export function staleBaselineForOwnWrite(
  capturedRevision: string,
  armed: { from: string } | null | undefined,
  liveRevision: string,
): string {
  if (!armed) return String(capturedRevision || '').trim()
  return revisionAfterOwnWrite(armed.from, liveRevision) || String(capturedRevision || '').trim()
}

/**
 * Board, delivery and automation comments that do not count as the owner's
 * voice. Mirrors the server's automated-comment rule (`amaryl.asks`): a
 * delivery actor, or a note whose text opens with an automation marker.
 */
const AUTOMATED_COMMENT_RE =
  /^(?:[A-Z][A-Z0-9_-]*_ANSWER(?:_V\d+)?|HUMAN_ANSWER|FOUNDER_ANSWER|[A-Z][A-Z0-9_-]*_NUDGE|NUDGE|HANDOFF|WORKER_STALL)(?=$|[\s:=])/

export function isAutomatedComment(comment: { author?: string; text?: string } | null | undefined): boolean {
  const author = String(comment?.author || '').trim().toLowerCase()
  if (author === 'answer-deliver' || author.startsWith('answer-deliver:') || author.endsWith(':answer-deliver')) {
    return true
  }
  return AUTOMATED_COMMENT_RE.test(String(comment?.text || '').trimStart())
}

export interface OwnerThread {
  /** The owner's "Need more information" replies, oldest first. */
  questions: Array<{ id: string; author: string; createdAt: string; text: string }>
  /** The latest owner (lead) reply after the last question. */
  reply: { id: string; author: string; createdAt: string; text: string } | null
}

/**
 * The question thread on a card: what the founder asked back and what the
 * owner answered since. Pure so the card renders it inline and tests stay headless.
 */
export function ownerThread(
  comments: ReadonlyArray<{ id?: string; author?: string; author_label?: string; created_at?: string; text?: string }> | undefined,
): OwnerThread {
  type Row = { id: string; author: string; createdAt: string; text: string }
  const rows: Row[] = (comments || [])
    .map((c) => ({
      id: String(c.id || ''),
      author: c.author_label || c.author || '',
      createdAt: String(c.created_at || ''),
      text: String(c.text || ''),
    }))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  // The server labels the board's own actor `You`; that is the founder's voice here.
  const mine = (r: Row) => r.author.trim().toLowerCase() === 'you'
  const questions = rows
    .filter((r) => mine(r) && r.text.trimStart().startsWith(QUESTION_PREFIX))
    .map((r) => ({ ...r, text: r.text.trimStart().slice(QUESTION_PREFIX.length).trim() }))
  if (questions.length === 0) return { questions, reply: null }
  const lastQ = questions[questions.length - 1]
  // The reply is the LATEST real owner comment after the last question. Rows are oldest
  // first, so a plain `find` returned the oldest answer; a newer correction would never
  // show. Automated notes (delivery, NUDGE, HANDOFF, WORKER_STALL) are not an answer.
  const replies = rows.filter(
    (r) => r.id !== lastQ.id && r.createdAt >= lastQ.createdAt && !mine(r) && r.text.trim() && !isAutomatedComment(r),
  )
  return { questions, reply: replies[replies.length - 1] || null }
}

/** The provenance copy for the CI, diff-impact and receipt strips. */
export function stripProvenance(item: { owner_label?: string; owner?: string; age?: string } | null | undefined, age = ''): string {
  const owner = String(item?.owner_label || item?.owner || '').trim()
  if (!owner) return ''
  const waited = String(item?.age || age || '').trim()
  return waited ? `per ${owner} · ${waited}` : `per ${owner}`
}
