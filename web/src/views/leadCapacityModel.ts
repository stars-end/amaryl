/**
 * Lead capacity: the three counts the sidebar's Worker stats shows beside the pool's
 * slots. A lead row carries them separately, and they are never folded into one another:
 *   - `coding_workers`  Beads with a live claim and no open PR: someone is coding now
 *   - `pr_pending`      in-progress Beads with an open PR: waiting on CI or the merge queue
 *   - `deferred_holds`  Beads the lead has deferred: parked, not a slot
 * Slots taken are the first two together; a hold is not a slot.
 *
 * Every number comes from the board's lead rows (`/api/board`). A count the payload did
 * not carry reads as zero, so a board from before the counts existed still renders.
 */
import type { LeadRow } from '../types.ts'

export interface LeadCapacity {
  coding: number
  prPending: number
  deferredHolds: number
  /** Coding plus PR waits: the slots the leads have taken. Holds are excluded. */
  slotsTaken: number
}

/** One lead's counts, for the per-lead rows under the totals. */
export interface LeadCapacityRow {
  /** The lead's slug: the stable key for a row. */
  slug: string
  /** Display-only name: a configured display_name, else the lead's own name, else its slug. */
  label: string
  coding: number
  prPending: number
  deferredHolds: number
}

/** A non-negative finite integer, else 0. `null` (a paused or coordinator lead) is 0. */
function count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  return Math.max(0, Math.trunc(value))
}

/** True for a lead that holds no slots: a coordinator, or a paused lead. */
function holdsNoCapacity(l: LeadRow): boolean {
  return String(l.role || '').trim().toLowerCase() === 'coordinator' || Boolean(l.paused)
}

/** True when the board carried any of the three counts for this lead. */
export function carriesCapacity(l: LeadRow | null | undefined): boolean {
  return Boolean(l) && ('coding_workers' in l! || 'pr_pending' in l! || 'deferred_holds' in l!)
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
 * One row per lead that holds work, in the order the board lists its leads, with the display
 * name the rest of the sidebar gives that lead. A lead with nothing coding, waiting or held
 * is left out: the rows are a breakdown of the totals, not a second lead list.
 */
export function leadCapacityRows(leads: readonly LeadRow[] | null | undefined): LeadCapacityRow[] {
  const rows: LeadCapacityRow[] = []
  for (const l of leads ?? []) {
    if (!l || holdsNoCapacity(l)) continue
    const row = {
      slug: l.slug,
      label: String(l.display_name || '').trim() || String(l.lead || '').trim() || l.slug,
      coding: count(l.coding_workers),
      prPending: count(l.pr_pending),
      deferredHolds: count(l.deferred_holds),
    }
    if (row.coding + row.prPending + row.deferredHolds === 0) continue
    rows.push(row)
  }
  return rows
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`
}

/**
 * The one-line capacity summary: `3 coding · 2 PRs in CI or merge queue · 1 deferred hold`.
 * Each count keeps its own label even at zero, so a founder can tell "nothing is waiting"
 * from "this number is missing".
 */
export function capacityLine(cap: LeadCapacity): string {
  return [plural(cap.coding, 'coding', 'coding'), `${plural(cap.prPending, 'PR', 'PRs')} in CI or merge queue`, plural(cap.deferredHolds, 'deferred hold', 'deferred holds')].join(' · ')
}
