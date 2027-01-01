import { useCallback, useEffect, useMemo, useState, type CSSProperties } from 'react'
import {
  Activity,
  Compass,
  HelpCircle,
  Home,
  Layers,
  LayoutGrid,
  MessagesSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  RefreshCw,
  Search,
  Settings,
  X,
} from 'lucide-react'
import type { BoardResponse, QueueItem, SoftAlert, WorkspaceConfigDto } from '../types'
import { AwayBanner } from './AwayBanner'
import { buildAwaySnapshot, type AwaySnapshot } from '../lib/awayDigest'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Separator } from '@/components/ui/separator'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import type { Route, RouteName } from '../app/route'
import type { LeadRow, TelemetryOverdueRoute, UsageResponse, WorkerPoolHost } from '../types'
import { isLive, targetLabel, type PaneSide, type SessionModel } from '../sessions/model'
import type { Panes } from '../sessions/usePanes'
import { OverdueNudges } from './OverdueNudges'
import { ActiveWorkers, RailPrefsProvider, RailSectionShell, RecentWorkers, useRailPrefs, useRailSection } from './ActiveWorkers'
import { buildActiveWorkers, type ActiveWorkerRow, type ActiveWorkersModel } from './activeWorkersModel'
import { WorkerStats } from './WorkerStats'
import { buildRepoGroups, isNeedsYou, type RepoGroup } from './sidebarRepoModel'
import { overdueHash } from '../lib/telemetryModel'
import { parseHash } from '../app/route'
import { formatWorkspaceShortcut } from '../workspaces/workspaceConfig'
import { HoverPreviewProvider } from './HoverPreviewCard'
import { buildHoverPreview } from './hoverPreviewModel'
import { Emblem } from './Emblem'
import { HostStatusPopover } from './HostStatusPopover'
import { UsageCard } from './UsageCard'
import { ModelQualityCard } from './ModelQualityCard'
import { QuotaPoolCard } from './QuotaPoolCard'
import {
  SLOT_MAP_MIN_TILES,
  SLOT_MAP_QUERY,
  TALL_QUERY,
  buildQuotaPoolMetrics,
  buildSlotTiles,
  collectSlotSources,
  type SidebarRailModel,
} from './sidebarRailModel'
import { useMediaQuery } from '../hooks/useMediaQuery'
import type { TargetTurnRef } from '../hooks/sessionNotificationModel'

export interface SidebarProps {
  variant: 'side' | 'sheet'
  route: Route
  /** Configured workspaces from /api/workspaces; custom ones get their own nav entry. */
  workspaces?: WorkspaceConfigDto[]
  onNavigate: (route: Route) => void
  needsCount: number
  triageCount: number
  /** Overdue / stale-unread route nudges from local telemetry (max 3 shown). */
  overdue?: TelemetryOverdueRoute[]
  model: SessionModel
  rail: SidebarRailModel
  panes: Panes
  available: boolean | null
  opencodeDown?: boolean
  onRestartOpencode?: () => void
  live: boolean
  asOf: string
  syncing: boolean
  collapsed?: boolean
  onToggleCollapsed?: () => void
  onClose?: () => void
  onOpenSession: (name: string, side: PaneSide, label?: string, url?: string | null) => void
  onSearch: () => void
  onIntent: () => void
  /** `/api/board`, for worker bead titles and the board's lead rows. */
  board?: BoardResponse | null
  /** Configured worker-pool hosts from `/api/review-targets`, including unreachable ones. */
  workerPool?: WorkerPoolHost[] | null
  /** The open queue gates (Needs you rows); the hover preview names the gate that blocks a worker's Bead. */
  gates?: QueueItem[] | null
  /** Active soft alerts; a degraded-source warning renders in the away banner strip. */
  alerts?: SoftAlert[] | null
  onSync: () => void
  onHelp: () => void
  onSettings: () => void
  onDetail: (id: string) => void
  onNudge: (lead: LeadRow) => void
  onReview: (target: string) => void
  onPeek: (target: string) => void
  onNewAgyTask?: () => void
  onDeleteAgySession?: (target: string) => void
  onSettleAgy?: (target: string) => void
  onUnsettleAgy?: (target: string) => void
  onSnoozeAgy?: (target: string, minutes: number) => void
  settledAgy?: Set<string>
  snoozedAgy?: Record<string, number>
  mutedLeads?: Set<string>
  onToggleMuteLead?: (target: string) => void
  unreadAgy?: Set<string>
  unreadTargets?: Set<string>
  unseenTurnRefs?: Map<string, TargetTurnRef>
  onMarkTurnSeen?: (refOrTarget: TargetTurnRef | string) => void
  usage?: UsageResponse | null
  usageRefreshing?: boolean
  onRefreshUsage?: (force?: boolean) => Promise<void> | void
  version?: string
}

/** The sidebar toggle shortcut. JSX text and string attributes do not process escapes, so the
 *  backslash is spliced in from this constant; a literal `\` in JSX would render two. */
const TOGGLE_KEY = '⌘\\'

const NAV: { name: RouteName; label: string; short: string; icon: typeof Home; key: string }[] = [
  { name: 'home', label: 'Home', short: 'Home', icon: Home, key: 'G H' },
  { name: 'session', label: 'Sessions', short: 'Sessions', icon: MessagesSquare, key: 'G S' },
  { name: 'fleet', label: 'Fleet', short: 'Fleet', icon: Activity, key: 'G F' },
  { name: 'issues', label: 'Issues', short: 'Issues', icon: Layers, key: 'G I' },
  { name: 'strategy', label: 'Strategy', short: 'Strategy', icon: Compass, key: 'G G' },
]

interface NavItem {
  key: string
  label: string
  short: string
  icon: typeof Home
  shortcut: string
  route: Route
  countName?: RouteName
  active: boolean
}

function statusDotClass(tone: 'live' | 'attn' | 'risk' | 'unread' | 'agy' | 'idle') {
  switch (tone) {
    case 'live':
      return 'sb-dot--live bg-[var(--color-live)]'
    case 'attn':
      return 'bg-[var(--color-attn)]'
    case 'risk':
      return 'bg-destructive'
    case 'unread':
      return 'bg-[var(--color-accent-ink)] ring-2 ring-[var(--accent-ink-line)]'
    case 'agy':
      return 'bg-[var(--color-accent-ink)]'
    default:
      return 'bg-muted-foreground/55'
  }
}

export function Sidebar(props: SidebarProps) {
  const { variant, route, model, panes, collapsed } = props
  // Height tiers update on mount and viewport resize only (matchMedia change),
  // never on live session/worker data updates.
  const tallSidebar = useMediaQuery(TALL_QUERY)
  const slotMapTier = useMediaQuery(SLOT_MAP_QUERY)
  // Elapsed times advance once a minute; a media-query change never depends on live session data.
  const [nowMs, setNowMs] = useState(() => Date.now())
  useEffect(() => {
    const t = window.setInterval(() => setNowMs(Date.now()), 60_000)
    return () => window.clearInterval(t)
  }, [])
  const issueTitles = useMemo(() => {
    const m = new Map<string, string>()
    for (const i of props.board?.all_issues ?? []) if (i.id && i.title) m.set(i.id, i.title)
    return m
  }, [props.board])

  // Repo groups in stable config order; only the collapsed dot strip still draws them (as repo dots).
  const groups = useMemo<RepoGroup[]>(
    () =>
      buildRepoGroups({
        web: model.web,
        loneAgy: model.loneAgy,
        cfHarness: model.cfHarness,
        remotePoolGroups: model.remotePoolGroups,
        agyPeer: model.agyPeer,
        leadRow: model.leadRow,
        config: model.sidebar,
        unreadAgy: props.unreadAgy,
        unreadTargets: props.unreadTargets,
      }),
    [model, props.unreadAgy, props.unreadTargets],
  )
  // Active Workers + stats replace the leads tree. Titles come from the board; the rollup of
  // needs-you workers still feeds the Inbox count, so removing the tree changes no number.
  const issueTitle = useCallback((id: string) => issueTitles.get(id), [issueTitles])
  const workers = useMemo<ActiveWorkersModel>(
    () =>
      buildActiveWorkers(
        {
          web: model.web,
          loneAgy: model.loneAgy,
          cfHarness: model.cfHarness,
          remotePoolGroups: model.remotePoolGroups,
          agyPeer: model.agyPeer,
          leadRow: model.leadRow,
          config: model.sidebar,
          issueTitle,
          nowMs: nowMs,
          workerPool: props.workerPool,
        },
        props.usage,
      ),
    [model, issueTitle, nowMs, props.usage],
  )
  const poolMetrics = useMemo(() => buildQuotaPoolMetrics(props.usage), [props.usage])
  const awaySnapshot = useMemo<AwaySnapshot>(
    () =>
      buildAwaySnapshot({
        gates: props.gates,
        targets: model.all,
        closed: props.board?.closed,
        alerts: props.alerts,
      }),
    [props.gates, model.all, props.board, props.alerts],
  )
  const needsCount = props.needsCount + workers.needsYouCount
  // The hover card of a worker row: its worker and owner target from the session model, its Bead's board
  // title, and the open gate that blocks the Bead. All of it is already in memory; a hover fetches nothing.
  // Desktop side rail only: the phone sheet is tapped, and a card would compete with the sheet.
  const hoverCards = variant === 'side'
  const gates = props.gates
  const hover = useMemo(
    () =>
      hoverCards
        ? (row: ActiveWorkerRow) => {
            const found = row.key.startsWith('worker:') ? model.findWorker(row.key) : undefined
            return buildHoverPreview({
              target: found?.owner,
              worker: found?.worker,
              label: row.label,
              repo: row.repo,
              gates,
              nowMs,
            })
          }
        : undefined,
    [hoverCards, model, gates, nowMs],
  )
  // The rail's fold choices (workers, slots, recent, stats), remembered per device.
  const [railPrefs, toggleRailPref] = useRailPrefs()

  const navItems = useMemo<NavItem[]>(() => {
    const builtins: NavItem[] = NAV.map((n) => ({
      key: n.name,
      label: n.label,
      short: n.short,
      icon: n.icon,
      shortcut: n.key,
      route: { name: n.name } as Route,
      countName: n.name,
      active:
        route.name === n.name ||
        (n.name === 'home' && route.name === 'needs') ||
        (n.name === 'session' && route.name === 'workspace' && route.workspace === 'execution') ||
        (n.name === 'strategy' && route.name === 'workspace' && route.workspace === 'strategy'),
    }))
    const custom: NavItem[] = (props.workspaces || [])
      .filter((ws) => ws.id !== 'execution' && ws.id !== 'strategy' && ws.kind !== 'strategy')
      .map((ws) => ({
        key: `workspace:${ws.id}`,
        label: ws.title || ws.id,
        short: ws.title || ws.id,
        icon: LayoutGrid,
        shortcut: ws.shortcut ? formatWorkspaceShortcut(ws.shortcut) : '',
        route: { name: 'workspace', workspace: ws.id } as Route,
        active: route.name === 'workspace' && route.workspace === ws.id,
      }))
    return [...builtins, ...custom]
  }, [route, props.workspaces])
  // Amber on the Inbox count only when something needs the founder; otherwise it is a quiet outline.
  const count = (item: NavItem) =>
    item.countName === 'home' ? needsCount : item.countName === 'issues' ? props.triageCount : 0
  if (variant === 'side' && collapsed) {
    return (
      <TooltipProvider>
        <aside
          className="oc-sidebar am-sidebar sb-strip flex h-full w-12 shrink-0 flex-col items-center gap-1.5 border-r border-sidebar-border bg-sidebar py-2 text-sidebar-foreground"
          data-open="false"
          aria-label="Navigation"
        >
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-8 text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
                aria-label="Expand sidebar"
                onClick={props.onToggleCollapsed}
              >
                <PanelLeftOpen size={15} />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="right">Expand sidebar ({TOGGLE_KEY})</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-8 text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
                aria-label="Search"
                onClick={props.onSearch}
              >
                <Search size={15} />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="right">Search (⌘K)</TooltipContent>
          </Tooltip>

          <Separator className="my-1 w-6 bg-sidebar-border" />

          {navItems.map((n) => {
            const active = n.active
            return (
              <Tooltip key={n.key}>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className={cn(
                      'relative size-8 text-muted-foreground hover:bg-sidebar-accent hover:text-foreground',
                      active && 'bg-sidebar-accent text-foreground',
                    )}
                    data-selected={active}
                    data-workspace-nav={n.key.startsWith('workspace:') ? n.key.slice('workspace:'.length) : undefined}
                    aria-current={active ? 'page' : undefined}
                    aria-label={n.label}
                    onClick={() => props.onNavigate(n.route)}
                  >
                    <n.icon size={15} />
                    {n.countName === 'home' && needsCount > 0 && (
                      <span className="sb-count--needs-you absolute -top-0.5 -right-0.5 min-w-3.5 rounded-sm px-0.5 text-center font-mono text-[9px] font-semibold leading-3.5 tabular-nums">
                        {needsCount}
                      </span>
                    )}
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="right">
                  {n.label}{n.shortcut ? ` (${n.shortcut})` : ''}
                </TooltipContent>
              </Tooltip>
            )
          })}

          <Separator className="my-1 w-6 bg-sidebar-border" />

          {groups.map((g) => {
            const lead = g.leaves.find((l) => l.kind === 'opencode') || g.leaves[0]
            const openTarget = lead.kind === 'opencode' || lead.kind === 'agy' ? lead.target.target_name : ''
            const isSel = g.leaves.some((l) => (l.kind === 'opencode' || l.kind === 'agy') && panes.badge(l.target.target_name) !== null)
            return (
              <Tooltip key={g.repo}>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className={cn(
                      'sb-repo__rail relative size-8 text-muted-foreground hover:bg-sidebar-accent hover:text-foreground',
                      isSel && 'bg-sidebar-accent text-foreground',
                    )}
                    data-selected={isSel}
                    style={{ '--repo-h': Math.round(g.hue) } as CSSProperties}
                    data-attention={g.attention}
                    data-needs-you={isNeedsYou(g.attention) || undefined}
                    aria-label={g.label}
                    onClick={() => openTarget && props.onOpenSession(openTarget, 'left', g.repo)}
                  >
                    <span className="sb-repo__swatch" aria-hidden />
                    {g.attention === 'working' ? (
                      <span className="sb-repo__status absolute right-1 bottom-1 size-1.5 rounded-full bg-[var(--color-live)]" aria-label="working" />
                    ) : g.attention === 'unread' ? (
                      <span className="sb-repo__status sb-repo__status--unread absolute right-1 bottom-1 size-1.5 rounded-full bg-[var(--color-accent-ink)]" aria-label="unread update" />
                    ) : null}
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="right">{g.label}</TooltipContent>
              </Tooltip>
            )
          })}

          <div className="mt-auto" />
          <span
            className={cn(
              'mb-1 size-2 rounded-full',
              props.live ? 'bg-[var(--color-live)]' : 'bg-[var(--color-risk)] sb-pulse',
            )}
            role="img"
            data-live={props.live}
            aria-label={props.live ? 'Live' : 'Reconnecting'}
            title={props.live ? 'Live' : 'Reconnecting'}
          />
        </aside>
      </TooltipProvider>
    )
  }

  const slotSources = collectSlotSources(panes).map((source) => {
    const name = source.targetName || ''
    const target = model.byName.get(name)
    return target ? { ...source, state: target.state, active: isLive(target.state) } : source
  })
  const slotTiles = buildSlotTiles(
    slotSources,
    (name) => model.visual(name),
    (name) => model.byName.get(name)?.session_title || targetLabel(name),
  )
  const showSlotMap = slotMapTier && slotTiles.length >= SLOT_MAP_MIN_TILES
  const tallDesktopSidebar = tallSidebar && variant === 'side'
  const modelQualityNode = tallDesktopSidebar ? (
    <ModelQualityCard onOpenModelEvals={() => props.onNavigate({ name: 'fleet', tab: 'evals' })} />
  ) : null
  const quotaPoolNode = tallDesktopSidebar ? (
    <QuotaPoolCard
      usage={props.usage}
      onOpenUsage={() => props.onNavigate({ name: 'fleet', tab: 'usage' })}
    />
  ) : null

  const slotMapNode = showSlotMap ? (
    <SlotMap
      tiles={slotTiles}
      prefs={railPrefs}
      onTogglePref={toggleRailPref}
      // The phone sheet scrolls the whole rail; the desktop rail pins the map under it.
      pinned={variant === 'side'}
    />
  ) : null

  return (
    <RailPrefsProvider prefs={railPrefs} toggle={toggleRailPref}>
    <TooltipProvider>
      <aside
        className={cn(
          'oc-sidebar am-sidebar sb flex h-full min-w-0 shrink-0 flex-col bg-sidebar text-sidebar-foreground',
          variant === 'side' ? 'w-[220px] border-r border-sidebar-border' : 'w-full min-w-0',
        )}
        data-variant={variant}
        data-tall-sidebar={tallSidebar ? 'true' : undefined}
        data-slot-map={showSlotMap ? 'true' : undefined}
        data-focus-area="sidebar"
        aria-label="Navigation"
      >
        <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-sidebar-border px-2.5">
          <button
            type="button"
            className="sb-brand__home inline-flex cursor-pointer items-center gap-2 rounded-md border-0 bg-transparent px-1 py-1 text-foreground transition-colors hover:bg-sidebar-accent/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            onClick={() => props.onNavigate({ name: 'home' })}
          >
            <Emblem className="shrink-0 text-[var(--color-accent-ink)]" />
            <span className="text-[13.5px] font-semibold tracking-tight">Amaryl</span>
          </button>
          <span className="inline-flex items-center gap-0.5">
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-6 max-sm:size-9 text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
              title="New intent (i)"
              aria-label="New intent"
              onClick={props.onIntent}
            >
              <Plus size={13} />
            </Button>
            {variant === 'side' ? (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-6 text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
                title={`Collapse sidebar (${TOGGLE_KEY})`}
                aria-label="Collapse sidebar"
                onClick={props.onToggleCollapsed}
              >
                <PanelLeftClose size={13} />
              </Button>
            ) : (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-9 text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
                aria-label="Close"
                onClick={props.onClose}
              >
                <X size={16} />
              </Button>
            )}
          </span>
        </div>

        {variant === 'side' && (
          <AwayBanner snapshot={awaySnapshot} alerts={props.alerts} className="shrink-0" />
        )}

        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-x-hidden overflow-y-auto overscroll-contain px-2 py-2.5">
          <button
            type="button"
            className="flex h-7 max-sm:min-h-10 w-full min-w-0 cursor-pointer items-center justify-between gap-2 rounded-md border border-sidebar-border bg-card px-2.5 text-xs text-muted-foreground transition-colors hover:border-input hover:bg-sidebar-accent/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            onClick={props.onSearch}
          >
            <span className="inline-flex min-w-0 flex-1 items-center gap-1.5">
              <Search size={13} strokeWidth={1.75} className="shrink-0" />
              <span className="min-w-0 truncate">Quick Search</span>
            </span>
            <kbd className="shrink-0 rounded-sm border border-border bg-muted px-1 font-mono text-[10px] leading-4 text-muted-foreground">
              ⌘K
            </kbd>
          </button>

          <nav className="am-nav sb-nav flex min-w-0 flex-col gap-0.5" aria-label="Views">
            {navItems.map((n) => {
              const c = count(n)
              const active = n.active
              return (
                <button
                  key={n.key}
                  type="button"
                  className={cn(
                    'sb-item flex h-7 max-sm:min-h-10 w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 text-[12.5px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                    active
                      ? 'bg-sidebar-accent text-sidebar-accent-foreground'
                      : 'text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground',
                  )}
                  title={`${n.label}${n.shortcut ? ` (${n.shortcut})` : ''}`}
                  aria-label={variant === 'sheet' ? n.label : undefined}
                  aria-current={active ? 'page' : undefined}
                  data-selected={active}
                  data-workspace-nav={n.key.startsWith('workspace:') ? n.key.slice('workspace:'.length) : undefined}
                  onClick={() => props.onNavigate(n.route)}
                >
                  <span className="inline-flex min-w-0 items-center gap-2">
                    <n.icon size={14} strokeWidth={1.75} className={cn('shrink-0', active ? 'text-[var(--color-accent-ink)]' : 'text-muted-foreground')} />
                    <span className="min-w-0 truncate">{variant === 'sheet' ? n.short : n.label}</span>
                  </span>
                  {c > 0 ? (
                    <Badge
                      variant="outline"
                      className={cn('h-4 shrink-0 px-1.5 text-[10px]', n.countName === 'home' && 'sb-count--needs-you')}
                      data-testid={n.countName === 'home' ? 'inbox-count' : undefined}
                      data-needs-you={n.countName === 'home' || undefined}
                    >
                      {c}
                    </Badge>
                  ) : variant === 'side' && n.shortcut ? (
                    <span className="shrink-0 font-mono text-[10px] text-muted-foreground">{n.shortcut}</span>
                  ) : null}
                </button>
              )
            })}
          </nav>

          {!collapsed && props.overdue && props.overdue.length > 0 && (
            <>
              <Separator className="bg-sidebar-border" />
              <OverdueNudges
                overdue={props.overdue}
                variant="sidebar"
                onOpen={(item) => props.onNavigate(parseHash(overdueHash(item)))}
              />
            </>
          )}

          <Separator className="bg-sidebar-border" />

          <div className="sb-section--workers flex min-w-0 flex-col gap-0.5" data-testid="sidebar-workers">
            {props.opencodeDown && (
              <div
                className="flex items-center justify-between gap-2 rounded-md border border-[var(--risk-border)] bg-[var(--risk-bg)] px-2.5 py-1.5 text-[11px] text-destructive"
                role="status"
              >
                <span>OpenCode isn't responding</span>
                {props.onRestartOpencode && (
                  <Button
                    type="button"
                    variant="destructive"
                    size="sm"
                    className="h-5 px-1.5 text-[10.5px]"
                    onClick={props.onRestartOpencode}
                  >
                    Restart
                  </Button>
                )}
              </div>
            )}

            <HoverPreviewProvider enabled={hoverCards}>
            <ActiveWorkers
              running={workers.running}
              attention={workers.attention}
              summaryText={workers.summaryText}
              unreachableHosts={workers.unreachableHosts}
              panes={panes}
              onOpenSession={props.onOpenSession}
              onOpenFleet={() => props.onNavigate({ name: 'fleet' })}
              hover={hover}
              // The section draws the rail's one empty-state line. It names the session inventory, not the
              // worker count: an empty list means nothing until the list itself has arrived. With OpenCode
              // down the banner above already says so, and the rail adds nothing under it.
              emptyText={
                props.opencodeDown
                  ? ''
                  : props.available === false
                    ? 'Sessions unavailable'
                    : props.available === null
                      ? 'Connecting…'
                      : 'No workers running'
              }
            />
            <WorkerStats model={workers} pool={poolMetrics} tall={tallDesktopSidebar} leadRow={model.leadRow} leads={props.board?.leads} onOpenUsage={() => props.onNavigate({ name: 'fleet', tab: 'usage' })} />
            <RecentWorkers recent={workers.recent} panes={panes} onOpenSession={props.onOpenSession} hover={hover} />
            </HoverPreviewProvider>
          </div>

          {variant === 'sheet' && (
            <>
              {slotMapNode}
              <UsageCard
                usage={props.usage}
                refreshing={props.usageRefreshing}
                onRefresh={props.onRefreshUsage}
                onOpenUsage={() => {
                  props.onNavigate({ name: 'fleet', tab: 'usage' })
                  props.onClose?.()
                }}
              />
            </>
          )}
        </div>

        {variant === 'side' && (
          <>
            {slotMapNode}
            {tallDesktopSidebar ? (
              <>
                {modelQualityNode}
                {quotaPoolNode}
              </>
            ) : (
              <UsageCard
                usage={props.usage}
                refreshing={props.usageRefreshing}
                onRefresh={props.onRefreshUsage}
                onOpenUsage={() => props.onNavigate({ name: 'fleet', tab: 'usage' })}
              />
            )}
          </>
        )}

        <div className="flex min-w-0 shrink-0 items-center justify-between gap-1 border-t border-sidebar-border px-2 py-1.5 text-[11px]">
          <HostStatusPopover
            live={props.live}
            variant={variant}
            usage={props.usage}
            usageLoading={props.usageRefreshing}
            onRefreshUsage={props.onRefreshUsage}
            onOpenUsage={() => {
              props.onNavigate({ name: 'fleet', tab: 'usage' })
              props.onClose?.()
            }}
          />

          <span className="inline-flex items-center gap-0.5">
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-6 max-sm:size-8 text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
              title="Sync now (r)"
              aria-label="Sync now"
              onClick={props.onSync}
            >
              <RefreshCw size={12} className={props.syncing ? 'animate-spin' : undefined} />
            </Button>

            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-6 max-sm:size-8 text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
                  aria-label="Shortcuts and help"
                  onClick={props.onHelp}
                >
                  <HelpCircle size={12} />
                </Button>
              </TooltipTrigger>
              {variant === 'side' && (
                <TooltipContent side="top" align="center" className="w-60 p-2.5">
                  <div className="mb-1.5 flex items-center justify-between font-medium text-foreground">
                    <span>Shortcuts</span>
                    <kbd className="rounded-sm border border-border bg-muted px-1 font-mono text-[10px]">?</kbd>
                  </div>
                  <div className="flex flex-col gap-1 text-[11px] text-muted-foreground">
                    <div className="flex items-center justify-between gap-2">
                      <span>Home / Sessions / Fleet</span>
                      <kbd className="font-mono text-[10px]">G H/S/F</kbd>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span>Feedbar (auto-hide)</span>
                      <kbd className="font-mono text-[10px]">⌘I</kbd>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span>Split paired agy</span>
                      <kbd className="font-mono text-[10px]">⌘.</kbd>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span>Search / Sidebar</span>
                      <kbd className="font-mono text-[10px]">⌘K {TOGGLE_KEY}</kbd>
                    </div>
                  </div>
                  <div className="mt-1.5 border-t border-border pt-1 text-[10.5px] text-muted-foreground">
                    Click ? for full list
                  </div>
                </TooltipContent>
              )}
            </Tooltip>

            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-6 max-sm:size-8 text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
              title="Settings"
              aria-label="Settings"
              data-testid="settings-open-footer"
              onClick={props.onSettings}
            >
              <Settings size={12} />
            </Button>
          </span>

          <span
            className="truncate font-mono text-[10px] tabular-nums text-muted-foreground"
            title={props.asOf ? `Updated ${props.asOf}` : undefined}
          >
            {props.version ? `v${props.version}` : props.asOf}
          </span>
        </div>
      </aside>
    </TooltipProvider>
    </RailPrefsProvider>
  )
}

/**
 * The session slot map: one tile per on-screen slot (glyph + a filled running / idle dot).
 * Collapsed it is just its heading; tiles carry their label as a tooltip.
 */
function SlotMap({ tiles, prefs, onTogglePref, pinned }: { tiles: ReturnType<typeof buildSlotTiles>; prefs: Parameters<typeof RailPrefsProvider>[0]['prefs']; onTogglePref: Parameters<typeof RailPrefsProvider>[0]['toggle']; pinned: boolean }) {
  return (
    <RailPrefsProvider prefs={prefs} toggle={onTogglePref}>
    <SlotMapBody tiles={tiles} pinned={pinned} />
    </RailPrefsProvider>
  )
}

function SlotMapBody({ tiles, pinned }: { tiles: ReturnType<typeof buildSlotTiles>; pinned: boolean }) {
  const [open, onToggle] = useRailSection('slots', false)
  return (
    <RailSectionShell
      section="slots"
      open={open}
      onToggle={onToggle}
      label="Session slots"
      line={<span className="font-semibold tracking-wider text-muted-foreground uppercase">Slots</span>}
      testid="sidebar-slot-map"
      className={cn(pinned ? 'shrink-0 border-t border-sidebar-border' : 'border-t border-sidebar-border', 'py-0')}
    >
      <div className="flex flex-wrap items-center gap-1 px-2.5 pb-1.5">
        {tiles.map((tile) => (
          <span
            key={tile.key}
            className="inline-flex min-w-0 cursor-default items-center gap-1 rounded-sm border border-border bg-muted px-1 py-0.5 font-mono text-[10px] text-muted-foreground"
            data-slot={tile.side}
            data-running={tile.running || undefined}
            title={`${tile.side}: ${tile.label}${tile.running ? ' · running' : ''}`}
          >
            <span className={cn('size-1.5 shrink-0 rounded-full', statusDotClass(tile.running ? 'live' : 'idle'))} aria-hidden />
            <span className="max-w-16 truncate">{tile.glyph}</span>
          </span>
        ))}
      </div>
    </RailSectionShell>
  )
}
