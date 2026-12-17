/**
 * Active Workers: the sidebar's replacement for the leads tree.
 *
 *   repo     → the worker's repo hue dot (`--repo-h`, shared with the collapsed rail)
 *   harness  → a text pill (agy / OC / CF / model), never a colour
 *   attention→ amber only for needs-you; failed is a muted risk tone
 *
 * Clicking a worker opens it through the same reducer as every other sidebar
 * open: focus when already on screen, else the first empty visible slot, else
 * the active column (Cmd+[ undoes the replace). The slot badge comes from the
 * reducer's own view of the layout, so it can never disagree with a click.
 */
import type { CSSProperties } from 'react'
import { Badge } from '@/components/ui/badge'
import { cn } from '@/lib/utils'
import type { ActiveWorkerRow } from './activeWorkersModel'
import type { Panes } from '../sessions/usePanes'
import type { PaneSide } from '../sessions/model'

export interface ActiveWorkersProps {
  running: ActiveWorkerRow[]
  needsYouCount: number
  panes: Panes
  onOpenSession: (name: string, side: PaneSide, label?: string, url?: string | null) => void
}

const SECTION_TITLE = 'flex h-6 shrink-0 items-center gap-1.5 px-2 text-[10.5px] font-semibold tracking-wider text-muted-foreground uppercase'

function WorkerRow({
  row,
  slot,
  onScreen,
  active,
  recent,
  onOpen,
}: {
  row: ActiveWorkerRow
  /** 0-based slot index the worker sits in, or -1. */
  slot: number
  onScreen: boolean
  active: boolean
  recent?: boolean
  onOpen: (side: PaneSide) => void
}) {
  const needsYou = row.needsYou
  const failed = row.state === 'failed'
  return (
    <button
      type="button"
      className={cn(
        'sb-worker group flex w-full cursor-pointer items-center gap-1.5 rounded-md border-0 px-1.5 py-1 text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
        slot >= 0 ? 'bg-sidebar-accent text-sidebar-accent-foreground' : 'text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground',
        active && 'sb-row--active',
        needsYou && 'sb-row--needs-you',
        !needsYou && failed && 'sb-worker--failed',
        recent && 'sb-worker--recent',
      )}
      data-worker-row={recent ? `${row.key}:recent` : row.key}
      data-worker-state={row.state}
      data-needs-you={needsYou || undefined}
      data-open={slot >= 0 || undefined}
      data-active={active || undefined}
      style={{ '--repo-h': Math.round(row.repoHue) } as CSSProperties}
      title={[
        row.label,
        row.repo,
        row.model,
        row.host,
        needsYou ? `needs ${row.note}` : '',
        row.elapsed ? `running ${row.elapsed}` : '',
        slot >= 0 ? (onScreen ? `in slot ${slot + 1}` : `in hidden slot ${slot + 1}`) : 'click to open',
      ]
        .filter(Boolean)
        .join(' · ')}
      onClick={(e) => onOpen(e.shiftKey ? 'right' : 'left')}
    >
      <span className={cn('sb-repo__swatch shrink-0', needsYou && 'sb-worker__dot--needs-you')} data-worker-dot aria-hidden />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-center gap-1">
          {/* One line: the bead id and the task title truncate together with an ellipsis before the pill. */}
          <span className="sb-worker__title min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap text-[12px] font-medium text-inherit" data-worker-label>
            {/* Bead id, then the task title when the board knows one (else the label already is the id). */}
            {row.bead && <span className="sb-worker__bead mr-1 font-mono text-[10.5px] text-muted-foreground">{row.bead}</span>}
            {row.label !== row.bead && <span>{row.label}</span>}
          </span>
          <span className="sb-worker__pill shrink-0 rounded-sm border border-border bg-muted px-1 font-mono text-[9.5px] leading-4 text-muted-foreground" data-worker-pill>
            {row.pill}
          </span>
        </span>
        <span className="flex min-w-0 items-center gap-1 text-[10.5px] text-muted-foreground">
          <span className="min-w-0 truncate" data-worker-host>
            {row.host}
          </span>
          {row.host && row.elapsed && (
            <span className="shrink-0" aria-hidden>
              ·
            </span>
          )}
          <span className="shrink-0 font-mono tabular-nums" data-worker-elapsed>
            {row.elapsed}
          </span>
          {row.note && (
            <Badge variant={needsYou ? 'attn' : 'risk'} className="ml-auto h-3.5 shrink-0 px-1 py-0 text-[9.5px]">
              {row.note}
            </Badge>
          )}
        </span>
      </span>
      {slot >= 0 && (
        <span
          className={cn('sb-slot-badge shrink-0 font-mono text-[10px] tabular-nums', onScreen ? 'sb-slot-badge--solid' : 'sb-slot-badge--dotted')}
          data-testid="slot-badge"
          data-slot={slot}
          data-on-screen={onScreen || undefined}
          aria-label={onScreen ? `In slot ${slot + 1}` : `In hidden slot ${slot + 1}`}
        >
          {slot + 1}
        </span>
      )}
    </button>
  )
}

export function ActiveWorkers({ running, needsYouCount, panes, onOpenSession }: ActiveWorkersProps) {
  const open = (row: ActiveWorkerRow) => (side: PaneSide) =>
    onOpenSession(row.key, side, row.label, row.url)

  return (
    <section className="sb-workers flex min-w-0 flex-col gap-0.5" data-testid="active-workers" aria-label="Active workers">
      <h3 className={SECTION_TITLE}>
        <span>Active Workers</span>
        {running.length > 0 && (
          <span className="ml-auto font-mono text-[10px] font-normal tracking-normal tabular-nums" data-testid="active-workers-count">
            {running.length}
          </span>
        )}
        {needsYouCount > 0 && (
          <Badge variant="attn" className="h-4 px-1.5 text-[10px]" data-needs-you>
            {needsYouCount}
          </Badge>
        )}
      </h3>
      {running.length === 0 ? (
        <p className="px-2 py-1 text-xs text-muted-foreground">No workers running</p>
      ) : (
        running.map((row) => {
          const slot = panes.slots.findIndex((s) => s.targetName === row.key)
          return (
            <WorkerRow
              key={row.key}
              row={row}
              slot={slot}
              onScreen={slot >= 0 && panes.onScreenSlot(slot)}
              active={slot >= 0 && panes.activeSlot === slot}
              onOpen={open(row)}
            />
          )
        })
      )}
    </section>
  )
}

/** Recent (finished / failed) workers, most recent first. Rendered under the stats. */
export function RecentWorkers({
  recent,
  panes,
  onOpenSession,
}: {
  recent: ActiveWorkerRow[]
  panes: Panes
  onOpenSession: (name: string, side: PaneSide, label?: string, url?: string | null) => void
}) {
  if (recent.length === 0) return null
  return (
    <div className="sb-workers flex min-w-0 flex-col gap-0.5" data-testid="recent-workers" aria-label="Recent workers">
      <h3 className={SECTION_TITLE}>Recent</h3>
      {recent.map((row) => {
        const slot = panes.slots.findIndex((s) => s.targetName === row.key)
        return (
          <WorkerRow
            key={row.key}
            row={row}
            slot={slot}
            onScreen={slot >= 0 && panes.onScreenSlot(slot)}
            active={slot >= 0 && panes.activeSlot === slot}
            recent
            onOpen={(side) => onOpenSession(row.key, side, row.label, row.url)}
          />
        )
      })}
    </div>
  )
}
