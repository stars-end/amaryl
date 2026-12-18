import { useMemo, useState, type ReactNode } from 'react'
import { AlertTriangle, ArrowLeft, ChevronDown, ChevronRight, ExternalLink, GitPullRequest, MessageSquare } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { InboxRow } from '../views/NeedsView'
import { FeedButton } from '../shell/FeedButton'
import { PushNotificationBell } from '../shell/PushNotificationControl'
import type { WebPushHandle } from '../hooks/useWebPush'
import { formatTodayLabel, getDisplayTimeZone } from '../utils/time'
import { askKey, gatePillLabel, type HomeInboxData, type HomeInboxSelection, type InboxUpdateItem } from './inboxUnifiedModel'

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
  onSelect: (key: string) => void
  onBack: () => void
  onOpenSession: (targetName: string) => void
  onDetail: (issueId: string) => void
}

function updateKindLabel(item: InboxUpdateItem): string {
  if (item.alert) return 'Soft alert'
  switch (item.feed?.kind) {
    case 'shipped':
      return 'Merged / shipped'
    case 'review':
      return 'Review'
    case 'attention':
      return 'Needs attention'
    case 'agy':
    case 'opencode':
      return 'Worker finished'
    default:
      return 'Update'
  }
}

type UpdateJump = { kind: 'session'; target: string; label: string } | { kind: 'detail'; target: string; label: string }

function updateJump(item: InboxUpdateItem): UpdateJump | null {
  if (item.feed?.targetName) {
    return { kind: 'session', target: item.feed.targetName, label: 'Open session' }
  }
  if (item.feed?.issueId) {
    return { kind: 'detail', target: item.feed.issueId, label: 'Open PR / bead' }
  }
  if (item.alert?.bead) {
    return { kind: 'detail', target: item.alert.bead, label: 'Open bead' }
  }
  return null
}

function UpdateKindIcon({ item }: { item: InboxUpdateItem }) {
  if (item.alert) return <AlertTriangle className="size-3.5 shrink-0 text-[var(--color-attn)]" aria-hidden />
  if (item.feed?.kind === 'shipped') return <GitPullRequest className="size-3.5 shrink-0 text-[var(--color-live)]" aria-hidden />
  if (item.feed?.kind === 'attention') return <AlertTriangle className="size-3.5 shrink-0 text-destructive" aria-hidden />
  return <MessageSquare className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
}

function UpdateReceipt({
  item,
  isNarrow,
  onBack,
  onOpenSession,
  onDetail,
}: {
  item: InboxUpdateItem
  isNarrow: boolean
  onBack: () => void
  onOpenSession: (targetName: string) => void
  onDetail: (issueId: string) => void
}) {
  const jump = updateJump(item)
  const kindLabel = updateKindLabel(item)
  return (
    <div data-testid="update-receipt" className="flex h-full min-h-0 flex-col overflow-y-auto bg-background">
      {isNarrow && (
        <header className="sticky top-0 z-10 flex h-11 shrink-0 items-center gap-3 border-b border-border bg-card px-4">
          <Button type="button" variant="ghost" size="sm" onClick={onBack} data-testid="inbox-back" className="px-1.5">
            <ArrowLeft className="size-3.5" aria-hidden />
            <span>Back</span>
          </Button>
          <span className="truncate text-xs text-muted-foreground">Updates</span>
        </header>
      )}
      <div className="mx-auto flex w-full max-w-[760px] flex-col gap-4 px-5 py-5 max-sm:px-4">
        <header className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
            <Badge variant="outline" className="text-[10.5px]">
              {kindLabel}
            </Badge>
            <span className="font-mono tabular-nums" data-testid="update-receipt-age">
              {item.age}
            </span>
            <span>{item.meta}</span>
          </div>
          <h2 className="m-0 text-[17px] leading-snug font-semibold tracking-tight text-foreground">{item.title}</h2>
        </header>

        {item.preview && (
          <p className="m-0 text-[13px] leading-relaxed text-muted-foreground">{item.preview}</p>
        )}

        <dl
          data-testid="update-receipt-fields"
          className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 rounded-lg border border-border bg-card px-3.5 py-3 text-[12px]"
        >
          <dt className="text-muted-foreground">Kind</dt>
          <dd className="m-0 min-w-0 truncate text-foreground">{kindLabel}</dd>
          <dt className="text-muted-foreground">Source</dt>
          <dd className="m-0 min-w-0 truncate text-foreground">{item.meta || '—'}</dd>
          {item.feed?.issueId && (
            <>
              <dt className="text-muted-foreground">PR / bead</dt>
              <dd className="m-0 min-w-0 truncate font-mono text-[11px] text-foreground">{item.feed.issueId}</dd>
            </>
          )}
          {item.alert && (
            <>
              <dt className="text-muted-foreground">Severity</dt>
              <dd className="m-0 min-w-0 truncate text-foreground">{item.alert.severity}</dd>
            </>
          )}
        </dl>

        {jump && (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="update-jump"
              data-jump-kind={jump.kind}
              data-jump-target={jump.target}
              onClick={() => (jump.kind === 'session' ? onOpenSession(jump.target) : onDetail(jump.target))}
            >
              <ExternalLink className="size-3.5" aria-hidden />
              <span>{jump.label}</span>
            </Button>
          </div>
        )}
      </div>
    </div>
  )
}

export function UnifiedInboxView({
  data,
  selected,
  isNarrow,
  ask,
  timeZone,
  demoBanner,
  alertsCount = 0,
  unreadFeed = false,
  webPush,
  onToggleFeed,
  onSelect,
  onBack,
  onOpenSession,
  onDetail,
}: UnifiedInboxViewProps) {
  const [answeredOpen, setAnsweredOpen] = useState(false)
  const todayLabel = useMemo(
    () => formatTodayLabel(new Date(), timeZone || getDisplayTimeZone()),
    [timeZone],
  )
  const selectedGateId = selected.kind === 'gate' ? selected.item.id : null
  const hasSelection = selected.kind !== 'none'
  const showList = !isNarrow || !hasSelection
  const showDetail = !isNarrow || hasSelection
  const priority = data.priority
  const other = data.other
  const waiting = data.waiting
  const updates = data.updates

  return (
    <div
      className={cn(
        'grid h-full min-h-0 w-full min-w-0 overflow-hidden bg-background',
        showList && showDetail ? 'grid-cols-[340px_minmax(0,1fr)]' : 'grid-cols-1',
      )}
      data-testid="unified-inbox"
      data-list={showList ? 'true' : 'false'}
      data-detail={showDetail ? 'true' : 'false'}
    >
      {showList && (
        <nav
          className={cn(
            'am-needs__list flex min-h-0 min-w-0 flex-col overflow-y-auto bg-card p-3',
            showDetail && 'border-r border-border',
          )}
          aria-label="Inbox"
          data-testid="inbox-list"
        >
          <div className="flex items-center gap-2 px-2 pb-2">
            <h1 className="m-0 text-sm font-bold tracking-tight text-foreground">Home</h1>
            <span data-testid="home-today" className="text-[11.5px] text-muted-foreground">
              {todayLabel}
            </span>
            <div className="ml-auto hidden items-center gap-1 md:flex">
              {onToggleFeed && (
                <FeedButton alertsCount={alertsCount} unreadFeed={unreadFeed} onClick={onToggleFeed} />
              )}
              {webPush && <PushNotificationBell webPush={webPush} variant="topbar" />}
            </div>
          </div>
          {demoBanner}

          <section aria-label="Needs Decision" data-testid="inbox-section-decisions" data-section="decisions">
            <div className="flex items-center gap-2 px-2 pb-1.5 pt-2">
              <h2 className="m-0 text-[10.5px] font-semibold tracking-wider text-muted-foreground uppercase">
                Needs Decision
              </h2>
              <Badge variant="outline" className="text-[10.5px]">
                {data.gateCount}
              </Badge>
            </div>
            {data.gateCount === 0 ? (
              <div
                data-testid="inbox-gates-pill"
                className="mx-0.5 inline-flex items-center gap-1.5 rounded-full border border-border bg-muted px-2.5 py-1 text-[11px] text-muted-foreground"
              >
                <span className="size-1.5 rounded-full bg-muted-foreground/50" aria-hidden />
                <span>{data.gatesPill || gatePillLabel(0)}</span>
              </div>
            ) : (
              <>
                {priority.length > 0 && (
                  <section aria-label="Priority" data-testid="inbox-priority">
                    {priority.map((item) => (
                      <InboxRow
                        key={item.id}
                        item={item}
                        selectedId={selectedGateId}
                        onSelect={(id) => onSelect(askKey(id))}
                        tone="risk"
                      />
                    ))}
                  </section>
                )}
                {other.length > 0 && (
                  <section aria-label="Everything else" data-testid="inbox-other">
                    {other.map((item) => (
                      <InboxRow
                        key={item.id}
                        item={item}
                        selectedId={selectedGateId}
                        onSelect={(id) => onSelect(askKey(id))}
                        tone="risk"
                      />
                    ))}
                  </section>
                )}
              </>
            )}
            {waiting.length > 0 && (
              <section aria-label="Answered" data-testid="inbox-answered" className="mt-2">
                <button
                  type="button"
                  className="flex w-full cursor-pointer items-center gap-2 rounded-md border-0 bg-transparent px-2 py-1.5 text-left hover:bg-accent/40"
                  aria-expanded={answeredOpen}
                  onClick={() => setAnsweredOpen((v) => !v)}
                >
                  {answeredOpen ? (
                    <ChevronDown className="size-3.5 text-muted-foreground" aria-hidden />
                  ) : (
                    <ChevronRight className="size-3.5 text-muted-foreground" aria-hidden />
                  )}
                  <span className="text-[10.5px] font-semibold tracking-wider text-muted-foreground uppercase">
                    Answered
                  </span>
                  <Badge variant="outline" className="text-[10.5px]">
                    {waiting.length}
                  </Badge>
                </button>
                {answeredOpen &&
                  waiting.map((item) => (
                    <InboxRow
                      key={item.id}
                      item={item}
                      selectedId={selectedGateId}
                      onSelect={(id) => onSelect(askKey(id))}
                      tone="muted"
                    />
                  ))}
              </section>
            )}
          </section>

          <section
            aria-label="Updates"
            data-testid="inbox-section-updates"
            data-section="updates"
            className="mt-3 border-t border-border pt-2.5"
          >
            <div className="flex items-center gap-2 px-2 pb-1.5">
              <h2 className="m-0 text-[10.5px] font-semibold tracking-wider text-muted-foreground uppercase">
                Updates
              </h2>
              <Badge variant="outline" className="text-[10.5px]">
                {updates.length}
              </Badge>
            </div>
            {updates.length === 0 ? (
              <p className="m-0 px-2 py-1 text-[12px] text-muted-foreground">No recent updates.</p>
            ) : (
              updates.map((item) => {
                const isSelected = selected.kind === 'update' && selected.key === item.key
                return (
                  <div
                    key={item.key}
                    className={cn(
                      'mb-1 flex flex-col rounded-lg border border-transparent transition-colors',
                      isSelected ? 'border-input bg-muted' : 'hover:border-border hover:bg-accent/40',
                    )}
                    data-selected={isSelected ? 'true' : undefined}
                    data-testid="inbox-update-row"
                    data-key={item.key}
                    data-id={item.id}
                  >
                    <button
                      type="button"
                      className="flex w-full cursor-pointer items-start gap-2.5 rounded-lg border-0 bg-transparent px-2.5 py-2 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                      aria-current={isSelected ? 'true' : undefined}
                      onClick={() => onSelect(item.key)}
                    >
                      <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center">
                        <UpdateKindIcon item={item} />
                      </span>
                      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="line-clamp-2 text-[12.5px] leading-4.5 font-medium text-foreground">
                          {item.title}
                        </span>
                        <span className="flex min-w-0 items-center gap-1.5 text-[11px] leading-4 text-muted-foreground">
                          <span className="min-w-0 truncate">{item.meta}</span>
                          {item.age && (
                            <>
                              <span aria-hidden>·</span>
                              <span className="shrink-0 font-mono tabular-nums">{item.age}</span>
                            </>
                          )}
                        </span>
                      </span>
                    </button>
                  </div>
                )
              })
            )}
          </section>
        </nav>
      )}

      {showDetail && (
        <section
          className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-background"
          data-testid="inbox-reading-pane"
          aria-label="Reading pane"
        >
          {selected.kind === 'update' ? (
            <UpdateReceipt
              item={selected.item}
              isNarrow={isNarrow}
              onBack={onBack}
              onOpenSession={onOpenSession}
              onDetail={onDetail}
            />
          ) : selected.kind === 'gate' ? (
            <div className="h-full min-h-0 min-w-0 overflow-hidden">{ask}</div>
          ) : (
            <div className="flex h-full items-center justify-center px-6 text-[12.5px] text-muted-foreground">
              Select an item from the list.
            </div>
          )}
        </section>
      )}
    </div>
  )
}
