// The unified inbox list: Needs Decision on top, then the reading sections in
// the order inboxUnifiedModel.ts fixes. The collapsible Answered state belongs
// to the caller, so it survives the list unmounting (a phone shows the list or
// the pane, never both).
import type { CSSProperties, ReactNode } from 'react'
import { AlertTriangle, ChevronDown, ChevronRight, GitPullRequest, MessageSquare, RefreshCw, ScrollText, Settings } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { InboxRow } from '../views/NeedsView'
import { AgyStar } from '../shell/Emblem'
import { FeedButton } from '../shell/FeedButton'
import { PushNotificationBell } from '../shell/PushNotificationControl'
import type { WebPushHandle } from '../hooks/useWebPush'
import { formatBriefTime } from '../views/homeScopesModel'
import type { InboxArtifactItem, InboxUpdateItem } from './inboxUnifiedModel'
import {
  askKey,
  artifactHeadline,
  artifactMeta,
  briefStale,
  emptySectionCopy,
  gatePillLabel,
  HOME_INBOX_SECTION_LABELS,
  type HomeInboxData,
  type HomeInboxSelection,
} from './inboxUnifiedModel'

export interface UnifiedInboxListProps {
  data: HomeInboxData
  selected: HomeInboxSelection
  todayLabel: string
  demoBanner?: ReactNode
  alertsCount?: number
  unreadFeed?: boolean
  webPush?: WebPushHandle | null
  onToggleFeed?: () => void
  onSettings?: () => void
  /** Whether the Answered gates are expanded. */
  answeredOpen: boolean
  onToggleAnswered: () => void
  /** Repos whose brief is being rewritten right now. */
  refreshingBriefs?: ReadonlySet<string>
  /** Per-repo brief refresh failure copy. */
  briefRefreshErrors?: Record<string, string>
  /** Repo name -> OKLCH hue in degrees, the same hue the sidebar gives that repo. */
  repoHues?: Record<string, number>
  /** A reading pane is showing beside this list. */
  paneVisible?: boolean
  onSelect: (key: string) => void
  /** Re-runs the daily brief for one repo (`POST /api/scopes/<repo>/refresh`). */
  onRefreshBrief?: (repo: string) => void
}

function UpdateKindIcon({ item }: { item: InboxUpdateItem }) {
  if (item.alert) return <AlertTriangle className="size-3.5 shrink-0 text-[var(--color-attn)]" aria-hidden />
  if (item.feed?.kind === 'shipped') return <GitPullRequest className="size-3.5 shrink-0 text-[var(--color-live)]" aria-hidden />
  if (item.feed?.kind === 'attention') return <AlertTriangle className="size-3.5 shrink-0 text-destructive" aria-hidden />
  return <MessageSquare className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
}

/** Filled repo-hue dot with the harness shape, the same mark the sidebar uses. */
function ArtifactDot({ harness, hue }: { harness: InboxArtifactItem['harness']; hue?: number }) {
  const shape = harness === 'agy' ? 'sb-harness--pill' : 'sb-harness--square'
  // Filled edge to edge like the collapsed strip's dot: no hollow ring over the repo hue.
  return (
    <span
      className={cn('sb-harness sb-repo__swatch inbox-repo-dot', shape)}
      style={{ '--repo-h': Math.round(hue ?? 260) } as CSSProperties}
      data-harness={harness}
      aria-hidden
    />
  )
}

export function UnifiedInboxList({
  data,
  selected,
  todayLabel,
  demoBanner,
  alertsCount = 0,
  unreadFeed = false,
  webPush,
  onToggleFeed,
  onSettings,
  answeredOpen,
  onToggleAnswered,
  refreshingBriefs,
  briefRefreshErrors,
  repoHues,
  paneVisible = false,
  onSelect,
  onRefreshBrief,
}: UnifiedInboxListProps) {
  const selectedGateId = selected.kind === 'gate' ? selected.item.id : null
  const priority = data.priority
  const other = data.other
  const waiting = data.waiting
  const updates = data.updates
  const artifacts = data.artifacts
  const briefs = data.briefs

  return (
    <nav
      className={cn(
        'am-needs__list flex min-h-0 min-w-0 flex-col overflow-y-auto bg-card p-3',
        paneVisible && 'border-r border-border',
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
          {onSettings && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-7 text-muted-foreground hover:bg-accent hover:text-foreground"
              title="Settings (⌘,)"
              aria-label="Settings"
              data-testid="settings-open-header"
              onClick={onSettings}
            >
              <Settings size={14} />
            </Button>
          )}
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
              onClick={onToggleAnswered}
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
        aria-label={HOME_INBOX_SECTION_LABELS.discussions}
        data-testid="inbox-section-discussions"
        data-section="discussions"
        className="mt-3 border-t border-border pt-2.5"
      >
        <div className="flex items-center gap-2 px-2 pb-1.5">
          <h2 className="m-0 text-[10.5px] font-semibold tracking-wider text-muted-foreground uppercase">
            {HOME_INBOX_SECTION_LABELS.discussions}
          </h2>
          <Badge variant="outline" className="text-[10.5px]">
            {artifacts.length}
          </Badge>
        </div>
        {artifacts.length === 0 ? (
          <p className="m-0 px-2 py-1 text-[12px] text-muted-foreground">{emptySectionCopy('discussions')}</p>
        ) : (
          artifacts.map((item) => {
            const isSelected = selected.kind === 'artifact' && selected.key === item.key
            const meta = artifactMeta(item)
            return (
              <div
                key={item.key}
                className={cn(
                  'mb-1 flex flex-col rounded-lg border border-transparent transition-colors',
                  isSelected ? 'border-input bg-muted' : 'hover:border-border hover:bg-accent/40',
                )}
                data-selected={isSelected ? 'true' : undefined}
                data-testid="inbox-artifact-row"
                data-key={item.key}
                data-harness={item.harness}
              >
                <button
                  type="button"
                  className="flex w-full cursor-pointer items-start gap-2.5 rounded-lg border-0 bg-transparent px-2.5 py-2 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  aria-current={isSelected ? 'true' : undefined}
                  onClick={() => onSelect(item.key)}
                >
                  <span className="mt-1 flex size-4 shrink-0 items-center justify-center">
                    <ArtifactDot harness={item.harness} hue={repoHues?.[item.repo]} />
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="line-clamp-2 text-[12.5px] leading-4.5 font-medium text-foreground">
                      {artifactHeadline(item)}
                    </span>
                    <span className="flex min-w-0 items-center gap-1.5 text-[11px] leading-4 text-muted-foreground">
                      {item.harness === 'agy' && (
                        <AgyStar size={9} className="shrink-0 text-muted-foreground" />
                      )}
                      <span className="min-w-0 truncate">
                        {item.repo} · {item.label}
                      </span>
                      {meta.age && (
                        <>
                          <span aria-hidden>·</span>
                          <span className="shrink-0 font-mono tabular-nums">{meta.age}</span>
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

      <section
        aria-label={HOME_INBOX_SECTION_LABELS.briefings}
        data-testid="inbox-section-briefings"
        data-section="briefings"
        className="mt-3 border-t border-border pt-2.5"
      >
        <div className="flex items-center gap-2 px-2 pb-1.5">
          <h2 className="m-0 text-[10.5px] font-semibold tracking-wider text-muted-foreground uppercase">
            {HOME_INBOX_SECTION_LABELS.briefings}
          </h2>
          <Badge variant="outline" className="text-[10.5px]">
            {briefs.length}
          </Badge>
        </div>
        {briefs.length === 0 ? (
          <p className="m-0 px-2 py-1 text-[12px] text-muted-foreground">{emptySectionCopy('briefings')}</p>
        ) : (
          briefs.map((item) => {
            const isSelected = selected.kind === 'brief' && selected.key === item.key
            const refreshing = refreshingBriefs?.has(item.repo) ?? false
            const refreshError = briefRefreshErrors?.[item.repo]
            const stale = briefStale(item.product)
            const name = item.product.product_name || item.repo
            return (
              <div
                key={item.key}
                className={cn(
                  'mb-1 flex items-center rounded-lg border border-transparent transition-colors',
                  isSelected ? 'border-input bg-muted' : 'hover:border-border hover:bg-accent/40',
                )}
                data-selected={isSelected ? 'true' : undefined}
                data-testid="inbox-brief-row"
                data-key={item.key}
                data-repo={item.repo}
              >
                <button
                  type="button"
                  className="flex min-w-0 flex-1 cursor-pointer items-start gap-2.5 rounded-lg border-0 bg-transparent px-2.5 py-2 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  aria-current={isSelected ? 'true' : undefined}
                  onClick={() => onSelect(item.key)}
                >
                  <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center">
                    <span
                      className={cn(
                        'size-2.5 shrink-0 rounded-full',
                        item.product.active_workers_count > 0 ? 'bg-[var(--color-live)]' : 'bg-muted-foreground/45',
                      )}
                      aria-hidden
                    />
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="line-clamp-1 text-[12.5px] leading-4.5 font-medium text-foreground">
                      {name}
                    </span>
                    <span className="flex min-w-0 items-center gap-1.5 text-[11px] leading-4 text-muted-foreground">
                      <span className={cn('min-w-0 truncate tabular-nums', stale && !refreshing && 'text-[var(--color-attn)]')} data-stale={stale ? 'true' : undefined}>
                        Brief · {formatBriefTime(item.product.updated_at)}
                      </span>
                      {!refreshing && item.product.deltas_since_summary > 0 && (
                        <>
                          <span aria-hidden>·</span>
                          <span className="shrink-0 tabular-nums">{item.product.deltas_since_summary} new</span>
                        </>
                      )}
                    </span>
                  </span>
                </button>
                {onRefreshBrief && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className={cn(
                      'mr-1.5 h-7 shrink-0 gap-1 px-1.5 text-[11px] text-muted-foreground hover:text-foreground',
                      refreshError && !refreshing && 'text-[var(--color-risk)] hover:text-[var(--color-risk)]',
                    )}
                    data-testid="brief-row-refresh"
                    data-refresh-error={refreshError && !refreshing ? 'true' : undefined}
                    aria-label={refreshError && !refreshing ? `Couldn't refresh ${name} brief. Retry` : `Refresh ${name} brief`}
                    title={refreshError && !refreshing ? `Couldn't refresh: ${refreshError}` : undefined}
                    disabled={refreshing}
                    onClick={() => onRefreshBrief(item.repo)}
                  >
                    {refreshing ? (
                      <RefreshCw size={11} className="motion-safe:animate-spin" aria-hidden />
                    ) : refreshError ? (
                      <AlertTriangle size={11} aria-hidden />
                    ) : (
                      <ScrollText size={11} aria-hidden />
                    )}
                    <span className="max-sm:hidden">
                      {refreshing ? 'Refreshing…' : refreshError ? 'Couldn’t refresh' : 'Refresh brief'}
                    </span>
                  </Button>
                )}
              </div>
            )
          })
        )}
      </section>

      <section
        aria-label={HOME_INBOX_SECTION_LABELS.updates}
        data-testid="inbox-section-updates"
        data-section="updates"
        className="mt-3 border-t border-border pt-2.5"
      >
        <div className="flex items-center gap-2 px-2 pb-1.5">
          <h2 className="m-0 text-[10.5px] font-semibold tracking-wider text-muted-foreground uppercase">
            {HOME_INBOX_SECTION_LABELS.updates}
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
  )
}
