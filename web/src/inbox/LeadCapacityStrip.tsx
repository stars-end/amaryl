/**
 * Lead capacity: one compact strip under the Home title bar, four labelled counts side by
 * side and never folded into one another:
 *
 *   coding   workers with a live claim and no open PR
 *   in CI    in-progress Beads whose PR is waiting on CI or the merge queue
 *   deferred Beads the leads have parked (a hold is not a slot)
 *   free     live free slots on the worker pool
 *
 * Every number is read from a payload Amaryl serves (the board's lead rows, `/api/usage`
 * `compute.colab`). The free count is omitted when the pool carries no capacity, rather
 * than shown as a made-up zero.
 */
import { capacityLine, leadCapacity, poolFreeSlots, type LeadCapacity } from '@/views/leadCapacityModel'
import type { LeadRow, UsageResponse } from '@/types'

export interface LeadCapacityStripProps {
  leads: LeadRow[] | undefined
  usage: UsageResponse | null
}

type Count = { key: string; label: string; value: number; title: string }

/** The four counts, in reading order; `free` is last and may be absent. */
export function capacityCounts(leads: LeadRow[] | undefined, usage: UsageResponse | null): Count[] {
  const cap: LeadCapacity = leadCapacity(leads)
  const free = poolFreeSlots(usage)
  const out: Count[] = [
    { key: 'coding', label: 'Coding', value: cap.coding, title: 'Workers coding now: a live claim and no open pull request' },
    { key: 'pr-pending', label: 'In CI', value: cap.prPending, title: 'Pull requests waiting on CI or the merge queue' },
    { key: 'deferred', label: 'Deferred', value: cap.deferredHolds, title: 'Beads the leads have deferred. A hold is parked, not a slot' },
  ]
  if (free !== null) out.push({ key: 'free', label: 'Free', value: free, title: 'Free slots on the worker pool right now' })
  return out
}

const CELL = 'flex min-w-0 flex-col gap-0.5'
const LABEL = 'shrink-0 text-[10.5px] font-semibold tracking-wider uppercase text-muted-foreground'
const VALUE = 'font-mono text-sm font-semibold leading-none tabular-nums text-foreground'

export function LeadCapacityStrip({ leads, usage }: LeadCapacityStripProps) {
  const counts = capacityCounts(leads, usage)
  if (counts.length === 0) return null
  const line = capacityLine(leadCapacity(leads), poolFreeSlots(usage))
  return (
    <div
      className="flex items-stretch gap-4 overflow-x-auto border-b border-border px-2 py-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      role="group"
      aria-label="Lead capacity"
      data-testid="lead-capacity"
      data-line={line}
    >
      {counts.map((c) => (
        <div key={c.key} className={CELL} data-count={c.key} data-zero={c.value === 0 ? 'true' : undefined} title={c.title}>
          <span className={LABEL}>{c.label}</span>
          <span className={VALUE} data-count-value={c.key}>
            {c.value}
          </span>
        </div>
      ))}
    </div>
  )
}
