import { useEffect, useRef, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { Maximize2, Minimize2, PinOff, X } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import {
  INBOX_RAIL_KEY,
  INBOX_RAIL_MAX_WIDTH,
  INBOX_RAIL_MIN_WIDTH,
  clampRailWidth,
  railRenderWidth,
  type RailPrefs,
  type RailTab,
} from '../lib/feedDock'
import type { LeadRow, SoftAlert } from '../types'
import type { HomeInboxData, HomeInboxSelection } from '../inbox/inboxUnifiedModel'
import { UnifiedInboxView, type InboxWidgetChoiceHandler } from '../inbox/UnifiedInboxView'
import type { ReviewLinkIndex } from '../lib/reviewLinks'

interface Props {
  /** Under 1600px the rail is a dismissible overlay rather than a docked column. */
  overlay?: boolean
  /** The pane showing: Inbox, Stage or Feed. A pane always shows, whatever the route. */
  tab: RailTab
  /** The Stage tab's content, built by App from the focused session. */
  stage?: ReactNode
  /** A subtle live dot on the Stage tab while the focused session has content. */
  stageLive?: boolean
  /** The feed the Feed tab shows; every prop below it belongs to that tab alone. */
  feed: ReactNode
  /** Goes to #/artifacts. An overlay closes on its way there: the gallery needs the whole width. */
  onOpenArtifacts: () => void
  /** #/artifacts is the route showing, which the Artifacts link is marked for. */
  artifactsCurrent?: boolean
  /** Open asks, for the Inbox tab's badge. */
  needsCount?: number
  /** Published artifacts not yet opened or marked Done, for the Artifacts link's count pill. */
  unreadArtifactsCount?: number
  onTabChange: (tab: RailTab) => void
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
  /** Lead rows, for a configured display_name on a brief's product label. Display only. */
  leads?: LeadRow[]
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
  /** The published reviews, by owning session: an artifact row offers Open review when its session has one. */
  reviewLinks?: ReviewLinkIndex
  /** Leaves for the guided review viewer (`#/review?artifact=<id>`). */
  onOpenReview?: (artifactId: string) => void
  /** Marks a published artifact reviewed (Done on its row): it leaves the Inbox, nothing is sent. */
  onDoneArtifact?: (artifactId: string) => void
  onPrefsChange: (next: RailPrefs) => void
  /** Docked only: expand, or restore the docked width. Keeps the card mounted, so it prompts nothing. */
  onToggleExpanded?: () => void
  onClose: () => void
  onTogglePin: () => void
}

const tabClass =
  'inline-flex min-w-0 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring'
const tabActiveClass = 'bg-accent text-foreground'
const tabIdleClass = 'text-muted-foreground hover:bg-accent/50 hover:text-foreground'

/**
 * The one right rail. Its header is the Inbox | Stage | Feed tab strip, with an Artifacts
 * link beside the tabs:
 * - Inbox: the unified inbox, list above its reading pane, 440-480px wide, or ~720px while
 *   the header's expand toggle holds it open for the session.
 * - Stage: the focused session's newest published artifact, or its latest widget turn,
 *   following the focused pane on its own. A live dot marks it while the session has content.
 * - Feed: the `FeedDrawer` `App` builds, mounted embedded while this tab is selected.
 * - Artifacts: a link to `#/artifacts`, which owns the gallery and its viewer. A rail this
 *   wide has no room for either, so it is a route and never a pane here. It is a link and
 *   not a tab on purpose: a tab that owns no panel cannot be selected or left, and marking
 *   it "selected" is what once left this rail blank on that route, with dead tabs beside
 *   it. The route is marked on the link (`aria-current`) alone; the panes are untouched by
 *   it, so on #/artifacts the rail is still the working Inbox | Stage | Feed rail.
 *
 * Width lives under `amaryl.inbox.rail.v1` and the tab under
 * `amaryl.inbox.rail.tab.v1`, each separate from the Sessions slots key. Docked at
 * 1600px and above; a dismissible overlay below.
 *
 * Stacked, the list carries no Home title bar: the rail's own header and the view
 * beside it already have the Feed toggle, the bell and Settings. So the rail takes
 * none of the bar's props.
 */
export function InboxRail({
  overlay = false,
  tab,
  stage = null,
  stageLive = false,
  feed,
  onOpenArtifacts,
  artifactsCurrent = false,
  needsCount = 0,
  unreadArtifactsCount = 0,
  onTabChange,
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
  leads = [],
  onSelect,
  onBack,
  onOpenSession,
  onDetail,
  onRefreshBrief,
  onResolveAlert,
  onDiscussAlertAgy,
  onWidgetChoice,
  reviewLinks,
  onOpenReview,
  onDoneArtifact,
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
  const onSelectTab = (next: RailTab) => {
    if (next !== tab) onTabChange(next)
  }
  // The link's own click: the route is taken in-app, and an overlay gets out of the gallery's
  // way. A click that is not a plain left click (modifier, middle button) is left to the
  // browser, which opens the href in a tab or window as it would for any link.
  const onArtifactsClick = (e: ReactMouseEvent<HTMLAnchorElement>) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
    e.preventDefault()
    onOpenArtifacts()
    if (overlay) onClose()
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
      data-tab={tab}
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

      {/* The strip: the Inbox | Stage | Feed tablist, then the Artifacts link beside it. The link is a
          sibling of the tablist, never a child: a link inside a tablist is announced as one
          of its tabs, and it owns no panel. */}
      <header className="flex h-9 shrink-0 items-center gap-1 border-b border-border pl-2 pr-2.5">
        <div role="tablist" aria-label="Right rail" className="flex min-w-0 flex-1 items-center gap-0.5">
          <button
            type="button"
            role="tab"
            id="inbox-rail-tab-inbox"
            aria-label="Inbox"
            aria-selected={tab === 'inbox'}
            aria-controls="inbox-rail-panel-inbox"
            data-testid="inbox-rail-tab-inbox"
            onClick={() => onSelectTab('inbox')}
            className={cn(tabClass, tab === 'inbox' ? tabActiveClass : tabIdleClass)}
          >
            <span>Inbox</span>
            {needsCount > 0 && (
              <Badge variant="risk" className="px-1 py-0 text-[10px]" aria-hidden>
                {needsCount}
              </Badge>
            )}
          </button>
          <button
            type="button"
            role="tab"
            id="inbox-rail-tab-stage"
            aria-label="Stage"
            aria-selected={tab === 'stage'}
            aria-controls="inbox-rail-panel-stage"
            data-testid="inbox-rail-tab-stage"
            onClick={() => onSelectTab('stage')}
            className={cn(tabClass, tab === 'stage' ? tabActiveClass : tabIdleClass)}
          >
            <span>Stage</span>
            {stageLive && (
              <span
                data-testid="inbox-rail-stage-live"
                className="size-1.5 shrink-0 rounded-full bg-[var(--color-live)]"
                aria-hidden
              />
            )}
          </button>
          <button
            type="button"
            role="tab"
            id="inbox-rail-tab-feed"
            aria-label="Feed"
            aria-selected={tab === 'feed'}
            aria-controls="inbox-rail-panel-feed"
            data-testid="inbox-rail-tab-feed"
            onClick={() => onSelectTab('feed')}
            className={cn(tabClass, tab === 'feed' ? tabActiveClass : tabIdleClass)}
          >
            <span>Feed</span>
          </button>
        </div>
        {/* A route, not a pane: a 440-480px rail has no room for a gallery and its viewer.
            `aria-current` marks the route while it is showing, as the sidebar and phone tab
            bar do for the active view. */}
        <a
          href="#/artifacts"
          id="inbox-rail-artifacts"
          aria-label="Artifacts"
          aria-current={artifactsCurrent ? 'page' : undefined}
          data-testid="inbox-rail-artifacts"
          onClick={onArtifactsClick}
          className={cn(tabClass, artifactsCurrent ? tabActiveClass : tabIdleClass)}
        >
          <span>Artifacts</span>
            {/* A calm count pill, the Inbox tab badge's own. aria-hidden so the link keeps
                its name "Artifacts" (the aria-label above): the count is a glance, not a word.
                Capped at 99+, and never shrunk, so a long count can never crowd the rail's
                controls out of the header on a narrow or phone width. */}
            {unreadArtifactsCount > 0 && (
              <Badge variant="risk" className="px-1 py-0 text-[10px]" data-testid="inbox-rail-artifacts-unread" aria-hidden>
                {unreadArtifactsCount > 99 ? '99+' : unreadArtifactsCount}
              </Badge>
            )}
        </a>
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
        {/* Exactly one pane shows, the chosen tab's own, and it is always one of the three:
            the tab type admits no other value, so there is no tab without a pane to fall
            through to. (A "tab" that owned no panel once fell through to Feed with nothing
            to show, and left this body blank.) */}
        {tab === 'inbox' ? (
          <div role="tabpanel" id="inbox-rail-panel-inbox" aria-labelledby="inbox-rail-tab-inbox" className="flex min-h-0 flex-1 flex-col overflow-hidden">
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
              leads={leads}
              onSelect={onSelect}
              onBack={onBack}
              onOpenSession={onOpenSession}
              onDetail={onDetail}
              onRefreshBrief={onRefreshBrief}
              onResolveAlert={onResolveAlert}
              onDiscussAlertAgy={onDiscussAlertAgy}
              onWidgetChoice={onWidgetChoice}
              reviewLinks={reviewLinks}
              onOpenReview={onOpenReview}
              onDoneArtifact={onDoneArtifact}
            />
          </div>
        ) : tab === 'stage' ? (
          <div role="tabpanel" id="inbox-rail-panel-stage" aria-labelledby="inbox-rail-tab-stage" className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {stage}
          </div>
        ) : (
          <div role="tabpanel" id="inbox-rail-panel-feed" aria-labelledby="inbox-rail-tab-feed" className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {feed}
          </div>
        )}
      </div>

      <span className="sr-only" data-testid="inbox-rail-bounds">
        {INBOX_RAIL_MIN_WIDTH}-{INBOX_RAIL_MAX_WIDTH}
      </span>
    </aside>
  )
}
