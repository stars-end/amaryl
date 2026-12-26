import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual'
import {
  Activity,
  AlertTriangle,
  ArrowDown,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Images,
  MessageSquarePlus,
  MessagesSquare,
  RefreshCw,
  Send,
  ShieldAlert,
  X,
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { LightboxHost } from '@/components/lightboxContext'
import { SessionMediaGallery } from './SessionMediaGallery'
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
  abortOpenCodeTurn,
  getOpenCodeMessages,
  replyOpenCodePermission,
  sendOpenCodePrompt,
} from '../api'
import type { OpenCodeMessage } from '../types'
import { PaneChromeContext, useReportPaneMeta } from '../sessions/paneMeta'
import { PaneSessionSwitcher } from '../sessions/PaneSessionSwitcher'
import { PaneOverflowMenu } from '../sessions/PaneChromeBits'
import { sessionStore } from '../sessions/sessionStore'
import { useReportSessionWidgets } from '../sessions/sessionWidgetStore'
import { composeWidgetChoiceMessage } from '../inbox/WidgetView'
import { useOpenCodeSessionStream } from '../hooks/useOpenCodeSessionStream'
import { evaluateOpenCodePermission, resolveSteppedPermissionIndex } from '../hooks/permissionGuard'
import { useTranscriptSize } from '../hooks/transcriptSize'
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
import { AgyComposer, type AgyComposerHandle, type PendingImage, type QueuedPrompt } from './AgyComposer'
import { PromptNav, SessionExportMenu, TranscriptQuoteAction } from './TranscriptActions'
import { useTranscriptQuote } from '../hooks/useTranscriptQuote'
import { usePromptHop } from '../hooks/usePromptHop'
import { exportBlob, exportFileName, exportSession, triggerDownload, type ExportFormat } from '../lib/sessionExport'
import { ContextXRayDrawer } from './ContextXRayDrawer'
import { QuotaExhaustedBanner } from './QuotaExhaustedBanner'
import { normalizeContextXray } from '../lib/contextXray'
import { classifyQuotaExhausted } from '../lib/quotaExhausted'
import {
  AGY_NOISE_LABELS,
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
  TranscriptSizeToggle,
  formatCost,
  formatTokens,
  type DiffNoteHandlers,
} from './sessionViewPrimitives'
import './agy-pane.css'

interface Props {
  sessionId: string
  server: string
  label: string
  targetName?: string
  reloadKey?: number
  active?: boolean
  registerRefresher?: (fn: () => Promise<void>) => () => void
  /** How validated widgets render in the transcript: inline, or a chip that opens the Stage. */
  widgetsPresentation?: 'inline' | 'chip'
  /** Opens this session's Stage on a message's widgets. */
  onOpenStageWidgets?: (messageId: string) => void
}

export const OpenCodeSessionPane = memo(function OpenCodeSessionPane({
  sessionId,
  server,
  label,
  targetName,
  reloadKey = 0,
  active = true,
  registerRefresher,
  widgetsPresentation = 'inline',
  onOpenStageWidgets,
}: Props) {
  const {
    snap,
    appendOptimistic,
    removeOptimistic,
    prependPage,
    applyLocalDelta,
    loading,
    err,
    setErr,
    refresh,
    reconnecting,
  } = useOpenCodeSessionStream({
    sessionId,
    server,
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
  const [replyingPermId, setReplyingPermId] = useState('')
  const [activePermId, setActivePermId] = useState('')
  const [permCollapsed, setPermCollapsed] = useState(false)
  const [copiedPermId, setCopiedPermId] = useState('')
  const [visibleCount, setVisibleCount] = useState(DEFAULT_VISIBLE_MESSAGES)
  // Session Media: a drawer over the transcript; unmounted when closed so it fetches nothing.
  const [mediaOpen, setMediaOpen] = useState(false)
  useEffect(() => {
    setMediaOpen(false)
  }, [sessionId, server])
  // Seeded from the session-keyed store: a pane re-mounted for a scrolled-up session shows
  // the jump pill immediately, before its first scroll event.
  const targetKey = `${sessionId}:${server}`
  const [showJumpLatest, setShowJumpLatest] = useState(() => !sessionStore.scroll(targetKey).stickToBottom)

  const paneRef = useRef<HTMLDivElement>(null)
  const feedRef = useRef<HTMLDivElement>(null)
  const feedContentRef = useRef<HTMLDivElement>(null)
  const composerRef = useRef<AgyComposerHandle>(null)
  const activeRef = useRef(active)
  activeRef.current = active
  // Quote-to-Reply: the selection tracker and its one floating action (replaces Highlight-to-Cite).
  const { quotePopup, dismissQuote } = useTranscriptQuote({ feedRef, paneRef, active })
  const programmaticScrollRef = useRef(false)
  const programmaticTimerRef = useRef<number | null>(null)
  const scrollRafRef = useRef<number | null>(null)
  const visibleCountRef = useRef(visibleCount)
  visibleCountRef.current = visibleCount
  // Scroll position is session state (keyed by session, not slot): a slot move never loses it.
  const stickBottom = useRef(sessionStore.scroll(targetKey).stickToBottom)
  const savedScrollTopRef = useRef(sessionStore.scroll(targetKey).scrollTop)
  const prevScrollSignalsRef = useRef({
    target: targetKey,
    reloadKey,
    sessionId,
    loading: true,
    active,
  })
  const prevMsgCountRef = useRef(0)
  const sentHistoryRef = useRef<string[]>([])
  const queuedRef = useRef<QueuedPrompt[]>(queued)
  queuedRef.current = queued
  const prevWorkingRef = useRef(false)
  const sendingRef = useRef(false)
  sendingRef.current = sending
  const [loadingEarlier, setLoadingEarlier] = useState(false)

  const messages = snap?.messages || []
  // The Artifact pane's auto-follow reads this pane's latest widget message from here, by
  // the target name the Inbox and the side pane know the session by. `null` until the
  // snapshot has loaded: a remount must not withdraw the session's report.
  useReportSessionWidgets(targetName || '', snap ? messages : null, active && Boolean(targetName))
  const xrayStats = useMemo(
    () =>
      normalizeContextXray(snap?.context_stats, {
        tokens: snap?.tokens
          ? { used: snap.tokens.used, size: snap.tokens.size, cache: snap.tokens.cache }
          : null,
        messages,
      }),
    [snap?.context_stats, snap?.tokens, messages],
  )
  useEffect(() => {
    setXrayOpen(false)
  }, [sessionId, server, reloadKey])
  const hiddenCount = Math.max(0, messages.length - visibleCount)
  const visibleMessages = useMemo(
    () => (hiddenCount > 0 ? messages.slice(-visibleCount) : messages),
    [messages, visibleCount, hiddenCount],
  )
  const visibleLenRef = useRef(visibleMessages.length)
  visibleLenRef.current = visibleMessages.length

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
    const v = virtualizerRef.current
    v.measure()
    const contentEl = feedContentRef.current
    if (contentEl) {
      for (const row of contentEl.querySelectorAll<HTMLElement>('[data-index]')) {
        v.measureElement(row)
      }
    }
    if (stickBottom.current) {
      performSnapToBottom()
      scheduleSnapToBottom()
    }
  }, [transcriptSize, active, performSnapToBottom, scheduleSnapToBottom])

  useEffect(() => {
    setDiffNotes([])
    setQueued([])
    setReplyingPermId('')
    setActivePermId('')
    setPermCollapsed(false)
    setCopiedPermId('')
    setVisibleCount(DEFAULT_VISIBLE_MESSAGES)
    // Scroll position is session-keyed state (sessionStore), not pane-local state: it is
    // deliberately NOT zeroed here, so a move/swap that re-mounts the pane restores it.
    composerRef.current?.clearAttachments()
  }, [targetKey, reloadKey])

  useLayoutEffect(() => {
    if (!active) clearPendingScrollSync()
  }, [active, clearPendingScrollSync])

  useLayoutEffect(() => {
    const prev = prevScrollSignalsRef.current
    const action = resolveSessionScrollAction({
      prevTarget: prev.target,
      nextTarget: targetKey,
      prevReloadKey: prev.reloadKey,
      nextReloadKey: reloadKey,
      prevSessionId: prev.sessionId,
      nextSessionId: sessionId,
      prevLoading: prev.loading,
      nextLoading: loading,
      prevActive: prev.active,
      nextActive: active,
      wasPinned: stickBottom.current,
    })
    const becameActive = !prev.active && active
    // A moved/swapped pane keeps its session's stored position: restore it, never force-scroll.
    const restore = shouldRestoreOnMount({ wasPinned: stickBottom.current, savedScrollTop: savedScrollTopRef.current, snapToBottom: action.snapToBottom })
    prevScrollSignalsRef.current = {
      target: targetKey,
      reloadKey,
      sessionId,
      loading,
      active,
    }
    if (action.resetVisibleCount) setVisibleCount(DEFAULT_VISIBLE_MESSAGES)
    if (action.resetPinned && !restore) {
      stickBottom.current = true
      setShowJumpLatest(false)
    }
    if (action.snapToBottom && active && !restore) {
      virtualizerRef.current.measure()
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
  }, [targetKey, reloadKey, sessionId, loading, active, performSnapToBottom, scheduleSnapToBottom])

  useEffect(() => {
    const msgs = snap?.messages || []
    const hist: string[] = []
    for (const m of msgs) {
      if (m.role === 'user' && m.text && m.text.trim()) {
        const t = m.text.trim()
        if (hist[hist.length - 1] !== t) hist.push(t)
      }
    }
    if (hist.length > 0) sentHistoryRef.current = hist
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
  }, [active, snap?.messages, snap?.permissions, snap?.state, noiseMode, visibleCount, performSnapToBottom, scheduleSnapToBottom])

  useEffect(() => {
    if (!active) return
    const contentEl = feedContentRef.current
    if (!contentEl || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => {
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
      if (activeRef.current) clearPendingScrollSync()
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
      if (isScrollIntentKey(e.key)) clearPendingScrollSync()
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
    sessionStore.setScroll(targetKey, { scrollTop: savedScrollTopRef.current, stickToBottom: stickBottom.current })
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
    async (text: string, delivery: 'steer' | 'queue' = 'steer') => {
      if (!text.trim() || sendingRef.current) return false
      setSending(true)
      setErr('')
      stickBottom.current = true
      setShowJumpLatest(false)
      if (visibleCountRef.current > DEFAULT_VISIBLE_MESSAGES) {
        setVisibleCount(DEFAULT_VISIBLE_MESSAGES)
      }
      const optId = `opt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
      const optMsg: OpenCodeMessage = {
        id: optId,
        role: 'user',
        text: text.trim(),
        source: 'web',
        at: new Date().toISOString(),
        optimistic: true,
      }
      const prevStateBeforeSend = snap?.state || 'idle'
      appendOptimistic(optMsg)
      performSnapToBottom()
      scheduleSnapToBottom()
      if (sentHistoryRef.current[sentHistoryRef.current.length - 1] !== text.trim()) {
        sentHistoryRef.current = [...sentHistoryRef.current.slice(-49), text.trim()]
      }
      try {
        const res = await sendOpenCodePrompt(sessionId, text, { server, delivery })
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
        setErr(e instanceof Error ? e.message : 'Failed to send OpenCode prompt')
        return false
      } finally {
        setSending(false)
      }
    },
    [sessionId, server, snap?.state, setErr, appendOptimistic, removeOptimistic, applyLocalDelta, performSnapToBottom, scheduleSnapToBottom],
  )

  const isWorking = snap?.state === 'working'

  useEffect(() => {
    const wasWorking = prevWorkingRef.current
    prevWorkingRef.current = isWorking
    if (wasWorking && !isWorking && queued.length > 0 && !sending) {
      const [first, ...rest] = queued
      setQueued(rest)
      void dispatchNow(first.text, 'steer').then((ok) => {
        if (!ok) setQueued((prev) => [first, ...prev])
      })
    }
  }, [isWorking, queued, sending, dispatchNow])

  const onDispatchPrompt = useCallback(
    async (text: string, _imgs: PendingImage[], mode: 'auto' | 'steer' | 'queue') => {
      const shouldQueue = mode === 'queue' || (mode === 'auto' && isWorking)
      if (shouldQueue) {
        const entry: QueuedPrompt = {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          text,
          images: [],
        }
        setQueued((prev) => [...prev, entry])
        return true
      }
      return dispatchNow(text, 'steer')
    },
    [isWorking, dispatchNow],
  )

  const onSteerQueued = useCallback(
    async (id: string) => {
      const item = queuedRef.current.find((q) => q.id === id)
      if (!item || sendingRef.current) return
      setQueued((prev) => prev.filter((q) => q.id !== id))
      const ok = await dispatchNow(item.text, 'steer')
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
      await abortOpenCodeTurn(sessionId, { server })
      applyLocalDelta({ type: 'state_update', payload: { state: 'idle', error: '' } })
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Interrupt failed')
    }
  }, [sessionId, server, applyLocalDelta, setErr])

  const onReplyPermission = useCallback(
    async (permId: string, decision: 'once' | 'always' | 'reject') => {
      if (replyingPermId) return
      setReplyingPermId(permId)
      setErr('')
      try {
        await replyOpenCodePermission(sessionId, permId, decision, { server })
        applyLocalDelta({
          type: 'permission_replied',
          payload: { request_id: permId, reply: decision },
        })
      } catch (e) {
        setErr(e instanceof Error ? e.message : 'Failed to reply to permission request')
      } finally {
        setReplyingPermId('')
      }
    },
    [replyingPermId, sessionId, server, applyLocalDelta, setErr],
  )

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
    const ok = await dispatchNow(prompt, 'steer')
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

  const chrome = useContext(PaneChromeContext)
  const tokenText = formatTokens(snap?.tokens?.used, snap?.tokens?.size)
  const fill = snap?.tokens?.used && snap?.tokens?.size ? Math.min(1, snap.tokens.used / snap.tokens.size) : 0
  const costText = formatCost(snap?.cost)
  useReportPaneMeta({ usage: tokenText, fill }, active)

  const displayName = chrome?.name || label || snap?.title || sessionId
  const permissions = snap?.permissions || []
  const activePermIdx = resolveSteppedPermissionIndex(permissions, activePermId)
  const activePerm = activePermIdx >= 0 ? permissions[activePermIdx] : null
  const evalPerm = useMemo(
    () =>
      activePerm
        ? evaluateOpenCodePermission(activePerm, { sessionCwd: snap?.cwd, snapLoading: loading })
        : null,
    [activePerm, snap?.cwd, loading],
  )

  useEffect(() => {
    if (permissions.length === 0) {
      setPermCollapsed(false)
      setActivePermId('')
    } else if (activePerm && activePerm.id !== activePermId) {
      setActivePermId(activePerm.id)
    }
  }, [permissions.length, activePerm, activePermId])

  const { lastAssistant, toolCount } = useMemo(() => {
    let lastId: string | undefined
    let count = 0
    for (let i = 0; i < messages.length; i += 1) {
      const m = messages[i]
      if (m.role === 'assistant' && m.text) lastId = m.id
      count += m.tool_calls?.length || m.tools?.length || 0
    }
    return { lastAssistant: lastId, toolCount: count }
  }, [messages])

  const footnote = [
    snap?.model || '',
    costText,
    toolCount ? `${toolCount} tool call${toolCount > 1 ? 's' : ''}` : '',
    isWorking ? 'working · Enter queues, ⌘↵ steers' : 'ready · ↑ recalls prompt',
  ]
    .filter(Boolean)
    .join(' · ')

  const lastMsg = messages.length > 0 ? messages[messages.length - 1] : undefined
  const lastIsUser = lastMsg?.role === 'user'

  const workingPhase = useMemo(() => {
    if (!isWorking) return ''
    if (!lastMsg || lastMsg.role === 'user') return 'Working'
    const rawTools = lastMsg.tool_calls?.length ? lastMsg.tool_calls : lastMsg.tools
    const reconciled = reconcileMessageTools(rawTools, {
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
    if (lastMsg.reasoning || lastMsg.thoughts) return 'Thinking'
    return 'Working'
  }, [isWorking, lastMsg, snap?.state])

  const hasServerEarlier = Boolean(snap?.has_more && snap?.cursor)

  const onLoadEarlier = useCallback(async () => {
    if (hiddenCount > 0) {
      setVisibleCount((c) => computeRolledVisibleCount(c, 'expand_step', messages.length))
      return
    }
    if (!snap?.cursor || loadingEarlier) return
    const feedEl = feedRef.current
    const prevScrollHeight = feedEl ? feedEl.scrollHeight : 0
    const prevScrollTop = feedEl ? feedEl.scrollTop : 0
    setLoadingEarlier(true)
    try {
      const page = await getOpenCodeMessages(sessionId, {
        server,
        cursor: snap.cursor,
        limit: LOAD_MORE_STEP,
      })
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
      setErr(e instanceof Error ? e.message : 'Failed to load earlier OpenCode messages')
    } finally {
      setLoadingEarlier(false)
    }
  }, [hiddenCount, snap?.cursor, loadingEarlier, sessionId, server, messages.length, prependPage, setErr])

  const promptHop = usePromptHop({
    feedRef,
    contentRef: feedContentRef,
    virtualizerRef,
    messages,
    hiddenCount,
    active,
    hasEarlier: hasServerEarlier || hiddenCount > 0,
    onLoadEarlier: () => void onLoadEarlier(),
  })

  // Export is a pure function of the snapshot the pane already holds: nothing is fetched and
  // the text is scrubbed (lib/sessionExport.ts) before it is written to a file.
  const onExport = useCallback(
    (format: ExportFormat) => {
      const { text } = exportSession(
        {
          session_id: sessionId,
          title: displayName,
          state: snap?.state,
          model: snap?.model,
          cost: snap?.cost,
          updated_at: snap?.updated_at,
          messages,
        },
        format,
        displayName,
      )
      triggerDownload(exportFileName(displayName, format), exportBlob(text, format))
    },
    [sessionId, displayName, snap?.state, snap?.model, snap?.cost, snap?.updated_at, messages],
  )

  const serverBadge = server && server !== 'local' ? server : ''
  const quotaErrorInput = { quota_exhausted: Boolean(snap?.quota_exhausted), error: snap?.error || err }
  const quotaExhausted = classifyQuotaExhausted(quotaErrorInput)
  const virtualItems = virtualizer.getVirtualItems()

  return (
    <LightboxHost testId="oc-pane-lightbox">
    <TooltipProvider>
      <div
        className="agy-pane oc-native-pane relative flex h-full min-h-0 flex-col bg-background text-foreground"
        ref={paneRef}
        data-testid="opencode-native-pane"
        data-session-id={sessionId}
        data-server={server || 'local'}
        data-focus-area="opencode"
        data-transcript-size={transcriptSize}
      >
        {/* Pane Toolbar */}
        <div className="am-pane-hd am-pane-hd--oc am-pane-hd--rows flex shrink-0 flex-col gap-0 border-b border-border bg-card px-2 pl-3 max-md:px-2">
          {/* Row 1: column identity (the switcher), the session title, and the pane actions. */}
          <div className="am-pane-hd__r1 flex min-w-0 items-center justify-between gap-2">
            <div className="am-pane-hd__lead flex min-w-0 items-center gap-2">
            <PaneSessionSwitcher slot={chrome?.menu?.slot ?? 0} />
            <span
              className="agy-bar__title inline-flex min-w-0 items-center gap-1.5 text-[15px] font-semibold leading-tight text-foreground am-pane-hd__title"
              data-testid="pane-header-title"
              data-redundant={chrome?.titleRepeatsTrigger || undefined}
              title={`${displayName} · OpenCode (${server || 'local'})`}
            >
              <span className={cn('sb-dot', isWorking ? 'sb-dot--live' : 'sb-dot--idle')} aria-hidden />
              <span className="truncate">{displayName}</span>
            </span>
            {reconnecting && (
              <span
                role="status"
                aria-live="polite"
                data-testid="opencode-reconnecting-pill"
                title="Showing the cached snapshot until OpenCode reconnects"
                className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border bg-muted px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground"
              >
                <span className="inline-block size-1.5 rounded-full bg-[var(--color-accent-ink)]" aria-hidden />
                Reconnecting...
              </span>
            )}
            </div>

            <span className="am-pane-hd__tail flex shrink-0 items-center gap-0.5">
              {/* Prompt navigation: only a session with more than one prompt has somewhere to hop. */}
              {messages.filter((m) => m.role === 'user').length > 1 && (
                <PromptNav previous={promptHop.previous} next={promptHop.next} onPrevious={promptHop.toPrevious} onNext={promptHop.toNext} />
              )}
              <SessionExportMenu title={displayName} onExport={onExport} disabled={messages.length === 0} />
              {chrome && (
                <>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="am-pane-hd__btn size-6 max-md:hidden"
                        aria-label={`Reload ${displayName}`}
                        onClick={chrome.onReload}
                      >
                        <RefreshCw size={12} />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>Reload</TooltipContent>
                  </Tooltip>
                  <span className="max-md:hidden">
                    <PaneOverflowMenu menu={chrome.menu} name={displayName} />
                  </span>
                </>
              )}
            </span>
          </div>

          {/* Row 2: host, model, view, text size, context and cost in muted small text. */}
          <div className="am-pane-hd__r2 flex min-w-0 items-center gap-1.5 text-[11px]">
            {serverBadge && (
              <Badge variant="outline" className="am-pane-hd__meta am-pane-hd__info font-mono text-[10px]" title={`Remote pool worker host: ${serverBadge}`}>
                {serverBadge}
              </Badge>
            )}

            {snap?.model && (
              <Badge variant="secondary" className="am-pane-hd__meta am-pane-hd__info min-w-0 max-w-44 shrink truncate font-mono text-[10px]" title={`Model: ${snap.model}`}>
                <span className="min-w-0 truncate">{snap.model}</span>
              </Badge>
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
            <Button
              type="button"
              variant={mediaOpen ? 'secondary' : 'ghost'}
              size="sm"
              data-testid="session-media-toggle"
              aria-pressed={mediaOpen}
              aria-label="Toggle session media"
              title="Images, screenshots, plots, video and documents from this session"
              onClick={() => setMediaOpen((v) => !v)}
              className="am-pane-hd__meta am-pane-hd__media am-pane-hd__control h-6 shrink-0 gap-1 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
            >
              <Images size={12} aria-hidden />
              <span className="am-pane-hd__medialabel">Media</span>
            </Button>
            {(tokenText || costText) && (
              <Badge
                variant="outline"
                className="am-pane-hd__meta ml-auto gap-1.5 font-mono text-[10px]"
                title="Context window used and session cost"
              >
                {tokenText && (
                  <>
                    <Progress
                      value={Math.max(4, Math.round(fill * 100))}
                      tone="accent"
                      className="am-pane-hd__meter hidden h-1 w-7 sm:block"
                    />
                    <span>{tokenText}</span>
                  </>
                )}
                {costText && <span>{tokenText ? `· ${costText}` : costText}</span>}
              </Badge>
            )}
            {xrayStats && (
              <Button
                type="button"
                variant={xrayOpen ? 'secondary' : 'ghost'}
                size="sm"
                className={cn('am-pane-hd__meta h-6 px-2 text-[11px]', !tokenText && !costText && 'ml-auto')}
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

        {mediaOpen && (
          <div
            className="absolute inset-0 z-40 flex min-h-0 justify-end bg-background/95 backdrop-blur-[2px]"
            data-testid="session-media-drawer"
          >
            <div className="h-full w-full min-w-0 max-w-[min(100%,760px)] border-l border-border shadow-[var(--shadow-popover)]">
              <SessionMediaGallery sessionId={sessionId} server={server} onClose={() => setMediaOpen(false)} />
            </div>
          </div>
        )}
        <ContextXRayDrawer
          open={xrayOpen}
          onClose={() => setXrayOpen(false)}
          stats={xrayStats}
          sessionLabel={snap?.title || displayName}
          model={snap?.model}
        />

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
                  <MessagesSquare size={18} className="text-[var(--color-accent-ink)]" />
                  <strong className="text-sm text-foreground">Connecting to OpenCode…</strong>
                  <span>Loading native conversation stream.</span>
                </div>
              ) : messages.length === 0 ? (
                <div className="agy-empty mx-auto flex max-w-xs flex-col items-center gap-1.5 py-12 text-center text-xs text-muted-foreground">
                  <MessagesSquare size={18} className="text-[var(--color-accent-ink)]" />
                  <strong className="text-sm text-foreground">{displayName}</strong>
                  <span>OpenCode session ready.</span>
                  {snap?.cwd && <code className="font-mono text-[11px]">{snap.cwd}</code>}
                </div>
              ) : (
                <>
                  {(hiddenCount > 0 || hasServerEarlier) && (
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
                          : hiddenCount > 0
                            ? `Show ${Math.min(LOAD_MORE_STEP, hiddenCount)} earlier messages (${hiddenCount} hidden)`
                            : 'Load earlier messages'}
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
                      const rawTools = m.tool_calls?.length ? m.tool_calls : m.tools
                      const msgHasDiffs = Boolean(rawTools?.some((t) => t.diffs && t.diffs.length > 0))
                      const msgFoot = m.id === lastAssistant && !isWorking && !lastIsUser ? footnote : undefined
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
                            label={displayName}
                            avatar={<MessagesSquare size={12} />}
                            noiseMode={noiseMode}
                            isLastMessage={isLast}
                            isActiveTurn={isLast && isWorking}
                            isRecent={isRecent}
                            isTailRecent={isTailRecent}
                            fallbackAt={isLast ? snap?.updated_at : undefined}
                            sessionState={isLast ? snap?.state : undefined}
                            diffHandlers={msgHasDiffs ? diffHandlers : undefined}
                            footnote={msgFoot}
                            onSelectDecision={onSelectDecision}
                            widgetsPresentation={widgetsPresentation}
                            onOpenStageWidgets={onOpenStageWidgets}
                            onWidgetChoice={(selection) => void dispatchNow(composeWidgetChoiceMessage(selection.option, selection.note), 'steer')}
                          />
                        </div>
                      )
                    })}
                  </div>
                </>
              )}

              {active && isWorking && (
                <div
                  className="agy-working flex items-center gap-2 rounded-md border border-border bg-card px-3 py-2 text-xs text-muted-foreground"
                  role="status"
                >
                  <span className="sb-dot sb-dot--live" />
                  <span>{workingPhase} · Enter queues follow-up, ⌘↵ steers now, or Stop</span>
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

        {/* Permission requests */}
        {permissions.length > 0 && activePerm && evalPerm && (
          <div
            className={cn(
              'shrink-0 space-y-2 border-t px-3 py-2.5',
              evalPerm.elevated
                ? 'border-[var(--risk-border)] bg-[var(--risk-bg)]'
                : 'border-[var(--attn-border)] bg-[var(--attn-bg)]',
            )}
            role="region"
            aria-label="Pending permission requests"
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault()
                e.stopPropagation()
                setPermCollapsed(true)
              }
            }}
          >
            {permCollapsed ? (
              <div
                className="flex items-center justify-between gap-2 rounded-md border border-border bg-card px-3 py-1.5 text-xs"
                data-testid="oc-permission-collapsed"
              >
                <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                  <ShieldAlert size={13} className="shrink-0 text-[var(--color-attn)]" aria-hidden />
                  <span>
                    {permissions.length} pending {permissions.length === 1 ? 'permission' : 'permissions'} (not rejected)
                  </span>
                </span>
                <Button type="button" size="sm" variant="secondary" onClick={() => setPermCollapsed(false)}>
                  Review
                </Button>
              </div>
            ) : (
              (() => {
                const perm = activePerm
                const busy = replyingPermId === perm.id
                const allowDisabled = Boolean(replyingPermId) || evalPerm.allowBlocked
                const copied = copiedPermId === perm.id
                const copyPermissionCommand = () => {
                  if (!evalPerm.copyText) return
                  navigator.clipboard?.writeText(evalPerm.copyText).catch(() => {})
                  setCopiedPermId(perm.id)
                  window.setTimeout(() => setCopiedPermId((cur) => (cur === perm.id ? '' : cur)), 1500)
                }
                return (
                  <div
                    key={perm.id}
                    className={cn(
                      'flex flex-col gap-1.5 rounded-md border bg-card px-3 py-2',
                      evalPerm.elevated ? 'border-[var(--risk-border)]' : 'border-[var(--attn-border)]',
                    )}
                    data-testid="oc-permission-banner"
                    data-perm-id={perm.id}
                    data-elevated={evalPerm.elevated ? 'true' : 'false'}
                    data-allow-blocked={evalPerm.allowBlocked ? 'true' : 'false'}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-1.5 text-xs">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {evalPerm.elevated ? (
                          <AlertTriangle size={13} className="shrink-0 text-destructive" aria-hidden />
                        ) : (
                          <ShieldAlert size={13} className="shrink-0 text-[var(--color-attn)]" aria-hidden />
                        )}
                        <strong className="font-semibold text-foreground">Permission required</strong>
                        {perm.action && <Badge variant={evalPerm.elevated ? 'risk' : 'attn'}>{perm.action}</Badge>}
                        {evalPerm.elevated && (
                          <Badge variant="risk" data-testid="oc-perm-elevated-badge">
                            Elevated / sandbox-breaking
                          </Badge>
                        )}
                      </div>

                      <div className="flex items-center gap-1">
                        {permissions.length > 1 && (
                          <div
                            className="inline-flex items-center gap-0.5 rounded-md border border-border bg-muted/40 px-1 py-0.5"
                            data-testid="oc-perm-stepper"
                            aria-label="Step through queued permissions"
                          >
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              className="size-5"
                              disabled={activePermIdx <= 0}
                              onClick={() => setActivePermId(permissions[activePermIdx - 1].id)}
                              aria-label="Previous permission"
                            >
                              <ChevronLeft className="size-3" />
                            </Button>
                            <span className="px-1 font-mono text-[10px] text-muted-foreground tabular-nums">
                              {activePermIdx + 1}/{permissions.length}
                            </span>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              className="size-5"
                              disabled={activePermIdx >= permissions.length - 1}
                              onClick={() => setActivePermId(permissions[activePermIdx + 1].id)}
                              aria-label="Next permission"
                            >
                              <ChevronRight className="size-3" />
                            </Button>
                          </div>
                        )}
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="size-6"
                          onClick={() => setPermCollapsed(true)}
                          aria-label="Minimize permission panel (Esc, keeps pending)"
                          title="Close panel (Esc — does not reject)"
                        >
                          <X className="size-3.5" />
                        </Button>
                      </div>
                    </div>

                    {evalPerm.elevated && (
                      <div
                        className="rounded-sm border border-[var(--risk-border)] bg-[var(--risk-bg)] px-2 py-1 text-[11px] text-destructive"
                        data-testid="oc-perm-elevated"
                      >
                        <strong>Elevated / sandbox-breaking:</strong> {evalPerm.elevatedReasons.join(' · ')}
                      </div>
                    )}

                    {perm.message && <div className="text-xs text-foreground">{perm.message}</div>}

                    {(evalPerm.command || evalPerm.toolTarget) && (
                      <div className="space-y-1 rounded-sm border border-border bg-muted/60 p-2">
                        <div className="flex items-start justify-between gap-2">
                          <pre
                            className="min-w-0 flex-1 overflow-x-auto whitespace-pre-wrap break-all font-mono text-[11px] text-foreground"
                            data-testid="oc-perm-command"
                          >
                            {evalPerm.command || evalPerm.toolTarget}
                          </pre>
                          {evalPerm.copyText && (
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              className="h-6 shrink-0 px-2 text-[11px]"
                              data-testid="oc-perm-copy"
                              onClick={copyPermissionCommand}
                            >
                              {copied ? <Check className="size-3 text-[var(--color-live)]" /> : <Copy className="size-3" />}
                              <span>{copied ? 'Copied' : 'Copy'}</span>
                            </Button>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground" data-testid="oc-perm-cwd">
                          <span>cwd:</span>
                          <code className="font-mono text-foreground">{evalPerm.cwd || 'unknown'}</code>
                        </div>
                      </div>
                    )}

                    {!evalPerm.command && perm.resources && perm.resources.length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {perm.resources.map((r, i) => (
                          <code
                            key={`${perm.id}-r-${i}`}
                            className="rounded-sm border border-border bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground"
                          >
                            {r}
                          </code>
                        ))}
                      </div>
                    )}

                    {evalPerm.allowBlocked && (
                      <div
                        className="rounded-sm border border-[var(--attn-border)] bg-muted px-2 py-1 text-[11px] text-foreground"
                        data-testid="oc-perm-blocked-reason"
                        role="status"
                      >
                        {evalPerm.blockReason}
                      </div>
                    )}

                    <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                      <Button
                        type="button"
                        size="sm"
                        data-testid="oc-perm-once"
                        disabled={allowDisabled}
                        onClick={() => void onReplyPermission(perm.id, 'once')}
                      >
                        {busy ? 'Sending…' : 'Allow once'}
                      </Button>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        data-testid="oc-perm-always"
                        disabled={allowDisabled}
                        onClick={() => void onReplyPermission(perm.id, 'always')}
                      >
                        Always
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        data-testid="oc-perm-reject"
                        disabled={Boolean(replyingPermId)}
                        onClick={() => void onReplyPermission(perm.id, 'reject')}
                      >
                        Reject
                      </Button>
                      <span className="ml-auto hidden text-[10px] text-muted-foreground sm:inline">
                        Esc hides panel without rejecting
                      </span>
                    </div>
                  </div>
                )
              })()
            )}
          </div>
        )}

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
            accountLabel={displayName}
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
          label={displayName}
          targetName={targetName}
          active={active}
          composerKind="opencode"
          showImageAttach={false}
          isWorking={isWorking}
          sending={sending}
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
