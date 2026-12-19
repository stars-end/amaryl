import { useEffect, useRef, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { Panel, PanelGroup, PanelResizeHandle } from 'react-resizable-panels'
import { PinOff, X } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import {
  INBOX_RAIL_KEY,
  INBOX_RAIL_MAX_WIDTH,
  INBOX_RAIL_MIN_WIDTH,
  clampRailSplit,
  clampRailWidth,
  type RailPrefs,
  type RailTab,
} from '../lib/feedDock'
import type { LeadRow, ProductScope, QueueItem } from '../types'
import { InboxList } from '../views/NeedsView'

interface Props {
  /** Under 1600px the rail is a dismissible overlay rather than a docked column. */
  overlay?: boolean
  /** Overlay only: close on a pointer press outside the rail. */
  autoHide?: boolean
  prefs: RailPrefs
  tab: RailTab
  needs: QueueItem[]
  waiting: QueueItem[]
  products?: ProductScope[]
  leads?: LeadRow[]
  selectedId: string | null
  onSelect: (id: string) => void
  onDiscussAgy?: (item: QueueItem) => void
  ask: ReactNode
  feed: ReactNode
  onPrefsChange: (next: RailPrefs) => void
  onClose: () => void
  onTogglePin: () => void
}

/**
 * The one ultrawide right rail: Inbox | Feed tabs, 440-480px wide, with the Inbox
 * tab split vertically into the bucket list and the decision card. Width, tab and
 * split live under `amaryl.inbox.rail.v1`, separate from the Sessions slots key.
 */
export function InboxRail({
  overlay = false,
  autoHide = true,
  prefs,
  tab,
  needs,
  waiting,
  products = [],
  leads = [],
  selectedId,
  onSelect,
  onDiscussAgy,
  ask,
  feed,
  onPrefsChange,
  onClose,
  onTogglePin,
}: Props) {
  const width = clampRailWidth(prefs.width)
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

  const startResize = (e: ReactPointerEvent<HTMLDivElement>) => {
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

  const selectTab = (next: RailTab) => {
    if (next === tab && prefs.tab === next) return
    onPrefsChange({ ...prefs, tab: next })
  }

  return (
    <aside
      ref={railRef}
      className={cn(
        'am-feed-rail am-inbox-rail relative flex h-full shrink-0 flex-col border-l border-border bg-card text-card-foreground',
        overlay && 'fixed inset-y-0 right-0 z-50 shadow-[var(--shadow-popover)]',
      )}
      style={{ width: overlay ? `min(${width}px, 100vw)` : width }}
      data-testid="inbox-rail"
      data-docked={overlay ? undefined : 'true'}
      data-overlay={overlay ? 'true' : undefined}
      data-rail-key={INBOX_RAIL_KEY}
      data-tab={tab}
      aria-label="Decisions and recent activity"
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize inbox rail"
        title="Resize rail"
        data-testid="inbox-rail-width-resize"
        className={cn(
          'absolute inset-y-0 left-0 z-20 w-1.5 -translate-x-1/2 cursor-col-resize touch-none',
          'after:absolute after:inset-y-0 after:left-1/2 after:w-px after:bg-transparent hover:after:bg-input',
        )}
        onPointerDown={startResize}
        onPointerMove={moveResize}
        onPointerUp={endResize}
        onPointerCancel={endResize}
      />

      <header className="flex shrink-0 items-center gap-1.5 border-b border-border px-2.5 py-2">
        <div role="tablist" aria-label="Right rail" className="flex min-w-0 flex-1 items-center gap-1">
          <button
            type="button"
            role="tab"
            aria-label="Inbox"
            aria-selected={tab === 'inbox'}
            data-testid="inbox-rail-tab-inbox"
            onClick={() => selectTab('inbox')}
            className={cn(
              'flex min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium transition-colors',
              tab === 'inbox'
                ? 'bg-accent text-foreground'
                : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground',
            )}
          >
            <span>Inbox</span>
            {needs.length > 0 && (
              <Badge variant="risk" className="px-1 py-0 text-[10px]" aria-hidden>
                {needs.length}
              </Badge>
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-label="Feed"
            aria-selected={tab === 'feed'}
            data-testid="inbox-rail-tab-feed"
            onClick={() => selectTab('feed')}
            className={cn(
              'flex min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium transition-colors',
              tab === 'feed'
                ? 'bg-accent text-foreground'
                : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground',
            )}
          >
            <span>Feed</span>
          </button>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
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
        </div>
      </header>

      {tab === 'inbox' ? (
        <PanelGroup
          direction="vertical"
          className="min-h-0 flex-1"
          onLayout={(sizes) => {
            const top = clampRailSplit(sizes[0])
            if (top !== prefs.split) onPrefsChange({ ...prefs, split: top })
          }}
        >
          <Panel
            id="inbox-rail-list"
            data-testid="inbox-rail-list"
            order={1}
            defaultSize={prefs.split}
            minSize={20}
            className="min-h-0 min-w-0 overflow-hidden"
          >
            <div className="h-full min-h-0 overflow-y-auto">
              <InboxList
                needs={needs}
                waiting={waiting}
                products={products}
                leads={leads}
                selectedId={selectedId}
                onSelect={onSelect}
                onDiscussAgy={onDiscussAgy}
                className="border-0 p-2"
              />
            </div>
          </Panel>
          <PanelResizeHandle
            className="am-inbox-rail__split h-1.5 shrink-0 border-y border-border bg-card transition-colors hover:bg-input data-[resize-handle-active]:bg-input"
            data-testid="inbox-rail-split-handle"
          />
          <Panel
            id="inbox-rail-detail"
            data-testid="inbox-rail-detail"
            order={2}
            defaultSize={100 - clampRailSplit(prefs.split)}
            minSize={20}
            className="min-h-0 min-w-0 overflow-hidden"
          >
            <div className="h-full min-h-0 overflow-y-auto bg-background">{ask}</div>
          </Panel>
        </PanelGroup>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{feed}</div>
      )}

      <span className="sr-only" data-testid="inbox-rail-bounds">
        {INBOX_RAIL_MIN_WIDTH}-{INBOX_RAIL_MAX_WIDTH}
      </span>
    </aside>
  )
}
