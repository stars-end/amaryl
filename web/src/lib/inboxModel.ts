// Decision inbox order, risk badge and quiet row copy.
// v1.1: the server computes one flat order per poll
// (effective_priority, repo_rank, created_at) and the web consumes it. These
// pure helpers keep the fallback deterministic and the tests headless.
import type { QueueItem } from '../types'

/** Legacy v1.0 name: every open ask is in the one flat list (`priority`); `other` is always empty. */
export type InboxBucket = 'priority' | 'other'

export interface InboxGroups {
  /** Open asks in the server's flat order, withdrawn ones removed. */
  priority: QueueItem[]
  /** Always empty: v1.1 replaced the second bucket with one list. Kept so the list, pane and rail keep their prop shape. */
  other: QueueItem[]
  waiting: QueueItem[]
  /** Open asks a lead asked to withdraw; the client collapses them into one strip. */
  withdrawn: QueueItem[]
}

const WAIT_MISSING = Number.POSITIVE_INFINITY

function waitMs(item: QueueItem): number {
  const raw = item.wait_since || item.created_at || item.updated_at || ''
  const t = Date.parse(raw)
  return Number.isNaN(t) ? WAIT_MISSING : t
}

/** Every open ask is in the one list; the legacy name only answers "is this an ask row". */
export function inboxBucketOf(_item: QueueItem): InboxBucket {
  return 'priority'
}

export function inboxRiskOf(item: QueueItem): '' | 'red_zone' | 'irreversible' {
  if (item.risk === 'red_zone' || item.risk === 'irreversible') return item.risk
  if (item.red_zone) return 'red_zone'
  if (String(item.decision_context?.reversibility || '').toLowerCase() === 'irreversible') return 'irreversible'
  return ''
}

export function inboxTagOf(item: QueueItem): string {
  if (typeof item.tag === 'string') return item.tag
  const risk = inboxRiskOf(item)
  if (risk === 'red_zone') return 'Red Zone'
  if (risk === 'irreversible') return 'Irreversible'
  if (item.ask_kind === 'permission') {
    const meta = (item.blocked_work || []).map((b) => b.metadata || {})
    const has = meta.some((m) => JSON.stringify(m).match(/(^|[^a-z0-9])(prod|production|spend|public)([^a-z0-9]|$)/i))
    if (has) return 'PROD'
  }
  if (item.urgency === 'blocking_active' || item.urgency === 'blocking_open') {
    const n = (item.blocked_work || []).filter((b) => !['closed', 'deferred'].includes(String(b.status || 'open').toLowerCase())).length
    return n > 0 ? `blocks ${n}` : ''
  }
  return ''
}

const effPriority = (item: QueueItem): number =>
  typeof item.effective_priority === 'number' && Number.isFinite(item.effective_priority) ? item.effective_priority : 2
const repoRank = (item: QueueItem): number =>
  typeof item.repo_rank === 'number' && Number.isFinite(item.repo_rank) ? item.repo_rank : Number.MAX_SAFE_INTEGER

/**
 * The server's flat order: (effective_priority, repo_rank, created_at). Risk
 * never takes part: a regular P0 ask ranks above a P2 Red Zone ask. The server
 * already sends rows in this order, so the stable sort is an identity on its
 * output and a safety net for anything that reordered them; ties keep order.
 */
export function sortInboxFlat(items: QueueItem[]): QueueItem[] {
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => {
      const pa = effPriority(a.item)
      const pb = effPriority(b.item)
      if (pa !== pb) return pa - pb
      const ra = repoRank(a.item)
      const rb = repoRank(b.item)
      if (ra !== rb) return ra - rb
      const wa = waitMs(a.item)
      const wb = waitMs(b.item)
      if (wa !== wb) return wa - wb
      return a.index - b.index
    })
    .map(({ item }) => item)
}

/** Stable wait order (oldest first); ties keep the server's `_founder_asks` order. */
export function sortInboxByWait(items: QueueItem[]): QueueItem[] {
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => {
      const wa = waitMs(a.item)
      const wb = waitMs(b.item)
      if (wa !== wb) return wa - wb
      return a.index - b.index
    })
    .map(({ item }) => item)
}

export interface WithdrawnSplit {
  /** Open asks in flat order, withdrawn ones removed. */
  live: QueueItem[]
  /** Asks a lead asked to withdraw, in flat order; the client collapses them into one strip. */
  withdrawn: QueueItem[]
}

export function splitWithdrawn(needs: QueueItem[]): WithdrawnSplit {
  const live: QueueItem[] = []
  const withdrawn: QueueItem[] = []
  for (const item of needs) (item.withdraw_requested ? withdrawn : live).push(item)
  return { live, withdrawn }
}

/**
 * One Needs Decision list in the server's flat order. `priority` holds every
 * live open ask (the legacy field name the list, pane and rail read); `other`
 * stays empty. Withdrawn asks are removed here so the list renders one strip.
 */
export function partitionInbox(needs: QueueItem[], waiting: QueueItem[] = []): InboxGroups {
  const { live, withdrawn } = splitWithdrawn(needs)
  return {
    priority: sortInboxFlat(live),
    other: [],
    waiting,
    withdrawn: sortInboxFlat(withdrawn),
  }
}

export function inboxRowHeadline(item: QueueItem): string {
  return item.ask_headline || item.ask || item.ask_title || item.blocked_title || item.title || item.id
}

export function inboxRowAge(item: QueueItem): string {
  if (item.age) return item.age
  const raw = item.wait_since || item.created_at || item.updated_at || ''
  const t = Date.parse(raw)
  if (!raw || Number.isNaN(t)) return ''
  const s = Math.max(0, Math.floor((Date.now() - t) / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86400) return `${Math.floor(s / 3600)}h`
  return `${Math.floor(s / 86400)}d`
}
