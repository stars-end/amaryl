// Decision inbox buckets, order and quiet row copy.
// Membership and wait_since are computed by the server per poll; these pure
// helpers keep the web fallback and tests deterministic.
import type { QueueItem } from '../types'

export type InboxBucket = 'priority' | 'other'

export interface InboxGroups {
  priority: QueueItem[]
  other: QueueItem[]
  waiting: QueueItem[]
}

const WAIT_MISSING = Number.POSITIVE_INFINITY

function waitMs(item: QueueItem): number {
  const raw = item.wait_since || item.created_at || item.updated_at || ''
  const t = Date.parse(raw)
  return Number.isNaN(t) ? WAIT_MISSING : t
}

export function inboxBucketOf(item: QueueItem): InboxBucket {
  if (item.bucket === 'priority' || item.bucket === 'other') return item.bucket
  if (item.red_zone) return 'priority'
  if (item.urgency === 'blocking_active') return 'priority'
  if (item.ask_kind === 'permission' && inboxTagOf(item) === 'PROD') return 'priority'
  return 'other'
}

export function inboxTagOf(item: QueueItem): string {
  if (typeof item.tag === 'string') return item.tag
  if (item.red_zone) return 'Red Zone'
  if (item.ask_kind === 'permission') {
    const meta = (item.blocked_work || []).map((b) => b.metadata || {})
    const has = meta.some((m) => JSON.stringify(m).match(/(^|[^a-z0-9])(prod|production|spend|public)([^a-z0-9]|$)/i))
    if (has) return 'PROD'
  }
  if (item.urgency === 'blocking_active') {
    const n = (item.blocked_work || []).filter((b) => !['closed', 'deferred'].includes(String(b.status || 'open').toLowerCase())).length
    return `blocks ${n > 0 ? n : 1}`
  }
  return ''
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

export function partitionInbox(needs: QueueItem[], waiting: QueueItem[] = []): InboxGroups {
  const priority: QueueItem[] = []
  const other: QueueItem[] = []
  for (const item of needs) {
    if (inboxBucketOf(item) === 'priority') priority.push(item)
    else other.push(item)
  }
  return {
    priority: sortInboxByWait(priority),
    other: sortInboxByWait(other),
    waiting,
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
