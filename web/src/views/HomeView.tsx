import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import {
  AlertTriangle,
  ArrowRight,
  ArrowUp,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  ExternalLink,
  GitPullRequest,
  Link2,
  MessageSquare,
  MoreHorizontal,
  RefreshCw,
  ScrollText,
  Settings,
  Sparkles,
  Users,
  X,
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Progress } from '@/components/ui/progress'
import {
  ResponsiveSheet,
  ResponsiveSheetBody,
  ResponsiveSheetDescription,
  ResponsiveSheetFooter,
  ResponsiveSheetHeader,
  ResponsiveSheetTitle,
} from '@/components/ui/responsive-sheet'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { HOME_CONTENT_CAP, HOME_HEADER_CAP } from '../lib/layoutCaps'
import { parseHash, routeHash, type Route } from '../app/route'
import { OverdueNudges } from '../shell/OverdueNudges'
import { overdueHash } from '../lib/telemetryModel'
import {
  buildAlertInspectTarget,
  formatAlertRelativeAge,
  formatAlertSource,
} from '../hooks/softAlertModel'
import type { WebPushHandle } from '../hooks/useWebPush'
import type { SessionModel } from '../sessions/model'
import { AgyStar } from '../shell/Emblem'
import type { FeedItem } from '../shell/feedModel'
import { FeedButton } from '../shell/FeedButton'
import { splitFeedAlerts } from '../shell/feedNoiseModel'
import { PushNotificationBell } from '../shell/PushNotificationControl'
import { RefreshButton } from '../shell/RefreshButton'
import type {
  BoardResponse,
  ComposerContextItem,
  LeadRow,
  TelemetryOverdueRoute,
  ProductScope,
  QueueItem,
  ScopeChildIssue,
  ScopeTrack,
  ScopesResponse,
  ScopeWorker,
  SoftAlert,
} from '../types'
import { formatPTTooltip, formatTodayLabel, getDisplayTimeZone } from '../utils/time'
import {
  alertAudience,
  blockerToContextChip,
  childStatusTone,
  decisionToContextChip,
  epicToContextChip,
  formatBriefTime,
  formatChildStatusLabel,
  formatOpsAlertHeadline,
  formatSecondsAgo,
  formatShortAge,
  formatTrackStatusWord,
  isProductSummaryStale,
  parseTrackDeepLink,
  partitionProductTracks,
  partitionProductsLayout,
  resolveProductDisplayName,
  resolveRepoShortNameForItem,
  resolveTrackAttentionCallout,
  sortScopeChildren,
  trackDeepLinkKey,
  trackShouldPulse,
  trackStatusTone,
  trackToContextChip,
  VISIBLE_TRACKS_LIMIT,
} from './homeScopesModel'

interface ContextMenuState {
  x: number
  y: number
  repo: string
  chip: ComposerContextItem
  trackKey?: string
  inspectAction?: () => void
  copyValue: string
}

interface HomeViewProps {
  scopes: ScopesResponse | null
  scopesLoading?: boolean
  scopesRefreshingRepos?: Set<string>
  scopesRefreshErrors?: Record<string, string>
  scopesJustRefreshed?: Record<string, number>
  scopesRefreshingAll?: { current: number; total: number } | null
  needs: QueueItem[]
  alerts?: SoftAlert[]
  waiting: QueueItem[]
  board: BoardResponse | null
  model: SessionModel
  loading: boolean
  activeTrackParam?: string
  recentFeed?: FeedItem[]
  unreadFeed?: boolean
  onToggleFeed?: () => void
  /** Width of the open ultrawide right rail, shrinking the Home scopes cap only while open. */
  railInsetPx?: number
  /** Overdue / stale-unread route nudges from local telemetry (max 3 shown). */
  overdue?: TelemetryOverdueRoute[]
  onResolveAlert?: (key: string) => Promise<boolean> | void
  onApproveRecommendation?: (id: string, body: string) => Promise<boolean>
  onDiscussDecisionAgy?: (item: QueueItem) => void
  onDiscussBlockerAgy?: (alert: SoftAlert) => void
  onDiscussWithTarget?: (opts: {
    role: 'agy' | 'lead'
    repo: string
    chips: ComposerContextItem[]
    initialPrompt?: string
  }) => void
  onAddToDiscussion?: (opts: {
    repo: string
    chips: ComposerContextItem[]
  }) => void
  onRefreshProductScope?: (repo: string) => void
  onRefreshAllBriefs?: () => void
  onNavigate: (route: Route, opts?: { replace?: boolean }) => void
  onOpenAsk: (id: string) => void
  onOpenSession: (target: string, label?: string, url?: string | null) => void
  onDetail: (id: string) => void
  onNudge: (lead: LeadRow) => void
  onReview: (target: string) => void
  refreshing?: boolean
  reconnecting?: boolean
  onRefresh?: (shiftKey: boolean) => void
  onToast?: (msg: string) => void
  webPush?: WebPushHandle
  demoBanner?: React.ReactNode
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

type StatusTone = 'live' | 'attn' | 'risk' | 'default'

function resolveStatusTone(status: string): StatusTone {
  switch (status) {
    case 'shipped':
    case 'done':
    case 'closed':
    case 'active':
    case 'in_progress':
      return 'live'
    case 'needs_decision':
      return 'attn'
    case 'blocked':
      return 'risk'
    case 'queued':
    case 'verifying':
    case 'verifying_dev':
    case 'open':
    default:
      return 'default'
  }
}

function toneDotBg(tone: StatusTone) {
  if (tone === 'live') return 'bg-[var(--color-live)]'
  if (tone === 'attn') return 'bg-[var(--color-attn)]'
  if (tone === 'risk') return 'bg-destructive'
  return 'bg-muted-foreground/55'
}

const PLATFORM_OPEN_KEY = 'amaryl.home.platformOpen'
const EMPTY_REPO_SET = new Set<string>()

function trackDotClass(track: ScopeTrack, tone: StatusTone) {
  if (tone === 'live') return 'bg-[var(--color-live)]'
  if (tone === 'attn') return 'bg-[var(--color-attn)]'
  if (tone === 'risk') return 'bg-destructive'
  if (track.status === 'waiting' || track.status === 'queued') {
    return 'border border-muted-foreground/55 bg-transparent'
  }
  return 'bg-foreground/40'
}

function childStatusDot(child: Pick<ScopeChildIssue, 'status' | 'blocker_tier'>) {
  const visual = childStatusTone(child)
  return toneDotBg(visual === 'muted' ? 'default' : visual)
}

export function HomeView({
  scopes,
  scopesLoading = false,
  scopesRefreshingRepos = EMPTY_REPO_SET,
  scopesRefreshErrors = {},
  scopesJustRefreshed = {},
  scopesRefreshingAll = null,
  needs,
  alerts = [],
  board,
  loading,
  unreadFeed,
  onToggleFeed,
  railInsetPx = 0,
  overdue,
  onResolveAlert,
  onApproveRecommendation,
  onDiscussDecisionAgy,
  onDiscussBlockerAgy,
  onDiscussWithTarget,
  onAddToDiscussion,
  onRefreshProductScope,
  onRefreshAllBriefs,
  activeTrackParam,
  onNavigate,
  onOpenAsk,
  onOpenSession,
  onDetail,
  refreshing = false,
  reconnecting = false,
  onRefresh,
  onToast,
  webPush,
  demoBanner,
}: HomeViewProps) {
  const leads = board?.leads ?? []
  const products = scopes?.products ?? []
  const pulse = scopes?.pulse
  const railInset = railInsetPx > 0 ? { maxWidth: Math.max(1224, 2040 - railInsetPx) } : undefined

  const [expandedTracks, setExpandedTracks] = useState<Set<string>>(() => new Set())
  const [overflowProducts, setOverflowProducts] = useState<Set<string>>(() => new Set())
  const [completedVisibleProducts, setCompletedVisibleProducts] = useState<Set<string>>(() => new Set())
  const [shippedOpenProducts, setShippedOpenProducts] = useState<Set<string>>(() => new Set())
  const [unmappedOpenProducts, setUnmappedOpenProducts] = useState<Set<string>>(() => new Set())
  const [platformExpanded, setPlatformExpanded] = useState(() => {
    try {
      return window.localStorage.getItem(PLATFORM_OPEN_KEY) === '1'
    } catch {
      return false
    }
  })
  const togglePlatformExpanded = useCallback(() => {
    setPlatformExpanded((prev) => {
      const next = !prev
      try {
        window.localStorage.setItem(PLATFORM_OPEN_KEY, next ? '1' : '0')
      } catch {
        /* ignore storage errors */
      }
      return next
    })
  }, [])
  const [mobileProductRepo, setMobileProductRepo] = useState<string>('')
  const [workersPopoverOpen, setWorkersPopoverOpen] = useState(false)
  const [approvingId, setApprovingId] = useState<string | null>(null)
  const [freshTick, setFreshTick] = useState(0)

  useEffect(() => {
    const timestamps = Object.values(scopesJustRefreshed)
    if (timestamps.length === 0) return
    const latest = Math.max(...timestamps)
    const remaining = latest + 3200 - Date.now()
    if (remaining <= 0) return
    const timer = window.setTimeout(() => setFreshTick((n) => n + 1), remaining)
    return () => window.clearTimeout(timer)
  }, [scopesJustRefreshed])

  const [drawerKey, setDrawerKey] = useState<string | null>(null)
  const [drawerQuickAsk, setDrawerQuickAsk] = useState('')
  const [selectedChips, setSelectedChips] = useState<Map<string, ComposerContextItem>>(() => new Map())
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null)

  const needsRailRef = useRef<HTMLElement>(null)
  const alertsRailRef = useRef<HTMLElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const clickTimerRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (clickTimerRef.current !== null) {
        window.clearTimeout(clickTimerRef.current)
      }
    }
  }, [])

  // Keep deep-linked `#/?track=<repo>:<track_id>` synchronized with Slide-Over Drawer.
  useEffect(() => {
    if (!activeTrackParam) return
    const match = parseTrackDeepLink(activeTrackParam, products)
    if (match) {
      setDrawerKey(trackDeepLinkKey(match.product.repo, match.track.id))
    }
  }, [activeTrackParam, products])

  useEffect(() => {
    setDrawerQuickAsk('')
  }, [drawerKey])

  // Keep mobile product switcher defaulted to first active product.
  useEffect(() => {
    if (products.length === 0) return
    if (!mobileProductRepo || !products.some((p) => p.repo === mobileProductRepo)) {
      setMobileProductRepo(products[0].repo)
    }
  }, [products, mobileProductRepo])

  const openDrawer = useCallback(
    (repo: string, trackId: string) => {
      if (clickTimerRef.current !== null) {
        window.clearTimeout(clickTimerRef.current)
        clickTimerRef.current = null
      }
      const key = trackDeepLinkKey(repo, trackId)
      setDrawerKey(key)
      // A track deep link opens the Issues view scoped to that track.
      onNavigate({ name: 'issues', filter: 'all', track: key }, { replace: true })
    },
    [onNavigate],
  )

  const closeDrawer = useCallback(() => {
    setDrawerKey(null)
    if (activeTrackParam) {
      onNavigate({ name: 'home' }, { replace: true })
    }
  }, [activeTrackParam, onNavigate])

  // Flat list of tracks in visual order for J/K drawer stepping.
  const orderedTracks = useMemo(() => {
    const out: Array<{ product: ProductScope; track: ScopeTrack; key: string }> = []
    for (const p of products) {
      for (const t of [...p.tracks, ...p.recently_completed_tracks]) {
        out.push({ product: p, track: t, key: trackDeepLinkKey(p.repo, t.id) })
      }
    }
    return out
  }, [products])

  const activeDrawerItem = useMemo(() => {
    if (!drawerKey) return null
    return orderedTracks.find((entry) => entry.key === drawerKey) ?? null
  }, [drawerKey, orderedTracks])

  const stepDrawer = useCallback(
    (delta: 1 | -1) => {
      if (orderedTracks.length === 0) return
      const curIdx = activeDrawerItem ? orderedTracks.findIndex((e) => e.key === activeDrawerItem.key) : -1
      const nextIdx =
        curIdx < 0
          ? 0
          : (curIdx + delta + orderedTracks.length) % orderedTracks.length
      const next = orderedTracks[nextIdx]
      openDrawer(next.product.repo, next.track.id)
    },
    [orderedTracks, activeDrawerItem, openDrawer],
  )

  const toggleSelectChip = useCallback((chip: ComposerContextItem) => {
    setSelectedChips((prev) => {
      const next = new Map(prev)
      if (next.has(chip.key)) next.delete(chip.key)
      else next.set(chip.key, chip)
      return next
    })
  }, [])

  const clearSelection = useCallback(() => setSelectedChips(new Map()), [])

  const dispatchSelected = useCallback(
    (role: 'agy' | 'lead') => {
      const chips = Array.from(selectedChips.values())
      if (chips.length === 0 || !onDiscussWithTarget) return
      const repo = chips[0].repo || products[0]?.repo || ''
      clearSelection()
      onDiscussWithTarget({ role, repo, chips })
    },
    [selectedChips, onDiscussWithTarget, products, clearSelection],
  )

  const copyLinkOrText = useCallback(
    (value: string, label = 'Copied link') => {
      navigator.clipboard?.writeText(value).catch(() => {})
      onToast?.(label)
    },
    [onToast],
  )

  // Dismiss right-click context menu on outside pointerdown.
  useEffect(() => {
    if (!contextMenu) return
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null
      if (menuRef.current && !menuRef.current.contains(target)) {
        setContextMenu(null)
      }
    }
    window.addEventListener('pointerdown', onPointerDown)
    return () => window.removeEventListener('pointerdown', onPointerDown)
  }, [contextMenu])

  // Keyboard shortcuts: Esc closes menu/drawer/selection; J/K step tracks; Mod+Enter / Shift+Mod+Enter dispatch selected.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector('dialog[open]')) return
      const el = e.target as HTMLElement | null
      const tag = el?.tagName?.toLowerCase()
      const inInput = tag === 'input' || tag === 'textarea' || tag === 'select' || Boolean(el?.isContentEditable)
      if (inInput) {
        if (e.key === 'Escape' && el?.hasAttribute('data-drawer-quickask')) {
          e.preventDefault()
          el.blur()
          setDrawerQuickAsk('')
        }
        return
      }

      const mod = e.metaKey || e.ctrlKey
      if (e.key === 'Escape') {
        if (contextMenu) {
          e.preventDefault()
          setContextMenu(null)
          return
        }
        if (selectedChips.size > 0 && !activeDrawerItem) {
          e.preventDefault()
          clearSelection()
          return
        }
      }

      if (mod && e.key === 'Enter' && selectedChips.size > 0) {
        e.preventDefault()
        dispatchSelected(e.shiftKey ? 'lead' : 'agy')
        return
      }

      if (!mod && !e.altKey && (e.key === 'j' || e.key === 'k') && activeDrawerItem) {
        e.preventDefault()
        stepDrawer(e.key === 'j' ? 1 : -1)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [
    contextMenu,
    activeDrawerItem,
    selectedChips.size,
    clearSelection,
    dispatchSelected,
    stepDrawer,
  ])

  const openContextMenuAt = useCallback(
    (
      e: ReactMouseEvent<HTMLElement>,
      data: Omit<ContextMenuState, 'x' | 'y'>,
    ) => {
      e.preventDefault()
      e.stopPropagation()
      const x = Math.min(Math.max(12, e.clientX), Math.max(12, window.innerWidth - 236))
      const y = Math.min(Math.max(12, e.clientY), Math.max(12, window.innerHeight - 210))
      setContextMenu({ ...data, x, y })
    },
    [],
  )

  const handleTrackCardClick = useCallback(
    (e: ReactMouseEvent<HTMLElement>, product: ProductScope, track: ScopeTrack) => {
      const targetEl = e.target as HTMLElement
      if (targetEl.closest('button, a, input, [role="menuitem"], [role="menu"]')) return
      const chip = trackToContextChip(track)
      if (e.metaKey || e.ctrlKey) {
        if (clickTimerRef.current !== null) {
          window.clearTimeout(clickTimerRef.current)
          clickTimerRef.current = null
        }
        e.preventDefault()
        toggleSelectChip(chip)
        return
      }
      if (e.detail >= 2) {
        if (clickTimerRef.current !== null) {
          window.clearTimeout(clickTimerRef.current)
          clickTimerRef.current = null
        }
        return
      }
      if (clickTimerRef.current !== null) {
        window.clearTimeout(clickTimerRef.current)
      }
      const key = trackDeepLinkKey(product.repo, track.id)
      clickTimerRef.current = window.setTimeout(() => {
        clickTimerRef.current = null
        setExpandedTracks((prev) => {
          const next = new Set(prev)
          if (next.has(key)) next.delete(key)
          else next.add(key)
          return next
        })
      }, 170)
    },
    [toggleSelectChip],
  )

  const handleTrackKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLElement>, product: ProductScope, track: ScopeTrack) => {
      if (e.key === 'Enter' || e.key === 'ArrowRight') {
        e.preventDefault()
        openDrawer(product.repo, track.id)
      } else if (e.key === ' ') {
        e.preventDefault()
        const key = trackDeepLinkKey(product.repo, track.id)
        setExpandedTracks((prev) => {
          const next = new Set(prev)
          if (next.has(key)) next.delete(key)
          else next.add(key)
          return next
        })
      }
    },
    [openDrawer],
  )

  const staleWorkersTotal = useMemo(
    () => Math.max(pulse?.stale_workers ?? 0, leads.reduce((sum, l) => sum + (l.stale_workers ?? 0), 0)),
    [pulse?.stale_workers, leads],
  )

  const totalWorkers = pulse?.active_workers ?? leads.reduce((sum, l) => sum + (l.active_workers ?? 0), 0)
  const merged24h = pulse?.merged_24h ?? 0
  const lastShipLabel =
    pulse?.is_quiet
      ? 'Quiet'
      : pulse?.last_ship_seconds != null
        ? `last ship ${formatSecondsAgo(pulse.last_ship_seconds)} ago`
        : 'Quiet'

  const allWorkers: ScopeWorker[] = pulse?.workers ?? []

  const openWorkerSession = useCallback(
    (w: ScopeWorker) => {
      if (w.session_id) {
        onOpenSession(`worker:${w.session_id}`, w.bead ? `${w.bead} · ${w.title}` : w.title, w.session_url)
        setWorkersPopoverOpen(false)
      } else if (w.bead) {
        onDetail(w.bead)
      }
    },
    [onOpenSession, onDetail],
  )

  const { primaryProducts, secondaryProducts } = useMemo(
    () => partitionProductsLayout(products),
    [products],
  )

  const { founderAlerts, opsAlerts, recentOpsAlerts } = useMemo(() => {
    const founder: SoftAlert[] = []
    const ops: SoftAlert[] = []
    const recentOps: SoftAlert[] = []
    const nowMs = Date.now()
    for (const al of alerts) {
      if (alertAudience(al, products, nowMs) === 'founder') {
        founder.push(al)
      } else {
        ops.push(al)
        const ts = Date.parse(al.updated_at || al.created_at || '')
        if (!Number.isNaN(ts) && nowMs - ts <= 15 * 60 * 1000) {
          recentOps.push(al)
        }
      }
    }
    return { founderAlerts: founder, opsAlerts: ops, recentOpsAlerts: recentOps }
  }, [alerts, products])

  // internals.timezone can arrive after the first render; recompute when it changes.
  const todayLabel = useMemo(
    () => formatTodayLabel(new Date(), board?.internals?.timezone || getDisplayTimeZone()),
    [board?.internals?.timezone],
  )

  const totalNeedsCount = needs.length + founderAlerts.length
  const hasRail = !loading && totalNeedsCount > 0
  const showInitialSkeleton = (loading && !board) || (scopesLoading && !scopes)
  const selecting = selectedChips.size > 0

  const renderTrackCard = (product: ProductScope, track: ScopeTrack, mutedOlder = false) => {
    const tKey = trackDeepLinkKey(product.repo, track.id)
    const expanded = expandedTracks.has(tKey)
    const drawerOpen = activeDrawerItem?.key === tKey
    const chip = trackToContextChip(track)
    const selected = selectedChips.has(chip.key)
    const visualTone = trackStatusTone(track)
    const tone: StatusTone = visualTone === 'muted' ? 'default' : visualTone
    const pulsing = trackShouldPulse(track)
    const statusWord = formatTrackStatusWord(track)
    const attentionCallout = resolveTrackAttentionCallout(track)
    const pct = track.total > 0 ? Math.min(100, Math.round((track.done / track.total) * 100)) : track.status === 'shipped' ? 100 : 0
    const sortedChildren = expanded ? sortScopeChildren(track.children) : []
    const trackUrl = `${window.location.origin}/${routeHash({ name: 'issues', filter: 'all', track: tKey })}`

    return (
      <article
        key={tKey}
        className={cn(
          'group/track relative flex cursor-pointer select-none touch-manipulation flex-col rounded-md px-2 py-1.5 transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring max-sm:px-2 max-sm:py-2',
          drawerOpen && 'bg-secondary ring-1 ring-[var(--color-accent-border)]',
          selected && 'bg-secondary/70 ring-1 ring-[var(--color-accent-ink)]',
          mutedOlder && 'opacity-70',
        )}
        data-track-id={tKey}
        data-tone={tone}
        data-expanded={expanded ? 'true' : undefined}
        data-drawer-open={drawerOpen ? 'true' : undefined}
        data-selected={selected ? 'true' : undefined}
        data-older={mutedOlder ? 'true' : undefined}
        tabIndex={0}
        aria-expanded={expanded}
        onClick={(e) => handleTrackCardClick(e, product, track)}
        onDoubleClick={() => openDrawer(product.repo, track.id)}
        onKeyDown={(e) => handleTrackKeyDown(e, product, track)}
        onContextMenu={(e) =>
          openContextMenuAt(e, {
            repo: product.repo,
            chip,
            trackKey: tKey,
            inspectAction: () => openDrawer(product.repo, track.id),
            copyValue: trackUrl,
          })
        }
      >
        <div className="flex items-start gap-1.5">
          <div
            className={cn(
              'mt-0.5 shrink-0 transition-opacity',
              selected || selecting
                ? 'opacity-100'
                : 'opacity-0 group-hover/track:opacity-100 focus-within:opacity-100 max-sm:hidden',
            )}
            onClick={(e) => e.stopPropagation()}
          >
            <Checkbox
              checked={selected}
              aria-label={`Select ${track.name}`}
              onCheckedChange={() => toggleSelectChip(chip)}
            />
          </div>

          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <div className="flex items-center gap-2 sm:grid sm:grid-cols-[minmax(0,1fr)_auto_68px_46px_22px] sm:items-center sm:gap-2">
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="inline-flex min-w-0 flex-1 items-center gap-2">
                    <span
                      className={cn(
                        'size-2 shrink-0 rounded-full',
                        trackDotClass(track, tone),
                        pulsing && 'animate-pulse',
                      )}
                      data-tone={tone}
                      aria-hidden
                    />
                    <span className="am-track-name min-w-0 flex-1 text-[13px] font-medium leading-5 text-foreground sm:truncate">
                      {track.name}
                    </span>
                  </span>
                </TooltipTrigger>
                {(track.summary || track.waiting_reason) && (
                  <TooltipContent side="top" className="max-w-[320px] text-xs leading-4.5">
                    {track.summary || `Waiting on ${track.waiting_reason}`}
                  </TooltipContent>
                )}
              </Tooltip>

              <div className="hidden shrink-0 items-center justify-end sm:flex">
                {tone === 'risk' || tone === 'attn' ? (
                  <Badge
                    variant={tone}
                    className="rounded-full px-1.5 py-0 text-[10.5px] whitespace-nowrap tabular-nums"
                    data-tone={tone}
                  >
                    {statusWord}
                  </Badge>
                ) : (
                  <span
                    className="text-[11px] whitespace-nowrap tabular-nums text-muted-foreground"
                    data-tone={tone}
                  >
                    {statusWord}
                  </span>
                )}
              </div>

              <div
                className="hidden items-center sm:flex"
                aria-label={`${track.done} of ${track.total} tasks complete`}
              >
                <Progress value={pct} tone="default" className="h-1 w-full" />
              </div>

              <span className="hidden text-right font-mono text-[11px] tabular-nums text-muted-foreground sm:inline">
                {track.done}/{track.total}
              </span>

              <div
                className={cn(
                  'shrink-0 transition-opacity sm:opacity-0 sm:group-hover/track:opacity-100 sm:focus-within:opacity-100 max-sm:-mr-1.5',
                  (expanded || drawerOpen) && 'sm:opacity-100',
                )}
                onClick={(e) => e.stopPropagation()}
              >
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-5.5 max-sm:min-h-11 max-sm:min-w-11 rounded-sm text-muted-foreground hover:bg-secondary hover:text-foreground"
                      aria-label={`Actions for ${track.name}`}
                    >
                      <MoreHorizontal size={13} />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="am-context-menu min-w-[208px]">
                    <DropdownMenuItem onSelect={() => openDrawer(product.repo, track.id)}>
                      <span>Inspect details</span>
                      <DropdownMenuShortcut>↵</DropdownMenuShortcut>
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onSelect={() => onDiscussWithTarget?.({ role: 'agy', repo: product.repo, chips: [chip] })}
                    >
                      <span>Discuss with agy</span>
                      <DropdownMenuShortcut>A</DropdownMenuShortcut>
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onSelect={() => onDiscussWithTarget?.({ role: 'lead', repo: product.repo, chips: [chip] })}
                    >
                      <span>Discuss with lead</span>
                      <DropdownMenuShortcut>L</DropdownMenuShortcut>
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onSelect={() => {
                        if (onAddToDiscussion) onAddToDiscussion({ repo: product.repo, chips: [chip] })
                        else toggleSelectChip(chip)
                      }}
                    >
                      <span>Add to discussion</span>
                      <DropdownMenuShortcut>⌘Click</DropdownMenuShortcut>
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem onSelect={() => copyLinkOrText(trackUrl)}>
                      <span>Copy link</span>
                      <Copy size={11} className="ml-auto text-muted-foreground" />
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            </div>

            <div
              className="flex items-center gap-2 pl-4 sm:hidden"
              aria-label={`${track.done} of ${track.total} tasks complete`}
            >
              {tone === 'risk' || tone === 'attn' ? (
                <Badge
                  variant={tone}
                  className="rounded-full px-1.5 py-0 text-[10.5px] whitespace-nowrap tabular-nums"
                  data-tone={tone}
                >
                  {statusWord}
                </Badge>
              ) : (
                <span className="text-[11px] whitespace-nowrap tabular-nums text-muted-foreground" data-tone={tone}>
                  {statusWord}
                </span>
              )}
              <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                · {track.done}/{track.total}
              </span>
              <Progress value={pct} tone="default" className="h-1 flex-1" />
            </div>

            {attentionCallout && (
              <div
                className={cn(
                  'flex items-center gap-1 pl-4 text-[11.5px] leading-4',
                  attentionCallout.kind === 'blocked'
                    ? 'text-[var(--color-risk)]/90'
                    : 'text-[var(--color-attn)]/90',
                )}
                data-testid="track-attention-callout"
              >
                <span aria-hidden>↳</span>
                <span className="min-w-0 flex-1 truncate">{attentionCallout.text}</span>
              </div>
            )}
          </div>
        </div>

        <div className="am-track-accordion" hidden={!expanded}>
          {expanded && (
            <div className="mt-1.5 flex flex-col gap-2.5 border-t border-border pt-2.5 pl-6 max-sm:pl-0">
              {(track.latest_proof || track.next_milestone) && (
                <div className="flex flex-col gap-1 rounded-md border border-border bg-card px-2.5 py-2 text-[11.5px] leading-4.5">
                  {track.latest_proof && (
                    <div className="flex flex-wrap items-baseline gap-1.5">
                      <span className="shrink-0 text-[10px] font-semibold tracking-wider text-muted-foreground uppercase">
                        Latest proof
                      </span>
                      <span className="min-w-0 text-foreground/90">{track.latest_proof}</span>
                    </div>
                  )}
                  {track.next_milestone && (
                    <div className="flex flex-wrap items-baseline gap-1.5">
                      <span className="shrink-0 text-[10px] font-semibold tracking-wider text-muted-foreground uppercase">
                        Next
                      </span>
                      <span className="min-w-0 text-muted-foreground">{track.next_milestone}</span>
                    </div>
                  )}
                </div>
              )}
              {track.epics.length > 0 && (
                <div className="flex flex-col gap-1">
                  <span className="text-[10px] font-semibold tracking-wider text-muted-foreground uppercase">
                    Epics
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    {track.epics.map((ep) => (
                      <button
                        key={ep.id}
                        type="button"
                        className="inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-sm border border-border bg-card px-2 py-0.5 text-[11px] text-foreground transition-colors hover:border-input hover:bg-accent"
                        onClick={(e) => {
                          e.stopPropagation()
                          onDetail(ep.id)
                        }}
                        onContextMenu={(e) =>
                          openContextMenuAt(e, {
                            repo: product.repo,
                            chip: epicToContextChip(ep, product.repo),
                            inspectAction: () => onDetail(ep.id),
                            copyValue: ep.id,
                          })
                        }
                      >
                        <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground">{ep.id}</span>
                        <span className="truncate">{ep.title}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {track.active_workers.length > 0 && (
                <div className="flex flex-col gap-1">
                  <span className="text-[10px] font-semibold tracking-wider text-muted-foreground uppercase">
                    Active workers
                  </span>
                  <div className="flex flex-col gap-1">
                    {track.active_workers.map((w, idx) => (
                      <button
                        key={`${w.session_id || w.bead}-${idx}`}
                        type="button"
                        className="flex w-full cursor-pointer items-center gap-2 rounded-md border border-border bg-card px-2 py-1 text-left text-xs transition-colors hover:border-input hover:bg-accent"
                        onClick={(e) => {
                          e.stopPropagation()
                          openWorkerSession(w)
                        }}
                      >
                        <span className="size-1.5 shrink-0 rounded-full bg-[var(--color-live)]" aria-hidden />
                        <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                          {w.bead || w.session_id}
                        </span>
                        <span className="min-w-0 flex-1 truncate text-foreground">{w.title}</span>
                        {w.remote && (
                          <Badge variant="outline" className="px-1 py-0 text-[10px]">
                            {w.worker_host || 'remote'}
                          </Badge>
                        )}
                        <ArrowRight size={11} className="shrink-0 text-muted-foreground" aria-hidden />
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {sortedChildren.length > 0 && (
                <div className="flex flex-col gap-1">
                  <span className="text-[10px] font-semibold tracking-wider text-muted-foreground uppercase">
                    Tasks &amp; subtasks
                  </span>
                  <div className="flex flex-col gap-0.5">
                    {sortedChildren.slice(0, 8).map((ch) => (
                      <button
                        key={ch.id}
                        type="button"
                        className="flex w-full cursor-pointer items-center gap-2 rounded-sm px-1.5 py-1 text-left text-xs transition-colors hover:bg-accent"
                        data-status={ch.status}
                        onClick={(e) => {
                          e.stopPropagation()
                          onDetail(ch.id)
                        }}
                      >
                        <span className={cn('size-1.5 shrink-0 rounded-full', childStatusDot(ch))} aria-hidden />
                        <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{ch.id}</span>
                        <span className="min-w-0 flex-1 truncate text-foreground">{ch.title}</span>
                        <span className="shrink-0 text-[10.5px] text-muted-foreground">
                          {formatChildStatusLabel(ch)}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {track.recent_prs.length > 0 && (
                <div className="flex flex-col gap-1">
                  <span className="text-[10px] font-semibold tracking-wider text-muted-foreground uppercase">
                    Pull requests
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    {track.recent_prs.map((pr, idx) =>
                      pr.url ? (
                        <a
                          key={pr.number || idx}
                          href={pr.url}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 rounded-sm border border-border bg-card px-2 py-0.5 font-mono text-[11px] text-foreground transition-colors hover:border-input hover:bg-accent"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <GitPullRequest size={11} className="text-muted-foreground" aria-hidden />
                          <span>#{pr.number ?? 'PR'}</span>
                          <span className="text-muted-foreground">{pr.state}</span>
                        </a>
                      ) : (
                        <span
                          key={pr.number || idx}
                          className="inline-flex items-center gap-1 rounded-sm border border-border bg-card px-2 py-0.5 font-mono text-[11px] text-foreground"
                        >
                          <GitPullRequest size={11} className="text-muted-foreground" aria-hidden />
                          <span>#{pr.number ?? 'PR'}</span>
                          <span className="text-muted-foreground">{pr.state}</span>
                        </span>
                      ),
                    )}
                  </div>
                </div>
              )}

              <div className="flex items-center justify-end gap-1.5 pt-1">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 max-sm:min-h-9 px-2 text-[11px]"
                  onClick={(e) => {
                    e.stopPropagation()
                    openDrawer(product.repo, track.id)
                  }}
                >
                  Inspect details ↵
                </Button>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-6 max-sm:min-h-9 px-2 text-[11px]"
                      title={`Discuss with ${product.product_name} · agy`}
                      aria-label={`Discuss with ${product.product_name} · agy`}
                      onClick={(e) => {
                        e.stopPropagation()
                        onDiscussWithTarget?.({ role: 'agy', repo: product.repo, chips: [chip] })
                      }}
                    >
                      <MessageSquare size={11} aria-hidden />
                      <span>Discuss</span>
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>Discuss with {product.product_name} · agy</TooltipContent>
                </Tooltip>
              </div>
            </div>
          )}
        </div>
      </article>
    )
  }

  const renderProductSection = (product: ProductScope, opts?: { collapsiblePlatform?: boolean }) => {
    const overflowOpen = overflowProducts.has(product.repo)
    const completedOpen = completedVisibleProducts.has(product.repo)
    const shippedOpen = shippedOpenProducts.has(product.repo)
    const unmappedOpen = unmappedOpenProducts.has(product.repo)
    const isSyncingRepo = scopesRefreshingRepos.has(product.repo)
    const refreshErr = scopesRefreshErrors[product.repo]
    const justRefreshedAt = scopesJustRefreshed[product.repo]
    const isFreshFlash = Boolean(justRefreshedAt && Date.now() - justRefreshedAt < 3200 + freshTick * 0)
    const isCollapsedPlatform = Boolean(opts?.collapsiblePlatform && product.is_platform && !platformExpanded)
    const isStale = isProductSummaryStale(product)
    const briefClock = formatBriefTime(product.updated_at)
    const hardBlockedTracks = product.tracks.filter((t) => t.status === 'blocked').length
    const decisionTracks = product.tracks.filter((t) => t.status === 'needs_decision').length

    const { visibleTracks, overflowCount, completedOlderTracks } = partitionProductTracks(
      product,
      overflowOpen,
      completedOpen,
    )

    if (isCollapsedPlatform) {
      return (
        <Card
          key={product.repo}
          className="min-w-0 border-border bg-card/60 px-3.5 py-2 transition-colors hover:border-input"
        >
          <section
            className="flex min-w-0 flex-wrap items-center justify-between gap-2"
            data-repo={product.repo}
            data-platform="true"
            aria-label={product.product_name}
          >
            <button
              type="button"
              className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 border-0 bg-transparent p-0 text-left"
              onClick={togglePlatformExpanded}
              aria-expanded={false}
            >
              <span className="shrink-0 text-[10px] font-semibold tracking-wider text-muted-foreground uppercase">
                Platform
              </span>
              <span className="shrink-0 text-[13.5px] font-semibold text-foreground">
                {product.product_name}
              </span>
              <span className="inline-flex shrink-0 items-center gap-1.5 text-xs tabular-nums text-muted-foreground">
                <span
                  className={cn(
                    'size-1.5 rounded-full',
                    product.active_workers_count > 0 ? 'bg-[var(--color-live)]' : 'bg-muted-foreground/45',
                  )}
                  aria-hidden
                />
                <span>{product.active_workers_count} working</span>
                <span aria-hidden>·</span>
                <span>{product.merged_24h} PRs</span>
              </span>
              {product.headline && (
                <span className="hidden min-w-0 flex-1 truncate text-xs text-muted-foreground lg:inline">
                  · {product.headline}
                </span>
              )}
            </button>

            <div className="flex shrink-0 items-center gap-1.5">
              {hardBlockedTracks > 0 && (
                <Badge variant="risk" className="rounded-full px-1.5 py-0 text-[10.5px]">
                  {hardBlockedTracks} blocked
                </Badge>
              )}
              {decisionTracks > 0 && (
                <Badge variant="attn" className="rounded-full px-1.5 py-0 text-[10.5px]">
                  {decisionTracks} needs you
                </Badge>
              )}
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-6 border-border bg-muted px-2 text-[11px] text-foreground/85 hover:text-foreground"
                title={`Open ${product.product_name} Lead`}
                onClick={() => onDiscussWithTarget?.({ role: 'lead', repo: product.repo, chips: [] })}
              >
                Lead
              </Button>
              <Button
                type="button"
                variant="subtle"
                size="sm"
                className="h-6 border-[var(--accent-ink-line)] bg-[var(--accent-ink-bg)] px-2 text-[11px] text-[var(--color-accent-ink)] hover:border-[var(--color-accent-border)] hover:bg-[var(--accent-bg)] hover:text-foreground"
                title={`Open ${product.product_name} · agy`}
                onClick={() => onDiscussWithTarget?.({ role: 'agy', repo: product.repo, chips: [] })}
              >
                <AgyStar size={10} />
                <span>Agy</span>
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-6 text-muted-foreground hover:text-foreground"
                aria-label={`Expand ${product.product_name}`}
                aria-expanded={false}
                onClick={togglePlatformExpanded}
              >
                <ChevronDown size={13} />
              </Button>
            </div>
          </section>
        </Card>
      )
    }

    return (
      <Card
        key={product.repo}
        className={cn(
          'min-w-0 gap-2.5 p-4 max-sm:p-3',
          product.is_platform && 'bg-card/70',
        )}
      >
        <section
          className="flex min-w-0 flex-col gap-2.5"
          data-repo={product.repo}
          data-platform={product.is_platform ? 'true' : undefined}
          aria-label={product.product_name}
        >
          <header className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
              {product.is_platform && (
                <span className="text-[10px] font-semibold tracking-wider text-muted-foreground uppercase">
                  Platform
                </span>
              )}
              <h2 className="text-[16px] font-semibold tracking-tight text-foreground">
                {product.product_name}
              </h2>
              <span
                className="inline-flex items-center gap-1.5 text-xs tabular-nums text-muted-foreground"
                data-live={product.active_workers_count > 0 ? 'true' : undefined}
              >
                <span
                  className={cn(
                    'size-1.5 rounded-full',
                    product.active_workers_count > 0
                      ? 'bg-[var(--color-live)] motion-safe:animate-pulse'
                      : 'bg-muted-foreground/45',
                  )}
                  aria-hidden
                />
                <span>{product.active_workers_count} working</span>
                <span aria-hidden>·</span>
                <span>
                  {product.merged_24h} {product.merged_24h === 1 ? 'PR' : 'PRs'} today
                </span>
              </span>
            </div>

            <div className="flex shrink-0 items-center gap-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-6.5 max-sm:h-9 border-border bg-muted px-2 text-[11px] text-foreground/85 hover:text-foreground"
                title={`Open ${product.product_name} Lead`}
                onClick={() => onDiscussWithTarget?.({ role: 'lead', repo: product.repo, chips: [] })}
              >
                Lead
              </Button>
              <Button
                type="button"
                variant="subtle"
                size="sm"
                className="h-6.5 max-sm:h-9 border-[var(--accent-ink-line)] bg-[var(--accent-ink-bg)] px-2 text-[11px] text-[var(--color-accent-ink)] hover:border-[var(--color-accent-border)] hover:bg-[var(--accent-bg)] hover:text-foreground"
                title={`Open ${product.product_name} · agy`}
                onClick={() => onDiscussWithTarget?.({ role: 'agy', repo: product.repo, chips: [] })}
              >
                <AgyStar size={10} />
                <span>Agy</span>
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-6.5 max-sm:size-9 text-muted-foreground hover:text-foreground"
                    aria-label={`More options for ${product.product_name}`}
                  >
                    <MoreHorizontal size={13} />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="min-w-[196px]">
                  {product.dev_sha && (
                    <>
                      <DropdownMenuItem
                        onSelect={() => copyLinkOrText(product.dev_sha)}
                        className="font-mono text-[11px]"
                      >
                        <span>DEV {product.dev_sha.slice(0, 7)}</span>
                        <Copy size={11} className="ml-auto text-muted-foreground" />
                      </DropdownMenuItem>
                      <DropdownMenuSeparator />
                    </>
                  )}
                  {onRefreshProductScope && (
                    <DropdownMenuItem
                      disabled={isSyncingRepo}
                      onSelect={() => onRefreshProductScope(product.repo)}
                    >
                      <ScrollText size={12} className="text-muted-foreground" />
                      <span>Refresh brief</span>
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuItem onSelect={() => onNavigate({ name: 'issues', filter: 'active' })}>
                    <span>Open issues in Beads</span>
                  </DropdownMenuItem>
                  {onRefresh && (
                    <DropdownMenuItem onSelect={() => onRefresh(false)}>
                      <RefreshCw size={12} className="text-muted-foreground" />
                      <span>Reload live data</span>
                    </DropdownMenuItem>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
              {opts?.collapsiblePlatform && product.is_platform && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-6.5 max-sm:size-9 text-muted-foreground hover:text-foreground"
                  aria-label={`Collapse ${product.product_name}`}
                  aria-expanded={true}
                  onClick={togglePlatformExpanded}
                >
                  <ChevronDown size={13} className="rotate-180 transition-transform" />
                </Button>
              )}
            </div>
          </header>

          <Collapsible
            open={shippedOpen}
            onOpenChange={(open) =>
              setShippedOpenProducts((prev) => {
                const next = new Set(prev)
                if (open) next.add(product.repo)
                else next.delete(product.repo)
                return next
              })
            }
          >
            <div className="flex flex-col gap-1.5">
              <p
                className={cn(
                  'm-0 line-clamp-2 text-[14px] leading-5 text-foreground transition-opacity',
                  isSyncingRepo && 'opacity-60',
                )}
                title={product.headline || undefined}
              >
                {product.headline || 'No brief published yet.'}
              </p>

              <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-[11px] tabular-nums text-muted-foreground">
                <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
                  <span
                    className={cn(
                      'transition-colors',
                      isFreshFlash
                        ? 'font-medium text-foreground'
                        : isStale
                          ? 'text-[var(--color-attn)]'
                          : 'text-muted-foreground',
                    )}
                    data-stale={isStale ? 'true' : undefined}
                    title={formatPTTooltip(product.updated_at) || 'Daily auto-brief at 6:15 AM PT'}
                  >
                    {isSyncingRepo
                      ? `Brief · ${briefClock} · writing new brief…`
                      : isStale
                        ? `Brief · ${briefClock} · daily run missed`
                        : product.updated_at
                          ? `Brief · ${briefClock}`
                          : 'Brief · not yet generated'}
                  </span>

                  {!isSyncingRepo && !refreshErr && product.deltas_since_summary > 0 && (
                    <span>· {product.deltas_since_summary} updates since</span>
                  )}

                  {refreshErr && !isSyncingRepo && (
                    <span className="inline-flex items-center gap-1 text-[var(--color-risk)]" data-testid="brief-refresh-error">
                      <span>· Couldn&apos;t refresh</span>
                      {onRefreshProductScope && (
                        <button
                          type="button"
                          className="cursor-pointer border-0 bg-transparent p-0 text-[11px] text-[var(--color-risk)] underline hover:opacity-80"
                          onClick={() => onRefreshProductScope(product.repo)}
                        >
                          Retry
                        </button>
                      )}
                    </span>
                  )}

                  {onRefreshProductScope && (
                    <Button
                      type="button"
                      variant={product.deltas_since_summary >= 20 && !isSyncingRepo ? 'subtle' : 'ghost'}
                      size="sm"
                      className={cn(
                        'h-6 gap-1 px-1.5 text-[11px] max-sm:mt-1 max-sm:h-11 max-sm:flex-1 max-sm:justify-center max-sm:border max-sm:border-border',
                        product.deltas_since_summary >= 20 && !isSyncingRepo
                          ? 'border-[var(--accent-ink-line)] bg-[var(--accent-ink-bg)] text-[var(--color-accent-ink)] hover:text-foreground'
                          : 'text-muted-foreground hover:text-foreground',
                      )}
                      data-testid={`refresh-brief-${product.repo}`}
                      aria-label={`Refresh ${product.product_name} brief`}
                      disabled={isSyncingRepo}
                      onClick={() => onRefreshProductScope(product.repo)}
                    >
                      {isSyncingRepo ? (
                        <RefreshCw size={11} className="motion-safe:animate-spin" aria-hidden />
                      ) : (
                        <ScrollText size={11} aria-hidden />
                      )}
                      <span>{isSyncingRepo ? 'Refreshing…' : 'Refresh brief'}</span>
                    </Button>
                  )}
                </div>

                {product.closed_24h > 0 && (
                  <CollapsibleTrigger asChild>
                    <button
                      type="button"
                      className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-sm border-0 bg-transparent px-1.5 text-[11px] tabular-nums text-muted-foreground transition-colors hover:bg-accent hover:text-foreground max-sm:min-h-11"
                      aria-expanded={shippedOpen}
                    >
                      <span>{product.closed_24h} done</span>
                      <ChevronDown size={11} className={cn('transition-transform', shippedOpen && 'rotate-180')} />
                    </button>
                  </CollapsibleTrigger>
                )}
              </div>
            </div>

            {product.shipped_24h_items.length > 0 && (
              <CollapsibleContent className="mt-2 flex flex-col gap-0.5 rounded-lg border border-border bg-background p-1.5">
                {product.shipped_24h_items.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className="flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1 text-left text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                    onClick={() => onDetail(item.id)}
                  >
                    <span className="size-1.5 shrink-0 rounded-full bg-[var(--color-live)]" aria-hidden />
                    <span className="shrink-0 font-mono text-[10.5px]">{item.id}</span>
                    <span className="min-w-0 flex-1 truncate text-foreground">{item.title}</span>
                    <span className="shrink-0 font-mono text-[10.5px] tabular-nums">
                      {formatShortAge(item.closed_at)}
                    </span>
                  </button>
                ))}
              </CollapsibleContent>
            )}
          </Collapsible>

          <div className="border-t border-border/70" />

          {visibleTracks.length === 0 ? (
            <div className="px-2 py-2 text-xs text-muted-foreground">No active tracks right now.</div>
          ) : (
            <div
              className={cn(
                'flex flex-col gap-0.5',
                product.is_platform && 'lg:grid lg:grid-cols-2 lg:gap-x-4 lg:gap-y-0.5',
              )}
            >
              {visibleTracks.map((tr) =>
                renderTrackCard(
                  product,
                  tr,
                  completedOlderTracks.some((older) => older.id === tr.id),
                ),
              )}
            </div>
          )}

          {(overflowCount > 0 || completedOlderTracks.length > 0 || product.unmapped_active.length > 0) && (
            <Collapsible
              open={unmappedOpen}
              onOpenChange={(open) =>
                setUnmappedOpenProducts((prev) => {
                  const next = new Set(prev)
                  if (open) next.add(product.repo)
                  else next.delete(product.repo)
                  return next
                })
              }
              className="flex flex-col gap-1.5 border-t border-border/60 pt-2"
            >
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
                {overflowCount > 0 && (
                  <button
                    type="button"
                    className="cursor-pointer rounded-sm border-0 bg-transparent px-1 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                    onClick={() =>
                      setOverflowProducts((prev) => {
                        const next = new Set(prev)
                        if (next.has(product.repo)) next.delete(product.repo)
                        else next.add(product.repo)
                        return next
                      })
                    }
                  >
                    {overflowOpen ? `Show top ${VISIBLE_TRACKS_LIMIT}` : `+${overflowCount} more tracks`}
                  </button>
                )}
                {completedOlderTracks.length > 0 && (
                  <button
                    type="button"
                    className="cursor-pointer rounded-sm border-0 bg-transparent px-1 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                    aria-expanded={completedOpen}
                    onClick={() =>
                      setCompletedVisibleProducts((prev) => {
                        const next = new Set(prev)
                        if (next.has(product.repo)) next.delete(product.repo)
                        else next.add(product.repo)
                        return next
                      })
                    }
                  >
                    {completedOpen
                      ? `Hide completed (${completedOlderTracks.length})`
                      : `Completed recently (${completedOlderTracks.length})`}
                  </button>
                )}
                {product.unmapped_active.length > 0 && (
                  <CollapsibleTrigger asChild>
                    <button
                      type="button"
                      className="inline-flex cursor-pointer items-center gap-1 rounded-sm border-0 bg-transparent px-1 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                      aria-expanded={unmappedOpen}
                    >
                      <span>{product.unmapped_active.length} untracked in progress</span>
                      <ChevronDown size={11} className={cn('transition-transform', unmappedOpen && 'rotate-180')} />
                    </button>
                  </CollapsibleTrigger>
                )}
              </div>

              {product.unmapped_active.length > 0 && (
                <CollapsibleContent className="flex flex-col gap-0.5 rounded-md border border-border/70 bg-background p-1.5">
                  {product.unmapped_active.map((u) => (
                    <button
                      key={u.id}
                      type="button"
                      className="flex w-full cursor-pointer items-center gap-2 rounded-sm px-1.5 py-1 text-left text-xs transition-colors hover:bg-accent"
                      data-status={u.status}
                      onClick={() => onDetail(u.id)}
                    >
                      <span className={cn('size-1.5 shrink-0 rounded-full', childStatusDot(u))} aria-hidden />
                      <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{u.id}</span>
                      <span className="min-w-0 flex-1 truncate text-foreground">{u.title}</span>
                      <span className="shrink-0 text-[10.5px] text-muted-foreground">
                        {formatChildStatusLabel(u)}
                      </span>
                    </button>
                  ))}
                </CollapsibleContent>
              )}
            </Collapsible>
          )}
        </section>
      </Card>
    )
  }

  const activeMobileProduct = products.find((p) => p.repo === mobileProductRepo) || products[0] || null

  return (
    <TooltipProvider>
      <div
        className="relative flex h-full min-h-0 min-w-0 flex-col bg-background"
        data-selecting={selecting ? 'true' : undefined}
      >
        <header
          className="sticky top-0 z-15 flex min-h-11 shrink-0 items-center border-b border-border bg-card"
          aria-label="Workspace pulse"
        >
          <div
            className={cn('mx-auto flex w-full items-center justify-between gap-2 px-7 py-1.5 max-sm:px-3', HOME_HEADER_CAP)}
            style={railInset}
          >
            <div className="flex min-w-0 flex-1 items-center gap-3 max-sm:flex-nowrap max-sm:overflow-x-auto max-sm:pr-6 max-sm:[scrollbar-width:none] max-sm:[mask-image:linear-gradient(to_right,black_0,black_calc(100%-24px),transparent_100%)]">
              <div className="am-desktop-only flex shrink-0 items-baseline gap-2">
                <h1 className="m-0 text-[13px] font-semibold text-foreground">Home</h1>
                <span data-testid="home-today" className="text-[11.5px] text-muted-foreground">{todayLabel}</span>
              </div>

              <div className="flex shrink-0 items-center gap-1.5 text-xs tabular-nums whitespace-nowrap text-muted-foreground">
                <Popover open={workersPopoverOpen} onOpenChange={setWorkersPopoverOpen}>
                  <PopoverTrigger asChild>
                    <button
                      type="button"
                      className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md border-0 bg-transparent px-1.5 text-xs tabular-nums whitespace-nowrap text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                      data-testid="pulse-workers-btn"
                      aria-expanded={workersPopoverOpen}
                    >
                      <span
                        className={cn(
                          'size-1.5 shrink-0 rounded-full',
                          totalWorkers > 0 ? 'bg-[var(--color-live)]' : 'bg-muted-foreground/45',
                        )}
                        aria-hidden
                      />
                      <span className="font-medium text-foreground">{plural(totalWorkers, 'worker')}</span>
                    </button>
                  </PopoverTrigger>
                  <PopoverContent
                    align="start"
                    sideOffset={6}
                    role="dialog"
                    aria-label="Active workers"
                    className="flex w-[min(360px,calc(100vw-32px))] flex-col gap-2 p-2.5"
                  >
                    <div className="flex items-center justify-between gap-2 text-xs font-semibold text-foreground">
                      <span>
                        Active workers ({totalWorkers}
                        {pulse && pulse.remote_workers > 0
                          ? ` · ${pulse.local_workers} local, ${pulse.remote_workers} remote`
                          : ''}
                        )
                      </span>
                      {staleWorkersTotal > 0 && (
                        <Badge variant="attn" data-testid="pulse-stale-workers">
                          {staleWorkersTotal} stale
                        </Badge>
                      )}
                    </div>
                    {allWorkers.length === 0 ? (
                      <p className="m-0 text-xs text-muted-foreground">
                        No active workers running. {staleWorkersTotal > 0 ? `${staleWorkersTotal} stale claim(s) on board.` : ''}
                      </p>
                    ) : (
                      <div className="flex max-h-64 flex-col gap-1 overflow-y-auto">
                        {allWorkers.map((w, idx) => (
                          <button
                            key={`${w.session_id || w.bead}-${idx}`}
                            type="button"
                            className="flex w-full cursor-pointer items-center gap-2 rounded-md border border-border bg-card px-2 py-1.5 text-left transition-colors hover:border-input hover:bg-accent"
                            onClick={() => openWorkerSession(w)}
                          >
                            <span className="size-1.5 shrink-0 rounded-full bg-[var(--color-live)]" aria-hidden />
                            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                              <span className="truncate text-xs text-foreground">
                                <span className="font-mono text-muted-foreground">{w.bead || 'worker'}</span> · {w.title}
                              </span>
                              <span className="text-[10.5px] text-muted-foreground">
                                {w.repo || 'workspace'}
                                {w.remote ? ` · ${w.worker_host || 'remote pool'}` : ' · local'}
                              </span>
                            </span>
                            <ArrowRight size={11} className="shrink-0 text-muted-foreground" aria-hidden />
                          </button>
                        ))}
                      </div>
                    )}
                  </PopoverContent>
                </Popover>

                <span className="am-desktop-only" aria-hidden>
                  ·
                </span>
                <span className="am-desktop-only" data-testid="pulse-merged">
                  {merged24h} merged today
                </span>
                <span className="am-desktop-only" aria-hidden>
                  ·
                </span>
                <span
                  className="am-desktop-only"
                  data-quiet={pulse?.is_quiet ? 'true' : undefined}
                  data-testid="pulse-last-ship"
                >
                  {lastShipLabel}
                </span>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              {opsAlerts.length > 0 && (
                <button
                  type="button"
                  className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md border-0 bg-transparent px-2 text-xs tabular-nums whitespace-nowrap text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  data-testid="pulse-ops-btn"
                  title="Open ops alerts in Feed"
                  onClick={() => onToggleFeed?.()}
                >
                  <Settings size={12} aria-hidden />
                  <span className="am-desktop-only">Ops</span>
                  <span className="font-medium text-foreground/85">{opsAlerts.length}</span>
                  <span className="size-1.5 rounded-full bg-[var(--color-attn)]" aria-hidden />
                </button>
              )}

              <button
                type="button"
                className={cn(
                  'inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md border-0 bg-transparent px-2 text-xs tabular-nums whitespace-nowrap transition-colors hover:bg-accent hover:text-foreground',
                  totalNeedsCount > 0 ? 'font-medium text-foreground' : 'text-muted-foreground',
                )}
                data-tone={totalNeedsCount > 0 ? 'attn' : undefined}
                onClick={() => {
                  if (needsRailRef.current) needsRailRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
                  else onNavigate({ name: 'needs' })
                }}
              >
                <span>Needs you</span>
                {totalNeedsCount > 0 ? (
                  <Badge variant="attn" className="px-1.5 py-0 text-[10.5px]">
                    {totalNeedsCount}
                  </Badge>
                ) : (
                  <span>0</span>
                )}
              </button>

              {onRefreshAllBriefs && products.length > 0 && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 gap-1.5 border-border bg-card px-2.5 text-xs text-muted-foreground hover:border-input hover:text-foreground max-sm:px-2"
                  data-testid="refresh-all-briefs-btn"
                  aria-label="Refresh all briefs"
                  title="Regenerate AI product briefs for all cards"
                  disabled={Boolean(scopesRefreshingAll) || scopesRefreshingRepos.size > 0}
                  onClick={onRefreshAllBriefs}
                >
                  {scopesRefreshingAll ? (
                    <RefreshCw size={12} className="motion-safe:animate-spin" aria-hidden />
                  ) : (
                    <ScrollText size={12} aria-hidden />
                  )}
                  <span className="max-sm:hidden">
                    {scopesRefreshingAll
                      ? `Refreshing ${scopesRefreshingAll.current}/${scopesRefreshingAll.total}…`
                      : 'Refresh briefs'}
                  </span>
                </Button>
              )}

              <span className="am-desktop-only mx-0.5 h-4 w-px bg-border" aria-hidden />

              {onToggleFeed && (
                <FeedButton
                  alertsCount={splitFeedAlerts(alerts).blockers.length}
                  unreadFeed={unreadFeed}
                  onClick={onToggleFeed}
                />
              )}
              {webPush && <PushNotificationBell webPush={webPush} variant="topbar" className="am-desktop-only" />}
              {onRefresh && (
                <RefreshButton
                  className="am-desktop-only"
                  refreshing={refreshing}
                  reconnecting={reconnecting}
                  onRefresh={onRefresh}
                />
              )}
            </div>
          </div>
        </header>

        <div
          className={cn(
            'min-h-0 flex-1 overflow-y-auto px-7 pt-3.5 pb-16 max-sm:px-3',
            selecting && 'pb-24',
          )}
        >
          <div
            className={cn('mx-auto flex flex-col gap-3.5', HOME_CONTENT_CAP)}
            style={railInset}
            data-testid="home-content"
          >
            {demoBanner}
            {overdue && overdue.length > 0 && (
              <OverdueNudges overdue={overdue} variant="home" onOpen={(item) => onNavigate(parseHash(overdueHash(item)))} />
            )}
            {hasRail && (
              <div className="flex flex-col gap-2.5">
                {needs.length > 0 && (
                  <section
                    id="home-needs"
                    ref={needsRailRef}
                    className="flex flex-col gap-1.5 rounded-lg border border-[var(--risk-border)] bg-card px-3 py-2.5 max-sm:rounded-none max-sm:border-x-0 max-sm:border-b-0 max-sm:bg-transparent max-sm:px-0"
                    aria-label="Needs you"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-2 text-xs font-semibold text-foreground">
                        <span className="size-1.5 rounded-full bg-destructive" aria-hidden />
                        <span>Needs you</span>
                        <Badge variant="risk" className="px-1.5 py-0 text-[10.5px]">
                          {needs.length}
                        </Badge>
                      </span>
                      {needs.length > 3 && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-6 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
                          onClick={() => onNavigate({ name: 'needs' })}
                        >
                          All {needs.length} →
                        </Button>
                      )}
                    </div>

                    <div className="flex flex-col gap-1.5 max-sm:gap-0">
                      {needs.slice(0, 3).map((item) => {
                        const repoLabel = resolveRepoShortNameForItem({
                          repo: item.repo,
                          lead: item.lead || item.owner,
                          beadId: item.blocked_work?.[0]?.id || item.id,
                          products,
                          leads,
                        })
                        const productLabel = resolveProductDisplayName(repoLabel, products, leads)
                        const chip = decisionToContextChip(item, repoLabel)
                        const isSel = selectedChips.has(chip.key)
                        const isBusy = approvingId === item.id
                        const ctxLine = askContext(item)

                        return (
                          <article
                            key={item.id}
                            className={cn(
                              'flex flex-col gap-2 rounded-lg border border-border bg-muted px-2.5 py-2 transition-colors hover:border-input hover:bg-secondary/60 sm:grid sm:grid-cols-[minmax(0,1fr)_44px_292px] sm:items-center sm:gap-2.5 max-sm:rounded-none max-sm:border-0 max-sm:border-t max-sm:border-border max-sm:bg-transparent max-sm:px-0 max-sm:py-2.5',
                              isSel && 'border-[var(--color-accent-ink)] ring-1 ring-[var(--color-accent-ink)]',
                            )}
                            data-testid="home-decision-card"
                            data-red={item.red_zone ? 'true' : undefined}
                            data-selected={isSel ? 'true' : undefined}
                            onClick={(e) => {
                              if (e.metaKey || e.ctrlKey) {
                                e.preventDefault()
                                toggleSelectChip(chip)
                              }
                            }}
                            onContextMenu={(e) =>
                              openContextMenuAt(e, {
                                repo: repoLabel,
                                chip,
                                inspectAction: () => onOpenAsk(item.id),
                                copyValue: `${window.location.origin}/#/needs/${encodeURIComponent(item.id)}`,
                              })
                            }
                          >
                            <div className="flex min-w-0 flex-col gap-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="text-[13px] font-medium leading-4.5 text-foreground">
                                  {item.ask_headline || item.ask || item.title}
                                </span>
                                {item.red_zone && (
                                  <Badge variant="risk" className="px-1.5 py-0 text-[10px]">
                                    Red Zone
                                  </Badge>
                                )}
                              </div>
                              <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-[11px] text-muted-foreground">
                                <span className="inline-flex shrink-0 items-center gap-1.5">
                                  <span className="font-medium whitespace-nowrap text-foreground/85">
                                    {productLabel}
                                  </span>
                                  {item.age && (
                                    <span className="inline-flex items-center gap-1.5 font-mono text-[10.5px] tabular-nums sm:hidden">
                                      <span aria-hidden>·</span>
                                      <span>{item.age}</span>
                                    </span>
                                  )}
                                </span>
                                {ctxLine && (
                                  <>
                                    <span className="max-sm:hidden" aria-hidden>
                                      ·
                                    </span>
                                    <span className="min-w-0 truncate max-sm:basis-full max-sm:whitespace-normal">
                                      {ctxLine}
                                    </span>
                                  </>
                                )}
                                {item.rec && (
                                  <span className="inline-flex max-w-full items-center gap-1 rounded-sm bg-[var(--live-bg)] px-1.5 py-0.5 text-[11px] leading-4 text-foreground">
                                    <Sparkles size={10} className="shrink-0 text-[var(--color-live)]" aria-hidden />
                                    <span className="truncate">Rec: {item.rec}</span>
                                  </span>
                                )}
                              </div>
                            </div>

                            <span className="hidden justify-self-end text-right font-mono text-[11px] tabular-nums text-muted-foreground sm:block">
                              {item.age || ''}
                            </span>

                            <div className="flex shrink-0 flex-nowrap items-center justify-end gap-1.5 max-sm:flex-wrap max-sm:justify-start">
                              {item.rec && !item.red_zone && onApproveRecommendation && (
                                <Button
                                  type="button"
                                  variant="default"
                                  size="sm"
                                  className="h-7 max-sm:min-h-11 max-sm:min-w-11 px-2.5 text-xs whitespace-nowrap"
                                  disabled={isBusy}
                                  onClick={async () => {
                                    setApprovingId(item.id)
                                    try {
                                      await onApproveRecommendation(item.id, item.rec!)
                                    } finally {
                                      setApprovingId(null)
                                    }
                                  }}
                                >
                                  <Check size={11} />
                                  <span>{isBusy ? 'Approving…' : 'Approve rec'}</span>
                                </Button>
                              )}
                              {onDiscussDecisionAgy && (
                                <Tooltip>
                                  <TooltipTrigger asChild>
                                    <Button
                                      type="button"
                                      variant="outline"
                                      size="sm"
                                      className="h-7 max-sm:min-h-11 max-sm:min-w-11 border-border bg-card px-2 text-xs text-muted-foreground hover:text-foreground"
                                      data-testid="discuss-agy-decision"
                                      title={`Discuss with ${productLabel} · agy`}
                                      aria-label={`Discuss with ${productLabel} · agy`}
                                      onClick={() => onDiscussDecisionAgy(item)}
                                    >
                                      <MessageSquare size={11} aria-hidden />
                                      <span>Discuss</span>
                                    </Button>
                                  </TooltipTrigger>
                                  <TooltipContent>Discuss with {productLabel} · agy</TooltipContent>
                                </Tooltip>
                              )}
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className="h-7 max-sm:min-h-11 max-sm:min-w-11 px-2 text-xs"
                                onClick={() => onOpenAsk(item.id)}
                              >
                                Details
                              </Button>
                            </div>
                          </article>
                        )
                      })}
                    </div>
                  </section>
                )}

                {founderAlerts.length > 0 && (
                  <section
                    id="home-blockers"
                    ref={alertsRailRef}
                    className="flex flex-col gap-1.5 rounded-lg border border-[var(--risk-border)] bg-card px-3 py-2.5 max-sm:rounded-none max-sm:border-x-0 max-sm:border-b-0 max-sm:bg-transparent max-sm:px-0"
                    aria-label="Founder escalations"
                    data-testid="home-alerts-strip"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="inline-flex items-center gap-2 text-xs font-semibold text-destructive">
                        <AlertTriangle size={13} aria-hidden />
                        <span>Needs your intervention</span>
                        <Badge variant="risk" className="px-1.5 py-0 text-[10.5px]">
                          {founderAlerts.length}
                        </Badge>
                      </div>
                      {onToggleFeed && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-6 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
                          onClick={onToggleFeed}
                        >
                          {founderAlerts.length > 3 ? `All ${founderAlerts.length} in Feed →` : 'Open in Feed →'}
                        </Button>
                      )}
                    </div>

                    <div className="flex flex-col gap-1.5 max-sm:gap-0">
                      {founderAlerts.slice(0, 3).map((al) => {
                        const inspectTarget = buildAlertInspectTarget(al)
                        const repoLabel = resolveRepoShortNameForItem({
                          repo: al.repo,
                          beadId: al.bead,
                          products,
                          leads,
                        })
                        const productLabel = resolveProductDisplayName(repoLabel, products, leads)
                        const chip = blockerToContextChip(al, repoLabel)
                        const isSel = selectedChips.has(chip.key)
                        const alertAge = formatAlertRelativeAge(al.updated_at)

                        return (
                          <div
                            key={al.key}
                            className={cn(
                              'flex flex-col gap-2 rounded-lg border border-border bg-muted px-2.5 py-2 transition-colors hover:border-input hover:bg-secondary/60 sm:grid sm:grid-cols-[minmax(0,1fr)_44px_292px] sm:items-center sm:gap-2.5 max-sm:rounded-none max-sm:border-0 max-sm:border-t max-sm:border-border max-sm:bg-transparent max-sm:px-0 max-sm:py-2.5',
                              isSel && 'border-[var(--color-accent-ink)] ring-1 ring-[var(--color-accent-ink)]',
                            )}
                            data-alert-key={al.key}
                            data-selected={isSel ? 'true' : undefined}
                            onClick={(e) => {
                              if (e.metaKey || e.ctrlKey) {
                                e.preventDefault()
                                toggleSelectChip(chip)
                              }
                            }}
                            onContextMenu={(e) =>
                              openContextMenuAt(e, {
                                repo: repoLabel,
                                chip,
                                inspectAction: () => {
                                  if (inspectTarget.kind === 'bead') onDetail(inspectTarget.issueId)
                                  else onToggleFeed?.()
                                },
                                copyValue: al.bead || al.key,
                              })
                            }
                          >
                            <div className="flex min-w-0 items-start gap-2">
                              <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-[var(--color-attn)]" aria-hidden />
                              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                                <span className="text-[13px] font-medium leading-4.5 text-foreground">
                                  {al.summary}
                                </span>
                                <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-[11px] text-muted-foreground">
                                  <span className="shrink-0 font-medium whitespace-nowrap text-foreground/85">
                                    {formatAlertSource({ ...al, repo: productLabel })}
                                  </span>
                                  {al.bead && (
                                    <button
                                      type="button"
                                      className="cursor-pointer rounded-sm border border-border bg-secondary px-1.5 py-0.5 font-mono text-[10.5px] text-foreground transition-colors hover:border-input hover:bg-accent"
                                      title={`Inspect ${al.bead}`}
                                      onClick={() => onDetail(al.bead)}
                                    >
                                      {al.bead}
                                    </button>
                                  )}
                                  {alertAge && (
                                    <span
                                      className="inline-flex items-center gap-1.5 font-mono text-[10.5px] tabular-nums sm:hidden"
                                      title={formatPTTooltip(al.updated_at) || undefined}
                                    >
                                      <span aria-hidden>·</span>
                                      <span>{alertAge}</span>
                                    </span>
                                  )}
                                  {al.action && (
                                    <>
                                      <span className="max-sm:hidden" aria-hidden>
                                        ·
                                      </span>
                                      <span className="min-w-0 truncate max-sm:basis-full max-sm:whitespace-normal">
                                        {al.action}
                                      </span>
                                    </>
                                  )}
                                </div>
                              </div>
                            </div>

                            <span
                              className="hidden justify-self-end text-right font-mono text-[11px] tabular-nums text-muted-foreground sm:block"
                              title={formatPTTooltip(al.updated_at) || undefined}
                            >
                              {alertAge}
                            </span>

                            <div className="flex shrink-0 flex-nowrap items-center justify-end gap-1.5 max-sm:flex-wrap max-sm:justify-start">
                              {onDiscussBlockerAgy && (
                                <Tooltip>
                                  <TooltipTrigger asChild>
                                    <Button
                                      type="button"
                                      variant="outline"
                                      size="sm"
                                      className="h-7 max-sm:min-h-11 max-sm:min-w-11 border-border bg-card px-2 text-xs text-muted-foreground hover:text-foreground"
                                      data-testid="discuss-agy-blocker"
                                      title={`Discuss with ${productLabel} · agy`}
                                      aria-label={`Discuss with ${productLabel} · agy`}
                                      onClick={() => onDiscussBlockerAgy(al)}
                                    >
                                      <MessageSquare size={11} aria-hidden />
                                      <span>Discuss</span>
                                    </Button>
                                  </TooltipTrigger>
                                  <TooltipContent>Discuss with {productLabel} · agy</TooltipContent>
                                </Tooltip>
                              )}
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className="h-7 max-sm:min-h-11 max-sm:min-w-11 px-2 text-xs"
                                onClick={() => {
                                  if (inspectTarget.kind === 'bead') onDetail(inspectTarget.issueId)
                                  else onToggleFeed?.()
                                }}
                              >
                                Inspect
                              </Button>
                              {onResolveAlert && (
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  className="h-7 max-sm:min-h-11 max-sm:min-w-11 px-2 text-xs"
                                  onClick={() => void onResolveAlert(al.key)}
                                >
                                  <Check size={11} />
                                  <span>Resolve</span>
                                </Button>
                              )}
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  </section>
                )}
              </div>
            )}

            {!loading && recentOpsAlerts.length > 0 && (
              <div
                className="flex items-center justify-between gap-2 px-1 text-xs text-muted-foreground"
                data-testid="home-ops-strip"
              >
                <div className="flex min-w-0 items-center gap-1.5">
                  <Settings size={12} className="shrink-0 text-muted-foreground/80" aria-hidden />
                  <span className="min-w-0 truncate">
                    {recentOpsAlerts.slice(0, 2).map(formatOpsAlertHeadline).join(' · ')}
                    {recentOpsAlerts.length > 2 ? ` (+${recentOpsAlerts.length - 2} more)` : ''} — leads handling
                  </span>
                </div>
                {onToggleFeed && (
                  <button
                    type="button"
                    className="shrink-0 cursor-pointer border-0 bg-transparent p-0 text-xs text-muted-foreground hover:text-foreground"
                    onClick={onToggleFeed}
                  >
                    View →
                  </button>
                )}
              </div>
            )}

            {showInitialSkeleton ? (
              <Skeleton rows={4} />
            ) : products.length === 0 ? (
              <div className="flex items-center gap-2 rounded-lg border border-border bg-card px-3.5 py-2.5 text-xs text-muted-foreground">
                <CheckCircle2 size={14} className="shrink-0 text-[var(--color-live)]" />
                <span>No active product scopes yet. Open an epic in Beads or sync a scope summary to begin.</span>
              </div>
            ) : (
              <>
                {products.length > 1 && (
                  <Tabs
                    value={activeMobileProduct?.repo || ''}
                    onValueChange={setMobileProductRepo}
                    className="md:hidden"
                  >
                    <TabsList aria-label="Products" className="h-10 w-full justify-start overflow-x-auto">
                      {products.map((p) => (
                        <TabsTrigger key={p.repo} value={p.repo} className="min-h-9 shrink-0">
                          <span>{p.product_name}</span>
                          {p.active_workers_count > 0 && (
                            <span className="size-1.5 rounded-full bg-[var(--color-live)]" aria-hidden />
                          )}
                        </TabsTrigger>
                      ))}
                    </TabsList>
                  </Tabs>
                )}

                <div className="am-scopes-desktop hidden flex-col gap-5 md:flex">
                  {primaryProducts.length > 0 && (
                    <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-2 min-wide:grid-cols-3!" data-testid="home-scope-grid">
                      {primaryProducts.map((prod) => renderProductSection(prod))}
                    </div>
                  )}
                  {secondaryProducts.length > 0 && (
                    <div className="flex flex-col gap-4">
                      {secondaryProducts.map((prod) =>
                        renderProductSection(prod, { collapsiblePlatform: prod.is_platform }),
                      )}
                    </div>
                  )}
                </div>

                {activeMobileProduct && (
                  <div className="am-scopes-phone md:hidden">
                    {renderProductSection(activeMobileProduct)}
                  </div>
                )}
              </>
            )}
          </div>
        </div>

        {selecting && (
          <div
            className="am-multiselect-pill fixed bottom-5 left-1/2 z-40 flex -translate-x-1/2 items-center gap-2 rounded-lg border border-border bg-popover px-3 py-1.5 text-xs shadow-[var(--shadow-popover)] max-md:bottom-20"
            role="region"
            aria-label="Selected items"
          >
            <span className="font-medium tabular-nums whitespace-nowrap text-foreground">
              {selectedChips.size} selected
            </span>
            <span className="text-muted-foreground" aria-hidden>
              ·
            </span>
            <Button
              type="button"
              variant="default"
              size="sm"
              className="h-7 max-sm:min-h-9 gap-1.5 px-2.5 text-xs"
              onClick={() => dispatchSelected('agy')}
            >
              <MessageSquare size={12} aria-hidden />
              <span>Discuss with agy</span>
              <kbd className="rounded-sm border border-primary-foreground/25 bg-primary-foreground/10 px-1 font-mono text-[10px] max-sm:hidden">
                ⌘↵
              </kbd>
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="h-7 max-sm:min-h-9 gap-1.5 px-2.5 text-xs"
              onClick={() => dispatchSelected('lead')}
            >
              <Users size={12} aria-hidden />
              <span>Discuss with lead</span>
              <kbd className="rounded-sm border border-border bg-muted px-1 font-mono text-[10px] text-muted-foreground max-sm:hidden">
                ⇧⌘↵
              </kbd>
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-6 max-sm:size-9 text-muted-foreground hover:text-foreground"
              aria-label="Clear selection"
              onClick={clearSelection}
            >
              <X size={13} />
            </Button>
          </div>
        )}

        {contextMenu && (
          <div
            ref={menuRef}
            className="am-context-menu fixed z-50 min-w-[208px] rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-[var(--shadow-popover)]"
            role="menu"
            style={{ top: contextMenu.y, left: contextMenu.x }}
          >
            {contextMenu.inspectAction && (
              <button
                type="button"
                role="menuitem"
                className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-sm px-2 py-1.5 text-left text-xs text-popover-foreground hover:bg-accent hover:text-accent-foreground"
                onClick={() => {
                  const fn = contextMenu.inspectAction
                  setContextMenu(null)
                  fn?.()
                }}
              >
                <span>Inspect details</span>
                <kbd className="font-mono text-[10.5px] text-muted-foreground">↵</kbd>
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-sm px-2 py-1.5 text-left text-xs text-popover-foreground hover:bg-accent hover:text-accent-foreground"
              onClick={() => {
                const { repo, chip } = contextMenu
                setContextMenu(null)
                onDiscussWithTarget?.({ role: 'agy', repo, chips: [chip] })
              }}
            >
              <span>Discuss with agy</span>
              <kbd className="font-mono text-[10.5px] text-muted-foreground">A</kbd>
            </button>
            <button
              type="button"
              role="menuitem"
              className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-sm px-2 py-1.5 text-left text-xs text-popover-foreground hover:bg-accent hover:text-accent-foreground"
              onClick={() => {
                const { repo, chip } = contextMenu
                setContextMenu(null)
                onDiscussWithTarget?.({ role: 'lead', repo, chips: [chip] })
              }}
            >
              <span>Discuss with lead</span>
              <kbd className="font-mono text-[10.5px] text-muted-foreground">L</kbd>
            </button>
            <button
              type="button"
              role="menuitem"
              className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-sm px-2 py-1.5 text-left text-xs text-popover-foreground hover:bg-accent hover:text-accent-foreground"
              onClick={() => {
                const { repo, chip } = contextMenu
                setContextMenu(null)
                if (onAddToDiscussion) onAddToDiscussion({ repo, chips: [chip] })
                else toggleSelectChip(chip)
              }}
            >
              <span>Add to discussion</span>
              <kbd className="font-mono text-[10.5px] text-muted-foreground">⌘Click</kbd>
            </button>
            <div className="-mx-1 my-1 h-px bg-border" />
            <button
              type="button"
              role="menuitem"
              className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-sm px-2 py-1.5 text-left text-xs text-popover-foreground hover:bg-accent hover:text-accent-foreground"
              onClick={() => {
                const val = contextMenu.copyValue
                setContextMenu(null)
                copyLinkOrText(val)
              }}
            >
              <span>Copy link</span>
              <Copy size={11} className="text-muted-foreground" />
            </button>
          </div>
        )}

        <ResponsiveSheet
          open={Boolean(activeDrawerItem)}
          onOpenChange={(next) => {
            if (!next) closeDrawer()
          }}
          side="right"
          snapPoints={[0.55, 1]}
          showCloseButton={false}
          className="p-0 sm:w-[480px] max-sm:h-[92dvh]"
        >
          {activeDrawerItem && (
            <div
              data-testid="track-detail-drawer"
              className="flex h-full min-h-0 flex-1 flex-col"
            >
              <ResponsiveSheetHeader className="flex-row items-center justify-between gap-2 py-2.5 sm:pr-4">
                <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                  <span className="truncate font-medium text-foreground">
                    {activeDrawerItem.product.product_name}
                  </span>
                  <span aria-hidden>/</span>
                  <span>Track</span>
                  <Badge
                    variant={
                      activeDrawerItem.track.status === 'blocked'
                        ? 'risk'
                        : activeDrawerItem.track.status === 'needs_decision'
                          ? 'attn'
                          : 'secondary'
                    }
                    className="gap-1"
                  >
                    <span
                      className={cn(
                        'size-1.5 rounded-full',
                        toneDotBg(resolveStatusTone(activeDrawerItem.track.status)),
                      )}
                      aria-hidden
                    />
                    <span>{formatTrackStatusWord(activeDrawerItem.track)}</span>
                  </Badge>
                </div>
                <ResponsiveSheetTitle className="sr-only">
                  {activeDrawerItem.track.name}
                </ResponsiveSheetTitle>
                <ResponsiveSheetDescription className="sr-only">
                  {activeDrawerItem.track.summary || activeDrawerItem.track.name}
                </ResponsiveSheetDescription>

                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    className="size-6 max-sm:min-h-11 max-sm:min-w-11 border-border bg-muted text-muted-foreground hover:text-foreground"
                    title="Previous track (K)"
                    aria-label="Previous track"
                    onClick={() => stepDrawer(-1)}
                  >
                    <ChevronLeft size={13} />
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    className="size-6 max-sm:min-h-11 max-sm:min-w-11 border-border bg-muted text-muted-foreground hover:text-foreground"
                    title="Next track (J)"
                    aria-label="Next track"
                    onClick={() => stepDrawer(1)}
                  >
                    <ChevronRight size={13} />
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    className="size-6 max-sm:min-h-11 max-sm:min-w-11 border-border bg-muted text-muted-foreground hover:text-foreground"
                    title="Copy link"
                    aria-label="Copy track link"
                    onClick={() =>
                      copyLinkOrText(`${window.location.origin}/${routeHash({ name: 'issues', filter: 'all', track: activeDrawerItem.key })}`)
                    }
                  >
                    <Link2 size={13} />
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    className="size-6 max-sm:min-h-11 max-sm:min-w-11 border-border bg-muted text-muted-foreground hover:text-foreground"
                    title="Close (Esc)"
                    aria-label="Close drawer"
                    onClick={closeDrawer}
                  >
                    <X size={14} />
                  </Button>
                </div>
              </ResponsiveSheetHeader>

              <ResponsiveSheetBody className="flex flex-col gap-4">
                <div className="flex flex-col gap-1">
                  <h2 className="m-0 text-base font-semibold tracking-tight text-foreground">
                    {activeDrawerItem.track.name}
                  </h2>
                  {activeDrawerItem.track.summary && (
                    <p className="m-0 text-[13px] leading-5 text-muted-foreground">
                      {activeDrawerItem.track.summary}
                    </p>
                  )}
                </div>

                {activeDrawerItem.track.needs && activeDrawerItem.track.needs.length > 0 && (
                  <section className="flex flex-col gap-2">
                    <h3 className="m-0 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                      Needs decision
                    </h3>
                    {activeDrawerItem.track.needs.map((n) => {
                      const fullNeed = needs.find((q) => q.id === n.id)
                      const isBusy = approvingId === n.id
                      return (
                        <Card key={n.id} className="gap-1.5 border-[var(--attn-border)] bg-muted p-2.5">
                          <div className="text-xs font-medium text-foreground">{n.title}</div>
                          {n.rec && <div className="text-[11px] text-muted-foreground">Rec: {n.rec}</div>}
                          <div className="flex flex-wrap items-center justify-end gap-1.5 pt-0.5">
                            {n.rec && !fullNeed?.red_zone && onApproveRecommendation && (
                              <Button
                                type="button"
                                variant="default"
                                size="sm"
                                className="h-6 max-sm:min-h-11 max-sm:min-w-11 px-2 text-[11px] whitespace-nowrap"
                                disabled={isBusy}
                                onClick={async () => {
                                  setApprovingId(n.id)
                                  try {
                                    await onApproveRecommendation(n.id, n.rec!)
                                  } finally {
                                    setApprovingId(null)
                                  }
                                }}
                              >
                                <Check size={11} />
                                <span>{isBusy ? 'Approving…' : 'Approve rec'}</span>
                              </Button>
                            )}
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="h-6 max-sm:min-h-11 max-sm:min-w-11 px-2 text-[11px]"
                              title={`Discuss with ${activeDrawerItem.product.product_name} · agy`}
                              aria-label={`Discuss with ${activeDrawerItem.product.product_name} · agy`}
                              onClick={() => {
                                if (fullNeed && onDiscussDecisionAgy) {
                                  onDiscussDecisionAgy(fullNeed)
                                } else {
                                  onDiscussWithTarget?.({
                                    role: 'agy',
                                    repo: activeDrawerItem.product.repo,
                                    chips: [
                                      {
                                        key: `decision:${n.id}`,
                                        kind: 'decision',
                                        repo: activeDrawerItem.product.repo,
                                        title: n.title,
                                        subtitle: n.id,
                                        recommendation: n.rec,
                                        beadIds: [n.id],
                                      },
                                    ],
                                  })
                                }
                                closeDrawer()
                              }}
                            >
                              <MessageSquare size={11} aria-hidden />
                              <span>Discuss</span>
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className="h-6 max-sm:min-h-11 max-sm:min-w-11 px-2 text-[11px]"
                              onClick={() => onOpenAsk(n.id)}
                            >
                              Answer
                            </Button>
                          </div>
                        </Card>
                      )
                    })}
                  </section>
                )}

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <Card className="gap-1.5 bg-muted p-2.5">
                    <span className="text-[10.5px] font-semibold tracking-wide text-muted-foreground uppercase">
                      Progress
                    </span>
                    <span className="text-[13px] font-semibold tabular-nums text-foreground">
                      {activeDrawerItem.track.done}/{activeDrawerItem.track.total} tasks
                    </span>
                    <Progress
                      value={
                        activeDrawerItem.track.total > 0
                          ? Math.min(100, Math.round((activeDrawerItem.track.done / activeDrawerItem.track.total) * 100))
                          : activeDrawerItem.track.status === 'shipped'
                            ? 100
                            : 0
                      }
                      tone="default"
                      className="h-1.5"
                    />
                  </Card>

                  {activeDrawerItem.track.latest_proof && (
                    <Card className="gap-1 bg-muted p-2.5">
                      <span className="text-[10.5px] font-semibold tracking-wide text-muted-foreground uppercase">
                        Latest proof
                      </span>
                      <span className="text-xs leading-4.5 text-foreground">
                        {activeDrawerItem.track.latest_proof}
                      </span>
                    </Card>
                  )}

                  {activeDrawerItem.track.next_milestone && (
                    <Card className="gap-1 bg-muted p-2.5 sm:col-span-2">
                      <span className="text-[10.5px] font-semibold tracking-wide text-muted-foreground uppercase">
                        Next milestone
                      </span>
                      <span className="text-xs leading-4.5 text-foreground">
                        {activeDrawerItem.track.next_milestone}
                      </span>
                    </Card>
                  )}
                </div>

                {activeDrawerItem.track.alerts && activeDrawerItem.track.alerts.length > 0 && (
                  <section className="flex flex-col gap-2">
                    <h3 className="m-0 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                      Active blockers
                    </h3>
                    {activeDrawerItem.track.alerts.map((al) => (
                      <Card key={al.key} className="gap-1.5 border-[var(--risk-border)] bg-muted p-2.5">
                        <div className="text-xs font-medium text-foreground">{al.summary}</div>
                        {al.action && <div className="text-[11px] text-muted-foreground">Suggested: {al.action}</div>}
                        <div className="flex items-center justify-end gap-1.5 pt-0.5">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="h-6 max-sm:min-h-9 px-2 text-[11px]"
                            title={`Discuss with ${activeDrawerItem.product.product_name} · agy`}
                            aria-label={`Discuss with ${activeDrawerItem.product.product_name} · agy`}
                            onClick={() => {
                              const fullAlert = alerts.find((a) => a.key === al.key)
                              if (fullAlert && onDiscussBlockerAgy) {
                                onDiscussBlockerAgy(fullAlert)
                              } else {
                                onDiscussWithTarget?.({
                                  role: 'agy',
                                  repo: activeDrawerItem.product.repo,
                                  chips: [
                                    {
                                      key: `blocker:${al.key}`,
                                      kind: 'blocker',
                                      repo: activeDrawerItem.product.repo,
                                      title: al.summary,
                                      subtitle: al.bead || al.key,
                                      recommendation: al.action,
                                      severity: al.severity,
                                      beadIds: al.bead ? [al.bead] : undefined,
                                    },
                                  ],
                                })
                              }
                              closeDrawer()
                            }}
                          >
                            <MessageSquare size={11} aria-hidden />
                            <span>Discuss</span>
                          </Button>
                          {al.bead && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className="h-6 max-sm:min-h-9 px-2 text-[11px]"
                              onClick={() => onDetail(al.bead)}
                            >
                              Inspect {al.bead}
                            </Button>
                          )}
                        </div>
                      </Card>
                    ))}
                  </section>
                )}

                {activeDrawerItem.track.epics.length > 0 && (
                  <section className="flex flex-col gap-1.5">
                    <h3 className="m-0 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                      Linked Epics
                    </h3>
                    <div className="flex flex-wrap gap-1.5">
                      {activeDrawerItem.track.epics.map((ep) => (
                        <button
                          key={ep.id}
                          type="button"
                          className="inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-sm border border-border bg-muted px-2 py-1 text-xs text-foreground transition-colors hover:border-input hover:bg-accent"
                          onClick={() => onDetail(ep.id)}
                        >
                          <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{ep.id}</span>
                          <span className="truncate">{ep.title}</span>
                        </button>
                      ))}
                    </div>
                  </section>
                )}

                {activeDrawerItem.track.children.length > 0 && (
                  <section className="flex flex-col gap-1.5">
                    <h3 className="m-0 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                      Child tasks ({activeDrawerItem.track.children.length})
                    </h3>
                    <div className="flex flex-col gap-0.5 rounded-lg border border-border bg-muted p-1">
                      {sortScopeChildren(activeDrawerItem.track.children).map((ch) => (
                        <button
                          key={ch.id}
                          type="button"
                          className="flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs transition-colors hover:bg-accent"
                          data-status={ch.status}
                          onClick={() => onDetail(ch.id)}
                        >
                          <span className={cn('size-1.5 shrink-0 rounded-full', childStatusDot(ch))} aria-hidden />
                          <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{ch.id}</span>
                          <span className="min-w-0 flex-1 truncate text-foreground">{ch.title}</span>
                          <span className="shrink-0 text-[10.5px] text-muted-foreground">
                            {formatChildStatusLabel(ch)}
                          </span>
                        </button>
                      ))}
                    </div>
                  </section>
                )}

                {activeDrawerItem.track.recent_prs.length > 0 && (
                  <section className="flex flex-col gap-1.5">
                    <h3 className="m-0 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                      Pull requests
                    </h3>
                    <div className="flex flex-wrap gap-1.5">
                      {activeDrawerItem.track.recent_prs.map((pr, idx) =>
                        pr.url ? (
                          <a
                            key={pr.number || idx}
                            href={pr.url}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex max-w-full items-center gap-1.5 rounded-sm border border-border bg-muted px-2 py-1 text-xs text-foreground transition-colors hover:border-input hover:bg-accent"
                          >
                            <GitPullRequest size={11} className="shrink-0 text-muted-foreground" aria-hidden />
                            <span className="truncate">
                              #{pr.number ?? 'PR'} · {pr.title}
                            </span>
                            <ExternalLink size={10} className="shrink-0 text-muted-foreground" aria-hidden />
                          </a>
                        ) : (
                          <span
                            key={pr.number || idx}
                            className="inline-flex max-w-full items-center gap-1.5 rounded-sm border border-border bg-muted px-2 py-1 text-xs text-foreground"
                          >
                            <GitPullRequest size={11} className="shrink-0 text-muted-foreground" aria-hidden />
                            <span className="truncate">
                              #{pr.number ?? 'PR'} · {pr.title}
                            </span>
                          </span>
                        ),
                      )}
                    </div>
                  </section>
                )}
              </ResponsiveSheetBody>

              <ResponsiveSheetFooter className="flex-col items-stretch gap-2 pb-[max(10px,env(safe-area-inset-bottom,0px))]">
                <form
                  className="flex w-full items-center gap-1.5"
                  onSubmit={(e) => {
                    e.preventDefault()
                    const q = drawerQuickAsk.trim()
                    if (!q) return
                    const chip = trackToContextChip(activeDrawerItem.track)
                    const repo = activeDrawerItem.product.repo
                    setDrawerQuickAsk('')
                    closeDrawer()
                    onDiscussWithTarget?.({ role: 'agy', repo, chips: [chip], initialPrompt: q })
                  }}
                >
                  <Input
                    type="text"
                    data-drawer-quickask=""
                    data-testid="drawer-quick-ask-input"
                    className="h-8 max-sm:h-11 flex-1"
                    placeholder={`Ask ${activeDrawerItem.product.product_name} · agy about this track…`}
                    aria-label={`Ask ${activeDrawerItem.product.product_name} · agy about ${activeDrawerItem.track.name}`}
                    value={drawerQuickAsk}
                    onChange={(e) => setDrawerQuickAsk(e.target.value)}
                  />
                  <Button
                    type="submit"
                    variant="default"
                    size="icon"
                    data-testid="drawer-quick-ask-submit"
                    className="size-8 max-sm:size-11 shrink-0 disabled:opacity-40"
                    disabled={!drawerQuickAsk.trim()}
                    title={`Send question directly to ${activeDrawerItem.product.product_name} · agy`}
                    aria-label="Send quick question to agy"
                  >
                    <ArrowUp size={13} strokeWidth={2.2} />
                  </Button>
                </form>

                <div className="flex items-center justify-center gap-2 text-xs text-muted-foreground">
                  <button
                    type="button"
                    className="inline-flex cursor-pointer items-center gap-1 border-0 bg-transparent p-0 text-xs text-muted-foreground transition-colors hover:text-foreground"
                    onClick={() => {
                      const chip = trackToContextChip(activeDrawerItem.track)
                      const repo = activeDrawerItem.product.repo
                      closeDrawer()
                      onDiscussWithTarget?.({ role: 'agy', repo, chips: [chip] })
                    }}
                  >
                    <MessageSquare size={12} aria-hidden />
                    <span>Open full agy chat</span>
                  </button>
                  <span aria-hidden>·</span>
                  <button
                    type="button"
                    className="inline-flex cursor-pointer items-center gap-1 border-0 bg-transparent p-0 text-xs text-muted-foreground transition-colors hover:text-foreground"
                    onClick={() => {
                      const chip = trackToContextChip(activeDrawerItem.track)
                      const repo = activeDrawerItem.product.repo
                      closeDrawer()
                      onDiscussWithTarget?.({ role: 'lead', repo, chips: [chip] })
                    }}
                  >
                    <Users size={12} aria-hidden />
                    <span>Open Lead</span>
                  </button>
                </div>
              </ResponsiveSheetFooter>
            </div>
          )}
        </ResponsiveSheet>
      </div>
    </TooltipProvider>
  )
}

/** What a decision unblocks, else who asked. */
export function askContext(item: QueueItem): string {
  const blocked = item.blocked_work?.[0]
  if (blocked) return `Unblocks ${blocked.title}`
  return item.owner_label || (item.owner && item.owner !== 'unassigned' ? item.owner : '')
}

export function Skeleton({ rows }: { rows: number }) {
  return (
    <div className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card" aria-hidden>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="h-12 animate-pulse bg-muted" />
      ))}
    </div>
  )
}
