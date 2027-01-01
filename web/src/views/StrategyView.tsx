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
  addStrategyShortcut,
  getStrategyHandoffSnapshot,
  getStrategyOverview,
  getStrategyWorkspace,
  getStrategyWorkspaceSupport,
  isStrategySessionHandle,
  removeStrategyShortcut,
  selectStrategyProject,
  sendStrategyHandoffPrompt,
  subscribeStrategyWorkspaceSupport,
  type StrategyHandoffSnapshot,
  type StrategyWorkspaceSnapshot,
} from '../api'
import { StrategyCompanionRail } from '../components/strategy/StrategyCompanionRail'
import { OpenCodeSessionPane } from '../components/OpenCodeSessionPane'
import {
  STRATEGY_SETUPS_KEY,
  persistStrategySetups,
  readStrategySetups,
  strategySetupKey,
  withStrategySetup,
  type StrategyRailTab,
  type StrategySetupRecord,
  type StrategySetupsDoc,
} from '../sessions/layoutProfiles'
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

const PAIRED_FOCUS_TOKENS = ['pair', 'opencode', 'agy', 'shared'] as const
type PairedFocusToken = (typeof PAIRED_FOCUS_TOKENS)[number]
const PAIRED_PANE_IDS = ['opencode', 'agy'] as const

function isPairedFocusToken(value: unknown): value is PairedFocusToken {
  return typeof value === 'string' && (PAIRED_FOCUS_TOKENS as readonly string[]).includes(value)
}

function focusForLayout(saved: unknown, narrow: boolean): PairedFocusToken {
  const token = isPairedFocusToken(saved) ? saved : null
  if (narrow) return token === null || token === 'pair' ? 'opencode' : token
  return token === null || token === 'shared' ? 'pair' : token
}

function initialViewportWidth(): number {
  if (typeof window !== 'undefined' && typeof window.innerWidth === 'number' && window.innerWidth > 0) {
    return window.innerWidth
  }
  return 1440
}

function readStoredStrategySetups(): StrategySetupsDoc {
  try {
    if (typeof localStorage === 'undefined') return readStrategySetups(null)
    return readStrategySetups(localStorage.getItem(STRATEGY_SETUPS_KEY))
  } catch {
    return readStrategySetups(null)
  }
}

function persistStrategySetupsSafely(doc: StrategySetupsDoc): StrategySetupsDoc {
  try {
    if (typeof localStorage !== 'undefined') persistStrategySetups(localStorage, doc)
  } catch {
    // Private browsing or storage pressure: keep the in-memory copy.
  }
  return doc
}

function newPromptIdempotencyKey(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `snd_${crypto.randomUUID()}`
    }
  } catch {
    // fall through to a time-based key
  }
  return `snd_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
}

function countUserText(snapshot: StrategyHandoffSnapshot | null, text: string): number {
  if (!snapshot) return 0
  const needle = text.trim()
  if (!needle) return 0
  return snapshot.messages.filter((message) => {
    const role = message.role.trim().toLowerCase()
    return (role === 'user' || role.includes('user')) && message.text.trim() === needle
  }).length
}

function coverageSummary(coverage: Record<string, unknown>): string[] {
  const parts: string[] = []
  for (const [key, value] of Object.entries(coverage)) {
    if (typeof value === 'string' && value.trim()) parts.push(`${key}: ${value.trim()}`)
    else if (typeof value === 'number' || typeof value === 'boolean') parts.push(`${key}: ${String(value)}`)
    else if (Array.isArray(value)) {
      const items = value.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
      if (items.length) parts.push(`${key}: ${items.join(', ')}`)
    }
  }
  return parts
}

function sourceSummary(source: Record<string, unknown>): string[] {
  const parts: string[] = []
  for (const key of ['app', 'host']) {
    const value = source[key]
    if (typeof value === 'string' && value.trim()) parts.push(`${key}: ${value.trim()}`)
  }
  return parts
}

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
  const [viewportWidth, setViewportWidth] = useState(initialViewportWidth)
  const narrow = viewportWidth < 1024
  const [setupsDoc, setSetupsDoc] = useState<StrategySetupsDoc>(readStoredStrategySetups)
  const [focusToken, setFocusToken] = useState<PairedFocusToken>(() =>
    initialViewportWidth() < 1024 ? 'opencode' : 'pair',
  )
  const [railCollapsed, setRailCollapsed] = useState(() => initialViewportWidth() < 1024)
  const explicitRailTab: StrategyRailTab | null =
    section === 'decisions' ? 'decisions' : section === 'discussions' ? 'discussions' : null
  const [railTab, setRailTab] = useState<StrategyRailTab>(() => explicitRailTab ?? 'discussions')
  const [agyDraft, setAgyDraft] = useState('')
  const [agySnapshot, setAgySnapshot] = useState<StrategyHandoffSnapshot | null>(null)
  const [agySnapshotKey, setAgySnapshotKey] = useState('')
  const [agyLoading, setAgyLoading] = useState(false)
  const [agyError, setAgyError] = useState('')
  const [agyRefreshTick, setAgyRefreshTick] = useState(0)
  const [agySending, setAgySending] = useState(false)
  const [agySendNotice, setAgySendNotice] = useState('')
  const [agySendError, setAgySendError] = useState('')
  const [uncertainByKey, setUncertainByKey] = useState<Record<string, { text: string; key: string }>>({})
  const [shortcutSaving, setShortcutSaving] = useState(false)
  const [shortcutNotice, setShortcutNotice] = useState('')
  const [shortcutError, setShortcutError] = useState('')
  const [focusTick, setFocusTick] = useState(0)

  const agyTranscriptRef = useRef<HTMLDivElement | null>(null)
  const agyComposerRef = useRef<HTMLTextAreaElement | null>(null)
  const agyPaneRef = useRef<HTMLDivElement | null>(null)
  const opencodePaneRef = useRef<HTMLDivElement | null>(null)
  const sharedPaneRef = useRef<HTMLDivElement | null>(null)
  const pendingByKeyRef = useRef<Record<string, { text: string; key: string }>>({})
  const scrollTopRef = useRef(0)
  const scrollTimerRef = useRef<number | null>(null)
  const agyKeyRef = useRef('')
  const prevAgyKeyRef = useRef('')
  const focusTokenRef = useRef<PairedFocusToken>(focusToken)
  const lastClientRef = useRef<'opencode' | 'agy'>('opencode')
  const pendingFocusRef = useRef<PairedFocusToken | null>(null)
  const prevSectionRef = useRef(section)
  const prevNarrowRef = useRef(narrow)
  const setupsDocRef = useRef(setupsDoc)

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
  const clientLabel = (id: string) => {
    const client = clients.find((item) => item.id === id)
    return client?.label || client?.display || client?.participant || id
  }
  const agyLabel = clientLabel('agy')
  const opencodeLabel = clientLabel('opencode')
  const agyHandoffKey = agySetup?.handoff_key ?? ''
  const agyNativeOnly = Boolean(agySetup && (agySetup.native_only || agySetup.mode === 'native_only'))
  const agyHasFallback = !agySetup || agyNativeOnly || !agyHandoffKey
  const agySourceHandle =
    agySetup && agySetup.source && typeof agySetup.source.original_handle === 'string'
      ? agySetup.source.original_handle.trim()
      : ''
  const agyOriginalHandle = agySourceHandle || agySetup?.session_handle || ''
  const agyDest = agyHandoffKey || agySetup?.session_handle || (project?.id ? `${project.id}:agy` : '')
  const agyKey =
    project && agyDest
      ? strategySetupKey(project.id, 'agy', agyDest) || strategySetupKey(project.id, 'agy', `${project.id}:agy`)
      : ''
  const agyUncertain = agyKey ? uncertainByKey[agyKey] ?? null : null
  const activeAgySnapshot = agySnapshotKey === agyHandoffKey && agyHandoffKey ? agySnapshot : null
  const agyBusy = !agyHasFallback && (agyLoading || (!activeAgySnapshot && !agyError))
  const agyComposerAvailable = Boolean(activeAgySnapshot?.available) && !agyHasFallback
  const narrowPane: PairedFocusToken = focusToken === 'pair' ? 'opencode' : focusToken
  const wideFocusPane: 'opencode' | 'agy' = focusToken === 'agy' ? 'agy' : 'opencode'
  const showOpencode = narrow
    ? narrowPane === 'opencode'
    : focusToken === 'pair' || wideFocusPane === 'opencode'
  const showAgy = narrow ? narrowPane === 'agy' : focusToken === 'pair' || wideFocusPane === 'agy'
  const showSharedMain = narrow && narrowPane === 'shared'

  agyKeyRef.current = agyKey
  focusTokenRef.current = focusToken
  setupsDocRef.current = setupsDoc

  const saveSetup = (key: string, patch: Partial<StrategySetupRecord>) => {
    if (!key) return
    setSetupsDoc((prev) => {
      const next = withStrategySetup(prev, key, { ...patch, updatedAt: Date.now() })
      return next === prev ? prev : persistStrategySetupsSafely(next)
    })
  }

  const persistAgyScroll = (key: string, top: number) => {
    if (!key) return
    setSetupsDoc((prev) => {
      const scroll = { ...(prev.setups[key]?.scroll ?? {}), agy: Math.max(0, Math.round(top)) }
      const next = withStrategySetup(prev, key, { scroll, updatedAt: Date.now() })
      return next === prev ? prev : persistStrategySetupsSafely(next)
    })
  }

  const flushAgyScroll = (key: string) => {
    if (scrollTimerRef.current != null && typeof window !== 'undefined') {
      window.clearTimeout(scrollTimerRef.current)
      scrollTimerRef.current = null
    }
    if (key) persistAgyScroll(key, scrollTopRef.current)
  }

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onResize = () => setViewportWidth(initialViewportWidth())
    onResize()
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  useEffect(() => {
    const previousKey = prevAgyKeyRef.current
    if (previousKey && previousKey !== agyKey) flushAgyScroll(previousKey)
    prevAgyKeyRef.current = agyKey
    const record = agyKey ? setupsDocRef.current.setups[agyKey] : undefined
    setAgyDraft(record?.draft ?? '')
    setAgySendNotice('')
    setAgySendError('')
    scrollTopRef.current = typeof record?.scroll?.agy === 'number' ? record.scroll.agy : 0
    const nextFocus = focusForLayout(record?.focus, narrow)
    setFocusToken(nextFocus)
    focusTokenRef.current = nextFocus
    if (nextFocus === 'opencode' || nextFocus === 'agy') lastClientRef.current = nextFocus
    if (typeof record?.railCollapsed === 'boolean') setRailCollapsed(narrow ? true : record.railCollapsed)
    else setRailCollapsed(narrow)
    setRailTab(explicitRailTab ?? record?.railTab ?? 'discussions')
  }, [agyKey])

  useEffect(() => {
    return () => {
      if (scrollTimerRef.current != null && typeof window !== 'undefined') {
        window.clearTimeout(scrollTimerRef.current)
        scrollTimerRef.current = null
      }
      const key = agyKeyRef.current
      if (!key) return
      const current = setupsDocRef.current
      const next = withStrategySetup(current, key, {
        scroll: { ...(current.setups[key]?.scroll ?? {}), agy: Math.max(0, Math.round(scrollTopRef.current)) },
        updatedAt: Date.now(),
      })
      if (next !== current) persistStrategySetupsSafely(next)
    }
  }, [])

  useEffect(() => {
    if (prevNarrowRef.current === narrow) return
    prevNarrowRef.current = narrow
    if (narrow) setRailCollapsed(true)
    const record = agyKeyRef.current ? setupsDocRef.current.setups[agyKeyRef.current] : undefined
    const nextFocus = focusForLayout(record?.focus, narrow)
    setFocusToken(nextFocus)
    focusTokenRef.current = nextFocus
    if (nextFocus === 'opencode' || nextFocus === 'agy') lastClientRef.current = nextFocus
  }, [narrow])

  useEffect(() => {
    if (prevSectionRef.current === section) return
    prevSectionRef.current = section
    const next = explicitRailTab ?? 'discussions'
    setRailTab(next)
    saveSetup(agyKeyRef.current, { railTab: next })
  }, [section, explicitRailTab])

  useEffect(() => {
    if (!agyHandoffKey || agyNativeOnly) {
      setAgySnapshot(null)
      setAgySnapshotKey('')
      setAgyLoading(false)
      setAgyError('')
      return
    }
    let cancelled = false
    setAgyLoading(true)
    setAgyError('')
    getStrategyHandoffSnapshot(agyHandoffKey)
      .then((next) => {
        if (cancelled) return
        setAgySnapshot(next)
        setAgySnapshotKey(agyHandoffKey)
      })
      .catch((err: unknown) => {
        if (cancelled) return
        setAgySnapshot(null)
        setAgySnapshotKey(agyHandoffKey)
        setAgyError(strategyErrorMessage(err, 'Could not load the conversation snapshot.'))
      })
      .finally(() => {
        if (!cancelled) setAgyLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [agyHandoffKey, agyNativeOnly, agyRefreshTick])

  useEffect(() => {
    if (!showAgy || agyHasFallback) return
    const saved = agyKey ? setupsDocRef.current.setups[agyKey]?.scroll?.agy : undefined
    if (typeof saved !== 'number' || saved < 0) return
    if (typeof window === 'undefined') return
    const apply = () => {
      const el = agyTranscriptRef.current
      if (el) el.scrollTop = saved
    }
    if (typeof window.requestAnimationFrame === 'function') {
      const frame = window.requestAnimationFrame(apply)
      return () => window.cancelAnimationFrame(frame)
    }
    const timer = window.setTimeout(apply, 0)
    return () => window.clearTimeout(timer)
  }, [agyKey, agyHandoffKey, agyLoading, agySnapshotKey, showAgy, narrow, focusToken])

  useEffect(() => {
    if (!narrow) {
      pendingFocusRef.current = null
      return
    }
    const target = pendingFocusRef.current
    if (!target) return
    pendingFocusRef.current = null
    if (target === 'agy') {
      const composer = agyComposerRef.current
      if (composer && !composer.disabled && typeof composer.focus === 'function') composer.focus()
      else agyPaneRef.current?.focus()
    } else if (target === 'opencode') {
      opencodePaneRef.current?.focus()
    } else if (target === 'shared') {
      sharedPaneRef.current?.focus()
    }
  }, [narrow, focusToken, focusTick])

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

  const persistFocus = (next: PairedFocusToken) => {
    setFocusToken(next)
    focusTokenRef.current = next
    if (next === 'opencode' || next === 'agy') lastClientRef.current = next
    saveSetup(agyKey, { focus: next })
  }

  const selectNarrowPane = (target: PairedFocusToken) => {
    pendingFocusRef.current = target
    persistFocus(target)
    setFocusTick((value) => value + 1)
  }

  const toggleLayout = (next: 'pair' | 'focus') => {
    if (next === 'pair') {
      persistFocus('pair')
      return
    }
    const target = focusToken === 'opencode' || focusToken === 'agy' ? focusToken : lastClientRef.current
    persistFocus(target)
  }

  const handleRailTabChange = (next: StrategyRailTab) => {
    setRailTab(next)
    saveSetup(agyKey, { railTab: next })
  }

  const handleRailCollapsedChange = (next: boolean) => {
    const patch: Partial<StrategySetupRecord> = { railCollapsed: next }
    if (narrow) {
      const target: PairedFocusToken = next ? lastClientRef.current || 'opencode' : 'shared'
      patch.focus = target
      pendingFocusRef.current = target
      setFocusToken(target)
      focusTokenRef.current = target
      setFocusTick((value) => value + 1)
    }
    setRailCollapsed(next)
    saveSetup(agyKey, patch)
  }

  const saveAgyShortcut = async () => {
    if (!snapshot || !project || !agyOriginalHandle || shortcutSaving) return
    setShortcutSaving(true)
    setShortcutNotice('')
    setShortcutError('')
    try {
      const title = agySetup.title || agySetup.display || undefined
      await addStrategyShortcut({
        project: project.id,
        client: 'agy',
        original_handle: agyOriginalHandle,
        ...(title ? { title } : {}),
        expected_revision: snapshot.revision,
      })
      setShortcutNotice('Private shortcut saved.')
    } catch (err: unknown) {
      setShortcutError(strategyErrorMessage(err, 'Could not save the private shortcut.'))
    } finally {
      setShortcutSaving(false)
    }
  }

  const clearUncertain = (setupKey: string) => {
    setUncertainByKey((prev) => {
      if (!(setupKey in prev)) return prev
      const next = { ...prev }
      delete next[setupKey]
      return next
    })
  }

  const sendAgyPrompt = async (rawText: string) => {
    if (!agyHandoffKey || agySending) return
    const text = rawText.trim()
    if (!text) return
    const setupKeyAtSend = agyKey
    const existing = pendingByKeyRef.current[setupKeyAtSend]
    const key = existing && existing.text.trim() === text ? existing.key : newPromptIdempotencyKey()
    const pending = { text, key }
    pendingByKeyRef.current[setupKeyAtSend] = pending
    const handoffAtSend = agyHandoffKey
    const previousSnapshot = agySnapshotKey === handoffAtSend ? agySnapshot : null
    setAgySending(true)
    setAgySendError('')
    setAgySendNotice('')
    try {
      await sendStrategyHandoffPrompt(handoffAtSend, text, key)
      delete pendingByKeyRef.current[setupKeyAtSend]
      saveSetup(setupKeyAtSend, { draft: '' })
      clearUncertain(setupKeyAtSend)
      if (agyKeyRef.current === setupKeyAtSend) {
        setAgyDraft('')
        setAgySendNotice('Prompt sent.')
        setAgyRefreshTick((value) => value + 1)
      }
    } catch (err: unknown) {
      const failure = strategyErrorMessage(err, 'Could not send the prompt.')
      let reconciled: StrategyHandoffSnapshot | null = null
      let delivered = false
      try {
        reconciled = await getStrategyHandoffSnapshot(handoffAtSend)
        delivered = countUserText(reconciled, text) > countUserText(previousSnapshot, text)
      } catch {
        delivered = false
      }
      if (delivered && reconciled) {
        delete pendingByKeyRef.current[setupKeyAtSend]
        saveSetup(setupKeyAtSend, { draft: '' })
        clearUncertain(setupKeyAtSend)
        if (agyKeyRef.current === setupKeyAtSend) {
          setAgySnapshot(reconciled)
          setAgySnapshotKey(handoffAtSend)
          setAgyError('')
          setAgyLoading(false)
          setAgyDraft('')
          setAgySendNotice('Prompt delivered.')
        }
      } else {
        setUncertainByKey((prev) => ({ ...prev, [setupKeyAtSend]: pending }))
        if (agyKeyRef.current === setupKeyAtSend) {
          setAgySendError(failure)
          setAgySendNotice('')
        }
      }
    } finally {
      setAgySending(false)
    }
  }

  const handleAgyTranscriptScroll = () => {
    const el = agyTranscriptRef.current
    if (!el) return
    scrollTopRef.current = el.scrollTop
    const key = agyKeyRef.current
    if (!key || typeof window === 'undefined') return
    if (scrollTimerRef.current != null) window.clearTimeout(scrollTimerRef.current)
    scrollTimerRef.current = window.setTimeout(() => {
      scrollTimerRef.current = null
      persistAgyScroll(agyKeyRef.current, scrollTopRef.current)
    }, 150)
  }

  const opencodeHandle = opencodeSetup?.session_handle ?? ''
  const opencodeMode = opencodeSetup?.mode ?? ''
  const opencodeReady =
    isStrategySessionHandle(opencodeHandle) && (opencodeMode === 'direct_resume' || opencodeMode === 'handoff_complete')

  const opencodePane = (
    <div
      ref={opencodePaneRef}
      tabIndex={-1}
      data-testid="strategy-opencode-pane"
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-lg border border-border focus-visible:outline-none"
    >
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
          <p className="text-sm font-medium text-foreground">No {opencodeLabel} conversation connected</p>
          <p>Connect or import {opencodeLabel} for this project to continue the paired strategy conversation.</p>
          <button type="button" className={PAIRED_BUTTON} onClick={() => nextSliceNotice('Continue in Amaryl')}>
            Continue in Amaryl
          </button>
        </div>
      )}
    </div>
  )

  const agyAttributionSource =
    activeAgySnapshot && Object.keys(activeAgySnapshot.source).length
      ? activeAgySnapshot.source
      : agySetup?.source ?? {}
  const agyAttributionCoverage =
    activeAgySnapshot && Object.keys(activeAgySnapshot.coverage).length
      ? activeAgySnapshot.coverage
      : agySetup?.coverage ?? {}
  const agyAttributionOmissions =
    activeAgySnapshot && activeAgySnapshot.omissions.length
      ? activeAgySnapshot.omissions
      : agySetup?.omissions ?? []
  const agyNoSyncNotice = activeAgySnapshot?.no_sync_notice || agySetup?.no_sync_notice || ''
  const agySourceParts = sourceSummary(agyAttributionSource)
  const agyCoverageParts = coverageSummary(agyAttributionCoverage)
  const agyImported = activeAgySnapshot ? activeAgySnapshot.imported : Boolean(agySetup?.imported)
  const agyResponding = activeAgySnapshot
    ? `${activeAgySnapshot.responding_client || 'not reported'} · ${activeAgySnapshot.responding_model || 'not reported'}`
    : agyBusy
      ? 'loading…'
      : 'not reported'
  const agyComposerPlaceholder = agyComposerAvailable
    ? `Message ${agyLabel}`
    : activeAgySnapshot && activeAgySnapshot.available !== true
      ? activeAgySnapshot.reason || 'Conversation unavailable'
      : agyError || 'Conversation unavailable'

  const agyPane = (
    <div
      ref={agyPaneRef}
      tabIndex={-1}
      data-testid="strategy-agy-pane"
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-lg border border-border focus-visible:outline-none"
    >
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-card px-3 py-2">
        <div className="min-w-0">
          <h2 className="truncate text-[12px] font-semibold tracking-tight text-foreground">{agyLabel}</h2>
          {agySetup?.display || agySetup?.title ? (
            <p className="truncate text-[11px] text-muted-foreground">{agySetup?.display || agySetup?.title}</p>
          ) : null}
        </div>
        {agySetup?.mode ? (
          <span className="shrink-0 text-[11px] text-muted-foreground">Mode: {agySetup.mode}</span>
        ) : null}
      </header>
      {agyHasFallback ? (
        <div data-testid="strategy-agy-fallback" className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3 text-xs">
          {agySetup && agyOriginalHandle ? (
            <>
              <p className="font-medium text-foreground">This conversation can only be opened in {agyLabel}.</p>
              {agySetup.reason ? <p className="text-[11px] text-muted-foreground">{agySetup.reason}</p> : null}
              <p className="text-[11px] text-muted-foreground">
                Save a private shortcut to reopen the original conversation in {agyLabel} without importing or faking a
                resume here.
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  data-testid="strategy-agy-save-shortcut"
                  className={PAIRED_BUTTON}
                  disabled={shortcutSaving || !snapshot}
                  onClick={() => void saveAgyShortcut()}
                >
                  {shortcutSaving ? 'Saving…' : 'Save private shortcut'}
                </button>
                {shortcutNotice ? (
                  <span role="status" className="text-[11px] text-foreground">
                    {shortcutNotice}
                  </span>
                ) : null}
                {shortcutError ? (
                  <span role="alert" className="text-[11px] text-foreground">
                    {shortcutError}
                  </span>
                ) : null}
              </div>
            </>
          ) : agyNativeOnly ? (
            <>
              <p className="font-medium text-foreground">This conversation can only be opened in {agyLabel}.</p>
              {agySetup?.reason ? <p className="text-[11px] text-muted-foreground">{agySetup.reason}</p> : null}
              <p className="text-[11px] text-muted-foreground">
                Native-only conversations cannot be resumed or messaged from this workspace.
              </p>
            </>
          ) : (
            <>
              <p className="font-medium text-foreground">No {agyLabel} conversation connected</p>
              <p className="text-[11px] text-muted-foreground">
                Connect or import an {agyLabel} conversation for this project to continue it in the paired workspace.
              </p>
            </>
          )}
          <div className="flex flex-col gap-0.5 text-[11px] text-muted-foreground">
            <p>Imported: {agySetup?.imported ? 'Yes' : 'No'}</p>
            {agySourceParts.length ? <p className="break-words">Source: {agySourceParts.join(' · ')}</p> : null}
            <p className="break-words">
              Coverage: {agyCoverageParts.length ? agyCoverageParts.join(' · ') : 'not reported'}
            </p>
            {agyAttributionOmissions.length ? (
              <ul className="list-disc pl-4">
                {agyAttributionOmissions.map((item, index) => (
                  <li key={`fallback-omission-${index}`} className="break-words">
                    {item}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
          {agyNoSyncNotice ? <p className="text-[11px] text-muted-foreground">{agyNoSyncNotice}</p> : null}
        </div>
      ) : (
        <>
          <div
            data-testid="strategy-agy-attribution"
            className="flex shrink-0 flex-col gap-0.5 border-b border-border bg-card px-3 py-2 text-[11px] text-muted-foreground"
          >
            <p className="text-foreground">Responding: {agyResponding}</p>
            <p>Imported: {agyImported ? 'Yes' : 'No'}</p>
            {activeAgySnapshot?.state ? <p>State: {activeAgySnapshot.state}</p> : null}
            {agySourceParts.length ? <p className="break-words">Source: {agySourceParts.join(' · ')}</p> : null}
            <p className="break-words">
              Coverage: {agyCoverageParts.length ? agyCoverageParts.join(' · ') : 'not reported'}
            </p>
            <div>
              <p>Omissions: {agyAttributionOmissions.length ? '' : 'none'}</p>
              {agyAttributionOmissions.length ? (
                <ul className="list-disc pl-4">
                  {agyAttributionOmissions.map((item, index) => (
                    <li key={`omission-${index}`} className="break-words">
                      {item}
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
            {agyNoSyncNotice ? <p className="break-words">{agyNoSyncNotice}</p> : null}
            {activeAgySnapshot && activeAgySnapshot.available !== true ? (
              <p role="status" className="text-foreground">
                Conversation unavailable: {activeAgySnapshot.reason || 'not available'}
              </p>
            ) : null}
          </div>
          <div
            ref={agyTranscriptRef}
            data-testid="strategy-agy-transcript"
            onScroll={handleAgyTranscriptScroll}
            className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3 text-xs"
          >
            {agyBusy ? (
              <p role="status" className="text-muted-foreground">
                Loading conversation…
              </p>
            ) : agyError ? (
              <div role="alert" className="flex flex-col items-start gap-2 text-muted-foreground">
                <p className="text-foreground">{agyError}</p>
                <button
                  type="button"
                  className={PAIRED_BUTTON}
                  onClick={() => setAgyRefreshTick((value) => value + 1)}
                >
                  Retry
                </button>
              </div>
            ) : activeAgySnapshot ? (
              activeAgySnapshot.messages.length ? (
                activeAgySnapshot.messages.map((message) => (
                  <article
                    key={message.id}
                    data-role={message.role}
                    className={
                      message.role.toLowerCase() === 'user'
                        ? 'max-w-[90%] self-end rounded-md border border-border bg-muted px-2.5 py-1.5'
                        : 'max-w-[90%] self-start rounded-md border border-border bg-background px-2.5 py-1.5'
                    }
                  >
                    <p className="mb-0.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                      {message.role || 'assistant'}
                    </p>
                    <p className="whitespace-pre-wrap break-words text-foreground">{message.text}</p>
                  </article>
                ))
              ) : activeAgySnapshot.available === false ? (
                <p role="status" className="text-muted-foreground">
                  {activeAgySnapshot.reason || 'Conversation unavailable.'}
                </p>
              ) : (
                <p className="text-muted-foreground">No messages in this conversation yet.</p>
              )
            ) : (
              <p className="text-muted-foreground">Conversation snapshot is not available.</p>
            )}
          </div>
          <div className="flex shrink-0 flex-col gap-1.5 border-t border-border bg-card p-3">
            {agySendError ? (
              <div role="alert" data-testid="strategy-agy-send-error" className="text-[11px] text-foreground">
                {agySendError}
              </div>
            ) : null}
            {agyUncertain ? (
              <div
                role="status"
                data-testid="strategy-agy-uncertain"
                className="flex flex-wrap items-center gap-2 text-[11px] text-foreground"
              >
                <span>Delivery could not be confirmed. Retry reuses the same request key.</span>
                <button
                  type="button"
                  data-testid="strategy-agy-retry"
                  className={PAIRED_BUTTON}
                  disabled={agySending}
                  onClick={() => void sendAgyPrompt(agyUncertain.text)}
                >
                  Retry
                </button>
              </div>
            ) : null}
            {agySendNotice ? (
              <p role="status" className="text-[11px] text-muted-foreground">
                {agySendNotice}
              </p>
            ) : null}
            <form
              className="flex items-end gap-2"
              onSubmit={(event) => {
                event.preventDefault()
                void sendAgyPrompt(agyDraft)
              }}
            >
              <textarea
                ref={agyComposerRef}
                data-testid="strategy-agy-composer"
                aria-label={`Message ${agyLabel}`}
                rows={2}
                value={agyDraft}
                disabled={!agyComposerAvailable || agySending}
                placeholder={agyComposerPlaceholder}
                onChange={(event) => {
                  const next = event.target.value
                  setAgyDraft(next)
                  saveSetup(agyKey, { draft: next })
                }}
                className="min-h-16 min-w-0 flex-1 resize-y rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
              />
              <button
                type="submit"
                data-testid="strategy-agy-send"
                className={PAIRED_BUTTON}
                disabled={!agyComposerAvailable || agySending || !agyDraft.trim()}
              >
                {agySending ? 'Sending…' : 'Send'}
              </button>
            </form>
          </div>
        </>
      )}
    </div>
  )

  const paneWrapperClass =
    narrow || focusToken !== 'pair'
      ? 'flex min-h-0 min-w-0 flex-1 flex-col'
      : 'flex min-h-0 min-w-0 flex-col'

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
          {!narrow ? (
            <div role="group" aria-label="Layout" className="flex gap-1">
              <button
                type="button"
                aria-pressed={focusToken === 'pair'}
                className={focusToken === 'pair' ? PAIRED_BUTTON_ACTIVE : PAIRED_BUTTON}
                onClick={() => toggleLayout('pair')}
              >
                Pair
              </button>
              <button
                type="button"
                aria-pressed={focusToken !== 'pair'}
                className={focusToken !== 'pair' ? PAIRED_BUTTON_ACTIVE : PAIRED_BUTTON}
                onClick={() => toggleLayout('focus')}
              >
                Focus
              </button>
            </div>
          ) : null}
          <button type="button" className={PAIRED_BUTTON} onClick={() => nextSliceNotice('Import existing session')}>
            Import existing session
          </button>
        </div>
        {narrow ? (
          <div
            data-testid="strategy-pane-switcher"
            role="group"
            aria-label="Strategy panes"
            className="flex w-full flex-wrap gap-1"
          >
            {PAIRED_PANE_IDS.map((id) => (
              <button
                key={id}
                type="button"
                data-testid={`strategy-pane-${id}`}
                aria-pressed={narrowPane === id}
                className={narrowPane === id ? PAIRED_BUTTON_ACTIVE : PAIRED_BUTTON}
                onClick={() => selectNarrowPane(id)}
              >
                {clientLabel(id)}
              </button>
            ))}
            <button
              type="button"
              data-testid="strategy-pane-shared"
              aria-pressed={narrowPane === 'shared'}
              className={narrowPane === 'shared' ? PAIRED_BUTTON_ACTIVE : PAIRED_BUTTON}
              onClick={() => selectNarrowPane('shared')}
            >
              Shared
            </button>
          </div>
        ) : null}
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
        {!narrow ? (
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
                <button
                  type="button"
                  className={PAIRED_BUTTON}
                  onClick={() => nextSliceNotice(`+ New ${opencodeLabel}`)}
                >
                  + New {opencodeLabel}
                </button>
                <button
                  type="button"
                  className={PAIRED_BUTTON}
                  onClick={() => nextSliceNotice(`+ New ${agyLabel}`)}
                >
                  + New {agyLabel}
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
        ) : null}

        <div
          className={
            narrow
              ? showSharedMain
                ? 'hidden'
                : 'flex min-h-0 min-w-0 flex-1 flex-col gap-2 p-2'
              : focusToken === 'pair'
                ? 'grid min-h-0 min-w-0 flex-1 grid-cols-2 gap-2 p-2'
                : 'flex min-h-0 min-w-0 flex-1 flex-col gap-2 p-2'
          }
        >
          <div className={showOpencode ? paneWrapperClass : 'hidden'}>{opencodePane}</div>
          <div className={showAgy ? paneWrapperClass : 'hidden'}>{agyPane}</div>
        </div>

        <div
          ref={sharedPaneRef}
          tabIndex={narrow && narrowPane === 'shared' ? -1 : undefined}
          data-testid={narrow && narrowPane === 'shared' ? 'strategy-shared-pane' : undefined}
          className={
            narrow
              ? narrowPane === 'shared'
                ? 'flex min-h-0 min-w-0 flex-1 flex-col p-2 focus-visible:outline-none'
                : 'flex min-h-0 min-w-0 shrink-0 flex-col py-2 pr-2'
              : 'flex min-h-0 min-w-0 shrink-0 flex-col py-2 pr-2'
          }
        >
          <StrategyCompanionRail
            key={agyKey || 'none'}
            overview={overview}
            initialTab={railTab}
            activeTab={railTab}
            onTabChange={handleRailTabChange}
            collapsed={narrow ? narrowPane !== 'shared' : railCollapsed}
            onCollapsedChange={handleRailCollapsedChange}
            onOpenTopic={(nextTopicId) =>
              onNavigate({ name: 'strategy', section: 'discussions', topicId: nextTopicId })
            }
            viewportWidth={viewportWidth}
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
