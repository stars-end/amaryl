// After a gate is resolved, the card says what became of the work it was holding.
//
// Resolving a gate used to end in a silent "Answered". The work it unblocks is not always
// free: in the Bead dependency graph another item may still hold it. The server reports the
// result as `outcome` on the answer; this module keeps the result tied to the gate that was
// answered (the inbox advances to the next card as soon as the answer is sent, so a plain
// message would land on the wrong card) and words it so the blocking item is NAMED.
//
// A defer/stop answer is a Hold: it frees nothing, so its copy is calm, names no work as
// ready, and never renders the live-green unblocked strip.

export interface OutcomeRow {
  id: string
  title: string
}

export type OutcomeState = 'dispatched' | 'blocked' | 'held'

export interface AnswerOutcome {
  /** `blocked` when at least one open Bead still holds the unblocked work; `held` for a
   * defer/stop answer; `dispatched` when the answered gate freed its work. */
  state: OutcomeState
  /** The work the answer frees. Empty for `held`. */
  unblocks: OutcomeRow[]
  /** Open Beads that still hold that work. Empty when `dispatched` or `held`. */
  blocked_by: OutcomeRow[]
}

function rows(value: unknown): OutcomeRow[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const out: OutcomeRow[] = []
  for (const row of value) {
    if (!row || typeof row !== 'object') continue
    const id = String((row as { id?: unknown }).id ?? '').trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push({ id, title: String((row as { title?: unknown }).title ?? '').trim() })
  }
  return out
}

/**
 * The outcome from an answer response, or null when the response carries none the card
 * can show (an older server, a label ask, a refused write, a failed graph read). The state
 * follows the rows, not the server's word: a non-empty `blocked_by` is a block whatever
 * `state` said. A hold never names rows: it freed nothing.
 */
export function parseAnswerOutcome(value: unknown): AnswerOutcome | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as { state?: unknown; unblocks?: unknown; blocked_by?: unknown }
  if (raw.state === 'held') return { state: 'held', unblocks: [], blocked_by: [] }
  if (raw.state !== 'dispatched' && raw.state !== 'blocked') return null
  const blockedBy = rows(raw.blocked_by)
  const unblocks = rows(raw.unblocks)
  return { state: blockedBy.length > 0 ? 'blocked' : 'dispatched', unblocks, blocked_by: blockedBy }
}

export interface OutcomeCopy {
  tone: 'live' | 'attn' | 'calm'
  headline: string
  detail: string
}

/** One listed row as the founder reads it: its title, with its id when it has none. */
function rowLabel(row: OutcomeRow): string {
  return row.title || row.id
}

/** `Approve the migration plan (g-77) +1 more`: the blocking item by name, then its id. */
function blockedDetail(blockedBy: OutcomeRow[]): string {
  const first = blockedBy[0]
  const name = first.title ? `${first.title} (${first.id})` : first.id
  const rest = blockedBy.length - 1
  return rest > 0 ? `${name} +${rest} more` : name
}

/**
 * The words for an outcome. `blocked` leads with the blocking item because that is the one
 * thing the founder can act on next; `dispatched` names the work now ready for its owner;
 * `held` is calm and names no work, because a hold frees nothing.
 */
export function outcomeFor(outcome: AnswerOutcome): OutcomeCopy {
  if (outcome.state === 'blocked') {
    return { tone: 'attn', headline: 'Still blocked', detail: blockedDetail(outcome.blocked_by) }
  }
  if (outcome.state === 'held') {
    return { tone: 'calm', headline: 'Hold recorded', detail: 'The work stays held.' }
  }
  const freed = outcome.unblocks[0]
  const rest = outcome.unblocks.length - 1
  const detail = freed
    ? rest > 0
      ? `Ready for owner: ${rowLabel(freed)} +${rest} more`
      : `Ready for owner: ${rowLabel(freed)}`
    : 'Ready for owner'
  return { tone: 'live', headline: 'Unblocked', detail }
}

/**
 * The toast for an outcome. The inbox has already moved on to the next card by the time
 * the answer lands, so this is the one place the founder reads the result: a still-blocked
 * answer names the item holding the work, clipped when its title is long.
 */
export const TOAST_TITLE_MAX = 44

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text
}

/** `TITLE (ID)` for the toast; the id alone when the Bead has no title. */
function toastName(row: OutcomeRow): string {
  return row.title ? `${clip(row.title, TOAST_TITLE_MAX)} (${row.id})` : row.id
}

export function outcomeToast(outcome: AnswerOutcome): string {
  if (outcome.state === 'blocked') {
    const blocker = outcome.blocked_by[0]
    return blocker ? `Decision saved · still blocked by ${toastName(blocker)}` : 'Decision saved · still blocked'
  }
  if (outcome.state === 'held') return 'Decision saved · hold recorded'
  return 'Decision saved · unblocked'
}

export interface OutcomeStrip {
  issueId: string
  /** Null when the server reported no outcome (an older server, a label ask, a failed read). */
  outcome: AnswerOutcome | null
}

/**
 * The strip for the card `issueId` is showing, or null. Only the answered gate's card gets
 * one. Accepts the feedback shape as stored (both fields optional) so callers need no cast.
 */
export function outcomeStripFor(
  pending: { issueId?: string; outcome?: AnswerOutcome | null } | null | undefined,
  issueId: string | null | undefined,
  opts?: { needsYou?: boolean },
): OutcomeCopy | null {
  // Checked in order: no result, a result with no gate or no outcome (an older server sent
  // none), a different gate's card, then a card still waiting for a decision.
  if (!pending || !pending.issueId || !pending.outcome || !issueId) return null
  if (pending.issueId !== issueId) return null
  if (opts?.needsYou) return null
  return outcomeFor(pending.outcome)
}
