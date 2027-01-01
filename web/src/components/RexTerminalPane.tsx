import { useCallback, useContext, useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { CornerDownLeft, RefreshCw, Send, Sparkles, WrapText, X } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'
import { ComposerContext } from '../sessions/paneMeta'
import { sessionStore } from '../sessions/sessionStore'
import { formatPaneSendError, PANE_NETWORK_ERROR, rexDraftKey } from '../lib/rexDraft'
import { useTranscriptSize } from '../hooks/transcriptSize'
import { TranscriptSizeToggle } from './sessionViewPrimitives'
import { formatContextChipLabel, formatContextPromptHeader } from '../views/homeScopesModel'
import './agy-pane.css'

interface PaneScreenResponse {
  target: string
  block_id: string
  app: string
  state: string
  /** Live process pid the screen was captured from; sent back as a pre-paste guard. */
  pid?: number | string | null
  /** Stable pane identity (block + pid) the screen was captured from. */
  identity?: string
  html: string
}

interface Props {
  target: string
  reloadKey?: number
  /** Hidden panes (other tabs, other routes, collapsed split) stop polling Rex. */
  active?: boolean
  registerRefresher?: (fn: () => Promise<void>) => () => void
}

const QUICK_KEYS: Array<{ label: string; key: string; title: string }> = [
  { label: 'Esc', key: 'Escape', title: 'Send Escape' },
  { label: 'Ctrl+C', key: 'C-c', title: 'Interrupt (Ctrl+C)' },
  { label: 'Tab', key: 'Tab', title: 'Send Tab' },
  { label: '↑', key: 'Up', title: 'Previous command / move up' },
  { label: '↓', key: 'Down', title: 'Next command / move down' },
  { label: '↵', key: 'Enter', title: 'Send Enter' },
]

const WRAP_KEY = 'amaryl.agy.wrap'
// A line drawn only with rule characters (a separator) is clipped, not wrapped.
const RULE_LINE = /^[\s\u2500-\u257f\u2580-\u259f\-=_~.·]{16,}$/

function initialWrap(): boolean {
  const saved = window.localStorage.getItem(WRAP_KEY)
  if (saved === '1' || saved === '0') return saved === '1'
  return window.matchMedia('(max-width: 767px)').matches
}

export function RexTerminalPane({ target, reloadKey = 0, active = true, registerRefresher }: Props) {
  const [screen, setScreen] = useState<PaneScreenResponse | null>(null)
  // Fetch problems clear as soon as a poll succeeds; send problems (conflict / failure)
  // stay on screen across polls until the next send lands, so the founder can read why
  // their draft was kept instead of watching the alert vanish on the next refresh.
  const [screenError, setScreenError] = useState('')
  const [sendError, setSendError] = useState('')
  const error = sendError || screenError
  // The draft is session-keyed: it lives in the client session store under the pane's
  // target (matching the Agy composer), so a remount, slot move or swap never loses it.
  const sessionKey = rexDraftKey(target)
  const [draft, setDraftState] = useState(() => sessionStore.draft(sessionKey))
  const setDraft = useCallback(
    (next: string | ((cur: string) => string)) => {
      setDraftState((cur) => {
        const value = typeof next === 'function' ? next(cur) : next
        sessionStore.setDraft(sessionKey, value)
        return value
      })
    },
    [sessionKey],
  )
  useEffect(() => {
    setDraftState(sessionStore.draft(sessionKey))
  }, [sessionKey])
  const [sending, setSending] = useState(false)
  /** How the last composer send reached the pane, as the backend reported it: 'submit' (one
   *  atomic call on a Rex that supports it), 'send-enter' (the two-step path on an older Rex),
   *  or '' before any send. Recorded for verification and readback; it never drives the UI. */
  const [submitMethod, setSubmitMethod] = useState('')
  const viewportRef = useRef<HTMLDivElement>(null)
  const pinnedBottomRef = useRef(true)
  const htmlRef = useRef('')
  const canvasRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const [wrap, setWrap] = useState(initialWrap)
  const [transcriptSize, setTranscriptSize] = useTranscriptSize()
  const composerCtx = useContext(ComposerContext)
  const contextItems = composerCtx?.itemsByTarget[target] || []
  const lastFocusTickRef = useRef(0)
  const claimedAutoIdRef = useRef<string | null>(null)

  useEffect(() => {
    if (!active || !composerCtx) return
    if (composerCtx.focusTick > lastFocusTickRef.current && composerCtx.focusTarget === target) {
      lastFocusTickRef.current = composerCtx.focusTick
      const raf = requestAnimationFrame(() => {
        inputRef.current?.focus()
      })
      return () => cancelAnimationFrame(raf)
    }
  }, [active, target, composerCtx])

  useEffect(() => {
    window.localStorage.setItem(WRAP_KEY, wrap ? '1' : '0')
  }, [wrap])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    for (const line of Array.from(canvas.querySelectorAll('div'))) {
      if (line.querySelector('div')) continue
      if (RULE_LINE.test(line.textContent || '')) line.setAttribute('data-rule', '')
    }
  }, [screen?.html])

  const inFlightRef = useRef(false)

  const fetchScreen = useCallback(async () => {
    if (inFlightRef.current) return
    inFlightRef.current = true
    try {
      const resp = await fetch(`/api/pane-screen/${encodeURIComponent(target)}`, {
        credentials: 'same-origin',
        cache: 'no-store',
      })
      if (!resp.ok) {
        setScreenError(`Pane unavailable (${resp.status})`)
        return
      }
      const data = (await resp.json()) as PaneScreenResponse
      setScreenError('')
      if (data.html !== htmlRef.current) {
        htmlRef.current = data.html
        setScreen(data)
      } else {
        // Keep the last screen object stable when nothing changed, but never hide a pane
        // process or identity change behind identical html: the pre-paste guard reads these.
        setScreen((prev) =>
          prev &&
          prev.state === data.state &&
          prev.pid === data.pid &&
          prev.identity === data.identity
            ? prev
            : data,
        )
      }
    } catch {
      setScreenError('Connection interrupted — retrying…')
    } finally {
      inFlightRef.current = false
    }
  }, [target])

  useEffect(() => {
    htmlRef.current = ''
    setScreen(null)
    pinnedBottomRef.current = true
    void fetchScreen()
  }, [target, reloadKey, fetchScreen])

  const isWorking = screen?.state === 'working'
  useEffect(() => {
    if (!active) return
    void fetchScreen()
    const ms = isWorking ? 750 : 2500
    const id = window.setInterval(() => {
      if (!document.hidden) void fetchScreen()
    }, ms)
    return () => window.clearInterval(id)
  }, [active, isWorking, fetchScreen])

  useEffect(() => {
    if (!active || !registerRefresher) return
    return registerRefresher(fetchScreen)
  }, [active, registerRefresher, fetchScreen])

  useEffect(() => {
    const el = viewportRef.current
    if (!el || !pinnedBottomRef.current) return
    el.scrollTop = el.scrollHeight
  }, [screen?.html])

  const onScroll = () => {
    const el = viewportRef.current
    if (!el) return
    pinnedBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48
  }

  const sendInput = async (payload: { text?: string; key?: string; press_enter?: boolean }) => {
    setSending(true)
    try {
      const resp = await fetch(`/api/pane-input/${encodeURIComponent(target)}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      if (!resp.ok) {
        const body = await resp.json().catch(() => ({}))
        setSendError(String(body?.detail || `Send failed (${resp.status})`))
      } else {
        setSendError('')
        pinnedBottomRef.current = true
        window.setTimeout(() => void fetchScreen(), 220)
        window.setTimeout(() => void fetchScreen(), 850)
      }
    } catch {
      setSendError('Could not deliver input to Rex pane.')
    } finally {
      setSending(false)
    }
  }

  const submitPromptText = useCallback(
    async (
      rawText: string,
      chips: import('../types').ComposerContextItem[],
      opts?: { clearDraftOnSend?: boolean },
    ): Promise<boolean> => {
      const trimmed = rawText.trim()
      const ctxHeader = chips.length > 0 ? formatContextPromptHeader(chips) : ''
      const text = [ctxHeader, trimmed].filter(Boolean).join('\n\n')
      if (!text || sending) return false
      const prevDraft = opts?.clearDraftOnSend ? draft : ''
      const prevCtx = [...chips]
      if (opts?.clearDraftOnSend) setDraft('')
      if (prevCtx.length > 0) {
        composerCtx?.onConsumeItems(
          target,
          prevCtx.map((it) => it.key),
        )
      }
      setSending(true)
      try {
        // Guard the paste with what the last screen showed: the server re-probes the live
        // pane right before typing and refuses with 409 when the state, process or identity
        // moved. Fields the screen never reported are omitted so older servers keep working.
        const guard: Record<string, string | number> = {}
        if (screen?.state) guard.expected_state = screen.state
        if (screen?.pid !== undefined && screen?.pid !== null && String(screen.pid).trim() !== '') {
          guard.expected_pid = screen.pid
        }
        if (screen?.identity) guard.expected_identity = screen.identity
        const resp = await fetch(`/api/pane-input/${encodeURIComponent(target)}`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          // One request carries the text and its Enter: the backend decides whether the Rex
          // on PATH takes them atomically (`send --submit`) or as the two-step send + Enter.
          body: JSON.stringify({ text, press_enter: true, ...guard }),
        })
        if (!resp.ok) {
          const body = await resp.json().catch(() => ({}))
          setSendError(formatPaneSendError(resp.status, body))
          if (opts?.clearDraftOnSend) setDraft(prevDraft)
          else setDraft(rawText)
          if (prevCtx.length > 0) composerCtx?.onRestoreItems(target, prevCtx)
          return false
        }
        const body = (await resp.json().catch(() => ({}))) as { method?: string }
        setSubmitMethod(body?.method === 'submit' || body?.method === 'send-enter' ? body.method : '')
        setSendError('')
        pinnedBottomRef.current = true
        window.setTimeout(() => void fetchScreen(), 220)
        window.setTimeout(() => void fetchScreen(), 850)
        return true
      } catch {
        setSendError(PANE_NETWORK_ERROR)
        if (opts?.clearDraftOnSend) setDraft(prevDraft)
        else setDraft(rawText)
        if (prevCtx.length > 0) composerCtx?.onRestoreItems(target, prevCtx)
        return false
      } finally {
        setSending(false)
      }
    },
    [draft, sending, composerCtx, target, fetchScreen, screen],
  )

  const submitDraft = () => submitPromptText(draft, contextItems, { clearDraftOnSend: true })

  useEffect(() => {
    if (!active || !composerCtx) return
    const pending = composerCtx.pendingAutoSubmitByTarget[target]
    if (!pending || claimedAutoIdRef.current === pending.id) return
    claimedAutoIdRef.current = pending.id
    composerCtx.onClaimAutoSubmit(target, pending.id)
    void submitPromptText(pending.text, pending.chips)
  }, [active, target, composerCtx, submitPromptText])

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      void submitDraft()
    }
  }

  return (
    <div
      className="rex-term flex h-full min-h-0 flex-col bg-background text-foreground"
      data-state={screen?.state || 'loading'}
      data-wrap={wrap || undefined}
      data-transcript-size={transcriptSize}
      data-submit={submitMethod || undefined}
    >
      <div
        ref={viewportRef}
        className="min-h-0 flex-1 overflow-auto overscroll-contain bg-[var(--color-code)] px-3.5 py-3 max-md:px-2.5 max-md:py-2"
        onScroll={onScroll}
      >
        {screen ? (
          <div
            ref={canvasRef}
            className="rex-term__canvas font-mono leading-[1.42] text-foreground"
            // Backend strictly allowlists <div>/<span> with safe inline color/font CSS only.
            dangerouslySetInnerHTML={{ __html: screen.html }}
          />
        ) : (
          <div className="grid h-full place-items-center text-[13px] text-muted-foreground">
            {error || `Connecting to ${target} in Rex…`}
          </div>
        )}
      </div>

      {error && screen && (
        <div
          role="alert"
          data-testid="rex-send-error"
          className="border-t border-[var(--risk-border)] bg-[var(--risk-bg)] px-3 py-1 text-[11px] text-destructive"
        >
          {error}
        </div>
      )}

      <div
        className="flex shrink-0 flex-nowrap items-center gap-1 overflow-x-auto border-t border-border bg-card px-2.5 pt-1.5 overscroll-x-contain max-md:gap-1.5 max-md:px-2"
        role="toolbar"
        aria-label="Send a key"
      >
        <Button
          type="button"
          variant={wrap ? 'secondary' : 'outline'}
          size="sm"
          className={cn('h-6 shrink-0 px-2 text-[11px] max-md:h-9 max-md:px-2.5')}
          aria-pressed={wrap}
          aria-label="Wrap long lines"
          title={
            wrap
              ? 'Long lines wrap. Tap to scroll them sideways instead.'
              : 'Long lines scroll sideways. Tap to wrap them.'
          }
          onClick={() => setWrap((w) => !w)}
        >
          <WrapText size={13} />
          <span className="max-md:hidden">Wrap</span>
        </Button>
        <span className="mx-0.5 h-4 w-px shrink-0 bg-border" aria-hidden />
        {QUICK_KEYS.map((item) => (
          <Button
            key={item.key}
            type="button"
            variant="secondary"
            size="sm"
            className="h-6 shrink-0 px-2 font-mono text-[11px] max-md:h-9 max-md:px-3"
            title={item.title}
            disabled={sending}
            onClick={() => void sendInput({ key: item.key })}
          >
            {item.label}
          </Button>
        ))}
        <span className="mx-0.5 h-4 w-px shrink-0 bg-border" aria-hidden />
        <TranscriptSizeToggle size={transcriptSize} onChange={setTranscriptSize} />
        <Button
          type="button"
          variant="secondary"
          size="icon"
          className="size-6 shrink-0 max-md:hidden"
          title="Refresh terminal screen"
          aria-label="Refresh terminal screen"
          onClick={() => void fetchScreen()}
        >
          <RefreshCw size={11} />
        </Button>
      </div>

      {contextItems.length > 0 && (
        <div className="flex flex-col gap-1 border-t border-border bg-card px-3 pt-1.5 pb-0.5 max-md:px-2">
          <div className="text-[10px] font-semibold tracking-wide text-[var(--color-accent-ink)] uppercase">
            From Home · ready to ask
          </div>
          <div className="flex flex-wrap gap-1.5" role="list" aria-label="Attached conversation context">
            {contextItems.map((item) => (
              <Badge
                key={item.key}
                role="listitem"
                variant="accent"
                className="agy-context-chip max-w-full gap-1 pr-1"
                data-kind={item.kind}
              >
                <Sparkles size={10} className="shrink-0" aria-hidden />
                <span className="max-w-52 truncate">{formatContextChipLabel(item)}</span>
                <button
                  type="button"
                  className="inline-flex size-4 cursor-pointer items-center justify-center rounded-sm hover:bg-accent"
                  aria-label={`Remove ${item.title} context`}
                  onClick={() => composerCtx?.onRemoveItem(target, item.key)}
                >
                  <X size={11} />
                </button>
              </Badge>
            ))}
          </div>
        </div>
      )}

      <form
        className="flex shrink-0 bg-card px-2.5 pt-1.5 pb-[calc(env(safe-area-inset-bottom,0px)+8px)] max-md:px-2"
        onSubmit={(e) => {
          e.preventDefault()
          void submitDraft()
        }}
      >
        <div className="flex flex-1 items-end gap-1.5 rounded-lg border border-input bg-background p-1 focus-within:border-ring focus-within:ring-1 focus-within:ring-ring">
          <Textarea
            ref={inputRef}
            data-composer="agy"
            className="agy-composer__input min-h-[34px] max-h-[120px] flex-1 resize-none border-0 bg-transparent px-3 py-2 text-[length:var(--transcript-font-size)] leading-snug text-foreground shadow-none focus:outline-none focus-visible:outline-none focus-visible:ring-0 max-md:min-h-11 max-md:text-base"
            rows={1}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder="Message agy…"
            aria-label={`Send prompt to ${target}`}
          />
          <Button
            type="submit"
            size="icon"
            className="size-8 shrink-0 max-md:size-11"
            disabled={sending || (!draft.trim() && contextItems.length === 0)}
            title="Send to agy pane"
          >
            {draft.trim() || contextItems.length > 0 ? <Send size={13} /> : <CornerDownLeft size={13} />}
          </Button>
        </div>
      </form>
    </div>
  )
}
