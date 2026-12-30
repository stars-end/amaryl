/**
 * Active Workers: the sidebar's worker list, exception-first.
 *
 * Collapsed (the default) it is one summary line, `10 workers · all healthy` or
 * `10 workers · 2 need attention`, plus a row only for each worker that needs
 * the founder or has stalled. Healthy workers stay hidden until the line is
 * clicked; that choice is remembered per device.
 *
 *   repo     → the worker's repo hue dot (`--repo-h`, shared with the collapsed rail)
 *   harness  → a text pill (agy / OC / CF / model), never a colour
 *   attention→ amber only for needs-you; failed is a muted risk tone
 *
 * Clicking a worker opens it through the same reducer as every other sidebar
 * open: focus when already on screen, else the first empty visible slot, else
 * the active column (Cmd+[ undoes the replace). The slot badge comes from the
 * reducer's own view of the layout, so it can never disagree with a click.
 *
 * With no worker on the books the section shows one empty-state line and
 * nothing else in the rail repeats it.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type CSSProperties, type ReactNode } from 'react'
import { Badge } from '@/components/ui/badge'
import { cn } from '@/lib/utils'
import type { ActiveWorkerRow } from './activeWorkersModel'
import { HoverPreviewRow } from './HoverPreviewCard'
import { hasPreview, type HoverPreview } from './hoverPreviewModel'
import type { Panes } from '../sessions/usePanes'
import type { PaneSide } from '../sessions/model'
import { RAIL_PREFS_EVENT, loadRailPrefs, railPref, saveRailPrefs, type RailPrefs, type RailSection } from './sidebarRailModel.ts'

/** The rail's fold choices: one reader, one toggle, shared by every section of one sidebar. */
interface RailPrefsValue {
  prefs: RailPrefs
  toggle: (section: RailSection, open: boolean) => void
}
const RailPrefsContext = createContext<RailPrefsValue>({ prefs: {}, toggle: () => {} })

function readPrefs(): RailPrefs {
  return loadRailPrefs()
}

/** The fold choices of one sidebar, remembered per device (localStorage) and synced across tabs. */
export function useRailPrefs(): [RailPrefs, (section: RailSection, open: boolean) => void] {
  const [prefs, setPrefs] = useState<RailPrefs>(readPrefs)
  useEffect(() => {
    const sync = () => setPrefs(readPrefs())
    window.addEventListener('storage', sync)
    window.addEventListener(RAIL_PREFS_EVENT, sync)
    return () => {
      window.removeEventListener('storage', sync)
      window.removeEventListener(RAIL_PREFS_EVENT, sync)
    }
  }, [])
  const toggle = useCallback((section: RailSection, open: boolean) => {
    setPrefs((prev) => {
      const next = { ...prev, [section]: open }
      saveRailPrefs(next)
      return next
    })
  }, [])
  return [prefs, toggle]
}

/** Mount inside the component that called `useRailPrefs`, so the sections below read the same choices. */
export function RailPrefsProvider({ prefs, toggle, children }: { prefs: RailPrefs; toggle: (section: RailSection, open: boolean) => void; children: ReactNode }) {
  const value = useMemo(() => ({ prefs, toggle }), [prefs, toggle])
  return <RailPrefsContext.Provider value={value}>{children}</RailPrefsContext.Provider>
}

/** One section's open state and its toggle: remembered per device, `fallback` until the founder chooses. */
export function useRailSection(section: RailSection, fallback: boolean): [boolean, () => void] {
  const { prefs, toggle } = useContext(RailPrefsContext)
  const open = railPref(prefs, section, fallback)
  return [open, () => toggle(section, !open)]
}

/** A section heading that folds its body; `aria-expanded` names the state, `data-open` carries it to CSS and tests. */
export function RailSectionShell({
  section,
  open,
  onToggle,
  label,
  line,
  testid,
  className,
  collapsedBody,
  children,
}: {
  section: RailSection
  open: boolean
  onToggle: () => void
  /** Accessible name of the toggle. */
  label: string
  /** The compact line: always shown; clicking it toggles the body. */
  line: ReactNode
  testid: string
  className?: string
  /** Shown instead of `children` while folded (the exception rows of Active Workers); default nothing. */
  collapsedBody?: ReactNode
  children: ReactNode
}) {
  return (
    <section className={cn('sb-section flex min-w-0 flex-col gap-0.5', className)} data-testid={testid} data-section={section} data-open={open ? 'true' : 'false'} aria-label={label}>
      <button
        type="button"
        className="sb-section__line flex min-h-7 w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md border-0 bg-transparent px-2 text-left transition-colors hover:bg-sidebar-accent/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring max-sm:min-h-10"
        onClick={onToggle}
        aria-expanded={open}
        aria-label={label}
        data-testid={section === 'workers' ? 'worker-summary' : 'section-toggle'}
      >
        <span className="chevron text-muted-foreground" aria-hidden />
        {line}
      </button>
      {open ? children : collapsedBody}
    </section>
  )
}

/** What the hover card says about a worker row; null when hover cards are off or there is nothing to say. */
export type HoverSource = (row: ActiveWorkerRow) => HoverPreview | null

function WorkerRow({
  row,
  slot,
  onScreen,
  active,
  recent,
  onOpen,
  hover,
}: {
  row: ActiveWorkerRow
  /** 0-based slot index the worker sits in, or -1. */
  slot: number
  onScreen: boolean
  active: boolean
  recent?: boolean
  onOpen: (side: PaneSide) => void
  /** The row's hover preview (desktop); null leaves the row untouched. */
  hover?: HoverSource
}) {
  const needsYou = row.needsYou
  const failed = row.state === 'failed'
  const rowNode = (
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
      data-worker-capacity={row.capacityState}
      data-needs-you={needsYou || undefined}
      data-attention={row.needsAttention || undefined}
      data-open={slot >= 0 || undefined}
      data-active={active || undefined}
      style={{ '--repo-h': Math.round(row.repoHue) } as CSSProperties}
      title={[
        row.label,
        row.repo,
        row.model,
        row.host,
        `capacity ${row.capacityLabel}`,
        needsYou ? `needs ${row.note}` : row.needsAttention ? row.note : '',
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
          <span className="min-w-0 truncate" data-worker-capacity-label>
            {row.capacityLabel}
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
  const preview = hover?.(row) ?? null
  if (!preview || !hasPreview(preview)) return rowNode
  return (
    <HoverPreviewRow
      rowKey={`${row.key}${recent ? ':recent' : ''}`}
      preview={preview}
      title={rowNode.props.title}
    >
      {rowNode}
    </HoverPreviewRow>
  )
}

export interface ActiveWorkersProps {
  running: ActiveWorkerRow[]
  /** The rows listed while collapsed: needs-you, stalled, stuck. */
  attention: ActiveWorkerRow[]
  summaryText: string
  /** Configured pool hosts that did not answer; they replace the healthy claim with a warning. */
  unreachableHosts?: string[]
  panes: Panes
  onOpenSession: (name: string, side: PaneSide, label?: string, url?: string | null) => void
  onOpenFleet: () => void
  /** The hover preview of each worker row (desktop side rail only); omit to leave rows untouched. */
  hover?: HoverSource
  /**
   * The rail's one empty-state line, shown when no worker is on the books. The sidebar knows whether the
   * session inventory is still loading or unreachable, so it names the line; this section owns drawing
   * it (collapsed or expanded) and nothing else may print a second one. Empty when a banner above
   * already explains the state (OpenCode down): then the rail prints nothing for it.
   */
  emptyText?: string
}

export function ActiveWorkers({ running, attention, summaryText, unreachableHosts = [], panes, onOpenSession, onOpenFleet, emptyText = '', hover }: ActiveWorkersProps) {
  const [expanded, toggle] = useRailSection('workers', false)
  const open = (row: ActiveWorkerRow) => (side: PaneSide) =>
    onOpenSession(row.key, side, row.label, row.url)
  const healthy = attention.length === 0 && unreachableHosts.length === 0
  const empty = running.length === 0 && emptyText ? <p className="px-2 py-1 text-xs text-muted-foreground">{emptyText}</p> : null
  const rows = (list: ActiveWorkerRow[], withFleetLink = false) => (
    <>
      {list.map((row) => {
        const slot = panes.slots.findIndex((s) => s.targetName === row.key)
        return <WorkerRow key={row.key} row={row} slot={slot} onScreen={slot >= 0 && panes.onScreenSlot(slot)} active={slot >= 0 && panes.activeSlot === slot} onOpen={open(row)} hover={hover} />
      })}
      {withFleetLink && (
        <button
          type="button"
          className="mt-0.5 flex h-6 w-full cursor-pointer items-center rounded-sm border-0 bg-transparent px-2 font-mono text-[10px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          onClick={onOpenFleet}
          data-testid="view-in-fleet"
        >
          View in Fleet →
        </button>
      )}
    </>
  )

  return (
    <RailSectionShell
      section="workers"
      open={expanded}
      onToggle={toggle}
      label={`Active Workers: ${summaryText}. ${expanded ? 'Show only workers that need attention' : 'Show all workers'}`}
      line={
        <>
          {/* The count is the heading: `Workers · 6 workers · 2 need attention` would not fit one line. */}
          <span
            className="min-w-0 flex-1 truncate text-[11.5px] font-medium text-foreground"
            title={`Active Workers: ${summaryText}`}
            data-testid="active-workers-summary"
            data-unreachable={unreachableHosts.length ? unreachableHosts.join(',') : undefined}
          >
            {summaryText}
          </span>
          {healthy ? (
            <span className="sb-live-dot shrink-0" title="All healthy" data-healthy-dot />
          ) : attention.length > 0 ? (
            <span className="sb-count--needs-you shrink-0 rounded-sm px-1 font-mono text-[10px] font-semibold leading-4 tabular-nums" data-needs-you>
              {attention.length}
            </span>
          ) : (
            <span
              className="sb-live-dot sb-live-dot--warn shrink-0"
              data-unreachable={unreachableHosts.join(',')}
              title={`Unreachable pool host${unreachableHosts.length === 1 ? '' : 's'}: ${unreachableHosts.join(', ')}`}
            />
          )}
        </>
      }
      testid="active-workers"
      collapsedBody={empty ?? rows(attention)}
    >
      {empty ?? rows(running, true)}
    </RailSectionShell>
  )
}

/** Recent (finished) workers, most recent first, folded behind its heading; at most the rail's cap. */
export function RecentWorkers({
  recent,
  panes,
  onOpenSession,
  hover,
}: {
  recent: ActiveWorkerRow[]
  panes: Panes
  onOpenSession: (name: string, side: PaneSide, label?: string, url?: string | null) => void
  /** The hover preview of each row (desktop side rail only); omit to leave rows untouched. */
  hover?: HoverSource
}) {
  const [open, toggle] = useRailSection('recent', false)
  if (recent.length === 0) return null
  return (
    <RailSectionShell
      section="recent"
      open={open}
      onToggle={toggle}
      label="Recent workers"
      line={<span className="font-semibold tracking-wider uppercase">Recent</span>}
      testid="recent-workers"
    >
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
            hover={hover}
          />
        )
      })}
    </RailSectionShell>
  )
}
