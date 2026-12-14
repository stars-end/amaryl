import type { CompactIssue } from '../../types'

function humanizeStatus(raw?: string | null): string {
  const s = (raw || '').trim().toLowerCase()
  if (!s) return 'open'
  if (s === 'in_progress') return 'In progress'
  return s.charAt(0).toUpperCase() + s.slice(1).replace(/_/g, ' ')
}

export interface RangeSelectionResult {
  nextSelected: Set<string>
  nextAnchor: string | null
}

/** Toggle one row or select an inclusive Shift-click range across the currently visible IDs. */
export function toggleSelectionWithRange(
  current: Set<string>,
  orderedIds: string[],
  clickedId: string,
  anchorId: string | null,
  shiftKey: boolean,
): RangeSelectionResult {
  const next = new Set(current)
  if (shiftKey && anchorId && orderedIds.includes(anchorId) && orderedIds.includes(clickedId)) {
    const a = orderedIds.indexOf(anchorId)
    const b = orderedIds.indexOf(clickedId)
    const [start, end] = a <= b ? [a, b] : [b, a]
    for (let i = start; i <= end; i += 1) {
      next.add(orderedIds[i])
    }
    return { nextSelected: next, nextAnchor: anchorId }
  }

  if (next.has(clickedId)) {
    next.delete(clickedId)
  } else {
    next.add(clickedId)
  }
  return { nextSelected: next, nextAnchor: clickedId }
}

/** Drop IDs that are no longer present in the current list after filtering or mutation. */
export function pruneSelection(selected: Set<string>, visibleIds: Iterable<string>): Set<string> {
  if (selected.size === 0) return selected
  const allowed = new Set(visibleIds)
  let changed = false
  const next = new Set<string>()
  for (const id of selected) {
    if (allowed.has(id)) next.add(id)
    else changed = true
  }
  return changed ? next : selected
}

export interface RowSignal {
  text: string
  tone: 'default' | 'blocked' | 'muted'
}

/** Pick ONE dominant attention signal for an IssueRow without cluttering with competing badges. */
export function resolveRowSignal(opts: {
  status?: string | null
  humanStatus?: string | null
  triageKind?: string | null
  reason?: string | null
  reviewVerdict?: string | null
  assignee?: string | null
  isOld?: boolean
}): RowSignal {
  const rawStatus = (opts.status || '').toLowerCase()
  const verdict = (opts.reviewVerdict || '').toUpperCase()
  const reason = (opts.reason || '').trim()

  if (verdict === 'HOLD' && rawStatus !== 'closed') {
    return { text: reason ? `Hold · ${reason}` : 'Peer review HOLD', tone: 'blocked' }
  }
  if (opts.triageKind === 'blocked' || rawStatus === 'blocked') {
    return { text: reason || 'Blocked', tone: 'blocked' }
  }
  if (opts.triageKind === 'stalled') {
    return { text: reason || 'Stalled', tone: 'blocked' }
  }
  if (rawStatus === 'closed' || rawStatus === 'deferred' || opts.isOld) {
    const label = reason || opts.humanStatus || humanizeStatus(rawStatus)
    return { text: label, tone: 'muted' }
  }
  const bits = [reason || opts.humanStatus || humanizeStatus(rawStatus), (opts.assignee || '').trim()].filter(
    Boolean,
  )
  return { text: bits.join(' · '), tone: 'default' }
}

export interface HonestProgress {
  pct: number
  label: string
}

/** Never draw a 0% bar when child counts are unknown; only report progress backed by real done/total counts. */
export function formatHonestProgress(
  done?: number | null,
  total?: number | null,
): HonestProgress | null {
  if (typeof total !== 'number' || !Number.isFinite(total) || total <= 0) return null
  const safeDone = typeof done === 'number' && Number.isFinite(done) ? Math.max(0, Math.min(done, total)) : 0
  return {
    pct: Math.round((safeDone / total) * 100),
    label: `${safeDone}/${total}`,
  }
}

/** Count how many non-tombstone issues in All match the search query (for cross-filter empty states). */
export function countCrossFilterMatches(
  allIssues: CompactIssue[],
  query: string,
  excludeIds?: Set<string>,
): number {
  const q = query.trim().toLowerCase()
  if (!q) return 0
  let count = 0
  for (const issue of allIssues) {
    if (issue.status.toLowerCase() === 'tombstone') continue
    if (excludeIds?.has(issue.id)) continue
    const hay = `${issue.id} ${issue.title} ${issue.status} ${issue.assignee}`.toLowerCase()
    if (hay.includes(q)) count += 1
  }
  return count
}
