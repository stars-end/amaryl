import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import {
  Bell,
  BellOff,
  Check,
  ChevronDown,
  ChevronLeft,
  Copy,
  RefreshCw,
  Search,
  Settings,
  Terminal,
  PanelLeftOpen,
  Pin,
  PinOff,
  X,
} from 'lucide-react'
import { Panel, PanelGroup, PanelResizeHandle, type ImperativePanelHandle } from 'react-resizable-panels'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { useMediaQuery } from '../hooks/useMediaQuery'
import { WIDE_QUERY } from '../lib/feedDock'
import { cn } from '@/lib/utils'
import { AGY_ACP_PREFIX, CF_HARNESS_PREFIX, ConversationDeck, REX_TERMINAL_PREFIX } from '../components/ConversationDeck'
import { parseOpenCodeSessionUrl } from '../components/conversationDeckState'
import {
  isAgy,
  isCfHarness,
  isLive,
  leadBase,
  paneProblem,
  targetDisplayLabel,
  targetLabel,
  targetPaneUrl,
  workerHostTag,
  type PaneProblem,
  type PaneSide,
  type PaneState,
  type SessionModel,
} from './model'
import { LAYOUT_CHOICES, LEGACY_PANELS_AUTOSAVE_KEY as PANELS_AUTOSAVE_KEY, MAX_SLOTS, type LayoutChoice } from './paneSlots'
import { planQuad } from './quadLayout'
import type { Panes } from './usePanes'
import { PaneSessionSwitcher, titleRepeatsTrigger, triggerIdentity } from './PaneSessionSwitcher'
import { formatTriggerLabel, triggerDisplay, withTriggerDisplay } from './sessionSwitcherModel'
import { buildSwitcherList, pinnedGroups } from './sessionSwitcherModel'
import { PaneChromeContext, PaneMetaContext, PaneSessionSwitcherContext, type HandoffDraft, type PaneChrome } from './paneMeta'
import { createSlotMetaStore } from './paneMetaStore'
import type { OpenedSession } from './slotReducer'
import { paneIdentity } from './paneIdentity'
import { buildRepoGroups } from '../shell/sidebarRepoModel'
import { LayoutGlyph, PaneOverflowMenu, SlotUsageMeter } from './PaneChromeBits'
import type { SwitcherGroup, SwitcherRow } from './sessionSwitcherModel'
import { Drawer, DrawerContent, DrawerDescription, DrawerHeader, DrawerTitle } from '@/components/ui/drawer'

/**
 * Test-only mount probe. Lives inside each pane frame, which stays mounted per
 * slot index while only the inner conversation deck swaps: a sibling or outer
 * frame remount bumps its slot. The Playwright gate reads `window.__amarylMounts`
 * to prove slots 2-3 stayed mounted while another pane streamed or switched.
 * Inert outside tests.
 */
function MountProbe({ slot }: { slot: number }) {
  useEffect(() => {
    const w = window as unknown as { __amarylMounts?: Record<number, number> }
    w.__amarylMounts = { ...(w.__amarylMounts ?? {}), [slot]: (w.__amarylMounts?.[slot] ?? 0) + 1 }
  }, [slot])
  return null
}

/** Explicit segmented pill: 1 | 2x1 | 4x1 | 2x2, each with its geometric glyph. */
function LayoutSwitcher({
  value,
  onChange,
}: {
  value: LayoutChoice
  onChange: (choice: LayoutChoice) => void
}) {
  const isWide = useMediaQuery(WIDE_QUERY)
  const fourXOneTitle = '4x1 needs a wider window (at least 1800px)'
  const fourXOneTooltip = '4x1 needs a window at least 1800px wide'
  return (
    <div
      role="radiogroup"
      aria-label="Pane layout"
      data-testid="layout-switcher"
      className="inline-flex h-7 items-center rounded-full border border-border bg-muted p-0.5"
    >
      {LAYOUT_CHOICES.map((choice) => {
        const disabled = choice === '4x1' && !isWide
        const button = (
          <button
            key={disabled ? undefined : choice}
            type="button"
            role="radio"
            aria-checked={value === choice}
            data-testid={`layout-${choice}`}
            disabled={disabled}
            title={disabled ? fourXOneTitle : undefined}
            onClick={() => onChange(choice)}
            className={cn(
              'inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-full px-2.5 font-mono text-[11px] text-muted-foreground transition-colors hover:text-foreground',
              value === choice && 'bg-background font-semibold text-foreground shadow-sm',
              disabled && 'cursor-not-allowed',
            )}
          >
            <LayoutGlyph choice={choice} />
            {choice}
          </button>
        )
        if (!disabled) return button
        return (
          <Tooltip key={choice}>
            <TooltipTrigger asChild>
              <span data-testid="layout-4x1-disabled-wrapper" className="inline-flex cursor-not-allowed">
                {button}
              </span>
            </TooltipTrigger>
            <TooltipContent data-testid="layout-4x1-tooltip">{fourXOneTooltip}</TooltipContent>
          </Tooltip>
        )
      })}
    </div>
  )
}
import { FeedButton } from '../shell/FeedButton'
import { PushNotificationBell } from '../shell/PushNotificationControl'
import { RefreshButton } from '../shell/RefreshButton'
import type { WebPushHandle } from '../hooks/useWebPush'
import type { Appearance } from '../hooks/appearance'
import { ThemePicker } from '../shell/ThemePicker'
import { formatPT, formatPTTooltip } from '../utils/time'

interface Props {
  model: SessionModel
  panes: Panes
  available: boolean | null
  opencodeDown?: boolean
  onRestartOpencode?: () => void
  /** The Sessions route is on screen. */
  visible: boolean
  isPhone: boolean
  /**
   * While the Artifact pane shares the laptop workspace, only the focused session
   * pane shows beside it instead of squeezing the whole grid into the remaining
   * width. The grid state is untouched and returns when the pane closes.
   */
  singlePane?: boolean
  /**
   * The auto-follow pin carried by the Sessions toolbar while the Artifact pane is
   * closed: the pane's own header toggle is not mounted then, so this is the
   * persistent way to turn Always on back on. Null when the pane (or the route)
   * has no follow to offer.
   */
  followToggle?: { on: boolean; onChange: (on: boolean) => void } | null
  /**
   * The id of the focused session's message whose widgets the Artifact pane
   * beside the canvas is showing (its auto-follow): that one turn leaves them
   * out of its transcript rather than show them twice.
   */
  widgetsShownAsideId?: string | null
  onHome: () => void
  returnOrigin?: { label: string } | null
  onReturnBack?: () => void
  /** Phone: open the sidebar sheet (the full Sessions sheet). The header dropdown switches sessions. */
  onOpenSessions?: () => void
  needsCount?: number
  alertsCount?: number
  unreadFeed?: boolean
  unreadTargets?: Set<string>
  /** Sessions with an unread agy reply; the header dropdown badges them. */
  unreadAgy?: Set<string>
  onToggleFeed?: () => void
  onNeeds?: () => void
  onHandoff?: (draft: HandoffDraft) => void
  notificationsEnabled?: boolean
  chimeEnabled?: boolean
  webPush?: WebPushHandle
  onToggleNotifications?: () => void
  onToggleChime?: () => void
  refreshing?: boolean
  onRefresh?: (shiftKey: boolean) => void
  registerRefresher?: (fn: () => Promise<void>) => () => void
  /** Offered at ultrawide: open the four-slot layout. */
  onQuadToggle?: () => void
  /** Open the Cmd+K palette. */
  onSearch?: () => void
  /** Open the unified Settings dialog. */
  onSettings?: () => void
  /** "Discuss with agy" for a pane's lead: opens the agy discussion for that repo. */
  onDiscuss?: (targetName: string) => void
  /** Copy a session id to the clipboard. */
  onCopyId?: (id: string) => void
  /** Device-local colour scheme + pane tint (the top-bar picker shares the Shortcuts dialog hook). */
  appearance: Appearance
  onAppearanceChange: (patch: Partial<Appearance>) => void
}

// OpenCode switches to its phone layout below 768px; keep the conversation pane above that in Split.
const OPENCODE_MIN_PX = 780
// Narrower than this, a second pane cannot sit beside OpenCode, so it slides over the right edge instead.
const AGY_MIN_PX = 380
// Narrower than this the desktop toolbar sheds the layout switcher and the needs-you
// words so the three grid cells never spill into each other.
const TOOLBAR_COMPACT_PX = 760

export function SessionCanvas({
  model,
  panes,
  available,
  opencodeDown,
  onRestartOpencode,
  visible,
  isPhone,
  singlePane = false,
  followToggle = null,
  widgetsShownAsideId = null,
  onHome,
  returnOrigin = null,
  onReturnBack,
  onOpenSessions,
  needsCount = 0,
  alertsCount = 0,
  unreadFeed = false,
  unreadTargets,
  unreadAgy,
  onToggleFeed,
  onNeeds,
  onHandoff,
  notificationsEnabled = false,
  chimeEnabled = false,
  webPush,
  onToggleNotifications,
  onToggleChime,
  refreshing = false,
  onRefresh,
  registerRefresher,
  onSearch,
  onSettings,
  onDiscuss,
  onCopyId,
  appearance,
  onAppearanceChange,
}: Props) {
  // Per-slot metadata lives outside SessionCanvas state: token/usage ticks wake only
  // the tiny meter subscribed to their own slot, never the whole four-pane canvas.
  const metaStore = useMemo(() => createSlotMetaStore(4), [])
  const reportMeta = metaStore.reporters
  const rightRef = useRef<ImperativePanelHandle>(null)
  const canvasRef = useRef<HTMLDivElement>(null)
  const [canvasWidth, setCanvasWidth] = useState(0)
  const { paneCount, activePane, maximized } = panes
  const activeIndex = panes.activeSlot
  const maximizedSlot = panes.maximizedSlot
  // Repo hue is positional (palette by sidebar group order): the panes read it off the same groups.
  const repoHues = useMemo(() => {
    const out: Record<string, number> = {}
    const groups = buildRepoGroups({
      web: model.web,
      loneAgy: model.loneAgy,
      cfHarness: model.cfHarness,
      remotePoolGroups: model.remotePoolGroups,
      agyPeer: model.agyPeer,
      leadRow: model.leadRow,
      config: model.sidebar,
    })
    for (const g of groups) out[g.repo] = g.hue
    return out
  }, [model])

  useEffect(() => {
    const el = canvasRef.current
    if (!el) return
    const ro = new ResizeObserver(([entry]) => {
      const w = entry.contentRect.width
      if (w > 0) setCanvasWidth(w)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // Column widths come from the slots model (migrated from the v2 panel autosave).
  const defaultSizes: [number, number] =
    panes.layout.sizes && panes.layout.sizes.length === 2 ? [panes.layout.sizes[0], panes.layout.sizes[1]] : [65, 35]
  const overlay = !isPhone && paneCount === 2 && !maximized && canvasWidth > 0 && canvasWidth < OPENCODE_MIN_PX + AGY_MIN_PX
  const rightMin =
    paneCount === 2 && !isPhone && !overlay && canvasWidth > 0
      ? Math.min(70, Math.max(25, Math.ceil((AGY_MIN_PX / canvasWidth) * 100)))
      : 25
  const leftMin =
    paneCount === 2 && !isPhone && !overlay && canvasWidth > 0
      ? Math.min(70, Math.max(30, Math.ceil((OPENCODE_MIN_PX / canvasWidth) * 100)))
      : 30

  // Four-slot presets (ultrawide): equal tracks in a CSS grid of 4 or 2 columns.
  const quadPlan = useMemo(() => (panes.quad ? planQuad({ preset: panes.preset }) : null), [panes.quad, panes.preset])
  const quadOn = Boolean(quadPlan && !isPhone)
  const quad = quadOn && quadPlan ? quadPlan : null
  const layoutChoice: LayoutChoice =
    panes.layout.visible === 1 ? '1' : panes.layout.visible === 2 ? '2x1' : panes.preset === 'grid' ? '2x2' : '4x1'

  // Which slots are on screen comes from the slots model; the route visibility
  // and phone rules are layered on top here. Beside the Artifact pane on a laptop,
  // only the focused slot is on screen (the grid itself is left untouched).
  const single = singlePane && !isPhone
  // The toolbar's three cells share the canvas width. Beside the Artifact pane on a
  // laptop (singlePane) or in any narrow canvas the centered layout switcher and the
  // needs-you words give way so the right cluster never spills over the middle cell.
  const compactToolbar = single || (canvasWidth > 0 && canvasWidth < TOOLBAR_COMPACT_PX)
  const onScreen = (side: PaneSide | number) => {
    const index = typeof side === 'number' ? side : side === 'left' ? 0 : 1
    if (single) return visible && index === activeIndex
    return visible && panes.onScreenSlot(index) && (!isPhone || index === activeIndex)
  }

  useEffect(() => {
    const right = rightRef.current
    if (!right) return
    if (paneCount === 1) right.collapse()
    else right.expand()
  }, [paneCount])

  const describe = (side: PaneSide | number) => {
    const index = typeof side === 'number' ? side : side === 'left' ? 0 : 1
    const slot = panes.slots[index]
    const pane: PaneState = {
      targetName: slot?.targetName ?? '',
      url: slot?.url ?? null,
      ...(slot?.label ? { label: slot.label } : {}),
    }
    const target = pane.targetName ? model.byName.get(pane.targetName) : undefined
    const chromeName = pane.label || target?.session_title || targetLabel(pane.targetName)
    const worker = pane.targetName.startsWith('worker:')
    const workerObj = worker ? model.findWorker(pane.targetName)?.worker : undefined
    const agy = isAgy(target) || Boolean(pane.url?.startsWith(REX_TERMINAL_PREFIX) || pane.url?.startsWith(AGY_ACP_PREFIX))
    const acp = target?.delivery_mode === 'agy-acp' || Boolean(pane.url?.startsWith(AGY_ACP_PREFIX))
    const cfHarness = isCfHarness(target) || Boolean(pane.url?.startsWith(CF_HARNESS_PREFIX))
    const vis = worker ? { glyph: 'W', tone: 'emerald' } : model.visual(pane.targetName)
    const leadRow = model.leadRow(pane.targetName) || (worker ? model.workerLead(pane.targetName) : undefined)
    const identity = paneIdentity({
      targetName: pane.targetName,
      target,
      lead: leadRow
        ? ({
            repo: (leadRow as { repo?: string }).repo,
            role: (leadRow as { role?: string }).role,
            tone: (leadRow as { tone?: string }).tone,
            slug: (leadRow as { slug?: string }).slug,
            display_name: (leadRow as { display_name?: string }).display_name,
          } as const)
        : null,
      url: pane.url,
      tone: vis.tone,
      repoHues,
    })
    return {
      pane,
      target,
      worker,
      workerObj,
      workerHostTag: workerHostTag(workerObj),
      agy,
      acp,
      cfHarness,
      name: chromeName,
      titleRepeatsTrigger: titleRepeatsTrigger(chromeName, triggerIdentity(switcherList.rows, pane.targetName)),
      vis,
      identity,
      live: worker ? Boolean(workerObj?.active) : isLive(target?.state),
      updatedAt: worker ? workerObj?.updated_at : target?.updated_at,
      needsAttention: worker ? workerObj?.needs_attention : target?.needs_attention,
      attentionSummary: worker ? workerObj?.attention_summary : target?.attention_summary,
    }
  }

  // Per-slot chrome/callback identities are memoized so sibling panes keep referential
  // equality and do not re-render when another slot's state or metadata ticks.
  // More than one peer: a small picker names which one to open (and where).
  const [peerPicker, setPeerPicker] = useState<{ from: number; slot: number; grow: boolean; sessions: readonly OpenedSession[] } | null>(null)

  // The per-column dropdown (the only session switcher): one list for every header, rebuilt only
  // when the sessions or the layout change. Badges come from the same unread sets the sidebar uses.
  const [switcherOpen, setSwitcherOpen] = useState<number | null>(null)
  // Phone: the bottom sheet of every session (the open one's repo first) behind the title.
  const [repoSheetOpen, setRepoSheetOpen] = useState(false)
  // Below `md` the phone bar replaces the desktop pane headers. `phone` picks which surface mounts a
  // switcher, so exactly one trigger per slot exists at any width (they share the open state per slot).
  const switcherList = useMemo(
    () => buildSwitcherList(model, panes.layout, { unreadTargets, unreadAgy }),
    [model, panes.layout, unreadTargets, unreadAgy],
  )
  const switcherCtx = useMemo(
    () => ({
      list: switcherList,
      slotNames: panes.slots.map((s) => s?.targetName ?? ''),
      open: switcherOpen,
      setOpen: setSwitcherOpen,
      phone: isPhone,
      onPick: (slot: number, row: { key: string }) => {
        setSwitcherOpen(null)
        const target = model.byName.get(row.key) || model.findWorker(row.key)?.worker
        const url = target && 'session_url' in target ? target.session_url : null
        panes.switchIn(slot, row.key, url, model.byName.get(row.key)?.session_title)
      },
    }),
    [switcherList, switcherOpen, isPhone, panes.switchIn, panes.slots, model],
  )

  // Open peer: the peers of the pane's lead (its agy buddy, or the web side of an agy pane),
  // planned through the same reducer rules as a click. A peer already on screen is a focus.
  const openPeer = useCallback((index: number) => {
    const slot = panes.slots[index]
    if (!slot?.targetName) return
    const target = model.byName.get(slot.targetName)
    if (!target) return
    const names: string[] = []
    if (isAgy(target)) {
      const web = model.webPeer(target.target_name)
      if (web) names.push(web.target_name)
      const cf = model.cfHarness.filter((t) => leadBase(t.target_name) === leadBase(target.target_name))
      names.push(...cf.map((t) => t.target_name))
    } else {
      const peer = model.agyPeer(target.target_name)
      if (peer) names.push(peer.target_name)
      const cf = model.cfHarness.filter((t) => leadBase(t.target_name) === leadBase(target.target_name))
      names.push(...cf.map((t) => t.target_name))
    }
    const uniq = [...new Set(names.filter((n) => n !== slot.targetName))]
    const sessions = uniq.map((n) => ({ sessionId: n, url: targetPaneUrl(model.byName.get(n)) }))
    // One slot on screen: there is no second slot to fill, so the pair becomes a split (2x1) and the
    // peer takes slot 2. The lead never leaves the slot the user is reading. On the phone the layout
    // stays one slot, so the peer simply opens there (the phone has only ever shown one pane).
    const single = panes.layout.visible === 1 && !isPhone
    const plan = panes.planPeer(index, sessions)
    if (plan.kind === 'focus') panes.setActiveIndex(plan.slot)
    else if (plan.kind === 'open') {
      if (single) {
        // Grow first, then place: after `2x1` slot 2 exists and is empty, so the peer lands beside the lead.
        panes.setLayoutChoice('2x1')
        panes.place(1, plan.session.sessionId, plan.session.url)
      } else if (isPhone && panes.layout.visible === 1) panes.open(plan.session.sessionId, plan.session.url)
      else panes.place(plan.slot, plan.session.sessionId, plan.session.url)
    } else if (plan.kind === 'picker') setPeerPicker({ from: index, slot: single ? 1 : plan.slot, grow: single, sessions: plan.sessions })
  }, [model, panes, isPhone])

  const slotSelectHandlers = useMemo(
    () => [0, 1, 2, 3].map((index) => (name: string, url: string | null) => panes.openSlot(index, name, url)),
    [panes.openSlot],
  )

  // Per-slot chrome/callback identities are memoized so sibling panes keep referential
  // equality and do not re-render when another slot's state or metadata ticks.
  const slotChromes = useMemo<PaneChrome[]>(() => {
    const out: PaneChrome[] = []
    for (let index = 0; index < MAX_SLOTS; index += 1) {
      const d = describe(index)
      out.push({
        name: d.name,
        targetName: d.pane.targetName,
        titleRepeatsTrigger: d.titleRepeatsTrigger,
        badge: d.identity,
        showSplitControls: false,
        maximized: maximizedSlot === index,
        onReload: () => panes.reloadSlot(index),
        onToggleMaximize: () => panes.setMaximizedSlot(index),
        onClose: index > 0 ? () => panes.closeSlot(index) : undefined,
        onHandoff,
        // `menu.onHandoff` is filled in by the pane that owns the transcript (it builds the summary).
        // The phone has no slot layout, so it has no pane menu (move-to-slot, maximise, close).
        menu: isPhone ? null : {
          slot: index,
          slotCount: panes.layout.visible,
          onOpenPeer: () => openPeer(index),
          onDiscuss: d.target ? () => onDiscuss?.(d.target!.target_name) : undefined,
          onMoveTo: (to: number) => {
            const slot = panes.slots[index]
            if (slot?.targetName && to !== index) panes.place(to, slot.targetName, slot.url, slot.label)
          },
          theme: panes.slots[index]?.theme ?? null,
          onSetTheme: (theme) => panes.setSlotTheme(index, theme),
          onCopyId: d.target ? () => onCopyId?.(d.target!.session_id || d.target!.target_name) : undefined,
          onToggleMaximize: () => panes.setMaximizedSlot(index),
          maximized: maximizedSlot === index,
          // In the two-pane split the right slot's Close collapses the split (as the old header X did);
          // in a four-slot layout it only empties that slot.
          onClose: index === 1 && panes.layout.visible !== 4 ? panes.closeRight : index > 0 ? () => panes.closeSlot(index) : undefined,
        },
      })
    }
    return out
  }, [
    model,
    panes.slots,
    panes.layout.visible,
    maximizedSlot,
    isPhone,
    panes.reloadSlot,
    panes.setMaximizedSlot,
    panes.closeSlot,
    panes.closeRight,
    panes.place,
    panes.setSlotTheme,
    openPeer,
    onHandoff,
    onDiscuss,
    onCopyId,
  ])

  const renderPane = (side: PaneSide | number) => {
    const index = typeof side === 'number' ? side : side === 'left' ? 0 : 1
    const sideKey: PaneSide = index === 0 ? 'left' : 'right'
    const d = describe(side)
    const onThisScreen = onScreen(index)
    const url = d.pane.targetName ? d.pane.url : null
    const problem = d.pane.targetName && !d.worker ? paneProblem(d.target, d.pane.targetName, d.pane.label, model.pinCommand) : null
    const peer = problem?.kind === 'exited' && d.target ? model.webPeer(d.target.target_name) : undefined
    const ocParsed = parseOpenCodeSessionUrl(url)
    const isOcNative = Boolean(ocParsed)
    const mergedAcp = Boolean((d.acp || d.cfHarness || isOcNative) && url && !problem)
    const chrome = slotChromes[index]
    const columnTheme = panes.slots[index]?.theme
    return (
      <div
        className={cn(
          'am-pane-frame relative flex h-full min-h-0 flex-col',
          d.agy ? 'bg-card' : 'bg-background',
        )}
        data-scheme={columnTheme || undefined}
        data-side={sideKey}
        data-pane-slot={index}
        data-slot-group={index < 2 ? 'lead' : 'watch'}
        data-focus-area={index < 2 ? sideKey : `slot-${index + 1}`}
        data-agy={d.agy || undefined}
        data-acp-merged={mergedAcp || undefined}
        data-harness={d.identity.harness}
        data-tone={d.identity.tone}
        style={{ '--repo-h': Math.round(d.identity.repoHue) } as CSSProperties}
        data-active={panes.layout.visible > 1 && activeIndex === index}
        data-flash={panes.flashSlot === index || undefined}
        onFocusCapture={() => panes.setActiveIndex(index)}
        onPointerDownCapture={() => panes.setActiveIndex(index)}
      >
        <MountProbe slot={index} />
        {!mergedAcp && !isPhone && (
          <div className="am-pane-toolbar am-pane-hd am-pane-hd--canvas am-pane-hd--rows flex shrink-0 flex-col gap-0 border-b border-border px-2 pl-3 max-md:hidden">
            {/* Row 1: column identity (the switcher), the session title, and the pane actions. */}
            <div className="am-pane-hd__r1 flex min-w-0 items-center justify-between gap-2">
              <div className="am-pane-hd__lead flex min-w-0 items-center gap-2">
                <PaneSessionSwitcher slot={index} />
                <span className="am-pane-hd__title min-w-0 truncate text-[15px] font-semibold leading-tight text-foreground" data-testid="pane-header-title" data-redundant={d.titleRepeatsTrigger || undefined} title={d.name}>
                  {d.name || 'No session'}
                </span>
              </div>
              <div className="am-pane-hd__tail flex shrink-0 items-center gap-1">
              {!d.agy && !d.cfHarness && d.needsAttention && (
                <Badge variant="attn" title={d.attentionSummary || `Waiting on ${d.needsAttention}`}>
                  {d.needsAttention === 'permission' ? 'Needs permission' : 'Needs input'}
                </Badge>
              )}
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="am-pane-hd__btn size-6"
                    aria-label={`Reload ${d.name}`}
                    onClick={() => panes.reloadSlot(index)}
                  >
                    <RefreshCw size={13} />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>Reload</TooltipContent>
              </Tooltip>
              <PaneOverflowMenu menu={chrome.menu} name={d.name} />
              </div>
            </div>
            {/* Row 2: secondary information in muted small text. */}
            <div className="am-pane-hd__r2 flex min-w-0 items-center gap-2 text-[11px]">
              {d.live && d.agy && <Badge variant="secondary">{d.target?.state}</Badge>}
              {d.acp && <SlotUsageMeter store={metaStore} slot={index} />}
              {!d.agy && !d.cfHarness && d.updatedAt && (
                <Badge variant="outline" className="am-pane-hd__meta am-pane-hd__info font-mono text-[10px]" title={formatPTTooltip(d.updatedAt) || undefined}>
                  Last msg {formatPT(d.updatedAt)}
                </Badge>
              )}
            </div>
          </div>
        )}
        <div className="oc-pane__deck" hidden={Boolean(problem) || !url}>
          <PaneChromeContext.Provider value={chrome}>
            <PaneMetaContext.Provider value={reportMeta[index]}>
              <ConversationDeck
                key={d.pane.targetName}
                pane={`Slot ${index + 1}`}
                name={d.pane.targetName}
                url={problem ? null : url}
                label={d.name}
                reloadKey={panes.slotReloadKeys[index] ?? 0}
                hideStrip
                active={onThisScreen && !problem && Boolean(url)}
                onSelect={slotSelectHandlers[index]}
                registerRefresher={registerRefresher}
                widgetsShownAsideId={index === activeIndex ? widgetsShownAsideId : null}
              />
            </PaneMetaContext.Provider>
          </PaneChromeContext.Provider>
        </div>
        {problem ? (
          <ProblemPane
            problem={problem}
            agy={d.agy}
            action={
              index === 1 && paneCount === 2
                ? { label: 'Close this pane', run: panes.closeRight }
                : index >= 2
                  ? { label: 'Close this slot', run: () => panes.closeSlot(index) }
                : peer
                  ? { label: `Show ${targetLabel(peer.target_name)} in OpenCode`, run: () => panes.open(peer.target_name) }
                  : undefined
            }
          />
        ) : !url ? (
          index >= 2 ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-1 p-6 text-center text-xs text-muted-foreground">
              <p>Empty slot</p>
              <p>Pick a session above to fill this slot.</p>
            </div>
          ) : (
            <EmptyCanvas model={model} available={available} onOpen={(name) => panes.open(name)} />
          )
        ) : null}
      </div>
    )
  }

  // Phone: the session the title names, the one the sheet marks and pins its repo first for.
  const phoneCurrent = panes.slots[activeIndex]?.targetName ?? ''
  return (
    <TooltipProvider>
     <PaneSessionSwitcherContext.Provider value={switcherCtx}>
      <ActiveSlotContext.Provider value={activeIndex}>
      <section
        className="oc-shell oc-session relative flex h-full min-h-0 min-w-0 w-full flex-col bg-background text-foreground"
        data-pane-count={single ? 1 : paneCount}
        data-active-pane={activePane}
        data-maximized={maximized || ''}
        data-overlay={overlay}
        data-quad={quadOn || undefined}
        data-quad-arrangement={quad?.arrangement}
        data-slots={panes.layout.visible}
        data-solo-pane={single || undefined}
        data-tier={panes.tier}
        aria-label="Sessions"
      >
        {/* The slot layouts (1 | 2x1 | 4x1 | 2x2) and the split controls are desktop chrome: the phone has one session and no toolbar. */}
        {!isPhone && (
        <header
          className="am-toolbar grid h-9 shrink-0 grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-3 border-b border-border bg-card px-3"
          aria-label="Session"
          data-testid="session-toolbar"
        >
          {/* The left cell holds only the Back button when the user arrived from Home / Issues. Each column's
              Row 1 switcher is its identity, so no slot 0 title or Bead badge is repeated here. */}
          <div className="flex min-w-0 items-center gap-2" data-testid="session-toolbar-left">
            {returnOrigin && onReturnBack && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="session-back-breadcrumb"
                title={`Back to ${returnOrigin.label}`}
                onClick={onReturnBack}
                className="h-6 border-[var(--accent-ink-line)] bg-[var(--accent-ink-bg)] px-2 text-[11px] text-[var(--color-accent-ink)] hover:bg-[var(--accent-bg)] hover:text-foreground"
              >
                <ChevronLeft size={12} />
                <span>{returnOrigin.label}</span>
              </Button>
            )}
            {followToggle && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-6 shrink-0 gap-1 px-2 text-[11px] text-muted-foreground hover:text-foreground data-[on=true]:text-foreground"
                data-testid="session-follow-toggle"
                data-on={followToggle.on ? 'true' : 'false'}
                aria-pressed={followToggle.on ? 'true' : 'false'}
                title={
                  followToggle.on
                    ? 'Always on: the Artifact pane follows the focused session. Click to turn off.'
                    : 'Always on: follow the focused session in the Artifact pane'
                }
                onClick={() => followToggle.onChange(!followToggle.on)}
              >
                {followToggle.on ? <PinOff size={11} /> : <Pin size={11} />}
                <span>{followToggle.on ? 'Following' : 'Always on'}</span>
              </Button>
            )}
          </div>

          {/* Only the layout switcher and the Cmd+K search live in the middle; everything else moved to pane menus. */}
          <div className="flex items-center gap-1.5">
            {!compactToolbar && <LayoutSwitcher value={layoutChoice} onChange={panes.setLayoutChoice} />}
            {onSearch && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-6"
                    data-testid="toolbar-search"
                    aria-label="Search (Cmd+K)"
                    onClick={onSearch}
                  >
                    <Search size={13} />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>Search (⌘K)</TooltipContent>
              </Tooltip>
            )}
          </div>

          <div className="oc-topbar__right flex min-w-0 items-center justify-end gap-1.5">
            {onSettings && (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-6 text-muted-foreground hover:bg-accent hover:text-foreground"
                title="Settings (⌘,)"
                aria-label="Settings"
                data-testid="settings-open-header"
                onClick={onSettings}
              >
                <Settings size={13} />
              </Button>
            )}
            <ThemePicker
              appearance={appearance}
              onChange={onAppearanceChange}
              distinctThemes={panes.distinctThemes}
              onToggleDistinctThemes={
                !isPhone && panes.layout.visible > 1 ? panes.toggleDistinctColumnThemes : undefined
              }
            />
            {webPush ? (
              <PushNotificationBell
                webPush={webPush}
                variant="topbar"
                notificationsEnabled={notificationsEnabled}
                chimeEnabled={chimeEnabled}
                onToggleNotifications={onToggleNotifications}
                onToggleChime={onToggleChime}
              />
            ) : (
              onToggleNotifications && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className={cn('size-6', notificationsEnabled && 'text-[var(--color-accent-ink)]')}
                      data-enabled={notificationsEnabled || undefined}
                      aria-label={
                        notificationsEnabled
                          ? 'Pause browser notifications'
                          : 'Enable browser notifications'
                      }
                      aria-pressed={notificationsEnabled}
                      onClick={onToggleNotifications}
                    >
                      {notificationsEnabled ? <Bell size={13} /> : <BellOff size={13} />}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>
                    {notificationsEnabled
                      ? 'Background notifications enabled (click to pause)'
                      : 'Enable background browser notifications'}
                  </TooltipContent>
                </Tooltip>
              )
            )}
            {/* Inbox toggle: the Feed / needs-you pill. */}
            {onToggleFeed ? (
              needsCount > 0 ? (
                <button
                  type="button"
                  className="oc-decisions inline-flex h-7 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-full border border-[var(--risk-border)] bg-[var(--risk-bg)] px-2.5 text-[11px] font-medium text-destructive transition-colors hover:bg-[var(--risk-bg)]/80"
                  title="Toggle Feedbar (⌘I)"
                  aria-label="Inbox"
                  data-testid="toolbar-inbox"
                  onClick={onToggleFeed}
                >
                  <span className="sb-dot sb-dot--risk" aria-hidden />
                  {/* Under the laptop threshold the pill only shows the dot and alert count so
                      the right cluster never spills into the centered pane layout switcher. */}
                  {!compactToolbar && <span className="max-lg:hidden">{needsCount} needs you</span>}
                  {alertsCount > 0 && (
                    <span
                      className="inline-flex items-center gap-1 border-l border-[var(--risk-border)] pl-1.5 font-mono text-[10px] text-[var(--color-attn)] tabular-nums"
                      data-testid="feed-alerts-badge"
                      aria-label={`${alertsCount} blocker ${alertsCount === 1 ? 'alert' : 'alerts'}`}
                    >
                      <span className="sb-dot sb-dot--attn" aria-hidden />
                      <span>{alertsCount}</span>
                    </span>
                  )}
                </button>
              ) : (
                <FeedButton alertsCount={alertsCount} unreadFeed={unreadFeed} onClick={onToggleFeed} />
              )
            ) : (
              needsCount > 0 &&
              onNeeds && (
                <button
                  type="button"
                  className="oc-decisions inline-flex h-7 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-full border border-[var(--risk-border)] bg-[var(--risk-bg)] px-2.5 text-[11px] font-medium text-destructive"
                  onClick={onNeeds}
                >
                  <span className="sb-dot sb-dot--risk" aria-hidden />
                  <span>
                    {needsCount} {needsCount === 1 ? 'decision needs' : 'decisions need'} you
                  </span>
                </button>
              )
            )}
            {onRefresh && <RefreshButton refreshing={refreshing} onRefresh={onRefresh} />}
          </div>
        </header>
        )}

        <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background" ref={canvasRef}>
          {/* Phone bar */}
          <div
            className="oc-phone-bar relative z-10 hidden shrink-0 items-center gap-1 border-b border-border bg-card px-1.5 pt-[env(safe-area-inset-top,0px)] pb-0.5 max-md:flex max-md:min-h-11"
            aria-label="Session controls"
          >
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-9 min-w-9 shrink-0 px-1.5 text-foreground"
              aria-label={returnOrigin ? returnOrigin.label : 'Home'}
              onClick={returnOrigin && onReturnBack ? onReturnBack : onHome}
            >
              <ChevronLeft size={18} />
              {returnOrigin && <span className="text-xs">{returnOrigin.label}</span>}
            </Button>
            {/* The phone header title is the session dropdown: the one switcher, no slot chrome. */}
            <div className="oc-phone-bar__title flex h-9 min-w-0 flex-1 items-center">
              <PhoneRepoSheetTrigger onOpen={() => setRepoSheetOpen(true)} />
            </div>
            {onOpenSessions && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-9 min-w-9 shrink-0 px-1.5 text-foreground"
                aria-label="Sessions"
                data-testid="phone-sessions"
                onClick={onOpenSessions}
              >
                <PanelLeftOpen size={18} />
              </Button>
            )}
            {onSettings && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-9 min-w-9 shrink-0 px-1.5 text-foreground"
                aria-label="Settings"
                data-testid="settings-open-header-phone"
                onClick={onSettings}
              >
                <Settings size={18} />
              </Button>
            )}
            <ThemePicker
              appearance={appearance}
              onChange={onAppearanceChange}
              className="size-9 md:size-6"
            />
            {webPush && <PushNotificationBell webPush={webPush} variant="phone" />}
            <RefreshButton
              variant="phone"
              refreshing={refreshing}
              onRefresh={onRefresh ?? (() => panes.reload(activePane))}
            />
          </div>

          {opencodeDown && (
            <div
              className="flex items-center justify-between gap-3 border-b border-[var(--attn-border)] bg-[var(--attn-bg)] px-4 py-2 text-xs text-[var(--color-attn)]"
              role="status"
            >
              <span>OpenCode isn&apos;t responding. The watchdog restarts it within about 3 minutes.</span>
              {onRestartOpencode && (
                <Button type="button" variant="outline" size="sm" onClick={onRestartOpencode}>
                  Restart now
                </Button>
              )}
            </div>
          )}

          {quad ? (
            <div
              className="am-quad-grid min-h-0 flex-1"
              data-testid="quad-grid"
              data-arrangement={quad.arrangement}
              data-solo-stage={single || undefined}
              // Beside the Artifact pane on a narrow workspace only the focused cell
              // shows; the other cells stay mounted (hidden) so their sessions keep
              // their live state when the pane closes.
              style={{ gridTemplateColumns: single ? 'minmax(0,1fr)' : quad.columns }}
            >
              {quad.visible.map((i) => (
                // Keyed by the stable slot index: a session switch swaps only the inner
                // ConversationDeck, so the outer cell/frame and sibling columns never remount.
                <div
                  key={`slot-${i}`}
                  className="am-quad-cell min-h-0 min-w-0"
                  style={single && i !== activeIndex ? { display: 'none' } : undefined}
                  data-slot-group={i < 2 ? 'lead' : 'watch'}
                  data-quad-slot={i}
                >
                  {renderPane(i)}
                </div>
              ))}
            </div>
          ) : isPhone ? (
            /* Phone: one session, full-screen. No panel group, no resize handle, no second frame. */
            <div className="oc-phone-stage flex min-h-0 min-w-0 flex-1 flex-col" data-phone-stage>
              {renderPane(activeIndex)}
            </div>
          ) : (
          <PanelGroup
            className="oc-panel-group min-h-0 flex-1"
            direction="horizontal"
            autoSaveId={PANELS_AUTOSAVE_KEY}
            storage={panes.panelStorage}
            // Keyed on the viewport tier: a tier switch remounts the group so it
            // reads the entered tier's saved widths instead of keeping the old ones.
            key={panes.tier}
          >
            <Panel
              className="oc-panel oc-panel--left min-h-0 min-w-0"
              id="oc-left"
              order={1}
              minSize={paneCount === 2 && !isPhone ? leftMin : 30}
              defaultSize={defaultSizes[0]}
              // Beside the laptop Artifact pane only the focused session fills the
              // canvas. The other panel stays mounted (hidden) so toggling singlePane
              // never unmounts a live session; the split returns when the pane closes.
              style={single ? (activeIndex === 0 ? { flexGrow: 1 } : { display: 'none' }) : undefined}
            >
              {renderPane('left')}
            </Panel>
            <PanelResizeHandle className={cn('oc-divider w-px bg-border transition-colors hover:bg-input data-[resize-handle-active]:bg-input', single && 'hidden')} />
            <Panel
              className="oc-panel oc-panel--right min-h-0 min-w-0"
              id="oc-right"
              order={2}
              ref={rightRef}
              collapsible
              collapsedSize={0}
              minSize={rightMin}
              defaultSize={defaultSizes[1]}
              style={single ? (activeIndex === 1 ? { flexGrow: 1 } : { display: 'none' }) : undefined}
            >
              {renderPane('right')}
            </Panel>
          </PanelGroup>
          )}
        </div>
        {isPhone && (
          <PhoneRepoSheet
            open={repoSheetOpen}
            groups={switcherList.groups}
            current={phoneCurrent}
            onPick={(row) => {
              setRepoSheetOpen(false)
              switcherCtx.onPick(activeIndex, row)
            }}
            onClose={() => setRepoSheetOpen(false)}
          />
        )}
        {!opencodeDown && (panes.undo || panes.notice) && (
          <div
            className="pointer-events-none absolute inset-x-0 top-[calc(var(--toolbar-h)+var(--pane-header-h)+8px)] z-50 flex flex-col items-center gap-2 px-4"
            data-testid="slot-toast-layer"
          >
            {panes.undo && (
              <div
                className="pointer-events-auto flex max-w-[min(36rem,100%)] items-center justify-between gap-3 rounded-md border border-border bg-muted px-4 py-1.5 text-xs text-foreground shadow-[var(--shadow-popover)]"
                role="status"
                data-testid="slot-undo-toast"
                aria-live="polite"
              >
                <span>
                  Replaced <strong>{panes.undo.entry.label || panes.undo.entry.sessionId}</strong> in slot {panes.undo.slot + 1}.
                </span>
                <Button type="button" variant="ghost" size="sm" className="h-6 text-xs" onClick={() => panes.back(panes.undo!.slot)}>
                  Undo (⌘[)
                </Button>
              </div>
            )}
            {panes.notice && (
              <div
                className="pointer-events-auto flex max-w-[min(36rem,100%)] items-center justify-between gap-3 rounded-md border border-[var(--attn-border)] bg-[var(--attn-bg)] px-4 py-1.5 text-xs text-[var(--color-attn)] shadow-[var(--shadow-popover)]"
                role="status"
                data-testid="slot-notice-toast"
                aria-live="polite"
              >
                <span>{panes.notice}</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-6 text-[var(--color-attn)]"
                  onClick={panes.clearNotice}
                  aria-label="Dismiss notice"
                >
                  <X size={12} />
                </Button>
              </div>
            )}
          </div>
        )}
        {peerPicker && (
          <div
            className="fixed inset-0 z-40 flex items-start justify-center bg-background/40 pt-[14vh]"
            role="dialog"
            aria-label="Open peer"
            data-testid="peer-picker"
            onClick={() => setPeerPicker(null)}
          >
            <div
              className="w-full max-w-xs rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-[var(--shadow-popover)]"
              onClick={(e) => e.stopPropagation()}
            >
              <p className="px-2 py-1.5 text-[11px] text-muted-foreground">Open peer in slot {peerPicker.slot + 1}</p>
              {peerPicker.sessions.map((sess) => (
                <Button
                  key={sess.sessionId}
                  type="button"
                  variant="ghost"
                  className="w-full justify-start text-xs"
                  onClick={() => {
                    if (peerPicker.grow) panes.setLayoutChoice('2x1')
                    panes.place(peerPicker.slot, sess.sessionId, sess.url)
                    setPeerPicker(null)
                  }}
                >
                  {targetLabel(sess.sessionId)}
                </Button>
              ))}
              <Button type="button" variant="ghost" className="w-full justify-start text-xs text-muted-foreground" onClick={() => setPeerPicker(null)}>
                Cancel
              </Button>
            </div>
          </div>
        )}
      </section>
      </ActiveSlotContext.Provider>
     </PaneSessionSwitcherContext.Provider>
    </TooltipProvider>
  )
}

/**
 * Phone: the session title in the top bar. Tapping it opens the bottom sheet of every
 * session, the open one's repo first (see PhoneRepoSheet); the title names the open session.
 */
function PhoneRepoSheetTrigger({ onOpen }: { onOpen: () => void }) {
  const ctx = useContext(PaneSessionSwitcherContext)
  const [active, setActive] = useState(0)
  const panes = useContext(ActiveSlotContext)
  useEffect(() => { if (panes != null) setActive(panes) }, [panes])
  if (!ctx) return null
  const targetName = ctx.slotNames[active] ?? ''
  const { repo, hue, pill, title } = triggerIdentity(ctx.list.rows, targetName)
  const label = withTriggerDisplay(formatTriggerLabel(repo, title), triggerDisplay(ctx.list.groups, repo))
  return (
    <button
      type="button"
      className="am-phone-title flex h-9 min-w-0 max-w-full flex-1 cursor-pointer items-center gap-1.5 rounded-sm border border-transparent bg-transparent px-1 text-[13px] font-semibold text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      aria-haspopup="dialog"
      aria-label="Sessions. Switch session"
      data-testid="session-switcher"
      data-slot={active}
      data-session={targetName || undefined}
      data-repo={repo || undefined}
      title="Switch session"
      onClick={onOpen}
    >
      {hue != null && <span className="am-switcher__dot size-2 shrink-0 rounded-full" style={{ '--repo-h': Math.round(hue) } as CSSProperties} aria-hidden />}
      <span
        className="am-switcher__repo am-switcher__label flex min-w-0 flex-1 truncate items-center gap-1"
        data-testid="switcher-label"
        title={label.text}
      >
        <span className="am-switcher__repo-name shrink-0 whitespace-nowrap" data-testid="switcher-repo">{label.prefix}</span>
        {label.title && (
          <span className="am-switcher__title min-w-0 flex-1 truncate" data-testid="switcher-title">{` ${label.title}`}</span>
        )}
      </span>
      {pill && (
        <span className="am-switcher__pill shrink-0 rounded-sm border border-border bg-muted px-1 font-mono text-[10px] font-semibold leading-4" data-harness-pill={pill}>
          {pill}
        </span>
      )}
      <ChevronDown size={12} className="shrink-0 text-muted-foreground" aria-hidden />
    </button>
  )
}

/**
 * Phone: the bottom sheet behind the session title. It lists EVERY session, grouped by repo
 * the way the desktop dropdown is (the same list and hues, each repo under its own hue-dot
 * header), with the open session's repo pinned first so its own sessions sit at the top and
 * every other repo follows right below. Choosing a row switches the one phone slot to it
 * (another repo's session too); the sheet closes on a pick, Escape or a drag / tap outside.
 *
 * A plain vaul drawer, sized here: with no snap points vaul keeps the sheet at the bottom
 * edge and reads its own transform to drag and dismiss it. (A snap point pushed the sheet's
 * body down and needed a `transform: none` override, which vaul reads as "not being
 * dragged", so no drag or swipe ever dismissed it.) The sheet is tall, since it is a real
 * list now: it takes most of the screen (the title bar stays visible above it) and only its
 * list body scrolls. The body's own bottom padding travels with the rows, so the last row
 * never sits under the home indicator (the drawer's safe-area padding is outside the scroll).
 */
const SHEET_HEIGHT = 'h-[70dvh] max-h-[calc(100dvh-7rem)]'

function PhoneRepoSheet({ open, groups, current, onPick, onClose }: {
  open: boolean
  /** The desktop dropdown's own repo groups (sidebar order, one hue each). */
  groups: readonly SwitcherGroup[]
  /** Target name of the session the title names: its row is marked and its repo pinned first. */
  current: string
  onPick: (row: SwitcherRow) => void
  onClose: () => void
}) {
  // The open session's repo first, every other repo right below in sidebar order. The same
  // group objects the desktop dropdown renders: nothing is rebuilt, only their order is.
  const repo = groups.find((g) => g.rows.some((r) => r.key === current))?.repo ?? ''
  const pinned = useMemo(() => pinnedGroups(groups, repo), [groups, repo])
  return (
    <Drawer open={open} onOpenChange={(v) => { if (!v) onClose() }}>
      <DrawerContent
        className={cn('am-phone-repo-sheet', SHEET_HEIGHT)}
        data-testid="phone-repo-sheet"
        // The pane frame's focus capture must not see the portalled focus. Only focus: vaul starts
        // its drag from the pointerdown that reaches this element, so the pointer event is left alone
        // (the phone has the one pane, so the frame's pointer capture is a no-op here anyway).
        onFocusCapture={(e) => e.stopPropagation()}
      >
        <DrawerHeader>
          <DrawerTitle data-testid="phone-repo-sheet-title">Sessions</DrawerTitle>
          <DrawerDescription>Switch session</DrawerDescription>
        </DrawerHeader>
        <div
          className="min-h-0 flex-1 scroll-smooth overflow-y-auto overscroll-contain p-1 pb-[max(0.75rem,env(safe-area-inset-bottom))]"
          role="listbox"
          aria-label="Sessions"
        >
          {pinned.length === 0 && <p className="px-3 py-3 text-xs text-muted-foreground">No session to switch to.</p>}
          {pinned.map((g) => (
            <div
              key={g.repo}
              className="mb-0.5"
              data-testid="phone-repo-sheet-group"
              data-repo={g.repo}
              style={{ '--repo-h': Math.round(g.hue) } as CSSProperties}
            >
              <p className="flex items-center gap-1.5 px-1.5 pt-1.5 pb-0.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                <span className="am-switcher__dot size-2 shrink-0 rounded-full" aria-hidden />
                <span className="truncate" data-testid="phone-repo-sheet-group-name">{g.label}</span>
              </p>
              {g.rows.map((r) => (
                <button
                  key={r.key}
                  type="button"
                  role="option"
                  aria-selected={r.key === current}
                  className={cn(
                    'flex min-h-11 w-full cursor-pointer items-center gap-2 rounded-sm border-0 bg-transparent px-3 py-2 text-left text-[14px] text-foreground hover:bg-accent focus-visible:bg-accent focus-visible:outline-none',
                    r.key === current && 'bg-accent font-semibold',
                  )}
                  data-testid="phone-repo-sheet-row"
                  data-key={r.key}
                  data-repo={r.repo}
                  data-harness={r.harness}
                  title={r.label}
                  onClick={() => onPick(r)}
                >
                  {/* One line on a phone (a list of fixed-height rows drags cleanly); the full title is the tooltip. */}
                  <span className="min-w-0 flex-1 truncate">{r.label}</span>
                  <span className="inline-flex shrink-0 items-center gap-1">
                    {r.live && <span className="sb-dot sb-dot--live" aria-label="working" />}
                    {r.unread && <span className="sb-dot sb-dot--unread-dot size-1.5 rounded-full bg-[var(--color-accent-ink)]" aria-label="unread update" />}
                    {r.needsYou && (
                      <span className="rounded-sm border border-[var(--attn-border)] bg-[var(--attn-bg)] px-1 font-mono text-[10px] font-semibold leading-4 text-[var(--color-attn)]">needs you</span>
                    )}
                    <span className={cn('rounded-sm border px-1 font-mono text-[10px] leading-4', r.harness === 'agy' ? 'border-border bg-card text-foreground' : 'border-transparent bg-muted text-muted-foreground')} data-harness-pill={r.pill}>
                      {r.pill}
                    </span>
                    {r.key === current && <Check size={14} className="text-[var(--color-accent-ink)]" aria-label="open" />}
                  </span>
                </button>
              ))}
            </div>
          ))}
        </div>
      </DrawerContent>
    </Drawer>
  )
}

const ActiveSlotContext = createContext<number | null>(null)

function EmptyCanvas({
  model,
  available,
  onOpen,
}: {
  model: SessionModel
  available: boolean | null
  onOpen: (name: string) => void
}) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
      <p className="text-sm font-semibold text-foreground">Open a session</p>
      <p className="max-w-sm text-xs text-muted-foreground">
        {available === false
          ? 'Session inventory is unavailable. Check that Rex is running.'
          : available === null
            ? 'Reading sessions…'
            : 'Pick a lead to continue its conversation.'}
      </p>
      {model.web.length > 0 && (
        <div className="mt-2 flex w-full max-w-xs flex-col gap-1.5">
          {model.web.map((t) => {
            const vis = model.visual(t.target_name)
            return (
              <Button
                key={t.target_name}
                type="button"
                variant="secondary"
                className="justify-start gap-2"
                onClick={() => onOpen(t.target_name)}
              >
                <span className="oc-glyph" data-tone={vis.tone}>
                  {vis.glyph}
                </span>
                <span className="truncate">{targetDisplayLabel(t.target_name, model.leadRow(t.target_name))}</span>
                {isLive(t.state) && <span className="oc-dot oc-dot--live ml-auto" />}
              </Button>
            )
          })}
        </div>
      )}
    </div>
  )
}

function ProblemPane({
  problem,
  agy,
  action,
}: {
  problem: PaneProblem
  agy: boolean
  action?: { label: string; run: () => void }
}) {
  const [copied, setCopied] = useState(false)
  const copy = () => {
    if (!problem.command) return
    void navigator.clipboard?.writeText(problem.command).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    })
  }
  return (
    <div className="am-problem flex flex-1 flex-col items-center justify-center gap-2.5 p-6 text-center" role="status">
      <span
        className="grid size-9 place-items-center rounded-lg border border-border bg-card text-muted-foreground"
        data-kind={problem.kind}
        aria-hidden
      >
        {agy ? <Terminal size={16} /> : <span className="oc-dot" />}
      </span>
      <p className="text-sm font-semibold text-foreground">{problem.title}</p>
      <p className="max-w-sm text-xs leading-relaxed text-muted-foreground">{problem.body}</p>
      {problem.command && (
        <div className="inline-flex max-w-full items-center gap-2 rounded-md border border-border bg-card px-2.5 py-1.5 font-mono text-[11px] text-foreground">
          <code className="truncate">{problem.command}</code>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-6"
            onClick={copy}
            aria-label={copied ? 'Copied' : 'Copy command'}
            title="Copy"
          >
            {copied ? <Check size={13} className="text-[var(--color-live)]" /> : <Copy size={13} />}
          </Button>
        </div>
      )}
      {action && (
        <Button type="button" variant="secondary" size="sm" onClick={action.run}>
          {action.label}
        </Button>
      )}
    </div>
  )
}
