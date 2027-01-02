import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from 'react'
import type { Route, StrategySection } from '../app/route'
import { openNamedWorkspaceWindow } from '../app/windows'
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
  cancelStrategyImport,
  confirmStrategyImport,
  confirmStrategyShare,
  coverageSummary,
  formatStrategyTimestamp,
  getStrategyHandoffSnapshot,
  getStrategyOverview,
  getStrategyShare,
  getStrategyWorkspace,
  getStrategyWorkspaceSupport,
  isStrategySessionHandle,
  listStrategyOriginals,
  mergeAgySnapshot,
  parseStrategyHandoffSnapshot,
  previewStrategyImport,
  previewStrategyShare,
  removeStrategyShortcut,
  replaceStrategySetup,
  scanStrategyOriginals,
  selectStrategyProject,
  sendStrategyHandoffPrompt,
  strategyHandoffEventsUrl,
  subscribeStrategyWorkspaceSupport,
  unlinkStrategySetup,
  type StrategyHandoffSnapshot,
  type StrategyImportPreviewResponse,
  type StrategyOriginal,
  type StrategySharePreviewResponse,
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

const SHARE_POSITION_OPTIONS: Array<{ value: string; label: string }> = [
  { value: '', label: 'None (non-voting)' },
  { value: 'agree', label: 'Agree' },
  { value: 'amend', label: 'Amend' },
  { value: 'object', label: 'Object' },
  { value: 'uncertain', label: 'Uncertain' },
]

const SHARE_STATUS_LABELS: Record<string, string> = {
  published: 'Published',
  invited: 'Invited',
  delivered: 'Delivered',
  answered: 'Answered',
  failed: 'Failed',
}

function shareStatusLabel(status: string): string {
  const code = String(status || '').trim().toLowerCase()
  if (SHARE_STATUS_LABELS[code]) return SHARE_STATUS_LABELS[code]
  return code ? code.charAt(0).toUpperCase() + code.slice(1) : 'Invited'
}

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

/** Read one query parameter from the current Strategy hash (e.g. `project`, `outcome`). */
function readStrategyHashParam(hash: string, name: string): string {
  const raw = String(hash || '')
  const queryIndex = raw.indexOf('?')
  if (queryIndex < 0) return ''
  return (new URLSearchParams(raw.slice(queryIndex + 1)).get(name) || '').trim()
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
  canOpenWindows?: boolean
  onNavigate: (route: Route) => void
}

const PAIRED_BUTTON =
  'min-h-8 cursor-pointer rounded-md border border-border bg-background px-2.5 text-[11px] font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50'
const PAIRED_BUTTON_ACTIVE =
  'min-h-8 cursor-pointer rounded-md border border-border bg-accent px-2.5 text-[11px] font-medium text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring'
const PAIRED_BUTTON_COMPACT =
  'min-h-7 cursor-pointer rounded-md border border-border bg-background px-2 text-[11px] font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50'
const PAIRED_BUTTON_COMPACT_ACTIVE =
  'min-h-7 cursor-pointer rounded-md border border-border bg-accent px-2 text-[11px] font-medium text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50'
const PAIRED_PILL =
  'min-h-8 shrink-0 cursor-pointer rounded-full border border-border bg-background px-3 text-[11px] font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50'
const PAIRED_PILL_ACTIVE =
  'min-h-8 shrink-0 cursor-pointer rounded-full border border-border bg-accent px-3 text-[11px] font-medium text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50'
const CLIENT_LABEL_FALLBACK: Record<string, string> = { opencode: 'OpenCode', agy: 'Antigravity' }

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

function sourceSummary(source: Record<string, unknown>): string[] {
  const parts: string[] = []
  for (const key of ['app', 'host']) {
    const value = source[key]
    if (typeof value === 'string' && value.trim()) parts.push(`${key}: ${value.trim()}`)
  }
  return parts
}

export function PairedStrategyView({ section, topicId, canOpenWindows = false, onNavigate }: PairedProps) {
  const support = useSyncExternalStore(
    subscribeStrategyWorkspaceSupport,
    getStrategyWorkspaceSupport,
    getStrategyWorkspaceSupport,
  )
  const [fallbackSnapshot, setFallbackSnapshot] = useState<StrategyWorkspaceSnapshot | null>(null)
  const snapshot = support.snapshot ?? fallbackSnapshot
  const overviewResource = useStrategyResource<StrategyOverviewResponse>(STRATEGY_OVERVIEW_KEY, getStrategyOverview)
  const overview = overviewResource.data
  const snapshotOutcomes = snapshot?.accepted_outcomes
  const overviewOutcomes = overview?.accepted_outcomes
  const railOutcomes =
    snapshotOutcomes && snapshotOutcomes.length > 0 ? snapshotOutcomes : overviewOutcomes
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const workspaceLoading = !error && (!support.checked || (support.supported && !snapshot))
  const [switching, setSwitching] = useState(false)
  const [viewportWidth, setViewportWidth] = useState(initialViewportWidth)
  const narrow = viewportWidth < 1024
  const [setupsDoc, setSetupsDoc] = useState<StrategySetupsDoc>(readStoredStrategySetups)
  const [focusToken, setFocusToken] = useState<PairedFocusToken>(() =>
    initialViewportWidth() < 1024 ? 'opencode' : 'pair',
  )
  const [railCollapsed, setRailCollapsed] = useState(() => initialViewportWidth() < 1024)
  const explicitRailTab: StrategyRailTab | null =
    section === 'decisions' || section === 'research'
      ? 'decisions'
      : section === 'discussions'
        ? 'discussions'
        : null
  const [railTab, setRailTab] = useState<StrategyRailTab>(() => explicitRailTab ?? 'discussions')
  const [activeTopicId, setActiveTopicId] = useState(() => topicId ?? '')
  const [checkpoints, setCheckpoints] = useState<Record<string, number | null>>({})
  const [hash, setHash] = useState(() => (typeof window !== 'undefined' ? window.location.hash : ''))
  const hashQuery = parseStrategyHashQuery(hash)
  const linkedProjectId = readStrategyHashParam(hash, 'project')
  const linkedOutcomeId = readStrategyHashParam(hash, 'outcome')
  const linkedTopicId = hashQuery.topicId || ''
  const [dismissedLinkedProject, setDismissedLinkedProject] = useState('')
  const [agyDraft, setAgyDraft] = useState('')
  const [agySnapshot, setAgySnapshot] = useState<StrategyHandoffSnapshot | null>(null)
  const [agySnapshotKey, setAgySnapshotKey] = useState('')
  const [agyLoading, setAgyLoading] = useState(false)
  const [agyError, setAgyError] = useState('')
  const [agyRefreshTick, setAgyRefreshTick] = useState(0)
  const [agyLoadingEarlier, setAgyLoadingEarlier] = useState(false)
  const [agyPolling, setAgyPolling] = useState(false)
  const [agySending, setAgySending] = useState(false)
  const [agySendNotice, setAgySendNotice] = useState('')
  const [agySendError, setAgySendError] = useState('')
  const [uncertainByKey, setUncertainByKey] = useState<Record<string, { text: string; key: string }>>({})
  const [shortcutSaving, setShortcutSaving] = useState(false)
  const [shortcutNotice, setShortcutNotice] = useState('')
  const [shortcutError, setShortcutError] = useState('')
  const [focusTick, setFocusTick] = useState(0)
  const [continueOpen, setContinueOpen] = useState(false)
  const [continueFilter, setContinueFilter] = useState<'' | 'opencode' | 'agy'>('')
  const [originals, setOriginals] = useState<StrategyOriginal[]>([])
  const [originalsLoading, setOriginalsLoading] = useState(false)
  const [originalsError, setOriginalsError] = useState('')
  const [originalsNotice, setOriginalsNotice] = useState('')
  const [originalsAvailable, setOriginalsAvailable] = useState(true)
  const [originalsReason, setOriginalsReason] = useState('')
  const [scanning, setScanning] = useState(false)
  const [importPreview, setImportPreview] = useState<StrategyImportPreviewResponse | null>(null)
  const [importPendingHandle, setImportPendingHandle] = useState('')
  const [importBusy, setImportBusy] = useState(false)
  const [importError, setImportError] = useState('')
  const [importNotice, setImportNotice] = useState('')
  const [originalShortcutBusy, setOriginalShortcutBusy] = useState('')
  const [unlinkConfirm, setUnlinkConfirm] = useState('')
  const [unlinkBusy, setUnlinkBusy] = useState(false)
  const [replaceBusyHandle, setReplaceBusyHandle] = useState('')
  const [shareClient, setShareClient] = useState('')
  const [shareFinding, setShareFinding] = useState('')
  const [shareRecipients, setShareRecipients] = useState<string[]>([])
  const [sharePosition, setSharePosition] = useState('')
  const [sharePreview, setSharePreview] = useState<StrategySharePreviewResponse | null>(null)
  const [shareResult, setShareResult] = useState<StrategySharePreviewResponse | null>(null)
  const [shareReadbackBusy, setShareReadbackBusy] = useState(false)
  const [shareBusy, setShareBusy] = useState(false)
  const [shareError, setShareError] = useState('')
  const [shareNotice, setShareNotice] = useState('')

  const agyTranscriptRef = useRef<HTMLDivElement | null>(null)
  const agyComposerRef = useRef<HTMLTextAreaElement | null>(null)
  const agyPaneRef = useRef<HTMLDivElement | null>(null)
  const opencodePaneRef = useRef<HTMLDivElement | null>(null)
  const sharedPaneRef = useRef<HTMLDivElement | null>(null)
  const pendingByKeyRef = useRef<Record<string, { text: string; key: string }>>({})
  const agyEarlierAnchorRef = useRef<{ prevHeight: number; prevTop: number } | null>(null)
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
  const activeTopicRef = useRef(activeTopicId)
  activeTopicRef.current = activeTopicId
  const linkedOutcomeRef = useRef(linkedOutcomeId)
  linkedOutcomeRef.current = linkedOutcomeId
  const sectionRef = useRef(section)
  sectionRef.current = section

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
  const linkedProject =
    linkedProjectId && linkedProjectId !== dismissedLinkedProject
      ? projects.find((item) => item.id === linkedProjectId)
      : undefined
  const project =
    linkedProject ?? projects.find((item) => item.id === selectedId) ?? projects.find((item) => item.selected) ?? projects[0]
  const clients = snapshot?.clients ?? []
  const isConnectedSetup = (
    setup: { session_handle?: string; handoff_key?: string; mode?: string } | null | undefined
  ): boolean => Boolean(setup && (setup.session_handle || setup.handoff_key || setup.mode))
  const connectedClients = clients.filter((client) => isConnectedSetup(project?.setups?.[client.id]))
  const defaultShareClient = connectedClients[0]?.id || clients[0]?.id || ''
  useEffect(() => {
    setShareFinding('')
    setShareRecipients([])
    setShareClient('')
    setSharePosition('')
    setSharePreview(null)
    setShareResult(null)
    setShareNotice('')
    setShareError('')
  }, [project?.id])
  const recipientOptions = (() => {
    const out: string[] = []
    const add = (value: unknown) => {
      if (out.length >= 6) return
      const text = typeof value === 'string' ? value.trim() : ''
      if (!text || out.includes(text)) return
      out.push(text)
    }
    for (const entry of overview?.participants ?? []) {
      const row = entry as unknown as Record<string, unknown>
      add(row.role ?? row.participant ?? row.id ?? row.name)
    }
    if (!out.length) {
      for (const client of clients) add(client.participant)
      for (const entry of project?.authorship ?? []) add(entry.participant)
    }
    return out
  })()
  const opencodeSetup = project?.setups?.['opencode']
  const agySetup = project?.setups?.['agy']
  const clientLabel = (id: string) => {
    const client = clients.find((item) => item.id === id)
    const label = (client?.label || '').trim()
    const display = (client?.display || '').trim()
    return label || display || CLIENT_LABEL_FALLBACK[id] || id
  }
  const clientIdentity = (id: string) => {
    const client = clients.find((item) => item.id === id)
    const label = (client?.label || '').trim()
    const display = (client?.display || '').trim()
    if (display && label && display !== label) return `${display} · ${label}`
    return display || label || CLIENT_LABEL_FALLBACK[id] || id
  }
  const agyLabel = clientLabel('agy')
  const opencodeLabel = clientLabel('opencode')
  const agyIdentity = clientIdentity('agy')
  const opencodeIdentity = clientIdentity('opencode')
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

  // Show the companion rail (or the shared pane on narrow) for a topic or section deep link.
  function revealRailForTopic() {
    if (narrow) {
      pendingFocusRef.current = 'shared'
      setFocusToken('shared')
      focusTokenRef.current = 'shared'
      setFocusTick((value) => value + 1)
    } else {
      setRailCollapsed(false)
    }
  }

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
    // A deep-linked or opened topic and a section deep link stay visible across project switches.
    if (activeTopicRef.current) {
      revealRailForTopic()
      return
    }
    if (linkedOutcomeRef.current) {
      setRailTab('decisions')
      revealRailForTopic()
      return
    }
    if (explicitRailTab) {
      setRailTab(explicitRailTab)
      revealRailForTopic()
      return
    }
    const nextFocus = focusForLayout(record?.focus, narrow)
    setFocusToken(nextFocus)
    focusTokenRef.current = nextFocus
    if (nextFocus === 'opencode' || nextFocus === 'agy') lastClientRef.current = nextFocus
    if (typeof record?.railCollapsed === 'boolean') setRailCollapsed(narrow ? true : record.railCollapsed)
    else setRailCollapsed(narrow)
    setRailTab(record?.railTab ?? 'discussions')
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
    const pinned =
      Boolean(activeTopicRef.current) ||
      Boolean(linkedOutcomeRef.current) ||
      sectionRef.current === 'decisions' ||
      sectionRef.current === 'research' ||
      sectionRef.current === 'discussions'
    if (pinned) {
      revealRailForTopic()
      return
    }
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
    if (section !== 'discussions') setActiveTopicId('')
    const next = explicitRailTab ?? 'discussions'
    setRailTab(next)
    saveSetup(agyKeyRef.current, { railTab: next })
  }, [section, explicitRailTab])

  // The route's topic id (or a `?topic=` deep link) owns the active topic; opening a topic in the rail does not navigate.
  useEffect(() => {
    setActiveTopicId(topicId ?? linkedTopicId)
  }, [topicId, linkedTopicId])

  // Deep-linked topics, outcomes and sections reveal the companion rail (shared pane on narrow).
  useEffect(() => {
    if (linkedOutcomeId) {
      setRailTab('decisions')
      revealRailForTopic()
      return
    }
    if (topicId || linkedTopicId) setRailTab('discussions')
    else if (section === 'decisions' || section === 'research') setRailTab('decisions')
    if (topicId || linkedTopicId || section === 'discussions' || section === 'decisions' || section === 'research') {
      revealRailForTopic()
    }
  }, [topicId, linkedTopicId, linkedOutcomeId, section])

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
  }, [section, topicId])

  useEffect(() => {
    if (!agyHandoffKey || agyNativeOnly) {
      setAgySnapshot(null)
      setAgySnapshotKey('')
      setAgyLoading(false)
      setAgyError('')
      setAgyPolling(false)
      setAgyLoadingEarlier(false)
      return
    }
    let cancelled = false
    setAgyLoading(true)
    setAgyError('')
    setAgyPolling(false)
    setAgyLoadingEarlier(false)
    getStrategyHandoffSnapshot(agyHandoffKey)
      .then((next) => {
        if (cancelled) return
        setAgySnapshot((prev) =>
          mergeAgySnapshot(prev && prev.handoff_key === agyHandoffKey ? prev : null, next),
        )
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

  // Live Neon replies: subscribe to the opaque handoff event stream while this
  // imported AGY handoff is active. Snapshot frames merge with earlier pages.
  useEffect(() => {
    if (!agyHandoffKey || agyNativeOnly) return
    if (typeof EventSource === 'undefined') return
    let cancelled = false
    let refreshTimer: ReturnType<typeof setTimeout> | null = null
    const applySnapshot = (next: StrategyHandoffSnapshot) => {
      if (cancelled) return
      setAgySnapshot((prev) =>
        mergeAgySnapshot(prev && prev.handoff_key === agyHandoffKey ? prev : null, next),
      )
      setAgySnapshotKey(agyHandoffKey)
      setAgyLoading(false)
      setAgyError('')
      if (next.state && next.state !== 'working' && next.state !== 'loading') setAgyPolling(false)
    }
    const refresh = () => {
      void getStrategyHandoffSnapshot(agyHandoffKey)
        .then((next) => {
          if (!cancelled) applySnapshot(next)
        })
        .catch(() => {})
    }
    const scheduleRefresh = () => {
      if (refreshTimer != null) return
      refreshTimer = setTimeout(() => {
        refreshTimer = null
        refresh()
      }, 250)
    }
    const es = new EventSource(strategyHandoffEventsUrl(agyHandoffKey))
    const onSnapshot = (ev: MessageEvent) => {
      if (typeof ev.data !== 'string' || !ev.data) return
      try {
        const raw = JSON.parse(ev.data) as unknown
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
        applySnapshot(parseStrategyHandoffSnapshot(raw as Record<string, unknown>))
      } catch {
        // ignore malformed snapshot frame
      }
    }
    const onUpdate = () => scheduleRefresh()
    es.addEventListener('snapshot', onSnapshot)
    es.addEventListener('update', onUpdate)
    return () => {
      cancelled = true
      if (refreshTimer != null) clearTimeout(refreshTimer)
      es.removeEventListener('snapshot', onSnapshot)
      es.removeEventListener('update', onUpdate)
      es.close()
    }
  }, [agyHandoffKey, agyNativeOnly])

  // Bounded fallback poll only while a turn is working/loading or a reply is expected.
  useEffect(() => {
    const state = activeAgySnapshot?.state
    if (state === 'working' || state === 'loading') setAgyPolling(true)
  }, [activeAgySnapshot?.state])

  useEffect(() => {
    if (!agyHandoffKey || agyNativeOnly || !agyPolling) return
    let cancelled = false
    const startedAt = Date.now()
    const tick = () => {
      if (cancelled) return
      if (Date.now() - startedAt > 60000) {
        setAgyPolling(false)
        return
      }
      getStrategyHandoffSnapshot(agyHandoffKey)
        .then((next) => {
          if (cancelled) return
          setAgySnapshot((prev) =>
            mergeAgySnapshot(prev && prev.handoff_key === agyHandoffKey ? prev : null, next),
          )
          setAgySnapshotKey(agyHandoffKey)
          setAgyError('')
          if (next.state && next.state !== 'working' && next.state !== 'loading') setAgyPolling(false)
        })
        .catch(() => {})
    }
    const timer = setInterval(tick, 1500)
    tick()
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [agyHandoffKey, agyNativeOnly, agyPolling])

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

  useEffect(() => {
    if (!continueOpen || !project?.id) return
    let cancelled = false
    setOriginalsLoading(true)
    setOriginalsError('')
    listStrategyOriginals(continueFilter, project.id)
      .then((result) => {
        if (cancelled) return
        setOriginals(result.originals)
        setOriginalsAvailable(result.available)
        setOriginalsReason(result.reason)
        setOriginalsNotice(result.message || '')
      })
      .catch((err: unknown) => {
        if (cancelled) return
        setOriginals([])
        setOriginalsError(strategyErrorMessage(err, 'Could not load existing conversations.'))
      })
      .finally(() => {
        if (!cancelled) setOriginalsLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [continueOpen, continueFilter, project?.id])

  const switchProject = async (id: string) => {
    if (!snapshot || !id || id === project?.id) return
    if (linkedProjectId && linkedProjectId !== dismissedLinkedProject) setDismissedLinkedProject(linkedProjectId)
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

  // Desktop opens/focuses the single named Execution window; phones and standalone PWAs stay in-app.
  const openExecution = () => {
    if (canOpenWindows && openNamedWorkspaceWindow('execution')) return
    onNavigate({ name: 'workspace', workspace: 'execution' })
  }

  const openRailTopic = (nextTopicId: string) => {
    setActiveTopicId(nextTopicId)
    setRailTab('discussions')
    revealRailForTopic()
  }

  const closeRailTopic = () => {
    const hadRouteTopic = Boolean(topicId)
    setActiveTopicId('')
    if (hadRouteTopic) onNavigate({ name: 'strategy', section: 'discussions' })
  }

  const refreshWorkspace = async () => {
    try {
      const next = await getStrategyWorkspace()
      if (!support.snapshot) setFallbackSnapshot(next)
    } catch (err: unknown) {
      setNotice(strategyErrorMessage(err, 'Could not refresh the strategy workspace.'))
    }
  }

  const closeContinueModal = () => {
    setContinueOpen(false)
    setContinueFilter('')
    setImportPreview(null)
    setImportError('')
    setUnlinkConfirm('')
    setSharePreview(null)
    setShareResult(null)
    setShareError('')
  }

  const openContinueModal = (filter: '' | 'opencode' | 'agy') => {
    setContinueFilter(filter)
    setOriginals([])
    setOriginalsError('')
    setOriginalsNotice('')
    setOriginalsAvailable(true)
    setOriginalsReason('')
    setImportPreview(null)
    setImportError('')
    setImportNotice('')
    setUnlinkConfirm('')
    setSharePreview(null)
    setShareResult(null)
    setShareError('')
    setShareNotice('')
    setContinueOpen(true)
  }

  useEffect(() => {
    if (!continueOpen || typeof window === 'undefined') return
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        closeContinueModal()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [continueOpen])

  const scanOriginals = async () => {
    if (!project || scanning) return
    setScanning(true)
    setOriginalsError('')
    setOriginalsNotice('')
    try {
      const result = await scanStrategyOriginals(project.id, continueFilter)
      setOriginals(result.originals)
      setOriginalsAvailable(result.available)
      setOriginalsReason(result.reason)
      setOriginalsNotice(result.message || `Found ${result.originals.length} conversation(s).`)
      await refreshWorkspace()
    } catch (err: unknown) {
      setOriginalsError(strategyErrorMessage(err, 'Could not scan for existing conversations.'))
    } finally {
      setScanning(false)
    }
  }

  const startImport = async (original: StrategyOriginal) => {
    if (!snapshot || !project || importBusy) return
    setImportBusy(true)
    setImportPendingHandle(original.handle)
    setImportError('')
    setImportNotice('')
    setImportPreview(null)
    try {
      const result = await previewStrategyImport({
        original_handle: original.handle,
        project: project.id,
        client: original.client,
        expected_revision: snapshot.revision,
      })
      if (result.mode === 'direct_resume' && result.requires_confirmation !== true) {
        setImportNotice('Conversation connected.')
        setNotice('Conversation connected.')
        await refreshWorkspace()
        setContinueOpen(false)
        setContinueFilter('')
      } else {
        setImportPreview(result)
      }
    } catch (err: unknown) {
      setImportError(strategyErrorMessage(err, 'Could not preview the import.'))
    } finally {
      setImportBusy(false)
      setImportPendingHandle('')
    }
  }

  const confirmImport = async () => {
    const preview = importPreview
    if (!snapshot || !preview || !preview.handoff_key || importBusy) return
    setImportBusy(true)
    setImportError('')
    try {
      await confirmStrategyImport({ handoff_key: preview.handoff_key, expected_revision: snapshot.revision })
      setImportPreview(null)
      setImportNotice('Import confirmed.')
      setNotice('Conversation imported.')
      await refreshWorkspace()
    } catch (err: unknown) {
      setImportError(strategyErrorMessage(err, 'Could not confirm the import.'))
    } finally {
      setImportBusy(false)
    }
  }

  const cancelImport = async () => {
    const preview = importPreview
    if (!snapshot || !preview || !preview.handoff_key || importBusy) return
    setImportBusy(true)
    setImportError('')
    try {
      await cancelStrategyImport(preview.handoff_key, snapshot.revision)
      setImportPreview(null)
      setImportNotice('Import cancelled.')
      await refreshWorkspace()
    } catch (err: unknown) {
      setImportError(strategyErrorMessage(err, 'Could not cancel the import.'))
    } finally {
      setImportBusy(false)
    }
  }

  const saveOriginalShortcut = async (original: StrategyOriginal) => {
    if (!snapshot || !project || originalShortcutBusy) return
    setOriginalShortcutBusy(original.handle)
    setImportError('')
    setImportNotice('')
    try {
      await addStrategyShortcut({
        project: project.id,
        client: original.client,
        original_handle: original.handle,
        ...(original.title ? { title: original.title } : {}),
        expected_revision: snapshot.revision,
      })
      setImportNotice('Private shortcut saved.')
      await refreshWorkspace()
    } catch (err: unknown) {
      setImportError(strategyErrorMessage(err, 'Could not save the private shortcut.'))
    } finally {
      setOriginalShortcutBusy('')
    }
  }

  const unlinkSetup = async (clientId: string) => {
    if (!snapshot || !project || unlinkBusy) return
    setUnlinkBusy(true)
    setImportError('')
    setImportNotice('')
    try {
      await unlinkStrategySetup(project.id, clientId, snapshot.revision)
      setUnlinkConfirm('')
      setImportNotice(`${clientLabel(clientId)} unlinked.`)
      await refreshWorkspace()
    } catch (err: unknown) {
      setImportError(strategyErrorMessage(err, 'Could not unlink the conversation.'))
    } finally {
      setUnlinkBusy(false)
    }
  }

  const replaceSetup = async (original: StrategyOriginal) => {
    if (!snapshot || !project || replaceBusyHandle) return
    const setup = project.setups?.[original.client]
    if (!setup || !isConnectedSetup(setup)) return
    setReplaceBusyHandle(original.handle)
    setImportError('')
    setImportNotice('')
    try {
      const previewHandle =
        importPreview && importPreview.original_handle === original.handle ? importPreview.handoff_key : undefined
      const result = await replaceStrategySetup({
        project: project.id,
        client: original.client,
        original_handle: original.handle,
        ...(previewHandle ? { handoff_key: previewHandle } : {}),
        confirm: true,
        expected_revision: snapshot.revision,
        ...(setup.session_handle ? { expected_session_handle: setup.session_handle } : {}),
      })
      if (result.mode === 'handoff_preview' || result.requires_confirmation === true) {
        setImportPreview(result)
        setImportNotice('Review the import preview, then confirm to replace the current conversation.')
        return
      }
      setImportPreview(null)
      setImportNotice('Conversation replaced.')
      setNotice('Conversation replaced.')
      await refreshWorkspace()
    } catch (err: unknown) {
      setImportError(strategyErrorMessage(err, 'Could not replace the conversation.'))
    } finally {
      setReplaceBusyHandle('')
    }
  }

  const startSharePreview = async () => {
    if (!snapshot || !project || shareBusy) return
    const client = shareClient || defaultShareClient
    const finding = shareFinding.trim()
    if (!client) {
      setShareError('Choose a conversation to share from.')
      return
    }
    if (!finding) {
      setShareError('Describe the finding to share.')
      return
    }
    if (!shareRecipients.length) {
      setShareError('Choose at least one recipient.')
      return
    }
    setShareBusy(true)
    setShareError('')
    setShareNotice('')
    setSharePreview(null)
    setShareResult(null)
    try {
      const result = await previewStrategyShare({
        project: project.id,
        client,
        finding,
        recipients: shareRecipients,
        position: sharePosition,
        expected_revision: snapshot.revision,
      })
      setSharePreview(result)
    } catch (err: unknown) {
      setShareError(strategyErrorMessage(err, 'Could not preview the share.'))
    } finally {
      setShareBusy(false)
    }
  }

  const confirmShare = async () => {
    const preview = sharePreview
    if (!snapshot || !preview || !preview.share_key || shareBusy) return
    setShareBusy(true)
    setShareError('')
    try {
      const confirmed = await confirmStrategyShare(preview.share_key, snapshot.revision)
      setSharePreview(null)
      setShareResult(confirmed)
      setShareNotice('Finding shared once. No standing subscription was created.')
      await refreshWorkspace()
    } catch (err: unknown) {
      setShareError(strategyErrorMessage(err, 'Could not confirm the share.'))
    } finally {
      setShareBusy(false)
    }
  }

  const refreshShareStatus = async () => {
    const key = shareResult?.share_key || sharePreview?.share_key || ''
    if (!key || shareReadbackBusy) return
    setShareReadbackBusy(true)
    setShareError('')
    try {
      const next = await getStrategyShare(key)
      setShareResult(next)
    } catch (err: unknown) {
      setShareError(strategyErrorMessage(err, 'Could not refresh the share status.'))
    } finally {
      setShareReadbackBusy(false)
    }
  }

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
        setAgyPolling(true)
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
          setAgyPolling(true)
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

  const loadEarlierAgy = async () => {
    if (!agyHandoffKey || agyLoadingEarlier || !activeAgySnapshot) return
    const before =
      activeAgySnapshot.window_offset > 0
        ? activeAgySnapshot.window_offset
        : activeAgySnapshot.messages.length
    if (before <= 0) return
    const el = agyTranscriptRef.current
    const prevHeight = el ? el.scrollHeight : 0
    const prevTop = el ? el.scrollTop : 0
    setAgyLoadingEarlier(true)
    try {
      const page = await getStrategyHandoffSnapshot(agyHandoffKey, { before, limit: 30 })
      if (el) agyEarlierAnchorRef.current = { prevHeight, prevTop }
      setAgySnapshot((prev) =>
        mergeAgySnapshot(prev && prev.handoff_key === agyHandoffKey ? prev : null, page),
      )
      setAgySnapshotKey(agyHandoffKey)
      setAgyError('')
    } catch (err: unknown) {
      setAgyError(strategyErrorMessage(err, 'Could not load earlier messages.'))
    } finally {
      setAgyLoadingEarlier(false)
    }
  }

  useLayoutEffect(() => {
    const anchor = agyEarlierAnchorRef.current
    if (!anchor) return
    agyEarlierAnchorRef.current = null
    const el = agyTranscriptRef.current
    if (!el) return
    const delta = el.scrollHeight - anchor.prevHeight
    if (delta > 0) el.scrollTop = anchor.prevTop + delta
  }, [agySnapshot])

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
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-card px-3 py-2">
        <div className="min-w-0">
          <h2 className="truncate text-[12px] font-semibold tracking-tight text-foreground">{opencodeIdentity}</h2>
          {opencodeSetup?.title ? (
            <p className="truncate text-[11px] text-muted-foreground">{opencodeSetup.title}</p>
          ) : null}
        </div>
        {opencodeSetup?.mode ? (
          <span className="shrink-0 text-[11px] text-muted-foreground">Mode: {opencodeSetup.mode}</span>
        ) : null}
      </header>
      {opencodeReady ? (
        <OpenCodeSessionPane
          sessionId={opencodeHandle}
          server=""
          label={opencodeSetup?.title || opencodeIdentity}
          targetName={opencodeSetup?.title || opencodeIdentity}
          active={true}
        />
      ) : (
        <div
          data-testid="strategy-opencode-empty"
          className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-4 text-center text-xs text-muted-foreground"
        >
          <p className="text-sm font-medium text-foreground">No {opencodeIdentity} conversation connected</p>
          <p>Connect or import {opencodeIdentity} for this project to continue the paired strategy conversation.</p>
          <button
            type="button"
            data-testid="strategy-continue-open"
            className={PAIRED_BUTTON}
            onClick={() => openContinueModal('opencode')}
          >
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
  const agySetupConnected = Boolean(
    agySetup && (agySetup.mode || agySetup.handoff_key || agySetup.imported || agySetup.session_handle),
  )
  const agyShowMetadata = Boolean(activeAgySnapshot || agySetupConnected)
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
          <h2 className="truncate text-[12px] font-semibold tracking-tight text-foreground">{agyIdentity}</h2>
          {agySetup?.title ? (
            <p className="truncate text-[11px] text-muted-foreground">{agySetup.title}</p>
          ) : null}
        </div>
        {agySetup?.mode ? (
          <span className="shrink-0 text-[11px] text-muted-foreground">Mode: {agySetup.mode}</span>
        ) : null}
      </header>
      {agyHasFallback ? (
        agySetup && (agyOriginalHandle || agyNativeOnly) ? (
          <div data-testid="strategy-agy-fallback" className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3 text-xs">
            {agyOriginalHandle ? (
              <>
                <p className="font-medium text-foreground">This conversation can only be opened in {agyIdentity}.</p>
                {agySetup.reason ? <p className="text-[11px] text-muted-foreground">{agySetup.reason}</p> : null}
                <p className="text-[11px] text-muted-foreground">
                  Save a private shortcut to reopen the original conversation in {agyIdentity} without importing or faking a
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
            ) : (
              <>
                <p className="font-medium text-foreground">This conversation can only be opened in {agyIdentity}.</p>
                {agySetup?.reason ? <p className="text-[11px] text-muted-foreground">{agySetup.reason}</p> : null}
                <p className="text-[11px] text-muted-foreground">
                  Native-only conversations cannot be resumed or messaged from this workspace.
                </p>
              </>
            )}
            {agyShowMetadata ? (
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
                {agyNoSyncNotice ? <p className="text-[11px] text-muted-foreground">{agyNoSyncNotice}</p> : null}
              </div>
            ) : null}
          </div>
        ) : (
          <div
            data-testid="strategy-agy-empty"
            className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-4 text-center text-xs text-muted-foreground"
          >
            <p className="text-sm font-medium text-foreground">No {agyIdentity} conversation connected</p>
            <p>Connect or import {agyIdentity} for this project to continue the paired strategy conversation.</p>
            <button
              type="button"
              data-testid="strategy-continue-open"
              className={PAIRED_BUTTON}
              onClick={() => openContinueModal('agy')}
            >
              Continue in Amaryl
            </button>
          </div>
        )
      ) : (
        <>
          <div
            data-testid="strategy-agy-attribution"
            className="flex shrink-0 flex-col gap-0.5 border-b border-border bg-card px-3 py-2 text-[11px] text-muted-foreground"
          >
            <p className="text-foreground">Responding: {agyResponding}</p>
            <p>Imported: {agyImported ? 'Yes' : 'No'}</p>
            {activeAgySnapshot && activeAgySnapshot.available !== true ? (
              <p role="status" className="text-foreground">
                Conversation unavailable: {activeAgySnapshot.reason || 'not available'}
              </p>
            ) : null}
            <details data-testid="strategy-agy-provenance" className="group">
              <summary className="cursor-pointer select-none text-[11px] text-muted-foreground">
                Provenance &amp; coverage details
              </summary>
              <div className="flex flex-col gap-0.5 pt-1">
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
              </div>
            </details>
          </div>
          <div
            ref={agyTranscriptRef}
            data-testid="strategy-agy-transcript"
            onScroll={handleAgyTranscriptScroll}
            className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3 text-xs"
          >
            {activeAgySnapshot &&
            (activeAgySnapshot.has_more || activeAgySnapshot.window_offset > 0) ? (
              <button
                type="button"
                data-testid="strategy-agy-load-earlier"
                className={`${PAIRED_BUTTON} self-center`}
                disabled={agyLoadingEarlier}
                onClick={() => void loadEarlierAgy()}
              >
                {agyLoadingEarlier ? 'Loading earlier…' : 'Load earlier messages'}
              </button>
            ) : null}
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

  const projectGroup = (
    <div
      role="group"
      aria-label="Project"
      className={
        narrow
          ? 'flex min-w-0 flex-1 items-center gap-1 overflow-x-auto'
          : 'flex min-w-0 flex-1 flex-wrap items-center justify-center gap-1'
      }
    >
      {projects.map((item) => {
        const active = item.id === project?.id
        return (
          <button
            key={item.id}
            type="button"
            data-testid={`strategy-project-${item.id}`}
            aria-pressed={active}
            disabled={switching || !snapshot || !support.supported}
            className={active ? PAIRED_PILL_ACTIVE : PAIRED_PILL}
            onClick={() => void switchProject(item.id)}
          >
            {item.label}
          </button>
        )
      })}
    </div>
  )

  return (
    <div data-testid="strategy-view" className="flex h-full min-h-0 min-w-0 flex-col bg-background text-foreground">
      <header
        aria-label="Strategy workspace"
        className={
          narrow
            ? 'flex shrink-0 flex-col gap-1.5 border-b border-border bg-card px-2 py-1.5'
            : 'flex shrink-0 flex-wrap items-center gap-3 border-b border-border bg-card px-4 py-2'
        }
      >
        {narrow ? (
          <>
            <div className="flex min-w-0 items-center gap-2">
              {projectGroup}
              <button
                type="button"
                data-testid="strategy-import-open"
                className={`${PAIRED_BUTTON_COMPACT} shrink-0`}
                onClick={() => openContinueModal('')}
              >
                Import existing session
              </button>
            </div>
            <div
              data-testid="strategy-pane-switcher"
              role="group"
              aria-label="Strategy panes"
              className="flex min-w-0 flex-wrap gap-1"
            >
              {PAIRED_PANE_IDS.map((id) => (
                <button
                  key={id}
                  type="button"
                  data-testid={`strategy-pane-${id}`}
                  aria-pressed={narrowPane === id}
                  className={narrowPane === id ? PAIRED_BUTTON_COMPACT_ACTIVE : PAIRED_BUTTON_COMPACT}
                  onClick={() => selectNarrowPane(id)}
                >
                  {clientIdentity(id)}
                </button>
              ))}
              <button
                type="button"
                data-testid="strategy-pane-shared"
                aria-pressed={narrowPane === 'shared'}
                className={narrowPane === 'shared' ? PAIRED_BUTTON_COMPACT_ACTIVE : PAIRED_BUTTON_COMPACT}
                onClick={() => selectNarrowPane('shared')}
              >
                Shared
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="flex shrink-0 items-center gap-2">
              <span className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Amaryl</span>
              <span aria-hidden="true" className="text-muted-foreground">
                |
              </span>
              <h1 className="text-[14px] font-semibold tracking-tight text-foreground">Strategy</h1>
            </div>
            {projectGroup}
            <div className="flex shrink-0 items-center gap-2">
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
              <button
                type="button"
                data-testid="strategy-import-open"
                className={PAIRED_BUTTON}
                onClick={() => openContinueModal('')}
              >
                Import existing session
              </button>
            </div>
          </>
        )}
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
      {workspaceLoading ? (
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

      {snapshot ? (
      <div className="flex min-h-0 flex-1">
        {!narrow ? (
          <aside className="flex w-56 shrink-0 flex-col gap-3 overflow-y-auto border-r border-border p-3 text-xs">
            <section className="flex min-w-0 flex-col gap-1">
              <h2 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Sessions</h2>
              {clients.map((client) => {
                const setup = project?.setups?.[client.id]
                return (
                  <div key={client.id} className="flex min-w-0 flex-col gap-0.5">
                    <span className="truncate font-medium text-foreground">{clientIdentity(client.id)}</span>
                    <span className="text-[11px] text-muted-foreground">
                      {setup?.title ? `${setup.title} · ${setup.mode || 'Not connected'}` : setup?.mode || 'Not connected'}
                    </span>
                  </div>
                )
              })}
              <div className="flex flex-wrap gap-1 pt-1">
                <button
                  type="button"
                  data-testid="strategy-new-opencode"
                  className={PAIRED_BUTTON}
                  onClick={() => openContinueModal('opencode')}
                >
                  + New {opencodeLabel}
                </button>
                <button
                  type="button"
                  data-testid="strategy-new-agy"
                  className={PAIRED_BUTTON}
                  onClick={() => openContinueModal('agy')}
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

            <button
              type="button"
              data-testid="strategy-open-execution"
              className={`${PAIRED_BUTTON} mt-auto`}
              onClick={openExecution}
            >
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

        {!narrow || narrowPane === 'shared' ? (
          <div
            ref={sharedPaneRef}
            tabIndex={narrow ? -1 : undefined}
            data-testid={narrow ? 'strategy-shared-pane' : undefined}
            className={
              narrow
                ? 'flex min-h-0 min-w-0 flex-1 flex-col p-2 focus-visible:outline-none'
                : 'flex min-h-0 min-w-0 shrink-0 flex-col self-stretch py-2 pr-2'
            }
          >
            <StrategyCompanionRail
              overview={overview}
              section={section}
              topicId={activeTopicId || undefined}
              initialTab={railTab}
              activeTab={railTab}
              onTabChange={handleRailTabChange}
              collapsed={narrow ? false : railCollapsed}
              onCollapsedChange={handleRailCollapsedChange}
              onOpenTopic={openRailTopic}
              outcomes={railOutcomes}
              focusedOutcomeId={linkedOutcomeId || undefined}
              outcomesLoading={overviewResource.loading && !railOutcomes}
              discussionsView={
                activeTopicId ? (
                  <StrategyTopicReader
                    key={activeTopicId}
                    topicId={activeTopicId}
                    checkpoint={resolveStrategyCheckpoint(checkpoints, activeTopicId, hashQuery.since)}
                    onSetCheckpoint={setCheckpoint}
                    onBack={closeRailTopic}
                  />
                ) : undefined
              }
              decisionsView={<StrategyDecisions />}
              researchView={<StrategyResearch />}
              viewportWidth={viewportWidth}
            />
          </div>
        ) : null}
      </div>
      ) : workspaceLoading ? (
        <div
          data-testid="strategy-workspace-loading"
          role="status"
          className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1 p-6 text-center text-xs text-muted-foreground"
        >
          <p className="text-sm font-medium text-foreground">Preparing the strategy workspace…</p>
          <p>Projects and paired conversations will appear once the workspace loads.</p>
        </div>
      ) : (
        <div
          data-testid="strategy-workspace-unavailable"
          role={error ? 'alert' : 'status'}
          className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground"
        >
          <p className="text-sm font-medium text-foreground">
            {error ? 'The strategy workspace could not be loaded.' : 'Strategy workspaces are unavailable.'}
          </p>
          <p>
            {error
              ? 'The server did not return the paired workspace. Open Execution to keep working, or reload to try again.'
              : 'This server does not provide paired strategy workspaces. Open Execution to keep working.'}
          </p>
          <button
            type="button"
            data-testid="strategy-unavailable-open-execution"
            className={PAIRED_BUTTON}
            onClick={openExecution}
          >
            Open Execution
          </button>
        </div>
      )}

      {continueOpen ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
          onClick={(event) => {
            if (event.target === event.currentTarget) closeContinueModal()
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Continue in Amaryl"
            data-testid="strategy-continue-modal"
            className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-lg border border-border bg-card text-foreground shadow-lg"
          >
            <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-4 py-2">
              <h2 className="text-[13px] font-semibold tracking-tight text-foreground">Continue in Amaryl</h2>
              <button
                type="button"
                data-testid="strategy-continue-close"
                aria-label="Close"
                className={PAIRED_BUTTON}
                onClick={closeContinueModal}
              >
                Close
              </button>
            </header>
            <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                {continueFilter === 'agy' ? (
                  <p
                    data-testid="strategy-agy-scan-guidance"
                    className="text-[11px] text-muted-foreground"
                  >
                    {'Antigravity Desktop App chats are separate from the CLI/ACP store (agy 1.5.20+). To import one, open agy on that host, run /resume, switch to the Other tab, press Enter, then click Scan. Nothing is created for you.'}
                  </p>
                ) : (
                  <p className="text-[11px] text-muted-foreground">
                    {continueFilter
                      ? `Start a new conversation in ${clientLabel(continueFilter)}, then use Scan to find it here. Nothing is created for you.`
                      : 'Choose an existing conversation to continue in Amaryl, or scan for conversations started in the native app.'}
                  </p>
                )}
                <button
                  type="button"
                  data-testid="strategy-originals-scan"
                  className={PAIRED_BUTTON}
                  disabled={scanning || !project || !snapshot}
                  onClick={() => void scanOriginals()}
                >
                  {scanning ? 'Scanning…' : 'Scan'}
                </button>
              </div>
              {importError ? (
                <div role="alert" data-testid="strategy-continue-error" className="text-[11px] text-foreground">
                  {importError}
                </div>
              ) : null}
              {importNotice ? (
                <p role="status" data-testid="strategy-continue-notice" className="text-[11px] text-foreground">
                  {importNotice}
                </p>
              ) : null}
              {originalsLoading ? (
                <p role="status" className="text-[11px] text-muted-foreground">
                  Loading conversations…
                </p>
              ) : null}
              {originalsError ? (
                <div role="alert" data-testid="strategy-originals-error" className="text-[11px] text-foreground">
                  {originalsError}
                </div>
              ) : null}
              {originalsNotice ? (
                <p role="status" className="text-[11px] text-muted-foreground">
                  {originalsNotice}
                </p>
              ) : null}
              {originalsAvailable === false ? (
                <p role="status" className="text-[11px] text-muted-foreground">
                  {originalsReason || 'Existing conversations are unavailable right now.'}
                </p>
              ) : null}
              {!originalsLoading && originalsAvailable !== false && originals.length === 0 ? (
                <p className="text-[11px] text-muted-foreground">No existing conversations found.</p>
              ) : null}
              {originals.length ? (
                <ul className="flex flex-col gap-2">
                  {originals.map((original) => {
                    const setup = project?.setups?.[original.client]
                    const canImport = original.verified && original.eligible
                    const canShortcut = original.verified && !original.eligible
                    const reason =
                      original.reason ||
                      (original.verified
                        ? 'This conversation cannot be continued in Amaryl.'
                        : 'This conversation could not be verified, so it cannot be continued in Amaryl.')
                    return (
                      <li
                        key={original.handle}
                        data-testid="strategy-original"
                        data-original-handle={original.handle}
                        className="flex flex-col gap-1 rounded-md border border-border bg-background p-2"
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium text-foreground">
                            {original.title || 'Untitled conversation'}
                          </span>
                          {formatStrategyTimestamp(original.updated_at || original.created_at) ? (
                            <span
                              data-testid="strategy-original-updated"
                              className="text-[11px] text-muted-foreground"
                            >
                              {formatStrategyTimestamp(original.updated_at || original.created_at)}
                            </span>
                          ) : null}
                          <span className="text-[11px] text-muted-foreground">
                            {clientLabel(original.client) || original.client}
                          </span>
                          <span className="text-[11px] text-muted-foreground">{original.app || 'unknown app'}</span>
                          <span className="text-[11px] text-muted-foreground">{original.host || 'unknown host'}</span>
                        </div>
                        <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                          <span data-verified={original.verified ? 'true' : 'false'}>
                            Verified: {original.verified ? 'yes' : 'no'}
                          </span>
                          <span data-eligible={original.eligible ? 'true' : 'false'}>
                            Eligible: {original.eligible ? 'yes' : 'no'}
                          </span>
                          <span className="break-all">Handle: {original.handle}</span>
                        </div>
                        {!canImport ? (
                          <p role="status" className="text-[11px] text-muted-foreground">
                            {reason}
                          </p>
                        ) : null}
                        {canImport || canShortcut ? (
                          <div className="flex flex-wrap items-center gap-2">
                            {canImport ? (
                              <button
                                type="button"
                                data-testid="strategy-original-import"
                                className={PAIRED_BUTTON}
                                disabled={importBusy || !snapshot}
                                onClick={() => void startImport(original)}
                              >
                                {importBusy && importPendingHandle === original.handle ? 'Loading…' : 'Import'}
                              </button>
                            ) : null}
                            {canImport && isConnectedSetup(setup) ? (
                              <button
                                type="button"
                                data-testid="strategy-original-replace"
                                className={PAIRED_BUTTON}
                                disabled={Boolean(replaceBusyHandle) || !snapshot}
                                onClick={() => void replaceSetup(original)}
                              >
                                {replaceBusyHandle === original.handle ? 'Replacing…' : 'Replace conversation'}
                              </button>
                            ) : null}
                            {canShortcut ? (
                              <button
                                type="button"
                                data-testid="strategy-original-shortcut"
                                className={PAIRED_BUTTON}
                                disabled={Boolean(originalShortcutBusy) || !snapshot}
                                onClick={() => void saveOriginalShortcut(original)}
                              >
                                {originalShortcutBusy === original.handle ? 'Saving…' : 'Save private shortcut'}
                              </button>
                            ) : null}
                          </div>
                        ) : null}
                        {canShortcut ? (
                          <p className="text-[11px] text-muted-foreground">
                            Shortcut only: it opens the original conversation in the native app and does not import or
                            migrate it.
                          </p>
                        ) : null}
                      </li>
                    )
                  })}
                </ul>
              ) : null}

              {importPreview ? (
                <div
                  data-testid="strategy-import-preview"
                  className="flex flex-col gap-1 rounded-md border border-border bg-background p-2"
                >
                  <p className="font-medium text-foreground">Import preview</p>
                  <p className="break-words text-[11px] text-muted-foreground">
                    Source: {sourceSummary(importPreview.source ?? {}).join(' · ') || 'not reported'}
                  </p>
                  <p className="break-words text-[11px] text-muted-foreground">
                    Coverage: {coverageSummary(importPreview.coverage ?? {}).join(' · ') || 'not reported'}
                  </p>
                  <div className="text-[11px] text-muted-foreground">
                    <p>Omissions: {(importPreview.omissions ?? []).length ? '' : 'none'}</p>
                    {(importPreview.omissions ?? []).length ? (
                      <ul className="list-disc pl-4">
                        {(importPreview.omissions ?? []).map((item, index) => (
                          <li key={`preview-omission-${index}`} className="break-words">
                            {item}
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                  {importPreview.no_sync_notice ? (
                    <p className="break-words text-[11px] text-muted-foreground">{importPreview.no_sync_notice}</p>
                  ) : null}
                  <p data-testid="strategy-import-transfer-note" className="text-[11px] text-foreground">
                    One-time transfer: transfer the conversation from the App into the isolated CLI scope
                    first; Amaryl then re-attaches that native CLI session. Nothing is saved until you
                    confirm.
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      data-testid="strategy-import-confirm"
                      className={PAIRED_BUTTON}
                      disabled={importBusy || !snapshot || !importPreview.handoff_key}
                      onClick={() => void confirmImport()}
                    >
                      {importBusy ? 'Confirming…' : 'Confirm import'}
                    </button>
                    <button
                      type="button"
                      data-testid="strategy-import-cancel"
                      className={PAIRED_BUTTON}
                      disabled={importBusy || !snapshot || !importPreview.handoff_key}
                      onClick={() => void cancelImport()}
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              ) : null}

              {connectedClients.length ? (
                <section className="flex flex-col gap-1.5">
                  <h3 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                    Connected conversations
                  </h3>
                  {connectedClients.map((client) => {
                    const setup = project?.setups?.[client.id]
                    if (!setup || !isConnectedSetup(setup)) return null
                    const confirming = unlinkConfirm === client.id
                    return (
                      <div
                        key={client.id}
                        data-testid="strategy-connected-setup"
                        data-client={client.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background p-2"
                      >
                        <div className="min-w-0">
                          <p className="truncate font-medium text-foreground">
                            {setup.display || setup.title || client.label}
                          </p>
                          <p className="text-[11px] text-muted-foreground">
                            {client.label || client.id} · {setup.mode || 'connected'}
                          </p>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          {confirming ? (
                            <>
                              <span className="text-[11px] text-foreground">Unlink this conversation?</span>
                              <button
                                type="button"
                                data-testid="strategy-unlink-confirm"
                                className={PAIRED_BUTTON}
                                disabled={unlinkBusy || !snapshot}
                                onClick={() => void unlinkSetup(client.id)}
                              >
                                {unlinkBusy ? 'Unlinking…' : 'Confirm unlink'}
                              </button>
                              <button
                                type="button"
                                className={PAIRED_BUTTON}
                                disabled={unlinkBusy}
                                onClick={() => setUnlinkConfirm('')}
                              >
                                Cancel
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              data-testid="strategy-unlink"
                              className={PAIRED_BUTTON}
                              disabled={unlinkBusy || !snapshot}
                              onClick={() => setUnlinkConfirm(client.id)}
                            >
                              Unlink
                            </button>
                          )}
                        </div>
                      </div>
                    )
                  })}
                </section>
              ) : null}

              {clients.length ? (
                <section className="flex flex-col gap-1.5">
                  <h3 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                    Share this finding
                  </h3>
                  {clients.length > 1 ? (
                    <select
                      aria-label="Share from"
                      value={shareClient || defaultShareClient}
                      onChange={(event) => {
                        setShareClient(event.target.value)
                        setSharePreview(null)
                      }}
                      className="min-h-8 w-fit cursor-pointer rounded-md border border-border bg-background px-2 text-[11px] text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    >
                      {clients.map((client) => (
                        <option key={client.id} value={client.id}>
                          {client.label || client.id}
                        </option>
                      ))}
                    </select>
                  ) : null}
                  <textarea
                    aria-label="Finding"
                    data-testid="strategy-share-finding"
                    rows={2}
                    value={shareFinding}
                    onChange={(event) => {
                      setShareFinding(event.target.value)
                      setSharePreview(null)
                      setShareResult(null)
                    }}
                    placeholder="Describe the finding to share"
                    className="min-h-16 w-full resize-y rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  />
                  <div className="flex flex-wrap gap-2">
                    {recipientOptions.map((role) => (
                      <label key={role} className="flex items-center gap-1 text-[11px] text-foreground">
                        <input
                          type="checkbox"
                          checked={shareRecipients.includes(role)}
                          onChange={(event) => {
                            setSharePreview(null)
                            setShareResult(null)
                            setShareRecipients((prev) =>
                              event.target.checked
                                ? prev.includes(role)
                                  ? prev
                                  : [...prev, role]
                                : prev.filter((item) => item !== role),
                            )
                          }}
                        />
                        <span>{role}</span>
                      </label>
                    ))}
                  </div>
                  {recipientOptions.length === 0 ? (
                    <p className="text-[11px] text-muted-foreground">No recipients are available for this project.</p>
                  ) : null}
                  <div className="flex flex-wrap items-center gap-2">
                    <label className="flex items-center gap-1 text-[11px] text-muted-foreground">
                      <span>Stance</span>
                      <select
                        aria-label="Share stance"
                        data-testid="strategy-share-position"
                        value={sharePosition}
                        onChange={(event) => {
                          setSharePosition(event.target.value)
                          setSharePreview(null)
                          setShareResult(null)
                        }}
                        className="min-h-8 cursor-pointer rounded-md border border-border bg-background px-2 text-[11px] text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                      >
                        {SHARE_POSITION_OPTIONS.map((option) => (
                          <option key={option.value || 'none'} value={option.value}>
                            {option.label}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                  {shareError ? (
                    <div role="alert" data-testid="strategy-share-error" className="text-[11px] text-foreground">
                      {shareError}
                    </div>
                  ) : null}
                  {shareNotice ? (
                    <p role="status" data-testid="strategy-share-notice" className="text-[11px] text-foreground">
                      {shareNotice}
                    </p>
                  ) : null}
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      data-testid="strategy-share-preview"
                      className={PAIRED_BUTTON}
                      disabled={shareBusy || !snapshot || !shareFinding.trim() || shareRecipients.length === 0}
                      onClick={() => void startSharePreview()}
                    >
                      {shareBusy && !sharePreview ? 'Loading…' : 'Preview share'}
                    </button>
                  </div>
                  {sharePreview ? (
                    <div
                      data-testid="strategy-share-consent"
                      className="flex flex-col gap-1 rounded-md border border-border bg-background p-2 text-[11px]"
                    >
                      <p className="font-medium text-foreground">Share consent preview</p>
                      <p className="break-words text-muted-foreground">
                        Recipients: {(sharePreview.recipients ?? shareRecipients).join(', ') || 'none'}
                      </p>
                      <p className="break-words text-muted-foreground">
                        Finding: {sharePreview.finding || shareFinding}
                      </p>
                      <p className="break-words text-muted-foreground">
                        Stance: {sharePreview.position ? sharePreview.position : 'none (non-voting)'}
                      </p>
                      {sharePreview.message ? (
                        <p className="break-words text-muted-foreground">{sharePreview.message}</p>
                      ) : null}
                      <p className="text-muted-foreground">
                        Consent required: {sharePreview.consent_required === false ? 'no' : 'yes'}
                      </p>
                      <p className="text-muted-foreground">One-time share only; no standing subscription is created.</p>
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          data-testid="strategy-share-confirm"
                          className={PAIRED_BUTTON}
                          disabled={shareBusy || !snapshot || !sharePreview.share_key}
                          onClick={() => void confirmShare()}
                        >
                          {shareBusy ? 'Sharing…' : 'Confirm share'}
                        </button>
                        <button
                          type="button"
                          data-testid="strategy-share-cancel"
                          className={PAIRED_BUTTON}
                          disabled={shareBusy}
                          onClick={() => setSharePreview(null)}
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  ) : null}
                  {shareResult ? (
                    <div
                      data-testid="strategy-share-statuses"
                      className="flex flex-col gap-1 rounded-md border border-border bg-background p-2 text-[11px]"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="font-medium text-foreground">Share status</p>
                        <span
                          data-testid="strategy-share-published"
                          className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-foreground"
                        >
                          {shareResult.published === false ? 'Unpublished' : 'Published'}
                        </span>
                        <button
                          type="button"
                          data-testid="strategy-share-refresh"
                          className={PAIRED_BUTTON}
                          disabled={shareReadbackBusy || !shareResult.share_key}
                          onClick={() => void refreshShareStatus()}
                        >
                          {shareReadbackBusy ? 'Refreshing…' : 'Refresh status'}
                        </button>
                      </div>
                      {(shareResult.recipient_statuses ?? []).map((row) => (
                        <div
                          key={row.recipient}
                          data-testid="strategy-share-status-row"
                          data-recipient={row.recipient}
                          data-status={row.status}
                          className="flex flex-col gap-0.5 rounded border border-border/60 px-1.5 py-1"
                        >
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-medium text-foreground">{row.recipient}</span>
                            <span
                              data-testid="strategy-share-status-label"
                              className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-foreground"
                            >
                              {shareStatusLabel(row.status)}
                            </span>
                            {row.slot ? (
                              <span className="text-[10px] text-muted-foreground">{row.slot}</span>
                            ) : null}
                          </div>
                          {row.reason && row.status !== 'delivered' && row.status !== 'answered' ? (
                            <span className="break-words text-muted-foreground">{row.reason}</span>
                          ) : null}
                          {row.reply_summary ? (
                            <span className="break-words text-muted-foreground">{row.reply_summary}</span>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  ) : null}
                </section>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}

    </div>
  )
}
