import { useEffect, useState, type ReactNode } from 'react'
import {
  Activity,
  BellOff,
  Check,
  ChevronRight,
  Cloud,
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
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Separator } from '@/components/ui/separator'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import type { Route, RouteName } from '../app/route'
import type { AgyAccountsResponse, LeadRow, ReviewTarget, TelemetryOverdueRoute, WorkerSession, UsageResponse } from '../types'
import {
  isLive,
  leadBase,
  targetLabel,
  visibleWorkers,
  workerHostTag,
  workerKey,
  type PaneSide,
  type SessionModel,
} from '../sessions/model'
import type { Panes } from '../sessions/usePanes'
import { RowMenu, type MenuItem } from './RowMenu'
import { OverdueNudges } from './OverdueNudges'
import { overdueHash } from '../lib/telemetryModel'
import { parseHash } from '../app/route'
import { Emblem } from './Emblem'
import { HostStatusPopover } from './HostStatusPopover'
import { UsageCard } from './UsageCard'
import { ModelQualityCard } from './ModelQualityCard'
import { QuotaPoolCard } from './QuotaPoolCard'
import { formatPT } from '../utils/time'
import {
  SLOT_MAP_MIN_TILES,
  SLOT_MAP_QUERY,
  TALL_QUERY,
  buildSlotTiles,
  collectSlotSources,
  loadWorkerExpandPrefs,
  saveWorkerExpandPrefs,
  workerAttentionReason,
  workersExpandedFor,
  type SidebarLeadChair,
  type SidebarRailModel,
  type WorkerExpandPrefs,
} from './sidebarRailModel'
import { useMediaQuery } from '../hooks/useMediaQuery'
import type { TargetTurnRef } from '../hooks/sessionNotificationModel'

const MORE_OPEN_KEY = 'amaryl.sidebar.more.open.v1'

function loadMoreOpen(): boolean {
  try {
    return window.localStorage.getItem(MORE_OPEN_KEY) === '1'
  } catch {
    return false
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
  const { variant, route, model, rail, panes, collapsed } = props
  const [workingOpen, setWorkingOpen] = useState(false)
  const [settledOpen, setSettledOpen] = useState(false)
  const [moreOpen, setMoreOpen] = useState<boolean>(loadMoreOpen)
  const [workerPrefs, setWorkerPrefs] = useState<WorkerExpandPrefs>(() => loadWorkerExpandPrefs())
  const [idleWorkersExpanded, setIdleWorkersExpanded] = useState<Record<string, boolean>>({})
  // Height tiers update on mount and viewport resize only (matchMedia change),
  // never on live session/worker data updates.
  const tallSidebar = useMediaQuery(TALL_QUERY)
  const slotMapTier = useMediaQuery(SLOT_MAP_QUERY)

  useEffect(() => {
    try {
      window.localStorage.setItem(MORE_OPEN_KEY, moreOpen ? '1' : '0')
    } catch {
      /* ignore */
    }
  }, [moreOpen])

  const inSession = route.name === 'session'
  const selected = (key: string) => inSession && panes.badge(key) !== null
  const isNavActive = (name: RouteName) =>
    route.name === name || (name === 'home' && route.name === 'needs')
  const count = (name: RouteName) => (name === 'home' ? props.needsCount : name === 'issues' ? props.triageCount : 0)

  const toggleWorkers = (leadKey: string, currentlyExpanded: boolean) => {
    const next = !currentlyExpanded
    setWorkerPrefs((prev) => {
      const updated = { ...prev, [leadKey]: next }
      saveWorkerExpandPrefs(updated)
      return updated
    })
  }

  const toggleIdleWorkers = (leadKey: string) => {
    setIdleWorkersExpanded((prev) => ({ ...prev, [leadKey]: !prev[leadKey] }))
  }

  const renderMarkSeenButton = (refs: TargetTurnRef[], label: string) => {
    if (refs.length === 0 || !props.onMarkTurnSeen) return null
    return (
      <button
        type="button"
        className={cn(
          'inline-flex size-5 max-sm:size-6 shrink-0 cursor-pointer items-center justify-center rounded-sm border-0 bg-transparent text-muted-foreground opacity-0 transition-opacity hover:bg-sidebar-accent hover:text-[var(--color-accent-ink)] focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring group-hover:opacity-100 group-focus-within:opacity-100',
          variant === 'sheet' && 'opacity-100',
        )}
        data-testid="mark-turn-seen"
        data-target={refs[0].targetName}
        title="Mark turn seen"
        aria-label={`Mark ${label} turn seen`}
        onClick={(e) => {
          e.stopPropagation()
          for (const ref of refs) {
            props.onMarkTurnSeen?.(ref)
          }
        }}
      >
        <Check size={12} />
      </button>
    )
  }

  const sessionMenu = (t: ReviewTarget, chair?: SidebarLeadChair): MenuItem[] => {
    const peer = chair?.agy || model.agyPeer(t.target_name)
    const lead = model.leadRow(t.target_name)
    const muted = Boolean(props.mutedLeads?.has(t.target_name))
    const items: MenuItem[] = [
      {
        label: 'Open on the right',
        hint: '⇧click',
        onSelect: () => props.onOpenSession(t.target_name, 'right', undefined, undefined, { preferWeb: true }),
      },
      {
        label: `Open ${peer ? targetLabel(peer.target_name) : 'agy'}`,
        onSelect: () => peer && props.onOpenSession(peer.target_name, 'right'),
        disabled: !peer,
      },
      ...(chair?.agyOnly && t.session_url
        ? [
            {
              label: 'Open OpenCode',
              onSelect: () => props.onOpenSession(t.target_name, 'left', undefined, undefined, { preferWeb: true }),
            },
          ]
        : []),
      { label: 'Ask for a review', onSelect: () => props.onReview(t.target_name) },
      { label: 'Nudge on current Bead', onSelect: () => lead && props.onNudge(lead), disabled: !lead?.current },
      { label: 'Peek at terminal', onSelect: () => props.onPeek(peer?.target_name || t.target_name), disabled: !peer },
    ]
    if (props.onToggleMuteLead) {
      items.push({
        label: muted ? 'Unmute alerts' : 'Mute alerts',
        onSelect: () => props.onToggleMuteLead?.(t.target_name),
      })
    }
    const unseenWeb = !isLive(t.state) ? props.unseenTurnRefs?.get(t.target_name) : undefined
    const unseenPeer = peer && !isLive(peer.state) ? props.unseenTurnRefs?.get(peer.target_name) : undefined
    if (props.onMarkTurnSeen && (unseenWeb || unseenPeer)) {
      items.push({
        label: 'Mark turn seen',
        onSelect: () => {
          if (unseenWeb) props.onMarkTurnSeen?.(unseenWeb)
          if (unseenPeer) props.onMarkTurnSeen?.(unseenPeer)
        },
      })
    }
    return items
  }

  const agyMenuForTarget = (t: ReviewTarget, depth: number, opts?: { settled?: boolean; snoozedUntil?: number }): MenuItem[] => {
    const isAcp = t.delivery_mode === 'agy-acp'
    const menu: MenuItem[] = [
      { label: 'Open on the right', hint: '⇧click', onSelect: () => props.onOpenSession(t.target_name, 'right') },
    ]
    if (!isAcp) {
      menu.push({ label: 'Peek at terminal', onSelect: () => props.onPeek(t.target_name) })
    }
    if (isAcp && depth === 0) {
      if (opts?.settled || opts?.snoozedUntil) {
        if (props.onUnsettleAgy) {
          menu.push({ label: 'Restore to active', onSelect: () => props.onUnsettleAgy?.(t.target_name) })
        }
      } else {
        if (props.onSettleAgy) {
          menu.push({ label: 'Settle (hide)', onSelect: () => props.onSettleAgy?.(t.target_name) })
        }
        if (props.onSnoozeAgy) {
          menu.push({ label: 'Snooze 15m', onSelect: () => props.onSnoozeAgy?.(t.target_name, 15) })
          menu.push({ label: 'Snooze 1h', onSelect: () => props.onSnoozeAgy?.(t.target_name, 60) })
        }
      }
      if (t.adhoc && props.onDeleteAgySession) {
        menu.push({ label: 'Close & remove', onSelect: () => props.onDeleteAgySession?.(t.target_name) })
      }
    }
    const unseenRef = !isLive(t.state) ? props.unseenTurnRefs?.get(t.target_name) : undefined
    if (props.onMarkTurnSeen && unseenRef) {
      menu.push({
        label: 'Mark turn seen',
        onSelect: () => props.onMarkTurnSeen?.(unseenRef),
      })
    }
    return menu
  }

  const row = (opts: {
    key: string
    label: string
    dot: ReactNode
    depth?: number
    menu?: MenuItem[]
    title?: string
    onOpen: (side: PaneSide) => void
    sessionRow?: boolean
    selectedOverride?: boolean
    agy?: boolean
    mutedRow?: boolean
    attention?: boolean
    extra?: ReactNode
  }) => {
    const depth = opts.depth || 0
    const isSelected = opts.selectedOverride ?? selected(opts.key)
    return (
      <div
        key={opts.key}
        className={cn(
          depth ? 'sb-child am-row pl-5' : 'sb-lead am-row pl-2',
          'group flex h-7 max-sm:min-h-10 cursor-pointer items-center justify-between gap-1 rounded-md pr-1 text-[12.5px] transition-colors',
          isSelected
            ? 'bg-sidebar-accent text-sidebar-accent-foreground'
            : 'text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground',
          opts.mutedRow && !isSelected && 'opacity-70',
          opts.attention && !isSelected && 'bg-[var(--attn-bg)] text-[var(--color-attn)]',
        )}
        data-depth={depth}
        data-agy={opts.agy || undefined}
        data-muted={opts.mutedRow || undefined}
        data-attention={opts.attention || undefined}
        data-selected={isSelected}
        title={opts.title}
        onClick={(e) => opts.onOpen(e.shiftKey ? 'right' : 'left')}
      >
        <button
          type="button"
          className="am-row__open flex min-w-0 flex-1 cursor-pointer items-center gap-2 border-0 bg-transparent p-0 text-left font-inherit text-inherit focus-visible:outline-none"
          data-session-row={opts.sessionRow ? '' : undefined}
          aria-current={isSelected || undefined}
        >
          {opts.dot}
          <span className="truncate text-[12.5px] font-medium text-inherit">{opts.label}</span>
        </button>
        <span className="inline-flex shrink-0 items-center gap-1">
          {opts.extra}
          {opts.menu && variant === 'side' && (
            <span className="opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
              <RowMenu label={opts.label} items={opts.menu} />
            </span>
          )}
        </span>
      </div>
    )
  }

  const agyRow = (t: ReviewTarget, depth: number, opts?: { settled?: boolean; snoozedUntil?: number }) => {
    const isAcp = t.delivery_mode === 'agy-acp'
    const menu = agyMenuForTarget(t, depth, opts)
    const working = t.state === 'working'
    const stopped = t.state === 'exited' || t.state === 'error'
    const unread = Boolean(props.unreadAgy?.has(t.target_name) || props.unreadTargets?.has(t.target_name))
    const unseenRef = !working ? props.unseenTurnRefs?.get(t.target_name) : undefined
    const ptStamp = formatPT(t.updated_at)
    const tone = working ? 'live' : stopped ? 'risk' : unread ? 'unread' : 'agy'
    const rowLabel = depth ? 'agy' : t.session_title || targetLabel(t.target_name)
    return row({
      key: t.target_name,
      label: rowLabel,
      depth,
      agy: true,
      dot: (
        <span
          className={cn('size-1.5 shrink-0 rounded-full', statusDotClass(tone))}
          aria-label={unread ? 'unread update' : t.state || undefined}
        />
      ),
      title: `${targetLabel(t.target_name)} · ${t.state || 'unknown'}${ptStamp ? ` · ${ptStamp}` : ''}${unread ? ' · new reply' : ''}${isAcp ? ' · native ACP' : ' · keeps running in Rex'}`,
      extra:
        stopped || opts?.snoozedUntil || isAcp || unseenRef ? (
          <>
            {renderMarkSeenButton(unseenRef ? [unseenRef] : [], rowLabel)}
            {stopped ? (
              <Badge variant="risk" className="px-1 py-0 text-[10px]">
                {t.state}
              </Badge>
            ) : opts?.snoozedUntil ? (
              <span className="font-mono text-[10px] text-muted-foreground">zzz</span>
            ) : isAcp ? (
              <Badge variant="accent" className="px-1 py-0 text-[10px]">
                {unread ? 'new' : 'Neon'}
              </Badge>
            ) : null}
          </>
        ) : undefined,
      menu,
      onOpen: (side) => props.onOpenSession(t.target_name, side),
    })
  }

  const renderWorkerRow = (w: WorkerSession, depth: number, mutedRow = false) => {
    const wKey = workerKey(w)
    const workerPt = formatPT(w.updated_at)
    const attentionReason = workerAttentionReason(w)
    const workerAttn = Boolean(attentionReason)
    const workerUnread = Boolean(!w.active && props.unreadTargets?.has(wKey))
    const unseenRef = !w.active ? props.unseenTurnRefs?.get(wKey) : undefined
    const hostTag = workerHostTag(w)
    const tone = workerAttn ? 'attn' : w.active ? 'live' : workerUnread ? 'unread' : 'idle'
    const workerName = model.workerLabel(w)
    return row({
      key: wKey,
      label: workerName,
      depth,
      mutedRow,
      attention: workerAttn,
      dot: <span className={cn('size-1.5 shrink-0 rounded-full', statusDotClass(tone))} />,
      title: `${w.title || workerName} · ${workerAttn ? `needs ${attentionReason}` : w.active ? 'running' : workerUnread ? 'finished turn' : 'recent'}${hostTag ? ` · ${hostTag}` : ''}${workerPt ? ` · ${workerPt}` : ''}`,
      extra:
        hostTag || workerAttn || unseenRef ? (
          <>
            {renderMarkSeenButton(unseenRef ? [unseenRef] : [], workerName)}
            {hostTag && (
              <span className="max-w-16 truncate rounded-sm border border-border bg-muted px-1 font-mono text-[10px] text-muted-foreground" title={hostTag}>
                {hostTag}
              </span>
            )}
            {workerAttn && (
              <Badge variant="attn" className="px-1 py-0 text-[10px]">
                {attentionReason}
              </Badge>
            )}
          </>
        ) : undefined,
      menu: [
        {
          label: 'Open on the right',
          hint: '⇧click',
          onSelect: () => props.onOpenSession(wKey, 'right', workerName, w.session_url),
        },
        ...(props.onMarkTurnSeen && unseenRef
          ? [
              {
                label: 'Mark turn seen',
                onSelect: () => props.onMarkTurnSeen?.(unseenRef),
              },
            ]
          : []),
      ],
      onOpen: (side) => props.onOpenSession(wKey, side, workerName, w.session_url),
    })
  }

  const renderChairNode = (chair: SidebarLeadChair, idx: number, inPrimary: boolean) => {
    const web = chair.web
    const agy = chair.agy
    const primary = web || agy!
    const muted = Boolean(props.mutedLeads?.has(chair.key) || (web && props.mutedLeads?.has(web.target_name)))
    const pt = formatPT(primary.updated_at || agy?.updated_at)
    const leadAttn = chair.needsAttention
    const workersExpanded = workersExpandedFor(chair.key, tallSidebar, chair.activeWorkers.length, workerPrefs)
    const attentionWorkers = tallSidebar && !workersExpanded ? chair.attentionWorkers : []
    const showIdleWorkers = Boolean(idleWorkersExpanded[chair.key])
    const agyPt = formatPT(agy?.updated_at)
    const agyWorking = Boolean(agy && isLive(agy.state))
    const agyStopped = Boolean(agy && (agy.state === 'exited' || agy.state === 'error'))
    const agyUnread = chair.agyUnread
    const agySelected = Boolean(agy && selected(agy.target_name))
    const leadSelected = Boolean(
      (web && selected(web.target_name)) ||
        (agy && inSession && (panes.panes.left.targetName === agy.target_name || (!web && selected(agy.target_name)))),
    )

    const agyTone = agyWorking ? 'live' : agyStopped ? 'risk' : agyUnread ? 'unread' : 'agy'
    const agyBadge = agy ? (
      <button
        type="button"
        className={cn(
          'inline-flex h-5 cursor-pointer items-center gap-1 rounded-sm border px-1.5 text-[10.5px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
          agySelected
            ? 'border-[var(--color-accent-border)] bg-[var(--accent-bg)] text-foreground'
            : agyUnread
              ? 'border-[var(--accent-ink-line)] bg-[var(--accent-ink-bg)] text-[var(--color-accent-ink)]'
              : 'border-border bg-muted text-muted-foreground hover:border-input hover:bg-accent hover:text-foreground',
        )}
        data-testid="lead-agy-pill"
        data-state={agyWorking ? 'working' : agyStopped ? 'risk' : agyUnread ? 'unread' : 'idle'}
        data-selected={agySelected || undefined}
        title={`${targetLabel(agy.target_name)} · ${agy.state || 'unknown'}${agyPt ? ` · ${agyPt}` : ''}${agyUnread ? ' · new reply' : ''}`}
        aria-label={`Open ${chair.label} agy (${agyUnread ? 'new reply' : agy.state || 'idle'})`}
        onClick={(e) => {
          e.stopPropagation()
          props.onOpenSession(agy.target_name, e.shiftKey ? 'right' : 'left')
        }}
      >
        <span className={cn('size-1.5 shrink-0 rounded-full', statusDotClass(agyTone))} aria-hidden />
        <span>{agyUnread ? 'new' : 'agy'}</span>
      </button>
    ) : null

    const workerChip =
      chair.totalWorkers > 0 ? (
        <button
          type="button"
          className={cn(
            'inline-flex h-5 cursor-pointer items-center gap-1 rounded-sm border px-1 font-mono text-[10.5px] tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
            chair.attentionWorkers.length > 0
              ? 'border-[var(--attn-border)] bg-[var(--attn-bg)] text-[var(--color-attn)] hover:border-input'
              : 'border-border bg-muted text-muted-foreground hover:border-input hover:bg-accent hover:text-foreground',
          )}
          data-testid="worker-expand-chip"
          data-running={chair.activeWorkers.some((w) => Boolean(w.active)) ? 'true' : undefined}
          data-attention={chair.attentionWorkers.length > 0 ? 'true' : undefined}
          aria-expanded={workersExpanded}
          aria-label={`${workersExpanded ? 'Collapse' : 'Expand'} ${chair.totalWorkers} ${chair.totalWorkers === 1 ? 'worker' : 'workers'} for ${chair.label}`}
          title={`${chair.attentionWorkers.length} need attention · ${chair.activeWorkers.length} running · ${chair.idleWorkers.length} idle`}
          onClick={(e) => {
            e.stopPropagation()
            toggleWorkers(chair.key, workersExpanded)
          }}
        >
          <ChevronRight
            size={10}
            className={cn('transition-transform', workersExpanded && 'rotate-90')}
            data-open={workersExpanded || undefined}
          />
          {chair.attentionWorkers.length > 0 && (
            <span className={cn('size-1.5 rounded-full', statusDotClass('attn'))} aria-hidden />
          )}
          <span>{chair.totalWorkers}</span>
        </button>
      ) : null

    const menu = web ? sessionMenu(web, chair) : agyMenuForTarget(agy!, 0)
    const leadTone = leadAttn ? 'attn' : chair.isWorking ? 'live' : chair.webUnread ? 'unread' : 'idle'
    const chairUnseenRefs: TargetTurnRef[] = []
    if (web && !isLive(web.state)) {
      const ref = props.unseenTurnRefs?.get(web.target_name)
      if (ref) chairUnseenRefs.push(ref)
    }
    if (agy && !agyWorking) {
      const ref = props.unseenTurnRefs?.get(agy.target_name)
      if (ref) chairUnseenRefs.push(ref)
    }

    return (
      <div className="sb-node flex flex-col gap-0.5" key={chair.key} data-lead-chair={chair.label}>
        {row({
          key: chair.key,
          label: chair.label,
          selectedOverride: leadSelected,
          dot: (
            <span
              className={cn('size-1.5 shrink-0 rounded-full', statusDotClass(leadTone))}
              aria-label={leadAttn ? 'needs attention' : chair.isWorking ? 'working' : chair.webUnread ? 'unread update' : 'idle'}
            />
          ),
          sessionRow: inPrimary && Boolean(web?.session_url || agy),
          title: `${primary.session_title || chair.label}${leadAttn ? ` · needs ${web?.needs_attention || agy?.needs_attention || 'attention'}` : ''}${chair.webUnread ? ' · finished turn' : ''}${pt ? ` · Last msg ${pt}` : ''}${muted ? ' · alerts muted' : ''}${inPrimary && idx < 5 ? ` · ${idx + 1} or ⌥${idx + 1}` : ''}`,
          extra: (
            <>
              {renderMarkSeenButton(chairUnseenRefs, chair.label)}
              {muted && <BellOff size={10} className="text-muted-foreground" aria-label="Muted" />}
              {web?.needs_attention && (
                <Badge variant="attn" className="px-1 py-0 text-[10px]">
                  {web.needs_attention === 'permission' ? 'perm' : 'input'}
                </Badge>
              )}
              {workerChip}
              {agyBadge}
              {inPrimary && idx < 5 && !web?.needs_attention && (
                <span className="font-mono text-[10px] text-muted-foreground">{idx + 1}</span>
              )}
            </>
          ),
          menu,
          onOpen: (side) => props.onOpenSession(chair.defaultOpenTarget, side, chair.label),
        })}
        {attentionWorkers.length > 0 && (
          <div className="flex flex-col gap-0.5" data-testid={`workers-attention-${chair.label}`}>
            {attentionWorkers.map((w) => renderWorkerRow(w, 1))}
          </div>
        )}
        {workersExpanded && chair.totalWorkers > 0 && (
          <div className="flex flex-col gap-0.5" data-testid={`workers-list-${chair.label}`}>
            {chair.activeWorkers.map((w) => renderWorkerRow(w, 1))}
            {chair.idleWorkers.length > 0 &&
              (chair.activeWorkers.length === 0 || showIdleWorkers ? (
                chair.idleWorkers.map((w) => renderWorkerRow(w, 1, true))
              ) : (
                <button
                  type="button"
                  className="cursor-pointer rounded-sm py-1 pl-6 text-left text-[11px] text-muted-foreground transition-colors hover:bg-sidebar-accent/50 hover:text-foreground"
                  data-testid="show-idle-workers"
                  onClick={() => toggleIdleWorkers(chair.key)}
                >
                  Show {chair.idleWorkers.length} idle
                </button>
              ))}
          </div>
        )}
      </div>
    )
  }

  const renderRemoteGroup = (group: ReviewTarget) => {
    const workers = visibleWorkers(group)
    if (workers.length === 0) return null
    return (
      <div className="sb-node flex flex-col gap-0.5" key={group.target_name}>
        {workers.map((w) => renderWorkerRow(w, 0))}
      </div>
    )
  }

  const renderCfHarnessRow = (t: ReviewTarget) =>
    row({
      key: t.target_name,
      label: t.session_title || targetLabel(t.target_name),
      dot: <Cloud size={12} className="shrink-0 text-[var(--color-accent-ink)]" aria-hidden />,
      title: `${t.session_title || t.target_name} · Cloudflare Native · Read-Only · 0 Host RAM (⇧click for right split)`,
      extra: (
        <Badge variant="accent" className="px-1 py-0 text-[10px]">
          CF · RO
        </Badge>
      ),
      menu: [
        {
          label: 'Open on the right',
          hint: '⇧click',
          onSelect: () => props.onOpenSession(t.target_name, 'right', t.session_title || t.target_name),
        },
        {
          label: 'Open on the left',
          onSelect: () => props.onOpenSession(t.target_name, 'left', t.session_title || t.target_name),
        },
      ],
      onOpen: (side) => props.onOpenSession(t.target_name, side, t.session_title || t.target_name),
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
                    {n.name === 'home' && props.needsCount > 0 && (
                      <span className="absolute -top-0.5 -right-0.5 min-w-3.5 rounded-sm bg-destructive px-0.5 text-center font-mono text-[9px] font-semibold leading-3.5 text-destructive-foreground tabular-nums">
                        {props.needsCount}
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

          {rail.primaryLeads.map((chair) => {
            const vis = model.visual(chair.key)
            const isSel = selected(chair.key) || (chair.agy ? selected(chair.agy.target_name) : false)
            return (
              <Tooltip key={chair.key}>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className={cn(
                      'relative size-8 text-muted-foreground hover:bg-sidebar-accent hover:text-foreground',
                      isSel && 'bg-sidebar-accent text-foreground',
                    )}
                    data-selected={isSel}
                    onClick={(e) =>
                      props.onOpenSession(chair.defaultOpenTarget, e.shiftKey ? 'right' : 'left', chair.label)
                    }
                  >
                    <span className="oc-glyph" data-tone={vis.tone}>
                      {vis.glyph}
                    </span>
                    {chair.isWorking ? (
                      <span className="absolute right-1 bottom-1 size-1.5 rounded-full bg-[var(--color-live)]" />
                    ) : (chair.agyUnread || chair.webUnread || chair.hasUnreadWorker) ? (
                      <span
                        className="absolute right-1 bottom-1 size-1.5 rounded-full bg-[var(--color-accent-ink)]"
                        aria-label="unread update"
                      />
                    ) : null}
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="right">{chair.label}</TooltipContent>
              </Tooltip>
            )
          })}

          <div className="mt-auto" />
          <span
            className={cn(
              'mb-1 size-2 rounded-full',
              props.live ? 'bg-[var(--color-live)]' : 'bg-[var(--color-attn)] animate-pulse',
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
          variant === 'side' ? 'w-[236px] border-r border-sidebar-border' : 'w-full',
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
                      variant={n.name === 'home' ? 'risk' : 'outline'}
                      className="h-4 px-1.5 text-[10px]"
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

          <div className="sb-section--leads flex flex-col gap-1">
            <div className="flex items-center justify-between px-2 py-0.5 text-[10.5px] font-semibold tracking-wider text-muted-foreground uppercase">
              <span>Leads</span>
              {rail.config.collapse_secondary_sections && props.onNewAgyTask && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-5 max-sm:size-7 text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
                  title="New Neon sub-task"
                  aria-label="New Neon sub-task"
                  onClick={props.onNewAgyTask}
                >
                  <Plus size={12} />
                </Button>
              )}
            </div>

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

            {rail.primaryLeads.length === 0 &&
            rail.primaryRemoteGroups.length === 0 &&
            rail.visibleAdhocAgy.length === 0 &&
            rail.moreCount === 0 ? (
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
              <div className="sb-tree flex flex-col gap-0.5">
                {rail.primaryLeads.map((chair, i) => renderChairNode(chair, i, true))}
                {rail.primaryRemoteGroups.map((group) => renderRemoteGroup(group))}
                {rail.visibleAdhocAgy.map((t) => agyRow(t, 0))}
                {rail.moreCount > 0 && (
                  <Collapsible open={moreOpen} onOpenChange={setMoreOpen} className="mt-1 flex flex-col gap-0.5">
                    <CollapsibleTrigger asChild>
                      <button
                        type="button"
                        className="flex h-6 max-sm:min-h-9 w-full cursor-pointer items-center gap-1.5 rounded-md px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-sidebar-accent/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                        data-testid="sidebar-more-toggle"
                        aria-expanded={moreOpen}
                      >
                        <ChevronRight
                          size={11}
                          className={cn('transition-transform', moreOpen && 'rotate-90')}
                          data-open={moreOpen || undefined}
                        />
                        <span>More</span>
                        <span className="font-mono text-[10.5px] tabular-nums">({rail.moreCount})</span>
                        {rail.moreHasWorking && (
                          <span className={cn('size-1.5 rounded-full', statusDotClass('live'))} aria-label="working in more" />
                        )}
                        {!rail.moreHasWorking && rail.moreHasUnread && (
                          <span className={cn('size-1.5 rounded-full', statusDotClass('unread'))} aria-label="unread in more" />
                        )}
                      </button>
                    </CollapsibleTrigger>
                    <CollapsibleContent>
                      {moreOpen && (
                        <div className="sb-tree flex flex-col gap-0.5 pt-0.5" data-testid="sidebar-more-list">
                          {rail.secondaryLeads.map((chair, idx) => renderChairNode(chair, idx, false))}
                          {rail.agyOnlyOpenCodeFallbacks.map((t) => {
                            const fallbackWorking = isLive(t.state)
                            const fallbackUnread = Boolean(!fallbackWorking && props.unreadTargets?.has(t.target_name))
                            const fallbackUnseen = !fallbackWorking ? props.unseenTurnRefs?.get(t.target_name) : undefined
                            const fallbackLabel = `${leadBase(t.target_name)} · OpenCode`
                            return row({
                              key: `more-oc:${t.target_name}`,
                              label: fallbackLabel,
                              selectedOverride: selected(t.target_name),
                              dot: (
                                <span
                                  className={cn(
                                    'size-1.5 shrink-0 rounded-full',
                                    statusDotClass(fallbackWorking ? 'live' : fallbackUnread ? 'unread' : 'idle'),
                                  )}
                                />
                              ),
                              title: `${t.session_title || leadBase(t.target_name)} · OpenCode`,
                              extra: fallbackUnseen ? renderMarkSeenButton([fallbackUnseen], fallbackLabel) : undefined,
                              menu: sessionMenu(t),
                              onOpen: (side) =>
                                props.onOpenSession(t.target_name, side, undefined, undefined, { preferWeb: true }),
                            })
                          })}
                          {rail.secondaryRemoteGroups.map((group) => renderRemoteGroup(group))}
                          {rail.secondaryAgy.map((t) => agyRow(t, 0))}
                          {rail.secondaryCfHarness.map((t) => renderCfHarnessRow(t))}
                        </div>
                      )}
                    </CollapsibleContent>
                  </Collapsible>
                )}
              </div>
            )}
          </div>

          {!rail.config.collapse_secondary_sections &&
            (rail.uncollapsedAgy.length > 0 || props.onNewAgyTask) &&
            (() => {
              const now = Date.now()
              const activeAgy: ReviewTarget[] = []
              const workingAgy: ReviewTarget[] = []
              const tuckedAgy: { target: ReviewTarget; settled: boolean; snoozedUntil?: number }[] = []
              for (const t of rail.uncollapsedAgy) {
                const unread = Boolean(props.unreadAgy?.has(t.target_name) || props.unreadTargets?.has(t.target_name))
                const hasUnseen = unread || Boolean(props.unseenTurnRefs?.has(t.target_name))
                const isSettled = Boolean(props.settledAgy?.has(t.target_name)) && !hasUnseen
                const snoozeUntil = props.snoozedAgy?.[t.target_name]
                const isSnoozed = Boolean(snoozeUntil && snoozeUntil > now) && !hasUnseen
                if (isSettled || isSnoozed) {
                  tuckedAgy.push({ target: t, settled: isSettled, snoozedUntil: isSnoozed ? snoozeUntil : undefined })
                } else if (t.state === 'working') {
                  workingAgy.push(t)
                } else {
                  activeAgy.push(t)
                }
              }
              activeAgy.sort((a, b) => {
                const rank = (x: ReviewTarget) =>
                  x.state === 'error' ? 0 : props.unreadAgy?.has(x.target_name) ? 1 : 2
                return rank(a) - rank(b)
              })
              return (
                <div className="flex flex-col gap-1">
                  <div className="flex items-center justify-between px-2 py-0.5 text-[10.5px] font-semibold tracking-wider text-muted-foreground uppercase">
                    <span>Antigravity</span>
                    {props.onNewAgyTask && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="size-5 max-sm:size-7 text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
                        title="New Neon sub-task"
                        aria-label="New Neon sub-task"
                        onClick={props.onNewAgyTask}
                      >
                        <Plus size={12} />
                      </Button>
                    )}
                  </div>
                  {activeAgy.length > 0 && (
                    <div className="sb-tree flex flex-col gap-0.5">{activeAgy.map((t) => agyRow(t, 0))}</div>
                  )}
                  {workingAgy.length > 0 && (
                    <Collapsible open={workingOpen} onOpenChange={setWorkingOpen}>
                      <CollapsibleTrigger asChild>
                        <button
                          type="button"
                          className="flex h-6 w-full cursor-pointer items-center gap-1.5 rounded-md px-2 text-[11px] font-medium text-muted-foreground hover:bg-sidebar-accent/50 hover:text-foreground"
                          aria-expanded={workingOpen}
                        >
                          <ChevronRight size={11} className={cn('transition-transform', workingOpen && 'rotate-90')} />
                          <span className={cn('size-1.5 rounded-full', statusDotClass('live'))} aria-hidden />
                          <span>Working ({workingAgy.length})</span>
                        </button>
                      </CollapsibleTrigger>
                      <CollapsibleContent>
                        {workingOpen && (
                          <div className="sb-tree flex flex-col gap-0.5 pt-0.5">
                            {workingAgy.map((t) => agyRow(t, 0))}
                          </div>
                        )}
                      </CollapsibleContent>
                    </Collapsible>
                  )}
                  {tuckedAgy.length > 0 && (
                    <Collapsible open={settledOpen} onOpenChange={setSettledOpen}>
                      <CollapsibleTrigger asChild>
                        <button
                          type="button"
                          className="flex h-6 w-full cursor-pointer items-center gap-1.5 rounded-md px-2 text-[11px] font-medium text-muted-foreground hover:bg-sidebar-accent/50 hover:text-foreground"
                          aria-expanded={settledOpen}
                        >
                          <ChevronRight size={11} className={cn('transition-transform', settledOpen && 'rotate-90')} />
                          <span>Settled / Snoozed ({tuckedAgy.length})</span>
                        </button>
                      </CollapsibleTrigger>
                      <CollapsibleContent>
                        {settledOpen && (
                          <div className="sb-tree flex flex-col gap-0.5 pt-0.5">
                            {tuckedAgy.map(({ target, settled, snoozedUntil }) =>
                              agyRow(target, 0, { settled, snoozedUntil }),
                            )}
                          </div>
                        )}
                      </CollapsibleContent>
                    </Collapsible>
                  )}
                </div>
              )
            })()}

          {!rail.config.collapse_secondary_sections && rail.uncollapsedCfHarness.length > 0 && (
            <div className="flex flex-col gap-1">
              <div className="px-2 py-0.5 text-[10.5px] font-semibold tracking-wider text-muted-foreground uppercase">
                Cloudflare Native
              </div>
              <div className="sb-tree flex flex-col gap-0.5">
                {rail.uncollapsedCfHarness.map((t) => renderCfHarnessRow(t))}
              </div>
            </div>
          )}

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
