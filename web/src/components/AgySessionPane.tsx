import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual'
import { Activity, ArrowDown, History, MessageSquarePlus, RefreshCw, Send } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { LightboxHost } from '@/components/lightboxContext'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import {
  cancelAgyTurn,
  clearAgyCarryover,
  getAgyHistory,
  getAgyMessages,
  retryAgyStalled,
  sendAgyPrompt,
  setAgyConfig,
  switchAgyConversation,
} from '../api'
import type {
  AgyMessage,
  AgySavedConversation,
} from '../types'
import { AgyStar } from '../shell/Emblem'
import { PaneChromeContext, useReportPaneMeta } from '../sessions/paneMeta'
import { PaneSessionSwitcher } from '../sessions/PaneSessionSwitcher'
import { PaneOverflowMenu } from '../sessions/PaneChromeBits'
import { sessionStore } from '../sessions/sessionStore'
import { useReportSessionWidgets } from '../sessions/sessionWidgetStore'
import { composeWidgetChoiceMessage } from '../inbox/WidgetView'
import {
  formatAgyWaitingBanner,
  resolveAgySessionStatus,
} from '../views/agySessionStatusModel'
import { useAgySessionStream } from '../hooks/useAgySessionStream'
import { useTranscriptSize } from '../hooks/transcriptSize'
import {
  containerWidthChanged,
  remeasureAllRows,
  remeasureMountedRows,
  remeasureTailRow,
} from '../hooks/agyVirtualizerMeasurement'
import {
  DEFAULT_VISIBLE_MESSAGES,
  LOAD_MORE_STEP,
  RESTORE_MAX_FRAMES,
  RESTORE_MAX_MS,
  TAIL_UNVIRTUALIZED_TURNS,
  computeRolledVisibleCount,
  evaluateScrollPosition,
  isScrollIntentKey,
  resolveSessionScrollAction,
  restoreNeedsRetry,
  shouldIgnoreFeedScroll,
  shouldRestoreOnMount,
} from '../hooks/agyScrollState'
import { formatPT, formatPTTooltip } from '../utils/time'
import { AgyComposer, type AgyComposerHandle, type PendingImage, type QueuedPrompt } from './AgyComposer'
import { PromptNav, SessionExportMenu, TranscriptQuoteAction } from './TranscriptActions'
import { useTranscriptQuote } from '../hooks/useTranscriptQuote'
import { usePromptHop } from '../hooks/usePromptHop'
import { exportBlob, exportFileName, exportSession, triggerDownload, type ExportFormat } from '../lib/sessionExport'
import { AgySchedules } from './AgySchedules'
import { ContextXRayDrawer } from './ContextXRayDrawer'
import { QuotaExhaustedBanner } from './QuotaExhaustedBanner'
import { normalizeContextXray } from '../lib/contextXray'
import { classifyQuotaExhausted } from '../lib/quotaExhausted'
import {
  AGY_NOISE_LABELS,
  buildPortableHandoff,
  formatDiffNotesPrompt,
  loadNoiseMode,
  saveNoiseMode,
  type AgyNoiseMode,
  type DiffAnnotation,
} from './agyHandoff'
import {
  isToolRunningStatus,
  normalizeToolDisplay,
  reconcileMessageTools,
} from './agyToolFormat'
import {
  SessionErrorBanner,
  SessionMessageItem,
  SimpleMarkdown,
  TranscriptSizeToggle,
  formatTokens,
  renderInline,
  type DiffNoteHandlers,
} from './sessionViewPrimitives'
import './agy-pane.css'

interface Props {
  target: string
  reloadKey?: number
  active?: boolean
  registerRefresher?: (fn: () => Promise<void>) => () => void
  /** How validated widgets render in the transcript: inline, or a chip that opens the Stage. */
  widgetsPresentation?: 'inline' | 'chip'
  /** Opens this session's Stage on a message's widgets. */
  onOpenStageWidgets?: (messageId: string) => void
}

export const AgySessionPane = memo(function AgySessionPane({
  target,
  reloadKey = 0,
  active = true,
  registerRefresher,
  widgetsPresentation = 'inline',
  onOpenStageWidgets,
}: Props) {
  const {
    snap,
    setSnap,
    appendOptimistic,
    removeOptimistic,
    prependPage,
    applyLocalDelta,
    loading,
    setLoading,
    err,
    setErr,
    refresh,
    schedulesRevision,
  } = useAgySessionStream({
    target,
    active,
    reloadKey,
  })

  useEffect(() => {
    if (!active || !registerRefresher) return
    return registerRefresher(refresh)
  }, [active, registerRefresher, refresh])

  const [queued, setQueued] = useState<QueuedPrompt[]>([])
  const [diffNotes, setDiffNotes] = useState<DiffAnnotation[]>([])
  const [noiseMode, setNoiseMode] = useState<AgyNoiseMode>(loadNoiseMode)
  const [xrayOpen, setXrayOpen] = useState(false)
  const [transcriptSize, setTranscriptSize] = useTranscriptSize()
  const [sending, setSending] = useState(false)
  const [retrying, setRetrying] = useState(false)
  const [loadingEarlier, setLoadingEarlier] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [history, setHistory] = useState<AgySavedConversation[]>([])
  const [historyLoading, setHistoryLoading] = useState(false)
  const [clearingCarryover, setClearingCarryover] = useState(false)
  const [carryoverCollapsed, setCarryoverCollapsed] = useState(false)
  const [visibleCount, setVisibleCount] = useState(DEFAULT_VISIBLE_MESSAGES)
  // Seeded from the session-keyed store: a pane re-mounted for a scrolled-up session shows
  // the jump pill immediately, before its first scroll event.
  const [showJumpLatest, setShowJumpLatest] = useState(() => !sessionStore.scroll(target).stickToBottom)

  const paneRef = useRef<HTMLDivElement>(null)
  const feedRef = useRef<HTMLDivElement>(null)
  const feedContentRef = useRef<HTMLDivElement>(null)
  const lastMeasuredWidthRef = useRef<number | null>(null)
  const composerRef = useRef<AgyComposerHandle>(null)
  const stickBottom = useRef(sessionStore.scroll(target).stickToBottom)
  const savedScrollTopRef = useRef(sessionStore.scroll(target).scrollTop)
  const activeRef = useRef(active)
  activeRef.current = active
  // Quote-to-Reply: the selection tracker and its one floating action (replaces Highlight-to-Cite).
  const { quotePopup, dismissQuote } = useTranscriptQuote({ feedRef, paneRef, active })
  const programmaticScrollRef = useRef(false)
  const programmaticTimerRef = useRef<number | null>(null)
  const scrollRafRef = useRef<number | null>(null)
  const visibleCountRef = useRef(visibleCount)
  visibleCountRef.current = visibleCount
  const prevScrollSignalsRef = useRef({
    target,
    reloadKey,
    sessionId: '',
    loading: true,
    active,
  })
  const prevMsgCountRef = useRef(0)
  const sentHistoryRef = useRef<string[]>([])
  const queuedRef = useRef<QueuedPrompt[]>(queued)
  queuedRef.current = queued
  const prevWorkingRef = useRef<boolean>(false)
  const sendingRef = useRef<boolean>(sending)
  sendingRef.current = sending

  const messages = snap?.messages || []
  // The Right Rail Stage and the Inbox read this pane's latest widget message from here.
  // `null` until the snapshot has loaded: a remount must not withdraw the session's report.
  useReportSessionWidgets(target, snap ? messages : null, active)
  const xrayStats = useMemo(
    () =>
      normalizeContextXray(undefined, {
        tokens: snap?.usage ? { used: snap.usage.used, size: snap.usage.size } : null,
        messages,
      }),
    [snap?.usage, messages],
  )
  useEffect(() => {
    setXrayOpen(false)
  }, [target, reloadKey])
  const hiddenCount = Math.max(0, messages.length - visibleCount)
  const visibleMessages = useMemo(
    () => (hiddenCount > 0 ? messages.slice(-visibleCount) : messages),
    [messages, visibleCount, hiddenCount],
  )
  const visibleLenRef = useRef(visibleMessages.length)
  visibleLenRef.current = visibleMessages.length
  const tailKey =
    visibleMessages.length > 0
      ? (visibleMessages[visibleMessages.length - 1]?.id ?? visibleMessages.length - 1)
      : null
  const lastTailKeyRef = useRef<string | number | null>(tailKey)

  const virtualizer = useVirtualizer({
    count: visibleMessages.length,
    getScrollElement: () => feedRef.current,
    getItemKey: (index) => visibleMessages[index]?.id ?? index,
    estimateSize: () => 120,
    overscan: 8,
    rangeExtractor: (range) =>
      range.count <= 32
        ? Array.from({ length: range.count }, (_, i) => i)
        : defaultRangeExtractor(range),
  })
  const virtualizerRef = useRef(virtualizer)
  virtualizerRef.current = virtualizer
  const lastMeasuredSizeRef = useRef(transcriptSize)

  const clearPendingScrollSync = useCallback(() => {
    if (scrollRafRef.current !== null) {
      cancelAnimationFrame(scrollRafRef.current)
      scrollRafRef.current = null
    }
    if (programmaticTimerRef.current !== null) {
      window.clearTimeout(programmaticTimerRef.current)
      programmaticTimerRef.current = null
    }
    programmaticScrollRef.current = false
  }, [])

  const performSnapToBottom = useCallback(() => {
    const el = feedRef.current
    if (!el || !activeRef.current) return
    programmaticScrollRef.current = true
    if (programmaticTimerRef.current !== null) {
      window.clearTimeout(programmaticTimerRef.current)
    }
    const count = visibleLenRef.current
    if (count > 0) {
      virtualizerRef.current.scrollToIndex(count - 1, { align: 'end', behavior: 'auto' })
    }
    el.scrollTop = el.scrollHeight
    programmaticTimerRef.current = window.setTimeout(() => {
      programmaticScrollRef.current = false
      programmaticTimerRef.current = null
    }, 80)
  }, [])

  const scheduleSnapToBottom = useCallback(() => {
    if (!activeRef.current) return
    if (scrollRafRef.current !== null) return
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null
      if (!activeRef.current || !stickBottom.current) return
      performSnapToBottom()
    })
  }, [performSnapToBottom])

  useEffect(() => {
    if (!active) return
    if (lastMeasuredSizeRef.current === transcriptSize) return
    lastMeasuredSizeRef.current = transcriptSize
    // Re-measure only rows that are currently mounted. Wiping the whole size cache here
    // would collapse every unmounted off-screen row back to estimateSize and make the
    // pane jump; remounted rows are re-measured by their ResizeObserver instead.
    remeasureMountedRows(virtualizerRef.current, feedContentRef.current)
    if (stickBottom.current) {
      performSnapToBottom()
      scheduleSnapToBottom()
    }
  }, [transcriptSize, active, performSnapToBottom, scheduleSnapToBottom])

  useEffect(() => {
    setDiffNotes([])
    setQueued([])
    setClearingCarryover(false)
    setVisibleCount(DEFAULT_VISIBLE_MESSAGES)
    // Scroll position is session-keyed state (sessionStore), not pane-local state: it is
    // deliberately NOT zeroed here, so a move/swap that re-mounts the pane restores it.
    composerRef.current?.clearAttachments()
  }, [target, reloadKey])

  const effectiveLoading = loading || Boolean(snap?.loading)

  useLayoutEffect(() => {
    if (!active) {
      clearPendingScrollSync()
    }
  }, [active, clearPendingScrollSync])

  useLayoutEffect(() => {
    const prev = prevScrollSignalsRef.current
    const nextSessionId = snap?.session_id || ''
    const action = resolveSessionScrollAction({
      prevTarget: prev.target,
      nextTarget: target,
      prevReloadKey: prev.reloadKey,
      nextReloadKey: reloadKey,
      prevSessionId: prev.sessionId,
      nextSessionId,
      prevLoading: prev.loading,
      nextLoading: effectiveLoading,
      prevActive: prev.active,
      nextActive: active,
      wasPinned: stickBottom.current,
    })
    const becameActive = !prev.active && active
    // A moved/swapped pane keeps its session's stored position: restore it, never force-scroll.
    const restore = shouldRestoreOnMount({ wasPinned: stickBottom.current, savedScrollTop: savedScrollTopRef.current, snapToBottom: action.snapToBottom })
    prevScrollSignalsRef.current = {
      target,
      reloadKey,
      sessionId: nextSessionId,
      loading: effectiveLoading,
      active,
    }
    if (action.resetVisibleCount) {
      setVisibleCount(DEFAULT_VISIBLE_MESSAGES)
    }
    if (action.resetPinned && !restore) {
      stickBottom.current = true
      setShowJumpLatest(false)
    }
    if (action.snapToBottom && active && !restore) {
      remeasureAllRows(virtualizerRef.current, feedContentRef.current)
      performSnapToBottom()
      scheduleSnapToBottom()
    } else if ((becameActive || restore) && !stickBottom.current && savedScrollTopRef.current > 0) {
      const el = feedRef.current
      const savedTop = savedScrollTopRef.current
      if (el) {
        programmaticScrollRef.current = true
        el.scrollTop = savedTop
        // The virtualizer may not have measured its rows yet (scrollHeight ~ clientHeight), which
        // clamps the restore to 0; the resulting scroll event would read as "at bottom" and re-pin.
        // Hold the unpinned state and keep retrying until the position takes (bounded), or until
        // the user scrolls away from it.
        const startedAt = performance.now()
        let frames = 0
        let reapplied = false
        const retry = () => {
          const cur = feedRef.current
          if (!cur || !activeRef.current) {
            programmaticScrollRef.current = false
            return
          }
          if (!restoreNeedsRetry(cur, savedTop)) {
            programmaticScrollRef.current = false
            return
          }
          // Feed is tall enough now but the position has not taken: apply it once more. Only if it
          // still does not hold on the next frame did a real user scroll move it -> abandon.
          if (cur.scrollHeight - cur.clientHeight >= savedTop && reapplied) {
            programmaticScrollRef.current = false
            return
          }
          if (cur.scrollHeight - cur.clientHeight >= savedTop) reapplied = true
          if (frames >= RESTORE_MAX_FRAMES || performance.now() - startedAt >= RESTORE_MAX_MS) {
            programmaticScrollRef.current = false
            return
          }
          frames += 1
          cur.scrollTop = savedTop
          requestAnimationFrame(retry)
        }
        requestAnimationFrame(retry)
      }
    }
  }, [target, reloadKey, snap?.session_id, effectiveLoading, active, performSnapToBottom, scheduleSnapToBottom])

  useLayoutEffect(() => {
    const prevTailKey = lastTailKeyRef.current
    lastTailKeyRef.current = tailKey
    if (!active || tailKey === null || prevTailKey === tailKey) return
    // Appending a message changes only the new tail row; never invalidate earlier heights.
    remeasureTailRow(virtualizerRef.current, feedContentRef.current, visibleMessages.length - 1)
  }, [tailKey, visibleMessages.length, active])

  useEffect(() => {
    const msgs = snap?.messages || []
    const hist: string[] = []
    for (const m of msgs) {
      if (m.role === 'user' && m.text && m.text.trim()) {
        const t = m.text.trim()
        if (hist[hist.length - 1] !== t) hist.push(t)
      }
    }
    if (hist.length > 0) {
      sentHistoryRef.current = hist
    }
  }, [snap?.messages])

  useEffect(() => {
    const count = snap?.messages?.length || 0
    const prevCount = prevMsgCountRef.current
    prevMsgCountRef.current = count
    if (count > prevCount && stickBottom.current && visibleCountRef.current > DEFAULT_VISIBLE_MESSAGES) {
      setVisibleCount((cur) => computeRolledVisibleCount(cur, 'new_message_while_pinned', count))
    }
  }, [snap?.messages?.length])

  useLayoutEffect(() => {
    if (!active || !stickBottom.current) return
    performSnapToBottom()
    scheduleSnapToBottom()
  }, [active, snap?.messages, snap?.carry_over, snap?.state, noiseMode, visibleCount, performSnapToBottom, scheduleSnapToBottom])

  useEffect(() => {
    if (!active) return
    const contentEl = feedContentRef.current
    if (!contentEl || typeof ResizeObserver === 'undefined') return
    lastMeasuredWidthRef.current = contentEl.clientWidth > 0 ? contentEl.clientWidth : null
    const ro = new ResizeObserver(() => {
      const width = contentEl.clientWidth
      if (lastMeasuredWidthRef.current === null) {
        if (width > 0) lastMeasuredWidthRef.current = width
      } else if (containerWidthChanged(lastMeasuredWidthRef.current, width)) {
        lastMeasuredWidthRef.current = width
        // A real width change alters wrapping (and therefore row heights) for every row.
        remeasureAllRows(virtualizerRef.current, contentEl)
      }
      if (activeRef.current && stickBottom.current) {
        performSnapToBottom()
        scheduleSnapToBottom()
      }
    })
    ro.observe(contentEl)
    return () => ro.disconnect()
  }, [active, performSnapToBottom, scheduleSnapToBottom])

  useLayoutEffect(() => {
    const feed = feedRef.current
    if (!feed) return
    const cancelOnUserIntent = () => {
      if (!activeRef.current) return
      clearPendingScrollSync()
    }
    const onFeedKeyDown = (e: KeyboardEvent) => {
      if (!activeRef.current || e.metaKey || e.ctrlKey || e.altKey) return
      const targetEl = e.target as HTMLElement | null
      if (
        targetEl &&
        (targetEl.tagName === 'INPUT' ||
          targetEl.tagName === 'TEXTAREA' ||
          targetEl.tagName === 'SELECT' ||
          targetEl.isContentEditable)
      ) {
        return
      }
      if (isScrollIntentKey(e.key)) {
        clearPendingScrollSync()
      }
    }
    feed.addEventListener('wheel', cancelOnUserIntent, { passive: true, capture: true })
    feed.addEventListener('pointerdown', cancelOnUserIntent, { passive: true, capture: true })
    feed.addEventListener('touchstart', cancelOnUserIntent, { passive: true, capture: true })
    feed.addEventListener('keydown', onFeedKeyDown, { capture: true })
    return () => {
      feed.removeEventListener('wheel', cancelOnUserIntent, { capture: true })
      feed.removeEventListener('pointerdown', cancelOnUserIntent, { capture: true })
      feed.removeEventListener('touchstart', cancelOnUserIntent, { capture: true })
      feed.removeEventListener('keydown', onFeedKeyDown, { capture: true })
    }
  }, [clearPendingScrollSync])

  useEffect(() => clearPendingScrollSync, [clearPendingScrollSync])

  const onScroll = useCallback(() => {
    const el = feedRef.current
    if (!el) return
    const metrics = {
      scrollHeight: el.scrollHeight,
      scrollTop: el.scrollTop,
      clientHeight: el.clientHeight,
    }
    if (shouldIgnoreFeedScroll(activeRef.current, metrics)) return
    const res = evaluateScrollPosition({
      metrics,
      wasPinned: stickBottom.current,
      isProgrammatic: programmaticScrollRef.current,
      active: activeRef.current,
    })
    stickBottom.current = res.pinned
    if (!programmaticScrollRef.current) {
      savedScrollTopRef.current = metrics.scrollTop
    }
    // Scroll position is session state (keyed by session, not slot): a slot move never loses it.
    sessionStore.setScroll(target, { scrollTop: savedScrollTopRef.current, stickToBottom: stickBottom.current })
    setShowJumpLatest((cur) => (cur === res.showJumpLatest ? cur : res.showJumpLatest))
    if (res.shouldRollOffBuffer && visibleCountRef.current > DEFAULT_VISIBLE_MESSAGES) {
      setVisibleCount((cur) =>
        computeRolledVisibleCount(cur, 'return_to_bottom', snap?.messages?.length || 0),
      )
      scheduleSnapToBottom()
    }
    dismissQuote()
  }, [snap?.messages?.length, scheduleSnapToBottom, dismissQuote])

  const onJumpToLatest = useCallback(() => {
    stickBottom.current = true
    setShowJumpLatest(false)
    if (visibleCountRef.current > DEFAULT_VISIBLE_MESSAGES) {
      setVisibleCount((cur) =>
        computeRolledVisibleCount(cur, 'return_to_bottom', snap?.messages?.length || 0),
      )
    }
    performSnapToBottom()
    scheduleSnapToBottom()
  }, [snap?.messages?.length, performSnapToBottom, scheduleSnapToBottom])

  const dispatchNow = useCallback(
    async (text: string, imgs: PendingImage[], sendNow = false) => {
      if ((!text && imgs.length === 0) || sendingRef.current) return false
      setSending(true)
      setErr('')
      stickBottom.current = true
      setShowJumpLatest(false)
      if (visibleCountRef.current > DEFAULT_VISIBLE_MESSAGES) {
        setVisibleCount(DEFAULT_VISIBLE_MESSAGES)
      }
      const payloadImages = imgs.map((img) => ({ mimeType: img.mimeType, data: img.data }))
      const optId = `opt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
      const optMsg: AgyMessage = {
        id: optId,
        role: 'user',
        text,
        source: 'web',
        at: new Date().toISOString(),
        optimistic: true,
        ...(payloadImages.length > 0
          ? { images: payloadImages.map((img) => ({ mimeType: img.mimeType })) }
          : {}),
      }
      const prevStateBeforeSend = snap?.state || 'idle'
      appendOptimistic(optMsg)
      performSnapToBottom()
      scheduleSnapToBottom()
      if (text && sentHistoryRef.current[sentHistoryRef.current.length - 1] !== text) {
        sentHistoryRef.current = [...sentHistoryRef.current.slice(-49), text]
      }
      try {
        const res = await sendAgyPrompt(target, text, payloadImages, { sendNow })
        if (res && typeof res === 'object' && res.status === 'held') {
          // Background task still running: the server parked the prompt instead of sending
          // it. Drop the optimistic bubble; the held prompt is rendered from the snapshot.
          removeOptimistic(optId, 'working')
          if (res.background_tasks || res.state) {
            applyLocalDelta({
              type: 'state_update',
              payload: {
                ...(typeof res.state === 'string' ? { state: res.state } : {}),
                background_pending: true,
                ...(Array.isArray(res.background_tasks) ? { background_tasks: res.background_tasks } : {}),
              },
            })
          }
          return true
        }
        if (res && typeof res === 'object' && res.message && typeof res.message === 'object') {
          applyLocalDelta({
            type: 'user_message',
            payload: {
              message: res.message as Record<string, unknown>,
              ...(typeof res.state === 'string' ? { state: res.state } : {}),
            },
          })
        }
        return true
      } catch (e) {
        removeOptimistic(optId, prevStateBeforeSend)
        setErr(e instanceof Error ? e.message : 'Failed to send prompt')
        return false
      } finally {
        setSending(false)
      }
    },
    [target, snap?.state, setErr, appendOptimistic, removeOptimistic, applyLocalDelta, performSnapToBottom, scheduleSnapToBottom],
  )

  const isWorking = snap?.state === 'working'
  const status = useMemo(() => resolveAgySessionStatus(snap ?? { state: 'idle' }), [snap])
  const isWaitingOnBackground = status.kind === 'waiting' || status.kind === 'stalled'
  const isSessionLoading = Boolean(snap?.loading)

  useEffect(() => {
    const wasWorking = prevWorkingRef.current
    prevWorkingRef.current = isWorking
    if (wasWorking && !isWorking && queued.length > 0 && !sending) {
      const [first, ...rest] = queued
      setQueued(rest)
      void dispatchNow(first.text, first.images).then((ok) => {
        if (!ok) setQueued((prev) => [first, ...prev])
      })
    }
  }, [isWorking, queued, sending, dispatchNow])

  const onDispatchPrompt = useCallback(
    async (text: string, imgs: PendingImage[], mode: 'auto' | 'steer' | 'queue') => {
      if (isWaitingOnBackground) {
        // agy ended its turn but a task is still running: never steer. The server holds the
        // message and delivers it when the task finishes; ⌘↵ means Send now (interrupts it).
        return dispatchNow(text, imgs, mode === 'steer')
      }
      const shouldQueue = mode === 'queue' || (mode === 'auto' && isWorking)
      if (shouldQueue) {
        const entry: QueuedPrompt = {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          text,
          images: imgs,
        }
        setQueued((prev) => [...prev, entry])
        return true
      }
      return dispatchNow(text, imgs)
    },
    [isWorking, isWaitingOnBackground, dispatchNow],
  )

  const onSendNowHeld = useCallback(async () => {
    const held = snap?.waiting?.held_prompt
    if (!held || sendingRef.current) return
    const ok = await dispatchNow(held.text, [], true)
    if (!ok) setErr('Could not send the held message now')
  }, [snap?.waiting?.held_prompt, dispatchNow, setErr])

  const onRetryStalled = useCallback(async () => {
    setRetrying(true)
    setErr('')
    try {
      await retryAgyStalled(target)
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Retry failed')
    } finally {
      setRetrying(false)
    }
  }, [target, setErr])

  const onSteerQueued = useCallback(
    async (id: string) => {
      const item = queuedRef.current.find((q) => q.id === id)
      if (!item || sendingRef.current) return
      setQueued((prev) => prev.filter((q) => q.id !== id))
      const ok = await dispatchNow(item.text, item.images)
      if (!ok) setQueued((prev) => [item, ...prev])
    },
    [dispatchNow],
  )

  const onRemoveQueued = useCallback((id: string) => {
    setQueued((prev) => prev.filter((item) => item.id !== id))
  }, [])

  const onTakeQueuedForEdit = useCallback((id: string): QueuedPrompt | undefined => {
    const item = queuedRef.current.find((q) => q.id === id)
    if (!item) return undefined
    setQueued((prev) => prev.filter((q) => q.id !== id))
    return item
  }, [])

  const onCancel = useCallback(async () => {
    try {
      await cancelAgyTurn(target)
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Cancel failed')
    }
  }, [target, setErr])

  const diffHandlers = useMemo<DiffNoteHandlers>(
    () => ({
      notes: diffNotes,
      onAddNote: (note) => {
        setDiffNotes((prev) => [
          ...prev,
          { ...note, id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, resolved: false },
        ])
      },
      onToggleResolve: (id) => {
        setDiffNotes((prev) => prev.map((n) => (n.id === id ? { ...n, resolved: !n.resolved } : n)))
      },
      onDeleteNote: (id) => {
        setDiffNotes((prev) => prev.filter((n) => n.id !== id))
      },
    }),
    [diffNotes],
  )

  const activeDiffNotes = useMemo(() => diffNotes.filter((n) => !n.resolved), [diffNotes])

  const sendDiffNotes = useCallback(async () => {
    const prompt = formatDiffNotesPrompt(diffNotes)
    if (!prompt) return
    if (isWorking) {
      setQueued((prev) => [...prev, { id: `${Date.now()}-diff`, text: prompt, images: [] }])
      setDiffNotes((prev) => prev.map((n) => ({ ...n, resolved: true })))
      return
    }
    const ok = await dispatchNow(prompt, [])
    if (ok) {
      setDiffNotes((prev) => prev.map((n) => ({ ...n, resolved: true })))
    }
  }, [diffNotes, isWorking, dispatchNow])

  const onChangeNoise = useCallback((mode: AgyNoiseMode) => {
    setNoiseMode(mode)
    saveNoiseMode(mode)
  }, [])

  const onQuote = useCallback((text: string) => {
    dismissQuote()
    window.getSelection()?.removeAllRanges()
    composerRef.current?.addQuote(text)
  }, [dismissQuote])

  const onSelectDecision = useCallback((replyText: string) => {
    composerRef.current?.prefillDraft(replyText)
  }, [])

  const onChangeConfig = useCallback(
    async (configId: string, value: string) => {
      setErr('')
      try {
        const updated = await setAgyConfig(target, configId, value)
        setSnap(updated)
      } catch (e) {
        setErr(e instanceof Error ? e.message : 'Could not update setting')
      }
    },
    [target, setErr, setSnap],
  )

  const toggleHistory = useCallback(async () => {
    if (historyOpen) {
      setHistoryOpen(false)
      return
    }
    setHistoryOpen(true)
    setHistoryLoading(true)
    try {
      const list = await getAgyHistory(target)
      setHistory(list)
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not load saved threads')
    } finally {
      setHistoryLoading(false)
    }
  }, [historyOpen, target, setErr])

  const onSwitch = useCallback(
    async (sessionId: string) => {
      setHistoryOpen(false)
      setLoading(true)
      setErr('')
      try {
        const updated = await switchAgyConversation(target, sessionId)
        setSnap(updated)
      } catch (e) {
        setErr(e instanceof Error ? e.message : 'Could not switch thread')
      } finally {
        setLoading(false)
      }
    },
    [target, setLoading, setErr, setSnap],
  )

  const onClearCarryover = useCallback(async () => {
    if (clearingCarryover) return
    setClearingCarryover(true)
    setErr('')
    try {
      const updated = await clearAgyCarryover(target)
      setSnap(updated)
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Failed to clear carried-over context')
    } finally {
      setClearingCarryover(false)
    }
  }, [clearingCarryover, target, setErr, setSnap])

  const chrome = useContext(PaneChromeContext)
  const modelOpt = snap?.config_options?.find((o) => o.id === 'model')
  const thoughtOpt = snap?.config_options?.find((o) => o.id === 'thought_level')
  const tokenText = formatTokens(snap?.usage?.used, snap?.usage?.size)
  const fill = snap?.usage?.used && snap?.usage?.size ? Math.min(1, snap.usage.used / snap.usage.size) : 0
  useReportPaneMeta({ usage: tokenText, fill }, active)

  const optName = (o?: typeof modelOpt) =>
    o?.options?.find((c) => c.value === o.currentValue)?.name || o?.currentValue || ''
  const label = snap?.label || target
  const rawCarryOver = snap?.carry_over ?? null
  const carryOver =
    rawCarryOver &&
    (!rawCarryOver.consumed ||
      !rawCarryOver.to_session_id ||
      !snap?.session_id ||
      rawCarryOver.to_session_id === snap.session_id)
      ? rawCarryOver
      : null
  const carryoverKey = carryOver
    ? `${carryOver.from_account}:${carryOver.from_session_id || ''}:${carryOver.captured_at || ''}`
    : ''
  useEffect(() => {
    setCarryoverCollapsed(false)
  }, [target, carryoverKey])
  const thinkingName = optName(thoughtOpt)

  const { lastAssistant, toolCount } = useMemo(() => {
    let lastId: string | undefined
    let count = 0
    for (let i = 0; i < messages.length; i += 1) {
      const m = messages[i]
      if (m.role !== 'user' && m.text) lastId = m.id
      count += m.tools?.length || 0
    }
    return { lastAssistant: lastId, toolCount: count }
  }, [messages])

  const footnote = [
    optName(modelOpt),
    toolCount ? `${toolCount} tool call${toolCount > 1 ? 's' : ''}` : '',
    isWaitingOnBackground
      ? status.kind === 'stalled'
        ? 'stalled · Retry may interrupt the running background task'
        : 'waiting on background · Enter holds, ⌘↵ sends now (may interrupt)'
      : isWorking
        ? 'working · Enter queues, ⌘↵ steers'
        : 'ready · ↑ recalls prompt',
  ]
    .filter(Boolean)
    .join(' · ')

  const lastMsg = messages.length > 0 ? messages[messages.length - 1] : undefined
  const lastIsUser = lastMsg?.role === 'user'

  const workingPhase = useMemo(() => {
    if (!isWorking) return ''
    if (isWaitingOnBackground) {
      const title =
        status.backgroundTasks.length === 1
          ? status.backgroundTasks[0].title
          : `${status.backgroundTasks.length} tasks`
      return `Waiting on ${title}`
    }
    if (!lastMsg || lastMsg.role === 'user') return 'Working'
    const reconciled = reconcileMessageTools(lastMsg.tools, {
      isWorking: true,
      isLastMessage: true,
      sessionState: snap?.state,
    })
    const activeTool = [...reconciled].reverse().find((t) => isToolRunningStatus(t.status))
    if (activeTool) {
      const disp = normalizeToolDisplay(activeTool)
      return `Running ${disp.title}`
    }
    if (lastMsg.text) return 'Writing'
    if (lastMsg.thoughts) return 'Thinking'
    return 'Working'
  }, [isWorking, isWaitingOnBackground, status, lastMsg, snap?.state])

  const serverEarlierCount =
    snap?.has_more && typeof snap.window_offset === 'number' && snap.window_offset > 0
      ? snap.window_offset
      : 0
  const totalEarlierCount = hiddenCount + serverEarlierCount
  const hiddenToolCount = useMemo(() => {
    if (hiddenCount === 0) return 0
    let count = 0
    for (let i = 0; i < hiddenCount; i += 1) {
      count += messages[i].tools?.length || 0
    }
    return count
  }, [messages, hiddenCount])

  const onLoadEarlier = useCallback(async () => {
    if (hiddenCount > 0) {
      setVisibleCount((c) => computeRolledVisibleCount(c, 'expand_step', messages.length))
      return
    }
    if (serverEarlierCount <= 0 || loadingEarlier || typeof snap?.window_offset !== 'number') return
    const feedEl = feedRef.current
    const prevScrollHeight = feedEl ? feedEl.scrollHeight : 0
    const prevScrollTop = feedEl ? feedEl.scrollTop : 0
    setLoadingEarlier(true)
    try {
      const page = await getAgyMessages(target, snap.window_offset, LOAD_MORE_STEP)
      if (page.messages.length > 0) {
        stickBottom.current = false
        prependPage(page)
        setVisibleCount((c) => Math.max(c, messages.length) + page.messages.length)
        if (feedEl) {
          requestAnimationFrame(() => {
            const delta = feedEl.scrollHeight - prevScrollHeight
            if (delta > 0) {
              feedEl.scrollTop = prevScrollTop + delta
              savedScrollTopRef.current = feedEl.scrollTop
            }
          })
        }
      } else {
        prependPage(page)
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Failed to load earlier messages')
    } finally {
      setLoadingEarlier(false)
    }
  }, [hiddenCount, serverEarlierCount, loadingEarlier, snap?.window_offset, target, messages.length, prependPage, setErr])

  const onHandoffClick = useCallback(() => {
    if (!snap || !chrome?.onHandoff) return
    chrome.onHandoff({
      cwd: snap.cwd || '',
      label: `Handoff: ${chrome.name || label}`.slice(0, 60),
      prompt: buildPortableHandoff(snap, chrome.name || label),
    })
  }, [snap, chrome, label])

  // The header menu's "Handoff" row is this pane's: only it can build the portable summary.
  const menuChrome = useMemo(
    () => (chrome && chrome.onHandoff && messages.length > 0 ? { ...chrome, menu: { ...chrome.menu, onHandoff: onHandoffClick } } : chrome),
    [chrome, onHandoffClick, messages.length],
  )
  const quotaErrorInput = { quota_exhausted: Boolean(snap?.quota_exhausted), error: snap?.error || err }
  const quotaExhausted = classifyQuotaExhausted(quotaErrorInput)
  const virtualItems = virtualizer.getVirtualItems()

  const promptHop = usePromptHop({
    feedRef,
    contentRef: feedContentRef,
    virtualizerRef,
    messages,
    hiddenCount,
    active,
    hasEarlier: totalEarlierCount > 0,
    onLoadEarlier: () => void onLoadEarlier(),
  })

  // Export is a pure function of the snapshot the pane already holds: nothing is fetched and
  // the text is scrubbed (lib/sessionExport.ts) before it is written to a file.
  const exportTitle = chrome?.name || label || snap?.title || target
  const onExport = useCallback(
    (format: ExportFormat) => {
      const { text } = exportSession(
        {
          session_id: snap?.session_id || target,
          title: snap?.title || exportTitle,
          state: snap?.state,
          updated_at: snap?.updated_at,
          messages,
        },
        format,
        exportTitle,
      )
      triggerDownload(exportFileName(exportTitle, format), exportBlob(text, format))
    },
    [snap?.session_id, snap?.title, snap?.state, snap?.updated_at, target, exportTitle, messages],
  )

  return (
    <LightboxHost testId="agy-pane-lightbox">
    <TooltipProvider>
      <div
        className="agy-pane relative flex h-full min-h-0 flex-col bg-background text-foreground"
        ref={paneRef}
        data-testid="agy-native-pane"
        data-focus-area="agy"
        data-transcript-size={transcriptSize}
      >
        {/* Pane Toolbar */}
        <div className="am-pane-hd am-pane-hd--agy am-pane-hd--rows flex shrink-0 flex-col gap-0 border-b border-border bg-card px-2 pl-3 max-md:px-2">
          {/* Row 1: column identity (the switcher), the session title, and the pane actions. */}
          <div className="am-pane-hd__r1 flex min-w-0 items-center justify-between gap-2">
            <div className="am-pane-hd__lead flex min-w-0 items-center gap-2">
            <PaneSessionSwitcher slot={chrome?.menu?.slot ?? 0} />
            <span
              className="agy-bar__title inline-flex min-w-0 items-center gap-1.5 text-[15px] font-semibold leading-tight text-foreground am-pane-hd__title"
              data-testid="pane-header-title"
              data-redundant={chrome?.titleRepeatsTrigger || undefined}
              title={`${chrome?.name || label} · native ACP`}
            >
              <span className="truncate">{chrome?.name || label}</span>
            </span>
            </div>

            <div className="am-pane-hd__tail flex shrink-0 items-center gap-1.5">
              {/* Threads / + New keep their words while the pane is wide enough for Row 1's identity beside
                  them; a narrower pane shows the icons alone (the pane's compact tier, shell.css), with the
                  same name on aria-label and title. */}
              <Button
                type="button"
                variant={historyOpen ? 'secondary' : 'ghost'}
                size="sm"
                className="am-pane-hd__action h-6 px-2 text-[11px]"
                aria-label="Threads"
                aria-expanded={historyOpen}
                onClick={() => void toggleHistory()}
                title="Switch or resume a conversation"
              >
                <History size={13} aria-hidden className="am-pane-hd__action-icon" />
                <span className="am-pane-hd__action-word">Threads</span>
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="am-pane-hd__action h-6 px-2 text-[11px]"
                aria-label="+ New"
                onClick={() => void onSwitch('new')}
                title="Start a fresh conversation"
              >
                <MessageSquarePlus size={13} aria-hidden className="am-pane-hd__action-icon" />
                <span className="am-pane-hd__action-word">+ New</span>
              </Button>
              {/* Prompt navigation: only a session with more than one prompt has somewhere to hop. */}
              {messages.filter((m) => m.role === 'user').length > 1 && (
                <PromptNav previous={promptHop.previous} next={promptHop.next} onPrevious={promptHop.toPrevious} onNext={promptHop.toNext} />
              )}
              <SessionExportMenu title={exportTitle} onExport={onExport} disabled={messages.length === 0} />
              {chrome && (
                <span className="am-pane-hd__tail flex items-center gap-0.5">
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="am-pane-hd__btn size-6 max-md:hidden"
                        aria-label={`Reload ${label}`}
                        onClick={chrome.onReload}
                      >
                        <RefreshCw size={12} />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>Reload</TooltipContent>
                  </Tooltip>
                  <span className="max-md:hidden">
                    <PaneOverflowMenu menu={menuChrome?.menu} name={label} />
                  </span>
                </span>
              )}
            </div>
          </div>

          {/* Row 2: model, thinking level, view, text size and context in muted small text. */}
          <div className="am-pane-hd__r2 flex min-w-0 items-center gap-1.5 text-[11px]">
            {modelOpt && modelOpt.options && (
              <Select
                value={modelOpt.currentValue || undefined}
                onValueChange={(v) => void onChangeConfig('model', v)}
              >
                <SelectTrigger
                  aria-label="Model"
                  className="am-pane-hd__meta am-pane-hd__model h-6 w-auto max-w-36 gap-1 rounded-sm px-2 text-[11px]"
                >
                  <SelectValue placeholder="Model">{optName(modelOpt)}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {modelOpt.options.map((opt) => (
                    <SelectItem key={opt.value} value={opt.value}>
                      {opt.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}

            {thoughtOpt && thoughtOpt.options && (
              <Select
                value={thoughtOpt.currentValue || undefined}
                onValueChange={(v) => void onChangeConfig('thought_level', v)}
              >
                <SelectTrigger
                  aria-label="Thinking level"
                  className="am-pane-hd__meta am-pane-hd__think h-6 w-auto gap-1 rounded-sm px-2 text-[11px]"
                >
                  <span className="am-pane-hd__thinklabel text-muted-foreground">Think</span>
                  <SelectValue>{thinkingName}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {thoughtOpt.options.map((opt) => (
                    <SelectItem key={opt.value} value={opt.value}>
                      {opt.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}

            <Select value={noiseMode} onValueChange={(v) => onChangeNoise(v as AgyNoiseMode)}>
              <SelectTrigger
                aria-label="Activity detail level"
                className="am-pane-hd__meta am-pane-hd__view h-6 w-auto gap-1 rounded-sm px-2 text-[11px]"
              >
                <span className="am-pane-hd__viewlabel text-muted-foreground">View</span>
                <SelectValue>{AGY_NOISE_LABELS[noiseMode]}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="compact">Compact (grouped tools + diffs + replies)</SelectItem>
                <SelectItem value="all">All (individual tools + thinking)</SelectItem>
                <SelectItem value="errors">Clean (diffs, errors, replies)</SelectItem>
                <SelectItem value="zen">Zen (errors + replies only)</SelectItem>
              </SelectContent>
            </Select>

            <span className="am-pane-hd__meta inline-flex">
              <TranscriptSizeToggle size={transcriptSize} onChange={setTranscriptSize} />
            </span>
            {tokenText && (
              <Badge
                variant="outline"
                className="am-pane-hd__meta ml-auto gap-1.5 font-mono text-[10px]"
                title="Context window used"
              >
                <Progress
                  value={Math.max(4, Math.round(fill * 100))}
                  tone="accent"
                  className="am-pane-hd__meter h-1 w-7"
                />
                <span>{tokenText}</span>
              </Badge>
            )}
            {xrayStats && (
              <Button
                type="button"
                variant={xrayOpen ? 'secondary' : 'ghost'}
                size="sm"
                className={cn('am-pane-hd__meta h-6 px-2 text-[11px]', !tokenText && 'ml-auto')}
                aria-expanded={xrayOpen}
                aria-label="Context X-Ray"
                data-testid="context-xray-toggle"
                onClick={() => setXrayOpen((v) => !v)}
              >
                <Activity size={12} aria-hidden />
                <span className="am-pane-hd__xraylabel max-sm:hidden">X-Ray</span>
              </Button>
            )}
          </div>
        </div>

        <AgySchedules target={target} reloadKey={reloadKey} revision={schedulesRevision} />
        <ContextXRayDrawer
          open={xrayOpen}
          onClose={() => setXrayOpen(false)}
          stats={xrayStats}
          sessionLabel={snap?.title || label}
          model={modelOpt?.currentValue || undefined}
        />

        {/* Saved Conversations Drawer */}
        {historyOpen && (
          <div
            className="max-h-56 shrink-0 divide-y divide-border overflow-y-auto border-b border-border bg-muted"
            role="region"
            aria-label="Saved conversations"
          >
            {historyLoading ? (
              <div className="px-3.5 py-2.5 text-xs text-muted-foreground">Loading saved conversations…</div>
            ) : history.length === 0 ? (
              <div className="px-3.5 py-2.5 text-xs text-muted-foreground">
                No earlier conversations in this workspace.
              </div>
            ) : (
              history.map((item) => {
                const isCur = item.sessionId === snap?.session_id
                return (
                  <button
                    key={item.sessionId}
                    type="button"
                    data-current={isCur}
                    onClick={() => void onSwitch(item.sessionId)}
                    className={cn(
                      'flex w-full cursor-pointer items-center justify-between gap-3 px-3.5 py-2 text-left text-xs transition-colors hover:bg-accent/60',
                      isCur && 'bg-accent text-accent-foreground font-medium',
                    )}
                  >
                    <span className="min-w-0 truncate text-foreground">{item.title || item.sessionId}</span>
                    <span
                      className="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums"
                      title={formatPTTooltip(item.updatedAt) || undefined}
                    >
                      {formatPT(item.updatedAt)}
                    </span>
                  </button>
                )
              })
            )}
          </div>
        )}

        {/* Quote-to-Reply: the one quote control this pane has */}
        <TranscriptQuoteAction popup={quotePopup} onQuote={onQuote} />

        <div className="agy-feed-wrap">
          <div
            className="agy-feed min-h-0 flex-1 overflow-y-auto overscroll-contain [overflow-anchor:none]"
            ref={feedRef}
            onScroll={onScroll}
          >
            <div
              className="agy-feed__inner mx-auto flex w-full max-w-[820px] flex-col gap-3 px-4 py-4 max-md:px-3 max-md:py-3"
              ref={feedContentRef}
            >
              {loading && !snap ? (
                <div className="agy-empty mx-auto flex max-w-xs flex-col items-center gap-1.5 py-12 text-center text-xs text-muted-foreground">
                  <AgyStar size={18} className="text-[var(--color-accent-ink)]" />
                  <strong className="text-sm text-foreground">Connecting to Antigravity…</strong>
                  <span>Opening session over ACP.</span>
                </div>
              ) : (
                <>
                  {carryOver && (
                    <div className="flex flex-col gap-2.5">
                      {isSessionLoading && messages.length === 0 && (
                        <div
                          className="agy-working flex items-center gap-2 rounded-md border border-border bg-card px-3 py-2 text-xs text-muted-foreground"
                          role="status"
                        >
                          <span className="sb-dot sb-dot--live" />
                          <span>Opening fresh session…</span>
                        </div>
                      )}
                      <section
                        className="overflow-hidden rounded-lg border border-border bg-card"
                        data-testid="agy-carryover-history"
                        aria-label="Carried-over context"
                      >
                        <div className="flex items-center justify-between gap-2 border-b border-border bg-muted/60 px-3 py-2 text-xs">
                          <span className="font-medium text-foreground">
                            Carried over from {carryOver.from_label} ·{' '}
                            {carryOver.preview_messages?.length || carryOver.turn_count}{' '}
                            {(carryOver.preview_messages?.length || carryOver.turn_count) === 1
                              ? 'message'
                              : 'messages'}
                          </span>
                          <span className="flex items-center gap-2">
                            {carryOver.captured_at && (
                              <span
                                className="font-mono text-[10px] text-muted-foreground tabular-nums"
                                title={formatPTTooltip(carryOver.captured_at) || undefined}
                              >
                                {formatPT(carryOver.captured_at)}
                              </span>
                            )}
                            {carryOver.preview_messages && carryOver.preview_messages.length > 0 && (
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className="h-5 px-1.5 text-[11px]"
                                data-testid="agy-carryover-toggle"
                                aria-expanded={!carryoverCollapsed}
                                onClick={() => setCarryoverCollapsed((v) => !v)}
                              >
                                {carryoverCollapsed ? 'Show' : 'Hide'}
                              </Button>
                            )}
                          </span>
                        </div>
                        {!carryoverCollapsed &&
                          carryOver.preview_messages &&
                          carryOver.preview_messages.length > 0 && (
                            <div className="agy-carryover__list space-y-2.5 p-3 opacity-85">
                              {carryOver.preview_messages.map((pm, idx) =>
                                pm.role === 'user' ? (
                                  <div key={`co-${idx}`} className="flex justify-end">
                                    <div className="max-w-[88%] rounded-md border border-border bg-secondary px-3 py-2">
                                      <span className="mb-0.5 block text-[10px] font-medium text-muted-foreground">
                                        You
                                      </span>
                                      <div className="agy-text whitespace-pre-wrap break-words text-[length:var(--transcript-font-size)] leading-[var(--transcript-line-height)] text-[var(--transcript-ink)]">
                                        {renderInline(pm.text)}
                                      </div>
                                    </div>
                                  </div>
                                ) : (
                                  <div key={`co-${idx}`} className="flex items-start gap-2">
                                    <span
                                      className="mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-sm border border-border bg-muted text-muted-foreground"
                                      aria-hidden
                                    >
                                      <AgyStar size={11} />
                                    </span>
                                    <div className="min-w-0 flex-1">
                                      <span className="mb-0.5 block text-[10px] font-medium text-muted-foreground">
                                        {label}
                                      </span>
                                      <div className="agy-text text-[length:var(--transcript-font-size)] leading-[var(--transcript-line-height)] text-[var(--transcript-ink)]">
                                        <SimpleMarkdown text={pm.text} />
                                      </div>
                                    </div>
                                  </div>
                                ),
                              )}
                            </div>
                          )}
                      </section>
                      <div
                        className="flex items-center gap-2 text-[11px] text-muted-foreground before:h-px before:flex-1 before:bg-border after:h-px after:flex-1 after:bg-border"
                        data-testid="agy-carryover-divider"
                      >
                        <span>
                          Continuing on {carryOver.to_label || carryOver.to_account || 'active account'}
                        </span>
                      </div>
                      {!carryOver.consumed && (
                        <div
                          className="flex items-center justify-between gap-2 rounded-md border border-[var(--accent-ink-line)] bg-[var(--accent-ink-bg)] px-3 py-2 text-xs text-[var(--color-accent-ink)]"
                          data-testid="agy-carryover-banner"
                          role="status"
                        >
                          <span>
                            Context from {carryOver.from_label} ({carryOver.turn_count}{' '}
                            {carryOver.turn_count === 1 ? 'turn' : 'turns'}) will auto-attach on your next message
                          </span>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="h-6 px-2 text-[11px]"
                            data-testid="agy-carryover-clear"
                            disabled={clearingCarryover}
                            onClick={() => void onClearCarryover()}
                            aria-label="Clear carried-over context"
                          >
                            {clearingCarryover ? 'Clearing…' : 'Clear'}
                          </Button>
                        </div>
                      )}
                    </div>
                  )}

                  {isSessionLoading && messages.length === 0 && !carryOver ? (
                    <div
                      className="agy-empty mx-auto flex max-w-xs flex-col items-center gap-1.5 py-12 text-center text-xs text-muted-foreground"
                      role="status"
                    >
                      <AgyStar size={18} className="text-[var(--color-accent-ink)]" />
                      <strong className="text-sm text-foreground">{label}</strong>
                      <span className="inline-flex items-center gap-1.5">
                        <span className="sb-dot sb-dot--live" aria-hidden />
                        <span>Loading conversation history…</span>
                      </span>
                      {snap?.last_preview && <span className="line-clamp-2 text-muted-foreground">{snap.last_preview}</span>}
                      {snap?.cwd && <code className="font-mono text-[11px]">{snap.cwd}</code>}
                    </div>
                  ) : messages.length === 0 && !carryOver ? (
                    <div className="agy-empty mx-auto flex max-w-xs flex-col items-center gap-1.5 py-12 text-center text-xs text-muted-foreground">
                      <AgyStar size={18} className="text-[var(--color-accent-ink)]" />
                      <strong className="text-sm text-foreground">{label}</strong>
                      <span>Ready for Neon reviews and sub-tasks.</span>
                      {snap?.cwd && <code className="font-mono text-[11px]">{snap.cwd}</code>}
                    </div>
                  ) : messages.length > 0 ? (
                    <>
                      {isSessionLoading && (
                        <div
                          className="agy-working flex items-center gap-2 rounded-md border border-border bg-card px-3 py-2 text-xs text-muted-foreground"
                          role="status"
                        >
                          <span className="sb-dot sb-dot--live" />
                          <span>Syncing conversation history…</span>
                        </div>
                      )}
                      {totalEarlierCount > 0 && (
                        <div className="flex flex-wrap items-center justify-center gap-2">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={loadingEarlier}
                            onClick={() => void onLoadEarlier()}
                          >
                            {loadingEarlier
                              ? 'Loading earlier messages…'
                              : `Show ${Math.min(LOAD_MORE_STEP, totalEarlierCount)} earlier messages (${totalEarlierCount} earlier${hiddenToolCount > 0 ? ` · ${hiddenToolCount} tools` : ''})`}
                          </Button>
                          {hiddenCount > LOAD_MORE_STEP && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              onClick={() =>
                                setVisibleCount((c) => computeRolledVisibleCount(c, 'expand_all', messages.length))
                              }
                            >
                              Show all loaded
                            </Button>
                          )}
                        </div>
                      )}

                      <div
                        className="relative w-full"
                        style={{ height: `${virtualizer.getTotalSize()}px` }}
                      >
                        {virtualItems.map((virtualItem) => {
                          const idx = virtualItem.index
                          const m = visibleMessages[idx]
                          if (!m) return null
                          const globalIdx = hiddenCount + idx
                          const isLast = globalIdx === messages.length - 1
                          const isRecent = globalIdx >= messages.length - 2
                          const isTailRecent = globalIdx >= messages.length - TAIL_UNVIRTUALIZED_TURNS
                          const msgHasDiffs = Boolean(m.tools?.some((t) => t.diffs && t.diffs.length > 0))
                          return (
                            <div
                              key={virtualItem.key}
                              data-index={virtualItem.index}
                              ref={virtualizer.measureElement}
                              className="absolute top-0 left-0 w-full pb-3"
                              style={{ transform: `translateY(${virtualItem.start}px)` }}
                            >
                              <SessionMessageItem
                                msg={m}
                                label={label}
                                thinking={thinkingName}
                                noiseMode={noiseMode}
                                isLastMessage={isLast}
                                isActiveTurn={isLast && isWorking}
                                isRecent={isRecent}
                                isTailRecent={isTailRecent}
                                fallbackAt={isLast ? snap?.updated_at : undefined}
                                sessionState={isLast ? snap?.state : undefined}
                                diffHandlers={msgHasDiffs ? diffHandlers : undefined}
                                footnote={m.id === lastAssistant && !isWorking && !lastIsUser ? footnote : undefined}
                                onSelectDecision={onSelectDecision}
                                widgetsPresentation={widgetsPresentation}
                                onOpenStageWidgets={onOpenStageWidgets}
                                onWidgetChoice={(selection) => void dispatchNow(composeWidgetChoiceMessage(selection.option, selection.note), [])}
                              />
                            </div>
                          )
                        })}
                      </div>
                    </>
                  ) : null}
                </>
              )}

              {active && isWorking && !isWaitingOnBackground && (
                <div
                  className="agy-working flex items-center gap-2 rounded-md border border-border bg-card px-3 py-2 text-xs text-muted-foreground"
                  role="status"
                >
                  <span className="sb-dot sb-dot--live" />
                  <span>{workingPhase} · Enter queues follow-up, ⌘↵ steers now, or Stop</span>
                </div>
              )}
              {active && isWaitingOnBackground && (
                <div
                  className="agy-waiting flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md border border-border bg-card px-3 py-2 text-xs text-muted-foreground"
                  role="status"
                  data-testid="agy-waiting-banner"
                  data-stalled={status.kind === 'stalled' ? 'true' : 'false'}
                >
                  <span className={status.kind === 'stalled' ? 'sb-dot sb-dot--attn' : 'sb-dot sb-dot--live'} />
                  <span className="min-w-0 flex-1 basis-48">{formatAgyWaitingBanner(status)}</span>
                  {status.heldPrompt && (
                    <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span className="max-w-full truncate text-foreground" title={status.heldPrompt}>
                        Held: {status.heldPrompt}
                      </span>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        className="h-6 px-2 text-[11px]"
                        disabled={sending || retrying}
                        onClick={() => void onSendNowHeld()}
                        title="Send now (⌘↵): may interrupt the running background task"
                      >
                        Send now
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-6 px-2 text-[11px]"
                        disabled={sending || retrying}
                        onClick={() => void onRetryStalled()}
                        title="Retry: re-send a status check; may interrupt the running background task"
                      >
                        Retry
                      </Button>
                    </span>
                  )}
                </div>
              )}
            </div>
          </div>

          {active && showJumpLatest && messages.length > 0 && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="agy-jump-latest absolute right-4 bottom-3 z-20 rounded-full border-input bg-popover shadow-[var(--shadow-popover)]"
              onClick={onJumpToLatest}
              aria-label="Jump to latest message"
              title="Jump to latest message"
            >
              <ArrowDown size={12} aria-hidden />
              <span>Jump to latest</span>
            </Button>
          )}
        </div>

        {activeDiffNotes.length > 0 && (
          <div
            className="flex items-center justify-between gap-2 border-t border-border bg-muted px-3 py-1.5 text-xs"
            role="region"
            aria-label="Pinned diff notes"
          >
            <span className="inline-flex items-center gap-1.5 text-foreground">
              <MessageSquarePlus size={12} aria-hidden />
              <span>
                {activeDiffNotes.length} diff {activeDiffNotes.length === 1 ? 'note' : 'notes'} pinned
              </span>
            </span>
            <span className="flex items-center gap-1.5">
              <Button type="button" variant="ghost" size="sm" onClick={() => setDiffNotes([])}>
                Clear
              </Button>
              <Button type="button" size="sm" disabled={sending} onClick={() => void sendDiffNotes()}>
                <Send size={11} aria-hidden />
                <span>{isWorking ? 'Queue notes' : 'Send notes to agent'}</span>
              </Button>
            </span>
          </div>
        )}

        {quotaExhausted ? (
          <QuotaExhaustedBanner
            input={quotaErrorInput}
            accountLabel={snap?.label || label}
            onSwitched={() => {
              setErr('')
              return refresh()
            }}
          />
        ) : (
          <SessionErrorBanner message={err} onDismiss={() => setErr('')} />
        )}

        <AgyComposer
          ref={composerRef}
          label={label}
          targetName={target}
          active={active}
          isWorking={isWorking}
          sending={sending}
          status={status}
          queued={queued}
          sentHistoryRef={sentHistoryRef}
          onDispatchPrompt={onDispatchPrompt}
          onSteerQueued={onSteerQueued}
          onRemoveQueued={onRemoveQueued}
          onTakeQueuedForEdit={onTakeQueuedForEdit}
          onCancel={onCancel}
        />
      </div>
    </TooltipProvider>
    </LightboxHost>
  )
})
