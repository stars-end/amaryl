import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Activity, Columns2, Compass, Copy, Home, Inbox, Layers, LayoutGrid, MessagesSquare, Package, Palette as PaletteIcon, Plus, RefreshCw, RotateCcw, Settings, Share2, Sparkles, SquarePen, Terminal, Users, X } from 'lucide-react'
import { askQuestion, BUILD_STALE_EVENT, deleteAgySession, deliverAgain, markNotNeeded, fetchAlerts, UNREACHABLE, focusSession, getAgyAccounts, getAgySessions, getBoard, getClientBuildId, getDetail, getEvals, getFleetActivity, getShippingSpeed, getHealth, getQueue, getTelemetryStatus, getScopes, getUsage, getWork, refreshProductScope, resolveAlert, sendAgyPrompt, sendOpenCodePrompt, submitAnswer, submitBeadAction, submitParkOrDefer, switchAgyAccount, triggerRefresh } from './api'
import { useRoute, parseHash, routeHash, workspaceForRoute, workspaceRouteFor, isStrategyRoute, STRATEGY_WORKSPACE, type Route, type StrategySection } from './app/route'
import { openNamedWorkspaceWindow } from './app/windows'
import { useWorkspaceConfig } from './hooks/useWorkspaceConfig'
import { WorkspaceConfigBanner } from './shell/WorkspaceConfigBanner'
import { WorkspacePanels } from './views/WorkspacePanels'
import { orderedWorkspaces, workspaceById, workspaceConfigNeedsAttention, workspaceKindForRoute, workspaceShortcutTarget, hasWorkspaceChordPrefix, formatWorkspaceShortcut } from './workspaces/workspaceConfig'
import { useAppearance, type Appearance } from './hooks/appearance'
import { SCHEME_LABELS, SCHEMES } from './lib/schemes'
import { ThemePicker } from './shell/ThemePicker'
import { useUiTelemetry } from './hooks/useUiTelemetry'
import { AskView, type AskFeedback } from './components/AskView'
import { AGY_ACP_PREFIX } from './components/ConversationDeck'
import { IssueDetailModal, type DraftComposerRequest } from './components/IssueDetailModal'
import { NewAgyTaskDialog } from './components/NewAgyTaskDialog'
import { PairLauncher } from './components/PairLauncher'
import { PanePeek, useSessions } from './components/SessionRuntime'
import { deliveryWhere } from './components/Delivery'
import {
  DismissDialog,
  EnrollDialog,
  HelpDialog,
  IntentDialog,
  NudgeDialog,
  ParkDeferDialog,
  RestartOpencodeDialog,
  ReviewDialog,
  type ReviewTargetRef,
} from './dialogs/ActionDialogs'
import { isAgy, isLive, targetLabel, useSessionModel, visibleWorkers, workerKey, targetPaneUrl, type PaneSide } from './sessions/model'
import { ComposerContext, type ComposerContextBridge, type HandoffDraft, type QueuedAutoSubmit, type QueuedDraft } from './sessions/paneMeta'
import { SessionCanvas } from './sessions/SessionCanvas'
import { usePanes } from './sessions/usePanes'
import { Palette, type PaletteItem } from './shell/Palette'
import { Emblem } from './shell/Emblem'
import { buildFeedQuotaAlerts, splitFeedAlerts, type QuotaAlert } from './shell/feedNoiseModel'
import { PushNotificationBell } from './shell/PushNotificationControl'
import { RefreshButton } from './shell/RefreshButton'
import { buildSignalFeed } from './shell/feedModel'
import { FeedDrawer } from './shell/FeedDrawer'
import { Sidebar } from './shell/Sidebar'
import { AwayBanner } from './shell/AwayBanner'
import { SettingsDialog } from './shell/SettingsDialog'
import { buildSidebarRailModel, normalizeSidebarConfig } from './shell/sidebarRailModel'
import { nextAttentionStop, buildRepoGroups } from './shell/sidebarRepoModel'
import { TabBar } from './shell/TabBar'
import './shell/shell.css'
import { FleetView } from './views/FleetView'
import type { SpeedWindow } from './views/fleetSpeedModel'
import { UnifiedInboxView, type InboxWidgetChoiceHandler } from './inbox/UnifiedInboxView'
import { composeWidgetChoiceMessage, type WidgetChoiceHandler } from './inbox/WidgetView'
import {
  askKey,
  buildHomeInboxData,
  defaultHomeInboxSelection,
  findHomeInboxSelection,
  parseSelectionKey,
  type HomeInboxSelection,
} from './inbox/inboxUnifiedModel'
import { useInboxTails } from './hooks/useInboxTails'
import { cardRevision } from './lib/decisionCardModel'
import { outcomeToast, parseAnswerOutcome, type AnswerOutcome } from './lib/answerOutcome'
import { partitionInbox } from './lib/inboxModel'
import { buildAwaySnapshot } from './lib/awayDigest'
import { actionableNeeds, nextIdAfterAnswer, nextNeedsItem, nextNeedsPreview } from './lib/needsNext'
import { IssuesView } from './views/IssuesView'
import { PairedStrategyView, StrategyView } from './views/StrategyView'
import {
  decisionToContextChip,
  dedupeContextChips,
  blockerToContextChip,
  resolveRepoShortNameForItem,
  resolveScopeChatTarget,
  trackScopeFor,
} from './views/homeScopesModel'
import { formatBeadActionToast } from './hooks/beadActionModel'
import { extractBoardIssueRevision, extractQueueItemRevision } from './hooks/staleRevisionGuard'
import {
  applyOptimisticResolve,
  reconcileOptimisticResolved,
  rollbackOptimisticResolve,
  visibleSoftAlerts,
} from './hooks/softAlertModel'
import { performFullReload, resolveBootBuildId, shouldReloadOnRefresh } from './hooks/refreshModel'
import { useSessionNotifications } from './hooks/useSessionNotifications'
import { useArtifactAlerts } from './hooks/useArtifactAlerts'
import { artifactArrivalCopy, artifactArrivalsCopy, openRouteArtifactId, type ArrivedArtifact } from './lib/artifactAlerts'
import {
  loadTurnSeenMap,
  recordTurnSeen,
  resolveSessionId,
  resolveTargetTurnId,
  saveTurnSeenMap,
  type TargetTurnRef,
  type TurnSeenMap,
} from './hooks/sessionNotificationModel'
import { useWebPush } from './hooks/useWebPush'
import { loadDemoBannerDismissed, saveDemoBannerDismissed, shouldShowDemoBanner } from './lib/demoBanner'
import { describeNotNeeded } from './lib/notNeededModel'
import { createTriageUndoQueue, describePendingTriage, type UndoableTriageKind, type TriageUndoQueue } from './lib/triageUndo'
import {
  initialFeedState,
  loadFeedAutoHide,
  loadFeedPrefs,
  loadRailPrefs,
  loadRailTab,
  RAIL_EXPAND_QUERY,
  RAIL_OVERLAY_QUERY,
  saveFeedAutoHide,
  saveFeedClosed,
  saveFeedPinned,
  saveRailPrefs,
  saveRailTab,
  ULTRA_QUERY,
  WIDE_QUERY,
  type RailPrefs,
  type RailTab,
} from './lib/feedDock'
import { InboxRail } from './shell/InboxRail'
import { ArtifactsView } from './views/ArtifactsView'
import { ArtifactSidePane } from './components/artifacts/ArtifactSidePane'
import {
  ARTIFACT_PANE_DEFAULT_CHOICE,
  artifactPaneTier,
  loadReviewedArtifacts,
  phoneSheetClosesOnRouteChange,
  saveReviewedArtifacts,
  type ArtifactPaneChoice,
} from './lib/feedDock'
import { useHeldWhilePointer } from './lib/pointerHold'
import { resolveStageWidgetChoice } from './lib/stageWidgetChoice'
import {
  resolveStageModel,
  stageJumps,
  stageOptions,
  stageTargetLabel,
  type StageJump,
  type StageOption,
  type StageSelection,
} from './lib/stage'
import { StagePanel } from './shell/StagePanel'
import {
  sessionWidgetStore,
  useSessionsWithWidgets,
  useSessionWidgetTurns,
} from './sessions/sessionWidgetStore'
import { ReviewView } from './views/ReviewView'
import type { GateResolution, VerdictDraft } from './lib/reviewVerdict'
import { listArtifacts } from './api'
import { normalizeRepoFilter, primaryArtifactFile, type ArtifactManifest } from './lib/artifactsGallery'
import { buildReviewLinks } from './lib/reviewLinks'
import { draftReviewsArtifact, pickDraftTarget, pickDraftText } from './lib/artifactCarousel'
import { serializeAnnotationsDraft, type AnnotationPayload } from './lib/annotations'
import { serializeDiagramDraft, type DiagramJson } from './lib/diagramJson'
import { buildArtifactDraftReport, buildArtifactErrorReport, type ArtifactDraft, type ArtifactError } from './lib/artifactMessages'
import { formatPT, setDisplayTimeZone } from './utils/time'
import type { AgyAccountsResponse, BeadActionParams, BoardResponse, ComposerContextItem, DetailResponse, EvalsResponse, EvalsWindow, FleetActivityResponse, ShippingSpeedResponse, HealthResponse, LeadRow, QueueItem, QueueResponse, ScopesResponse, SessionEventPayload, SidebarConfig, SoftAlert, TelemetryOverdueRoute, UsageResponse, WorkResponse } from './types'

type Feedback = AskFeedback
type ToastAction = { label: string; onClick: () => void }
type ToastState = { text: string; undo?: () => void; action?: ToastAction }
const SIDEBAR_KEY = 'amaryl.sidebar.collapsed'
const AGY_SETTLED_KEY = 'amaryl.agy.settled.v1'
const AGY_SNOOZED_KEY = 'amaryl.agy.snoozed.v1'
const MUTED_LEADS_KEY = 'amaryl.leads.muted.v1'
const DISMISSED_FEED_KEY = 'amaryl.feed.dismissed.v1'

function loadStringSet(key: string): Set<string> {
  try {
    const raw = window.localStorage.getItem(key)
    const parsed = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed) ? new Set(parsed.filter((x): x is string => typeof x === 'string')) : new Set()
  } catch {
    return new Set()
  }
}

function saveStringSet(key: string, set: Set<string>, cap = 200): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(Array.from(set).slice(-cap)))
  } catch {
    /* ignore */
  }
}

function loadNumberMap(key: string): Record<string, number> {
  try {
    const raw = window.localStorage.getItem(key)
    const parsed = raw ? JSON.parse(raw) : {}
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, number>) : {}
  } catch {
    return {}
  }
}

function useMedia(query: string) {
  const [match, setMatch] = useState(() => window.matchMedia(query).matches)
  useEffect(() => {
    const mq = window.matchMedia(query)
    const sync = () => setMatch(mq.matches)
    sync()
    mq.addEventListener('change', sync)
    return () => mq.removeEventListener('change', sync)
  }, [query])
  return match
}

export function App() {
  const [route, navigate] = useRoute()
  const [inboxSelectedKey, setInboxSelectedKey] = useState<string | null>(null)
  const [railSelectedKey, setRailSelectedKey] = useState<string | null>(null)
  // The rail's card leans on nothing the main view owns: it fetches its own detail and keeps
  // its own option choice and unsent-note guard, so two cards on screen never share state.
  const [railDetail, setRailDetail] = useState<DetailResponse | null>(null)
  const [railSelectedOption, setRailSelectedOption] = useState<number | null>(null)
  const railNavGuardRef = useRef<((proceed: () => void) => void) | null>(null)
  // The result banner and the sending state of a decision sent from the rail card. One slot
  // for both cards showed the rail's "Answered" on the main card and greyed its Approve out.
  const [railFeedback, setRailFeedback] = useState<Feedback | null>(null)
  // What became of the work of the last answered gate, keyed to that gate's id. It is kept
  // apart from `feedback`, which is cleared on every card open so a stale status never
  // shows on another card: an outcome is keyed, so it is safe to keep, and must survive
  // the move to the next card to show on the answered one when it is in view (the last
  // card) or is opened later in Answered.
  const [answerOutcome, setAnswerOutcome] = useState<{ issueId: string; outcome: AnswerOutcome } | null>(null)
  const [railSubmitting, setRailSubmitting] = useState(false)
  const isPhone = useMedia('(max-width: 767px)')
  const isNarrow = useMedia('(max-width: 1023px)')
  const isCoarse = useMedia('(pointer: coarse)')
  // Named windows are a desktop pointer affordance; an installed desktop PWA
  // (standalone display-mode at desktop width with a fine pointer) is the
  // primary consumer and keeps them. Only narrow or coarse-pointer
  // (phone/tablet touch) stay in-app and never call window.open.
  const canOpenWindows = !isNarrow && !isCoarse
  // Shared width breakpoints (lib/feedDock.ts / styles.css): the pinned Feed docks at wide,
  // and is docked open by default at ultra unless the user explicitly closed or unpinned it.
  const isWide = useMedia(WIDE_QUERY)
  const isUltra = useMedia(ULTRA_QUERY)
  // Under RAIL_DOCK_MIN_PX the unified inbox rail is an overlay toggled by
  // Cmd/Ctrl+I instead of a docked column.
  const isRailOverlayWidth = useMedia(RAIL_OVERLAY_QUERY)

  const [queue, setQueue] = useState<QueueResponse | null>(null)
  const [work, setWork] = useState<WorkResponse | null>(null)
  const [board, setBoard] = useState<BoardResponse | null>(null)
  const [scopes, setScopes] = useState<ScopesResponse | null>(null)
  const [, setScopesLoading] = useState(false)
  const hasScopesRef = useRef(false)
  const scopesInFlightRef = useRef(false)
  // Per-repo brief refresh state for the inbox Briefings rows and reading pane.
  const [briefsRefreshing, setBriefsRefreshing] = useState<ReadonlySet<string>>(() => new Set())
  const [briefRefreshErrors, setBriefRefreshErrors] = useState<Record<string, string>>({})
  const briefsRefreshingRef = useRef(new Set<string>())
  const [composerItemsByTarget, setComposerItemsByTarget] = useState<Record<string, ComposerContextItem[]>>({})
  const [pendingAutoSubmitByTarget, setPendingAutoSubmitByTarget] = useState<Record<string, QueuedAutoSubmit>>({})
  const [pendingDraftByTarget, setPendingDraftByTarget] = useState<Record<string, QueuedDraft>>({})
  const [composerFocusTick, setComposerFocusTick] = useState(0)
  const [composerFocusTarget, setComposerFocusTarget] = useState<string | null>(null)
  const [sessionReturnOrigin, setSessionReturnOrigin] = useState<{ route: Route; scrollY: number; label: string } | null>(null)
  const gChordTimerRef = useRef<number | null>(null)
  const gChordActiveRef = useRef<string | null>(null)
  const routeRef = useRef(route)
  routeRef.current = route
  const [fleet, setFleet] = useState<FleetActivityResponse | null>(null)
  const [fleetLoading, setFleetLoading] = useState(false)
  const [fleetRefreshing, setFleetRefreshing] = useState(false)
  const [fleetError, setFleetError] = useState<string | null>(null)
  const hasFleetRef = useRef(false)
  const [usage, setUsage] = useState<UsageResponse | null>(null)
  const [usageLoading, setUsageLoading] = useState(false)
  const [usageRefreshing, setUsageRefreshing] = useState(false)
  const [usageError, setUsageError] = useState<string | null>(null)
  const hasUsageRef = useRef(false)
  const speedReqSeqRef = useRef(0)
  const hasSpeedRef = useRef(false)
  const [evalsWindow, setEvalsWindow] = useState<EvalsWindow>('7d')
  const evalsWindowRef = useRef<EvalsWindow>('7d')
  evalsWindowRef.current = evalsWindow
  const [evals, setEvals] = useState<EvalsResponse | null>(null)
  // Low-quota banners for the rail's Feed pane, derived when the rail opens (below).
  const [quotaAlerts, setQuotaAlerts] = useState<QuotaAlert[]>([])
  const [evalsLoading, setEvalsLoading] = useState(false)
  const [evalsRefreshing, setEvalsRefreshing] = useState(false)
  const [evalsError, setEvalsError] = useState<string | null>(null)
  const [speedWindow, setSpeedWindow] = useState<SpeedWindow>('24h')
  const speedWindowRef = useRef<SpeedWindow>('24h')
  speedWindowRef.current = speedWindow
  const [speed, setSpeed] = useState<ShippingSpeedResponse | null>(null)
  const [speedLoading, setSpeedLoading] = useState(false)
  const [speedRefreshing, setSpeedRefreshing] = useState(false)
  const [speedError, setSpeedError] = useState<string | null>(null)
  const evalsCacheRef = useRef<Partial<Record<EvalsWindow, EvalsResponse>>>({})
  const hasEvalsRef = useRef(false)
  const evalsReqSeqRef = useRef(0)
  const [agyAccounts, setAgyAccounts] = useState<AgyAccountsResponse | null>(null)
  const [switchingAgyAccount, setSwitchingAgyAccount] = useState<string | null>(null)
  const [agySwitchError, setAgySwitchError] = useState<string | null>(null)
  const askNavGuardRef = useRef<((proceed: () => void) => void) | null>(null)
  const routeNameRef = useRef(route.name)
  routeNameRef.current = route.name
  const workspaceId = workspaceForRoute(route)
  const workspaceCanvas = route.name === 'workspace' && route.workspace !== STRATEGY_WORKSPACE
  const workspaceConfig = useWorkspaceConfig()
  const { snapshot: workspaceSnapshot, reload: reloadWorkspaceConfig, undo: undoWorkspaceConfig } = workspaceConfig
  const configuredWorkspaces = useMemo(() => orderedWorkspaces(workspaceSnapshot), [workspaceSnapshot])
  const workspaceKind = workspaceKindForRoute(workspaceSnapshot, route)
  const customWorkspace = route.name === 'workspace' && route.workspace !== 'execution' && route.workspace !== STRATEGY_WORKSPACE
  const mainCanvasRoute = route.name === 'session' || (route.name === 'workspace' && route.workspace === 'execution')
  const strategyWindow = isStrategyRoute(route)
  const activeConfiguredWorkspace = route.name === 'workspace' ? workspaceById(workspaceSnapshot, route.workspace) : null
  const routeTabRef = useRef(route.name === 'fleet' ? route.tab || 'activity' : 'activity')
  routeTabRef.current = route.name === 'fleet' ? route.tab || 'activity' : 'activity'
  const [detail, setDetail] = useState<DetailResponse | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [staleBuild, setStaleBuild] = useState(false)
  const bootBuildRef = useRef<string>(resolveBootBuildId(getClientBuildId()))
  const [globalRefreshing, setGlobalRefreshing] = useState(false)
  const refreshingInFlightRef = useRef(false)
  const activeRefreshersRef = useRef<Set<() => Promise<void>>>(new Set())
  const registerPaneRefresher = useCallback((fn: () => Promise<void>) => {
    activeRefreshersRef.current.add(fn)
    return () => {
      activeRefreshersRef.current.delete(fn)
    }
  }, [])
  const [live, setLive] = useState(false)
  const [clockNow, setClockNow] = useState(Date.now)
  const [syncing, setSyncing] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [pendingAnswered, setPendingAnswered] = useState<Record<string, { body: string; at: string }>>({})
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [selectedOption, setSelectedOption] = useState<number | null>(null)
  const [toast, setToast] = useState<ToastState | null>(null)
  const toastTimerRef = useRef<number | null>(null)
  // One pending Defer / Not needed write per page: the undo toast and this timer are
  // the same action. Scheduling another triage action, navigating to another route,
  // or leaving the page cancels it (nothing is written); it runs once after 5s.
  const triageUndoRef = useRef<TriageUndoQueue | null>(null)
  const getTriageUndo = useCallback(() => {
    if (!triageUndoRef.current) {
      triageUndoRef.current = createTriageUndoQueue({
        setTimeout: (fn, ms) => window.setTimeout(fn, ms),
        clearTimeout: (handle) => window.clearTimeout(handle),
      })
    }
    return triageUndoRef.current
  }, [])
  const [fullFocusTick, setFullFocusTick] = useState(0)

  const [collapsed, setCollapsed] = useState(() => window.localStorage.getItem(SIDEBAR_KEY) === '1')
  const [demoBannerDismissed, setDemoBannerDismissed] = useState(() => loadDemoBannerDismissed())
  const [sheetOpen, setSheetOpen] = useState(false)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [helpOpen, setHelpOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const openSettings = useCallback(() => {
    // On phone the sidebar is a sheet (z-60); close it so the Settings dialog (z-80) is topmost.
    setSheetOpen(false)
    setSettingsOpen(true)
  }, [])

  // One source of truth: the configured founder zone rides on every board payload
  // (initial load, board_changed SSE, post-answer refresh), so key off the state.
  useEffect(() => {
    setDisplayTimeZone(board?.internals?.timezone)
  }, [board?.internals?.timezone])
  const [intentOpen, setIntentOpen] = useState(false)
  const [pairOpen, setPairOpen] = useState(false)
  const [enroll, setEnroll] = useState<{ open: boolean; token: string }>({ open: false, token: '' })
  const [nudgeLead, setNudgeLead] = useState<LeadRow | null>(null)
  const [reviewTarget, setReviewTarget] = useState<ReviewTargetRef | null>(null)
  // `surface` names the card that opened it, so the result lands on that card alone.
  const [parkDefer, setParkDefer] = useState<{ kind: 'park' | 'defer'; item: QueueItem; surface?: 'main' | 'rail' } | null>(null)
  const [dismissItem, setDismissItem] = useState<QueueItem | null>(null)
  const [peek, setPeek] = useState<string | null>(null)
  const [detailId, setDetailId] = useState<string | null>(null)
  const [detailListIds, setDetailListIds] = useState<string[]>([])
  const openDetail = useCallback((id: string, listIds?: string[]) => {
    setDetailId(id)
    if (Array.isArray(listIds)) setDetailListIds(listIds)
  }, [])
  const [handoffDraft, setHandoffDraft] = useState<HandoffDraft | null>(null)
  const prevWaitingRef = useRef<Set<string> | null>(null)
  const lastAreaFocusRef = useRef<Map<string, HTMLElement>>(new Map())
  const sessionEventHandlerRef = useRef<(ev: SessionEventPayload) => void>(() => {})
  const refreshSessionsRef = useRef<() => void>(() => {})
  const [isTabHidden, setIsTabHidden] = useState<boolean>(() =>
    typeof document !== 'undefined' ? Boolean(document.hidden) : false,
  )

  const [settledAgy, setSettledAgy] = useState<Set<string>>(() => loadStringSet(AGY_SETTLED_KEY))
  const [snoozedAgy, setSnoozedAgy] = useState<Record<string, number>>(() => loadNumberMap(AGY_SNOOZED_KEY))
  const [mutedLeads, setMutedLeads] = useState<Set<string>>(() => loadStringSet(MUTED_LEADS_KEY))
  const [dismissedFeed, setDismissedFeed] = useState<Set<string>>(() => loadStringSet(DISMISSED_FEED_KEY))
  const [healthSidebar, setHealthSidebar] = useState<SidebarConfig | null>(null)

  const passkey = (queue?.auth_mode || 'webauthn') === 'webauthn'

  const showToast = useCallback(
    (text: string, undoOrOpts?: (() => void) | { undo?: () => void; action?: ToastAction }) => {
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current)
      const undo = typeof undoOrOpts === 'function' ? undoOrOpts : undoOrOpts?.undo
      const action = typeof undoOrOpts === 'function' ? undefined : undoOrOpts?.action
      const entry: ToastState = { text, undo, action }
      setToast(entry)
      toastTimerRef.current = window.setTimeout(() => {
        setToast((cur) => (cur === entry ? null : cur))
      }, undo || action ? 5500 : 3200)
    },
    [],
  )

  const handleWorkspaceReload = useCallback(async () => {
    const result = await reloadWorkspaceConfig()
    if (result.stale) showToast(result.message || 'Workspace config changed. Refreshed to the latest snapshot.')
    else if (!result.ok) showToast(result.message || 'Workspace config still has errors. Fix config.toml and reload.')
    else showToast(result.warning || 'Workspace config reloaded.')
  }, [reloadWorkspaceConfig, showToast])

  const handleWorkspaceUndo = useCallback(async () => {
    const result = await undoWorkspaceConfig()
    if (result.stale) showToast(result.message || 'Workspace config changed. Refreshed to the latest snapshot.')
    else if (result.undone === false) showToast(result.message || 'Nothing to undo.')
    else if (result.undonePersisted === false) showToast(result.message || 'Workspace config undone in memory; could not write config.toml.')
    else showToast(result.warning || 'Workspace config undone.')
  }, [undoWorkspaceConfig, showToast])

  useEffect(() => {
    // Leaving this route inside the 5s undo window cancels the pending Defer / Not
    // needed write; nothing is sent. The next visit starts fresh.
    triageUndoRef.current?.cancelAll()
    setToast(null)
    setSheetOpen(false)
  }, [route.name])

  useEffect(() => {
    const onPageHide = () => {
      // Full unload / reload inside the undo window: cancel the pending write rather
      // than leave it half-sent; a timer in a torn-down page can never commit it.
      triageUndoRef.current?.cancelAll()
      setToast(null)
    }
    window.addEventListener('pagehide', onPageHide)
    return () => window.removeEventListener('pagehide', onPageHide)
  }, [])

  useEffect(() => {
    window.localStorage.setItem(SIDEBAR_KEY, collapsed ? '1' : '0')
  }, [collapsed])

  useEffect(() => {
    const onVis = () => setIsTabHidden(Boolean(document.hidden))
    document.addEventListener('visibilitychange', onVis)
    return () => document.removeEventListener('visibilitychange', onVis)
  }, [])

  useEffect(() => {
    const onStale = () => setStaleBuild(true)
    window.addEventListener(BUILD_STALE_EVENT, onStale)
    const sw = typeof navigator !== 'undefined' ? navigator.serviceWorker : undefined
    const hadController = Boolean(sw?.controller)
    const onControllerChange = () => {
      if (hadController) setStaleBuild(true)
    }
    const onSwMessage = (ev: MessageEvent) => {
      const data = ev.data as { type?: string; url?: string } | undefined
      if (data?.type === 'amaryl:navigate' && typeof data.url === 'string') {
        try {
          const parsed = new URL(data.url, window.location.origin)
          if (parsed.origin === window.location.origin) {
            navigate(parseHash(parsed.hash))
          }
        } catch {
          /* ignore invalid message url */
        }
      }
    }
    sw?.addEventListener?.('controllerchange', onControllerChange)
    sw?.addEventListener?.('message', onSwMessage)
    return () => {
      window.removeEventListener(BUILD_STALE_EVENT, onStale)
      sw?.removeEventListener?.('controllerchange', onControllerChange)
      sw?.removeEventListener?.('message', onSwMessage)
    }
  }, [navigate])

  const refreshScopes = useCallback(async (force = false) => {
    if (scopesInFlightRef.current && !force) return
    scopesInFlightRef.current = true
    if (!hasScopesRef.current) setScopesLoading(true)
    try {
      const next = await getScopes(force)
      hasScopesRef.current = true
      setScopes(next)
    } catch {
      /* keep previous scopes on transient poll error */
    } finally {
      scopesInFlightRef.current = false
      setScopesLoading(false)
    }
  }, [])

  // Re-runs one repo's daily brief through the existing per-repo refresh endpoint, then
  // reloads the scopes so the Briefings row and reading pane pick up the new brief in place.
  const refreshBrief = useCallback(
    async (repo: string): Promise<{ ok: boolean; error?: string }> => {
      if (briefsRefreshingRef.current.has(repo)) return { ok: false, error: 'Already refreshing' }
      briefsRefreshingRef.current.add(repo)
      setBriefsRefreshing(new Set(briefsRefreshingRef.current))
      setBriefRefreshErrors((prev) => {
        if (!(repo in prev)) return prev
        const next = { ...prev }
        delete next[repo]
        return next
      })
      try {
        const res = await refreshProductScope(repo)
        if (!res || res.ok === false) {
          const errMsg = (typeof res?.reason === 'string' && res.reason) || "Couldn't refresh"
          setBriefRefreshErrors((prev) => ({ ...prev, [repo]: errMsg }))
          return { ok: false, error: errMsg }
        }
        await refreshScopes(true)
        showToast(`Refreshed ${repo} brief`)
        return { ok: true }
      } catch (err) {
        const errMsg = err instanceof Error && err.message ? err.message : "Couldn't refresh"
        setBriefRefreshErrors((prev) => ({ ...prev, [repo]: errMsg }))
        return { ok: false, error: errMsg }
      } finally {
        briefsRefreshingRef.current.delete(repo)
        setBriefsRefreshing(new Set(briefsRefreshingRef.current))
      }
    },
    [refreshScopes, showToast],
  )

  // ---- data ----
  const loadAll = useCallback(async (opts?: { prefetchedHealth?: HealthResponse | null }) => {
    try {
      const [q, b, h, sc] = await Promise.all([
        getQueue(),
        getBoard(),
        opts && 'prefetchedHealth' in opts ? Promise.resolve(opts.prefetchedHealth ?? null) : getHealth().catch(() => null),
        getScopes().catch(() => null),
      ])
      setQueue(q)
      setBoard(b)
      setDisplayTimeZone(b.internals?.timezone)
      setWork({ lanes: b.lanes || [], as_of: b.as_of })
      if (sc) {
        hasScopesRef.current = true
        setScopes(sc)
        setScopesLoading(false)
      }
      if (h?.build && !bootBuildRef.current) {
        bootBuildRef.current = resolveBootBuildId(getClientBuildId(), h.build)
      }
      if (h?.sidebar) setHealthSidebar(normalizeSidebarConfig(h.sidebar))
      setLoadError(null)
    } catch (err) {
      if (err instanceof Error && err.message === UNREACHABLE) {
        setLoadError(UNREACHABLE)
        return
      }
      try {
        const [q, w] = await Promise.all([getQueue(), getWork()])
        setQueue(q)
        setWork(w)
        setLoadError(null)
      } catch {
        setLoadError(err instanceof Error ? err.message : String(err))
      }
    }
  }, [])

  /**
   * Schedule a Defer or Not needed write behind the 5s undo toast. The toast appears
   * immediately (before any passkey prompt); the write runs exactly once after 5s
   * without Undo. Undo, a newer triage action, a route change or leaving the page
   * cancels it and nothing is written. Never used for answers, approvals, Park or any
   * Red Zone commitment.
   */
  const scheduleTriageUndo = useCallback(
    (
      kind: UndoableTriageKind,
      key: string,
      toastText: string,
      run: () => Promise<{ ok: boolean; text: string }>,
      onSettled?: (ok: boolean, text: string) => void,
    ): Promise<boolean> => {
      const queue = getTriageUndo()
      let settle: (ok: boolean) => void = () => {}
      const outcome = new Promise<boolean>((resolve) => {
        settle = resolve
      })
      const undo = queue.schedule(kind, key, {
        onCancel: () => settle(false),
        run: () => {
          void (async () => {
            let ok = false
            let text = ''
            try {
              const result = await run()
              ok = result.ok
              text = result.text
            } catch (e) {
              text = e instanceof Error ? e.message : String(e)
            }
            showToast(text)
            settle(ok)
            onSettled?.(ok, text)
            void loadAll()
          })()
        },
      })
      showToast(toastText, { undo })
      return outcome
    },
    [getTriageUndo, loadAll, showToast],
  )

  const refreshFleet = useCallback(async (background = false) => {
    if (background || hasFleetRef.current) setFleetRefreshing(true)
    else setFleetLoading(true)
    try {
      const next = await getFleetActivity()
      hasFleetRef.current = true
      setFleet(next)
      setFleetError(null)
    } catch (err) {
      setFleetError(err instanceof Error ? err.message : String(err))
    } finally {
      setFleetLoading(false)
      setFleetRefreshing(false)
    }
  }, [])

  const refreshUsage = useCallback(async (force = false) => {
    if (force || hasUsageRef.current) setUsageRefreshing(true)
    else setUsageLoading(true)
    try {
      const next = await getUsage(force)
      hasUsageRef.current = true
      setUsage(next)
      setUsageError(null)
      if (next.agy?.accounts && next.agy.accounts.length > 0) {
        setAgyAccounts({
          ok: true,
          active_account: next.agy.active_account || next.agy.accounts.find((a) => a.active)?.id || '',
          accounts: next.agy.accounts,
        })
      }
    } catch (err) {
      setUsageError(err instanceof Error ? err.message : String(err))
    } finally {
      setUsageLoading(false)
      setUsageRefreshing(false)
    }
  }, [])

  const refreshEvals = useCallback(async (win: EvalsWindow, force = false) => {
    const seq = ++evalsReqSeqRef.current
    const cached = evalsCacheRef.current[win]
    if (!force && cached) {
      setEvals(cached)
    }
    if (force || cached || hasEvalsRef.current) setEvalsRefreshing(true)
    else setEvalsLoading(true)
    try {
      const next = await getEvals(win, force)
      evalsCacheRef.current[win] = next
      hasEvalsRef.current = true
      if (seq === evalsReqSeqRef.current) {
        setEvals(next)
        setEvalsError(null)
      }
    } catch (err) {
      if (seq === evalsReqSeqRef.current) {
        setEvalsError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      if (seq === evalsReqSeqRef.current) {
        setEvalsLoading(false)
        setEvalsRefreshing(false)
      }
    }
  }, [])

  const refreshSpeed = useCallback(async (win: SpeedWindow, force = false) => {
    const seq = ++speedReqSeqRef.current
    if (force || hasSpeedRef.current) setSpeedRefreshing(true)
    else setSpeedLoading(true)
    try {
      const next = await getShippingSpeed(win)
      hasSpeedRef.current = true
      if (seq === speedReqSeqRef.current) {
        setSpeed(next)
        setSpeedError(null)
      }
    } catch (err) {
      if (seq === speedReqSeqRef.current) setSpeedError(err instanceof Error ? err.message : String(err))
    } finally {
      if (seq === speedReqSeqRef.current) {
        setSpeedLoading(false)
        setSpeedRefreshing(false)
      }
    }
  }, [])

  const handleChangeEvalsWindow = useCallback(
    (nextWin: EvalsWindow) => {
      setEvalsWindow(nextWin)
      evalsWindowRef.current = nextWin
      const cached = evalsCacheRef.current[nextWin]
      if (cached) setEvals(cached)
      void refreshEvals(nextWin, false)
    },
    [refreshEvals],
  )

  useEffect(() => {
    void refreshUsage(false)
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refreshUsage(false)
    }, 60_000)
    return () => window.clearInterval(timer)
  }, [refreshUsage])

  // The shipping snapshot is re-written by its collector every 15 minutes; a 60s poll of a <5ms endpoint is cheap.
  useEffect(() => {
    if (route.name !== 'fleet' || route.tab !== 'speed') return
    void refreshSpeed(speedWindowRef.current)
    const timer = window.setInterval(() => {
      if (!document.hidden) void refreshSpeed(speedWindowRef.current, true)
    }, 60_000)
    return () => window.clearInterval(timer)
  }, [route.name, route.name === 'fleet' ? route.tab : undefined, refreshSpeed])

  // Seamless default auto-updates for Live Product Scopes (silent 30s poll + focus/visibility)
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refreshScopes(false)
    }, 30_000)
    const onWake = () => {
      if (document.visibilityState === 'visible') void refreshScopes(false)
    }
    document.addEventListener('visibilitychange', onWake)
    window.addEventListener('focus', onWake)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onWake)
      window.removeEventListener('focus', onWake)
    }
  }, [refreshScopes])

  useEffect(() => {
    if (route.name !== 'fleet') return
    if (route.tab === 'usage') {
      void refreshUsage(false)
      return
    }
    if (route.tab === 'evals') {
      void refreshEvals(evalsWindowRef.current, false)
      return
    }
    void refreshFleet(hasFleetRef.current)
    const timer = window.setInterval(() => {
      if (!document.hidden) void refreshFleet(true)
    }, 15000)
    return () => window.clearInterval(timer)
  }, [route.name, route.name === 'fleet' ? route.tab : undefined, refreshFleet, refreshUsage, refreshEvals])

  // After a failed load, keep trying in the background; the banner clears itself when Amaryl answers again.
  useEffect(() => {
    if (!loadError) return
    const t = window.setInterval(() => {
      if (!document.hidden) void loadAll()
    }, 5000)
    return () => window.clearInterval(t)
  }, [loadError, loadAll])

  useEffect(() => {
    void loadAll()
    const token = new URLSearchParams(window.location.search).get('enroll')
    if (token) setEnroll({ open: true, token })
  }, [loadAll])

  useEffect(() => {
    const es = new EventSource('/api/events')
    let active = true
    let checking = false
    let sseOpen = false
    // Keep relative age clocks fresh; only poll /api/queue as fallback when SSE is not connected.
    const tick = window.setInterval(() => {
      setClockNow(Date.now())
      if (document.hidden || checking || sseOpen) return
      checking = true
      void getQueue()
        .then((q) => active && setQueue(q))
        .catch((err) => {
          if (!active) return
          // Amaryl itself not answering is not Beads being down: say which one it is.
          if (err instanceof Error && err.message === UNREACHABLE) setLoadError(UNREACHABLE)
          else setQueue((q) => (q ? { ...q, queue_source_state: 'unavailable' } : q))
        })
        .finally(() => {
          checking = false
        })
    }, 30000)
    es.onopen = () => {
      sseOpen = true
      setLive(true)
    }
    es.onerror = () => {
      sseOpen = false
      setLive(false)
    }
    es.addEventListener('queue_changed', (ev) => {
      try {
        const parsed = JSON.parse((ev as MessageEvent).data) as QueueResponse
        setQueue((prev) => ({ ...(prev || {}), ...parsed }))
        sseOpen = true
        setLive(true)
        void refreshScopes(false)
      } catch {
        /* malformed event */
      }
    })
    es.addEventListener('work_changed', (ev) => {
      try {
        setWork(JSON.parse((ev as MessageEvent).data) as WorkResponse)
        void refreshScopes(false)
      } catch {
        /* malformed event */
      }
    })
    es.addEventListener('board_changed', (ev) => {
      try {
        const parsed = JSON.parse((ev as MessageEvent).data) as BoardResponse
        setBoard(parsed)
        setWork({ lanes: parsed.lanes || [], as_of: parsed.as_of })
        void refreshScopes(false)
      } catch {
        /* malformed event */
      }
    })
    es.addEventListener('session_event', (ev) => {
      try {
        const parsed = JSON.parse((ev as MessageEvent).data) as SessionEventPayload
        if (parsed && typeof parsed === 'object') {
          sessionEventHandlerRef.current(parsed)
          if (parsed.source === 'agy' && (parsed.kind === 'turn_complete' || parsed.kind === 'error')) {
            refreshSessionsRef.current()
          }
          if (routeNameRef.current === 'fleet') void refreshFleet(true)
        }
      } catch {
        /* malformed event */
      }
    })
    es.addEventListener('agy_account_changed', () => {
      void refreshUsage(true)
      void getAgyAccounts(false)
        .then((a) => setAgyAccounts(a))
        .catch(() => {})
      void getAgySessions().catch(() => {})
      refreshSessions()
    })
    return () => {
      active = false
      window.clearInterval(tick)
      es.close()
    }
  }, [])

  const queueHealth = !queue
    ? 'loading'
    : queue.queue_source_state !== 'complete'
      ? (queue.queue_source_state ?? 'unavailable')
      : !queue.as_of || Date.parse(queue.as_of) + Math.max(90, 3 * (queue.refresh_seconds || 30)) * 1000 < clockNow
        ? 'stale'
        : 'complete'

  const queueStaleMs =
    queueHealth === 'stale' && queue?.as_of ? Math.max(0, clockNow - Date.parse(queue.as_of)) : 0
  const queueBrieflyReconnecting = queueHealth === 'stale' && queueStaleMs < 5 * 60 * 1000

  const { targets, available, opencode, restartable, defaultLead, pinCommand, sidebar: sessionSidebar, workerPool, refresh: refreshSessions } = useSessions()
  refreshSessionsRef.current = refreshSessions

  const handleSwitchAgyAccount = useCallback(
    async (accountId: string) => {
      if (switchingAgyAccount) return
      setSwitchingAgyAccount(accountId)
      setAgySwitchError(null)
      try {
        const res = await switchAgyAccount(accountId)
        setAgyAccounts(res)
        await Promise.all([
          refreshUsage(true),
          refreshScopes(true),
          getAgyAccounts(false)
            .then((a) => setAgyAccounts(a))
            .catch(() => {}),
          getAgySessions().catch(() => {}),
        ])
        refreshSessions()
        const targetAcct = res.accounts.find((a) => a.id === accountId)
        const carriedCount = Array.isArray(res.carried_over_targets) ? res.carried_over_targets.length : 0
        showToast(
          carriedCount > 0
            ? `Switched Antigravity account to ${targetAcct?.label || accountId} · context carried over.`
            : `Switched Antigravity account to ${targetAcct?.label || accountId}.`,
        )
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to switch Antigravity account'
        setAgySwitchError(msg)
        showToast(msg)
      } finally {
        setSwitchingAgyAccount(null)
      }
    },
    [switchingAgyAccount, refreshUsage, refreshSessions, showToast],
  )

  // Clear optimistic pendingAnswered entries once the authoritative queue snapshot reflects them
  useEffect(() => {
    const rawItems = queue?.items || []
    setPendingAnswered((prev) => {
      const keys = Object.keys(prev)
      if (keys.length === 0) return prev
      let changed = false
      const next = { ...prev }
      for (const id of keys) {
        const row = rawItems.find((i) => i.id === id)
        if (!row || !row.needs_you) {
          delete next[id]
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [queue])

  // Resolving a soft alert hides it at once and rolls back if the write fails; once the
  // server's queue confirms the resolution the optimistic set drains.
  const [optimisticResolvedAlerts, setOptimisticResolvedAlerts] = useState<Set<string>>(() => new Set())
  const inFlightAlertResolvesRef = useRef<Set<string>>(new Set())

  useEffect(() => {
    setOptimisticResolvedAlerts((prev) =>
      reconcileOptimisticResolved(prev, queue?.alerts, inFlightAlertResolvesRef.current),
    )
  }, [queue?.alerts])

  const alerts = useMemo(
    () => visibleSoftAlerts(queue?.alerts, optimisticResolvedAlerts),
    [queue?.alerts, optimisticResolvedAlerts],
  )
  const blockerAlertsCount = useMemo(
    () => splitFeedAlerts(alerts).blockers.length,
    [alerts],
  )

  const needs = useMemo(
    () => (queue?.items || []).filter((i) => i.needs_you && !pendingAnswered[i.id]),
    [queue, pendingAnswered],
  )
  const waiting = useMemo(() => {
    const rawItems = queue?.items || []
    const base = rawItems
      .filter((i) => !i.needs_you && i.section === 'WAITING')
      .map((i) => (i.delivery ? { ...i, delivery: { ...i.delivery, where: deliveryWhere(i.delivery, targets) } } : i))
    const seenIds = new Set(base.map((i) => i.id))
    const optimistic: QueueItem[] = []
    for (const [id, info] of Object.entries(pendingAnswered)) {
      if (seenIds.has(id)) continue
      const src = rawItems.find((i) => i.id === id)
      if (!src) continue
      optimistic.push({
        ...src,
        needs_you: false,
        section: 'WAITING',
        answer: info.body,
        answered_at: info.at,
        delivery: {
          state: 'sending',
          at: info.at,
          target: id,
          lead: '',
          session: '',
          detail: 'Saving decision…',
        },
      })
    }
    return [...optimistic, ...base]
  }, [queue, targets, pendingAnswered])

  const markNotNeededFor = useCallback(
    (id: string) =>
      scheduleTriageUndo('not_needed', id, describePendingTriage('not_needed', id), async () => {
        try {
          const result = await markNotNeeded(id)
          return { ok: Boolean(result.ok), text: describeNotNeeded(result) }
        } catch (e) {
          return { ok: false, text: e instanceof Error ? e.message : String(e) }
        }
      }),
    [scheduleTriageUndo],
  )
  const sendAgain = useCallback(
    async (id: string) => {
      try {
        showToast(await deliverAgain(id))
      } catch (e) {
        showToast(e instanceof Error ? e.message : String(e))
      }
      getQueue().then(setQueue).catch(() => {})
    },
    [showToast],
  )
  const askList = useMemo(() => [...needs, ...waiting], [needs, waiting])
  const routeAskId = route.name === 'needs' ? route.id : undefined
  const selectedItem = useMemo(() => {
    if (routeAskId) return askList.find((i) => i.id === routeAskId) || null
    const { priority, other } = partitionInbox(needs, waiting)
    return priority[0] || other[0] || waiting[0] || null
  }, [askList, needs, waiting, routeAskId])

  // Home's local selection only survives while the founder stays on the same inbox route;
  // deep links and route changes always win. The rail keeps its own reading selection across
  // route changes: a gate deep link still wins at render (see railExplicitKey), but leaving
  // the route must not blank what the rail is reading.
  useEffect(() => {
    setInboxSelectedKey(null)
  }, [route.name, routeAskId])

  useEffect(() => {
    const ids = new Set(waiting.map((i) => i.id))
    if (queueHealth === 'complete' && queue?.queue_source_state === 'complete') {
      if (prevWaitingRef.current) {
        for (const id of prevWaitingRef.current) {
          if (!ids.has(id)) showToast(`${id}: the owner picked up your answer.`)
        }
      }
      prevWaitingRef.current = ids
    }
  }, [waiting, queueHealth, queue?.queue_source_state, showToast])

  // Re-read the detail when the selected ask's revision changes too: a comment
  // ("Need more information", or the owner's reply) does not bump updated_at,
  // but the queue row's revision (updated_at#comment_count) does move.
  const selectedRevision = selectedItem ? cardRevision(selectedItem) : ''
  useEffect(() => {
    if (!selectedItem) {
      setDetail(null)
      return
    }
    let cancelled = false
    getDetail(selectedItem.id)
      .then((d) => !cancelled && setDetail(d))
      .catch(() => !cancelled && setDetail(null))
    return () => {
      cancelled = true
    }
  }, [selectedItem?.id, selectedRevision])

  const asOf = useMemo(() => formatPT(queue?.as_of), [queue?.as_of])

  // ---- sessions ----
  const [restartOpen, setRestartOpen] = useState(false)
  const [agyTaskOpen, setAgyTaskOpen] = useState(false)
  const opencodeDown = opencode === 'down'
  const onRestartOpencode = restartable ? () => setRestartOpen(true) : undefined
  const issueTitles = useMemo(() => new Map((board?.all_issues || []).map((i) => [i.id, i.title])), [board?.all_issues])
  const sidebarConfig = healthSidebar ?? sessionSidebar
  const model = useSessionModel(targets, board?.leads ?? [], issueTitles, { defaultLead, pinCommand, sidebar: sidebarConfig })
  // `notifications` (below) owns the finished-unread set. The ultrawide auto slots rank on it
  // through a ref, so nothing feeds back into the notifications hook (that would loop).
  const unreadForPanesRef = useRef<ReadonlySet<string>>(new Set())
  const panes = usePanes(model, available, { isUltra, isWide, unreadTargets: unreadForPanesRef.current }, workspaceId)
  // The shell renders the away banner whenever the desktop sidebar is collapsed or the
  // viewport is a phone (the sidebar is not mounted there); the expanded desktop sidebar
  // renders its own from the same snapshot, so the banner never appears twice.
  const awaySnapshot = useMemo(
    () => buildAwaySnapshot({ gates: needs, targets: model.all, closed: board?.closed, alerts }),
    [needs, model.all, board?.closed, alerts],
  )

  // The pin choice persists (localStorage). At ultra the Feed starts docked open unless the
  // stored choice says otherwise; below ultra it starts closed exactly as before.
  const [feedInit] = useState(() => initialFeedState(loadFeedPrefs(), isUltra))
  const [feedOpen, setFeedOpen] = useState(feedInit.open)
  const [feedAutoHide, setFeedAutoHide] = useState(() => loadFeedAutoHide())
  const updateFeedAutoHide = useCallback((next: boolean) => {
    setFeedAutoHide(next)
    saveFeedAutoHide(next)
  }, [])
  const [railPrefs, setRailPrefs] = useState<RailPrefs>(() => loadRailPrefs())
  // The rail's remembered pane, Inbox or Feed. A pane always shows, on every route. Artifacts
  // is a route, not a pane: the rail's link to it is marked while #/artifacts is showing
  // (`onArtifactsRoute`, below) and nothing else changes. Pinning the pane to the route here
  // is what once rendered the rail blank on that route, with tabs that did nothing.
  const [railPane, setRailPane] = useState<RailTab>(() => loadRailTab())
  const updateRailPane = useCallback((next: RailTab) => {
    setRailPane(next)
    saveRailTab(next)
  }, [])
  // The #/artifacts gallery reads the whole listing once, whatever the repo filter: the
  // filter is applied client-side, so the repo choices cover every repository and moving
  // between them never refetches. The entries are untrusted; the view's model parses them.
  const [artifacts, setArtifacts] = useState<ArtifactManifest[]>([])
  const [artifactsLoading, setArtifactsLoading] = useState(false)
  const [artifactsError, setArtifactsError] = useState<string | null>(null)
  // True once a read has SUCCEEDED. Before that `artifacts` is the empty initial state, not
  // an answer: the arrival alert must not take that empty list for a baseline, or every
  // historical artifact would register as an arrival on the first real read.
  const [artifactsLoaded, setArtifactsLoaded] = useState(false)
  const artifactsReqSeqRef = useRef(0)
  const refreshArtifacts = useCallback(async () => {
    const seq = ++artifactsReqSeqRef.current
    setArtifactsLoading(true)
    try {
      const listing = await listArtifacts()
      if (seq !== artifactsReqSeqRef.current) return
      setArtifacts(listing)
      setArtifactsError(null)
      setArtifactsLoaded(true)
    } catch (err) {
      if (seq !== artifactsReqSeqRef.current) return
      // A failed read keeps whatever was listed before; the view shows the error instead
      // of those rows until the next read succeeds.
      setArtifactsError(err instanceof Error ? err.message : String(err))
    } finally {
      if (seq === artifactsReqSeqRef.current) setArtifactsLoading(false)
    }
  }, [])
  const onArtifactsRoute = route.name === 'artifacts'
  // The listing answers Open review too: an Inbox row and a PR link are matched against the
  // review artifacts it holds (lib/reviewLinks.ts). So it is read wherever one can show: the
  // gallery, the inbox (Home / #/needs, which carries the ask card and its PR evidence), the
  // rail's Inbox tab and an open issue detail (its PR links). One listing answers every one
  // of them, so none of those surfaces makes a request of its own.
  // The listing is read on EVERY route, while the app is mounted. It is one small
  // read, and three things depend on it that are not tied to any one route: the
  // Artifacts badge, the arrival alert, and the device's baseline. Gating it to
  // the routes that show a review left the others stale: on a session, fleet or
  // issues, with the rail closed, an artifact that was published meanwhile raised
  // no toast, the badge did not move, and a fresh device landing there never
  // seeded its baseline at all, so its whole history counted as unread.
  // The interval also keeps running while the tab is hidden, for the same reason:
  // a hidden tab is exactly where an arrival must reach the founder (a browser
  // Notification, hooks/useArtifactAlerts.ts), and a poll that paused with the
  // tab could never deliver one. A hidden poll that changes nothing is one cheap
  // read; browsers throttle background timers on their own.
  useEffect(() => {
    void refreshArtifacts()
    // A review published while the app is open appears without a reload: re-read on the
    // tab coming back and every 30s, the cadence the inbox tails use. The wake is for
    // a return to the tab, so that one waits for the tab to be visible; the interval
    // does not.
    const wake = () => {
      if (document.visibilityState === 'visible') void refreshArtifacts()
    }
    const timer = window.setInterval(() => void refreshArtifacts(), 30_000)
    document.addEventListener('visibilitychange', wake)
    window.addEventListener('focus', wake)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', wake)
      window.removeEventListener('focus', wake)
    }
  }, [refreshArtifacts])
  // Which published review an Inbox item or a PR link opens. The entries are untrusted and
  // are parsed by the index, never matched raw.
  const reviewLinks = useMemo(() => buildReviewLinks(artifacts), [artifacts])
  // Published artifacts the founder has reviewed (Done, or a draft queued from one). The
  // mark is the client's alone and outlives a reload (lib/feedDock.ts); it only hides the
  // Inbox row, so the artifact stays in #/artifacts. One writer: markArtifactReviewed.
  const [reviewedArtifacts, setReviewedArtifacts] = useState<ReadonlySet<string>>(() => loadReviewedArtifacts())
  const markArtifactReviewed = useCallback((artifactId: string) => {
    setReviewedArtifacts((prev) => {
      if (prev.has(artifactId)) return prev
      const next = new Set([...prev, artifactId])
      saveReviewedArtifacts(next)
      return next
    })
  }, [])  // The artifact opened by hand beside its owning session (components/artifacts/ArtifactSidePane).
  // It is held by id and resolved against the listing, so a refreshed listing is what the
  // pane shows and an artifact that leaves the listing closes the pane rather than leaving
  // a stale frame on screen. Automatic following lives in the Right Rail's Stage tab.
  const [sidePaneArtifactId, setSidePaneArtifactId] = useState<string | null>(null)
  const [sidePaneChoice, setSidePaneChoice] = useState<ArtifactPaneChoice>(ARTIFACT_PANE_DEFAULT_CHOICE)
  // The artifact whose pane queued a draft into its owning session: a phone sheet covers
  // the composer, so it needs a durable mark to announce the draft. It cannot be read from
  // `pendingDraftByTarget`, which the composer claims (and so empties) at once. Set when a
  // draft is queued from the artifact, cleared when the pane closes or another opens.
  const [draftQueuedForArtifactId, setDraftQueuedForArtifactId] = useState<string | null>(null)
  // The route opening the pane landed on (the owning session when there is one, else the
  // route the founder was reading) and the route on the previous render: the phone sheet
  // closes only when a later navigation actually changes the route after opening.
  const sidePaneRouteRef = useRef<string | null>(null)
  const previousRouteNameRef = useRef(route.name)
  // The workspace's own width (the main column, without the sidebar): the pane's tier and
  // width are taken from the room it actually shares with the session, not the window.
  const [workspaceWidth, setWorkspaceWidth] = useState(0)
  const workspaceRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    const el = workspaceRef.current
    if (!el) return
    const measure = () => setWorkspaceWidth(el.clientWidth)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  const onSessionRoute = route.name === 'session' || workspaceCanvas
  // The focused session: the slot the founder is in, on any session-bearing route (legacy
  // Sessions or a workspace canvas). Its widget turns are read from the store the chat panes
  // report to (sessions/sessionWidgetStore.ts), so the Right Rail's Stage follows a live
  // turn as it arrives without the Inbox re-reading anything.
  const focusedTarget = onSessionRoute ? panes.slots[panes.activeSlot]?.targetName ?? null : null
  // The session the Stage follows: the focused one, held still while a pointer press is in
  // progress (lib/pointerHold.ts). A press activates its pane on pointerdown; the Stage
  // switching before the click landed would reflow the rail under the pointer and the click
  // would miss its control. It follows right after the click.
  const followedTarget = useHeldWhilePointer(focusedTarget)
  const followedWidgetTurns = useSessionWidgetTurns(followedTarget)
  // One turn the founder explicitly picked in the Stage (a chip click or the quick switcher).
  // It applies only to its own target and only while the item is still present; anything else
  // falls back to the default (owned artifact, else latest widget turn) without a clearing
  // effect, so following another pane and coming back never races a render.
  const [stageSelection, setStageSelection] = useState<StageSelection | null>(null)
  // A session that leaves the open slots stops being followed: its widget report goes with
  // it, so reopening that session starts from its fresh transcript, not an old turn. (A
  // layout change remounts the pane but keeps the slot, so the report survives that.)
  const openSlotTargets = panes.slots.map((s) => s?.targetName ?? '').filter(Boolean).join('\n')
  const openTargets = useMemo(() => (openSlotTargets ? openSlotTargets.split('\n') : []), [openSlotTargets])
  useEffect(() => {
    sessionWidgetStore.retain(openTargets)
  }, [openTargets])
  const sessionsWithWidgets = useSessionsWithWidgets(openTargets)
  // The artifact opened by hand beside its owning session (ArtifactSidePane): held by id and
  // resolved against the listing, so a refreshed listing is what the pane shows and an
  // artifact that leaves the listing closes the pane rather than leaving a stale frame on
  // screen.
  const sidePaneManifest = useMemo(
    () => (sidePaneArtifactId ? artifacts.find((a) => a.id === sidePaneArtifactId) ?? null : null),
    [sidePaneArtifactId, artifacts],
  )
  // The focused session's label, as the Inbox names it.
  const activeSlot = panes.slots[panes.activeSlot] ?? null
  const focusedLabel = onSessionRoute ? stageTargetLabel(followedTarget, targets, activeSlot?.label) : ''
  // True while the manual Artifact pane is the whole screen (the phone tier): the workspace's
  // measured width is the same number the pane tiers on (lib/feedDock.ts), so the two cannot
  // disagree. Not measured yet (0) is not a tier: never flash the phone sheet for a frame.
  const sidePaneTier = sidePaneManifest && workspaceWidth > 0 ? artifactPaneTier(workspaceWidth) : null
  const sidePaneTakesOver = sidePaneTier === 'phone'
  // On a laptop the manual Artifact pane takes over half the workspace, so the session beside
  // it is the single focused pane rather than a squeezed grid; the grid returns when it closes.
  const sidePaneSingleSession = sidePaneTier === 'laptop'
  // Leaving the session closes a pane that is the whole screen: on a phone the sheet covers
  // everything, so a navigation (the tab bar, a deep link) that is not allowed to dismiss it
  // would land on a route the founder cannot see. Beside a session it stays: it is a column
  // of the workspace, and the route underneath it is the founder's to change.
  useEffect(() => {
    const previousRoute = previousRouteNameRef.current
    previousRouteNameRef.current = route.name
    const openedOnRoute = sidePaneRouteRef.current
    if (!sidePaneTakesOver || openedOnRoute === null) return
    if (phoneSheetClosesOnRouteChange(openedOnRoute, previousRoute, route.name)) {
      setSidePaneArtifactId(null)
      setDraftQueuedForArtifactId(null)
      sidePaneRouteRef.current = null
    }
  }, [sidePaneTakesOver, route.name])
  // The header's expand toggle holds the docked rail at ~720px for the session only:
  // never stored (a reload starts docked) and never written into the docked width
  // preference, so Esc restores the founder's own width.
  const [railExpanded, setRailExpanded] = useState(false)
  const [appearance, updateAppearance] = useAppearance()
  // An explicit global scheme choice replaces the default column preset; explicit column
  // overrides stay on their columns and apply the chosen global scheme everywhere else.
  const clearDefaultColumnThemes = panes.clearDefaultColumnThemes
  const handleAppearanceChange = useCallback(
    (patch: Partial<Appearance>) => {
      if (patch.scheme !== undefined) clearDefaultColumnThemes()
      updateAppearance(patch)
    },
    [clearDefaultColumnThemes, updateAppearance],
  )
  const updateRailPrefs = useCallback((next: RailPrefs) => {
    setRailPrefs(next)
    saveRailPrefs(next)
  }, [])
  // The one right rail is the unified inbox at every width: at and above
  // RAIL_DOCK_MIN_PX it docks as a column when open, below it it is a dismissible
  // overlay.
  const railDocked = !isRailOverlayWidth && feedOpen
  const railOverlay = isRailOverlayWidth && feedOpen
  const railOpen = railDocked || railOverlay
  // Widgets render as a one-line chip in the focused transcript while the rail is open on a
  // desktop: the Stage holds the widgets so they are never duplicated. While the rail is
  // closed, or on a phone (where the rail would cover the transcript), they stay inline.
  const stageChipMode = railOpen && !isPhone
  // What the focused session puts on the Right Rail's Stage: its newest owned published
  // artifact, else the widgets of its latest assistant turn, or the turn/artifact the founder
  // picked (lib/stage.ts resolves all of it in one place).
  const stageModel = useMemo(
    () =>
      resolveStageModel({
        target: followedTarget,
        artifacts,
        targets,
        turns: followedWidgetTurns,
        selection: stageSelection,
      }),
    [followedTarget, artifacts, targets, followedWidgetTurns, stageSelection],
  )
  const stageOptionList = useMemo(
    () => stageOptions({ target: followedTarget, artifacts, targets, turns: followedWidgetTurns }),
    [followedTarget, artifacts, targets, followedWidgetTurns],
  )
  const stageJumpList = useMemo(
    () =>
      stageJumps({
        slots: panes.slots,
        focusedTarget: followedTarget,
        artifacts,
        targets,
        sessionsWithWidgets,
      }),
    [panes.slots, followedTarget, artifacts, targets, sessionsWithWidgets],
  )
  // A subtle live dot on the Stage tab while the focused session has something to show.
  const stageLive = Boolean(followedTarget && stageModel)
  // The FeedDrawer opens itself only while its tab is the one showing.
  const tabShowsFeed = railOpen && railPane === 'feed'
  // The toggle is offered in the ultrawide tier alone, where the main view keeps room
  // beside the expanded rail. The choice itself is kept: shrinking the window out of the
  // tier collapses the rail back to its docked width on its own, and widening it again
  // finds it expanded. (Ultrawide is far above the dock threshold, so the dock check only
  // names the rule; the overlay never offers the toggle either way.)
  const hasExpandRoom = useMedia(RAIL_EXPAND_QUERY)
  const canExpandRailHere = !isRailOverlayWidth && hasExpandRoom
  // What the rail shows right now: the choice, but only where it fits. Esc restores only
  // an expanded rail, so it keys on this and not on the choice.
  const railIsExpanded = railExpanded && canExpandRailHere
  // A width change keeps the rail card mounted on its ask, so it has nothing to guard
  // against: an unsent note is exactly as typed at either width. The rail card's note guard
  // is for the row switch alone, which really would replace the ask (a railNavGuardRef here
  // made a width change prompt "Discard note and continue", and wipe the note on confirm).
  const toggleRailExpanded = useCallback(() => setRailExpanded((v) => !v), [])
  // Esc on an expanded rail, with no dialog open (the listener bails on those, and on a key
  // a dialog already took): it restores the width, out right.
  const restoreRailWidth = useCallback(() => {
    if (!railIsExpanded) return false
    toggleRailExpanded()
    return true
  }, [railIsExpanded, toggleRailExpanded])
  const closeFeed = useCallback(() => {
    setFeedOpen(false)
    if (railDocked) saveFeedClosed(true)
  }, [railDocked])
  const unpinInboxRail = useCallback(() => {
    // The overlay control is hidden; never let it (or any other path) write the docked pin pref.
    if (isRailOverlayWidth) return
    saveFeedPinned(false)
    setFeedOpen(false)
    saveFeedClosed(true)
  }, [isRailOverlayWidth])
  // Every open/close entry point (⌘I, "d", Feed button, palette) goes through here so an explicit
  // close of the docked rail is remembered and wins over the ultra default on the next load.
  // The under-1600 overlay is transient and never writes the persisted Feed prefs: the guard is the
  // viewport width, because the overlay is only open *after* this toggle, not while it closes.
  const toggleFeed = useCallback(() => {
    if (!isRailOverlayWidth) saveFeedClosed(feedOpen)
    setFeedOpen(!feedOpen)
  }, [feedOpen, isRailOverlayWidth])
  // Derive conditional low-quota alerts for the rail's Feed pane. Only active
  // primary/overflow lanes earn a Feed banner; idle providers stay in Fleet -> Usage.
  useEffect(() => {
    if (!feedOpen) return
    if (!usage) {
      void refreshUsage(false)
      return
    }
    setQuotaAlerts(buildFeedQuotaAlerts(usage))
  }, [feedOpen, usage, refreshUsage])
  const [overdue, setOverdue] = useState<TelemetryOverdueRoute[]>([])
  const triageCount = (board?.triage || []).filter((t) => t.triage_kind === 'blocked' || t.triage_kind === 'stalled').length
  const telemetry = useUiTelemetry({
    hash: routeHash(route),
    demo: !!queue?.demo,
    panes,
    badges: { home: needs.length, issues: triageCount },
    feedDocked: railDocked,
    wide: isWide,
    ultra: isUltra,
    tiles: panes.maximized ? 1 : panes.layout.visible,
  })
  const [turnSeen, setTurnSeen] = useState<TurnSeenMap>(() => loadTurnSeenMap())

  // Overdue nudges follow the server's daily rollup; re-check after each flush window.
  useEffect(() => {
    setOverdue(telemetry.status?.overdue ?? [])
  }, [telemetry.status])
  useEffect(() => {
    if (telemetry.status?.enabled !== true) return
    let cancelled = false
    const tick = () => void getTelemetryStatus().then((s) => !cancelled && setOverdue(s.overdue)).catch(() => {})
    const id = window.setInterval(tick, 5 * 60_000)
    return () => {
      cancelled = true
      window.clearInterval(id)
    }
  }, [telemetry.status?.enabled])

  const activeVisibleTargets = useMemo(() => {
    const set = new Set<string>()
    if (!onSessionRoute) return set
    if (isPhone) {
      const name = panes.panes[panes.activePane].targetName
      if (name) set.add(name)
      return set
    }
    if (panes.maximized) {
      const name = panes.panes[panes.maximized].targetName
      if (name) set.add(name)
      return set
    }
    for (const slot of panes.slots) if (slot.targetName && panes.onScreenSlot(panes.slots.indexOf(slot))) set.add(slot.targetName)
    return set
  }, [route.name, isPhone, panes.activePane, panes.maximized, panes.slots, panes.onScreenSlot])

  const selectedTargets = useMemo(() => {
    const set = new Set<string>()
    if (onSessionRoute) {
      for (const slot of panes.slots) if (slot.targetName && panes.onScreenSlot(panes.slots.indexOf(slot))) set.add(slot.targetName)
    }
    return set
  }, [route.name, panes.slots, panes.onScreenSlot])

  /**
   * Every open from outside the canvas (sidebar, Home, Fleet, Feed, palette,
   * notifications) is one reducer action: focus the session when it is already
   * open, else open it in the active column (the first empty one when there is
   * one). Explicit placement belongs to the per-column header dropdown only.
   */
  const openSession = useCallback(
    (
      name: string,
      _side?: PaneSide,
      label?: string,
      url?: string | null,
      opts?: { preserveReturnOrigin?: boolean },
    ) => {
      let resolvedLabel = label
      let resolvedUrl = url
      if (name.startsWith('worker:') && !resolvedUrl) {
        const found = model.findWorker(name)
        if (found?.worker) {
          resolvedLabel = resolvedLabel || model.workerLabel(found.worker)
          resolvedUrl = found.worker.session_url
        }
      }
      if (!opts?.preserveReturnOrigin) {
        setSessionReturnOrigin(null)
      }
      panes.open(name, resolvedUrl, resolvedLabel)
      navigate({ name: 'session' })
      setSheetOpen(false)
    },
    [panes, navigate, model],
  )

  const captureReturnOrigin = useCallback(() => {
    const cur = routeRef.current
    if (cur.name === 'session') return null
    const cleanRoute: Route = cur.name === 'home' ? { name: 'home' } : cur
    const scrollHost =
      cur.name === 'home'
        ? document.querySelector<HTMLElement>('.am-home-scroll')
        : document.querySelector<HTMLElement>('.am-needs__list') || document.querySelector<HTMLElement>('.am-view')
    const scrollY = scrollHost?.scrollTop ?? 0
    const label = cur.name === 'home' ? 'Home' : cur.name === 'needs' ? 'Needs you' : cur.name === 'issues' ? 'Issues' : 'Back'
    return { route: cleanRoute, scrollY, label }
  }, [])

  const returnFromSession = useCallback(() => {
    const origin = sessionReturnOrigin
    setSessionReturnOrigin(null)
    if (!origin) {
      navigate({ name: 'home' })
      return
    }
    navigate(origin.route)
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const scrollHost =
          origin.route.name === 'home'
            ? document.querySelector<HTMLElement>('.am-home-scroll')
            : document.querySelector<HTMLElement>('.am-needs__list') || document.querySelector<HTMLElement>('.am-view')
        if (scrollHost) scrollHost.scrollTop = origin.scrollY
      })
    })
  }, [sessionReturnOrigin, navigate])

  const openDiscussion = useCallback(
    (opts: {
      role: 'agy' | 'lead'
      repo: string
      leadName?: string
      chips: ComposerContextItem[]
      addOnly?: boolean
      initialPrompt?: string
    }) => {
      const resolved = resolveScopeChatTarget({
        role: opts.role,
        repo: opts.repo,
        leadName: opts.leadName,
        products: scopes?.products,
        targets,
        leads: board?.leads,
        fallbackAgyTarget: sidebarConfig.fallback_agy_target,
      })
      if (!resolved) {
        showToast(`No ${opts.role} session available for ${opts.repo || 'workspace'}.`)
        return
      }
      const trimmedPrompt = opts.initialPrompt?.trim() || ''
      if (trimmedPrompt) {
        const autoId = `auto-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
        setPendingAutoSubmitByTarget((prev) => ({
          ...prev,
          [resolved.targetName]: {
            id: autoId,
            text: trimmedPrompt,
            chips: dedupeContextChips(opts.chips),
          },
        }))
      } else if (opts.chips.length > 0) {
        setComposerItemsByTarget((prev) => ({
          ...prev,
          [resolved.targetName]: dedupeContextChips([...(prev[resolved.targetName] || []), ...opts.chips]),
        }))
      }
      if (opts.addOnly) {
        showToast(`Added to ${resolved.displayLabel}`, {
          action: {
            label: 'Open Sessions →',
            onClick: () => {
              const origin = captureReturnOrigin()
              if (origin) setSessionReturnOrigin(origin)
              setComposerFocusTarget(resolved.targetName)
              setComposerFocusTick((n) => n + 1)
              openSession(resolved.targetName, 'left', undefined, undefined, { preserveReturnOrigin: Boolean(origin) })
            },
          },
        })
        return
      }
      const origin = captureReturnOrigin()
      if (origin) setSessionReturnOrigin(origin)
      setComposerFocusTarget(resolved.targetName)
      setComposerFocusTick((n) => n + 1)
      openSession(resolved.targetName, 'left', undefined, undefined, { preserveReturnOrigin: Boolean(origin) })
    },
    [scopes?.products, targets, board?.leads, showToast, captureReturnOrigin, openSession, sidebarConfig.fallback_agy_target],
  )

  const draftInComposer = useCallback(
    (req: DraftComposerRequest) => {
      const resolved = resolveScopeChatTarget({
        role: req.role,
        repo: req.repo,
        leadName: req.leadName,
        products: scopes?.products,
        targets,
        leads: board?.leads,
        fallbackAgyTarget: sidebarConfig.fallback_agy_target,
      })
      if (!resolved) {
        navigator.clipboard?.writeText(req.text).catch(() => {})
        showToast(`No ${req.role} session available for ${req.repo || 'workspace'} — copied draft to clipboard.`)
        return
      }
      const draftId = `draft-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
      setPendingDraftByTarget((prev) => ({
        ...prev,
        [resolved.targetName]: {
          id: draftId,
          text: req.text,
          label: req.label,
        },
      }))
      const origin = captureReturnOrigin()
      if (origin) setSessionReturnOrigin(origin)
      setComposerFocusTarget(resolved.targetName)
      setComposerFocusTick((n) => n + 1)
      openSession(resolved.targetName, 'left', undefined, undefined, { preserveReturnOrigin: Boolean(origin) })
    },
    [scopes?.products, targets, board?.leads, showToast, captureReturnOrigin, openSession, sidebarConfig.fallback_agy_target],
  )

  /**
   * Pick, from the artifact carousel: draft a short reference into the composer of the
   * session that owns the artifact, and open that session so the founder sees it. It is
   * a draft and nothing more: the same queue `draftInComposer` uses and the one
   * `onSendAnnotations` shares, never a send. When no live session owns the artifact
   * nothing is drafted, and the carousel says so.
   */
  const queueArtifactDraft = useCallback(
    (manifest: ArtifactManifest, text: string, label: string): boolean => {
      const targetName = pickDraftTarget(manifest, targets)
      if (!targetName) return false
      // A draft the founder queued from this artifact is a review of it. The rule is the
      // pure model's (lib/artifactCarousel.ts): it is true exactly when a target resolved,
      // which is the line above, so nothing is ever marked without a queued draft.
      if (draftReviewsArtifact(manifest, targets)) markArtifactReviewed(manifest.id)
      // A phone's full-screen pane cannot show the composer it just filled: it keeps this
      // mark to say the draft is waiting (components/artifacts/ArtifactSidePane).
      setDraftQueuedForArtifactId(manifest.id)
      const draftId = `draft-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
      setPendingDraftByTarget((prev) => ({
        ...prev,
        [targetName]: {
          id: draftId,
          text,
          label,
        },
      }))
      const origin = captureReturnOrigin()
      if (origin) setSessionReturnOrigin(origin)
      setComposerFocusTarget(targetName)
      setComposerFocusTick((n) => n + 1)
      openSession(targetName, 'left', undefined, undefined, { preserveReturnOrigin: Boolean(origin) })
      return true
    },
    [targets, captureReturnOrigin, openSession, markArtifactReviewed],
  )

  const pickArtifact = useCallback(
    (manifest: ArtifactManifest, fileName: string | null): boolean =>
      queueArtifactDraft(manifest, pickDraftText(manifest, fileName), `Picked artifact: ${manifest.title}`),
    [queueArtifactDraft],
  )

  /**
   * Queue a draft into a specific live session's composer and open that session so
   * the founder sees it. The same `pendingDraftByTarget` queue as `queueArtifactDraft`,
   * never a send. When the named session is not live, nothing is drafted and it
   * returns false.
   */
  const queueSessionDraft = useCallback(
    (targetName: string, text: string, label: string): boolean => {
      if (!targets.some((target) => target.target_name === targetName)) return false
      const draftId = `draft-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
      setPendingDraftByTarget((prev) => ({
        ...prev,
        [targetName]: {
          id: draftId,
          text,
          label,
        },
      }))
      const origin = captureReturnOrigin()
      if (origin) setSessionReturnOrigin(origin)
      setComposerFocusTarget(targetName)
      setComposerFocusTick((n) => n + 1)
      openSession(targetName, 'left', undefined, undefined, { preserveReturnOrigin: Boolean(origin) })
      return true
    },
    [targets, captureReturnOrigin, openSession],
  )

  /**
   * Send-to-draft, for guided review comments: serialize the annotation payload as
   * the canonical Markdown feedback block and queue it into the named owning
   * session's composer. It never sends. A payload that fails validation drafts
   * nothing.
   */
  const onSendReviewDraft = useCallback(
    (session: string, payload: AnnotationPayload, title: string): boolean => {
      let text: string
      try {
        text = serializeAnnotationsDraft(payload, title)
      } catch {
        return false
      }
      return queueSessionDraft(session, text, `Annotation feedback: ${title}`)
    },
    [queueSessionDraft],
  )

  /**
   * Send-to-draft, for artifact annotations: serialize the payload as a Markdown
   * feedback block and queue it into the owning session's composer through the same
   * `pendingDraftByTarget` queue as the carousel Pick; it never sends. A payload for
   * another artifact, or one that fails validation, drafts nothing.
   */
  const onSendAnnotations = useCallback(
    (manifest: ArtifactManifest, payload: AnnotationPayload): boolean => {
      if (!payload || payload.artifact_id !== manifest.id) return false
      let text: string
      try {
        text = serializeAnnotationsDraft(payload, manifest.title)
      } catch {
        return false
      }
      return queueArtifactDraft(manifest, text, `Annotation feedback: ${manifest.title}`)
    },
    [queueArtifactDraft],
  )

  /**
   * Export changes, for the editable `.diagram.json` viewer: serialize the edited
   * diagram as a canonical Markdown draft and queue it into the owning session's
   * composer through the same `pendingDraftByTarget` queue as annotations. Never
   * sends. An invalid diagram drafts nothing.
   */
  const onSendDiagramDraft = useCallback(
    (manifest: ArtifactManifest, diagram: DiagramJson): boolean => {
      let text: string
      try {
        text = serializeDiagramDraft(diagram, manifest.title)
      } catch {
        return false
      }
      return queueArtifactDraft(manifest, text, `Diagram changes: ${manifest.title}`)
    },
    [queueArtifactDraft],
  )

  /**
   * Send errors to draft, for an HTML artifact whose frame reported runtime
   * errors, console.error, rejections or CSP violations: serialize them into a
   * Markdown block that says it is untrusted frame output, and queue it into the
   * owning session's composer through the same `pendingDraftByTarget` queue as
   * annotations. Never sends. The errors are re-validated on the way in, so a
   * report that never crossed the channel drafts nothing.
   */
  const onSendArtifactErrors = useCallback(
    (manifest: ArtifactManifest, fileName: string, errors: readonly ArtifactError[]): boolean => {
      let text: string
      try {
        text = buildArtifactErrorReport({ title: manifest.title, fileName, errors })
      } catch {
        return false
      }
      return queueArtifactDraft(manifest, text, `Artifact errors: ${manifest.title}`)
    },
    [queueArtifactDraft],
  )

  /**
   * Send a draft from an HTML artifact's frame (`window.amaryl.sendDraft`):
   * serialize the validated text-only payload into a Markdown block labelled as
   * untrusted frame output and queue it into the owning session's composer
   * through the same `pendingDraftByTarget` queue as errors and annotations.
   * Never sends. An invalid payload drafts nothing.
   */
  const onSendArtifactDraft = useCallback(
    (manifest: ArtifactManifest, fileName: string, draft: ArtifactDraft): boolean => {
      let text: string
      try {
        text = buildArtifactDraftReport({ title: manifest.title, fileName, draft })
      } catch {
        return false
      }
      return queueArtifactDraft(manifest, text, `Artifact draft: ${manifest.title}`)
    },
    [queueArtifactDraft],
  )

  // A soft alert's "Discuss with <repo> · agy": the alert's repo session, the alert as the chip.
  const discussAlertAgy = useCallback(
    (al: SoftAlert) => {
      const repo = resolveRepoShortNameForItem({
        repo: al.repo,
        beadId: al.bead,
        products: scopes?.products,
        leads: board?.leads,
      })
      openDiscussion({
        role: 'agy',
        repo,
        chips: [blockerToContextChip(al, repo)],
      })
    },
    [scopes?.products, board?.leads, openDiscussion],
  )

  const discussDecisionAgy = useCallback(
    (item: QueueItem) => {
      const repo = resolveRepoShortNameForItem({
        repo: item.repo,
        lead: item.lead || item.owner,
        beadId: item.blocked_work?.[0]?.id || item.id,
        products: scopes?.products,
        leads: board?.leads,
      })
      openDiscussion({
        role: 'agy',
        repo,
        leadName: item.lead || item.owner,
        chips: [decisionToContextChip(item, repo)],
      })
    },
    [scopes?.products, board?.leads, openDiscussion],
  )
  const discussBlockerAgy = useCallback(
    (al: SoftAlert) => {
      const repo = resolveRepoShortNameForItem({
        repo: al.repo,
        beadId: al.bead,
        products: scopes?.products,
        leads: board?.leads,
      })
      openDiscussion({
        role: 'agy',
        repo,
        chips: [blockerToContextChip(al, repo)],
      })
    },
    [scopes?.products, board?.leads, openDiscussion],
  )
  const dismissFeedItems = useCallback(
    (ids: string[]) => {
      if (ids.length === 0) return
      const prev = new Set(dismissedFeed)
      const next = new Set(dismissedFeed)
      for (const id of ids) next.add(id)
      setDismissedFeed(next)
      saveStringSet(DISMISSED_FEED_KEY, next)
      showToast(`Dismissed ${ids.length} feed ${ids.length === 1 ? 'item' : 'items'}`, () => {
        setDismissedFeed(prev)
        saveStringSet(DISMISSED_FEED_KEY, prev)
      })
    },
    [dismissedFeed, showToast],
  )

  const composerBridge = useMemo<ComposerContextBridge>(
    () => ({
      itemsByTarget: composerItemsByTarget,
      pendingAutoSubmitByTarget,
      pendingDraftByTarget,
      focusTick: composerFocusTick,
      focusTarget: composerFocusTarget,
      onRemoveItem: (targetName, key) => {
        setComposerItemsByTarget((prev) => {
          const nextList = (prev[targetName] || []).filter((item) => item.key !== key)
          if (nextList.length === 0) {
            const copy = { ...prev }
            delete copy[targetName]
            return copy
          }
          return { ...prev, [targetName]: nextList }
        })
      },
      onConsumeItems: (targetName, keys) => {
        const dropSet = new Set(keys)
        setComposerItemsByTarget((prev) => {
          const nextList = (prev[targetName] || []).filter((item) => !dropSet.has(item.key))
          if (nextList.length === 0) {
            const copy = { ...prev }
            delete copy[targetName]
            return copy
          }
          return { ...prev, [targetName]: nextList }
        })
      },
      onRestoreItems: (targetName, items) => {
        if (items.length === 0) return
        setComposerItemsByTarget((prev) => ({
          ...prev,
          [targetName]: dedupeContextChips([...items, ...(prev[targetName] || [])]),
        }))
      },
      onClaimAutoSubmit: (targetName, id) => {
        setPendingAutoSubmitByTarget((prev) => {
          if (prev[targetName]?.id !== id) return prev
          const copy = { ...prev }
          delete copy[targetName]
          return copy
        })
      },
      onClaimDraft: (targetName, id) => {
        setPendingDraftByTarget((prev) => {
          if (prev[targetName]?.id !== id) return prev
          const copy = { ...prev }
          delete copy[targetName]
          return copy
        })
      },
    }),
    [composerItemsByTarget, pendingAutoSubmitByTarget, pendingDraftByTarget, composerFocusTick, composerFocusTarget],
  )

  const openAsk = useCallback(
    (id: string, option?: number) => {
      const proceed = () => {
        navigate({ name: 'needs', id })
        setFeedback(null)
        if (typeof option === 'number') window.setTimeout(() => setSelectedOption(option), 0)
      }
      if (askNavGuardRef.current) askNavGuardRef.current(proceed)
      else proceed()
    },
    [navigate],
  )

  const resolveOwnerLead = useCallback(
    (targetName: string): string | undefined => {
      if (targetName.startsWith('worker:')) return model.workerLead(targetName)?.target_name
      return model.webPeer(targetName)?.target_name
    },
    [model],
  )

  const notifications = useSessionNotifications({
    needs,
    queueReady: queueHealth === 'complete' && queue?.queue_source_state === 'complete',
    targets,
    activeVisibleTargets,
    isHidden: isTabHidden,
    mutedLeads,
    snoozedAgy,
    settledAgy,
    turnSeen,
    resolveOwnerLead,
    onOpenSession: (t) => openSession(t),
    onOpenAsk: openAsk,
    onToast: (text, toastOpts) => showToast(text, toastOpts),
  })
  const webPush = useWebPush(showToast)
  sessionEventHandlerRef.current = notifications.handleSessionEvent
  unreadForPanesRef.current = notifications.unreadTargets

  // Unread published artifacts and their live arrival alert (hooks/useArtifactAlerts).
  // The seen mark and the arrival baseline are the hook's own; Done is read too, so the
  // reviewed set is handed in. The opener is read through a ref because `openSidePane`
  // is declared further down and an arrival lands asynchronously, never mid-render.
  const openArtifactByIdRef = useRef<(artifactId: string) => void>(() => {})
  const artifactAlerts = useArtifactAlerts({
    listing: artifacts,
    // Only a listing the server actually answered with diffs against the baseline.
    listingReady: artifactsLoaded,
    reviewed: reviewedArtifacts,
    isHidden: isTabHidden,
    prefs: { browserEnabled: notifications.browserEnabled, chimeEnabled: notifications.chimeEnabled },
    onArrival: (arrived: readonly ArrivedArtifact[], channel) => {
      if (channel === 'browser') {
        // One browser Notification per artifact: the system tray is not a single slot,
        // and each carries the click that opens its own artifact.
        for (const artifact of arrived) {
          const copy = artifactArrivalCopy(artifact.title)
          // The same guard the session cues use: only with the permission in hand.
          if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
            try {
              const n = new Notification(copy.title, { body: copy.body, tag: `amaryl:artifact:${artifact.id}` })
              n.onclick = () => {
                window.focus()
                openArtifactByIdRef.current(artifact.id)
                n.close()
              }
            } catch {
              /* ignore notification failure */
            }
          }
        }
        return
      }
      // The toast is a single slot, so a batch is said once, as a count. Raising one
      // toast per artifact would replace each with the next, and only the last would
      // ever be read. One arrival is named, and carries Open.
      const copy = artifactArrivalsCopy(arrived)
      if (!copy.toastText) return
      const [first] = arrived
      showToast(
        copy.toastText,
        copy.actionLabel && first ? { action: { label: copy.actionLabel, onClick: () => openArtifactByIdRef.current(first.id) } } : undefined,
      )
    },
  })
  const markArtifactSeen = artifactAlerts.markSeen
  // The artifact a route is showing is open: the viewer is displaying it, so the badge
  // clears for it. Read off the route rather than from a click, so every way of arriving
  // there counts (an Inbox row, a PR link, a pasted deep link). Both artifact routes
  // qualify, each through its own `artifactId`: the gallery's is the artifact its viewer
  // shows, and the review's is the stored review the guided viewer has loaded. The
  // decision is lib/artifactAlerts.ts's, in one place.
  const openRouteArtifact = route.name === 'artifacts' || route.name === 'review' ? route : null
  const openRouteArtifactIdNow = openRouteArtifact ? openRouteArtifactId(openRouteArtifact) : undefined
  useEffect(() => {
    if (openRouteArtifactIdNow) markArtifactSeen(openRouteArtifactIdNow)
  }, [openRouteArtifactIdNow, markArtifactSeen])

  const markTurnSeen = useCallback(
    (refOrTarget: TargetTurnRef | string) => {
      const ref =
        typeof refOrTarget === 'string'
          ? notifications.unseenTurnRefs.get(refOrTarget) ||
            (() => {
              const t = model.byName.get(refOrTarget)
              if (t) {
                const lastTurnId = resolveTargetTurnId(t)
                const sessionId = resolveSessionId({ targetName: t.target_name, sessionId: t.session_id })
                return lastTurnId ? { targetName: t.target_name, sessionId, lastTurnId } : undefined
              }
              const found = refOrTarget.startsWith('worker:') ? model.findWorker(refOrTarget) : undefined
              if (found?.worker) {
                const lastTurnId = resolveTargetTurnId(found.worker)
                const sessionId = resolveSessionId({ targetName: refOrTarget, sessionId: found.worker.session_id })
                return lastTurnId ? { targetName: refOrTarget, sessionId, lastTurnId } : undefined
              }
              return undefined
            })()
          : refOrTarget
      if (!ref) {
        if (typeof refOrTarget === 'string') notifications.acknowledgeTarget(refOrTarget)
        return
      }
      setTurnSeen((prev) => {
        const next = recordTurnSeen(prev, ref)
        if (next !== prev) saveTurnSeenMap(next)
        return next
      })
      notifications.acknowledgeTarget(ref.targetName)
    },
    [notifications.unseenTurnRefs, notifications.acknowledgeTarget, model],
  )

  const rail = useMemo(
    () =>
      buildSidebarRailModel({
        web: model.web,
        loneAgy: model.loneAgy,
        cfHarness: model.cfHarness,
        remotePoolGroups: model.remotePoolGroups,
        agyPeer: model.agyPeer,
        leadRow: model.leadRow,
        config: model.sidebar,
        unreadAgy: notifications.unreadAgy,
        unreadTargets: notifications.unreadTargets,
        unseenTargets: notifications.unseenTargets,
        settledAgy,
        snoozedAgy,
        selectedTargets,
      }),
    [
      model,
      notifications.unreadAgy,
      notifications.unreadTargets,
      notifications.unseenTargets,
      settledAgy,
      snoozedAgy,
      selectedTargets,
    ],
  )

  // Cmd+J: the same repo groups the sidebar draws, read as an attention order (needs-you before unread).
  const repoGroups = useMemo(
    () =>
      buildRepoGroups({
        web: model.web,
        loneAgy: model.loneAgy,
        cfHarness: model.cfHarness,
        remotePoolGroups: model.remotePoolGroups,
        agyPeer: model.agyPeer,
        leadRow: model.leadRow,
        config: model.sidebar,
        unreadAgy: notifications.unreadAgy,
        unreadTargets: notifications.unreadTargets,
      }),
    [model, notifications.unreadAgy, notifications.unreadTargets],
  )
  const jumpNextAttention = useCallback(() => {
    const current = panes.slots[panes.activeSlot]?.targetName || null
    const stop = nextAttentionStop(repoGroups, current)
    if (!stop) {
      showToast('Nothing needs you')
      return
    }
    if (stop.worker) {
      const found = model.findWorker(stop.targetName)
      openSession(stop.targetName, 'left', found ? model.workerLabel(found.worker) : undefined, found?.worker.session_url)
    } else openSession(stop.targetName, 'left')
  }, [repoGroups, panes.slots, panes.activeSlot, model, openSession, showToast])

  const totalAttentionCount = needs.length + notifications.unacknowledgedCount
  const hasUnreadFeed = notifications.unreadUnmutedAgy.size > 0 || notifications.unacknowledgedCount > 0

  useEffect(() => {
    document.title = totalAttentionCount > 0 ? `(${totalAttentionCount}) Amaryl` : 'Amaryl'
  }, [totalAttentionCount])

  const recentFeed = useMemo(
    () => buildSignalFeed(board, targets, notifications.unreadAgy, notifications.sessionAlerts),
    [board, targets, notifications.unreadAgy, notifications.sessionAlerts],
  )

  const onInboxRoute = route.name === 'home' || route.name === 'needs'
  // Each repo's lead sessions, read for their latest widget (Discussions & Artifacts rows).
  const inboxTails = useInboxTails(targets, onInboxRoute || railOpen)

  const homeInboxData = useMemo(
    () =>
      buildHomeInboxData({
        needs,
        waiting,
        sessions: inboxTails,
        artifacts,
        reviewedArtifacts,
        products: scopes?.products,
        feed: recentFeed,
        alerts,
        outcomes: board?.high_priority_outcomes,
      }),
    [needs, waiting, inboxTails, artifacts, reviewedArtifacts, scopes?.products, recentFeed, alerts, board?.high_priority_outcomes],
  )

  // The repo hues the sidebar already resolved, keyed by repo for the artifact rows' dots.
  const inboxRepoHues = useMemo(
    () => Object.fromEntries(repoGroups.map((g) => [g.repo, g.hue])),
    [repoGroups],
  )

  const inboxExplicitKey = inboxSelectedKey ?? (routeAskId ? askKey(routeAskId) : null)
  const inboxSelection = useMemo<HomeInboxSelection>(() => {
    if (route.name !== 'home' && route.name !== 'needs') return { kind: 'none', key: null, item: null }
    if (inboxExplicitKey) {
      const explicit = findHomeInboxSelection(homeInboxData, inboxExplicitKey)
      if (explicit.kind !== 'none') return explicit
    }
    if (isNarrow) return { kind: 'none', key: null, item: null }
    return findHomeInboxSelection(homeInboxData, defaultHomeInboxSelection(homeInboxData))
  }, [route.name, inboxExplicitKey, homeInboxData, isNarrow])

  // The rail owns its reading selection independently of the route: a gate deep link
  // wins, otherwise its own row choice, otherwise the same most-urgent default Home uses.
  const railExplicitKey = routeAskId ? askKey(routeAskId) : railSelectedKey
  const railSelection = useMemo<HomeInboxSelection>(() => {
    if (railExplicitKey) {
      const explicit = findHomeInboxSelection(homeInboxData, railExplicitKey)
      if (explicit.kind !== 'none') return explicit
    }
    return findHomeInboxSelection(homeInboxData, defaultHomeInboxSelection(homeInboxData))
  }, [railExplicitKey, homeInboxData])

  // The rail's gate is not the main view's, so the main fetch above does not cover it: left
  // alone the rail rendered a list row, without description or comments. Fetch the rail's
  // own detail, reusing the main one when both read the same gate. It only loads while the
  // rail is open, and only for a gate: a reading row (brief, artifact, update) has none.
  // The rail reads its revision, not the main view's: a comment on the rail's gate (a question
  // asked from the rail card, or the owner's reply) moves that row's revision, and the card
  // has to read the thread again. The main detail is reused only while it is that gate's and
  // as new as the row; past that the rail fetches for itself.
  const railGate = railOpen && railSelection.kind === 'gate' ? railSelection : null
  const railGateId = railGate ? railGate.item.id : null
  const railRevision = railGate ? cardRevision(railGate.item) : ''
  // The main view's detail may stand in for the rail's while it is the same gate's and as new
  // as the rail's row. The rows are compared, not the detail: a row's revision is the one
  // place a comment (a question from this card, the owner's reply) shows without a stamp.
  const mainDetailIsCurrent =
    Boolean(detail) &&
    railGateId !== null &&
    selectedItem !== null &&
    selectedItem.id === railGateId &&
    String(detail?.issue?.id || '') === railGateId &&
    cardRevision(selectedItem) === railRevision
  // A result (ok, error, or a refused stale write) is its gate's. Switching the rail to
  // another row drops it, as the main view does when it switches asks (openAsk): carried over,
  // a 409's banner would open the next gate already stale, and an "Answered" would read as
  // that gate's. Keyed on the gate ALONE: its revision moves on the gate's own question, and
  // the write's result must survive that push; a reading row (no gate) clears it too.
  useEffect(() => {
    setRailFeedback(null)
  }, [railGateId])
  useEffect(() => {
    if (!railGateId) {
      setRailDetail(null)
      return
    }
    if (mainDetailIsCurrent) {
      setRailDetail(detail)
      return
    }
    let cancelled = false
    getDetail(railGateId)
      .then((d) => !cancelled && setRailDetail(d))
      .catch(() => !cancelled && setRailDetail(null))
    return () => {
      cancelled = true
    }
  }, [railGateId, railRevision, detail, mainDetailIsCurrent])

  // A brief's drill-in lands on Issues scoped to one track (`#/issues?track=<repo>:<track_id>`).
  const issuesTrackScope = useMemo(
    () => (route.name === 'issues' ? trackScopeFor(route.track, scopes?.products) : null),
    [route.name, route.name === 'issues' ? route.track : undefined, scopes?.products],
  )

  const settleAgy = useCallback(
    (targetName: string) => {
      const prevSettled = new Set(settledAgy)
      const next = new Set(settledAgy)
      next.add(targetName)
      setSettledAgy(next)
      saveStringSet(AGY_SETTLED_KEY, next)
      markTurnSeen(targetName)
      showToast(`Settled ${targetLabel(targetName)}`, () => {
        setSettledAgy(prevSettled)
        saveStringSet(AGY_SETTLED_KEY, prevSettled)
      })
    },
    [settledAgy, markTurnSeen, showToast],
  )

  const unsettleAgy = useCallback((targetName: string) => {
    setSettledAgy((prev) => {
      const next = new Set(prev)
      next.delete(targetName)
      saveStringSet(AGY_SETTLED_KEY, next)
      return next
    })
    setSnoozedAgy((prev) => {
      if (!(targetName in prev)) return prev
      const next = { ...prev }
      delete next[targetName]
      try {
        window.localStorage.setItem(AGY_SNOOZED_KEY, JSON.stringify(next))
      } catch {
        /* ignore */
      }
      return next
    })
  }, [])

  const snoozeAgy = useCallback(
    (targetName: string, minutes: number) => {
      const prevMap = { ...snoozedAgy }
      const until = Date.now() + minutes * 60_000
      const next = { ...snoozedAgy, [targetName]: until }
      setSnoozedAgy(next)
      try {
        window.localStorage.setItem(AGY_SNOOZED_KEY, JSON.stringify(next))
      } catch {
        /* ignore */
      }
      markTurnSeen(targetName)
      showToast(`Snoozed ${targetLabel(targetName)} for ${minutes >= 60 ? `${minutes / 60}h` : `${minutes}m`}`, () => {
        setSnoozedAgy(prevMap)
        try {
          window.localStorage.setItem(AGY_SNOOZED_KEY, JSON.stringify(prevMap))
        } catch {
          /* ignore */
        }
      })
    },
    [snoozedAgy, markTurnSeen, showToast],
  )

  const toggleMuteLead = useCallback(
    (targetName: string) => {
      setMutedLeads((prev) => {
        const next = new Set(prev)
        const willMute = !next.has(targetName)
        if (willMute) next.add(targetName)
        else next.delete(targetName)
        saveStringSet(MUTED_LEADS_KEY, next)
        showToast(willMute ? `Muted alerts for ${targetLabel(targetName)}` : `Unmuted ${targetLabel(targetName)}`)
        return next
      })
    },
    [showToast],
  )

  // Native macOS/iOS PWA Dock badge for pending founder decisions + session attention
  useEffect(() => {
    const nav = navigator as Navigator & {
      setAppBadge?: (count?: number) => Promise<void>
      clearAppBadge?: () => Promise<void>
    }
    if (!nav.setAppBadge || !nav.clearAppBadge) return
    const count = totalAttentionCount
    if (count > 0) void nav.setAppBadge(count).catch(() => {})
    else void nav.clearAppBadge().catch(() => {})
  }, [totalAttentionCount])

  /** Cmd+. : toggle the agy buddy beside the lead, through the slot reducer. */
  const toggleAgy = useCallback(() => {
    const right = panes.panes.right
    const rightIsAgy = isAgy(model.byName.get(right.targetName))
    if (panes.paneCount === 2 && rightIsAgy) {
      panes.closeRight()
      navigate({ name: 'session' })
      return
    }
    // The lead on screen and its two surfaces: the OpenCode conversation and the paired agy buddy.
    const leftName = panes.panes.left.targetName
    const leftTarget = leftName.startsWith('worker:') ? model.workerLead(leftName) : model.byName.get(leftName)
    const web = leftTarget && isAgy(leftTarget) ? model.webPeer(leftTarget.target_name) : leftTarget
    const agyPeer = leftTarget ? (isAgy(leftTarget) ? leftTarget : model.agyPeer(leftTarget.target_name)) : undefined
    const pair = web && agyPeer ? { web, agy: agyPeer } : null
    if (pair) {
      // Left is a web lead (or its worker): show it with its agy buddy in slot 1.
      panes.place(1, pair.agy.target_name)
      panes.place(0, pair.web.target_name)
      if (!panes.quad && panes.paneCount === 1) panes.setLayoutChoice('2x1')
      navigate({ name: 'session' })
      return
    }
    if (leftTarget && isAgy(leftTarget)) {
      const web = model.webPeer(leftName)
      if (web) {
        panes.place(1, leftName)
        panes.place(0, web.target_name)
        if (!panes.quad && panes.paneCount === 1) panes.setLayoutChoice('2x1')
        navigate({ name: 'session' })
        return
      }
    }
    const owner = leftName.startsWith('worker:') ? model.workerLead(leftName)?.target_name || leftName : leftName
    const peer = model.agyPeer(owner) || model.agy[0]
    if (peer) panes.place(1, peer.target_name)
    else showToast('No agy pane is paired with this lead.')
    navigate({ name: 'session' })
  }, [panes, model, navigate, showToast])

  // ---- actions ----
  const copyId = useCallback(
    (id: string) => {
      navigator.clipboard?.writeText(id).catch(() => {})
      showToast(`Copied ${id}`)
    },
    [showToast],
  )

  const copyReviewPrompt = useCallback(
    (id: string, title?: string) => {
      const prompt = `Review ${id}${title ? ` (${title})` : ''}: run \`bdx show ${id} && bdx comments ${id}\`, inspect the worktree/diff, and post a compact PEER_REVIEW verdict.`
      navigator.clipboard?.writeText(prompt).catch(() => {})
      showToast(`Copied a review prompt for ${id}`)
    },
    [showToast],
  )

  const sync = useCallback(async () => {
    if (syncing) return
    setSyncing(true)
    try {
      await triggerRefresh()
      await loadAll()
      if (routeNameRef.current === 'fleet') {
        if (routeTabRef.current === 'usage') await refreshUsage(true)
        else if (routeTabRef.current === 'evals') await refreshEvals(evalsWindowRef.current, true)
        else if (routeTabRef.current === 'speed') await refreshSpeed(speedWindowRef.current, true)
        else await refreshFleet(true)
      }
      showToast('Synced')
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Sync failed')
    } finally {
      setSyncing(false)
    }
  }, [syncing, loadAll, refreshFleet, refreshUsage, refreshEvals, showToast])

  const handleGlobalRefresh = useCallback(
    async (shiftKey = false) => {
      if (refreshingInFlightRef.current) return
      refreshingInFlightRef.current = true
      setGlobalRefreshing(true)
      try {
        if (shiftKey) {
          await performFullReload()
          return
        }

        const health = await getHealth().catch(() => null)
        if (health?.sidebar) setHealthSidebar(normalizeSidebarConfig(health.sidebar))
        if (health?.build && !bootBuildRef.current) {
          bootBuildRef.current = resolveBootBuildId(getClientBuildId(), health.build)
        }

        if (
          shouldReloadOnRefresh({
            shiftKey,
            bootBuildId: bootBuildRef.current,
            healthBuild: health?.build,
            staleBuild,
          })
        ) {
          await performFullReload()
          return
        }

        const tasks: Array<Promise<unknown>> = [
          triggerRefresh()
            .catch(() => {})
            .then(async () => {
              const [, alertsRes] = await Promise.allSettled([
                loadAll({ prefetchedHealth: health }),
                fetchAlerts(),
              ])
              if (alertsRes.status === 'fulfilled') {
                setQueue((prev) => (prev ? { ...prev, alerts: alertsRes.value } : prev))
              }
            }),
          refreshUsage(true),
          refreshScopes(true),
          getAgyAccounts(false)
            .then((a) => setAgyAccounts(a))
            .catch(() => {}),
          getAgySessions().catch(() => {}),
          refreshSessions(),
        ]

        if (selectedItem?.id && routeNameRef.current === 'needs') {
          tasks.push(
            getDetail(selectedItem.id)
              .then((d) => setDetail(d))
              .catch(() => {}),
          )
        }

        if (routeNameRef.current === 'fleet') {
          if (routeTabRef.current === 'evals') tasks.push(refreshEvals(evalsWindowRef.current, true))
          else if (routeTabRef.current === 'speed') tasks.push(refreshSpeed(speedWindowRef.current, true))
          else if (routeTabRef.current !== 'usage') tasks.push(refreshFleet(true))
        }

        if (routeNameRef.current === 'artifacts') tasks.push(refreshArtifacts())

        if (routeNameRef.current === 'session') {
          for (const refreshPane of activeRefreshersRef.current) {
            tasks.push(refreshPane().catch(() => {}))
          }
        }

        await Promise.allSettled(tasks)
      } finally {
        refreshingInFlightRef.current = false
        setGlobalRefreshing(false)
      }
    },
    [
      staleBuild,
      loadAll,
      refreshUsage,
      refreshScopes,
      refreshSessions,
      refreshFleet,
      refreshEvals,
      refreshArtifacts,
      selectedItem?.id,
    ],
  )

  const focusRex = useCallback(
    (target: string) => {
      void focusSession(target)
        .then(({ data, status }) =>
          showToast(String(data.message || data.detail || (status < 400 ? 'Opened in Rex.' : 'Could not open Rex.'))),
        )
        .catch(() => showToast('Rex is unavailable. Try again.'))
    },
    [showToast],
  )

  const review = useCallback(
    (target: string) => {
      const lead = model.leadRow(target)
      setReviewTarget({ target, label: targetLabel(target), state: model.byName.get(target)?.state || 'unknown', bead: lead?.current?.id ?? '' })
    },
    [model],
  )

  const answer = useCallback(
    async (
      id: string,
      body: string,
      opts?: { expectedUpdatedAt?: string; force?: boolean; onFailure?: (message: string) => void },
      surface: 'main' | 'rail' = 'main',
    ): Promise<boolean> => {
      const cleanBody = body.trim()
      if (!cleanBody) return false
      // A caller that shows its own status (the review verdict) hears why a write did not
      // happen. The toast and the Needs-you feedback stay as they are for every caller.
      const onFailure = opts?.onFailure
      const writeOpts = { expectedUpdatedAt: opts?.expectedUpdatedAt, force: opts?.force }
      // The rail's card sends in place: its state is its own and it never moves the route.
      const onMain = surface === 'main'
      const wasOnAskRoute = onMain && route.name === 'needs' && route.id === id
      const setSending = onMain ? setSubmitting : setRailSubmitting
      const setResult = onMain ? setFeedback : setRailFeedback
      setSending(true)
      setResult(null)
      // Optimistically remove from Needs you immediately for snappy feedback; rollback on error.
      // Selection advances to the next actionable ask in the order the list had before the
      // write, and only because the answered ask left the live list. A rejected write restores
      // it and returns to the card (see the 409 / error branches below).
      const previousOrder = actionableNeeds(needs).map((i) => i.id)
      const remaining = needs.filter((i) => i.id !== id)
      const nextId = nextIdAfterAnswer(previousOrder, remaining, id)
      setPendingAnswered((prev) => ({ ...prev, [id]: { body: cleanBody, at: new Date().toISOString() } }))
      if (wasOnAskRoute) {
        if (nextId) navigate({ name: 'needs', id: nextId })
        else navigate({ name: 'needs' })
      }
      showToast('Saving decision…')
      try {
        const { status, data } = await submitAnswer(id, cleanBody, 'a', '', writeOpts)
        if (status === 409) {
          if (data.stale_revision) {
            setPendingAnswered((prev) => {
              const next = { ...prev }
              delete next[id]
              return next
            })
            if (wasOnAskRoute) {
              navigate({ name: 'needs', id })
            }
            const msg = String(data.message || 'This ask changed since you opened it.')
            setResult({
              kind: 'conflict',
              conflictKind: 'stale_revision',
              currentUpdatedAt: typeof data.current_updated_at === 'string' ? data.current_updated_at : undefined,
              text: msg,
            })
            showToast(msg)
            onFailure?.(msg)
            return false
          }
          // First-answer-wins rejection keeps the ask live for this founder: restore the row
          // and stay on its card, the same as a stale-revision conflict.
          setPendingAnswered((prev) => {
            const next = { ...prev }
            delete next[id]
            return next
          })
          if (wasOnAskRoute) navigate({ name: 'needs', id })
          setResult({
            kind: 'conflict',
            conflictKind: 'already_answered',
            text: String(data.message || 'Already answered (first answer wins).'),
          })
          showToast(String(data.message || 'Already answered.'))
          onFailure?.(String(data.message || 'Already answered.'))
          return false
        } else if (status >= 400 || data.ok === false) {
          setPendingAnswered((prev) => {
            const next = { ...prev }
            delete next[id]
            return next
          })
          if (wasOnAskRoute) navigate({ name: 'needs', id })
          const msg = String(data.detail || data.message || `Write failed (${status})`)
          setResult({ kind: 'error', text: msg })
          showToast(msg)
          onFailure?.(msg)
          return false
        } else {
          const delivery = (data.delivery as { message?: string } | undefined)?.message
          // Keyed to the gate: the route already moved to the next ask (above), and the
          // result must show on the card of the gate that was answered, never the next one.
          const outcome = parseAnswerOutcome(data.outcome)
          if (outcome) setAnswerOutcome({ issueId: id, outcome })
          setResult({
            kind: 'ok',
            issueId: id,
            outcome,
            text: String(data.message || `Answered ${id}.`),
            delivery,
          })
          // The board stays on the card it advanced to: the founder is never pulled back to
          // the answered gate. The toast says what became of the work, and the strip stays
          // keyed to the answered gate's id, so it shows whenever that card is in view (the
          // last card, where nothing was advanced to) or is opened later in Answered.
          if (outcome) showToast(outcomeToast(outcome))
          else showToast(delivery ? `Decision saved · ${delivery}` : 'Decision saved')
          // SSE queue_changed already delivers the updated queue; refresh board quietly in background.
          void getBoard().then((b) => {
            setBoard(b)
            setWork({ lanes: b.lanes || [], as_of: b.as_of })
          }).catch(() => {})
          void refreshScopes(true)
          return true
        }
      } catch (err) {
        setPendingAnswered((prev) => {
          const next = { ...prev }
          delete next[id]
          return next
        })
        if (wasOnAskRoute) navigate({ name: 'needs', id })
        const msg = err instanceof Error ? err.message : String(err)
        setResult({ kind: 'error', text: msg })
        showToast(msg)
        onFailure?.(msg)
        return false
      } finally {
        setSending(false)
      }
    },
    [needs, route, navigate, showToast, refreshScopes],
  )

  /**
   * Send-to-draft, for an ungated review verdict: queue the exact verdict text into the
   * named owning session's composer through the same `queueSessionDraft` the comments
   * use. It never sends.
   */
  const onSendReviewVerdict = useCallback(
    (session: string, draft: VerdictDraft): boolean => queueSessionDraft(session, draft.body, draft.label),
    [queueSessionDraft],
  )

  /**
   * Resolve a linked Red Zone gate with a review approval. This is the existing passkey
   * decision flow and nothing else: `answer` signs the verdict body with the founder's
   * passkey before anything is posted, so the gate can only be resolved by that passkey.
   * It resolves `{ posted: true }` once the answer is posted. A refused write resolves
   * `{ posted: false, reason }` so the review can show why nothing was sent; a cancelled
   * passkey resolves `{ posted: false }` with no reason, since the founder chose that.
   */
  const onResolveReviewGate = useCallback(
    async (gate: string, draft: VerdictDraft): Promise<GateResolution> => {
      if (draft.kind !== 'approve') return { posted: false, reason: 'This is not an approval.' }
      let reason: string | null = null
      const posted = await answer(gate, draft.body, { force: false, onFailure: (message) => void (reason = message) }, 'main')
      return { posted, reason }
    },
    [answer],
  )

  // "Need more information": a non-consuming reply. The gate stays in Needs you,
  // so nothing is removed optimistically; the next queue poll carries the new
  // revision (updated_at#comment_count) and the owner thread.
  const question = useCallback(
    async (
      id: string,
      body: string,
      opts?: { expectedUpdatedAt?: string; force?: boolean },
      surface: 'main' | 'rail' = 'main',
    ): Promise<boolean> => {
      const cleanBody = body.trim()
      if (!cleanBody) return false
      // A question sends from the card that asked it, and never moves the route.
      const onMain = surface === 'main'
      const setSending = onMain ? setSubmitting : setRailSubmitting
      const setResult = onMain ? setFeedback : setRailFeedback
      setSending(true)
      try {
        const { status, data } = await askQuestion(id, cleanBody, opts)
        if (status === 409 && data.stale_revision) {
          const msg = String(data.message || 'This ask changed since you opened it.')
          setResult({
            kind: 'conflict',
            conflictKind: 'stale_revision',
            currentUpdatedAt: typeof data.current_updated_at === 'string' ? data.current_updated_at : undefined,
            text: msg,
          })
          showToast(msg)
          return false
        }
        if (status >= 400 || data.ok === false) {
          const msg = String(data.detail || data.message || `Question not sent (${status})`)
          setResult({ kind: 'error', text: msg })
          showToast(msg)
          return false
        }
        const delivery = (data.delivery as { message?: string } | undefined)?.message
        setResult({ kind: 'ok', text: String(data.message || `Question sent on ${id}.`), delivery })
        showToast(delivery ? `Question sent · ${delivery}` : 'Question sent')
        return true
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        setResult({ kind: 'error', text: msg })
        showToast(msg)
        return false
      } finally {
        setSending(false)
      }
    },
    [showToast],
  )


  const handleResolveAlert = useCallback(
    async (key: string): Promise<boolean> => {
      const cleanKey = key.trim()
      if (!cleanKey) return false
      inFlightAlertResolvesRef.current.add(cleanKey)
      setOptimisticResolvedAlerts((prev) => applyOptimisticResolve(prev, cleanKey))
      try {
        const res = await resolveAlert(cleanKey)
        if (res.alerts) {
          setQueue((prev) => (prev ? { ...prev, alerts: res.alerts } : prev))
        }
        showToast('Resolved blocker alert')
        void refreshScopes(true)
        return true
      } catch (err) {
        setOptimisticResolvedAlerts((prev) => rollbackOptimisticResolve(prev, cleanKey))
        showToast(err instanceof Error ? err.message : 'Failed to resolve alert')
        return false
      } finally {
        inFlightAlertResolvesRef.current.delete(cleanKey)
      }
    },
    [showToast, refreshScopes],
  )

  // A choices-widget pick is an ordinary user message to the owning session,
  // never a gate answer: agy takes its target, OpenCode its session id.
  const handleWidgetChoice = useCallback<InboxWidgetChoiceHandler>(async (item, selection) => {
    const text = composeWidgetChoiceMessage(selection.option, selection.note)
    if (item.harness === 'opencode') {
      await sendOpenCodePrompt(item.sessionId, text)
    } else {
      await sendAgyPrompt(item.targetName, text)
    }
  }, [])

  // The same pick from the Right Rail Stage: bind to followedTarget and the slot holding it
  // (not the focused slot a press may have just moved to). An OpenCode session takes its own
  // slot's session id and server; when the id cannot be resolved the pick sends nothing
  // rather than falling back to agy.
  const handleStageWidgetChoice = useCallback<WidgetChoiceHandler>(
    async (selection) => {
      const dest = resolveStageWidgetChoice({
        followedTarget,
        slots: panes.slots,
        activeSlot: panes.activeSlot,
        targets,
      })
      if (!dest) return
      const text = composeWidgetChoiceMessage(selection.option, selection.note)
      if (dest.harness === 'opencode') {
        await sendOpenCodePrompt(dest.sessionId, text, dest.server ? { server: dest.server } : undefined)
      } else {
        await sendAgyPrompt(dest.targetName, text)
      }
    },
    [followedTarget, panes.slots, panes.activeSlot, targets],
  )

  // A chip in the focused transcript names one message's widgets: put that turn on the Stage
  // and bring the rail up on its tab (opening the rail if it was closed).
  const openStageWidgets = useCallback(
    (targetName: string, messageId: string) => {
      if (!targetName || !messageId) return
      setStageSelection({ target: targetName, kind: 'widgets', messageId })
      updateRailPane('stage')
      setFeedOpen(true)
    },
    [updateRailPane],
  )

  // A pick in the Stage's quick switcher (or a chip) pins one item for the target; the model
  // falls back to the default when the target changes or the item disappears.
  const selectStageOption = useCallback((option: StageOption) => {
    if (option.kind === 'artifact') {
      setStageSelection({ target: option.target, kind: 'artifact', artifactId: option.artifactId })
    } else {
      setStageSelection({ target: option.target, kind: 'widgets', messageId: option.messageId })
    }
  }, [])

  // A jump from the Stage's empty state focuses that open pane (and lands on the Sessions
  // route if the rail was opened over another view).
  const jumpToStage = useCallback(
    (jump: StageJump) => {
      if (!panes.slots[jump.slot]?.targetName) return
      panes.setActiveIndex(jump.slot)
      if (workspaceCanvas) return
      if (route.name !== 'session') navigate({ name: 'session' })
    },
    [panes, route.name, navigate, workspaceCanvas],
  )

  // The Stage artifact's jump to the full-screen viewer: reading it marks it seen, and an
  // overlay rail is dismissed so the viewer is not covered.
  const openStageArtifactFull = useCallback(
    (manifest: ArtifactManifest) => {
      markArtifactSeen(manifest.id)
      if (railOverlay) closeFeed()
      navigate({ name: 'artifacts', artifactId: manifest.id })
    },
    [markArtifactSeen, railOverlay, closeFeed, navigate],
  )

  const runBeadAction = useCallback(
    async (issueId: string, params: BeadActionParams): Promise<boolean> => {
      try {
        const { status, data } = await submitBeadAction(issueId, params)
        const ok = status < 400 && data.ok !== false
        const msg = String(
          data.message ||
            data.detail ||
            (ok
              ? formatBeadActionToast(params.action, issueId, {
                  priority: params.priority,
                  lead: params.lead,
                })
              : `Action failed (${status})`),
        )
        showToast(msg)
        if (ok) {
          void loadAll()
        }
        return ok
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err))
        return false
      }
    },
    [showToast, loadAll],
  )

  const openSearch = useCallback(() => setPaletteOpen(true), [])
  const openIntent = useCallback(() => setIntentOpen(true), [])

  // Track last focused element per workspace area for Cmd+F6 / Shift+F6 cycling
  useEffect(() => {
    const onFocusIn = (e: FocusEvent) => {
      const target = e.target as HTMLElement | null
      if (!target) return
      if (target.matches('[data-composer]')) {
        const kind = target.getAttribute('data-composer') || 'agy'
        lastAreaFocusRef.current.set(`composer:${kind}`, target)
        return
      }
      const areaEl = target.closest<HTMLElement>('[data-focus-area]')
      const area = areaEl?.dataset.focusArea
      if (area) lastAreaFocusRef.current.set(area, target)
    }
    document.addEventListener('focusin', onFocusIn)
    return () => document.removeEventListener('focusin', onFocusIn)
  }, [])

  const cycleFocusArea = useCallback((dir: 1 | -1) => {
    const candidates: Array<{ id: string; getEl: () => HTMLElement | null }> = []
    const isVisible = (el: HTMLElement | null): el is HTMLElement =>
      Boolean(el && !el.closest('[hidden]') && el.offsetParent !== null)
    const firstFocusable = (root: HTMLElement) =>
      root.querySelector<HTMLElement>('button:not(:disabled), textarea:not(:disabled), input:not(:disabled), select:not(:disabled), [tabindex="0"]')

    const sb = document.querySelector<HTMLElement>('[data-focus-area="sidebar"]')
    if (isVisible(sb)) candidates.push({ id: 'sidebar', getEl: () => sb })
    const left = document.querySelector<HTMLElement>('[data-focus-area="left"]')
    if (isVisible(left)) candidates.push({ id: 'left', getEl: () => left })
    const right = document.querySelector<HTMLElement>('[data-focus-area="right"]')
    if (isVisible(right)) candidates.push({ id: 'right', getEl: () => right })
    const visibleComposers = Array.from(document.querySelectorAll<HTMLElement>('[data-composer]')).filter(isVisible)
    for (const c of visibleComposers) {
      const kind = c.getAttribute('data-composer') || 'agy'
      candidates.push({ id: `composer:${kind}`, getEl: () => c })
    }
    if (candidates.length === 0) return

    const active = document.activeElement as HTMLElement | null
    const curId = active?.matches('[data-composer]')
      ? `composer:${active.getAttribute('data-composer') || 'agy'}`
      : active?.closest<HTMLElement>('[data-focus-area]')?.dataset.focusArea || ''
    const curIdx = candidates.findIndex((c) => c.id === curId)
    const nextIdx = curIdx < 0 ? 0 : (curIdx + dir + candidates.length) % candidates.length
    const pick = candidates[nextIdx]
    const root = pick.getEl()
    if (!root) return
    if (pick.id.startsWith('composer:')) {
      root.focus()
      return
    }
    const remembered = lastAreaFocusRef.current.get(pick.id)
    const target = remembered && root.contains(remembered) && isVisible(remembered) ? remembered : firstFocusable(root)
    target?.focus()
  }, [])

  // ---- keyboard ----
  /** True while focus is in a field, where browser/editor shortcuts must keep their meaning. */
  const inTextInput = (e: { target: EventTarget | null }): boolean => {
    const el = e.target as HTMLElement | null
    const tag = el?.tagName?.toLowerCase()
    return tag === 'input' || tag === 'textarea' || Boolean(el?.isContentEditable)
  }
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey
      const key = e.key.toLowerCase()
      if (mod && (key === 'k' || key === 'p') && !e.shiftKey) {
        e.preventDefault()
        setPaletteOpen((v) => !v)
        return
      }
      if (mod && e.key === ',' && !e.shiftKey && !e.altKey) {
        e.preventDefault()
        openSettings()
        return
      }
      if (document.querySelector('dialog[open]')) return
      if ((mod && e.key === 'F6') || (e.shiftKey && e.key === 'F6')) {
        e.preventDefault()
        cycleFocusArea(e.shiftKey ? -1 : 1)
        return
      }
      if (mod && key === 'z' && !e.shiftKey && toast?.undo) {
        if (!inTextInput(e)) {
          e.preventDefault()
          const fn = toast.undo
          setToast(null)
          fn()
          return
        }
      }
      if (mod && e.key === '\\' && !e.shiftKey) {
        e.preventDefault()
        setCollapsed((v) => !v)
        return
      }
      if (mod && key === 'i' && !e.shiftKey) {
        e.preventDefault()
        toggleFeed()
        return
      }
      if (mod && e.key === '.') {
        e.preventDefault()
        toggleAgy()
        return
      }
      if (mod && !e.shiftKey && key === 'j') {
        // Cmd+J: next session that needs you or has unread, wrapping. The live inbox's bare `j`
        // skip/next handler ignores modified keys, so this chord never moves the Needs selection.
        e.preventDefault()
        jumpNextAttention()
        return
      }
      // Slot model shortcuts: everything below is a reducer action.
      if (mod && !e.shiftKey && !e.altKey && /^Digit[1-4]$/.test(e.code) && onSessionRoute) {
        // Cmd+1..4: focus slot N. Browser tab switching only applies without a canvas.
        const slot = Number(e.code.slice(5)) - 1
        if (panes.onScreenSlot(slot)) {
          e.preventDefault()
          panes.setActiveIndex(slot)
        }
        return
      }
      if (mod && e.shiftKey && !e.altKey && /^Digit[1-4]$/.test(e.code) && onSessionRoute) {
        // Cmd+Shift+N: place the active session in slot N (a move, never a duplicate).
        const slot = Number(e.code.slice(5)) - 1
        const cur = panes.slots[panes.activeSlot]
        if (cur?.targetName && slot !== panes.activeSlot) {
          e.preventDefault()
          panes.place(slot, cur.targetName, cur.url, cur.label)
        }
        return
      }
      if (mod && e.shiftKey && e.key === '[' && onSessionRoute) {
        // Cmd+[: back. The toast's slot wins while the toast is live; else the active slot.
        const slot = panes.undo ? panes.undo.slot : panes.activeSlot
        e.preventDefault()
        panes.back(slot)
        return
      }
      if (mod && !e.shiftKey && key === 'w' && onSessionRoute && !e.altKey && !inTextInput(e)) {
        // Cmd+W: close the active slot (the browser keeps its own Cmd+W only if nothing is open).
        if (panes.slots[panes.activeSlot]?.targetName) {
          e.preventDefault()
          panes.close()
        }
        return
      }
      if (mod && e.shiftKey && key === 'm' && onSessionRoute) {
        e.preventDefault()
        panes.setMaximized(panes.maximized ? null : panes.activePane)
        return
      }
      if (e.key === 'Escape' && panes.maximized) {
        panes.setMaximized(null)
        return
      }
      // An expanded docked rail: Esc restores its width. This sits after the dialog bail
      // above, so an open dialog keeps Esc for itself; and the rail is restored only when
      // nothing already consumed the key. A dialog's own Esc handler (Radix) runs on the
      // document before this window listener and marks the event prevented, but by then
      // the dialog is gone and the bail above can no longer see it: without this check the
      // Esc that dismissed a dialog also restored the rail on the same keystroke. So the
      // note guard a row click opened takes the first Esc; the second is the rail's.
      if (e.key === 'Escape' && railDocked && !e.defaultPrevented && restoreRailWidth()) {
        e.preventDefault()
        return
      }
      if (e.key === 'Escape' && railOverlay) {
        e.preventDefault()
        closeFeed()
        return
      }
      // Configured workspace shortcuts (single combos such as Alt+7 or Cmd+Shift+K).
      const shortcutWorkspace = workspaceShortcutTarget(workspaceSnapshot, e, false)
      if (shortcutWorkspace && !inTextInput(e)) {
        e.preventDefault()
        navigate({ name: 'workspace', workspace: shortcutWorkspace.id })
        return
      }
      if (e.altKey && !mod && /^Digit[1-5]$/.test(e.code)) {
        const pick = rail.primaryLeads[Number(e.code.slice(5)) - 1]
        if (pick) {
          e.preventDefault()
          openSession(pick.defaultOpenTarget, 'left', pick.label)
        }
        return
      }
      const el = e.target as HTMLElement | null
      const tag = el?.tagName?.toLowerCase()
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || el?.isContentEditable || mod || e.altKey) return

      const go = (r: Route) => {
        e.preventDefault()
        if (askNavGuardRef.current) askNavGuardRef.current(() => navigate(r))
        else navigate(r)
      }
      if (gChordActiveRef.current) {
        const activeChord = gChordActiveRef.current
        gChordActiveRef.current = null
        if (gChordTimerRef.current) window.clearTimeout(gChordTimerRef.current)
        const chordWorkspace = workspaceShortcutTarget(workspaceSnapshot, e, activeChord)
        if (chordWorkspace) {
          go({ name: 'workspace', workspace: chordWorkspace.id })
          return
        }
        if (activeChord === 'g') {
          if (key === 'h') {
            go({ name: 'home' })
            return
          }
          if (key === 's') {
            go({ name: 'session' })
            return
          }
          if (key === 'f') {
            go({ name: 'fleet' })
            return
          }
          if (key === 'i') {
            go({ name: 'issues', filter: 'active' })
            return
          }
          if (key === 'g') {
            go({ name: 'strategy' })
            return
          }
        }
      }
      if (e.key === 'g' || hasWorkspaceChordPrefix(workspaceSnapshot, e.key)) {
        e.preventDefault()
        gChordActiveRef.current = e.key.toLowerCase()
        if (gChordTimerRef.current) window.clearTimeout(gChordTimerRef.current)
        gChordTimerRef.current = window.setTimeout(() => {
          gChordActiveRef.current = null
        }, 900)
        return
      }
      if (e.key === 'h' || e.key === 'b') go({ name: 'home' })
      else if (e.key === 'n') go(selectedItem ? { name: 'needs', id: selectedItem.id } : { name: 'needs' })
      else if (e.key === 'w') go({ name: 'issues', filter: 'active' })
      else if (e.key === 't') go({ name: 'issues', filter: 'triage' })
      else if (e.key === 'f') go({ name: 'fleet' })
      else if (e.key === 'a') go({ name: 'issues', filter: 'all' })
      else if (e.key === 's') go({ name: 'session' })
      else if (e.key === 'd') {
        e.preventDefault()
        toggleFeed()
      } else if (e.key === '/') {
        go({ name: 'issues', filter: 'all' })
        setFullFocusTick((n) => n + 1)
      } else if (e.key === 'i') {
        e.preventDefault()
        setIntentOpen(true)
      } else if (e.key === 'r') {
        e.preventDefault()
        void sync()
      } else if (e.key === '?') {
        e.preventDefault()
        setHelpOpen((v) => !v)
      } else if (route.name !== 'needs' && ['1', '2', '3', '4', '5'].includes(e.key)) {
        const pick = rail.primaryLeads[Number(e.key) - 1]
        if (pick) {
          e.preventDefault()
          openSession(pick.defaultOpenTarget, 'left', pick.label)
        }
      } else if (route.name === 'needs' && selectedItem) {
        if (e.key === 'c') {
          e.preventDefault()
          copyId(selectedItem.id)
        } else if (['1', '2', '3', '4'].includes(e.key) && selectedItem.needs_you) {
          e.preventDefault()
          setSelectedOption(Number(e.key) - 1)
        } else if ((e.key === 'p' || e.key === 'z') && selectedItem.needs_you) {
          e.preventDefault()
          const openParkDefer = () => setParkDefer({ kind: e.key === 'p' ? 'park' : 'defer', item: selectedItem })
          if (askNavGuardRef.current) askNavGuardRef.current(openParkDefer)
          else openParkDefer()
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [panes, rail.primaryLeads, route.name, selectedItem, navigate, openSession, toggleAgy, sync, copyId, cycleFocusArea, toast, jumpNextAttention, closeFeed, railOverlay, railDocked, restoreRailWidth, openSettings, workspaceCanvas, onSessionRoute, workspaceSnapshot])

  // ---- palette ----
  // Native browser/PWA window actions: the OS owns placement (top/bottom, monitor),
  // Amaryl only opens the directly addressable workspace URL in a new window.
  const launchWorkspaceWindow = useCallback((workspace: string) => {
    if (!canOpenWindows) return
    if (openNamedWorkspaceWindow(workspace)) return
    showToast('Browser blocked the ' + (workspace === 'strategy' ? 'Strategy' : 'Execution') + ' window. Allow popups or switch here.', {
      action: { label: 'Open here', onClick: () => navigate({ name: 'workspace', workspace }) },
    })
  }, [canOpenWindows, showToast, navigate])
  const paletteItems = useMemo<PaletteItem[]>(() => {
    const items: PaletteItem[] = needs.map((i) => ({
      id: `ask:${i.id}`,
      group: 'Needs you',
      label: i.ask_headline || i.ask || i.title,
      sub: i.owner_label || i.id,
      keywords: i.id,
      icon: <span className="size-1.5 shrink-0 rounded-full bg-[var(--color-attn)]" />,
      run: () => openAsk(i.id),
    }))
    const viewRoutes: Array<{ id: string; label: string; shortcut?: string; icon: React.ReactNode; route: Route }> = [
      { id: 'view:home', label: 'Home', shortcut: 'G H', icon: <Home size={14} />, route: { name: 'home' } },
      { id: 'view:session', label: 'Sessions', shortcut: 'G S', icon: <MessagesSquare size={14} />, route: { name: 'session' } },
      { id: 'view:fleet', label: 'Fleet', shortcut: 'G F', icon: <Activity size={14} />, route: { name: 'fleet' } },
      { id: 'view:issues', label: 'Issues', shortcut: 'G I', icon: <Layers size={14} />, route: { name: 'issues', filter: 'active' } },
      { id: 'view:strategy', label: 'Strategy', shortcut: 'G G', icon: <Compass size={14} />, route: { name: 'strategy' } },
      { id: 'view:artifacts', label: 'Artifacts', icon: <Package size={14} />, route: { name: 'artifacts' } },
      { id: 'view:issues-focus', label: 'Issues · Focus', icon: <Sparkles size={14} />, route: { name: 'issues', filter: 'focus' } },
      { id: 'view:issues-triage', label: 'Issues · Triage', shortcut: 't', icon: <Layers size={14} />, route: { name: 'issues', filter: 'triage' } },
      { id: 'view:issues-all', label: 'Issues · All', shortcut: 'a', icon: <Layers size={14} />, route: { name: 'issues', filter: 'all' } },
      { id: 'view:needs', label: 'Needs you', shortcut: 'n', icon: <Inbox size={14} />, route: { name: 'needs' } },
    ]
    for (const v of viewRoutes) {
      items.push({ id: v.id, group: 'Go to', label: v.label, shortcut: v.shortcut, icon: v.icon, run: () => navigate(v.route) })
    }
    for (const ws of configuredWorkspaces) {
      if (ws.id === 'execution' || ws.id === 'strategy' || ws.kind === 'strategy') continue
      items.push({
        id: `workspace:${ws.id}`,
        group: 'Go to',
        label: `Workspace · ${ws.title || ws.id}`,
        sub: ws.id,
        shortcut: ws.shortcut ? formatWorkspaceShortcut(ws.shortcut) : undefined,
        keywords: `workspace ${ws.id} ${ws.title || ''}`,
        icon: <LayoutGrid size={14} />,
        run: () => navigate({ name: 'workspace', workspace: ws.id }),
      })
    }
    if (canOpenWindows) {
      items.push({
        id: 'window:execution',
        group: 'Actions',
        label: 'Open Execution window',
        keywords: 'workspace multi window new tab execution',
        icon: <Columns2 size={14} />,
        run: () => launchWorkspaceWindow('execution'),
      })
      items.push({
        id: 'window:strategy',
        group: 'Actions',
        label: 'Open Strategy window',
        keywords: 'workspace multi window new tab strategy',
        icon: <Compass size={14} />,
        run: () => launchWorkspaceWindow('strategy'),
      })
    }
    items.push({
      id: 'view:fleet-usage',
      group: 'Go to',
      label: 'Fleet · Usage & Quotas',
      keywords: 'quotas colab cloudflare sailbox logins ram',
      icon: <Activity size={14} />,
      run: () => navigate({ name: 'fleet', tab: 'usage' }),
    })
    items.push({
      id: 'view:fleet-evals',
      group: 'Go to',
      label: 'Fleet · Model Evals',
      keywords: 'evals models tps ttft quality canary worker lead',
      icon: <Activity size={14} />,
      run: () => navigate({ name: 'fleet', tab: 'evals' }),
    })
    // Attention-rank Sessions: unread agy -> working leads/agy -> idle leads -> workers
    const sessionRows: Array<{ rank: number; item: PaletteItem }> = []
    model.web.forEach((t, idx) => {
      const vis = model.visual(t.target_name)
      const peer = model.agyPeer(t.target_name)
      const peerUnread = Boolean(peer && notifications.unreadAgy.has(peer.target_name))
      const working = isLive(t.state) || Boolean(peer && isLive(peer.state))
      sessionRows.push({
        rank: peerUnread ? 0 : working ? 1 : 3,
        item: {
          id: `s:${t.target_name}`,
          group: 'Sessions',
          label: targetLabel(t.target_name),
          sub: [t.session_title, peerUnread ? 'new agy reply' : isLive(t.state) ? t.state : ''].filter(Boolean).join(' · '),
          shortcut: idx < 5 ? String(idx + 1) : undefined,
          icon: (
            <span className="oc-glyph" data-tone={vis.tone}>
              {vis.glyph}
            </span>
          ),
          splittable: true,
          run: (side) => openSession(t.target_name, side),
        },
      })
      for (const w of visibleWorkers(t)) {
        sessionRows.push({
          rank: w.active ? 2 : 5,
          item: {
            id: `s:${workerKey(w)}`,
            group: 'Sessions',
            label: model.workerLabel(w),
            sub: `${targetLabel(t.target_name)} worker${w.active ? ' · running' : ''}`,
            keywords: w.bead,
            icon: <span className={`oc-dot ${w.active ? 'oc-dot--live' : 'oc-dot--muted'}`} />,
            splittable: true,
            run: (side) => openSession(workerKey(w), side, model.workerLabel(w), w.session_url),
          },
        })
      }
    })
    for (const t of model.agy) {
      const unread = notifications.unreadAgy.has(t.target_name)
      const working = t.state === 'working'
      sessionRows.push({
        rank: unread ? 0 : working ? 1 : 4,
        item: {
          id: `s:${t.target_name}`,
          group: 'Sessions',
          label: targetLabel(t.target_name),
          sub: unread ? 'new reply' : t.state,
          keywords: 'antigravity neon terminal',
          icon: <Terminal size={14} />,
          splittable: true,
          run: (side) => openSession(t.target_name, side),
        },
      })
    }
    sessionRows.sort((a, b) => a.rank - b.rank)
    for (const r of sessionRows) items.push(r.item)
    items.push(
      { id: 'act:feed', group: 'Actions', label: 'Toggle Feedbar', sub: 'Decisions & recently done', shortcut: '⌘I', keywords: 'feed notifications inbox activity', icon: <Inbox size={14} />, run: () => toggleFeed() },
      { id: 'act:agy-task', group: 'Actions', label: 'New Neon sub-task', sub: 'Native Antigravity ACP', keywords: 'agy antigravity neon subtask', icon: <Sparkles size={14} />, run: () => setAgyTaskOpen(true) },
      { id: 'act:intent', group: 'Actions', label: 'New intent', shortcut: 'i', icon: <SquarePen size={14} />, run: () => setIntentOpen(true) },
      { id: 'act:sync', group: 'Actions', label: 'Sync now', shortcut: 'r', icon: <RefreshCw size={14} />, run: () => void sync() },
      { id: 'act:pair', group: 'Actions', label: 'Start a workbench pair', icon: <Users size={14} />, run: () => setPairOpen(true) },
      { id: 'act:settings', group: 'Actions', label: 'Settings', shortcut: '⌘,', keywords: 'settings preferences appearance layout alerts auth system', icon: <Settings size={14} />, run: () => openSettings() },
      { id: 'act:help', group: 'Actions', label: 'Keyboard shortcuts', shortcut: '?', icon: <Plus size={14} className="rotate-45" />, run: () => setHelpOpen(true) },
    )
    for (const scheme of SCHEMES) {
      items.push({
        id: `theme:${scheme}`,
        group: 'Actions',
        label: `Theme: ${SCHEME_LABELS[scheme]}`,
        sub: appearance.scheme === scheme ? 'Current theme' : undefined,
        keywords: `theme appearance colour scheme ${scheme} ${SCHEME_LABELS[scheme]}`,
        icon: <PaletteIcon size={14} />,
        run: () => handleAppearanceChange({ scheme }),
      })
    }
    if (restartable)
      items.push({ id: 'act:restart-opencode', group: 'Actions', label: 'Restart OpenCode', sub: opencodeDown ? 'Not answering' : 'Stops running turns', keywords: 'reboot server', icon: <RotateCcw size={14} />, run: () => setRestartOpen(true) })

    // Pane actions for the active slot: the same rows the header overflow menu shows.
    const activeSlot = panes.slots[panes.activeSlot]
    if (activeSlot?.targetName) {
      const name = activeSlot.label || targetLabel(activeSlot.targetName)
      const target = model.byName.get(activeSlot.targetName)
      const peerName = target ? (isAgy(target) ? model.webPeer(target.target_name)?.target_name : model.agyPeer(target.target_name)?.target_name) : undefined
      const peers = peerName && peerName !== activeSlot.targetName ? [peerName] : []
      const sessionId = target?.session_id || activeSlot.targetName
      const pane: PaletteItem[] = []
      if (peers.length > 0) {
        pane.push({
          id: 'pane:open-peer',
          group: 'Actions',
          label: 'Open peer',
          sub: targetLabel(peers[0]),
          keywords: `pane ${name} split buddy`,
          icon: <Columns2 size={14} />,
          run: () => {
            const plan = panes.planPeer(panes.activeSlot, peers.map((n) => ({ sessionId: n, url: targetPaneUrl(model.byName.get(n)) })))
            if (plan.kind === 'focus') panes.setActiveIndex(plan.slot)
            else if (plan.kind === 'open') panes.place(plan.slot, plan.session.sessionId, plan.session.url)
          },
        })
      }
      if (isAgy(target)) {
        pane.push({
          id: 'pane:handoff',
          group: 'Actions',
          label: 'Handoff',
          sub: name,
          keywords: `pane ${name} neon summary`,
          icon: <Share2 size={14} />,
          run: () => setAgyTaskOpen(true),
        })
      }
      pane.push({
        id: 'pane:discuss',
        group: 'Actions',
        label: 'Discuss with agy',
        sub: name,
        keywords: `pane ${name} agy repo`,
        icon: <Sparkles size={14} />,
        run: () => {
          const repo = resolveRepoShortNameForItem({ repo: '', lead: activeSlot.targetName, products: scopes?.products, leads: board?.leads })
          openDiscussion({ role: 'agy', repo, leadName: activeSlot.targetName, chips: [] })
        },
      })
      pane.push({
        id: 'pane:move',
        group: 'Actions',
        label: 'Move to slot',
        sub: 'Next slot',
        keywords: `pane ${name} place`,
        icon: <LayoutGrid size={14} />,
        run: () => {
          const to = (panes.activeSlot + 1) % Math.max(2, panes.layout.visible)
          if (to !== panes.activeSlot) panes.place(to, activeSlot.targetName, activeSlot.url, activeSlot.label)
        },
      })
      pane.push({ id: 'pane:copy-id', group: 'Actions', label: 'Copy session ID', sub: sessionId, keywords: `pane ${name} clipboard`, icon: <Copy size={14} />, run: () => copyId(sessionId) })
      pane.push({ id: 'pane:close', group: 'Actions', label: 'Close', sub: name, keywords: `pane ${name} close slot`, icon: <X size={14} />, run: () => panes.close() })
      items.push(...pane)
    }
    return items
  }, [needs, model, notifications.unreadAgy, navigate, openAsk, openSession, sync, restartable, opencodeDown, panes, copyId, openDiscussion, scopes?.products, board?.leads, appearance.scheme, handleAppearanceChange, openSettings, configuredWorkspaces, canOpenWindows, launchWorkspaceWindow])

  // ---- render ----
  const loading = !board && !loadError
  const sidebarProps = {
    route,
    workspaces: configuredWorkspaces,
    alerts,
    onNavigate: (r: Route) => {
      setSessionReturnOrigin(null)
      navigate(r)
    },
    needsCount: needs.length,
    triageCount,
    overdue,
    model,
    rail,
    panes,
    available,
    opencodeDown,
    onRestartOpencode,
    live,
    asOf,
    syncing,
    version: board?.internals?.version,
    // Worker bead titles for the sidebar's Active Workers rows, and the open gates its hover cards name.
    board,
    gates: needs,
    workerPool,
    unreadAgy: notifications.unreadAgy,
    unreadTargets: notifications.unreadTargets,
    unseenTurnRefs: notifications.unseenTurnRefs,
    onMarkTurnSeen: markTurnSeen,
    settledAgy,
    snoozedAgy,
    mutedLeads,
    usage,
    usageRefreshing,
    onRefreshUsage: refreshUsage,
    onSettleAgy: settleAgy,
    onUnsettleAgy: unsettleAgy,
    onSnoozeAgy: snoozeAgy,
    onToggleMuteLead: toggleMuteLead,
    onOpenSession: openSession,
    onSearch: openSearch,
    onIntent: openIntent,
    onSync: () => void sync(),
    onHelp: () => {
      // On phone the sidebar is a sheet (z-60); close it so the dialog is topmost.
      setSheetOpen(false)
      setHelpOpen(true)
    },
    onSettings: openSettings,
    onDetail: setDetailId,
    onNudge: setNudgeLead,
    onReview: review,
    onPeek: setPeek,
    onNewAgyTask: () => {
      setSheetOpen(false)
      setHandoffDraft(null)
      setAgyTaskOpen(true)
    },
    onDeleteAgySession: (target: string) => {
      void deleteAgySession(target)
        .then(() => {
          showToast(`Removed ${targetLabel(target)}.`)
          refreshSessions()
        })
        .catch((e) => showToast(e instanceof Error ? e.message : 'Could not remove session'))
    },
  }

  const discussRepoLabelFor = (item: QueueItem | null) =>
    item
      ? resolveRepoShortNameForItem({
          repo: item.repo,
          lead: item.lead || item.owner,
          beadId: item.blocked_work?.[0]?.id || item.id,
          products: scopes?.products,
          leads: board?.leads,
        })
      : undefined

  // A reload brings back what the card compares against: the queue row's revision, in the
  // row's own shape (`updated_at#<comment_count>`, the card's live value). The detail carries
  // a bare `updated_at`, and handing that back after a 409 parked the card on a stamp that
  // never equals the live `…#N`: "Reload latest" closed the guard and the card read stale
  // again on the next render, so every reply after it went back to the guard. The row is the
  // only source; the detail's stamp stands in just for a row that is gone from the queue.
  const reloadRevision = (issueId: string, detRes: PromiseSettledResult<DetailResponse>, qRes: PromiseSettledResult<QueueResponse>) => {
    let updatedAt = ''
    let needsYou: boolean | undefined
    if (qRes.status === 'fulfilled') {
      setQueue(qRes.value)
      const row = (qRes.value.items || []).find((i) => i.id === issueId)
      if (row) {
        updatedAt = cardRevision(row)
        needsYou = Boolean(row.needs_you)
      }
    }
    if (!updatedAt && detRes.status === 'fulfilled') {
      updatedAt = typeof detRes.value.issue?.updated_at === 'string' ? detRes.value.issue.updated_at.trim() : ''
    }
    return { updatedAt, needsYou }
  }

  const reloadAsk = useCallback(async (issueId: string) => {
    const [detRes, qRes] = await Promise.allSettled([getDetail(issueId), getQueue()])
    if (detRes.status === 'fulfilled') setDetail(detRes.value)
    const fresh = reloadRevision(issueId, detRes, qRes)
    setFeedback(null)
    return fresh
  }, [])

  // The rail card's reload: the same fresh detail and queue row as reloadAsk, written to the
  // rail's own detail so the main card's is never replaced from the side.
  const reloadRailAsk = useCallback(async (issueId: string) => {
    const [detRes, qRes] = await Promise.allSettled([getDetail(issueId), getQueue()])
    if (detRes.status === 'fulfilled') setRailDetail(detRes.value)
    const fresh = reloadRevision(issueId, detRes, qRes)
    // The rail's own slot. Clearing the main card's left a refused (409) write parked in the
    // rail's: the card read as stale after its reload, and every next reply went to the guard.
    setRailFeedback(null)
    return fresh
  }, [])

  const reloadQueueItem = useCallback(async (issueId: string): Promise<QueueItem | null> => {
    try {
      const q = await getQueue()
      setQueue(q)
      return (q.items || []).find((i) => i.id === issueId) || null
    } catch {
      return null
    }
  }, [])

  const askListIds = useMemo(() => askList.map((i) => i.id), [askList])

  const detailLiveRevision = useMemo(
    () =>
      detailId
        ? extractBoardIssueRevision(board, detailId) ||
          extractQueueItemRevision(queue?.items, detailId)
        : null,
    [detailId, board, queue?.items],
  )

  // One decision card, two surfaces. Everything a card can change while the founder reads it
  // is owned by the surface it sits in: the main view keeps its option choice and unsent-note
  // guard, and the rail keeps its own, so two cards on one screen never share that state. The
  // rail only reads: its stepper and Back move the rail's selection, never the main route.
  // Open review, from an Inbox item or a PR link: the guided review viewer for that stored
  // review artifact. The gallery's own Open review takes the same route. Declared before
  // `renderAsk`, which runs below and closes over it.
  // The action is clicked inside something: the Bead detail (a PR link in its evidence
  // list) or the under-1600 overlay rail (an Inbox row). Both would otherwise stay open
  // over the review they led to, so the detail is closed as its own close does, and an
  // overlay rail is dismissed. A docked rail is the shell's own column and stays.
  const openReview = (artifactId: string) => {
    setDetailId(null)
    setDetailListIds([])
    if (railOverlay) closeFeed()
    // Opening a review is reading it: mark it seen here, and not only in the route
    // effect above, so the badge clears on the click itself. The effect still covers
    // a deep link, which never passes through here.
    markArtifactSeen(artifactId)
    navigate({ name: 'review', artifactId })
  }
  const renderAsk = (item: QueueItem | null, surface: 'main' | 'rail') => {
    const rail = surface === 'rail'
    const discussLabel = discussRepoLabelFor(item)
    const nextUpItem = item ? nextNeedsItem(needs, item.id) : null
    const nextUpPreview = item ? nextNeedsPreview(needs, item.id) : ''
    return (
      <AskView
        item={item}
        detail={rail ? railDetail : detail}
        askListIds={askListIds}
        nextUp={nextUpItem && nextUpPreview ? { id: nextUpItem.id, preview: nextUpPreview } : null}
        onSelectNext={rail ? (id) => setRailSelectedKey(askKey(id)) : (id) => openAsk(id)}
        authMode={queue?.auth_mode || 'webauthn'}
        optionalLinkTemplate={queue?.optional_link_template}
        discussRepoLabel={discussLabel}
        onDiscussAgy={discussDecisionAgy}
        submitting={rail ? railSubmitting : submitting}
        feedback={rail ? railFeedback : feedback}
        answerOutcome={answerOutcome}
        onSubmitAnswer={(id, body, opts) => answer(id, body, opts, surface)}
        onAskQuestion={(id, body, opts) => question(id, body, opts, surface)}
        onOpenPark={(item) => setParkDefer({ kind: 'park', item, surface })}
        onOpenDefer={(item) => setParkDefer({ kind: 'defer', item, surface })}
        onDismissAsk={setDismissItem}
        onOpenDetail={setDetailId}
        onSelectAsk={rail ? (id) => setRailSelectedKey(askKey(id)) : (id) => openAsk(id)}
        onReloadAsk={rail ? reloadRailAsk : reloadAsk}
        onBackToBoard={
          rail
            ? () => {
                // Back drops the rail's own choice and falls back to its default card, in
                // place. It navigates only off a gate deep link, which belongs to the main
                // view and gives way to anything the founder does in the rail (as onSelect does).
                setRailSelectedKey(null)
                if (routeAskId) navigate({ name: 'home' })
              }
            : () => navigate(isNarrow ? { name: 'needs' } : { name: 'home' })
        }
        onCopyId={copyId}
        onSendAgain={sendAgain}
        onMarkNotNeeded={markNotNeededFor}
        reviewLinks={reviewLinks}
        onOpenReview={openReview}
        selectedOptionIndex={rail ? railSelectedOption : selectedOption}
        onSelectOption={rail ? setRailSelectedOption : setSelectedOption}
        navGuardRef={rail ? railNavGuardRef : askNavGuardRef}
        refreshing={globalRefreshing}
        onRefresh={(shiftKey) => void handleGlobalRefresh(shiftKey)}
      />
    )
  }
  const askView = renderAsk(inboxSelection.kind === 'gate' ? inboxSelection.item : selectedItem, 'main')
  // The rail's card is the gate it reads, and nothing when it reads a row that is not a gate:
  // it used to get the main view's item there, mounting a second card for a gate the rail
  // was not even showing.
  const railAskView = railSelection.kind === 'gate' ? renderAsk(railSelection.item, 'rail') : null

  const demoBanner = shouldShowDemoBanner(queue?.demo, demoBannerDismissed) ? (
    <div
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2 text-xs text-muted-foreground"
      data-testid="demo-banner"
      role="status"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="rounded-sm border border-border bg-muted px-1.5 py-0.5 font-mono text-[10px] font-medium text-foreground">
          Synthetic demo
        </span>
        <span>
          Viewing sample data. Next: run <code className="font-mono text-foreground">bd init</code> in your repo, then{' '}
          <code className="font-mono text-foreground">amaryl init</code> &amp; <code className="font-mono text-foreground">amaryl up</code>.
        </span>
      </div>
      <div className="flex items-center gap-2">
        <button
          type="button"
          className="cursor-pointer rounded-sm border border-border bg-background px-2 py-0.5 text-[11px] text-foreground transition-colors hover:bg-accent"
          onClick={() => setHelpOpen(true)}
        >
          Shortcuts
        </button>
        <button
          type="button"
          className="cursor-pointer rounded-sm border-0 bg-transparent px-1.5 py-0.5 text-[11px] text-muted-foreground hover:text-foreground"
          aria-label="Dismiss demo banner"
          onClick={() => {
            setDemoBannerDismissed(true)
            saveDemoBannerDismissed(true)
          }}
        >
          Dismiss
        </button>
      </div>
    </div>
  ) : null

  // Home -> Sessions: remember Home so the toolbar's Back button returns to it.
  const openInboxSession = (targetName: string) => {
    const origin = captureReturnOrigin()
    if (origin) setSessionReturnOrigin(origin)
    openSession(targetName, 'left', undefined, undefined, { preserveReturnOrigin: Boolean(origin) })
  }
  /**
   * Open an artifact beside the session that owns it, from wherever it was asked for (an
   * Inbox row, the gallery). The owning session opens the way the Inbox opens one (its
   * return origin is kept, so Back comes back here). With no live session to own it the
   * pane opens on its own, beside whatever the founder is reading: a bare session route
   * would replace that with an empty canvas just to host the pane.
   */
  const openSidePane = (manifest: ArtifactManifest) => {
    const targetName = pickDraftTarget(manifest, targets)
    // Opening an artifact is reading it: the Artifacts badge clears for it at once.
    markArtifactSeen(manifest.id)
    setSidePaneArtifactId(manifest.id)
    // A fresh pane carries no draft banner: the mark belongs to a draft queued while it was open.
    setDraftQueuedForArtifactId(null)
    // Opening lands on the owning session when there is one; otherwise it stays on this route.
    sidePaneRouteRef.current = targetName ? 'session' : route.name
    if (targetName) openInboxSession(manifest.ownerTarget)
  }
  // The arrival alert's Open: the artifact by id, straight into the pane. An id the
  // listing no longer holds (removed in the meantime) opens nothing.
  openArtifactByIdRef.current = (artifactId: string) => {
    const manifest = artifacts.find((a) => a.id === artifactId)
    if (manifest) openSidePane(manifest)
  }
  const closeSidePane = () => {
    setSidePaneArtifactId(null)
    setDraftQueuedForArtifactId(null)
    sidePaneRouteRef.current = null
  }
  const renderSessionCanvas = (visible: boolean) => (
    <ComposerContext.Provider value={composerBridge}>
      <SessionCanvas
        model={model}
        panes={panes}
        available={available}
        opencodeDown={opencodeDown}
        onRestartOpencode={onRestartOpencode}
        visible={visible}
        workspace={workspaceId}
        isPhone={isPhone}
        singlePane={sidePaneSingleSession}
        widgetsPresentation={stageChipMode ? 'chip' : 'inline'}
        onOpenStageWidgets={openStageWidgets}
        onHome={() => navigate({ name: 'home' })}
        returnOrigin={sessionReturnOrigin ? { label: sessionReturnOrigin.label } : null}
        onReturnBack={returnFromSession}
        needsCount={needs.length}
        alertsCount={blockerAlertsCount}
        unreadFeed={hasUnreadFeed}
        unreadTargets={notifications.unreadTargets}
        unreadAgy={notifications.unreadAgy}
        onOpenSessions={() => setSheetOpen(true)}
        onOpenStrategyWindow={canOpenWindows ? () => launchWorkspaceWindow('strategy') : undefined}
        onToggleFeed={() => toggleFeed()}
        onNeeds={() => navigate({ name: 'needs' })}
        notificationsEnabled={notifications.browserEnabled}
        chimeEnabled={notifications.chimeEnabled}
        webPush={webPush}
        onToggleNotifications={() => void notifications.toggleBrowserNotifications()}
        onToggleChime={notifications.toggleChime}
        refreshing={globalRefreshing}
        onRefresh={(shiftKey) => void handleGlobalRefresh(shiftKey)}
        registerRefresher={registerPaneRefresher}
        onSearch={openSearch}
        onSettings={openSettings}
        onDiscuss={(targetName) => {
          const repo = resolveRepoShortNameForItem({ repo: '', lead: targetName, products: scopes?.products, leads: board?.leads })
          openDiscussion({ role: 'agy', repo, leadName: targetName, chips: [] })
        }}
        onCopyId={copyId}
        appearance={appearance}
        onAppearanceChange={handleAppearanceChange}
        onHandoff={(draft) => {
          setHandoffDraft(draft)
          setAgyTaskOpen(true)
        }}
      />
    </ComposerContext.Provider>
  )
  const renderStrategyPanel = (section: StrategySection, topicId?: string) => (
    <StrategyView
      section={section}
      topicId={topicId}
      onNavigate={(next) => navigate(workspaceRouteFor(route, next))}
    />
  )
  let view: React.ReactNode = null
  if (route.name === 'home' || route.name === 'needs')
    view = (
      <UnifiedInboxView
        data={homeInboxData}
        selected={inboxSelection}
        isNarrow={isNarrow}
        ask={askView}
        timeZone={board?.internals?.timezone}
        demoBanner={route.name === 'home' ? demoBanner : null}
        alertsCount={blockerAlertsCount}
        unreadFeed={hasUnreadFeed}
        webPush={webPush}
        onToggleFeed={() => toggleFeed()}
        refreshingBriefs={briefsRefreshing}
        briefRefreshErrors={briefRefreshErrors}
        repoHues={inboxRepoHues}
        leads={board?.leads}
        onSettings={openSettings}
        onSelect={(key) => {
          const parsed = parseSelectionKey(key)
          if (parsed.kind === 'ask' && parsed.key) {
            setInboxSelectedKey(null)
            openAsk(parsed.key.slice(4))
          } else if (parsed.kind === 'published' && parsed.key) {
            // A published artifact opens beside its owning session in the side pane, not
            // in the reading pane; the Inbox stays as it was, so the next click is where it was.
            const manifest = homeInboxData.artifacts.find((a): a is Extract<typeof a, { kind: 'published' }> => a.kind === 'published' && a.key === parsed.key)?.manifest
            if (manifest) openSidePane(manifest)
          } else setInboxSelectedKey(key)
        }}
        onDoneArtifact={markArtifactReviewed}
        onBack={() => {
          setInboxSelectedKey(null)
          if (routeAskId) navigate({ name: 'home' })
        }}
        onOpenSession={openInboxSession}
        onDetail={(issueId) => setDetailId(issueId)}
        onRefreshBrief={(repo) => void refreshBrief(repo)}
        onResolveAlert={handleResolveAlert}
        onDiscussAlertAgy={discussAlertAgy}
        onWidgetChoice={handleWidgetChoice}
        reviewLinks={reviewLinks}
        onOpenReview={openReview}
      />
    )
  else if (route.name === 'issues')
    view = (
      <IssuesView
        filter={route.filter || 'active'}
        onSelectFilter={(filter) => navigate({ name: 'issues', filter })}
        trackScope={issuesTrackScope}
        onClearTrackScope={() => navigate({ name: 'issues', filter: 'all' })}
        board={board}
        work={work}
        intents={queue?.intents || []}
        optionalLinkTemplate={queue?.optional_link_template}
        autoFocusSearch={fullFocusTick > 0}
        loading={loading}
        alertsCount={blockerAlertsCount}
        unreadFeed={hasUnreadFeed}
        onToggleFeed={() => toggleFeed()}
        onOpenDetail={openDetail}
        onOpenStrategy={(target) => navigate({ name: 'strategy', ...target })}
        onBeadAction={runBeadAction}
        refreshing={globalRefreshing}
        onRefresh={(shiftKey) => void handleGlobalRefresh(shiftKey)}
        webPush={webPush}
        onSettings={openSettings}
      />
    )
  else if (route.name === 'fleet')
    view = (
      <FleetView
        tab={route.tab || 'activity'}
        onSelectTab={(tab) => navigate({ name: 'fleet', tab })}
        data={fleet}
        loading={fleetLoading}
        refreshing={fleetRefreshing}
        error={fleetError}
        usage={usage}
        usageLoading={usageLoading}
        usageRefreshing={usageRefreshing}
        usageError={usageError}
        agyAccounts={agyAccounts}
        switchingAgyAccount={switchingAgyAccount}
        agySwitchError={agySwitchError}
        onSwitchAgyAccount={handleSwitchAgyAccount}
        evals={evals}
        evalsWindow={evalsWindow}
        evalsLoading={evalsLoading}
        evalsRefreshing={evalsRefreshing}
        evalsError={evalsError}
        onChangeEvalsWindow={handleChangeEvalsWindow}
        onRefreshEvals={(force) => void refreshEvals(evalsWindowRef.current, Boolean(force))}
        speed={speed}
        speedWindow={speedWindow}
        speedLoading={speedLoading}
        speedRefreshing={speedRefreshing}
        speedError={speedError}
        onChangeSpeedWindow={(next) => {
          setSpeedWindow(next)
          speedWindowRef.current = next
          void refreshSpeed(next)
        }}
        onRefreshSpeed={(force) => void refreshSpeed(speedWindowRef.current, Boolean(force))}
        leads={board?.leads}
        alertsCount={blockerAlertsCount}
        unreadFeed={hasUnreadFeed}
        onToggleFeed={() => toggleFeed()}
        onRefresh={() => void refreshFleet(true)}
        onRefreshUsage={() => void refreshUsage(true)}
        globalRefreshing={globalRefreshing}
        onGlobalRefresh={(shiftKey) => void handleGlobalRefresh(shiftKey)}
        onOpenDetail={setDetailId}
        onOpenSession={(t) => openSession(t)}
        onSettings={openSettings}
      />
    )
  else if (route.name === 'artifacts')
    view = (
      <ArtifactsView
        artifacts={artifacts}
        leads={board?.leads}
        repo={normalizeRepoFilter(route.repo)}
        selectedId={route.artifactId ?? null}
        loading={artifactsLoading}
        error={artifactsError}
        narrow={isPhone}
        onRepoChange={(repo) => navigate({ name: 'artifacts', ...(repo ? { repo } : {}), ...(route.artifactId ? { artifactId: route.artifactId } : {}) })}
        // Selecting an artifact in the gallery is opening it: the badge clears for it.
        onSelect={(id) => {
          if (id) markArtifactSeen(id)
          navigate({ name: 'artifacts', ...(route.repo ? { repo: route.repo } : {}), ...(id ? { artifactId: id } : {}) })
        }}
        onClose={() => navigate({ name: 'artifacts', ...(route.repo ? { repo: route.repo } : {}) })}
        onPick={pickArtifact}
        onSendAnnotations={onSendAnnotations}
        onSendDiagramDraft={onSendDiagramDraft}
        onSendArtifactErrors={onSendArtifactErrors}
        onSendArtifactDraft={onSendArtifactDraft}
        onOpenReview={(manifest) => openReview(manifest.id)}
      />
    )
  else if (route.name === 'review')
    view = (
      <ReviewView
        narrow={isPhone}
        artifactId={route.artifactId}
        onSendDraft={onSendReviewDraft}
        onSendVerdict={onSendReviewVerdict}
        onResolveGate={onResolveReviewGate}
      />
    )
  else if (isStrategyRoute(route))
    view = (
      <PairedStrategyView
        section={route.section}
        topicId={route.topicId}
        canOpenWindows={canOpenWindows}
        onNavigate={(next) => navigate(workspaceRouteFor(route, next))}
      />
    )
  else if (customWorkspace) {
    view = activeConfiguredWorkspace ? (
      <WorkspacePanels
        workspace={activeConfiguredWorkspace}
        groups={workspaceSnapshot?.groups || {}}
        topicId={route.topicId}
        renderSessions={() => renderSessionCanvas(true)}
        renderStrategy={renderStrategyPanel}
        onOpenRoute={(next) => navigate(next)}
      />
    ) : (
      <div
        data-testid="workspace-missing"
        className="flex h-full min-h-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground"
      >
        <p className="text-sm font-semibold text-foreground">
          {workspaceConfig.loading ? 'Loading workspace…' : `Workspace "${route.workspace}" is not configured.`}
        </p>
        {!workspaceConfig.loading && <p>Add a [workspaces.{route.workspace}] table in config.toml and save.</p>}
      </div>
    )
  }

  const phoneTopBar = isPhone && !mainCanvasRoute && !(route.name === 'needs' && routeAskId)

  return (
    <div
      className="oc-shell am-app flex h-full w-full min-h-0 min-w-0 overflow-hidden bg-background text-foreground"
      data-route={route.name}
      data-workspace={workspaceId}
    >
      {!isPhone && !strategyWindow && (
        <Sidebar variant="side" collapsed={collapsed} onToggleCollapsed={() => setCollapsed((v) => !v)} {...sidebarProps} />
      )}

      <main className="am-main relative flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        {phoneTopBar && (
          <header className="am-phonebar flex min-h-[calc(40px+env(safe-area-inset-top,0px))] shrink-0 items-center gap-2 border-b border-border bg-card pt-[env(safe-area-inset-top,0px)] pr-1.5 pb-0.5 pl-2 md:hidden">
            <button
              type="button"
              className="sb-brand__home mr-auto inline-flex cursor-pointer items-center gap-2 border-0 bg-transparent pl-1.5 text-foreground"
              onClick={() => navigate({ name: 'home' })}
            >
              <Emblem className="size-[18px] shrink-0 text-[var(--color-accent-ink)]" />
              <span className="text-sm font-bold tracking-tight text-foreground">Amaryl</span>
            </button>
            <span className="oc-dot" data-live={live} aria-label={live ? 'Live' : 'Reconnecting'} />
            <button
              type="button"
              className="inline-flex size-9 cursor-pointer items-center justify-center rounded-sm border-0 bg-transparent text-foreground transition-colors hover:bg-accent"
              aria-label="New intent"
              onClick={openIntent}
            >
              <Plus size={18} />
            </button>
            <ThemePicker
              appearance={appearance}
              onChange={handleAppearanceChange}
              className="size-9 md:size-6"
            />
            <PushNotificationBell webPush={webPush} variant="phone" />
            <button
              type="button"
              className="inline-flex size-9 cursor-pointer items-center justify-center rounded-sm border-0 bg-transparent text-foreground transition-colors hover:bg-accent"
              aria-label="Settings"
              data-testid="settings-open-header-phone"
              onClick={openSettings}
            >
              <Settings size={18} />
            </button>
            <RefreshButton variant="phone" refreshing={globalRefreshing} onRefresh={(shiftKey) => void handleGlobalRefresh(shiftKey)} />
          </header>
        )}
        {staleBuild && (
          <div className="flex shrink-0 items-center gap-3 border-b border-[var(--risk-border)] bg-[var(--risk-bg)] px-4 py-2 text-[11px] text-foreground" role="status">
            A newer Amaryl build is live. Reload to pick up the latest UI.
            <button
              type="button"
              className="cursor-pointer rounded-sm border-0 bg-transparent px-1 py-0.5 text-[11px] text-muted-foreground hover:text-foreground"
              onClick={() => window.location.reload()}
            >
              Reload now
            </button>
          </div>
        )}
        {workspaceSnapshot && workspaceConfigNeedsAttention(workspaceSnapshot) && (
          <WorkspaceConfigBanner
            snapshot={workspaceSnapshot}
            busy={workspaceConfig.busy}
            onReload={() => void handleWorkspaceReload()}
            onUndo={() => void handleWorkspaceUndo()}
          />
        )}
        {loadError && (
          <div className="flex shrink-0 items-center gap-3 border-b border-[var(--risk-border)] bg-[var(--risk-bg)] px-4 py-2 text-[11px] text-foreground" role="alert">
            {loadError === UNREACHABLE ? "Amaryl isn't answering. Retrying every few seconds…" : `Could not load: ${loadError}`}
            <button
              type="button"
              className="cursor-pointer rounded-sm border-0 bg-transparent px-1 py-0.5 text-[11px] text-muted-foreground hover:text-foreground"
              onClick={() => void loadAll()}
            >
              Retry now
            </button>
          </div>
        )}
        {queueHealth === 'unavailable' || (queueHealth === 'stale' && !queueBrieflyReconnecting) ? (
          <div className="flex shrink-0 items-center gap-3 border-b border-border bg-card px-4 py-2 text-[11px] text-muted-foreground" role="status">
            {queueHealth === 'stale' ? `Asks last checked at ${asOf}. Reconnecting…` : 'Beads is unreachable. Showing the last snapshot.'}
          </div>
        ) : null}
        {(isPhone || collapsed) && <AwayBanner snapshot={awaySnapshot} alerts={alerts} className="shrink-0" />}

        {/* The stage: whichever of the view or the session canvas is showing, and the
            manually opened Artifact pane beside it when one is open. A row, so the pane is a
            column of the workspace and the session beside it stays live. Its own width is
            what the pane is tiered and sized on (lib/feedDock.ts): the sidebar and the Inbox
            rail sit outside it. e2e gates reach Home's inbox through exactly this shape
            (`main.am-main > .am-stage > .am-view`), so it is a contract, not a detail. */}
        <div className="am-stage flex min-h-0 min-w-0 flex-1" ref={workspaceRef} data-artifact-pane={sidePaneManifest ? 'true' : undefined}>
          {/* On a phone the Artifact pane is the whole screen, so nothing else shows under
              it: the view and the session both stand down until the pane closes. */}
        <div className="am-view" hidden={mainCanvasRoute || sidePaneTakesOver}>
          {view}
        </div>
        {!customWorkspace && (
          <div className="am-canvas" hidden={!mainCanvasRoute || sidePaneTakesOver}>
            {renderSessionCanvas(mainCanvasRoute)}
          </div>
        )}

        {sidePaneManifest && (
          <ArtifactSidePane
            key={sidePaneManifest.id}
            content={{ kind: 'artifact', manifest: sidePaneManifest }}
            viewportWidth={workspaceWidth}
            choice={sidePaneChoice}
            onChoice={setSidePaneChoice}
            onClose={closeSidePane}
            onDone={() => {
              markArtifactReviewed(sidePaneManifest.id)
              closeSidePane()
            }}
            // On a phone the composer is off screen, so a queued draft is announced. Durable,
            // not read from the pending queue: the composer claims that at once.
            draftQueued={draftQueuedForArtifactId === sidePaneManifest.id}
            onOpenSession={() => {
              const targetName = pickDraftTarget(sidePaneManifest, targets)
              // Dismiss the full-screen sheet first: on a phone the pane covers the composer
              // Open session is taking the founder to.
              if (targetName) {
                closeSidePane()
                openInboxSession(targetName)
              }
            }}
            // A frame's draft and runtime errors go where the gallery's go: into the owning
            // session's composer as an unsent draft, through App's own validators.
            onArtifactDraft={(draft) => onSendArtifactDraft(sidePaneManifest, primaryArtifactFile(sidePaneManifest)?.name ?? '', draft)}
            onArtifactError={(error) => {
              const fileName = primaryArtifactFile(sidePaneManifest)?.name
              if (fileName) onSendArtifactErrors(sidePaneManifest, fileName, [error])
            }}
            onSendDiagramDraft={onSendDiagramDraft}
          />
        )}
        </div>

        {/* Phone: the bottom tab bar stays on every route, the session included, so the
            sidebar (the Sessions sheet) is always one tap away. */}
        {isPhone && (
          <TabBar
            route={route}
            workspaceKind={workspaceKind}
            needsCount={needs.length}
            triageCount={sidebarProps.triageCount}
            unreadSessionsCount={notifications.unreadSessionsCount}
            onNavigate={navigate}
            onSessions={() => {
              // Already reading a session: re-navigating to it would do nothing, so the tab opens
              // the full Sessions sheet over it instead.
              if (route.name === 'session') {
                setSheetOpen(true)
                return
              }
              if (workspaceCanvas) {
                setSheetOpen(true)
                return
              }
              if (panes.panes.left.targetName) navigate({ name: 'session' })
              else setSheetOpen(true)
            }}
          />
        )}
      </main>

      {railOpen && !strategyWindow && (
        <InboxRail
          overlay={railOverlay}
          tab={railPane}
          onTabChange={updateRailPane}
          stage={
            <StagePanel
              model={stageModel}
              paneLabel={`Slot ${panes.activeSlot + 1}`}
              sessionLabel={focusedLabel}
              options={stageOptionList}
              onSelectOption={selectStageOption}
              jumps={stageJumpList}
              onJump={jumpToStage}
              onWidgetChoice={handleStageWidgetChoice}
              onOpenArtifactFull={openStageArtifactFull}
              expanded={railIsExpanded}
              canExpand={canExpandRailHere}
              onToggleExpanded={toggleRailExpanded}
            />
          }
          stageLive={stageLive}
          onOpenArtifacts={() => navigate({ name: 'artifacts' })}
          artifactsCurrent={onArtifactsRoute}
          needsCount={needs.length}
          unreadArtifactsCount={artifactAlerts.unreadArtifactsCount}
          // The FeedDrawer is built only while its tab is showing. On the Inbox tab there is
          // nothing to mount: building it to return null still ran the component on every
          // render of the rail, which is every keystroke in a note.
          feed={
            tabShowsFeed ? (
              <FeedDrawer
                open
                pinned
                docked={railDocked}
                embedded
                passkey={passkey}
                needs={needs}
                alerts={alerts}
                waiting={waiting}
                holds={board?.review_holds ?? []}
                recent={recentFeed}
                quotaAlerts={quotaAlerts}
                products={scopes?.products}
                leads={board?.leads}
                notificationsEnabled={notifications.browserEnabled}
                chimeEnabled={notifications.chimeEnabled}
                onToggleNotifications={() => void notifications.toggleBrowserNotifications()}
                onToggleChime={notifications.toggleChime}
                onClose={closeFeed}
                onTogglePin={unpinInboxRail}
                onSubmitAnswer={answer}
                onResolveAlert={handleResolveAlert}
                onDiscussDecisionAgy={discussDecisionAgy}
                onDiscussAlertAgy={discussBlockerAgy}
                onDismissFeedItems={dismissFeedItems}
                onOpenAsk={openAsk}
                onOpenSession={(t) => openSession(t)}
                onOpenDetail={setDetailId}
              />
            ) : null
          }
          autoHide={feedAutoHide}
          prefs={railPrefs}
          expanded={railExpanded}
          expandable={canExpandRailHere}
          data={homeInboxData}
          selected={railSelection}
          ask={railAskView}
          timeZone={board?.internals?.timezone}
          refreshingBriefs={briefsRefreshing}
          briefRefreshErrors={briefRefreshErrors}
          repoHues={inboxRepoHues}
          leads={board?.leads}
          // The rail reads in place: every row kind, decisions included, opens in the pane
          // below the list without taking over the main view. (Home's list still navigates
          // to the decision page.) A gate deep link shown in the rail gives way to the
          // founder's own choice.
          // A row switch goes through the rail card's unsent-note guard, as its stepper and
          // Back do: a typed note must not be dropped by a click on another row. The card
          // registers the guard while a decision is mounted; any other row reads unguarded.
          onSelect={(key) => {
            const proceed = () => {
              // A published artifact opens in the main workspace's side pane, beside its
              // owning session; it is a file set, too wide for the rail's reading pane.
              if (parseSelectionKey(key).kind === 'published') {
                const manifest = homeInboxData.artifacts.find((a): a is Extract<typeof a, { kind: 'published' }> => a.kind === 'published' && a.key === key)?.manifest
                if (manifest) openSidePane(manifest)
                return
              }
              setRailSelectedKey(key)
              if (routeAskId) navigate({ name: 'home' })
            }
            if (railNavGuardRef.current) railNavGuardRef.current(proceed)
            else proceed()
          }}
          onDoneArtifact={markArtifactReviewed}
          onBack={() => {
            setRailSelectedKey(null)
            if (routeAskId) navigate({ name: 'home' })
          }}
          onOpenSession={openInboxSession}
          onDetail={(issueId) => setDetailId(issueId)}
          onRefreshBrief={(repo) => void refreshBrief(repo)}
          onResolveAlert={handleResolveAlert}
          onDiscussAlertAgy={discussAlertAgy}
          onWidgetChoice={handleWidgetChoice}
          reviewLinks={reviewLinks}
          onOpenReview={openReview}
          onPrefsChange={updateRailPrefs}
          onToggleExpanded={toggleRailExpanded}
          onClose={closeFeed}
          onTogglePin={unpinInboxRail}
        />
      )}
      {isPhone && sheetOpen && (
        <div
          className="am-sheet fixed inset-0 z-60 flex bg-sidebar pt-[env(safe-area-inset-top,0px)] pb-[env(safe-area-inset-bottom,0px)] md:hidden"
          role="dialog"
          aria-label="Sessions"
        >
          <Sidebar variant="sheet" onClose={() => setSheetOpen(false)} {...sidebarProps} />
        </div>
      )}

      <Palette
        open={paletteOpen}
        items={paletteItems}
        issues={board?.all_issues || []}
        artifacts={artifacts}
        currentTarget={onSessionRoute ? panes.panes[panes.activePane].targetName : undefined}
        onOpenIssue={setDetailId}
        // The Artifacts scope jumps to the gallery with that artifact open, the same place
        // the gallery's own row click lands; opening it marks it seen, like every other open.
        onOpenArtifact={(artifactId) => {
          markArtifactSeen(artifactId)
          navigate({ name: 'artifacts', artifactId })
        }}
        onClose={() => setPaletteOpen(false)}
      />
      <IntentDialog
        open={intentOpen}
        passkey={passkey}
        onClose={() => setIntentOpen(false)}
        onDone={(msg) => {
          setIntentOpen(false)
          showToast(msg)
          void getQueue().then(setQueue)
        }}
      />
      <RestartOpencodeDialog
        open={restartOpen}
        down={opencodeDown}
        working={model.web.filter((t) => isLive(t.state)).map((t) => targetLabel(t.target_name))}
        passkey={passkey}
        onClose={() => setRestartOpen(false)}
        onDone={(msg) => {
          showToast(msg)
          window.setTimeout(refreshSessions, 4000)
        }}
      />
      <NudgeDialog lead={nudgeLead} onClose={() => setNudgeLead(null)} onDone={showToast} />
      <ReviewDialog
        target={reviewTarget}
        passkey={passkey}
        onClose={() => setReviewTarget(null)}
        onDone={(msg) => {
          showToast(msg)
          void loadAll()
        }}
      />
      <ParkDeferDialog
        target={parkDefer}
        liveItem={parkDefer ? (queue?.items || []).find((i) => i.id === parkDefer.item.id) || null : null}
        onReloadItem={reloadQueueItem}
        passkey={passkey}
        onClose={() => setParkDefer(null)}
        onDone={(msg, ok) => {
          const result: Feedback = { kind: ok ? 'ok' : 'error', text: msg }
          if (parkDefer?.surface === 'rail') setRailFeedback(result)
          else setFeedback(result)
          if (ok) {
            showToast(msg)
            void loadAll()
          }
        }}
        onDefer={(item, reason, opts) => {
          const surface = parkDefer?.surface
          void scheduleTriageUndo(
            'defer',
            item.id,
            describePendingTriage('defer', item.id),
            async () => {
              try {
                const r = await submitParkOrDefer('defer', item.id, reason, opts)
                if (r.status === 409 && (r.data.stale_revision || r.data.conflict)) {
                  return {
                    ok: false,
                    text: String(r.data.message || 'Bead changed since you opened this dialog.'),
                  }
                }
                if (r.status >= 400 || r.data.ok === false) {
                  return { ok: false, text: String(r.data.detail || r.data.message || `Failed (${r.status})`) }
                }
                return { ok: true, text: `Deferred ${item.id}.` }
              } catch (e) {
                return { ok: false, text: e instanceof Error ? e.message : String(e) }
              }
            },
            (ok, text) => {
              const result: Feedback = { kind: ok ? 'ok' : 'error', text }
              if (surface === 'rail') setRailFeedback(result)
              else setFeedback(result)
            },
          )
        }}
      />
      <DismissDialog
        item={dismissItem}
        liveItem={dismissItem ? (queue?.items || []).find((i) => i.id === dismissItem.id) || null : null}
        onReloadItem={reloadQueueItem}
        passkey={passkey}
        onClose={() => setDismissItem(null)}
        onDone={(msg) => {
          showToast(msg)
          void loadAll()
        }}
      />
      <EnrollDialog open={enroll.open} initialToken={enroll.token} onClose={() => setEnroll({ open: false, token: '' })} onEnrolled={() => void getQueue().then(setQueue)} />
      <HelpDialog open={helpOpen} onClose={() => setHelpOpen(false)} />
      <SettingsDialog
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        appearance={appearance}
        onAppearanceChange={handleAppearanceChange}
        panes={panes}
        isPhone={isPhone}
        feedAutoHide={feedAutoHide}
        onFeedAutoHideChange={updateFeedAutoHide}
        passkey={passkey}
        passkeyEnrolled={Boolean(queue?.passkey_enrolled)}
        onEnroll={() => setEnroll((s) => ({ ...s, open: true }))}
        webPush={webPush}
        notificationsEnabled={notifications.browserEnabled}
        chimeEnabled={notifications.chimeEnabled}
        onToggleNotifications={() => void notifications.toggleBrowserNotifications()}
        onToggleChime={notifications.toggleChime}
        internals={board?.internals}
        demo={!!queue?.demo}
        authMode={queue?.auth_mode || 'webauthn'}
        telemetry={{ status: telemetry.status, onWiped: () => setOverdue([]) }}
      />
      <PanePeek target={peek} onClose={() => setPeek(null)} onRex={focusRex} />
      <NewAgyTaskDialog
        open={agyTaskOpen}
        initial={handoffDraft}
        onClose={() => {
          setAgyTaskOpen(false)
          setHandoffDraft(null)
        }}
        onCreated={(snap) => {
          setAgyTaskOpen(false)
          setHandoffDraft(null)
          refreshSessions()
          const acpUrl = `${AGY_ACP_PREFIX}${encodeURIComponent(snap.target_name)}`
          openSession(snap.target_name, 'left', snap.label, acpUrl)
          showToast(`Started ${snap.label}.`)
        }}
      />
      {pairOpen && <PairLauncher onClose={() => setPairOpen(false)} onStarted={showToast} />}
      <IssueDetailModal
        issueId={detailId}
        issueListIds={detailListIds}
        isOpenAsk={!!(detailId && needs.some((i) => i.id === detailId))}
        leads={board?.leads || []}
        liveRevision={detailLiveRevision}
        onClose={() => {
          setDetailId(null)
          setDetailListIds([])
        }}
        onOpenAsk={openAsk}
        onOpenIssue={setDetailId}
        onDraftInComposer={draftInComposer}
        onActionComplete={() => {
          void loadAll()
          void refreshScopes(true)
        }}
        onCopyId={copyId}
        onCopyReviewPrompt={copyReviewPrompt}
        reviewLinks={reviewLinks}
        onOpenReview={openReview}
      />

      {toast && (
        <div
          data-testid="app-toast"
          className="am-toast fixed bottom-4 left-4 z-70 inline-flex max-w-[min(440px,calc(100vw-32px))] items-center gap-2.5 rounded-lg border border-input bg-[var(--color-reply)] px-3 py-2 text-xs text-foreground shadow-[var(--shadow-popover)] max-md:bottom-[calc(68px+env(safe-area-inset-bottom,0px))]"
          role="status"
        >
          <span>{toast.text}</span>
          {toast.action && (
            <button
              type="button"
              className="cursor-pointer rounded-sm border border-[var(--color-accent-border)] bg-[var(--accent-ink-bg)] px-2 py-0.5 text-[11px] font-medium whitespace-nowrap text-foreground max-sm:min-h-[36px] max-sm:px-3"
              onClick={() => {
                const fn = toast.action?.onClick
                setToast(null)
                fn?.()
              }}
            >
              {toast.action.label}
            </button>
          )}
          {toast.undo && (
            <button
              type="button"
              className="cursor-pointer rounded-sm border border-[var(--color-accent-border)] bg-[var(--accent-ink-bg)] px-2 py-0.5 text-[11px] font-medium whitespace-nowrap text-foreground max-sm:min-h-[36px] max-sm:px-3"
              onClick={() => {
                const fn = toast.undo
                setToast(null)
                fn?.()
              }}
            >
              Undo ⌘Z
            </button>
          )}
        </div>
      )}
    </div>
  )
}
