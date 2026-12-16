import { detectStaleRevision } from '../hooks/staleRevisionGuard.ts'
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
 * an unsent note. Submit and explicit discard never prompt.
 */
export function shouldGuardUnsentNote(opts: {
  note: string
  baseline?: string
  submitting?: boolean
  intent: 'submit' | 'switch_ask' | 'other_action'
}): boolean {
  if (opts.intent === 'submit' || opts.submitting) return false
  return hasUnsentNote(opts.note, opts.baseline || '')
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
  if (!consequence && tags.length === 0) return null
  return { label: exact.label, consequence, tags }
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
