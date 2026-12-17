import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Bell,
  BellOff,
  Check,
  ChevronDown,
  ChevronLeft,
  Cloud,
  Columns2,
  Copy,
  Maximize2,
  Minimize2,
  RefreshCw,
  Terminal,
  X,
} from 'lucide-react'
import { Panel, PanelGroup, PanelResizeHandle, type ImperativePanelHandle } from 'react-resizable-panels'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { AGY_ACP_PREFIX, CF_HARNESS_PREFIX, ConversationDeck, REX_TERMINAL_PREFIX } from '../components/ConversationDeck'
import { parseOpenCodeSessionUrl } from '../components/conversationDeckState'
import {
  isAgy,
  isCfHarness,
  isLive,
  paneProblem,
  targetLabel,
  targetPaneUrl,
  workerHostTag,
  type PaneProblem,
  type PaneSide,
  type PaneState,
  type SessionModel,
} from './model'
import { LEGACY_PANELS_AUTOSAVE_KEY as PANELS_AUTOSAVE_KEY, type LayoutChoice } from './paneSlots'
import { planQuad } from './quadLayout'
import type { Panes } from './usePanes'
import { LeadSwitch, leadPair } from './LeadSwitch'
import { PaneChromeContext, PaneMetaContext, type HandoffDraft, type PaneChrome, type SlotSwitcherOption } from './paneMeta'
import { createSlotMetaStore } from './paneMetaStore'
import { paneIdentity } from './paneIdentity'
import { LayoutGlyph, PaneRoleBadge, PaneSlotControls, SlotUsageMeter } from './PaneChromeBits'

const LAYOUT_CHOICES: readonly LayoutChoice[] = ['2x1', '4x1', '2x2']

/**
 * Test-only mount probe. Lives inside each quad cell, which is keyed by the
 * session it shows: a swap moves the whole cell, so this does not re-run. The
 * Playwright gate reads `window.__amarylMounts[slot]` to prove slots 2-3 stayed
 * mounted while another pane streamed. Inert outside tests.
 */
function MountProbe({ slot }: { slot: number }) {
  useEffect(() => {
    const w = window as unknown as { __amarylMounts?: Record<number, number> }
    w.__amarylMounts = { ...(w.__amarylMounts ?? {}), [slot]: (w.__amarylMounts?.[slot] ?? 0) + 1 }
  }, [slot])
  return null
}

/** Explicit segmented pill: 2x1 | 4x1 | 2x2, each with its geometric glyph. */
function LayoutSwitcher({
  value,
  onChange,
}: {
  value: LayoutChoice
  onChange: (choice: LayoutChoice) => void
}) {
  return (
    <div
      role="radiogroup"
      aria-label="Pane layout"
      data-testid="layout-switcher"
      className="inline-flex h-7 items-center rounded-full border border-border bg-muted p-0.5"
    >
      {LAYOUT_CHOICES.map((choice) => (
        <button
          key={choice}
          type="button"
          role="radio"
          aria-checked={value === choice}
          data-testid={`layout-${choice}`}
          onClick={() => onChange(choice)}
          className={cn(
            'inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-full px-2.5 font-mono text-[11px] text-muted-foreground transition-colors hover:text-foreground',
            value === choice && 'bg-background font-semibold text-foreground shadow-sm',
          )}
        >
          <LayoutGlyph choice={choice} />
          {choice}
        </button>
      ))}
    </div>
  )
}
import { AgyStar } from '../shell/Emblem'
import { FeedButton } from '../shell/FeedButton'
import { PushNotificationBell } from '../shell/PushNotificationControl'
import { RefreshButton } from '../shell/RefreshButton'
import type { WebPushHandle } from '../hooks/useWebPush'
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
  onHome: () => void
  returnOrigin?: { label: string } | null
  onReturnBack?: () => void
  onOpenSessions: () => void
  needsCount?: number
  alertsCount?: number
  unreadFeed?: boolean
  unreadTargets?: Set<string>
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
}

// OpenCode switches to its phone layout below 768px; keep the conversation pane above that in Split.
const OPENCODE_MIN_PX = 780
// Narrower than this, a second pane cannot sit beside OpenCode, so it slides over the right edge instead.
const AGY_MIN_PX = 380

export function SessionCanvas({
  model,
  panes,
  available,
  opencodeDown,
  onRestartOpencode,
  visible,
  isPhone,
  onHome,
  returnOrigin = null,
  onReturnBack,
  onOpenSessions,
  needsCount = 0,
  alertsCount = 0,
  unreadFeed = false,
  unreadTargets,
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
  onQuadToggle,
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
    panes.layout.visible !== 4 ? '2x1' : panes.preset === 'grid' ? '2x2' : '4x1'

  // Which slots are on screen comes from the slots model; the route visibility
  // and phone rules are layered on top here.
  const onScreen = (side: PaneSide | number) => {
    const index = typeof side === 'number' ? side : side === 'left' ? 0 : 1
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
      lead: leadRow ? ({ repo: (leadRow as { repo?: string }).repo, role: (leadRow as { role?: string }).role, tone: (leadRow as { tone?: string }).tone } as const) : null,
      url: pane.url,
      tone: vis.tone,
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
      name: pane.label || target?.session_title || targetLabel(pane.targetName),
      vis,
      identity,
      live: worker ? Boolean(workerObj?.active) : isLive(target?.state),
      updatedAt: worker ? workerObj?.updated_at : target?.updated_at,
      needsAttention: worker ? workerObj?.needs_attention : target?.needs_attention,
      attentionSummary: worker ? workerObj?.attention_summary : target?.attention_summary,
    }
  }

  // Stable choices for the compact Slot 2 + 3 watch-pane switcher; derived from the model only.
  const slotSwitchOptions = useMemo<SlotSwitcherOption[]>(() => {
    const seen = new Set<string>()
    const out: SlotSwitcherOption[] = []
    for (const t of model.all) {
      const name = t.target_name
      if (!name || seen.has(name)) continue
      const url = t.session_url || targetPaneUrl(t)
      if (!url) continue
      seen.add(name)
      out.push({ targetName: name, label: targetLabel(name), url })
    }
    return out
  }, [model])

  // Per-slot chrome/callback identities are memoized so sibling panes keep referential
  // equality and do not re-render when another slot's state or metadata ticks.
  const slotChromes = useMemo<PaneChrome[]>(() => {
    const out: PaneChrome[] = []
    for (let index = 0; index < 4; index += 1) {
      const d = describe(index)
      const slot = panes.slots[index]
      out.push({
        name: d.name,
        badge: d.identity,
        showSplitControls: paneCount === 2,
        maximized: maximizedSlot === index,
        onReload: () => panes.reloadSlot(index),
        onToggleMaximize: () => panes.setMaximizedSlot(index),
        onClose: index === 1 && paneCount === 2 && panes.layout.visible !== 4 ? panes.closeRight : undefined,
        onHandoff,
        slotControls:
          index >= 2
            ? {
                index,
                currentTarget: slot?.targetName ?? '',
                options: slotSwitchOptions,
                onSelect: (name, url) => panes.openSlot(index, name, url),
              }
            : undefined,
      })
    }
    return out
  }, [
    model,
    panes.slots,
    panes.layout.visible,
    paneCount,
    maximizedSlot,
    panes.reloadSlot,
    panes.setMaximizedSlot,
    panes.closeRight,
    panes.openSlot,
    onHandoff,
    slotSwitchOptions,
  ])

  const slotSelectHandlers = useMemo(
    () => [0, 1, 2, 3].map((index) => (name: string, url: string | null) => panes.openSlot(index, name, url)),
    [panes.openSlot],
  )

  const glyph = (d: ReturnType<typeof describe>) =>
    d.cfHarness ? (
      <Cloud size={13} className="shrink-0 text-[var(--color-accent-ink)]" aria-hidden />
    ) : d.acp ? (
      <AgyStar className="shrink-0 text-[var(--color-accent-ink)]" />
    ) : d.agy ? (
      <Terminal size={13} className="shrink-0 text-[var(--color-accent-ink)]" aria-hidden />
    ) : (
      <span
        className={cn('sb-dot', d.live ? 'sb-dot--live' : 'sb-dot--idle')}
        aria-hidden
      />
    )

  const pair = leadPair(model, panes)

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
    return (
      <div
        className={cn(
          'am-pane-frame relative flex h-full min-h-0 flex-col',
          d.agy ? 'bg-card' : 'bg-background',
        )}
        data-side={sideKey}
        data-pane-slot={index}
        data-slot-group={index < 2 ? 'lead' : 'watch'}
        data-focus-area={index < 2 ? sideKey : `slot-${index + 1}`}
        data-agy={d.agy || undefined}
        data-acp-merged={mergedAcp || undefined}
        data-harness={d.identity.harness}
        data-tone={d.identity.tone}
        data-active={panes.layout.visible > 1 && activeIndex === index}
        data-flash={panes.flashSlot === index || undefined}
        onFocusCapture={() => panes.setActiveIndex(index)}
        onPointerDownCapture={() => panes.setActiveIndex(index)}
      >
        {!mergedAcp && (
          <div className="am-pane-toolbar am-pane-header flex h-10 shrink-0 items-center justify-between gap-2.5 border-b border-border px-3 pl-4 max-md:hidden">
            <div className="flex min-w-0 items-center gap-2">
              <PaneRoleBadge badge={d.identity} />
              <span className="truncate text-[11px] font-normal text-muted-foreground" title={d.name}>
                {d.name || 'No session'}
              </span>
              {d.live && d.agy && <Badge variant="secondary">{d.target?.state}</Badge>}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {!d.agy && !d.cfHarness && d.needsAttention && (
                <Badge variant="attn" title={d.attentionSummary || `Waiting on ${d.needsAttention}`}>
                  {d.needsAttention === 'permission' ? 'Needs permission' : 'Needs input'}
                </Badge>
              )}
              {!d.agy && !d.cfHarness && d.updatedAt && (
                <Badge variant="outline" className="font-mono text-[10px]" title={formatPTTooltip(d.updatedAt) || undefined}>
                  Last msg {formatPT(d.updatedAt)}
                </Badge>
              )}
              {index >= 2 && <PaneSlotControls controls={chrome.slotControls} />}
              {d.acp && <SlotUsageMeter store={metaStore} slot={index} />}
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-6"
                    aria-label={`Reload ${d.name}`}
                    onClick={() => panes.reloadSlot(index)}
                  >
                    <RefreshCw size={13} />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>Reload</TooltipContent>
              </Tooltip>
              {paneCount === 1 && index < 2 ? null : (
                <>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="size-6"
                        aria-label={maximizedSlot === index ? 'Restore split' : 'Maximize pane'}
                        onClick={() => panes.setMaximizedSlot(index)}
                      >
                        {maximizedSlot === index ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>{maximizedSlot === index ? 'Restore (Esc)' : 'Maximize (⌘⇧M)'}</TooltipContent>
                  </Tooltip>
                  {index > 0 && (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="size-6"
                          aria-label={index >= 2 ? 'Close slot' : 'Close right pane'}
                          onClick={index >= 2 ? () => panes.closeSlot(index) : panes.closeRight}
                        >
                          <X size={13} />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>{index >= 2 ? 'Close slot' : 'Close (⌘\)'}</TooltipContent>
                    </Tooltip>
                  )}
                </>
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

  const active = describe(activePane)
  const leftIsWorker = panes.panes.left.targetName.startsWith('worker:')
  const workerOwner = leftIsWorker ? model.workerLead(panes.panes.left.targetName) : undefined
  const phoneName = pair ? targetLabel(pair.web.target_name) : active.name
  const leftName = pair ? targetLabel(pair.web.target_name) : describe('left').name
  const bead = model.leadRow(pair ? pair.web.target_name : panes.panes.left.targetName)?.current?.id
  const mismatchedAgy = Boolean(
    paneCount === 2 &&
      pair &&
      panes.panes.right.targetName &&
      panes.panes.right.targetName !== pair.agy.target_name,
  )

  return (
    <TooltipProvider>
      <section
        className="oc-shell oc-session flex h-full min-h-0 min-w-0 w-full flex-col bg-background text-foreground"
        data-pane-count={paneCount}
        data-active-pane={activePane}
        data-maximized={maximized || ''}
        data-overlay={overlay}
        data-quad={quadOn || undefined}
        data-slots={panes.layout.visible}
        aria-label="Sessions"
      >
        <header
          className="grid h-11 shrink-0 grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-3 border-b border-border bg-card px-4 max-md:hidden"
          aria-label="Session"
        >
          <div className="flex min-w-0 items-center gap-2">
            {returnOrigin && onReturnBack && (
              <>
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
                <span className="text-xs text-muted-foreground/50" aria-hidden>
                  /
                </span>
              </>
            )}
            <span className="text-xs text-muted-foreground">Sessions</span>
            <span className="text-xs text-muted-foreground/50" aria-hidden>
              /
            </span>
            {workerOwner ? (
              <>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 px-1.5 text-xs"
                  title={`Back to ${targetLabel(workerOwner.target_name)} lead`}
                  onClick={() => panes.open(workerOwner.target_name)}
                >
                  <ChevronLeft size={12} />
                  <span>{targetLabel(workerOwner.target_name)}</span>
                </Button>
                <span className="text-xs text-muted-foreground/50" aria-hidden>
                  /
                </span>
                <span className="flex min-w-0 items-center gap-1.5 text-xs font-semibold text-foreground">
                  <span className="truncate">{describe('left').name}</span>
                </span>
              </>
            ) : (
              <span className="flex min-w-0 items-center gap-1.5 text-xs font-semibold text-foreground">
                <span className="truncate">{leftName || 'No session'}</span>
                {bead && (
                  <Badge variant="outline" className="shrink-0 font-mono text-[10px]">
                    {bead}
                  </Badge>
                )}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            {quadOn ? (
              <LayoutSwitcher value={layoutChoice} onChange={panes.setLayoutChoice} />
            ) : (
              panes.layout.visible !== 4 &&
              onQuadToggle && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-7"
                      data-testid="quad-open"
                      aria-label="Open four-slot layout"
                      onClick={onQuadToggle}
                    >
                      <Columns2 size={13} />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>Four slots</TooltipContent>
                </Tooltip>
              )
            )}
            {pair ? (
              <LeadSwitch model={model} panes={panes} allowBoth unreadTargets={unreadTargets} />
            ) : (
              panes.panes.left.targetName && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-7"
                      aria-label="Toggle split"
                      onClick={panes.toggleSplit}
                    >
                      <Columns2 size={13} />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>{paneCount === 2 ? 'Close split (⌘\\)' : 'Split (⌘\\)'}</TooltipContent>
                </Tooltip>
              )
            )}
            {mismatchedAgy && pair && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-6 text-[11px]"
                title={`Re-link right pane to ${targetLabel(pair.agy.target_name)}`}
                onClick={() => panes.place(1, pair.agy.target_name)}
              >
                Sync {targetLabel(pair.agy.target_name)}
              </Button>
            )}
          </div>

          <div className="oc-topbar__right flex items-center justify-end gap-1.5">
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
                      className={cn('size-7', notificationsEnabled && 'text-[var(--color-accent-ink)]')}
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
            {onToggleFeed ? (
              needsCount > 0 ? (
                <button
                  type="button"
                  className="oc-decisions inline-flex h-7 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-full border border-[var(--risk-border)] bg-[var(--risk-bg)] px-2.5 text-[11px] font-medium text-destructive transition-colors hover:bg-[var(--risk-bg)]/80"
                  title="Toggle Feedbar (⌘I)"
                  onClick={onToggleFeed}
                >
                  <span className="sb-dot sb-dot--risk" aria-hidden />
                  <span>{needsCount} needs you</span>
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
            <button
              type="button"
              className="oc-phone-bar__title flex h-9 min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md px-1 text-left text-foreground active:bg-accent"
              aria-label={`${phoneName || 'No session'}: switch session`}
              onClick={onOpenSessions}
            >
              {pair ? (
                <span className="oc-glyph" data-tone={model.visual(pair.web.target_name).tone}>
                  {model.visual(pair.web.target_name).glyph}
                </span>
              ) : (
                glyph(active)
              )}
              <span className="truncate text-[13px] font-semibold text-foreground">
                {phoneName || 'No session'}
              </span>
              <ChevronDown size={14} className="shrink-0 text-muted-foreground" aria-hidden />
            </button>
            {pair && <LeadSwitch model={model} panes={panes} allowBoth={false} unreadTargets={unreadTargets} />}
            {webPush && <PushNotificationBell webPush={webPush} variant="phone" />}
            <RefreshButton
              variant="phone"
              refreshing={refreshing}
              onRefresh={onRefresh ?? (() => panes.reload(activePane))}
            />
          </div>

          {opencodeDown ? (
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
          ) : (
            <>
            {panes.undo && (
              <div
                className="flex items-center justify-between gap-3 border-b border-border bg-muted px-4 py-1.5 text-xs text-foreground"
                role="status"
                data-testid="slot-undo-toast"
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
                className="flex items-center justify-between gap-3 border-b border-[var(--attn-border)] bg-[var(--attn-bg)] px-4 py-1.5 text-xs text-[var(--color-attn)]"
                role="status"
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
            </>
          )}

          {quad ? (
            <div
              className="am-quad-grid min-h-0 flex-1"
              data-testid="quad-grid"
              data-arrangement={quad.arrangement}
              style={{ gridTemplateColumns: quad.columns }}
            >
              {quad.visible.map((i) => (
                // Source order is slot order; the grid's column count decides row vs 2x2.
                // Keyed by the session in the slot (never the index): a swap re-parents the
                // same mounted pane, so its scroll position and drafts survive.
                <div
                  key={panes.slots[i]?.targetName || `empty-${i}`}
                  className="am-quad-cell min-h-0 min-w-0"
                  data-slot-group={i < 2 ? 'lead' : 'watch'}
                  data-quad-slot={i}
                >
                  <MountProbe slot={i} />
                  {renderPane(i)}
                </div>
              ))}
            </div>
          ) : (
          <PanelGroup
            className="oc-panel-group min-h-0 flex-1"
            direction="horizontal"
            autoSaveId={PANELS_AUTOSAVE_KEY}
            storage={panes.panelStorage}
          >
            <Panel
              className="oc-panel oc-panel--left min-h-0 min-w-0"
              id="oc-left"
              order={1}
              minSize={paneCount === 2 && !isPhone ? leftMin : 30}
              defaultSize={defaultSizes[0]}
            >
              {renderPane('left')}
            </Panel>
            <PanelResizeHandle className="oc-divider w-px bg-border transition-colors hover:bg-input data-[resize-handle-active]:bg-input" />
            <Panel
              className="oc-panel oc-panel--right min-h-0 min-w-0"
              id="oc-right"
              order={2}
              ref={rightRef}
              collapsible
              collapsedSize={0}
              minSize={rightMin}
              defaultSize={defaultSizes[1]}
            >
              {renderPane('right')}
            </Panel>
          </PanelGroup>
          )}
        </div>
      </section>
    </TooltipProvider>
  )
}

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
                <span className="truncate">{targetLabel(t.target_name)}</span>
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
