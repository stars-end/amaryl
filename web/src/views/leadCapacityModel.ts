/**
 * Lead capacity: the three counts the Workspace pulse shows beside the pool's free slots.
 *
 * A lead row carries them separately, and they are never folded into one another:
 *   - `coding_workers`  workers with a live claim and no open PR: someone is coding now
 *   - `pr_pending`      in-progress Beads with an open PR: waiting on CI or the merge queue
 *   - `deferred_holds`  Beads the lead has deferred: parked, not a slot
 * Slots taken are the first two together; a hold is not a slot.
 *
 * Every number comes from a payload Amaryl serves (the board's lead rows, `/api/usage`
 * `compute.colab`). A count the payload did not carry reads as zero; a free-slot figure
 * the pool did not carry reads as null, so the line leaves it out instead of guessing.
 */
import type { LeadRow, UsageResponse } from '../types.ts'

export interface LeadCapacity {
  coding: number
  prPending: number
  deferredHolds: number
  /** Coding plus PR waits: the slots the leads have taken. Holds are excluded. */
  slotsTaken: number
}

/** A non-negative finite integer, else 0. `null` (a paused or coordinator lead) is 0. */
function count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  return Math.max(0, Math.trunc(value))
}

/** Total the three counts across every lead row. */
export function leadCapacity(leads: readonly LeadRow[] | null | undefined): LeadCapacity {
  let coding = 0
  let prPending = 0
  let deferredHolds = 0
  for (const l of leads ?? []) {
    coding += count(l?.coding_workers)
    prPending += count(l?.pr_pending)
    deferredHolds += count(l?.deferred_holds)
  }
  return { coding, prPending, deferredHolds, slotsTaken: coding + prPending }
}

/**
 * Live free slots on the worker pool: schedulable capacity minus the workers running on
 * it, from `/api/usage` `compute.colab`. Null when the pool is unavailable or carries no
 * capacity, so a caller never renders a made-up zero.
 */
export function poolFreeSlots(usage: UsageResponse | null | undefined): number | null {
  const colab = usage?.compute?.colab
  if (!colab?.available) return null
  if (typeof colab.remote_active_workers !== 'number' || !Number.isFinite(colab.remote_active_workers)) return null
  const capacity =
    typeof colab.remote_capacity === 'number' && colab.remote_capacity > 0
      ? colab.remote_capacity
      : typeof colab.max_capacity === 'number'
        ? colab.max_capacity
        : null
  if (capacity === null) return null
  return Math.max(0, capacity - colab.remote_active_workers)
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`
}

/**
 * The one-line capacity summary: `3 coding · 2 PRs in CI or merge queue · 1 deferred hold ·
 * 4 pool slots free`. Each count keeps its own label even at zero, so a founder can tell
 * "nothing is waiting" from "this number is missing". The free-slot label is left out only
 * when the pool carries no capacity.
 */
export function capacityLine(cap: LeadCapacity, freeSlots: number | null): string {
  const parts = [
    plural(cap.coding, 'coding', 'coding'),
    `${plural(cap.prPending, 'PR', 'PRs')} in CI or merge queue`,
    plural(cap.deferredHolds, 'deferred hold', 'deferred holds'),
  ]
  if (freeSlots !== null) parts.push(`${plural(freeSlots, 'pool slot', 'pool slots')} free`)
  return parts.join(' · ')
}
