/**
 * Worker stats for the sidebar: slots N/M, running per repo, host / CU
 * telemetry. Every number is read from a payload Amaryl already serves
 * (`/api/usage`, the worker rows); a stat with no source is left out.
 */
import type { CSSProperties } from 'react'
import { cn } from '@/lib/utils'
import type { ActiveWorkersModel } from './activeWorkersModel'
import type { SidebarPoolMetrics } from './sidebarRailModel'

export interface WorkerStatsProps {
  model: ActiveWorkersModel
  pool: SidebarPoolMetrics
  tall: boolean
  onOpenUsage: () => void
}

/**
 * One stats row is a single flex line, like the SLOTS row: a label on the left (a fixed key, or the
 * repo dot + name taking the free width and truncating with an ellipsis) and a value on the right that
 * never shrinks, wraps or moves; its digits are tabular so the values line up down the column.
 */
const ROW = 'flex h-5 min-w-0 shrink-0 items-center gap-1.5 overflow-hidden px-2 text-[10.5px] whitespace-nowrap text-muted-foreground'
const KEY = 'shrink-0 font-semibold tracking-wider uppercase'
const VALUE = 'shrink-0 font-mono tabular-nums text-foreground'

export function WorkerStats({ model, pool, tall, onOpenUsage }: WorkerStatsProps) {
  const hasAny = Boolean(model.slotsText) || model.perRepo.length > 0 || Boolean(pool.host.available) || pool.colab.available
  if (!hasAny) return null
  return (
    <section className={cn('sb-workerstats flex min-w-0 flex-col gap-0 border-y border-sidebar-border py-1.5', tall && 'pb-2')} data-testid="worker-stats" aria-label="Worker stats">
      <h3 className="flex h-5 shrink-0 items-center px-2 text-[10.5px] font-semibold tracking-wider text-muted-foreground uppercase">Workers</h3>
      {model.slotsText && (
        <div className={ROW} data-stat="slots-row" title="Remote worker slots in use (from /api/usage)">
          <span className={KEY}>Slots</span>
          <span className={cn(VALUE, 'ml-auto')} data-stat="slots">
            {model.slotsText}
          </span>
        </div>
      )}
      {model.perRepo.map((r) => (
        <div className={ROW} key={r.repo} data-stat="repo-count" data-repo={r.repo} title={`${r.running} running in ${r.repo}`}>
          <span className="sb-repo__swatch shrink-0" style={{ '--repo-h': Math.round(model.running.find((w) => w.repo === r.repo)?.repoHue ?? 260) } as CSSProperties} aria-hidden />
          <span className="min-w-0 flex-1 truncate">{r.repo}</span>
          <span className={VALUE} data-stat="repo-running">
            {r.running}
          </span>
        </div>
      ))}
      {tall && pool.host.available && (pool.host.memoryPct !== null || pool.host.cpuPct !== null) && (
        <div className={ROW} title={pool.host.label}>
          <span className={KEY}>Host</span>
          <span className={cn(VALUE, 'ml-auto min-w-0 truncate')} data-stat="host">
            {pool.host.label}
            {pool.host.memoryPct !== null ? ` · RAM ${pool.host.memoryText}` : ''}
            {pool.host.cpuPct !== null ? ` · CPU ${pool.host.cpuText}` : ''}
          </span>
        </div>
      )}
      {tall && pool.colab.available && (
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
    </section>
  )
}
