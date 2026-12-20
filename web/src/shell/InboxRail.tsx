import { useEffect, useRef, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { Maximize2, Minimize2, PinOff, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import {
  INBOX_RAIL_KEY,
  INBOX_RAIL_MAX_WIDTH,
  INBOX_RAIL_MIN_WIDTH,
  clampRailWidth,
  railRenderWidth,
  type RailPrefs,
} from '../lib/feedDock'
import type { SoftAlert } from '../types'
import type { HomeInboxData, HomeInboxSelection } from '../inbox/inboxUnifiedModel'
import { UnifiedInboxView, type InboxWidgetChoiceHandler } from '../inbox/UnifiedInboxView'

interface Props {
  /** Under 1600px the rail is a dismissible overlay rather than a docked column. */
  overlay?: boolean
  /** Overlay only: close on a pointer press outside the rail. */
  autoHide?: boolean
  prefs: RailPrefs
  /** Docked only: the header's expand toggle widened the rail, for this session. */
  expanded?: boolean
  /** Docked only: this viewport has room for the expanded rail beside the main view. Off hides the toggle. */
  expandable?: boolean
  data: HomeInboxData
  selected: HomeInboxSelection
  ask: ReactNode
  timeZone?: string
  refreshingBriefs?: ReadonlySet<string>
  briefRefreshErrors?: Record<string, string>
  repoHues?: Record<string, number>
  onSelect: (key: string) => void
  onBack: () => void
  onOpenSession: (targetName: string) => void
  onDetail: (issueId: string) => void
  onRefreshBrief?: (repo: string) => void
  /** Resolves a soft alert for good; offered on the alert receipt. */
  onResolveAlert?: (key: string) => Promise<boolean>
  /** Opens the alert's repo session with the alert as context. */
  onDiscussAlertAgy?: (alert: SoftAlert) => void
  /** Sends a choices-widget pick to the owning session as an ordinary user message. */
  onWidgetChoice?: InboxWidgetChoiceHandler
  onPrefsChange: (next: RailPrefs) => void
  /** Docked only: expand, or restore the docked width. Keeps the card mounted, so it prompts nothing. */
  onToggleExpanded?: () => void
  onClose: () => void
  onTogglePin: () => void
}

/**
 * The one right rail: the unified inbox list above its reading pane, 440-480px
 * wide, or ~720px while the header's expand toggle holds it open for the
 * session. Width lives under `amaryl.inbox.rail.v1`, separate from the Sessions
 * slots key. Docked at 1600px and above; a dismissible overlay below.
 *
 * Stacked, the list carries no Home title bar: the rail's own header and the view
 * beside it already have the Feed toggle, the bell and Settings. So the rail takes
 * none of the bar's props.
 */
export function InboxRail({
  overlay = false,
  autoHide = true,
  prefs,
  expanded = false,
  expandable = true,
  data,
  selected,
  ask,
  timeZone,
  refreshingBriefs,
  briefRefreshErrors,
  repoHues,
  onSelect,
  onBack,
  onOpenSession,
  onDetail,
  onRefreshBrief,
  onResolveAlert,
  onDiscussAlertAgy,
  onWidgetChoice,
  onPrefsChange,
  onToggleExpanded,
  onClose,
  onTogglePin,
}: Props) {
  const width = clampRailWidth(prefs.width)
  // An overlay has no docked width to grow, whatever the session state says; nor does a
  // docked rail on a viewport without room for the expanded width.
  const canExpand = !overlay && expandable
  const isExpanded = canExpand && expanded
  const renderWidth = railRenderWidth(prefs, isExpanded)
  const drag = useRef<{ x: number; width: number } | null>(null)
  const railRef = useRef<HTMLElement>(null)

  // Overlay only: a pointer press outside the rail closes it (unless the auto-hide pref is off).
  useEffect(() => {
    if (!overlay || !autoHide) return
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null
      if (!target || railRef.current?.contains(target)) return
      if (target instanceof Element && target.closest('dialog[open], [role="dialog"], [data-radix-popper-content-wrapper]')) return
      onClose()
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [overlay, autoHide, onClose])

  // The edge resizes the docked rail (440-480px). While expanded there is no docked
  // width to drag to, so it takes no drags; Esc or the toggle restores that width.
  const startResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (isExpanded) return
    drag.current = { x: e.clientX, width }
    e.currentTarget.setPointerCapture?.(e.pointerId)
  }
  const moveResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag.current) return
    const next = clampRailWidth(drag.current.width + (drag.current.x - e.clientX))
    if (next !== width) onPrefsChange({ ...prefs, width: next })
  }
  const endResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    drag.current = null
    e.currentTarget.releasePointerCapture?.(e.pointerId)
  }

  return (
    <aside
      ref={railRef}
      className={cn(
        'am-feed-rail am-inbox-rail relative flex h-full shrink-0 flex-col border-l border-border bg-card text-card-foreground',
        overlay && 'fixed inset-y-0 right-0 z-50 shadow-[var(--shadow-popover)]',
      )}
      style={{ width: overlay ? `min(${width}px, 100vw)` : renderWidth }}
      data-testid="inbox-rail"
      data-docked={overlay ? undefined : 'true'}
      data-overlay={overlay ? 'true' : undefined}
      data-expanded={isExpanded ? 'true' : undefined}
      data-rail-key={INBOX_RAIL_KEY}
      aria-label="Decisions and recent activity"
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize inbox rail"
        // While expanded there is no docked width to drag to: it takes no drags and says so.
        aria-disabled={isExpanded || undefined}
        title={isExpanded ? 'Restore rail width to resize (Esc)' : 'Resize rail'}
        data-testid="inbox-rail-width-resize"
        className={cn(
          'absolute inset-y-0 left-0 z-20 w-1.5 -translate-x-1/2 touch-none',
          'after:absolute after:inset-y-0 after:left-1/2 after:w-px after:bg-transparent hover:after:bg-input',
          !isExpanded && 'cursor-col-resize',
        )}
        onPointerDown={startResize}
        onPointerMove={moveResize}
        onPointerUp={endResize}
        onPointerCancel={endResize}
      />

      <header className="flex h-9 shrink-0 items-center justify-end gap-0.5 border-b border-border px-2.5">
        {!overlay && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-6 text-muted-foreground hover:text-foreground"
            title="Unpin the rail"
            aria-label="Unpin feedbar"
            onClick={onTogglePin}
          >
            <PinOff size={13} />
          </Button>
        )}
        {canExpand && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-6 text-muted-foreground hover:text-foreground"
            data-testid="inbox-rail-expand"
            title={isExpanded ? 'Restore rail width (Esc)' : 'Expand rail'}
            aria-label={isExpanded ? 'Restore rail width' : 'Expand rail'}
            aria-pressed={isExpanded}
            onClick={onToggleExpanded}
          >
            {isExpanded ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          </Button>
        )}
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-6 text-muted-foreground hover:text-foreground"
          title="Close (⌘I or Esc)"
          aria-label="Close feedbar"
          onClick={onClose}
        >
          <X size={13} />
        </Button>
      </header>

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <UnifiedInboxView
          layout="stacked"
          isNarrow={false}
          data={data}
          selected={selected}
          ask={ask}
          timeZone={timeZone}
          refreshingBriefs={refreshingBriefs}
          briefRefreshErrors={briefRefreshErrors}
          repoHues={repoHues}
          onSelect={onSelect}
          onBack={onBack}
          onOpenSession={onOpenSession}
          onDetail={onDetail}
          onRefreshBrief={onRefreshBrief}
          onResolveAlert={onResolveAlert}
          onDiscussAlertAgy={onDiscussAlertAgy}
          onWidgetChoice={onWidgetChoice}
        />
      </div>

      <span className="sr-only" data-testid="inbox-rail-bounds">
        {INBOX_RAIL_MIN_WIDTH}-{INBOX_RAIL_MAX_WIDTH}
      </span>
    </aside>
  )
}
