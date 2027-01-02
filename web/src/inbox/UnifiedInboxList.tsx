// The unified inbox list: Needs Decision on top, then the reading sections in
// the order inboxUnifiedModel.ts fixes. Each reading section maps its items
// through UnifiedInboxRow, which renders by the item's kind. The collapsible
// Answered state belongs to the caller, so it survives the list unmounting (a
// phone shows the list or the pane, never both).
import type { CSSProperties, ReactNode } from 'react'
import { AlertTriangle, Check, CheckCircle2, ChevronDown, ChevronRight, GitPullRequest, MessageSquare, RefreshCw, ScrollText, Settings } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { InboxRow } from '../views/NeedsView'
import { AgyStar } from '../shell/Emblem'
import { FeedButton } from '../shell/FeedButton'
import { PushNotificationBell } from '../shell/PushNotificationControl'
import type { WebPushHandle } from '../hooks/useWebPush'
import type { LeadRow } from '../types'
import { formatBriefTime, resolveProductDisplayName } from '../views/homeScopesModel'
import type { ReviewLinkIndex } from '../lib/reviewLinks'
import { reviewForInboxItem } from '../lib/reviewLinks'
import { OpenReviewAction } from '../components/OpenReviewAction'
import type { HomeInboxData, HomeInboxSectionId, HomeInboxSelection, InboxArtifactItem, InboxArtifactRow, InboxBriefItem, InboxOutcomeItem, InboxUpdateItem } from './inboxUnifiedModel'
import {
  alertInboxSeverity,
  askKey,
  artifactHeadline,
  artifactMeta,
  briefStale,
  emptySectionCopy,
  gatePillLabel,
  HOME_INBOX_SECTION_LABELS,
  inboxRelativeTime,
  outcomeUnreadReaders,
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
  /** Whether the "Withdrawn by owner" strip is expanded; collapsed by default. */
  withdrawnOpen: boolean
  onToggleWithdrawn: () => void
  /** 1-tap dismiss of the withdrawn strip for this session. */
  onDismissWithdrawn: () => void
  /** Repos whose brief is being rewritten right now. */
  refreshingBriefs?: ReadonlySet<string>
  /** Per-repo brief refresh failure copy. */
  briefRefreshErrors?: Record<string, string>
  /** Repo name -> OKLCH hue in degrees, the same hue the sidebar gives that repo. */
  repoHues?: Record<string, number>
  /** Lead rows, for a configured display_name on a brief's product label. Display only. */
  leads?: LeadRow[]
  /** A reading pane shares this view with the list: the list carries the rule between them. */
  divided?: boolean
  /** Which edge of the list the pane is on. Defaults to `right`. */
  dividedFrom?: 'right' | 'below'
  /**
   * Whether to render the Home title bar ("Home", today, Feed, bell, Settings). Off where the
   * list sits inside chrome that already carries those: the rail's own header, and the main
   * view's own bar beside it.
   */
  titleBar?: boolean
  onSelect: (key: string) => void
  /** Re-runs the daily brief for one repo (`POST /api/scopes/<repo>/refresh`). */
  onRefreshBrief?: (repo: string) => void
  /** The published reviews, by owning session: an artifact row offers Open review when its session has one. */
  reviewLinks?: ReviewLinkIndex
  onOpenReview?: (artifactId: string) => void
  /**
   * Marks a published artifact reviewed (client-side, lib/feedDock.ts): its row
   * leaves the Inbox and the artifact stays in `#/artifacts`. Nothing is sent.
   */
  onDoneArtifact?: (artifactId: string) => void
}

/** A reading row of the list: anything selectable that is not a gate. */
export type UnifiedInboxReadingItem = InboxArtifactRow | InboxBriefItem | InboxUpdateItem

export interface UnifiedInboxRowProps {
  item: UnifiedInboxReadingItem
  selected: HomeInboxSelection
  repoHues?: Record<string, number>
  /** Lead rows, for a configured display_name on a brief's product label. Display only. */
  leads?: LeadRow[]
  refreshingBriefs?: ReadonlySet<string>
  briefRefreshErrors?: Record<string, string>
  onSelect: (key: string) => void
  onRefreshBrief?: (repo: string) => void
  /** The published reviews, by owning session: an artifact row offers Open review when its session has one. */
  reviewLinks?: ReviewLinkIndex
  onOpenReview?: (artifactId: string) => void
  /** Marks a published artifact reviewed: Done on its row. */
  onDoneArtifact?: (artifactId: string) => void
}

/** Selected border, else a hover rule: every reading row shares this tone. */
const rowTone = (isSelected: boolean): string => (isSelected ? 'border-input bg-muted' : 'hover:border-border hover:bg-accent/40')

function UpdateKindIcon({ item }: { item: InboxUpdateItem }) {
  if (item.alert) {
    const error = alertInboxSeverity(item.alert) === 'error'
    return <AlertTriangle className={cn('size-3.5 shrink-0', error ? 'text-destructive' : 'text-[var(--color-attn)]')} aria-hidden />
  }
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

/**
 * The row's button. `markTop` is the leading mark's top offset: each kind sits
 * its mark against its own first line (the artifact dot lower, an update's icon
 * higher), so the caller names it rather than share one.
 */
function RowButton({
  isSelected,
  onClick,
  mark,
  markTop,
  className,
  children,
}: {
  isSelected: boolean
  onClick: () => void
  mark: ReactNode
  /** Tailwind top-margin utility for the leading mark. */
  markTop: string
  className?: string
  children: ReactNode
}) {
  return (
    <button
      type="button"
      className={cn(
        'flex w-full cursor-pointer items-start gap-2.5 rounded-lg border-0 bg-transparent px-2.5 py-2 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
        className,
      )}
      aria-current={isSelected ? 'true' : undefined}
      onClick={onClick}
    >
      <span className={`${markTop} flex size-4 shrink-0 items-center justify-center`}>{mark}</span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">{children}</span>
    </button>
  )
}

/**
 * One reading row, rendered by its kind. The testid, the data attributes and
 * the class strings are the e2e gates' contract: change them there too.
 */
export function UnifiedInboxRow({ item, selected, repoHues, leads = [], refreshingBriefs, briefRefreshErrors, onSelect, onRefreshBrief, reviewLinks, onOpenReview, onDoneArtifact }: UnifiedInboxRowProps) {
  const isSelected = selected.kind === item.kind && selected.key === item.key
  if (item.kind === 'published') {
    // A published artifact: a stored file set, not a session's widget. It opens beside its
    // owning session in the Artifact pane; Done is the one action, and it is the client's alone.
    const age = inboxRelativeTime(item.createdAt)
    return (
      <div
        className={cn('mb-1 flex items-center rounded-lg border border-transparent transition-colors', rowTone(isSelected))}
        data-selected={isSelected ? 'true' : undefined}
        data-testid="inbox-published-artifact-row"
        data-key={item.key}
        data-artifact-id={item.artifactId}
        data-repo={item.repo}
      >
        <RowButton isSelected={isSelected} onClick={() => onSelect(item.key)} mark={<ArtifactDot harness="opencode" hue={repoHues?.[item.repo]} />} markTop="mt-1" className="min-w-0 flex-1">
          <span className="line-clamp-2 text-[12.5px] leading-4.5 font-medium text-foreground">{item.title}</span>
          <span className="flex min-w-0 items-center gap-1.5 text-[11px] leading-4 text-muted-foreground">
            <span className="min-w-0 truncate">
              {item.repo} · Published
            </span>
            {age && (
              <>
                <span aria-hidden>·</span>
                <span className="shrink-0 font-mono tabular-nums">{age}</span>
              </>
            )}
          </span>
        </RowButton>
        {onDoneArtifact && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="mr-1.5 h-7 max-md:h-[36px] shrink-0 gap-1 px-2 text-[11px] text-muted-foreground hover:text-foreground"
            data-testid="inbox-artifact-done"
            aria-label={`Mark ${item.title} reviewed`}
            title="Done: it leaves the Inbox and stays in Artifacts"
            onClick={() => onDoneArtifact(item.artifactId)}
          >
            <Check size={11} aria-hidden />
            <span className="max-sm:hidden">Done</span>
          </Button>
        )}
      </div>
    )
  }
  if (item.kind === 'artifact') {
    const meta = artifactMeta(item)
    return (
      <div
        // A row beside its action: the button takes the rest of the width, so an Open
        // review action (only when this session has a review) sits at the trailing edge.
        className={cn('mb-1 flex items-center rounded-lg border border-transparent transition-colors', rowTone(isSelected))}
        data-selected={isSelected ? 'true' : undefined}
        data-testid="inbox-artifact-row"
        data-key={item.key}
        data-harness={item.harness}
      >
        <RowButton
          isSelected={isSelected}
          onClick={() => onSelect(item.key)}
          mark={<ArtifactDot harness={item.harness} hue={repoHues?.[item.repo]} />}
          markTop="mt-1"
          className="min-w-0 flex-1"
        >
          <span className="line-clamp-2 text-[12.5px] leading-4.5 font-medium text-foreground">{artifactHeadline(item)}</span>
          <span className="flex min-w-0 items-center gap-1.5 text-[11px] leading-4 text-muted-foreground">
            {item.harness === 'agy' && <AgyStar size={9} className="shrink-0 text-muted-foreground" />}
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
        </RowButton>
        {onOpenReview && (
          <OpenReviewAction
            subtle
            review={reviewLinks ? reviewForInboxItem(reviewLinks, item) : null}
            onOpenReview={onOpenReview}
            testId="inbox-row-open-review"
            className="mr-1.5 shrink-0 gap-1 px-1.5 text-[11px] text-muted-foreground hover:text-foreground max-sm:hidden"
          />
        )}
      </div>
    )
  }
  if (item.kind === 'brief') {
    const refreshing = refreshingBriefs?.has(item.repo) ?? false
    const refreshError = briefRefreshErrors?.[item.repo]
    const stale = briefStale(item.product)
    const name = resolveProductDisplayName(item.repo, [item.product], leads)
    return (
      <div
        className={cn('mb-1 flex items-center rounded-lg border border-transparent transition-colors', rowTone(isSelected))}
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
            <span className="line-clamp-1 text-[12.5px] leading-4.5 font-medium text-foreground">{name}</span>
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
  }
  const alertSeverity = item.alert ? alertInboxSeverity(item.alert) : null
  const alertError = alertSeverity === 'error'
  return (
    <div
      className={cn(
        'mb-1 flex flex-col rounded-lg border transition-colors',
        alertError
          ? isSelected
            ? 'border-destructive/60 bg-muted'
            : 'border-[var(--risk-border)] bg-[var(--risk-bg)]'
          : cn('border-transparent', rowTone(isSelected)),
      )}
      data-selected={isSelected ? 'true' : undefined}
      data-testid="inbox-update-row"
      data-key={item.key}
      data-id={item.id}
      data-alert={alertSeverity ?? undefined}
    >
      <RowButton isSelected={isSelected} onClick={() => onSelect(item.key)} mark={<UpdateKindIcon item={item} />} markTop="mt-0.5">
        <span className="line-clamp-2 text-[12.5px] leading-4.5 font-medium text-foreground">{item.title}</span>
        <span className="flex min-w-0 items-center gap-1.5 text-[11px] leading-4 text-muted-foreground">
          <span className="min-w-0 truncate">{item.meta}</span>
          {item.age && (
            <>
              <span aria-hidden>·</span>
              <span className="shrink-0 font-mono tabular-nums">{item.age}</span>
            </>
          )}
        </span>
      </RowButton>
    </div>
  )
}

/**
 * One accepted-outcome row. Urgent rows (Red Zone / invalidated premise) carry
 * the risk treatment and sit above High rows; each non-founder reader's unread
 * badge renders independently from `read_states`.
 */
export function OutcomeRow({
  item,
  selected,
  onSelect,
}: {
  item: InboxOutcomeItem
  selected: HomeInboxSelection
  onSelect: (key: string) => void
}) {
  const isSelected = selected.kind === 'outcome' && selected.key === item.key
  const urgent = item.priority === 'urgent'
  const age = inboxRelativeTime(item.at)
  const unread = outcomeUnreadReaders(item)
  return (
    <div
      className={cn(
        'mb-1 flex items-center rounded-lg border transition-colors',
        urgent
          ? isSelected
            ? 'border-[var(--risk-border)] bg-muted'
            : 'border-[var(--risk-border)] bg-[var(--risk-bg)]'
          : rowTone(isSelected),
      )}
      data-selected={isSelected ? 'true' : undefined}
      data-testid="inbox-outcome-row"
      data-key={item.key}
      data-outcome-key={item.outcomeKey}
      data-bead={item.bead}
      data-priority={item.priority}
      data-tier={item.tier}
    >
      <RowButton
        isSelected={isSelected}
        onClick={() => onSelect(item.key)}
        mark={
          urgent ? (
            <AlertTriangle className="size-3.5 shrink-0 text-[var(--color-risk)]" aria-hidden />
          ) : (
            <CheckCircle2 className="size-3.5 shrink-0 text-[var(--color-live)]" aria-hidden />
          )
        }
        markTop="mt-0.5"
      >
        <span className="flex min-w-0 items-start gap-1.5">
          <span className="line-clamp-2 min-w-0 flex-1 text-[12.5px] leading-4.5 font-medium text-foreground">{item.title}</span>
          <Badge
            variant="outline"
            className={cn('shrink-0 text-[10px]', urgent && 'border-[var(--risk-border)] text-[var(--color-risk)]')}
          >
            {urgent ? 'Urgent' : 'High'}
          </Badge>
        </span>
        <span className="flex min-w-0 flex-wrap items-center gap-1.5 text-[11px] leading-4 text-muted-foreground">
          <span className="min-w-0 truncate">{item.modeLabel}</span>
          {item.bead && (
            <>
              <span aria-hidden>·</span>
              <span className="min-w-0 truncate font-mono text-[10.5px]">{item.bead}</span>
            </>
          )}
          {age && (
            <>
              <span aria-hidden>·</span>
              <span className="shrink-0 font-mono tabular-nums">{age}</span>
            </>
          )}
          {unread.map((reader) => (
            <span
              key={reader}
              data-testid="inbox-outcome-reader-badge"
              data-reader={reader}
              title={`${reader} has not read this outcome`}
              className="shrink-0 rounded-full border border-border px-1.5 font-mono text-[10px] leading-4 text-foreground"
            >
              {reader} unread
            </span>
          ))}
        </span>
      </RowButton>
    </div>
  )
}

/** Section heading with its count badge. */
function SectionHeading({ label, count, className }: { label: string; count: number; className?: string }) {
  return (
    <div className={cn('flex items-center gap-2 px-2 pb-1.5', className)}>
      <h2 className="m-0 text-[10.5px] font-semibold tracking-wider text-muted-foreground uppercase">{label}</h2>
      <Badge variant="outline" className="text-[10.5px]">
        {count}
      </Badge>
    </div>
  )
}

/** A reading section: its heading, an empty line, or one UnifiedInboxRow per item. */
function ReadingSection({
  section,
  label,
  items,
  emptyCopy,
  ...row
}: {
  section: HomeInboxSectionId
  label: string
  items: UnifiedInboxReadingItem[]
  emptyCopy: string
} & Omit<UnifiedInboxRowProps, 'item'>) {
  return (
    <section aria-label={label} data-testid={`inbox-section-${section}`} data-section={section} className="mt-3 border-t border-border pt-2.5">
      <SectionHeading label={label} count={items.length} />
      {items.length === 0 ? (
        <p className="m-0 px-2 py-1 text-[12px] text-muted-foreground">{emptyCopy}</p>
      ) : (
        items.map((item) => <UnifiedInboxRow key={item.key} item={item} {...row} />)
      )}
    </section>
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
  withdrawnOpen,
  onToggleWithdrawn,
  onDismissWithdrawn,
  refreshingBriefs,
  briefRefreshErrors,
  repoHues,
  leads = [],
  divided = false,
  dividedFrom = 'right',
  titleBar = true,
  onSelect,
  onRefreshBrief,
  reviewLinks,
  onOpenReview,
  onDoneArtifact,
}: UnifiedInboxListProps) {
  const selectedGateId = selected.kind === 'gate' ? selected.item.id : null
  const outcomes = data.outcomes ?? []
  const urgentOutcomes = outcomes.filter((item) => item.priority === 'urgent')
  const highOutcomes = outcomes.filter((item) => item.priority === 'high')
  // The bucket is stated, not inferred from the tone: a withdrawn row is muted, but it is not answered.
  const gateRow = (tone: 'risk' | 'muted', bucket?: 'withdrawn') => (item: (typeof data.priority)[number]) => (
    <InboxRow key={item.id} item={item} selectedId={selectedGateId} onSelect={(id) => onSelect(askKey(id))} tone={tone} bucket={bucket} />
  )

  return (
    <nav
      className={cn(
        'am-needs__list flex min-h-0 min-w-0 flex-col overflow-y-auto bg-card p-3',
        divided && (dividedFrom === 'below' ? 'border-b border-border' : 'border-r border-border'),
      )}
      aria-label="Inbox"
      data-testid="inbox-list"
    >
      {titleBar && (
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
      )}
      {demoBanner}

      <section aria-label="Needs Decision" data-testid="inbox-section-decisions" data-section="decisions">
        <SectionHeading label="Needs Decision" count={data.gateCount} className="pt-2" />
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
            {data.priority.length > 0 && (
              <section aria-label="Needs Decision" data-testid="inbox-priority">
                {data.priority.map(gateRow('risk'))}
              </section>
            )}
          </>
        )}
        {urgentOutcomes.length > 0 && (
          <section aria-label="Urgent outcomes" data-testid="inbox-outcomes-urgent">
            <SectionHeading label="Urgent outcomes" count={urgentOutcomes.length} className="pt-1" />
            {urgentOutcomes.map((item) => (
              <OutcomeRow key={item.key} item={item} selected={selected} onSelect={onSelect} />
            ))}
          </section>
        )}
        {highOutcomes.length > 0 && (
          <section aria-label="High-priority outcomes" data-testid="inbox-outcomes-high">
            <SectionHeading label="High-priority outcomes" count={highOutcomes.length} className="pt-1" />
            {highOutcomes.map((item) => (
              <OutcomeRow key={item.key} item={item} selected={selected} onSelect={onSelect} />
            ))}
          </section>
        )}
        {(data.withdrawn || []).length > 0 && (
          <section aria-label="Withdrawn by owner" data-testid="inbox-withdrawn" className="mt-2">
            <div className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 hover:bg-accent/40">
              <button
                type="button"
                className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 border-0 bg-transparent p-0 text-left"
                aria-expanded={withdrawnOpen}
                onClick={onToggleWithdrawn}
                data-testid="inbox-withdrawn-toggle"
              >
                {withdrawnOpen ? (
                  <ChevronDown className="size-3.5 text-muted-foreground" aria-hidden />
                ) : (
                  <ChevronRight className="size-3.5 text-muted-foreground" aria-hidden />
                )}
                <span className="text-[10.5px] font-semibold tracking-wider text-muted-foreground uppercase">
                  Withdrawn by owner
                </span>
                <Badge variant="outline" className="text-[10.5px]">
                  {(data.withdrawn || []).length}
                </Badge>
              </button>
              <button
                type="button"
                className="shrink-0 cursor-pointer rounded px-1.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
                aria-label="Dismiss withdrawn asks for this session"
                title="Dismiss for this session"
                data-testid="inbox-withdrawn-dismiss"
                onClick={onDismissWithdrawn}
              >
                Dismiss
              </button>
            </div>
            {withdrawnOpen && (data.withdrawn || []).map(gateRow('muted', 'withdrawn'))}
          </section>
        )}
        {data.waiting.length > 0 && (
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
                {data.waiting.length}
              </Badge>
            </button>
            {answeredOpen && data.waiting.map(gateRow('muted'))}
          </section>
        )}
      </section>

      <ReadingSection
        section="discussions"
        label={HOME_INBOX_SECTION_LABELS.discussions}
        items={data.artifacts}
        emptyCopy={emptySectionCopy('discussions')}
        selected={selected}
        repoHues={repoHues}
        onSelect={onSelect}
        reviewLinks={reviewLinks}
        onOpenReview={onOpenReview}
        onDoneArtifact={onDoneArtifact}
      />
      <ReadingSection
        section="briefings"
        label={HOME_INBOX_SECTION_LABELS.briefings}
        items={data.briefs}
        emptyCopy={emptySectionCopy('briefings')}
        selected={selected}
        repoHues={repoHues}
        leads={leads}
        refreshingBriefs={refreshingBriefs}
        briefRefreshErrors={briefRefreshErrors}
        onSelect={onSelect}
        onRefreshBrief={onRefreshBrief}
      />
      {(data.alerts || []).length > 0 && (
        <ReadingSection
          section="alerts"
          label={HOME_INBOX_SECTION_LABELS.alerts}
          items={data.alerts}
          emptyCopy={emptySectionCopy('alerts')}
          selected={selected}
          onSelect={onSelect}
        />
      )}
      <ReadingSection
        section="updates"
        label={HOME_INBOX_SECTION_LABELS.updates}
        items={data.updates}
        emptyCopy={emptySectionCopy('updates')}
        selected={selected}
        onSelect={onSelect}
      />
    </nav>
  )
}
