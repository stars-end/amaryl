import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import type { Route, StrategySection } from '../app/route'
import { getStrategyOverview } from '../api'
import { StrategyOverview } from '../components/strategy/StrategyOverview'
import { StrategyDiscussions } from '../components/strategy/StrategyDiscussions'
import { StrategyTopicReader } from '../components/strategy/StrategyTopicReader'
import { parseStrategyHashQuery, resolveStrategyCheckpoint } from '../components/strategy/strategyModel'
import type { StrategyOverviewResponse } from '../types'

const SECTIONS: Array<{ id: StrategySection; label: string }> = [
  { id: 'overview', label: 'Overview' },
  { id: 'discussions', label: 'Discussions' },
  { id: 'decisions', label: 'Decisions' },
  { id: 'research', label: 'Research' },
]

interface Props {
  section: StrategySection
  topicId?: string
  onNavigate: (route: Route) => void
}

function unavailableCopy(reason: string | null | undefined): string {
  const code = String(reason || '').trim().toLowerCase()
  if (code === 'helper_unconfigured') return 'The strategy helper is not configured.'
  if (code === 'helper_timeout') return 'The strategy helper timed out.'
  if (code === 'invalid_json') return 'The strategy helper returned an unreadable projection.'
  if (code === 'helper_not_found') return 'The strategy helper is not installed.'
  if (code === 'helper_failed') return 'The strategy helper failed to answer.'
  return 'The strategy helper is unavailable right now.'
}

function updateStrategyHash(mutate: (params: URLSearchParams) => void, mode: 'push' | 'replace'): string {
  if (typeof window === 'undefined') return ''
  const current = window.location.hash || '#/strategy'
  const queryIndex = current.indexOf('?')
  const path = queryIndex >= 0 ? current.slice(0, queryIndex) : current
  const query = queryIndex >= 0 ? current.slice(queryIndex + 1) : ''
  const params = new URLSearchParams(query)
  mutate(params)
  const nextQuery = params.toString()
  const next = nextQuery ? `${path}?${nextQuery}` : path
  if (next !== current) {
    if (mode === 'replace') window.history.replaceState(null, '', next)
    else window.history.pushState(null, '', next)
  }
  return next
}

function StrategyPlaceholder({ section }: { section: Exclude<StrategySection, 'overview' | 'discussions'> }) {
  const title = SECTIONS.find((item) => item.id === section)?.label || 'Strategy'
  const detail =
    section === 'decisions'
      ? 'The cross-domain decisions index is not available in this read-only destination yet.'
      : 'Research is not available in this read-only destination yet.'
  return (
    <section
      data-testid="strategy-placeholder"
      data-section={section}
      className="mx-auto flex max-w-xl flex-col gap-1.5 rounded-lg border border-border bg-card p-4"
    >
      <h2 className="text-[13px] font-semibold text-foreground">{title}</h2>
      <p className="text-[12px] text-muted-foreground">{detail}</p>
      <p className="text-[11px] text-muted-foreground">
        This destination never invents records, owners, gates or preferences to fill the space.
      </p>
    </section>
  )
}

export function StrategyView({ section, topicId, onNavigate }: Props) {
  const activeSection: StrategySection = section || 'overview'
  const [data, setData] = useState<StrategyOverviewResponse | null>(null)
  const [loading, setLoading] = useState(activeSection === 'overview' || activeSection === 'discussions')
  const [error, setError] = useState<string | null>(null)
  const [tick, setTick] = useState(0)
  const [checkpoints, setCheckpoints] = useState<Record<string, number | null>>({})
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([])
  const [hash, setHash] = useState(() => (typeof window !== 'undefined' ? window.location.hash : ''))
  const hashQuery = parseStrategyHashQuery(hash)
  const needsOverview = activeSection === 'overview' || (activeSection === 'discussions' && !topicId)

  const setCheckpoint = (targetTopicId: string, revision: number | null) => {
    if (revision == null) {
      setCheckpoints((current) => {
        if (!Object.prototype.hasOwnProperty.call(current, targetTopicId)) return current
        const next = { ...current }
        delete next[targetTopicId]
        return next
      })
      const next = updateStrategyHash((params) => {
        params.delete('since')
      }, 'replace')
      setHash(next)
      return
    }
    setCheckpoints((current) => ({ ...current, [targetTopicId]: revision }))
  }

  const onViewChange = (view: 'list' | 'compare') => {
    const next = updateStrategyHash((params) => {
      if (view === 'compare') params.set('view', 'compare')
      else params.delete('view')
    }, 'push')
    setHash(next)
  }

  useEffect(() => {
    const syncHash = () => setHash(window.location.hash)
    window.addEventListener('hashchange', syncHash)
    window.addEventListener('popstate', syncHash)
    return () => {
      window.removeEventListener('hashchange', syncHash)
      window.removeEventListener('popstate', syncHash)
    }
  }, [])

  useEffect(() => {
    setHash(window.location.hash)
  }, [activeSection, topicId])

  useEffect(() => {
    if (!needsOverview) {
      setData(null)
      setError(null)
      setLoading(false)
      return
    }
    let cancelled = false
    setData(null)
    setError(null)
    setLoading(true)
    getStrategyOverview()
      .then((response) => {
        if (cancelled) return
        setData(response)
        setLoading(false)
      })
      .catch((err: unknown) => {
        if (cancelled) return
        setError(err instanceof Error && err.message ? err.message : 'Could not load strategy overview.')
        setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [needsOverview, activeSection, topicId, tick])

  const goSection = (next: StrategySection) => {
    if (next === activeSection) return
    onNavigate(next === 'overview' ? { name: 'strategy' } : { name: 'strategy', section: next })
  }

  const onTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex = -1
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % SECTIONS.length
    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + SECTIONS.length) % SECTIONS.length
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = SECTIONS.length - 1
    if (nextIndex < 0) return
    event.preventDefault()
    const next = SECTIONS[nextIndex]
    if (next.id !== activeSection) goSection(next.id)
    tabRefs.current[nextIndex]?.focus()
  }

  let body: ReactNode
  if (activeSection === 'discussions') {
    if (topicId) {
      const checkpoint = resolveStrategyCheckpoint(checkpoints, topicId, hashQuery.since)
      body = (
        <StrategyTopicReader
          key={topicId}
          topicId={topicId}
          checkpoint={checkpoint}
          onSetCheckpoint={setCheckpoint}
          onBack={() => onNavigate({ name: 'strategy', section: 'discussions' })}
        />
      )
    } else {
      body = (
        <StrategyDiscussions
          overview={data}
          overviewLoading={loading}
          overviewError={error}
          onRetryOverview={() => setTick((value) => value + 1)}
          checkpoints={checkpoints}
          onSetCheckpoint={setCheckpoint}
          onOpenTopic={(nextTopicId) =>
            onNavigate({ name: 'strategy', section: 'discussions', topicId: nextTopicId })
          }
          initialView={hashQuery.view}
          onViewChange={onViewChange}
        />
      )
    }
  } else if (activeSection !== 'overview') {
    body = <StrategyPlaceholder section={activeSection} />
  } else if (loading || (!data && !error)) {
    body = (
      <div
        data-testid="strategy-overview-loading"
        role="status"
        className="mx-auto flex max-w-xl flex-col gap-1.5 rounded-lg border border-border bg-card p-4"
      >
        <h2 className="text-[13px] font-semibold text-foreground">Strategy overview</h2>
        <p className="text-[12px] text-muted-foreground">Loading strategy overview…</p>
      </div>
    )
  } else if (error) {
    body = (
      <div
        data-testid="strategy-overview-error"
        role="alert"
        className="mx-auto flex max-w-xl flex-col gap-2 rounded-lg border border-border bg-card p-4"
      >
        <h2 className="text-[13px] font-semibold text-foreground">Strategy overview</h2>
        <p className="text-[12px] text-foreground">Could not load the strategy overview.</p>
        <p className="break-words text-[11px] text-muted-foreground">{error}</p>
        <div>
          <button
            type="button"
            className="min-h-8 cursor-pointer rounded-md border border-border bg-background px-2.5 text-[11px] font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            onClick={() => setTick((value) => value + 1)}
          >
            Retry
          </button>
        </div>
      </div>
    )
  } else if (data && data.available !== true) {
    body = (
      <div
        data-testid="strategy-overview-unavailable"
        role="status"
        data-reason={data.reason || undefined}
        className="mx-auto flex max-w-xl flex-col gap-1.5 rounded-lg border border-border bg-card p-4"
      >
        <h2 className="text-[13px] font-semibold text-foreground">Strategy overview</h2>
        <p className="text-[12px] text-foreground">Strategy overview is unavailable.</p>
        <p className="text-[11px] text-muted-foreground">{unavailableCopy(data.reason)}</p>
      </div>
    )
  } else if (data && (data.homes?.length || 0) === 0 && (data.participants?.length || 0) === 0) {
    body = (
      <div
        data-testid="strategy-overview-empty"
        role="status"
        className="mx-auto flex max-w-xl flex-col gap-1.5 rounded-lg border border-border bg-card p-4"
      >
        <h2 className="text-[13px] font-semibold text-foreground">Strategy overview</h2>
        <p className="text-[12px] text-foreground">No strategy homes are available yet.</p>
        <p className="text-[11px] text-muted-foreground">
          Nothing is synthesized when the helper reports no homes or participants.
        </p>
      </div>
    )
  } else if (data) {
    body = <StrategyOverview data={data} />
  } else {
    body = null
  }

  return (
    <div data-testid="strategy-view" className="flex h-full min-h-0 min-w-0 flex-col bg-background text-foreground">
      <header className="flex shrink-0 flex-col gap-2 border-b border-border bg-card px-5 py-2.5 max-sm:px-3">
        <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-2">
          <div className="min-w-0">
            <h1 className="text-[14px] font-semibold tracking-tight text-foreground">Strategy</h1>
            <p className="text-[11px] text-muted-foreground">
              Read-only projection of homes, permanent participants and decision records · no writes, enrollment or sends
            </p>
          </div>
        </div>
        <div
          data-testid="strategy-tabs"
          role="tablist"
          aria-label="Strategy sections"
          className="flex w-full flex-wrap gap-1 rounded-md border border-border bg-muted p-0.5 sm:w-fit"
        >
          {SECTIONS.map((item, index) => {
            const active = activeSection === item.id
            return (
              <button
                key={item.id}
                ref={(el) => {
                  tabRefs.current[index] = el
                }}
                type="button"
                role="tab"
                id={`strategy-tab-${item.id}`}
                aria-selected={active}
                aria-controls="strategy-panel"
                tabIndex={active ? 0 : -1}
                data-testid={`strategy-tab-${item.id}`}
                data-section={item.id}
                className={
                  active
                    ? 'min-h-11 flex-1 cursor-pointer rounded-sm border border-border bg-card px-2.5 text-xs font-medium text-foreground shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring sm:min-h-9 sm:flex-none'
                    : 'min-h-11 flex-1 cursor-pointer rounded-sm border border-transparent bg-transparent px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring sm:min-h-9 sm:flex-none'
                }
                onClick={() => goSection(item.id)}
                onKeyDown={(event) => onTabKeyDown(event, index)}
              >
                {item.label}
              </button>
            )
          })}
        </div>
      </header>
      <div
        data-testid="strategy-panel"
        data-section={activeSection}
        id="strategy-panel"
        role="tabpanel"
        aria-labelledby={`strategy-tab-${activeSection}`}
        className="min-h-0 min-w-0 flex-1 overflow-y-auto p-5 max-sm:p-3"
      >
        {body}
      </div>
    </div>
  )
}