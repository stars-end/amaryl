import { Fragment, useEffect, useMemo, useState, type MouseEvent } from 'react'
import type { StrategySection } from '../../app/route'
import { Badge, type BadgeProps } from '@/components/ui/badge'
import { cn } from '@/lib/utils'
import type { ClosedItem, CompactIssue, DetailResponse } from '../../types'
import { getDetail } from '../../api'
import { ageLabel, statusLabel } from './labels'
import {
  MAX_DETAIL_FETCHES,
  buildStrategyBoard,
  buildStrategyDiscussion,
  decisionLinksForTopic,
  homeStateLabel,
  participatingHomesFromDetail,
  resumeGuidance,
  sanitizeStrategyCommentText,
  topicStateLabel,
  type HomeState,
  type ParticipatingHome,
  type StrategyDiscussionModel,
  type StrategyTopic,
  type TopicState,
} from './strategyHomesModel'
import {
  strategyDecisionDestinationHref,
  strategyOverviewDestinationHref,
  strategyTopicDestinationHref,
} from '../strategy/strategyIndexModel'

interface DetailLinksState {
  loading: boolean
  unavailable: boolean
  detail: DetailResponse | null
}

interface StrategyHomesProps {
  issues: CompactIssue[]
  closed?: ClosedItem[]
  deferred?: CompactIssue[]
  strategy?: CompactIssue[]
  /** True when the Issues strategy-only filter is active, so the section stays visible while empty. */
  filterActive?: boolean
  onToggleFilter?: () => void
  onOpenDetail: (issueId: string, listIds?: string[]) => void
  /** Opens the read-only Strategy destination (same reader) without changing the existing detail modal read. */
  onOpenStrategy?: (target: StrategyOpenTarget) => void
}

export interface StrategyOpenTarget {
  section?: StrategySection
  topicId?: string
}

function homeBadgeVariant(state: HomeState | 'none'): BadgeProps['variant'] {
  if (state === 'ready') return 'live'
  if (state === 'duplicate' || state === 'ambiguous' || state === 'unknown' || state === 'stale') return 'attn'
  if (state === 'unavailable') return 'risk'
  return 'outline'
}

function topicBadgeVariant(state: TopicState): BadgeProps['variant'] {
  if (state === 'open') return 'live'
  if (state === 'deferred' || state === 'ambiguous') return 'attn'
  if (state === 'unavailable') return 'risk'
  return 'outline'
}

function updatedText(value?: string | null): string {
  const age = ageLabel(value)
  return age ? `Updated ${age} ago` : 'Update time unknown'
}

function detailStateFor(states: Record<string, DetailLinksState>, topicId: string, capped: boolean): DetailLinksState {
  const existing = states[topicId]
  if (existing) return existing
  return capped
    ? { loading: false, unavailable: true, detail: null }
    : { loading: true, unavailable: false, detail: null }
}

/**
 * Compact read-only strategy discovery rendered above the Issues list.
 *
 * It reuses the board payload and the existing issue detail read; the only
 * interaction is opening an issue in the existing detail modal. There is no
 * bind, send, worker, gate, clipboard or session-launch control here.
 */
export function StrategyHomes({
  issues,
  closed = [],
  deferred = [],
  strategy = [],
  filterActive = false,
  onToggleFilter,
  onOpenDetail,
  onOpenStrategy,
}: StrategyHomesProps) {
  const board = useMemo(
    () => buildStrategyBoard({ issues, closed, deferred, strategy }),
    [issues, closed, deferred, strategy],
  )
  const topicIds = useMemo(
    () => board.topics.slice(0, MAX_DETAIL_FETCHES).map((topic) => topic.id),
    [board],
  )
  const topicIdsKey = topicIds.join('|')
  const [detailStates, setDetailStates] = useState<Record<string, DetailLinksState>>({})

  useEffect(() => {
    let cancelled = false
    const ids = topicIdsKey ? topicIdsKey.split('|') : []
    const initial: Record<string, DetailLinksState> = {}
    for (const id of ids) initial[id] = { loading: true, unavailable: false, detail: null }
    setDetailStates(initial)
    for (const id of ids) {
      getDetail(id)
        .then((detail) => {
          if (cancelled) return
          setDetailStates((prev) => ({
            ...prev,
            [id]: {
              loading: false,
              unavailable: false,
              detail,
            },
          }))
        })
        .catch(() => {
          if (cancelled) return
          setDetailStates((prev) => ({
            ...prev,
            [id]: { loading: false, unavailable: true, detail: null },
          }))
        })
    }
    return () => {
      cancelled = true
    }
    // topicIdsKey is the stable list of topic ids to read details for.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [topicIdsKey])

  const sharedDiscussions = useMemo(() => {
    const out: Array<{
      topic: StrategyTopic
      homes: ParticipatingHome[]
      discussion: StrategyDiscussionModel
    }> = []
    for (const topic of board.topics) {
      const state = detailStates[topic.id]
      if (!state?.detail) continue
      const homes = participatingHomesFromDetail(state.detail, topic.id, board, topic.labels)
      if (homes.length > 1) {
        out.push({
          topic,
          homes,
          discussion: buildStrategyDiscussion({
            topicId: topic.id,
            detail: state.detail,
            labels: topic.labels,
            board,
          }),
        })
      }
    }
    return out
  }, [board, detailStates])
  const sharedTopicIds = useMemo(
    () => new Set(sharedDiscussions.map((item) => item.topic.id)),
    [sharedDiscussions],
  )

  const openStrategyLink = (
    event: MouseEvent<HTMLAnchorElement>,
    target: StrategyOpenTarget,
  ) => {
    if (!onOpenStrategy) return
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return
    event.preventDefault()
    onOpenStrategy(target)
  }

  if (!board.hasAny && !filterActive) return null

  const capped = board.topics.length > MAX_DETAIL_FETCHES
  const allTopicIds = board.topics.map((topic) => topic.id)
  const allLinkedIds = Array.from(
    new Set(
      Object.entries(detailStates).flatMap(([topicId, state]) =>
        state.detail ? decisionLinksForTopic(state.detail, topicId, board).map((link) => link.id) : [],
      ),
    ),
  )

  const renderTopic = (topic: StrategyTopic) => {
    const linkState = detailStateFor(detailStates, topic.id, capped && !topicIds.includes(topic.id))
    const links = linkState.detail ? decisionLinksForTopic(linkState.detail, topic.id, board) : []
    return (
      <li
        key={topic.id}
        data-testid="strategy-topic-row"
        className="rounded-md border border-border bg-card px-2.5 py-2"
      >
        <button
          type="button"
          data-testid="strategy-topic"
          data-topic-id={topic.id}
          data-topic-state={topic.state}
          onClick={() => onOpenDetail(topic.id, allTopicIds)}
          className="flex w-full min-w-0 cursor-pointer flex-wrap items-center gap-2 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          <span
            className="min-w-0 flex-1 truncate text-xs font-medium text-foreground"
            title={sanitizeStrategyCommentText(topic.title)}
          >
            {sanitizeStrategyCommentText(topic.title) || 'Untitled retained topic'}
          </span>
          <Badge variant={topicBadgeVariant(topic.state)} data-testid="strategy-topic-state">
            {topicStateLabel(topic.state)}
          </Badge>
          <span className="font-mono text-[10.5px] text-muted-foreground">
            {statusLabel(topic.status) || 'open'}
          </span>
          <span className="font-mono text-[10.5px] text-muted-foreground">
            {ageLabel(topic.updated_at || topic.closed_at) || '—'}
          </span>
        </button>
        <p className="mt-1 text-[11px] leading-4 text-muted-foreground">{topic.stateDetail}</p>
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5" data-testid="strategy-topic-links">
          {linkState.loading && (
            <span className="text-[11px] text-muted-foreground" data-testid="strategy-links-loading">
              Loading linked decisions…
            </span>
          )}
          {linkState.unavailable && (
            <span className="text-[11px] text-destructive" data-testid="strategy-links-unavailable">
              Linked decisions unavailable.
            </span>
          )}
          {!linkState.loading && !linkState.unavailable && links.length === 0 && (
            <span className="text-[11px] text-muted-foreground" data-testid="strategy-links-empty">
              No linked decisions.
            </span>
          )}
          {links.map((link) => (
            <Fragment key={link.id}>
              <button
                type="button"
                data-testid="strategy-linked-decision"
                data-decision-id={link.id}
                data-decision-status={link.status.toLowerCase()}
                onClick={() => onOpenDetail(link.id, allLinkedIds.length ? allLinkedIds : [link.id])}
                className="inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-sm border border-border bg-secondary px-2 py-0.5 text-[11px] text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                <span className="min-w-0 max-w-[18rem] truncate" title={sanitizeStrategyCommentText(link.title)}>
                  {sanitizeStrategyCommentText(link.title)}
                </span>
                <span className="font-mono text-[10px] text-muted-foreground">
                  {statusLabel(link.status) || 'linked'}
                </span>
              </button>
              <a
                href={strategyDecisionDestinationHref()}
                data-testid="strategy-linked-decision-strategy-link"
                data-decision-id={link.id}
                onClick={(event) => openStrategyLink(event, { section: 'decisions' })}
                className="text-[11px] text-muted-foreground underline underline-offset-2 hover:text-foreground"
              >
                Decisions
              </a>
            </Fragment>
          ))}
          <a
            href={strategyTopicDestinationHref(topic.id)}
            data-testid="strategy-topic-strategy-link"
            data-topic-id={topic.id}
            onClick={(event) => openStrategyLink(event, { section: 'discussions', topicId: topic.id })}
            className="text-[11px] text-foreground underline underline-offset-2"
          >
            Open in Strategy
          </a>
        </div>
      </li>
    )
  }

  const renderSharedTopic = (
    topic: StrategyTopic,
    homes: ParticipatingHome[],
    discussion: StrategyDiscussionModel,
  ) => {
    const latest = discussion.latestSynthesis
    const summaryLine = latest
      ? `Latest synthesis: ${latest.summary || 'summary missing'}`
      : 'No synthesis yet'
    const contributionLine = latest
      ? `${discussion.incrementalCaptures.length} contribution${discussion.incrementalCaptures.length === 1 ? '' : 's'} since synthesis`
      : `${discussion.captures.length} contribution${discussion.captures.length === 1 ? '' : 's'}`
    return (
      <li
        key={topic.id}
        data-testid="strategy-shared-topic-row"
        data-topic-id={topic.id}
        data-participating-homes={homes.map((home) => home.id).join(' ')}
        className="min-w-0 rounded-md border border-border bg-card px-2.5 py-2"
      >
        <button
          type="button"
          data-testid="strategy-topic"
          data-topic-id={topic.id}
          data-topic-state={topic.state}
          data-shared="true"
          onClick={() => onOpenDetail(topic.id, allTopicIds)}
          className="flex w-full min-w-0 cursor-pointer flex-wrap items-center gap-2 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          <span
            className="min-w-0 flex-1 truncate text-xs font-medium text-foreground"
            title={sanitizeStrategyCommentText(topic.title)}
          >
            {sanitizeStrategyCommentText(topic.title) || 'Untitled shared topic'}
          </span>
          <Badge variant={topicBadgeVariant(topic.state)} data-testid="strategy-topic-state">
            {topicStateLabel(topic.state)}
          </Badge>
          <span className="font-mono text-[10.5px] text-muted-foreground">
            {statusLabel(topic.status) || 'open'}
          </span>
          <span className="font-mono text-[10.5px] text-muted-foreground">
            {ageLabel(topic.updated_at || topic.closed_at) || '—'}
          </span>
        </button>
        <div data-testid="strategy-shared-homes" className="mt-1.5 flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="text-[11px] text-muted-foreground">Participating homes:</span>
          {homes.map((home) => (
            <span
              key={home.id}
              data-testid="strategy-shared-home"
              data-home-id={home.id}
              data-home-domain={home.domain}
              className="inline-flex max-w-full min-w-0 items-center rounded-sm border border-border bg-secondary px-2 py-0.5 text-[11px] text-foreground"
            >
              <span className="min-w-0 break-words">{home.name}</span>
            </span>
          ))}
        </div>
        <p data-testid="strategy-shared-summary" className="mt-1 break-words text-[11px] leading-4 text-muted-foreground">
          {summaryLine} · {contributionLine}
          {discussion.dissentCaptures.length > 0
            ? ` · Dissent: ${discussion.dissentCaptures.length}`
            : ''}
          {discussion.malformedCount > 0 ? ` · Malformed: ${discussion.malformedCount}` : ''}
          {discussion.latestCoverage?.warning ? ' · Coverage mismatch' : ''}
        </p>
        <p className="mt-0.5 text-[11px] leading-4 text-muted-foreground">
          Shown once for every linked home; open to read the full shared discussion.
        </p>
        <div className="mt-1 flex flex-wrap items-center gap-2">
          <a
            href={strategyTopicDestinationHref(topic.id)}
            data-testid="strategy-topic-strategy-link"
            data-topic-id={topic.id}
            data-shared="true"
            onClick={(event) => openStrategyLink(event, { section: 'discussions', topicId: topic.id })}
            className="text-[11px] text-foreground underline underline-offset-2"
          >
            Open in Strategy
          </a>
        </div>
      </li>
    )
  }

  return (
    <section
      data-testid="strategy-homes"
      aria-labelledby="strategy-homes-title"
      className="shrink-0 border-b border-border bg-card/40 px-5 py-3 max-sm:px-3"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 id="strategy-homes-title" className="text-xs font-semibold tracking-tight text-foreground">
            Strategy homes
          </h2>
          <p className="mt-0.5 text-[11px] leading-4 text-muted-foreground">
            Read-only view of Beads-backed strategy continuity. Open a record to reuse the existing issue detail, or follow its direct link into the Strategy destination.
          </p>
        </div>
        {onToggleFilter && (
          <button
            type="button"
            data-testid="strategy-filter-toggle"
            aria-pressed={filterActive}
            onClick={onToggleFilter}
            className={cn(
              'inline-flex h-7 shrink-0 cursor-pointer items-center rounded-md border px-2.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
              filterActive
                ? 'border-[var(--color-accent-border)] bg-accent text-accent-foreground'
                : 'border-border bg-card text-muted-foreground hover:text-foreground',
            )}
          >
            Strategy only
          </button>
        )}
      </div>

      {!board.hasAny ? (
        <p data-testid="strategy-empty" className="mt-2 text-[11.5px] text-muted-foreground">
          No strategy records yet. Records labeled as a strategy home or retained topic appear here after a refresh.
        </p>
      ) : (
        <>
          {sharedDiscussions.length > 0 && (
            <article
              data-testid="strategy-shared-topics"
              className="mt-2.5 min-w-0 rounded-lg border border-border bg-card px-3 py-2.5"
            >
              <header>
                <h3 className="text-[13px] font-semibold text-foreground">Shared strategy discussions</h3>
                <p className="text-[11px] leading-4 text-muted-foreground">
                  Linked to more than one strategy home; each shared topic is shown once with every participating home.
                </p>
              </header>
              <ul className="mt-1.5 flex flex-col gap-1.5">
                {sharedDiscussions.map(({ topic, homes, discussion }) => renderSharedTopic(topic, homes, discussion))}
              </ul>
            </article>
          )}
          <div className="mt-2.5 grid gap-2.5 lg:grid-cols-2 2xl:grid-cols-3">
          {board.domains.map((group) => {
            const visibleTopics = group.topics.filter((topic) => !sharedTopicIds.has(topic.id))
            const visibleOpenCount = visibleTopics.filter((topic) => topic.state === 'open').length
            return (
              <article
                key={group.domain}
                data-testid="strategy-home"
                data-domain={group.domain}
                data-home-state={group.state}
                className="flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-card px-3 py-2.5"
              >
                <header className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="truncate text-[13px] font-semibold text-foreground" data-testid="strategy-home-domain">
                      {group.domain}
                    </span>
                    <Badge variant={homeBadgeVariant(group.state)} data-testid="strategy-home-state">
                      {homeStateLabel(group.state)}
                    </Badge>
                  </div>
                  <span className="font-mono text-[10.5px] text-muted-foreground" data-testid="strategy-open-count">
                    {visibleOpenCount} open retained {visibleOpenCount === 1 ? 'topic' : 'topics'}
                  </span>
                </header>

                {group.homes.length === 0 ? (
                  <p data-testid="strategy-home-missing" className="text-[11px] leading-4 text-muted-foreground">
                    No strategy home is labeled for {group.domain}. Retained topics stay unbound rather than attaching to a guessed home.
                  </p>
                ) : (
                  <ul className="flex flex-col gap-1.5" data-testid="strategy-home-list">
                    {group.homes.map((home) => (
                      <li key={home.id} className="rounded-md border border-border bg-background/40 px-2.5 py-1.5">
                        <button
                          type="button"
                          data-testid="strategy-home-open"
                          data-home-id={home.id}
                          onClick={() => onOpenDetail(home.id, group.homes.map((h) => h.id))}
                          className="flex w-full min-w-0 cursor-pointer flex-wrap items-center gap-2 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                        >
                          <span
                            className="min-w-0 flex-1 truncate text-xs font-medium text-foreground"
                            title={sanitizeStrategyCommentText(home.title)}
                          >
                            {sanitizeStrategyCommentText(home.title) || 'Untitled strategy home'}
                          </span>
                          <span className="font-mono text-[10.5px] text-muted-foreground">
                            {statusLabel(home.status) || 'open'}
                          </span>
                          <span className="font-mono text-[10.5px] text-muted-foreground">
                            {updatedText(home.updated_at || home.closed_at)}
                          </span>
                        </button>
                        <div className="mt-1">
                          <a
                            href={strategyOverviewDestinationHref()}
                            data-testid="strategy-home-strategy-link"
                            data-home-id={home.id}
                            onClick={(event) => openStrategyLink(event, {})}
                            className="text-[11px] text-muted-foreground underline underline-offset-2 hover:text-foreground"
                          >
                            Open in Strategy
                          </a>
                        </div>
                        {home.state !== 'ready' && (
                          <p className="mt-0.5 text-[11px] leading-4 text-muted-foreground">{home.stateDetail}</p>
                        )}
                      </li>
                    ))}
                  </ul>
                )}

                <div
                  data-testid="strategy-resume"
                  className="rounded-md border border-border bg-secondary px-2.5 py-1.5 text-[11px] leading-4 text-foreground"
                >
                  {resumeGuidance(group.domain, group.state)}
                </div>

                {visibleTopics.length > 0 && (
                  <div>
                    <h3 className="mb-1 text-[11px] font-medium text-muted-foreground">
                      Retained topics (unresolved work and closed/deferred records)
                    </h3>
                    <ul className="flex flex-col gap-1.5">{visibleTopics.map(renderTopic)}</ul>
                  </div>
                )}
              </article>
            )
          })}

          {board.unclassifiedHomes.length > 0 && (
            <article
              data-testid="strategy-unclassified-homes"
              className="flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-card px-3 py-2.5"
            >
              <header>
                <h3 className="text-[13px] font-semibold text-foreground">Unclassified strategy homes</h3>
                <p className="text-[11px] leading-4 text-muted-foreground">
                  Homes with no single domain label stay separate; no domain is guessed for them.
                </p>
              </header>
              <ul className="flex flex-col gap-1.5" data-testid="strategy-unclassified-home-list">
                {board.unclassifiedHomes.map((home) => (
                  <li
                    key={home.id}
                    data-testid="strategy-unclassified-home"
                    data-home-id={home.id}
                    data-home-state={home.state}
                    className="rounded-md border border-border bg-background/40 px-2.5 py-1.5"
                  >
                    <button
                      type="button"
                      data-testid="strategy-home-open"
                      data-home-id={home.id}
                      onClick={() => onOpenDetail(home.id, board.unclassifiedHomes.map((h) => h.id))}
                      className="flex w-full min-w-0 cursor-pointer flex-wrap items-center gap-2 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    >
                      <span
                        className="min-w-0 flex-1 truncate text-xs font-medium text-foreground"
                        title={sanitizeStrategyCommentText(home.title)}
                      >
                        {sanitizeStrategyCommentText(home.title) || 'Untitled strategy home'}
                      </span>
                      <Badge variant={homeBadgeVariant(home.state)} data-testid="strategy-home-state">
                        {homeStateLabel(home.state)}
                      </Badge>
                    </button>
                    <div className="mt-1">
                      <a
                        href={strategyOverviewDestinationHref()}
                        data-testid="strategy-home-strategy-link"
                        data-home-id={home.id}
                        onClick={(event) => openStrategyLink(event, {})}
                        className="text-[11px] text-muted-foreground underline underline-offset-2 hover:text-foreground"
                      >
                        Open in Strategy
                      </a>
                    </div>
                    <p className="mt-0.5 text-[11px] leading-4 text-muted-foreground">{home.stateDetail}</p>
                  </li>
                ))}
              </ul>
            </article>
          )}

          {board.unboundTopics.some((topic) => !sharedTopicIds.has(topic.id)) && (
            <article
              data-testid="strategy-unbound-topics"
              className="flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-card px-3 py-2.5"
            >
              <header>
                <h3 className="text-[13px] font-semibold text-foreground">Unbound retained topics</h3>
                <p className="text-[11px] leading-4 text-muted-foreground">
                  Topics with no single domain label stay separate; no home is guessed for them.
                </p>
              </header>
              <ul className="flex flex-col gap-1.5">
                {board.unboundTopics.filter((topic) => !sharedTopicIds.has(topic.id)).map(renderTopic)}
              </ul>
            </article>
          )}
          </div>
        </>
      )}
    </section>
  )
}
