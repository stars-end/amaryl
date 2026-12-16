/**
 * Attention ranking and hysteresis for auto-managed session slots.
 *
 * Pure: no React, no DOM, no clock of its own (`now` is always injected). The
 * hook in usePanes.ts feeds these functions; unit tests exercise them directly.
 *
 * Tiers, most urgent first:
 *   0  needs founder   (needs_attention is set on the target or one of its workers)
 *   1  error / stalled (state is `error`, or `working` with no update for STALL_MS)
 *   2  finished unread (idle and the last turn is flagged unread)
 *   3  streaming       (working and updated within STREAM_MS)
 *   4  idle
 *
 * Hysteresis: a candidate only displaces the slot it outranks once it has
 * outranked it for HOLD_MS, and a slot that was swapped out cannot come back
 * (or be swapped again) for COOLDOWN_MS.
 */

export const HOLD_MS = 45_000
export const COOLDOWN_MS = 120_000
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

export interface SlotAttention {
  index: number
  candidate: AttentionCandidate
}

export interface HysteresisState {
  /** targetName -> the ms it first outranked the slot it wants to displace. */
  since: Record<string, number>
  /** targetName -> the ms it was last swapped out of an auto slot. */
  swappedOut: Record<string, number>
}

export const emptyHysteresis = (): HysteresisState => ({ since: {}, swappedOut: {} })

/** One auto slot that the ranker may refill, plus the locks that stop it. */
export interface AutoSlot {
  index: number
  /** The session currently in the slot. */
  current: string
  /** A pinned slot never swaps. */
  pinned: boolean
  /** The focused or scrolled pane stays put. */
  locked: boolean
}

export interface SwapDecision {
  swaps: Array<{ index: number; targetName: string }>
  state: HysteresisState
}

/**
 * Decide which auto slots should change. A slot swaps only when:
 *  - it is not pinned, focused, or scrolled (locked), and
 *  - its occupant is not the best available candidate, and
 *  - the challenger has outranked the occupant for HOLD_MS, and
 *  - the occupant has not been swapped out within COOLDOWN_MS.
 */
export function decideSwaps(args: {
  slots: readonly AutoSlot[]
  candidates: readonly AttentionCandidate[]
  state: HysteresisState
  now: number
  holdMs?: number
  cooldownMs?: number
}): SwapDecision {
  const holdMs = args.holdMs ?? HOLD_MS
  const cooldownMs = args.cooldownMs ?? COOLDOWN_MS
  const state: HysteresisState = { since: { ...args.state.since }, swappedOut: { ...args.state.swappedOut } }
  const ranked = rankByAttention(args.candidates, args.now)
  const rankOf = new Map(ranked.map((r, i) => [r.targetName, i]))
  const placed = new Set(args.slots.map((s) => s.current).filter(Boolean))
  const free = ranked.filter((r) => r.targetName && !placed.has(r.targetName)).map((r) => r.targetName)
  const swaps: SwapDecision['swaps'] = []
  const used = new Set<string>()
  const touched = new Set<string>()
  const t = (targetName: string): number => rankOf.get(targetName) ?? Number.MAX_SAFE_INTEGER

  for (const slot of args.slots) {
    if (slot.pinned || slot.locked) continue
    // The best candidate not already on screen: if it outranks this slot's occupant, consider a swap.
    const challenger = free.find((name) => !used.has(name))
    if (!challenger) continue
    if (t(challenger) >= t(slot.current)) {
      delete state.since[`${challenger}>${slot.index}`]
      continue
    }
    const key = `${challenger}>${slot.index}`
    touched.add(key)
    const since = state.since[key]
    if (since == null) {
      state.since[key] = args.now
      continue
    }
    if (args.now - since < holdMs) continue
    const out = state.swappedOut[slot.current]
    if (out != null && slot.current && args.now - out < cooldownMs) continue
    swaps.push({ index: slot.index, targetName: challenger })
    used.add(challenger)
    state.swappedOut[slot.current] = args.now
    delete state.since[key]
  }
  // Timers for challengers that no longer contend for a slot are forgotten.
  for (const key of Object.keys(state.since)) if (!touched.has(key)) delete state.since[key]
  return { swaps, state }
}
