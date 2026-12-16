import { useEffect, useMemo, useState } from 'react'
import {
  Activity,
  Fingerprint,
  HelpCircle,
  Home,
  Layers,
  MessagesSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  RefreshCw,
  Search,
  X,
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Separator } from '@/components/ui/separator'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import type { Route, RouteName } from '../app/route'
import type { AgyAccountsResponse, LeadRow, TelemetryOverdueRoute, UsageResponse } from '../types'
import { isLive, targetLabel, type PaneSide, type SessionModel } from '../sessions/model'
import type { Panes } from '../sessions/usePanes'
import { OverdueNudges } from './OverdueNudges'
import { RepoTree } from './RepoTree'
import { buildRepoGroups, rollupNeedsYou } from './sidebarRepoModel'
import { overdueHash } from '../lib/telemetryModel'
import { parseHash } from '../app/route'
import { Emblem } from './Emblem'
import { HostStatusPopover } from './HostStatusPopover'
import { UsageCard } from './UsageCard'
import { ModelQualityCard } from './ModelQualityCard'
import { QuotaPoolCard } from './QuotaPoolCard'
import {
  SLOT_MAP_MIN_TILES,
  SLOT_MAP_QUERY,
  TALL_QUERY,
  buildSlotTiles,
  collectSlotSources,
  type SidebarRailModel,
} from './sidebarRailModel'
import { isNeedsYou, type RepoGroup } from './sidebarRepoModel'
import { useMediaQuery } from '../hooks/useMediaQuery'
import type { TargetTurnRef } from '../hooks/sessionNotificationModel'

const COLLAPSED_REPOS_KEY = 'amaryl.sidebar.repos.collapsed.v1'

function loadCollapsedRepos(): Set<string> {
  try {
    const raw = window.localStorage.getItem(COLLAPSED_REPOS_KEY)
    const parsed = raw ? (JSON.parse(raw) as unknown) : []
    return new Set(Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [])
  } catch {
    return new Set()
  }
}

export interface SidebarProps {
  variant: 'side' | 'sheet'
  route: Route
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
  onOpenSession: (
    name: string,
    side: PaneSide,
    label?: string,
    url?: string | null,
    opts?: { preferWeb?: boolean; forceAgy?: boolean },
  ) => void
  onSearch: () => void
  onIntent: () => void
  onSync: () => void
  onHelp: () => void
  onEnroll: () => void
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
  agyAccounts?: AgyAccountsResponse | null
  switchingAgyAccount?: string | null
  agySwitchError?: string | null
  onSwitchAgyAccount?: (accountId: string) => Promise<void> | void
  version?: string
}

const NAV: { name: RouteName; label: string; short: string; icon: typeof Home; key: string }[] = [
  { name: 'home', label: 'Home', short: 'Home', icon: Home, key: 'G H' },
  { name: 'session', label: 'Sessions', short: 'Sessions', icon: MessagesSquare, key: 'G S' },
  { name: 'fleet', label: 'Fleet', short: 'Fleet', icon: Activity, key: 'G F' },
  { name: 'issues', label: 'Issues', short: 'Issues', icon: Layers, key: 'G I' },
]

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
  const [collapsedRepos, setCollapsedRepos] = useState<Set<string>>(() => loadCollapsedRepos())
  // Height tiers update on mount and viewport resize only (matchMedia change),
  // never on live session/worker data updates.
  const tallSidebar = useMediaQuery(TALL_QUERY)
  const slotMapTier = useMediaQuery(SLOT_MAP_QUERY)

  useEffect(() => {
    try {
      window.localStorage.setItem(COLLAPSED_REPOS_KEY, JSON.stringify([...collapsedRepos]))
    } catch {
      /* ignore */
    }
  }, [collapsedRepos])

  // Repo groups in stable config order; the hover preview and slot badges read the same reducer state as a click.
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
  // Repo rollup of needs-you: shown on the repo header and folded into the Inbox count.
  const repoNeedsYou = useMemo(() => rollupNeedsYou(groups), [groups])
  const needsCount = props.needsCount + repoNeedsYou

  const isNavActive = (name: RouteName) =>
    route.name === name || (name === 'home' && route.name === 'needs')
  // Amber on the Inbox count only when something needs the founder; otherwise it is a quiet outline.
  const count = (name: RouteName) => (name === 'home' ? needsCount : name === 'issues' ? props.triageCount : 0)
  const toggleRepo = (repo: string) =>
    setCollapsedRepos((prev) => {
      const next = new Set(prev)
      if (next.has(repo)) next.delete(repo)
      else next.add(repo)
      return next
    })

  if (variant === 'side' && collapsed) {
    return (
      <TooltipProvider>
        <aside
          className="oc-sidebar am-sidebar flex h-full w-12 shrink-0 flex-col items-center gap-1.5 border-r border-sidebar-border bg-sidebar py-2 text-sidebar-foreground"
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
            <TooltipContent side="right">Expand sidebar (⌘B)</TooltipContent>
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

          {NAV.map((n) => {
            const active = isNavActive(n.name)
            return (
              <Tooltip key={n.name}>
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
                    aria-label={n.label}
                    onClick={() => props.onNavigate({ name: n.name } as Route)}
                  >
                    <n.icon size={15} />
                    {n.name === 'home' && needsCount > 0 && (
                      <span className="sb-count--needs-you absolute -top-0.5 -right-0.5 min-w-3.5 rounded-sm px-0.5 text-center font-mono text-[9px] font-semibold leading-3.5 tabular-nums">
                        {needsCount}
                      </span>
                    )}
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="right">
                  {n.label} ({n.key})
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
                    data-repo-h={Math.round(g.hue)}
                    data-attention={g.attention}
                    data-needs-you={isNeedsYou(g.attention) || undefined}
                    aria-label={g.repo}
                    onClick={(e) => openTarget && props.onOpenSession(openTarget, e.shiftKey ? 'right' : 'left', g.repo)}
                  >
                    <span className="sb-repo__swatch" aria-hidden />
                    {g.attention === 'working' ? (
                      <span className="absolute right-1 bottom-1 size-1.5 rounded-full bg-[var(--color-live)]" />
                    ) : g.attention === 'unread' ? (
                      <span className="absolute right-1 bottom-1 size-1.5 rounded-full bg-[var(--color-accent-ink)]" aria-label="unread update" />
                    ) : null}
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="right">{g.repo}</TooltipContent>
              </Tooltip>
            )
          })}

          <div className="mt-auto" />
          <span
            className={cn(
              'mb-1 size-2 rounded-full',
              props.live ? 'bg-[var(--color-live)]' : 'bg-[var(--color-risk)] sb-pulse',
            )}
            data-live={props.live}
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
    <div
      className="flex shrink-0 flex-wrap items-center gap-1 border-t border-sidebar-border px-2.5 py-1.5"
      data-testid="sidebar-slot-map"
      aria-label="Session slot map"
    >
      <span className="mr-0.5 text-[10px] font-semibold tracking-wider text-muted-foreground uppercase">Slots</span>
      {slotTiles.map((tile) => (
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
  ) : null

  return (
    <TooltipProvider>
      <aside
        className={cn(
          'oc-sidebar am-sidebar sb flex h-full shrink-0 flex-col bg-sidebar text-sidebar-foreground',
          variant === 'side' ? 'w-[220px] border-r border-sidebar-border' : 'w-full',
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
                title="Collapse sidebar (⌘B)"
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

        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain px-2 py-2.5">
          <button
            type="button"
            className="flex h-7 max-sm:min-h-10 w-full cursor-pointer items-center justify-between gap-2 rounded-md border border-sidebar-border bg-card px-2.5 text-xs text-muted-foreground transition-colors hover:border-input hover:bg-sidebar-accent/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            onClick={props.onSearch}
          >
            <span className="inline-flex items-center gap-1.5">
              <Search size={13} strokeWidth={1.75} />
              <span>Quick Search</span>
            </span>
            <kbd className="rounded-sm border border-border bg-muted px-1 font-mono text-[10px] leading-4 text-muted-foreground">
              ⌘K
            </kbd>
          </button>

          <nav className="sb-nav flex flex-col gap-0.5" aria-label="Views">
            {NAV.map((n) => {
              const c = count(n.name)
              const active = isNavActive(n.name)
              return (
                <button
                  key={n.name}
                  type="button"
                  className={cn(
                    'sb-item flex h-7 max-sm:min-h-10 w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 text-[12.5px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                    active
                      ? 'bg-sidebar-accent text-sidebar-accent-foreground'
                      : 'text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground',
                  )}
                  title={`${n.label} (${n.key})`}
                  aria-label={variant === 'sheet' ? n.label : undefined}
                  aria-current={active ? 'page' : undefined}
                  data-selected={active}
                  onClick={() => props.onNavigate({ name: n.name } as Route)}
                >
                  <span className="inline-flex items-center gap-2">
                    <n.icon size={14} strokeWidth={1.75} className={active ? 'text-[var(--color-accent-ink)]' : 'text-muted-foreground'} />
                    <span>{variant === 'sheet' ? n.short : n.label}</span>
                  </span>
                  {c > 0 ? (
                    <Badge
                      variant="outline"
                      className={cn('h-4 px-1.5 text-[10px]', n.name === 'home' && 'sb-count--needs-you')}
                      data-testid={n.name === 'home' ? 'inbox-count' : undefined}
                      data-needs-you={n.name === 'home' || undefined}
                    >
                      {c}
                    </Badge>
                  ) : variant === 'side' ? (
                    <span className="font-mono text-[10px] text-muted-foreground">{n.key}</span>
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

          <div className="sb-section--repos flex flex-col gap-1" data-testid="sidebar-repos">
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

            {groups.length === 0 ? (
              props.opencodeDown ? null : (
                <p className="px-2 py-1 text-xs text-muted-foreground">
                  {props.available === false
                    ? 'Sessions unavailable'
                    : props.available === null
                      ? 'Connecting…'
                      : 'No live sessions'}
                </p>
              )
            ) : (
              <RepoTree
                groups={groups}
                model={model}
                panes={panes}
                variant={variant}
                collapsedRepos={collapsedRepos}
                onToggleRepo={toggleRepo}
                unreadAgy={props.unreadAgy}
                unreadTargets={props.unreadTargets}
                unseenTurnRefs={props.unseenTurnRefs}
                onMarkTurnSeen={props.onMarkTurnSeen}
                mutedLeads={props.mutedLeads}
                onToggleMuteLead={props.onToggleMuteLead}
                onOpenSession={props.onOpenSession}
                onNudge={props.onNudge}
                onReview={props.onReview}
                onPeek={props.onPeek}
                onSettleAgy={props.onSettleAgy}
                onUnsettleAgy={props.onUnsettleAgy}
                onSnoozeAgy={props.onSnoozeAgy}
                onDeleteAgySession={props.onDeleteAgySession}
              />
            )}
          </div>

          {variant === 'sheet' && (
            <>
              {slotMapNode}
              <UsageCard
                usage={props.usage}
                refreshing={props.usageRefreshing}
                onRefresh={props.onRefreshUsage}
                agyAccounts={props.agyAccounts}
                switchingAgyAccount={props.switchingAgyAccount}
                agySwitchError={props.agySwitchError}
                onSwitchAgyAccount={props.onSwitchAgyAccount}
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
                agyAccounts={props.agyAccounts}
                switchingAgyAccount={props.switchingAgyAccount}
                agySwitchError={props.agySwitchError}
                onSwitchAgyAccount={props.onSwitchAgyAccount}
                onOpenUsage={() => props.onNavigate({ name: 'fleet', tab: 'usage' })}
              />
            )}
          </>
        )}

        <div className="flex shrink-0 items-center justify-between gap-1 border-t border-sidebar-border px-2 py-1.5 text-[11px]">
          <HostStatusPopover
            live={props.live}
            variant={variant}
            usage={props.usage}
            usageLoading={props.usageRefreshing}
            onRefreshUsage={props.onRefreshUsage}
            agyAccounts={props.agyAccounts}
            switchingAgyAccount={props.switchingAgyAccount}
            agySwitchError={props.agySwitchError}
            onSwitchAgyAccount={props.onSwitchAgyAccount}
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
                      <kbd className="font-mono text-[10px]">⌘K ⌘B</kbd>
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
              title="Enroll a passkey"
              aria-label="Enroll a passkey"
              onClick={props.onEnroll}
            >
              <Fingerprint size={12} />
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
  )
}
