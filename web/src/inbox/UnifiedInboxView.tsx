import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { cn } from '@/lib/utils'
import type { LeadRow, SoftAlert } from '../types'
import type { WebPushHandle } from '../hooks/useWebPush'
import { formatTodayLabel, getDisplayTimeZone } from '../utils/time'
import { askKey, type HomeInboxData, type HomeInboxSelection } from './inboxUnifiedModel'
import { stepNeedsSelection } from '../lib/needsNext'
import type { ReviewLinkIndex } from '../lib/reviewLinks'
import { UnifiedInboxList } from './UnifiedInboxList'
import { UnifiedInboxPane, type InboxWidgetChoiceHandler } from './UnifiedInboxPane'
export type { InboxWidgetChoiceHandler } from './UnifiedInboxPane'

/**
 * `split`: the list beside the reading pane (Home today).
 * `stacked`: the list above the pane, for a narrow rail.
 */
export type UnifiedInboxLayout = 'split' | 'stacked'

export interface UnifiedInboxViewProps {
  data: HomeInboxData
  selected: HomeInboxSelection
  isNarrow: boolean
  ask: ReactNode
  timeZone?: string
  demoBanner?: ReactNode
  alertsCount?: number
  unreadFeed?: boolean
  webPush?: WebPushHandle | null
  onToggleFeed?: () => void
  onSettings?: () => void
  /** Repos whose brief is being rewritten right now. */
  refreshingBriefs?: ReadonlySet<string>
  /** Per-repo brief refresh failure copy. */
  briefRefreshErrors?: Record<string, string>
  /** Repo name -> OKLCH hue in degrees, the same hue the sidebar gives that repo. */
  repoHues?: Record<string, number>
  /** Lead rows, for a configured display_name on a brief's product label. Display only. */
  leads?: LeadRow[]
  /** Defaults to `split`. */
  layout?: UnifiedInboxLayout
  onSelect: (key: string) => void
  onBack: () => void
  onOpenSession: (targetName: string) => void
  onDetail: (issueId: string) => void
  /** Re-runs the daily brief for one repo (`POST /api/scopes/<repo>/refresh`). */
  onRefreshBrief?: (repo: string) => void
  /** Resolves a soft alert for good; offered on the alert receipt. */
  onResolveAlert?: (key: string) => Promise<boolean>
  /** Opens the alert's repo session with the alert as context. */
  onDiscussAlertAgy?: (alert: SoftAlert) => void
  /** Sends a choices-widget pick to the owning session as an ordinary user message. */
  onWidgetChoice?: InboxWidgetChoiceHandler
  /**
   * The published reviews, by owning session. An artifact row whose session has one
   * offers Open review; with neither, no row does.
   */
  reviewLinks?: ReviewLinkIndex
  /** Leaves for the guided review viewer (`#/review?artifact=<id>`). */
  onOpenReview?: (artifactId: string) => void
  /** Marks a published artifact reviewed (Done on its row): it leaves the Inbox, nothing is sent. */
  onDoneArtifact?: (artifactId: string) => void
}

/**
 * Home's inbox: the list beside the reading pane, or on a phone one of the two.
 * Both halves are standalone components (UnifiedInboxList, UnifiedInboxPane);
 * `layout` only changes where the pane sits relative to the list.
 */
export function UnifiedInboxView({
  data,
  selected,
  isNarrow,
  ask,
  timeZone,
  demoBanner,
  alertsCount,
  unreadFeed,
  webPush,
  onToggleFeed,
  onSettings,
  refreshingBriefs,
  briefRefreshErrors,
  repoHues,
  leads = [],
  layout = 'split',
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
}: UnifiedInboxViewProps) {
  // Owned here rather than by the list: the list unmounts on a phone whenever a
  // pane opens, and Answered should stay as the founder left it after Back.
  const [answeredOpen, setAnsweredOpen] = useState(false)
  // Collapsed by default; dismissed for the session only (a lead still cannot close the gate).
  const [withdrawnOpen, setWithdrawnOpen] = useState(false)
  const [withdrawnDismissed, setWithdrawnDismissed] = useState<ReadonlySet<string>>(new Set())
  // Dismissal is for this session and hides rows only: the gates stay open until the owner resolves them.
  const listData = useMemo(
    () =>
      withdrawnDismissed.size === 0
        ? data
        : { ...data, withdrawn: (data.withdrawn || []).filter((g) => !withdrawnDismissed.has(g.id)) },
    [data, withdrawnDismissed],
  )
  const todayLabel = useMemo(
    () => formatTodayLabel(new Date(), timeZone || getDisplayTimeZone()),
    [timeZone],
  )
  const hasSelection = selected.kind !== 'none'
  const showList = !isNarrow || !hasSelection
  const showDetail = !isNarrow || hasSelection
  const stacked = layout === 'stacked'
  const selectedGateId = selected.kind === 'gate' ? selected.item.id : null

  // Keyboard skip/next over the live Needs Decision list: j / ArrowDown / ] move forward,
  // k / ArrowUp / [ move back. Typing in a note or an open dialog never hijacks the key.
  useEffect(() => {
    if (typeof window === 'undefined') return
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return
      const target = event.target as HTMLElement | null
      const tag = target?.tagName?.toLowerCase()
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || target?.isContentEditable) return
      if (typeof document !== 'undefined' && document.querySelector('dialog[open]')) return
      const key = event.key.toLowerCase()
      const direction =
        key === 'j' || key === 'arrowdown' || key === ']' ? 1 : key === 'k' || key === 'arrowup' || key === '[' ? -1 : 0
      if (!direction) return
      const nextId = stepNeedsSelection(data.priority, selectedGateId, direction as 1 | -1)
      if (!nextId || nextId === selectedGateId) return
      event.preventDefault()
      onSelect(askKey(nextId))
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [data.priority, selectedGateId, onSelect])

  return (
    <div
      className={cn(
        'grid h-full min-h-0 w-full min-w-0 overflow-hidden bg-background',
        showList && showDetail
          ? stacked
            ? 'grid-cols-1 grid-rows-[minmax(0,1fr)_minmax(0,1fr)]'
            : 'grid-cols-[340px_minmax(0,1fr)]'
          : 'grid-cols-1',
      )}
      data-testid="unified-inbox"
      data-list={showList ? 'true' : 'false'}
      data-detail={showDetail ? 'true' : 'false'}
    >
      {showList && (
        <UnifiedInboxList
          data={listData}
          selected={selected}
          todayLabel={todayLabel}
          demoBanner={demoBanner}
          // Stacked, the list sits under the rail's own header and renders no title bar, so
          // the bar's inputs are not passed either: the list could not use them.
          alertsCount={stacked ? 0 : alertsCount}
          unreadFeed={stacked ? false : unreadFeed}
          webPush={stacked ? null : webPush}
          onToggleFeed={stacked ? undefined : onToggleFeed}
          onSettings={stacked ? undefined : onSettings}
          answeredOpen={answeredOpen}
          onToggleAnswered={() => setAnsweredOpen((v) => !v)}
          withdrawnOpen={withdrawnOpen}
          onToggleWithdrawn={() => setWithdrawnOpen((v) => !v)}
          onDismissWithdrawn={() =>
            setWithdrawnDismissed((prev) => new Set([...prev, ...(listData.withdrawn || []).map((g) => g.id)]))
          }
          refreshingBriefs={refreshingBriefs}
          briefRefreshErrors={briefRefreshErrors}
          repoHues={repoHues}
          leads={leads}
          divided={showDetail}
          dividedFrom={stacked ? 'below' : 'right'}
          titleBar={!stacked}
          onSelect={onSelect}
          onRefreshBrief={onRefreshBrief}
          reviewLinks={reviewLinks}
          onOpenReview={onOpenReview}
          onDoneArtifact={onDoneArtifact}
        />
      )}

      {showDetail && (
        <UnifiedInboxPane
          selected={selected}
          isNarrow={isNarrow}
          ask={ask}
          refreshingBriefs={refreshingBriefs}
          briefRefreshErrors={briefRefreshErrors}
          leads={leads}
          onBack={onBack}
          onOpenSession={onOpenSession}
          onDetail={onDetail}
          onRefreshBrief={onRefreshBrief}
          onResolveAlert={onResolveAlert}
          onDiscussAlertAgy={onDiscussAlertAgy}
          onWidgetChoice={onWidgetChoice}
          reviewLinks={reviewLinks}
          onOpenReview={onOpenReview}
        />
      )}
    </div>
  )
}
