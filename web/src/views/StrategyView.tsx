import { useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from 'react'
import type { Route, StrategySection } from '../app/route'
import { StrategyOverview } from '../components/strategy/StrategyOverview'
import { StrategyDiscussions } from '../components/strategy/StrategyDiscussions'
import { StrategyTopicReader } from '../components/strategy/StrategyTopicReader'
import { StrategyDecisions } from '../components/strategy/StrategyDecisions'
import { StrategyResearch } from '../components/strategy/StrategyResearch'
import { parseStrategyHashQuery, resolveStrategyCheckpoint } from '../components/strategy/strategyModel'
import {
  STRATEGY_OVERVIEW_KEY,
  useStrategyResource,
} from '../components/strategy/strategyReadCache'
import {
  getStrategyOverview,
  getStrategyWorkspace,
  getStrategyWorkspaceSupport,
  isStrategySessionHandle,
  removeStrategyShortcut,
  selectStrategyProject,
  subscribeStrategyWorkspaceSupport,
  type StrategyWorkspaceSnapshot,
} from '../api'
import { StrategyCompanionRail } from '../components/strategy/StrategyCompanionRail'
import { OpenCodeSessionPane } from '../components/OpenCodeSessionPane'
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

export function StrategyView({ section, topicId, onNavigate }: Props) {
  const activeSection: StrategySection = section || 'overview'
  const [tick, setTick] = useState(0)
  const [checkpoints, setCheckpoints] = useState<Record<string, number | null>>({})
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([])
  const [hash, setHash] = useState(() => (typeof window !== 'undefined' ? window.location.hash : ''))
  const hashQuery = parseStrategyHashQuery(hash)
  const needsOverview = activeSection === 'overview' || (activeSection === 'discussions' && !topicId)
  const overviewResource = useStrategyResource<StrategyOverviewResponse>(
    needsOverview ? STRATEGY_OVERVIEW_KEY : null,
    getStrategyOverview,
    `${activeSection}:${topicId ?? ''}:${tick}`,
  )
  const data = overviewResource.data
  const error = overviewResource.error
  const loading = overviewResource.loading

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
  } else if (activeSection === 'decisions') {
    body = <StrategyDecisions />
  } else if (activeSection === 'research') {
    body = <StrategyResearch />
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

function strategyErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message
  if (typeof err === 'string' && err) return err
  return fallback
}

interface PairedProps {
  section?: StrategySection
  topicId?: string
  onNavigate: (route: Route) => void
}

const PAIRED_BUTTON =
  'min-h-8 cursor-pointer rounded-md border border-border bg-background px-2.5 text-[11px] font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50'
const PAIRED_BUTTON_ACTIVE =
  'min-h-8 cursor-pointer rounded-md border border-border bg-accent px-2.5 text-[11px] font-medium text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring'

export function PairedStrategyView({ section, onNavigate }: PairedProps) {
  const support = useSyncExternalStore(
    subscribeStrategyWorkspaceSupport,
    getStrategyWorkspaceSupport,
    getStrategyWorkspaceSupport,
  )
  const [fallbackSnapshot, setFallbackSnapshot] = useState<StrategyWorkspaceSnapshot | null>(null)
  const snapshot = support.snapshot ?? fallbackSnapshot
  const overviewResource = useStrategyResource<StrategyOverviewResponse>(STRATEGY_OVERVIEW_KEY, getStrategyOverview)
  const overview = overviewResource.data
  const overviewState: 'loading' | 'ready' | 'error' = overviewResource.error
    ? 'error'
    : overviewResource.loading
      ? 'loading'
      : overview
        ? 'ready'
        : 'loading'
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [switching, setSwitching] = useState(false)
  const [layout, setLayout] = useState<'pair' | 'focus'>('pair')
  const [railCollapsed, setRailCollapsed] = useState(false)

  useEffect(() => {
    if (!support.checked || !support.supported || support.snapshot) return
    let cancelled = false
    getStrategyWorkspace()
      .then((next) => {
        if (!cancelled) setFallbackSnapshot(next)
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(strategyErrorMessage(err, 'Could not load the strategy workspace.'))
      })
    return () => {
      cancelled = true
    }
  }, [support.checked, support.supported, support.snapshot])

  const projects = snapshot?.projects ?? []
  const selectedId = snapshot?.selected_project ?? ''
  const project =
    projects.find((item) => item.id === selectedId) ?? projects.find((item) => item.selected) ?? projects[0]
  const clients = snapshot?.clients ?? []
  const opencodeSetup = project?.setups?.['opencode']
  const agySetup = project?.setups?.['agy']
  const clientLabel = (id: string) => clients.find((client) => client.id === id)?.label || id

  const switchProject = async (id: string) => {
    if (!snapshot || !id || id === project?.id) return
    setSwitching(true)
    setNotice('')
    try {
      await selectStrategyProject(id, snapshot.revision)
    } catch (err: unknown) {
      setNotice(strategyErrorMessage(err, 'Could not switch the strategy project.'))
    } finally {
      setSwitching(false)
    }
  }

  const removeShortcut = async (shortcutId: string) => {
    if (!snapshot || !project) return
    setNotice('')
    try {
      await removeStrategyShortcut(shortcutId, project.id, snapshot.revision)
    } catch (err: unknown) {
      setNotice(strategyErrorMessage(err, 'Could not remove the private shortcut.'))
    }
  }

  const openExecution = () => onNavigate({ name: 'workspace', workspace: 'execution' })
  const nextSliceNotice = (what: string) => setNotice(`${what} opens in the next slice.`)

  const opencodeHandle = opencodeSetup?.session_handle ?? ''
  const opencodeMode = opencodeSetup?.mode ?? ''
  const opencodeReady =
    isStrategySessionHandle(opencodeHandle) && (opencodeMode === 'direct_resume' || opencodeMode === 'handoff_complete')

  const opencodePane = (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-lg border border-border">
      {opencodeReady ? (
        <OpenCodeSessionPane
          sessionId={opencodeHandle}
          server=""
          label={opencodeSetup?.title || clientLabel('opencode')}
          targetName={opencodeSetup?.title || clientLabel('opencode')}
          active={true}
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-4 text-center text-xs text-muted-foreground">
          <p className="text-sm font-medium text-foreground">No OpenCode conversation connected</p>
          <p>Connect an OpenCode session for this project to continue the paired strategy conversation.</p>
          <button type="button" className={PAIRED_BUTTON} onClick={() => nextSliceNotice('Continue in Amaryl')}>
            Continue in Amaryl
          </button>
        </div>
      )}
    </div>
  )

  const agyPane = (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-lg border border-border">
      <header className="flex shrink-0 items-center justify-between border-b border-border bg-card px-3 py-2">
        <h2 className="truncate text-[12px] font-semibold tracking-tight text-foreground">{clientLabel('agy')}</h2>
      </header>
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3 text-xs">
        {agySetup && (agySetup.session_handle || agySetup.handoff_key || agySetup.title) ? (
          <>
            <p className="truncate font-medium text-foreground">{agySetup.display || agySetup.title}</p>
            <p className="text-[11px] text-muted-foreground">Mode: {agySetup.mode || 'Not connected'}</p>
            <p className="text-[11px] text-muted-foreground">Imported: {agySetup.imported ? 'Yes' : 'No'}</p>
            <p className="text-[11px] text-muted-foreground">
              Conversation transcript arrives with the Antigravity pane slice.
            </p>
            <p className="text-[11px] text-muted-foreground">
              Continue in Amaryl keeps this conversation in the paired workspace.
            </p>
          </>
        ) : (
          <>
            <p className="font-medium text-foreground">No Antigravity conversation connected</p>
            <p className="text-[11px] text-muted-foreground">
              The Antigravity pane arrives with the next slice. Continue in Amaryl keeps the conversation in this
              workspace.
            </p>
            <div>
              <button type="button" className={PAIRED_BUTTON} onClick={() => nextSliceNotice('Continue in Amaryl')}>
                Continue in Amaryl
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )

  const railKey = section === 'decisions' ? 'decisions' : 'discussions'

  return (
    <div data-testid="strategy-view" className="flex h-full min-h-0 min-w-0 flex-col bg-background text-foreground">
      <header className="flex shrink-0 flex-wrap items-center gap-3 border-b border-border bg-card px-4 py-2">
        <span className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Amaryl</span>
        <span aria-hidden="true" className="text-muted-foreground">
          |
        </span>
        <h1 className="text-[14px] font-semibold tracking-tight text-foreground">Strategy</h1>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <select
            aria-label="Project"
            value={project?.id ?? ''}
            onChange={(event) => void switchProject(event.target.value)}
            disabled={switching || !snapshot || !support.supported}
            className="min-h-8 cursor-pointer rounded-md border border-border bg-background px-2 text-[11px] text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
          >
            {projects.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label}
              </option>
            ))}
          </select>
          <div role="group" aria-label="Layout" className="flex gap-1">
            <button
              type="button"
              aria-pressed={layout === 'pair'}
              className={layout === 'pair' ? PAIRED_BUTTON_ACTIVE : PAIRED_BUTTON}
              onClick={() => setLayout('pair')}
            >
              Pair
            </button>
            <button
              type="button"
              aria-pressed={layout === 'focus'}
              className={layout === 'focus' ? PAIRED_BUTTON_ACTIVE : PAIRED_BUTTON}
              onClick={() => setLayout('focus')}
            >
              Focus
            </button>
          </div>
          <button type="button" className={PAIRED_BUTTON} onClick={() => nextSliceNotice('Import existing session')}>
            Import existing session
          </button>
        </div>
      </header>

      {error ? (
        <div role="alert" className="shrink-0 border-b border-border bg-card px-4 py-2 text-[11px] text-foreground">
          {error}
        </div>
      ) : null}
      {support.checked && !support.supported ? (
        <div role="status" className="shrink-0 border-b border-border bg-card px-4 py-2 text-[11px] text-foreground">
          <p>Strategy workspaces are unavailable.</p>
          <p className="text-muted-foreground">This server does not provide paired strategy workspaces.</p>
        </div>
      ) : null}
      {!support.checked || (support.supported && !snapshot && !error) ? (
        <div role="status" className="shrink-0 border-b border-border bg-card px-4 py-2 text-[11px] text-muted-foreground">
          Loading strategy workspace…
        </div>
      ) : null}
      {snapshot && snapshot.available === false ? (
        <div role="status" className="shrink-0 border-b border-border bg-card px-4 py-2 text-[11px] text-foreground">
          <p>Strategy workspaces are unavailable.</p>
          {snapshot.reason ? <p className="text-muted-foreground">{snapshot.reason}</p> : null}
          {snapshot.no_sync_notice ? <p className="text-muted-foreground">{snapshot.no_sync_notice}</p> : null}
        </div>
      ) : null}
      {notice ? (
        <div role="status" className="shrink-0 border-b border-border bg-card px-4 py-2 text-[11px] text-foreground">
          {notice}
        </div>
      ) : null}

      <div className="flex min-h-0 flex-1">
        <aside className="flex w-56 shrink-0 flex-col gap-3 overflow-y-auto border-r border-border p-3 text-xs">
          <section className="flex min-w-0 flex-col gap-1">
            <h2 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Sessions</h2>
            {clients.map((client) => {
              const setup = project?.setups?.[client.id]
              return (
                <div key={client.id} className="flex min-w-0 flex-col gap-0.5">
                  <span className="truncate font-medium text-foreground">
                    {setup?.display || setup?.title || client.label}
                  </span>
                  <span className="text-[11px] text-muted-foreground">{setup?.mode || 'Not connected'}</span>
                </div>
              )
            })}
            <div className="flex flex-wrap gap-1 pt-1">
              <button type="button" className={PAIRED_BUTTON} onClick={() => nextSliceNotice('+ New OpenCode')}>
                + New OpenCode
              </button>
              <button type="button" className={PAIRED_BUTTON} onClick={() => nextSliceNotice('+ New Antigravity')}>
                + New Antigravity
              </button>
            </div>
          </section>

          <section className="flex min-w-0 flex-col gap-1">
            <h2 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Recent</h2>
            {(project?.authorship ?? []).slice(0, 5).map((entry, index) => (
              <div
                key={`${entry.session_handle}:${entry.participant}:${entry.replaced_at}:${index}`}
                className="truncate text-[11px] text-foreground"
              >
                {entry.title || entry.display}
              </div>
            ))}
            {(project?.authorship ?? []).length === 0 ? (
              <p className="text-[11px] text-muted-foreground">No recent conversations.</p>
            ) : null}
          </section>

          <section className="flex min-w-0 flex-col gap-1">
            <h2 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
              PRIVATE SHORTCUTS
            </h2>
            {(project?.shortcuts ?? []).map((shortcut) => {
              const title = shortcut.title || clientLabel(shortcut.client)
              return (
                <div key={shortcut.id} className="flex min-w-0 items-center justify-between gap-1">
                  <span className="truncate text-[11px] text-foreground">{title}</span>
                  <button
                    type="button"
                    aria-label={`Remove ${title}`}
                    className={PAIRED_BUTTON}
                    onClick={() => void removeShortcut(shortcut.id)}
                  >
                    Remove
                  </button>
                </div>
              )
            })}
            {(project?.shortcuts ?? []).length === 0 ? (
              <p className="text-[11px] text-muted-foreground">No private shortcuts.</p>
            ) : null}
          </section>

          <button type="button" className={PAIRED_BUTTON} onClick={openExecution}>
            Open Execution
          </button>
        </aside>

        {layout === 'pair' ? (
          <div className="grid min-h-0 min-w-0 flex-1 grid-cols-2 gap-2 p-2">
            {opencodePane}
            {agyPane}
          </div>
        ) : (
          <div className="flex min-h-0 min-w-0 flex-1 flex-col p-2">{opencodePane}</div>
        )}

        <div className="flex min-h-0 min-w-0 shrink-0 flex-col py-2 pr-2">
          <StrategyCompanionRail
            key={railKey}
            overview={overview}
            initialTab={section === 'decisions' ? 'decisions' : 'discussions'}
            collapsed={railCollapsed}
            onCollapsedChange={setRailCollapsed}
            onOpenTopic={(nextTopicId) =>
              onNavigate({ name: 'strategy', section: 'discussions', topicId: nextTopicId })
            }
          />
        </div>
      </div>

      <div hidden aria-hidden="true">
        {overviewState === 'error' ? (
          <div data-testid="strategy-overview-error" />
        ) : overviewState === 'ready' && overview ? (
          overview.available !== true ? (
            <div data-testid="strategy-overview-unavailable" />
          ) : (overview.homes?.length || 0) === 0 && (overview.participants?.length || 0) === 0 ? (
            <div data-testid="strategy-overview-empty" />
          ) : (
            <StrategyOverview data={overview} />
          )
        ) : null}
      </div>
    </div>
  )
}
