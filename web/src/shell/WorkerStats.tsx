/**
 * Worker stats for the sidebar: one compact line that expands to slots N/M,
 * lead capacity (coding, PRs in CI, deferred holds), running per repo, host /
 * CU telemetry. Every number is read from a payload Amaryl already serves
 * (`/api/usage`, `/api/board`, the worker rows); a stat with no source is
 * left out.
 */
import type { CSSProperties } from 'react'
import { cn } from '@/lib/utils'
import type { ActiveWorkersModel } from './activeWorkersModel'
import { RailSectionShell, useRailSection } from './ActiveWorkers'
import type { SidebarPoolMetrics } from './sidebarRailModel'
import { capacityLine, carriesCapacity, leadCapacity, leadCapacityRows } from '../views/leadCapacityModel'
import type { LeadRow } from '../types'

export interface WorkerStatsProps {
  model: ActiveWorkersModel
  pool: SidebarPoolMetrics
  /** Tall desktop sidebars open the stats by default; short ones stay one line until clicked. */
  tall: boolean
  /** Board lead lookup, for a repo row's display text only (`data-repo`, keys and titles stay on the repo). */
  leadRow?: (targetName: string) => LeadRow | undefined
  /**
   * The board's lead rows, for lead capacity: coding workers, PRs waiting on CI or the merge
   * queue, and deferred holds, shown beside the pool's slots. A board that carries no lead
   * counts (still loading, or from before the counts existed) shows none of these rows.
   */
  leads?: LeadRow[] | null
  onOpenUsage: () => void
}

/**
 * One stats row is a single flex line, like the SLOTS row: a label on the left (a fixed key, or the
 * repo dot + name taking the free width and truncating with an ellipsis) and a value on the right that
 * never shrinks, wraps or moves; its digits are tabular so the values line up down the column.
 */
const ROW = 'sb-stat-row flex h-5 min-w-0 shrink-0 items-center gap-1.5 overflow-hidden px-2 text-[10.5px] whitespace-nowrap text-muted-foreground'
const KEY = 'shrink-0 font-semibold tracking-wider uppercase'
const VALUE = 'shrink-0 font-mono tabular-nums text-foreground'
// The per-lead columns: one fixed width each, so the keys and the numbers share a grid and the
// last column ends where every other row's value does. Wide enough for a two-digit count.
const COL = 'w-7 shrink-0 text-right'
const COL_KEY = cn(COL, 'font-mono text-muted-foreground')
const COL_VALUE = cn(COL, 'font-mono tabular-nums text-foreground')

export function WorkerStats({ model, pool, tall, leadRow, leads, onOpenUsage }: WorkerStatsProps) {
  const capacity = leadCapacity(leads)
  // Only a board that carries the counts shows them: three zeros from a board without them would
  // read as "nothing is being worked on", which the board has not said.
  const hasCapacity = (leads ?? []).some(carriesCapacity)
  // A lead is named the way the repo rows below name it: the same display_name lookup, so one
  // lead never appears under two names in one section.
  const leadRows = hasCapacity
    ? leadCapacityRows(leads).map((r) => ({ ...r, label: leadRow?.(`${r.slug}:oc`)?.display_name?.trim() || r.label }))
    : []
  const hasAny = Boolean(model.slotsText) || hasCapacity || model.perRepo.length > 0 || Boolean(pool.host.available) || pool.colab.available
  const [open, toggle] = useRailSection('stats', tall)
  if (!hasAny) return null
  // The compact line fits 220px: slots (from /api/usage) and how many repos are running. The
  // per-repo counts and the lead capacity rows are one click away, and in the tooltip. The three
  // capacity counts are not squeezed in here: with slots they need ~400px, and a truncated
  // "4 coding ·" would show one count and hide two.
  const reposRunning = model.perRepo.length
  const capacityText = hasCapacity ? capacityLine(capacity) : ''
  const detail = [model.slotsText, capacityText, model.capacitySummaryText, ...model.perRepo.map((r) => `${r.repo} ${r.running}`)].filter(Boolean).join(' · ')
  const compact = [model.slotsText, reposRunning ? `${reposRunning} ${reposRunning === 1 ? 'repo' : 'repos'}` : ''].filter(Boolean).join(' · ') || 'Stats'
  const hostValue = pool.host.available
    ? [
        pool.host.label,
        pool.host.memoryPct !== null ? `RAM ${pool.host.memoryText}` : '',
        pool.host.cpuPct !== null ? `CPU ${pool.host.cpuText}` : '',
      ].filter(Boolean).join(' · ')
    : ''
  return (
    <RailSectionShell
      section="stats"
      open={open}
      onToggle={toggle}
      label="Worker stats"
      line={
        <>
          <span className={KEY}>Stats</span>
          <span className="min-w-0 flex-1 truncate text-[11px] font-normal tracking-normal text-muted-foreground" title={detail} data-testid="worker-stats-line">
            {compact}
          </span>
        </>
      }
      testid="worker-stats"
      className="border-y border-sidebar-border py-0"
    >
      {model.slotsText && (
        <div className={ROW} data-stat="slots-row" title={model.slotsTitle}>
          <span className={KEY}>Slots</span>
          <span className={cn(VALUE, 'ml-auto')} data-stat="slots">
            {model.slotsText}
          </span>
        </div>
      )}
      {model.capacityBreakdown.length > 0 && (
        <>
          <div className={ROW} data-stat="capacity-header" title={`Live slot disposition derived from runtime evidence: ${model.capacitySummaryText}`}>
            <span className={KEY}>Capacity</span>
            <span className={cn(VALUE, 'ml-auto')} data-stat-value="capacity-total">{model.running.length}</span>
          </div>
          {model.capacityBreakdown.map((c) => (
            <div className={ROW} key={c.state} data-stat={`capacity-${c.state}`} title={`${c.count} worker${c.count === 1 ? '' : 's'} ${c.label}`}>
              <span className={KEY}>{c.label}</span>
              <span className={cn(VALUE, 'ml-auto')} data-count={c.count}>{c.count}</span>
            </div>
          ))}
        </>
      )}
      {hasCapacity && (
        <>
          <div className={ROW} data-stat="lead-coding" title="Workers coding now: a live claim and no open pull request (from /api/board)">
            <span className={KEY}>Coding</span>
            <span className={cn(VALUE, 'ml-auto')} data-stat-value="lead-coding">{capacity.coding}</span>
          </div>
          <div className={ROW} data-stat="lead-pr-pending" title="Pull requests waiting on CI or the merge queue (from /api/board)">
            <span className={KEY}>In CI</span>
            <span className={cn(VALUE, 'ml-auto')} data-stat-value="lead-pr-pending">{capacity.prPending}</span>
          </div>
          <div className={ROW} data-stat="lead-deferred" title="Beads the leads have deferred. Deferred Beads take no slot (from /api/board)">
            <span className={KEY}>Deferred</span>
            <span className={cn(VALUE, 'ml-auto')} data-stat-value="lead-deferred">{capacity.deferredHolds}</span>
          </div>
          {leadRows.length > 0 && (
            <>
              {/* Column keys for the lead rows below, in the order of the three labelled rows above
                  (Coding · In CI · Deferred). Header and rows share COL, so every number sits under
                  its key, and the last column ends on the section's shared right edge. */}
              <div className={ROW} data-stat="lead-header" title="Per lead, in the order of the rows above: coding, in CI or merge queue, deferred">
                <span className={cn(KEY, 'min-w-0 flex-1 pl-2')}>Lead</span>
                <span className={COL_KEY} data-col="c">code</span>
                <span className={COL_KEY} data-col="pr">CI</span>
                <span className={COL_KEY} data-col="d">def</span>
              </div>
              {leadRows.map((r) => (
                <div
                  className={ROW}
                  key={r.slug}
                  data-stat="lead-row"
                  data-lead={r.slug}
                  title={`${r.label}: ${r.coding} coding · ${r.prPending} in CI or merge queue · ${r.deferredHolds} deferred`}
                >
                  <span className="min-w-0 flex-1 truncate pl-2">{r.label}</span>
                  <span className={COL_VALUE} data-count="c">{r.coding}</span>
                  <span className={COL_VALUE} data-count="pr">{r.prPending}</span>
                  <span className={COL_VALUE} data-count="d">{r.deferredHolds}</span>
                </div>
              ))}
            </>
          )}
        </>
      )}
      {model.perRepo.map((r) => (
        <div className={ROW} key={r.repo} data-stat="repo-count" data-repo={r.repo} title={`${r.running} running in ${r.repo}`}>
          <span className="sb-repo__swatch shrink-0" style={{ '--repo-h': Math.round(model.running.find((w) => w.repo === r.repo)?.repoHue ?? 260) } as CSSProperties} aria-hidden />
          <span className="min-w-0 flex-1 truncate">{leadRow?.(`${r.repo}:oc`)?.display_name?.trim() || r.repo}</span>
          <span className={VALUE} data-stat="repo-running">
            {r.running}
          </span>
        </div>
      ))}
      {pool.host.available && (pool.host.memoryPct !== null || pool.host.cpuPct !== null) && (
        <div className={ROW} title={hostValue}>
          <span className={KEY}>Host</span>
          <span className={cn(VALUE, 'ml-auto min-w-0 shrink truncate')} data-stat="host">
            {hostValue}
          </span>
        </div>
      )}
      {pool.colab.available && (
        <button
          type="button"
          className={cn(ROW, 'cursor-pointer border-0 bg-transparent text-left hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring')}
          title="Compute balance from /api/usage"
          onClick={onOpenUsage}
        >
          <span className={KEY}>CU</span>
          <span className={cn(VALUE, 'ml-auto min-w-0 truncate')} data-stat="cu">
            {pool.colab.cuText}
          </span>
        </button>
      )}
    </RailSectionShell>
  )
}
