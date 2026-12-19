import { useMemo, useState, type CSSProperties, type ReactNode } from 'react'
import { AlertTriangle, ArrowLeft, ChevronDown, ChevronRight, ExternalLink, GitPullRequest, MessageSquare, RefreshCw, ScrollText, Settings } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { InboxRow } from '../views/NeedsView'
import { AgyStar } from '../shell/Emblem'
import { FeedButton } from '../shell/FeedButton'
import { PushNotificationBell } from '../shell/PushNotificationControl'
import type { WebPushHandle } from '../hooks/useWebPush'
import { formatBriefTime } from '../views/homeScopesModel'
import { formatPTTooltip, formatTodayLabel, getDisplayTimeZone } from '../utils/time'
import type { InboxArtifactItem, InboxBriefItem } from './inboxUnifiedModel'
import {
  askKey,
  artifactHeadline,
  artifactMeta,
  briefStale,
  briefTracks,
  emptySectionCopy,
  gatePillLabel,
  HOME_INBOX_SECTION_LABELS,
  type HomeInboxData,
  type HomeInboxSelection,
  type InboxUpdateItem,
} from './inboxUnifiedModel'
import { WidgetList } from './WidgetView'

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
  onSelect: (key: string) => void
  onBack: () => void
  onOpenSession: (targetName: string) => void
  onDetail: (issueId: string) => void
  /** Re-runs the daily brief for one repo (`POST /api/scopes/<repo>/refresh`). */
  onRefreshBrief?: (repo: string) => void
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

/** Phone Back header shared by the non-gate reading panes. */
function PaneHeader({
  label,
  isNarrow,
  onBack,
  children,
}: {
  label: string
  isNarrow: boolean
  onBack: () => void
  children?: ReactNode
}) {
  if (!isNarrow) return null
  return (
    <header className="sticky top-0 z-10 flex h-11 shrink-0 items-center gap-3 border-b border-border bg-card px-4">
      <Button type="button" variant="ghost" size="sm" onClick={onBack} data-testid="inbox-back" className="px-1.5">
        <ArrowLeft className="size-3.5" aria-hidden />
        <span>Back</span>
      </Button>
      <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{children ?? label}</span>
    </header>
  )
}

/** One track of the brief's repo, linking to its own issues on the Issues view. */
function BriefTrackLink({ row }: { row: ReturnType<typeof briefTracks>[number] }) {
  return (
    <a
      href={row.href}
      data-testid="brief-track"
      data-track-id={row.id}
      className="flex min-w-0 items-center gap-2.5 rounded-md px-2 py-1.5 text-[12.5px] leading-5 text-foreground no-underline transition-colors hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
    >
      <span
        className={cn(
          'size-2 shrink-0 rounded-full',
          row.tone === 'live' && 'bg-[var(--color-live)]',
          row.tone === 'attn' && 'bg-[var(--color-attn)]',
          row.tone === 'risk' && 'bg-destructive',
          row.tone === 'muted' && 'bg-muted-foreground/45',
        )}
        data-tone={row.tone}
        aria-hidden
      />
      <span className="min-w-0 flex-1 truncate">{row.name}</span>
      {row.status && <span className="shrink-0 text-[11px] whitespace-nowrap tabular-nums text-muted-foreground">{row.status}</span>}
    </a>
  )
}

function BriefPane({
  item,
  isNarrow,
  refreshing,
  refreshError,
  onBack,
  onRefresh,
}: {
  item: InboxBriefItem
  isNarrow: boolean
  refreshing: boolean
  refreshError?: string
  onBack: () => void
  onRefresh?: () => void
}) {
  const product = item.product
  const stale = briefStale(product)
  const briefClock = formatBriefTime(product.updated_at)
  const tracks = briefTracks(product)
  const clock = refreshing
    ? `Brief · ${briefClock} · writing new brief…`
    : stale
      ? `Brief · ${briefClock} · daily run missed`
      : product.updated_at
        ? `Brief · ${briefClock}`
        : 'Brief · not yet generated'

  return (
    <div data-testid="brief-pane" data-repo={item.repo} className="flex h-full min-h-0 flex-col overflow-y-auto bg-background">
      <PaneHeader label={product.product_name || item.repo} isNarrow={isNarrow} onBack={onBack}>
        {product.product_name || item.repo}
      </PaneHeader>
      <div className="mx-auto flex w-full max-w-[760px] flex-col gap-4 px-5 py-5 max-sm:px-4">
        <header className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
            <Badge variant="outline" className="text-[10.5px]">
              Briefing
            </Badge>
            <span
              data-testid="brief-clock"
              data-stale={stale ? 'true' : undefined}
              className={cn('tabular-nums', stale && !refreshing ? 'text-[var(--color-attn)]' : 'text-muted-foreground')}
              title={formatPTTooltip(product.updated_at) || 'Daily auto-brief at 6:15 AM PT'}
            >
              {clock}
            </span>
            {!refreshing && !refreshError && product.deltas_since_summary > 0 && (
              <span data-testid="brief-deltas">· {product.deltas_since_summary} updates since</span>
            )}
          </div>
          <h2 className="m-0 text-[19px] leading-snug font-semibold tracking-tight text-foreground">
            <span data-testid="brief-name">{product.product_name || item.repo}</span>
            {product.is_platform && (
              <span className="ml-2 align-middle text-[10px] font-semibold tracking-wider text-muted-foreground uppercase">Platform</span>
            )}
          </h2>
          {onRefresh && (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="brief-refresh"
                aria-label={`Refresh ${product.product_name || item.repo} brief`}
                disabled={refreshing}
                onClick={onRefresh}
              >
                {refreshing ? <RefreshCw size={12} className="motion-safe:animate-spin" aria-hidden /> : <ScrollText size={12} aria-hidden />}
                <span>{refreshing ? 'Refreshing…' : 'Refresh brief'}</span>
              </Button>
              {refreshError && !refreshing && (
                <span className="inline-flex items-center gap-1 text-[12px] text-[var(--color-risk)]" data-testid="brief-refresh-error">
                  Couldn&apos;t refresh
                  <button
                    type="button"
                    className="cursor-pointer border-0 bg-transparent p-0 text-[12px] text-[var(--color-risk)] underline hover:opacity-80"
                    onClick={onRefresh}
                  >
                    Retry
                  </button>
                </span>
              )}
            </div>
          )}
        </header>

        <p
          data-testid="brief-headline"
          className={cn('m-0 text-[14px] leading-6 text-foreground transition-opacity', refreshing && 'opacity-60')}
        >
          {product.headline || 'No brief published yet.'}
        </p>

        <section aria-label="Track scopes" className="flex flex-col gap-0.5">
          <h3 className="m-0 px-2 pb-1 text-[10.5px] font-semibold tracking-wider text-muted-foreground uppercase">Tracks</h3>
          {tracks.length === 0 ? (
            <p data-testid="brief-tracks-empty" className="m-0 px-2 py-1 text-[12px] text-muted-foreground">
              No active tracks right now.
            </p>
          ) : (
            <div data-testid="brief-tracks" className="flex flex-col rounded-lg border border-border bg-card p-1">
              {tracks.map((row) => (
                <BriefTrackLink key={row.id} row={row} />
              ))}
            </div>
          )}
        </section>

        <p className="m-0 text-[11.5px] leading-5 text-muted-foreground">
          {product.merged_24h} {product.merged_24h === 1 ? 'PR' : 'PRs'} today · {product.closed_24h} closed
        </p>
      </div>
    </div>
  )
}

function ArtifactPane({
  item,
  isNarrow,
  onBack,
  onOpenSession,
}: {
  item: InboxArtifactItem
  isNarrow: boolean
  onBack: () => void
  onOpenSession: (targetName: string) => void
}) {
  const meta = artifactMeta(item)
  return (
    <div data-testid="artifact-pane" data-key={item.key} className="flex h-full min-h-0 flex-col overflow-hidden bg-background">
      <PaneHeader label={artifactHeadline(item)} isNarrow={isNarrow} onBack={onBack}>
        {artifactHeadline(item)}
      </PaneHeader>
      <div data-testid="artifact-scroll" className="flex h-full min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 py-5 max-sm:px-4">
        <header className="flex flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
            <Badge variant="outline" className="text-[10.5px]">
              Discussion artifact
            </Badge>
            <span className="font-mono tabular-nums">{meta.age}</span>
            <span>·</span>
            <span className="min-w-0 truncate" data-testid="artifact-session">
              {meta.repo} · {meta.harness}
            </span>
          </div>
          <h2 data-testid="artifact-title" className="m-0 text-[17px] leading-snug font-semibold tracking-tight text-foreground">
            {artifactHeadline(item)}
          </h2>
          <p className="m-0 text-[12px] leading-5 text-muted-foreground">
            Display only: a widget never resolves a gate. Replying sends a normal message to the session.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {item.sessionUrl ? (
              <Button type="button" variant="outline" size="sm" data-testid="artifact-open-session" onClick={() => onOpenSession(item.targetName)}>
                <ExternalLink className="size-3.5" aria-hidden />
                <span>Open session</span>
              </Button>
            ) : null}
          </div>
        </header>
        <WidgetList widgets={item.widgets.map((w) => w.widget)} />
      </div>
    </div>
  )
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
  onSettings,
  refreshingBriefs,
  briefRefreshErrors,
  repoHues,
  onSelect,
  onBack,
  onOpenSession,
  onDetail,
  onRefreshBrief,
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
  const artifacts = data.artifacts
  const briefs = data.briefs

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
          ) : selected.kind === 'brief' ? (
            <BriefPane
              item={selected.item}
              isNarrow={isNarrow}
              refreshing={refreshingBriefs?.has(selected.item.repo) ?? false}
              refreshError={briefRefreshErrors?.[selected.item.repo]}
              onBack={onBack}
              onRefresh={onRefreshBrief ? () => onRefreshBrief(selected.item.repo) : undefined}
            />
          ) : selected.kind === 'artifact' ? (
            <ArtifactPane item={selected.item} isNarrow={isNarrow} onBack={onBack} onOpenSession={onOpenSession} />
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
