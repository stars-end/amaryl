import { useCallback, useState } from 'react'
import { Settings, Sparkles } from 'lucide-react'
import type { IssuesFilter } from '../app/route'
import { FullIssuesView } from '../components/FullIssuesView'
import type { StrategyOpenTarget } from '../components/issues/StrategyHomes'
import { TriageView } from '../components/TriageView'
import { WorkView } from '../components/WorkView'
import { EmptyState, ListSkeleton } from '../components/issues/EmptyState'
import { IssueRow } from '../components/issues/IssueRow'
import { resolveRowSignal } from '../components/issues/issuesTriageModel'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Button } from '@/components/ui/button'
import { FeedButton } from '../shell/FeedButton'
import { PushNotificationBell } from '../shell/PushNotificationControl'
import { RefreshButton } from '../shell/RefreshButton'
import type { WebPushHandle } from '../hooks/useWebPush'
import type {
  BeadActionParams,
  BoardResponse,
  IntentItem,
  WorkResponse,
} from '../types'
import { formatPT, formatPTTooltip } from '../utils/time'

interface IssuesViewProps {
  filter: IssuesFilter
  onSelectFilter: (filter: IssuesFilter) => void
  /** When set, the All filter is scoped to these issues (a track drilled into from a brief). */
  trackScope?: { label: string; issueIds: ReadonlySet<string> } | null
  onClearTrackScope?: () => void
  board: BoardResponse | null
  work: WorkResponse | null
  intents: IntentItem[]
  optionalLinkTemplate?: string
  autoFocusSearch?: boolean
  loading?: boolean
  alertsCount?: number
  unreadFeed?: boolean
  onToggleFeed?: () => void
  onSettings?: () => void
  onOpenDetail: (issueId: string, listIds?: string[]) => void
  onOpenStrategy?: (target: StrategyOpenTarget) => void
  onBeadAction?: (issueId: string, params: BeadActionParams) => Promise<boolean>
  refreshing?: boolean
  onRefresh?: (shiftKey: boolean) => void
  webPush?: WebPushHandle
}

export function IssuesView({
  filter,
  onSelectFilter,
  trackScope = null,
  onClearTrackScope,
  board,
  work,
  intents,
  optionalLinkTemplate,
  autoFocusSearch = false,
  loading = false,
  alertsCount = 0,
  unreadFeed = false,
  onToggleFeed,
  onSettings,
  onOpenDetail,
  onOpenStrategy,
  onBeadAction,
  refreshing = false,
  onRefresh,
  webPush,
}: IssuesViewProps) {
  const lanes = work?.lanes || board?.lanes || []
  const leads = board?.leads || []
  const asOf = work?.as_of || board?.as_of || null
  const focusNow = board?.focus_now || []
  const triage = board?.triage || []
  const triageOld = board?.triage_old || []
  const allIssues = board?.all_issues || []
  const [allInitialQuery, setAllInitialQuery] = useState('')

  const handleJumpToAll = useCallback(
    (q: string) => {
      setAllInitialQuery(q)
      onSelectFilter('all')
    },
    [onSelectFilter],
  )

  const activeCount = lanes.reduce(
    (sum, lane) => sum + (lane.in_flight?.length || 0) + (lane.stuck?.length || 0),
    0,
  )

  const filters: Array<{ id: IssuesFilter; label: string; count: number }> = [
    { id: 'active', label: 'Active', count: activeCount },
    { id: 'focus', label: 'Focus', count: focusNow.length },
    { id: 'triage', label: 'Triage', count: triage.length },
    { id: 'all', label: 'All', count: allIssues.filter((i) => i.status.toLowerCase() !== 'tombstone').length },
  ]

  return (
    <div className="flex h-full min-h-0 flex-col bg-background text-foreground">
      <header className="flex min-h-12 shrink-0 flex-wrap items-center justify-between gap-2.5 border-b border-border bg-card px-5 py-2 max-sm:px-3">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-[14px] font-semibold tracking-tight text-foreground">Issues</h1>
          <Tabs value={filter} onValueChange={(v) => onSelectFilter(v as IssuesFilter)}>
            <TabsList aria-label="Issues filter">
              {filters.map((f) => (
                <TabsTrigger key={f.id} value={f.id} data-filter={f.id}>
                  <span>{f.label}</span>
                  <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                    {f.count}
                  </span>
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        </div>

        <div className="flex items-center gap-2">
          {asOf && (
            <span
              className="am-desktop-only font-mono text-[11px] text-muted-foreground tabular-nums"
              title={formatPTTooltip(asOf) || undefined}
            >
              {formatPT(asOf)}
            </span>
          )}
          {onToggleFeed && (
            <FeedButton alertsCount={alertsCount} unreadFeed={unreadFeed} onClick={onToggleFeed} />
          )}
          {webPush && <PushNotificationBell webPush={webPush} variant="topbar" className="am-desktop-only" />}
          {onSettings && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-7 am-desktop-only text-muted-foreground hover:bg-accent hover:text-foreground"
              title="Settings (⌘,)"
              aria-label="Settings"
              data-testid="settings-open-header"
              onClick={onSettings}
            >
              <Settings size={14} />
            </Button>
          )}
          {onRefresh && (
            <RefreshButton className="am-desktop-only" refreshing={refreshing} onRefresh={onRefresh} />
          )}
        </div>
      </header>

      <div className="flex min-h-0 flex-1 flex-col">
        {filter === 'active' && (
          <WorkView
            embedded
            loading={loading}
            lanes={lanes}
            intents={intents}
            leads={leads}
            asOf={asOf}
            optionalLinkTemplate={optionalLinkTemplate}
            onOpenDetail={onOpenDetail}
            onBeadAction={onBeadAction}
          />
        )}

        {filter === 'focus' && (
          <div className="flex-1 overflow-y-auto">
            {focusNow.length === 0 && loading ? (
              <ListSkeleton />
            ) : focusNow.length === 0 ? (
              <EmptyState
                icon={<Sparkles size={15} />}
                title="No focus items"
                body={
                  board?.focus_mode === 'label'
                    ? 'Nothing is currently labeled focus:now.'
                    : 'No in-progress focus items right now.'
                }
              />
            ) : (
              focusNow.map((item) => {
                const signal = resolveRowSignal({
                  status: item.status,
                  humanStatus: item.human_status,
                  reviewVerdict: item.latest_review?.verdict,
                  assignee: item.assignee,
                })
                return (
                  <IssueRow
                    key={item.id}
                    id={item.id}
                    title={item.title}
                    priority={item.priority}
                    reason={signal.text}
                    age={item.age}
                    tone={signal.tone}
                    onOpen={() =>
                      onOpenDetail(
                        item.id,
                        focusNow.map((f) => f.id),
                      )
                    }
                  />
                )
              })
            )}
          </div>
        )}

        {filter === 'triage' && (
          <TriageView
            embedded
            loading={loading}
            recent={triage}
            oldItems={triageOld}
            allIssues={allIssues}
            intents={intents}
            leads={leads}
            onOpenDetail={onOpenDetail}
            onJumpToAll={handleJumpToAll}
            onBeadAction={onBeadAction}
          />
        )}

        {filter === 'all' && (
          <FullIssuesView
            embedded
            loading={loading}
            issues={allIssues}
            closed={board?.closed || []}
            deferred={board?.deferred || []}
            strategy={board?.strategy || []}
            initialQuery={allInitialQuery}
            autoFocusSearch={autoFocusSearch}
            issueIds={trackScope?.issueIds ?? null}
            scopeLabel={trackScope?.label}
            onClearScope={onClearTrackScope}
            onOpenDetail={onOpenDetail}
            onOpenStrategy={onOpenStrategy}
            onBeadAction={onBeadAction}
          />
        )}
      </div>
    </div>
  )
}
