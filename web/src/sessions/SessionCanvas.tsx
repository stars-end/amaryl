import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Bell,
  BellOff,
  Check,
  ChevronDown,
  ChevronLeft,
  Cloud,
  Columns2,
  Copy,
  Grid2x2,
  Maximize2,
  Minimize2,
  Pin,
  PinOff,
  RefreshCw,
  Rows3,
  Terminal,
  X,
} from 'lucide-react'
import { Panel, PanelGroup, PanelResizeHandle, type ImperativePanelHandle } from 'react-resizable-panels'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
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
  workerHostTag,
  type PaneProblem,
  type PaneSide,
  type PaneState,
  type SessionModel,
} from './model'
import { LEGACY_PANELS_AUTOSAVE_KEY as PANELS_AUTOSAVE_KEY } from './paneSlots'
import { planQuad, slotMinPx } from './quadLayout'
import type { Panes } from './usePanes'
import { LeadSwitch, leadPair } from './LeadSwitch'
import { PaneChromeContext, PaneMetaContext, type HandoffDraft, type PaneChrome, type PaneMeta } from './paneMeta'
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
  const [meta, setMeta] = useState<Record<PaneSide, PaneMeta>>({ left: {}, right: {} })
  const reportLeft = useCallback(
    (m: PaneMeta) => setMeta((s) => (s.left.usage === m.usage && s.left.fill === m.fill ? s : { ...s, left: m })),
    [],
  )
  const reportRight = useCallback(
    (m: PaneMeta) => setMeta((s) => (s.right.usage === m.usage && s.right.fill === m.fill ? s : { ...s, right: m })),
    [],
  )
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

  // Four-slot presets (ultrawide): a CSS grid of 4 or 2 columns, or the plain two-pane split when nothing fits.
  const quadPlan = useMemo(
    () =>
      panes.quad
        ? planQuad({
            preset: panes.preset,
            width: canvasWidth,
            mins: panes.slots.slice(0, 4).map((s) => slotMinPx(s.kind)),
          })
        : null,
    [panes.quad, panes.preset, canvasWidth, panes.slots],
  )
  const quadOn = Boolean(quadPlan && quadPlan.arrangement !== 'fallback' && !isPhone)
  const quad = quadOn && quadPlan ? quadPlan : null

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
    const pane: PaneState = index < 2 ? panes.panes[index === 0 ? 'left' : 'right'] : { targetName: panes.slots[index]?.targetName ?? '', url: panes.slots[index]?.url ?? null, ...(panes.slots[index]?.label ? { label: panes.slots[index].label } : {}) }
    const target = model.byName.get(pane.targetName)
    const worker = pane.targetName.startsWith('worker:')
    const workerObj = worker ? model.findWorker(pane.targetName)?.worker : undefined
    const agy = isAgy(target) || Boolean(pane.url?.startsWith(REX_TERMINAL_PREFIX) || pane.url?.startsWith(AGY_ACP_PREFIX))
    const acp = target?.delivery_mode === 'agy-acp' || Boolean(pane.url?.startsWith(AGY_ACP_PREFIX))
    const cfHarness = isCfHarness(target) || Boolean(pane.url?.startsWith(CF_HARNESS_PREFIX))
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
      vis: worker ? { glyph: 'W', tone: 'emerald' } : model.visual(pane.targetName),
      live: worker ? Boolean(workerObj?.active) : isLive(target?.state),
      updatedAt: worker ? workerObj?.updated_at : target?.updated_at,
      needsAttention: worker ? workerObj?.needs_attention : target?.needs_attention,
      attentionSummary: worker ? workerObj?.attention_summary : target?.attention_summary,
    }
  }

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
    const chrome: PaneChrome = {
      name: d.name,
      showSplitControls: paneCount === 2,
      maximized: maximizedSlot === index,
      onReload: () => panes.reloadSlot(index),
      onToggleMaximize: () => panes.setMaximizedSlot(index),
      onClose: index > 0 && paneCount === 2 ? panes.closeRight : undefined,
      onHandoff,
    }
    return (
      <div
        className={cn(
          'relative flex h-full min-h-0 flex-col',
          d.agy ? 'bg-card' : 'bg-background',
        )}
        data-side={sideKey}
        data-pane-slot={index}
        data-focus-area={index < 2 ? sideKey : `slot-${index + 1}`}
        data-agy={d.agy || undefined}
        data-acp-merged={mergedAcp || undefined}
        data-active={paneCount === 2 && activeIndex === index}
        data-pinned={panes.slots[index]?.pinned || undefined}
        onFocusCapture={() => panes.setActiveIndex(index)}
        onPointerDownCapture={() => panes.setActiveIndex(index)}
      >
        {!mergedAcp && (
          <div className="flex h-10 shrink-0 items-center justify-between gap-2.5 border-b border-border px-3 pl-4 max-md:hidden">
            <div className="flex min-w-0 items-center gap-2">
              {glyph(d)}
              <span className="truncate text-xs font-semibold text-foreground">{d.name || 'No session'}</span>
              <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                {d.cfHarness
                  ? 'Cloudflare Native'
                  : d.acp
                    ? 'ACP'
                    : d.agy
                      ? 'Rex'
                      : d.worker
                        ? d.workerHostTag
                          ? `OpenCode · ${d.workerHostTag}`
                          : 'OpenCode · worker'
                        : 'OpenCode · lead'}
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
              {d.acp && meta[sideKey].usage && (
                <span className="inline-flex h-6 items-center gap-1.5 px-2 font-mono text-[10px] text-muted-foreground tabular-nums" title="Context window used">
                  <Progress
                    value={Math.max(4, Math.round((meta[sideKey].fill || 0) * 100))}
                    tone="accent"
                    className="h-1 w-7"
                  />
                  <span>{meta[sideKey].usage}</span>
                </span>
              )}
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
              {index >= 2 && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-6"
                      aria-label={panes.slots[index]?.pinned ? 'Unpin slot' : 'Pin slot'}
                      aria-pressed={Boolean(panes.slots[index]?.pinned)}
                      onClick={() => panes.pin(index, !panes.slots[index]?.pinned)}
                    >
                      {panes.slots[index]?.pinned ? <PinOff size={13} /> : <Pin size={13} />}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>{panes.slots[index]?.pinned ? 'Unpin: auto ranking may replace this slot' : 'Pin: keep this session in this slot'}</TooltipContent>
                </Tooltip>
              )}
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
                          aria-label="Close right pane"
                          onClick={panes.closeRight}
                        >
                          <X size={13} />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>Close (⌘\)</TooltipContent>
                    </Tooltip>
                  )}
                </>
              )}
            </div>
          </div>
        )}
        <div className="oc-pane__deck" hidden={Boolean(problem) || !url}>
          <PaneChromeContext.Provider value={chrome}>
            <PaneMetaContext.Provider value={index === 0 ? reportLeft : reportRight}>
              <ConversationDeck
                pane={index === 0 ? 'Left' : index === 1 ? 'Right' : `Slot${index + 1}`}
                name={d.pane.targetName}
                url={problem ? null : url}
                label={d.name}
                reloadKey={panes.slotReloadKeys[index] ?? 0}
                hideStrip
                active={onThisScreen && !problem && Boolean(url)}
                onSelect={(name, u) => panes.openSlot(index, name, u)}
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
                  ? { label: `Show ${targetLabel(peer.target_name)} in OpenCode`, run: () => panes.openWorkspace(peer.target_name) }
                  : undefined
            }
          />
        ) : !url ? (
          index >= 2 ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-1 p-6 text-center text-xs text-muted-foreground">
              <p>Auto slot</p>
              <p>The most urgent session fills this slot. Pin a slot to keep it.</p>
            </div>
          ) : (
            <EmptyCanvas model={model} available={available} onOpen={(name) => panes.openWorkspace(name, { isPhone })} />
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
                  onClick={() => panes.openWorkspace(workerOwner.target_name, { isPhone })}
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
            {quadOn && (
              <>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className={cn('size-7', panes.preset === 'grid' && 'text-[var(--color-accent-ink)]')}
                      data-testid="quad-preset-toggle"
                      aria-label={panes.preset === 'grid' ? 'Switch to four across' : 'Switch to 2x2 grid'}
                      aria-pressed={panes.preset === 'grid'}
                      onClick={panes.togglePreset}
                    >
                      {panes.preset === 'grid' ? <Rows3 size={13} /> : <Grid2x2 size={13} />}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>{panes.preset === 'grid' ? 'Four across' : '2x2 grid'}</TooltipContent>
                </Tooltip>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-7"
                      data-testid="quad-close"
                      aria-label="Close four-slot layout"
                      onClick={panes.toggleQuad}
                    >
                      <X size={13} />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>Back to two panes</TooltipContent>
                </Tooltip>
              </>
            )}
            {!quadOn && panes.layout.visible !== 4 && onQuadToggle && (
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
                onClick={() => panes.openWorkspace(pair.web.target_name, { forceAgy: true })}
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
            panes.notice && (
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
            )
          )}

          {quad ? (
            <div
              className="am-quad-grid min-h-0 flex-1"
              data-testid="quad-grid"
              data-arrangement={quad.arrangement}
              style={{ gridTemplateColumns: quad.columns }}
              onScrollCapture={(e) => {
                const slot = (e.target as HTMLElement).closest<HTMLElement>("[data-pane-slot]")
                if (!slot) return
                const el = e.target as HTMLElement
                panes.lockSlot(Number(slot.dataset.paneSlot), el.scrollTop + el.clientHeight < el.scrollHeight - 4)
              }}
            >
              {quad.visible.map((i) => (
                // Source order is slot order; the grid's column count decides row vs 2x2.
                <div key={i} className="am-quad-cell min-h-0 min-w-0">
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
