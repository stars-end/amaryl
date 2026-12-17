/**
 * Attention ranking for seeding the four-slot layout.
 *
 * Pure: no React, no DOM, no clock of its own (`now` is always injected). The
 * hook in usePanes.ts feeds this function; unit tests exercise it directly.
 * Slots are never swapped automatically: the ranker only decides which
 * sessions fill slots 2 and 3 the first time the four-slot layout opens.
 *
 * Tiers, most urgent first:
 *   0  needs founder   (needs_attention is set on the target or one of its workers)
 *   1  error / stalled (state is `error`, or `working` with no update for STALL_MS)
 *   2  finished unread (idle and the last turn is flagged unread)
 *   3  streaming       (working and updated within STREAM_MS)
 *   4  idle
 */

export const STALL_MS = 10 * 60_000
export const STREAM_MS = 5 * 60_000

export type AttentionTier = 0 | 1 | 2 | 3 | 4

/** What the ranker needs to know about one candidate session. */
export interface AttentionCandidate {
  targetName: string
  state?: string
  /** ISO timestamp of the last activity. */
  updatedAt?: string | null
  needsAttention?: string | null
  /** True when the newest finished turn has not been seen by the founder. */
  unread?: boolean
}

export interface RankedCandidate {
  targetName: string
  tier: AttentionTier
  /** Descending sort key within a tier: the most recent activity first. */
  recency: number
}

const ts = (v: string | null | undefined): number => {
  if (!v) return 0
  const n = Date.parse(v)
  return Number.isFinite(n) ? n : 0
}

export function attentionTier(c: AttentionCandidate, now: number): AttentionTier {
  if (c.needsAttention) return 0
  const age = now - ts(c.updatedAt)
  if (c.state === 'error') return 1
  if (c.state === 'working' && c.updatedAt && age > STALL_MS) return 1
  if (c.unread && c.state !== 'working') return 2
  if (c.state === 'working' && (!c.updatedAt || age <= STREAM_MS)) return 3
  return 4
}

/** Rank candidates by tier then recency. Stable for equal keys (input order wins). */
export function rankByAttention(candidates: readonly AttentionCandidate[], now: number): RankedCandidate[] {
  return candidates
    .map((c) => ({ targetName: c.targetName, tier: attentionTier(c, now), recency: ts(c.updatedAt) }))
    .sort((a, b) => a.tier - b.tier || b.recency - a.recency)
}
