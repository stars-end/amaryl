import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { getStrategyTopic } from '../../api'
import type { StrategyOverviewResponse, StrategyTopicResponse } from '../../types'
import {
  EMPTY_STRATEGY_DISCUSSION_FILTERS,
  buildStrategyDiscussions,
  buildStrategyTopic,
  filterStrategyDiscussions,
  normalizeStrategyHome,
  strategyDiscussionFacets,
  strategySourcesDetails,
  type StrategyDiscussionEntryView,
  type StrategyDiscussionFilters,
  type StrategyTopicView,
} from './strategyModel'
import { StrategyCompare } from './StrategyCompare'

function unavailableCopy(reason: string | null | undefined): string {
  const code = String(reason || '').trim().toLowerCase()
  if (code === 'helper_unconfigured') return 'The strategy helper is not configured.'
  if (code === 'helper_timeout') return 'The strategy helper timed out.'
  if (code === 'invalid_json') return 'The strategy helper returned an unreadable projection.'
  if (code === 'helper_not_found') return 'The strategy helper is not installed.'
  if (code === 'helper_failed') return 'The strategy helper failed to answer.'
  return 'The strategy helper is unavailable right now.'
}

export interface StrategyDiscussionsViewProps {
  entries: readonly StrategyDiscussionEntryView[]
  topics: readonly StrategyTopicView[]
  checkpoints: Record<string, number | null>
  onSetCheckpoint: (topicId: string, revision: number | null) => void
  onOpenTopic: (topicId: string) => void
  initialView?: 'list' | 'compare'
  onViewChange?: (view: 'list' | 'compare') => void
  loadingTopics?: boolean
  onRetryTopics?: () => void
  onRetryTopic?: (topicId: string) => void
  topicErrors?: Record<string, string | undefined>
}

export function StrategyDiscussionsView({
  entries,
  topics,
  checkpoints,
  onSetCheckpoint,
  onOpenTopic,
  initialView = 'list',
  onViewChange,
  loadingTopics = false,
  onRetryTopics,
  onRetryTopic,
  topicErrors,
}: StrategyDiscussionsViewProps) {
  const [view, setView] = useState<'list' | 'compare'>(initialView)
  const [filters, setFilters] = useState<StrategyDiscussionFilters>(EMPTY_STRATEGY_DISCUSSION_FILTERS)
  const facets = useMemo(() => strategyDiscussionFacets(entries), [entries])
  const filtered = useMemo(() => filterStrategyDiscussions(entries, filters), [entries, filters])
  const hasErrors = entries.some((entry) => entry.state === 'error')

  useEffect(() => {
    setView(initialView)
  }, [initialView])

  const changeView = (next: 'list' | 'compare') => {
    setView(next)
    onViewChange?.(next)
  }

  const updateFilter = <K extends keyof StrategyDiscussionFilters>(key: K, value: StrategyDiscussionFilters[K]) => {
    setFilters((current) => ({ ...current, [key]: value }))
  }

  return (
    <div
      data-testid="strategy-discussions"
      data-view={view}
      className="flex min-w-0 flex-col gap-3"
    >
      <header className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-[13px] font-semibold tracking-tight text-foreground">Discussions</h2>
          <p className="text-[11px] text-muted-foreground">
            One plain-English entry per shared question under every linked home.
          </p>
        </div>
        <div
          data-testid="strategy-discussions-view-toggle"
          className="flex flex-wrap gap-1 rounded-md border border-border bg-muted p-0.5"
        >
          <button
            type="button"
            data-testid="strategy-discussions-view-list"
            aria-pressed={view === 'list'}
            onClick={() => changeView('list')}
            className={
              view === 'list'
                ? 'min-h-8 cursor-pointer rounded-sm border border-border bg-card px-2.5 text-[11px] font-medium text-foreground shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring'
                : 'min-h-8 cursor-pointer rounded-sm border border-transparent bg-transparent px-2.5 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring'
            }
          >
            Discussions list
          </button>
          <button
            type="button"
            data-testid="strategy-discussions-view-compare"
            aria-pressed={view === 'compare'}
            onClick={() => changeView('compare')}
            className={
              view === 'compare'
                ? 'min-h-8 cursor-pointer rounded-sm border border-border bg-card px-2.5 text-[11px] font-medium text-foreground shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring'
                : 'min-h-8 cursor-pointer rounded-sm border border-transparent bg-transparent px-2.5 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring'
            }
          >
            Compare participants
          </button>
        </div>
      </header>

      {view === 'compare' ? (
        <StrategyCompare topics={topics} onOpenTopic={onOpenTopic} />
      ) : (
        <>
          <section
            data-testid="strategy-discussion-filters"
            aria-label="Search and filter discussions"
            className="flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-card p-3"
          >
            <label className="flex min-w-0 flex-col gap-1 text-[11px] text-muted-foreground">
              <span>Search by alias or title</span>
              <input
                type="search"
                data-testid="strategy-discussion-search"
                data-readonly-filter="true"
                value={filters.query}
                onChange={(event) => updateFilter('query', event.target.value)}
                placeholder="Alias, title, participant or domain"
                className="min-h-9 w-full min-w-0 rounded-md border border-border bg-background px-2.5 text-[12px] text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              />
            </label>
            <div className="grid min-w-0 gap-2 sm:grid-cols-2 lg:grid-cols-5">
              <label className="flex min-w-0 flex-col gap-1 text-[11px] text-muted-foreground">
                <span>Domain / home</span>
                <select
                  data-testid="strategy-discussion-filter-domain"
                  data-readonly-filter="true"
                  value={filters.domain}
                  onChange={(event) => updateFilter('domain', event.target.value)}
                  className="min-h-9 w-full min-w-0 rounded-md border border-border bg-background px-2 text-[12px] text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  <option value="">All domains</option>
                  {facets.domains.map((item) => (
                    <option key={item.value} value={item.value}>
                      {item.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex min-w-0 flex-col gap-1 text-[11px] text-muted-foreground">
                <span>Participant / role</span>
                <select
                  data-testid="strategy-discussion-filter-role"
                  data-readonly-filter="true"
                  value={filters.role}
                  onChange={(event) => updateFilter('role', event.target.value)}
                  className="min-h-9 w-full min-w-0 rounded-md border border-border bg-background px-2 text-[12px] text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  <option value="">All participants</option>
                  {facets.roles.map((item) => (
                    <option key={item.value} value={item.value}>
                      {item.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex min-w-0 flex-col gap-1 text-[11px] text-muted-foreground">
                <span>Mode</span>
                <select
                  data-testid="strategy-discussion-filter-mode"
                  data-readonly-filter="true"
                  value={filters.mode}
                  onChange={(event) => updateFilter('mode', event.target.value)}
                  className="min-h-9 w-full min-w-0 rounded-md border border-border bg-background px-2 text-[12px] text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  <option value="">All modes</option>
                  {facets.modes.map((item) => (
                    <option key={item} value={item}>
                      {item}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex min-w-0 flex-col gap-1 text-[11px] text-muted-foreground">
                <span>Open request</span>
                <select
                  data-testid="strategy-discussion-filter-open-request"
                  data-readonly-filter="true"
                  value={filters.openRequest}
                  onChange={(event) =>
                    updateFilter('openRequest', event.target.value as StrategyDiscussionFilters['openRequest'])
                  }
                  className="min-h-9 w-full min-w-0 rounded-md border border-border bg-background px-2 text-[12px] text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  <option value="all">All</option>
                  <option value="with">With open request</option>
                  <option value="without">Without open request</option>
                </select>
              </label>
              <label className="flex min-w-0 flex-col gap-1 text-[11px] text-muted-foreground">
                <span>Activity</span>
                <select
                  data-testid="strategy-discussion-filter-activity"
                  data-readonly-filter="true"
                  value={filters.activity}
                  onChange={(event) => updateFilter('activity', event.target.value as StrategyDiscussionFilters['activity'])}
                  className="min-h-9 w-full min-w-0 rounded-md border border-border bg-background px-2 text-[12px] text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  <option value="all">All</option>
                  <option value="active">With activity</option>
                  <option value="idle">No activity yet</option>
                </select>
              </label>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
              <span data-testid="strategy-discussion-count">
                Showing {filtered.length} of {entries.length} discussion{entries.length === 1 ? '' : 's'}.
                {loadingTopics ? ' Loading topic details…' : ''}
              </span>
              <div className="flex flex-wrap gap-1.5">
                {hasErrors && onRetryTopics ? (
                  <button
                    type="button"
                    data-testid="strategy-discussion-retry-topics"
                    onClick={onRetryTopics}
                    className="min-h-8 cursor-pointer rounded-md border border-border bg-background px-2.5 text-[11px] font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  >
                    Retry topics
                  </button>
                ) : null}
                <button
                  type="button"
                  data-testid="strategy-discussion-clear-filters"
                  onClick={() => setFilters(EMPTY_STRATEGY_DISCUSSION_FILTERS)}
                  className="min-h-8 cursor-pointer rounded-md border border-border bg-background px-2.5 text-[11px] font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  Clear filters
                </button>
              </div>
            </div>
          </section>

          {entries.length === 0 ? (
            <div
              data-testid="strategy-discussions-empty"
              role="status"
              className="mx-auto flex max-w-xl flex-col gap-1.5 rounded-lg border border-border bg-card p-4"
            >
              <h3 className="text-[13px] font-semibold text-foreground">No discussions yet</h3>
              <p className="text-[12px] text-muted-foreground">
                No strategy discussions are linked from any strategy home. Nothing is invented to fill the space.
              </p>
            </div>
          ) : filtered.length === 0 ? (
            <div
              data-testid="strategy-discussions-filtered-empty"
              role="status"
              className="mx-auto flex max-w-xl flex-col gap-1.5 rounded-lg border border-border bg-card p-4"
            >
              <h3 className="text-[13px] font-semibold text-foreground">No matching discussions</h3>
              <p className="text-[12px] text-muted-foreground">No discussions match the current search or filters.</p>
            </div>
          ) : (
            <ul data-testid="strategy-discussion-list" className="flex min-w-0 flex-col gap-2.5">
              {filtered.map((entry) => {
                const pinned = checkpoints[entry.id]
                return (
                  <li key={entry.id} className="min-w-0">
                    <article
                      data-testid="strategy-discussion-entry"
                      data-topic-id={entry.id}
                      data-state={entry.state}
                      data-revision={entry.revision != null ? String(entry.revision) : ''}
                      data-homes={entry.homes.map((home) => home.id).join(',')}
                      data-modes={entry.modes.join(',')}
                      data-open-request={entry.hasOpenRequest ? 'true' : 'false'}
                      data-activity={entry.activityKind}
                      className="flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-card p-3"
                    >
                      <header className="flex min-w-0 flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0">
                          <a
                            data-testid="strategy-discussion-link"
                            href={entry.href}
                            onClick={(event) => {
                              event.preventDefault()
                              onOpenTopic(entry.id)
                            }}
                            className="break-words text-[13px] font-semibold text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                          >
                            {entry.headline || entry.title}
                          </a>
                          <p className="break-words text-[11px] text-muted-foreground">
                            {entry.alias}
                            {entry.status ? ` · ${entry.status}` : ''}
                            {entry.revision != null ? ` · revision ${entry.revision}` : ''}
                          </p>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            data-testid="strategy-discussion-state"
                            className="rounded-sm border border-border bg-background px-1.5 py-0.5 text-[10px] text-muted-foreground"
                          >
                            {entry.state === 'pending' ? 'Loading topic…' : entry.state === 'error' ? 'Topic could not be loaded' : entry.stateLabel}
                          </span>
                          {entry.ambiguous ? (
                            <span className="rounded-sm border border-border bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                              Ambiguous entries
                            </span>
                          ) : null}
                        </div>
                      </header>
                      <ul data-testid="strategy-discussion-homes" className="flex flex-wrap gap-1.5 text-[11px]">
                        {entry.homes.map((home) => (
                          <li
                            key={home.id}
                            data-testid="strategy-discussion-home"
                            data-home-id={home.id}
                            className="rounded-sm border border-border bg-background px-1.5 py-0.5 text-foreground"
                          >
                            {home.title}
                            {home.domain ? ` · ${home.domain}` : ''}
                          </li>
                        ))}
                      </ul>
                      <div className="grid min-w-0 gap-2 text-[11px] sm:grid-cols-2 lg:grid-cols-4">
                        <div className="min-w-0">
                          <h4 className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Participants</h4>
                          <p data-testid="strategy-discussion-participants" className="break-words text-foreground">
                            {entry.state === 'pending'
                              ? 'Loading participants…'
                              : entry.state !== 'ready' && !entry.participants.length
                                ? 'Participants unavailable'
                                : entry.participants.length
                                  ? entry.participants.map((participant) => participant.display || participant.role).join(', ')
                                  : 'No participants recorded'}
                          </p>
                        </div>
                        <div className="min-w-0">
                          <h4 className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Mode</h4>
                          <p data-testid="strategy-discussion-modes" className="break-words text-foreground">
                            {entry.state === 'pending'
                              ? 'Loading round mode…'
                              : entry.modes.length
                                ? entry.modes.join(', ')
                                : 'No round mode recorded'}
                          </p>
                        </div>
                        <div className="min-w-0">
                          <h4 className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Open request</h4>
                          <p data-testid="strategy-discussion-open-request" className="break-words text-foreground">
                            {entry.state === 'pending'
                              ? 'Loading open request…'
                              : entry.hasOpenRequest
                                ? entry.openRequestText || 'Open request recorded'
                                : 'No open request'}
                          </p>
                        </div>
                        <div className="min-w-0">
                          <h4 className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Activity</h4>
                          <p data-testid="strategy-discussion-activity" className="break-words text-foreground">
                            {entry.activityLabel}
                          </p>
                        </div>
                      </div>
                      <div className="min-w-0">
                        <h4 className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Synthesis</h4>
                        <p data-testid="strategy-discussion-synthesis" className="break-words text-[11px] text-foreground">
                          {entry.state === 'pending' ? 'Loading topic…' : entry.takeaway || entry.synthesisSummary}
                        </p>
                      </div>
                      {entry.reason && entry.state !== 'ready' ? (
                        <p className="break-words text-[11px] text-muted-foreground">{entry.reason}</p>
                      ) : null}
                      {entry.state === 'error' || topicErrors?.[entry.id] ? (
                        <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                          <span>Replies unavailable</span>
                          {onRetryTopic ? (
                            <button
                              type="button"
                              data-testid="strategy-discussion-retry-topic"
                              onClick={() => onRetryTopic(entry.id)}
                              className="min-h-8 cursor-pointer rounded-md border border-border bg-background px-2.5 text-[11px] font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                            >
                              Retry topic
                            </button>
                          ) : null}
                        </div>
                      ) : null}
                      {(() => {
                        const details = Array.from(
                          new Set([
                            ...entry.sourcesDetails,
                            ...strategySourcesDetails(entry.title, entry.synthesisSummary, entry.openRequestText),
                            'Read-only projection · no writes, enrollment or sends · kind=\'strategy\'.',
                          ]),
                        ).filter(Boolean)
                        return (
                          <details data-testid="strategy-discussion-sources" className="text-[11px] text-muted-foreground">
                            <summary className="cursor-pointer select-none font-medium">Sources &amp; details</summary>
                            <ul className="mt-1 flex min-w-0 flex-col gap-0.5 break-all">
                              {details.map((item, index) => (
                                <li key={`disc-src-${index}`}>{item}</li>
                              ))}
                            </ul>
                          </details>
                        )
                      })()}
                      <div className="flex flex-wrap items-center gap-2 border-t border-border pt-2 text-[11px] text-muted-foreground">
                        <span data-testid="strategy-discussion-checkpoint">
                          {pinned != null
                            ? `Checkpoint pinned at revision ${pinned}`
                            : entry.revision != null
                              ? `Latest revision ${entry.revision}`
                              : 'Revision not recorded'}
                        </span>
                        {entry.revision != null ? (
                          <button
                            type="button"
                            data-testid="strategy-discussion-catchup"
                            onClick={() => {
                              onSetCheckpoint(entry.id, entry.revision as number)
                              onOpenTopic(entry.id)
                            }}
                            className="min-h-8 cursor-pointer rounded-md border border-border bg-background px-2.5 text-[11px] font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                          >
                            Catch up from revision {entry.revision}
                          </button>
                        ) : null}
                        {pinned != null ? (
                          <button
                            type="button"
                            data-testid="strategy-discussion-clear-checkpoint"
                            onClick={() => onSetCheckpoint(entry.id, null)}
                            className="min-h-8 cursor-pointer rounded-md border border-border bg-background px-2.5 text-[11px] font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                          >
                            Clear checkpoint
                          </button>
                        ) : null}
                      </div>
                    </article>
                  </li>
                )
              })}
            </ul>
          )}
        </>
      )}
    </div>
  )
}

interface DiscussionsContainerProps {
  overview: StrategyOverviewResponse | null
  overviewLoading: boolean
  overviewError: string | null
  onRetryOverview: () => void
  checkpoints: Record<string, number | null>
  onSetCheckpoint: (topicId: string, revision: number | null) => void
  onOpenTopic: (topicId: string) => void
  initialView?: 'list' | 'compare'
  onViewChange?: (view: 'list' | 'compare') => void
}

interface TopicFallback {
  title?: string
  alias?: string
  domain?: string
  status?: string
}

const DISCUSSIONS_TOPIC_TIMEOUT_MS = 12000

function withTopicTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  }) as Promise<T>
}

export function StrategyDiscussions({
  overview,
  overviewLoading,
  overviewError,
  onRetryOverview,
  checkpoints,
  onSetCheckpoint,
  onOpenTopic,
  initialView = 'list',
  onViewChange,
}: DiscussionsContainerProps) {
  const [topics, setTopics] = useState<Record<string, StrategyTopicView>>({})
  const [topicErrors, setTopicErrors] = useState<Record<string, string>>({})
  const [pendingIds, setPendingIds] = useState<string[]>([])
  const mountedRef = useRef(true)
  const requestVersionsRef = useRef<Record<string, number>>({})
  const startedRef = useRef<Set<string>>(new Set())

  const { topicIds, topicFallbacks } = useMemo(() => {
    const ids = new Set<string>()
    const fallbacks: Record<string, TopicFallback> = {}
    if (!overview || overview.available !== true) {
      return { topicIds: [] as string[], topicFallbacks: fallbacks }
    }
    for (const rawHome of Array.isArray(overview.homes) ? overview.homes : []) {
      const home = normalizeStrategyHome(rawHome)
      const record = rawHome && typeof rawHome === 'object' ? (rawHome as Record<string, unknown>) : {}
      const domain =
        typeof record.domain === 'string' ? record.domain : typeof record.slot === 'string' ? record.slot : ''
      for (const topic of home.topics) {
        if (!topic.id) continue
        ids.add(topic.id)
        if (!fallbacks[topic.id]) {
          fallbacks[topic.id] = {
            title: topic.title,
            alias: topic.alias,
            domain,
            status: topic.status,
          }
        }
      }
    }
    return { topicIds: [...ids].sort(), topicFallbacks: fallbacks }
  }, [overview])
  const idsKey = topicIds.join('|')
  const topicFallbacksRef = useRef(topicFallbacks)
  topicFallbacksRef.current = topicFallbacks

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const loadTopic = useCallback((id: string) => {
    const version = (requestVersionsRef.current[id] || 0) + 1
    requestVersionsRef.current[id] = version
    setPendingIds((current) => (current.includes(id) ? current : [...current, id]))
    setTopicErrors((current) => {
      if (!(id in current)) return current
      const next = { ...current }
      delete next[id]
      return next
    })
    withTopicTimeout(getStrategyTopic(id), DISCUSSIONS_TOPIC_TIMEOUT_MS, 'Topic timed out while loading.')
      .then((response: StrategyTopicResponse) => {
        if (!mountedRef.current || requestVersionsRef.current[id] !== version) return
        setTopics((current) => ({
          ...current,
          [id]: buildStrategyTopic(response, { ...(topicFallbacksRef.current[id] || {}) }),
        }))
      })
      .catch((err: unknown) => {
        if (!mountedRef.current || requestVersionsRef.current[id] !== version) return
        setTopicErrors((current) => ({
          ...current,
          [id]: err instanceof Error && err.message ? err.message : 'Could not load topic.',
        }))
      })
      .finally(() => {
        if (!mountedRef.current || requestVersionsRef.current[id] !== version) return
        setPendingIds((current) => current.filter((item) => item !== id))
      })
  }, [])

  useEffect(() => {
    if (!idsKey) {
      startedRef.current.clear()
      setTopics({})
      setTopicErrors({})
      setPendingIds([])
      return
    }
    const ids = idsKey.split('|').filter(Boolean)
    const active = new Set(ids)
    for (const id of [...startedRef.current]) {
      if (!active.has(id)) startedRef.current.delete(id)
    }
    setTopics((current) => {
      const next: Record<string, StrategyTopicView> = {}
      for (const id of ids) if (current[id]) next[id] = current[id]
      return next
    })
    setTopicErrors((current) => {
      const next: Record<string, string> = {}
      for (const id of ids) if (current[id]) next[id] = current[id]
      return next
    })
    setPendingIds((current) => current.filter((id) => active.has(id)))
    for (const id of ids) {
      if (startedRef.current.has(id)) continue
      startedRef.current.add(id)
      loadTopic(id)
    }
  }, [idsKey, loadTopic])

  const retryTopic = (id: string) => {
    loadTopic(id)
  }
  const retryAllTopics = () => {
    for (const id of topicIds) loadTopic(id)
  }

  if (overviewLoading && !overview) {
    return (
      <div
        data-testid="strategy-discussions-loading"
        role="status"
        className="mx-auto flex max-w-xl flex-col gap-1.5 rounded-lg border border-border bg-card p-4"
      >
        <h2 className="text-[13px] font-semibold text-foreground">Discussions</h2>
        <p className="text-[12px] text-muted-foreground">Loading strategy discussions…</p>
      </div>
    )
  }
  if (overviewError) {
    return (
      <div
        data-testid="strategy-discussions-error"
        role="alert"
        className="mx-auto flex max-w-xl flex-col gap-2 rounded-lg border border-border bg-card p-4"
      >
        <h2 className="text-[13px] font-semibold text-foreground">Discussions</h2>
        <p className="text-[12px] text-foreground">Could not load the strategy discussions.</p>
        <p className="break-words text-[11px] text-muted-foreground">{overviewError}</p>
        <div>
          <button
            type="button"
            className="min-h-8 cursor-pointer rounded-md border border-border bg-background px-2.5 text-[11px] font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            onClick={onRetryOverview}
          >
            Retry
          </button>
        </div>
      </div>
    )
  }
  if (!overview || overview.available !== true) {
    return (
      <div
        data-testid="strategy-discussions-unavailable"
        role="status"
        data-reason={overview?.reason || undefined}
        className="mx-auto flex max-w-xl flex-col gap-1.5 rounded-lg border border-border bg-card p-4"
      >
        <h2 className="text-[13px] font-semibold text-foreground">Discussions</h2>
        <p className="text-[12px] text-foreground">Strategy discussions are unavailable.</p>
        <p className="text-[11px] text-muted-foreground">{unavailableCopy(overview?.reason)}</p>
      </div>
    )
  }
  const entries = buildStrategyDiscussions(overview, topics, topicErrors)
  const normalizedTopics = Object.values(topics)
  return (
    <StrategyDiscussionsView
      entries={entries}
      topics={normalizedTopics}
      checkpoints={checkpoints}
      onSetCheckpoint={onSetCheckpoint}
      onOpenTopic={onOpenTopic}
      initialView={initialView}
      onViewChange={onViewChange}
      loadingTopics={pendingIds.length > 0}
      onRetryTopics={retryAllTopics}
      onRetryTopic={retryTopic}
      topicErrors={topicErrors}
    />
  )
}
