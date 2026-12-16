import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react'
import {
  ArrowUp,
  ChevronDown,
  ChevronRight,
  Cloud,
  Code2,
  Maximize2,
  Minimize2,
  Play,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  X,
  Zap,
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Textarea } from '@/components/ui/textarea'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import {
  CfHarnessHttpError,
  getCfHarnessSnapshot,
  runCfHarnessSnippet,
  sendCfHarnessPrompt,
} from '../api'
import type { CfHarnessEvent, CfHarnessMetrics, CfHarnessSnippet, CfHarnessSnapshot } from '../types'
import { PaneChromeContext } from '../sessions/paneMeta'
import { PaneRoleBadge, PaneSlotControls } from '../sessions/PaneChromeBits'
import { useTranscriptSize } from '../hooks/transcriptSize'
import { TranscriptSizeToggle } from './sessionViewPrimitives'
import { formatPT } from '../utils/time'
import {
  applyCfHarnessEvent,
  applyCfHarnessSnapshot,
  buildCfHarnessRunGroups,
  formatCfMetricsPill,
  type CfCodeExecutionBlock,
  type CfRunGroup,
} from '../hooks/cfHarnessState'

interface Props {
  target: string
  reloadKey?: number
  active?: boolean
  registerRefresher?: (fn: () => Promise<void>) => () => void
}

type ConnectionState = 'connecting' | 'live' | 'reconnecting' | 'disabled' | 'error'

function formatJsonPreview(value: unknown): string {
  if (value === undefined) return ''
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

function formatClock(iso?: string | null): string {
  return formatPT(iso, { includeSeconds: true })
}

const MetricsPill = memo(function MetricsPill({ metrics }: { metrics: CfHarnessMetrics }) {
  const pill = formatCfMetricsPill(metrics)
  return (
    <div
      className="inline-flex flex-wrap items-center gap-1.5 rounded-md border border-border bg-muted px-2.5 py-1 font-mono text-[11px] text-muted-foreground tabular-nums"
      data-zero-token={pill.isZeroToken || undefined}
      title="Shadow-comparison run metrics"
    >
      {pill.isZeroToken && <Badge variant="live">0-token</Badge>}
      <span>{pill.turnsLabel}</span>
      <span aria-hidden>·</span>
      <span>{pill.toolCallsLabel}</span>
      <span aria-hidden>·</span>
      <span>{pill.tokensLabel}</span>
      <span aria-hidden>·</span>
      <span>{pill.wallLabel}</span>
      <span aria-hidden>·</span>
      <span>{pill.ramLabel}</span>
      {pill.shortSha && (
        <>
          <span aria-hidden>·</span>
          <span className="text-foreground" title={metrics.isolate_sha256}>
            sha:{pill.shortSha}
          </span>
        </>
      )}
    </div>
  )
})

const CodeExecutionCard = memo(function CodeExecutionCard({ block }: { block: CfCodeExecutionBlock }) {
  const [open, setOpen] = useState(block.status === 'failed')
  const shortSha = block.sha256 ? block.sha256.slice(0, 10) : ''
  const resultText = formatJsonPreview(block.result)
  const logsText = block.logs && block.logs.length > 0 ? block.logs.join('\n') : ''

  return (
    <Collapsible open={open} onOpenChange={setOpen} className="overflow-hidden rounded-md border border-border bg-card">
      <CollapsibleTrigger asChild>
        <button
          type="button"
          className="flex w-full cursor-pointer items-center justify-between gap-2 px-2.5 py-1.5 text-left text-xs hover:bg-accent/50"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <Code2 size={12} className="shrink-0 text-[var(--color-accent-ink)]" aria-hidden />
            <span className="truncate font-mono text-[11px] font-medium text-foreground">
              {block.snippetName ? `snippet:${block.snippetName}` : block.tool}
            </span>
            {shortSha && <span className="font-mono text-[10px] text-muted-foreground">isolate:{shortSha}</span>}
            {typeof block.wallMs === 'number' && (
              <span className="font-mono text-[10px] text-muted-foreground tabular-nums">{block.wallMs}ms</span>
            )}
          </span>
          {block.status === 'running' ? (
            <Badge variant="secondary">running…</Badge>
          ) : block.ok !== false ? (
            <Badge variant="live">ok</Badge>
          ) : (
            <Badge variant="risk">failed</Badge>
          )}
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="space-y-1.5 border-t border-border p-2.5">
          {block.error && (
            <div className="rounded-sm border border-[var(--risk-border)] bg-[var(--risk-bg)] px-2.5 py-1.5 text-xs text-destructive">
              {block.error}
            </div>
          )}
          {logsText && (
            <pre className="max-h-56 overflow-auto rounded-sm border border-border bg-[var(--color-code)] p-2 font-mono text-[11px] text-foreground">
              {logsText}
            </pre>
          )}
          {resultText && (
            <pre className="max-h-64 overflow-auto rounded-sm border border-border bg-[var(--color-code)] p-2 font-mono text-[11px] text-foreground">
              {resultText}
            </pre>
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  )
})

const RunCard = memo(function RunCard({ run }: { run: CfRunGroup }) {
  const isSnippet = run.mode === 'snippet-zero-token'
  return (
    <article className="flex flex-col gap-2" data-run-id={run.runId}>
      {run.prompt && (
        <div className="flex justify-end">
          <div className="max-w-[88%] rounded-lg border border-[var(--transcript-user-border)] bg-[var(--transcript-user-bg)] px-3.5 py-2">
            <div className="mb-1 flex items-center justify-between gap-3 text-[11px] text-muted-foreground">
              <Badge variant="accent" className="text-[10px]">
                {isSnippet
                  ? '0-token snippet replay'
                  : run.mode === 'direct-codemode'
                    ? 'direct Code Mode'
                    : 'Prompt'}
              </Badge>
              <span className="font-mono text-[10px] tabular-nums">{formatClock(run.startedAt)}</span>
            </div>
            <div className="agy-text whitespace-pre-wrap break-words text-[length:var(--transcript-font-size)] leading-[var(--transcript-line-height)] text-[var(--transcript-ink)]">
              {run.prompt}
            </div>
          </div>
        </div>
      )}

      {run.codeBlocks.map((block) => (
        <CodeExecutionCard key={block.id} block={block} />
      ))}

      {run.assistantMessages.map((msg) => (
        <Card key={`${run.runId}-msg-${msg.seq}`} className="agy-text whitespace-pre-wrap break-words px-3.5 py-2.5 text-[length:var(--transcript-font-size)] leading-[var(--transcript-line-height)] text-[var(--transcript-ink)]">
          {msg.content}
        </Card>
      ))}

      {run.error && (
        <div className="rounded-md border border-[var(--risk-border)] bg-[var(--risk-bg)] px-3 py-2 text-xs text-destructive">
          {run.error}
        </div>
      )}

      {run.metrics && <MetricsPill metrics={run.metrics} />}
    </article>
  )
})

interface ComposerProps {
  label: string
  disabled: boolean
  disabledReason?: string
  sending: boolean
  onSend: (prompt: string, code?: string) => Promise<boolean>
}

const CfHarnessComposer = memo(function CfHarnessComposer({
  label,
  disabled,
  disabledReason,
  sending,
  onSend,
}: ComposerProps) {
  const [draft, setDraft] = useState('')
  const [codeDraft, setCodeDraft] = useState('')
  const [showCodeMode, setShowCodeMode] = useState(false)
  const inputRef = useRef<HTMLTextAreaElement>(null)

  const grow = (el: HTMLTextAreaElement | null) => {
    if (!el) return
    if (!el.value) {
      el.style.height = ''
      return
    }
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 110)}px`
  }

  const submit = async () => {
    if (disabled || sending) return
    const cleanPrompt = draft.trim()
    const cleanCode = showCodeMode ? codeDraft.trim() : ''
    if (!cleanPrompt && !cleanCode) return
    const effectivePrompt = cleanPrompt || 'Direct read-only Code Mode execution'
    const prevDraft = draft
    const prevCode = codeDraft
    setDraft('')
    if (showCodeMode) setCodeDraft('')
    if (inputRef.current) inputRef.current.style.height = ''
    const ok = await onSend(effectivePrompt, cleanCode || undefined)
    if (!ok) {
      setDraft(prevDraft)
      if (showCodeMode) setCodeDraft(prevCode)
      requestAnimationFrame(() => grow(inputRef.current))
    }
  }

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      void submit()
    }
  }

  const hasContent = Boolean(draft.trim() || (showCodeMode && codeDraft.trim()))

  return (
    <div className="shrink-0 border-t border-border bg-card px-3 pt-2 pb-[calc(env(safe-area-inset-bottom,0px)+8px)]">
      {disabled ? (
        <div
          className="flex items-center gap-2 rounded-md border border-[var(--attn-border)] bg-[var(--attn-bg)] px-3 py-2 text-xs text-[var(--color-attn)]"
          role="status"
        >
          <ShieldAlert size={14} aria-hidden />
          <span>{disabledReason || 'Cloudflare Native harness is disabled in config.toml.'}</span>
        </div>
      ) : (
        <div className="flex flex-col gap-2 rounded-lg border border-input bg-background px-2.5 py-2 focus-within:border-ring">
          <Textarea
            ref={inputRef}
            data-composer="cf-harness"
            className="agy-composer__input min-h-[28px] max-h-[110px] resize-none border-0 bg-transparent px-0 py-0.5 text-[length:var(--transcript-font-size)] shadow-none focus-visible:ring-0"
            rows={1}
            disabled={disabled || sending}
            placeholder={`Ask ${label} (read-only)… Enter sends, Shift+Enter newline`}
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value)
              grow(e.currentTarget)
            }}
            onKeyDown={onKeyDown}
          />
          {showCodeMode && (
            <Textarea
              className="min-h-[72px] resize-y font-mono text-[11px]"
              disabled={disabled || sending}
              placeholder="Optional direct Code Mode JS (0 LLM tokens): async ({ beads, github }) => await beads.getInbox()"
              value={codeDraft}
              onChange={(e) => setCodeDraft(e.target.value)}
            />
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Button
              type="button"
              variant={showCodeMode ? 'secondary' : 'outline'}
              size="sm"
              onClick={() => setShowCodeMode((v) => !v)}
              aria-expanded={showCodeMode}
              title="Run direct read-only JS in Dynamic Worker (0 LLM tokens)"
            >
              <Code2 size={11} aria-hidden />
              <span>{showCodeMode ? 'Hide Code Mode' : 'Direct Code Mode'}</span>
            </Button>
            <div className="flex items-center gap-2">
              <span className="font-mono text-[11px] text-muted-foreground">Read-only · 0 Host RAM</span>
              <Button
                type="button"
                size="sm"
                disabled={disabled || sending || !hasContent}
                onClick={() => void submit()}
              >
                <span>{sending ? 'Running…' : 'Send'}</span>
                <ArrowUp size={12} strokeWidth={2} aria-hidden />
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
})

export function CfHarnessPane({ target, reloadKey = 0, active = true, registerRefresher }: Props) {
  const chrome = useContext(PaneChromeContext)
  const [transcriptSize, setTranscriptSize] = useTranscriptSize()
  const [snapshot, setSnapshot] = useState<CfHarnessSnapshot | null>(null)
  const [conn, setConn] = useState<ConnectionState>('connecting')
  const [errorMsg, setErrorMsg] = useState('')
  const [sending, setSending] = useState(false)
  const [runningSnippet, setRunningSnippet] = useState<string | null>(null)
  const [snippetsOpen, setSnippetsOpen] = useState(false)

  const feedRef = useRef<HTMLDivElement>(null)
  const afterSeqRef = useRef(0)

  const refreshSnapshot = useCallback(
    async (incremental = false) => {
      try {
        const after = incremental ? afterSeqRef.current : 0
        const data = await getCfHarnessSnapshot(target, after, 200)
        setSnapshot((prev) => {
          const next = incremental ? applyCfHarnessSnapshot(prev, data) : applyCfHarnessSnapshot(null, data)
          afterSeqRef.current = next.latest_seq
          return next
        })
        setConn('live')
        setErrorMsg('')
      } catch (err) {
        if (err instanceof CfHarnessHttpError && err.status === 404) {
          setConn('disabled')
          setErrorMsg('Cloudflare Native target is disabled or not configured.')
          return
        }
        setConn('error')
        setErrorMsg(err instanceof Error ? err.message : 'Failed to reach Cloudflare harness')
      }
    },
    [target],
  )

  useEffect(() => {
    afterSeqRef.current = 0
    setSnapshot(null)
    setErrorMsg('')
    setConn('connecting')
    void refreshSnapshot(false)
  }, [target, reloadKey, refreshSnapshot])

  const refreshPane = useCallback(() => refreshSnapshot(false), [refreshSnapshot])
  useEffect(() => {
    if (!active || !registerRefresher) return
    return registerRefresher(refreshPane)
  }, [active, registerRefresher, refreshPane])

  useEffect(() => {
    if (!active || conn === 'disabled' || typeof EventSource === 'undefined') return
    let closed = false
    const qs = `?after_seq=${Math.max(0, afterSeqRef.current)}`
    const es = new EventSource(`/api/cf-harness/${encodeURIComponent(target)}/events${qs}`)

    es.addEventListener('snapshot', (ev) => {
      if (closed) return
      try {
        const data = JSON.parse((ev as MessageEvent).data) as CfHarnessSnapshot
        setSnapshot((prev) => {
          const next = applyCfHarnessSnapshot(prev, data)
          afterSeqRef.current = next.latest_seq
          return next
        })
        setConn('live')
        setErrorMsg('')
      } catch {
        /* ignore malformed frame */
      }
    })

    es.addEventListener('cos_event', (ev) => {
      if (closed) return
      try {
        const event = JSON.parse((ev as MessageEvent).data) as CfHarnessEvent
        setSnapshot((prev) => {
          const next = applyCfHarnessEvent(prev, event)
          if (next) afterSeqRef.current = next.latest_seq
          return next
        })
        setConn('live')
      } catch {
        /* ignore malformed frame */
      }
    })

    es.addEventListener('status', (ev) => {
      if (closed) return
      try {
        const st = JSON.parse((ev as MessageEvent).data) as {
          connected?: boolean
          status?: number
          error?: string
        }
        if (st.connected === false) {
          setConn(st.status === 404 ? 'disabled' : 'reconnecting')
          if (st.error) setErrorMsg(st.error)
        }
      } catch {
        /* ignore */
      }
    })

    es.onerror = () => {
      if (closed) return
      setConn((cur) => (cur === 'disabled' ? 'disabled' : 'reconnecting'))
    }

    return () => {
      closed = true
      es.close()
    }
  }, [active, target, reloadKey, conn === 'disabled'])

  const runs = useMemo(() => buildCfHarnessRunGroups(snapshot), [snapshot])
  const snippets: CfHarnessSnippet[] = snapshot?.snippets ?? []
  const displayName = chrome?.name || snapshot?.label || target

  useEffect(() => {
    const el = feedRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
  }, [runs.length, snapshot?.latest_seq])

  const handleSendPrompt = useCallback(
    async (prompt: string, code?: string): Promise<boolean> => {
      setSending(true)
      setErrorMsg('')
      try {
        await sendCfHarnessPrompt(target, code ? { prompt, code, mode: 'direct-codemode' } : { prompt })
        await refreshSnapshot(true)
        return true
      } catch (err) {
        if (err instanceof CfHarnessHttpError && err.status === 404) {
          setConn('disabled')
          setErrorMsg('Cloudflare Native target is disabled or removed.')
        } else {
          setErrorMsg(err instanceof Error ? err.message : 'Prompt execution failed')
        }
        return false
      } finally {
        setSending(false)
      }
    },
    [target, refreshSnapshot],
  )

  const handleRunSnippet = useCallback(
    async (name: string) => {
      if (conn === 'disabled' || runningSnippet) return
      setRunningSnippet(name)
      setErrorMsg('')
      try {
        await runCfHarnessSnippet(target, name)
        await refreshSnapshot(true)
      } catch (err) {
        if (err instanceof CfHarnessHttpError && err.status === 404) {
          setConn('disabled')
        }
        setErrorMsg(err instanceof Error ? err.message : `Snippet ${name} failed`)
      } finally {
        setRunningSnippet(null)
      }
    },
    [conn, runningSnippet, target, refreshSnapshot],
  )

  const statusText =
    conn === 'live'
      ? 'Live'
      : conn === 'disabled'
        ? 'Disabled'
        : conn === 'error'
          ? 'Error'
          : conn === 'reconnecting'
            ? 'Reconnecting'
            : 'Connecting'

  const statusVariant = conn === 'live' ? 'live' : conn === 'error' ? 'risk' : conn === 'reconnecting' ? 'attn' : 'secondary'

  return (
    <TooltipProvider>
      <div
        className="flex h-full min-h-0 flex-col bg-background text-foreground"
        data-target={target}
        data-conn={conn}
        data-transcript-size={transcriptSize}
      >
        <div className="flex min-h-10 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card px-3 py-1.5">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
              <Cloud size={13} className="text-[var(--color-accent-ink)]" aria-hidden />
              <span className="truncate">{displayName}</span>
            </span>
            <Badge variant="outline" className="hidden sm:inline-flex">
              Cloudflare Native · Read-Only · 0 Host RAM
            </Badge>
            <Badge variant={statusVariant} className="gap-1.5" role="status">
              <span
                className={cn(
                  'size-1.5 rounded-full',
                  conn === 'live'
                    ? 'bg-[var(--color-live)]'
                    : conn === 'error'
                      ? 'bg-destructive'
                      : conn === 'reconnecting'
                        ? 'bg-[var(--color-attn)]'
                        : 'bg-muted-foreground/60',
                )}
                aria-hidden
              />
              <span>{statusText}</span>
            </Badge>
            <TranscriptSizeToggle size={transcriptSize} onChange={setTranscriptSize} />
          </div>

          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="h-6 px-2 text-[11px]"
              disabled={conn === 'disabled'}
              aria-expanded={snippetsOpen}
              onClick={() => setSnippetsOpen((v) => !v)}
              title="Re-run promoted deterministic snippets at 0 LLM tokens"
            >
              <Zap size={11} aria-hidden />
              <span>Saved Snippets (0-token)</span>
              <Badge variant="outline" className="h-4 px-1 font-mono text-[10px]">
                {snippets.length}
              </Badge>
              {snippetsOpen ? <ChevronDown size={11} aria-hidden /> : <ChevronRight size={11} aria-hidden />}
            </Button>

            <div className="flex items-center gap-0.5">
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-6"
                    aria-label={`Reload ${displayName}`}
                    onClick={() => {
                      if (chrome?.onReload) chrome.onReload()
                      void refreshSnapshot(false)
                    }}
                  >
                    <RefreshCw size={13} />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>Reload snapshot</TooltipContent>
              </Tooltip>
              {chrome?.badge && <PaneRoleBadge badge={chrome.badge} />}
            {chrome?.slotControls && <PaneSlotControls controls={chrome.slotControls} />}
            {chrome?.showSplitControls && (
                <>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="size-6"
                        aria-label={chrome.maximized ? 'Restore split' : 'Maximize pane'}
                        onClick={chrome.onToggleMaximize}
                      >
                        {chrome.maximized ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>{chrome.maximized ? 'Restore (Esc)' : 'Maximize (⌘⇧M)'}</TooltipContent>
                  </Tooltip>
                  {chrome.onClose && (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="size-6"
                          aria-label="Close right pane"
                          onClick={chrome.onClose}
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
        </div>

        {snippetsOpen && (
          <div
            className="max-h-56 shrink-0 space-y-2 overflow-y-auto border-b border-border bg-muted px-3 py-2.5"
            role="region"
            aria-label="Saved Snippets (0-token)"
          >
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-foreground">Saved Snippets (0-token SHA-cached isolates)</span>
              <span className="text-[11px] text-muted-foreground">1-click deterministic replay</span>
            </div>
            {snippets.length === 0 ? (
              <div className="text-xs text-muted-foreground">
                No saved snippets yet. Promote a verified Code Mode script on the Worker to replay it at 0 LLM tokens.
              </div>
            ) : (
              <div className="space-y-1.5">
                {snippets.map((sn) => (
                  <div
                    key={sn.name}
                    className="flex items-center justify-between gap-2 rounded-md border border-border bg-card px-2.5 py-2"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5 text-xs">
                        <span className="font-mono font-medium text-foreground">{sn.name}</span>
                        <span className="font-mono text-[10px] text-muted-foreground">
                          sha:{sn.code_sha256.slice(0, 10)}
                        </span>
                        {sn.run_count > 0 && (
                          <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
                            · {sn.run_count} runs
                          </span>
                        )}
                      </div>
                      <div className="truncate text-xs text-muted-foreground" title={sn.description}>
                        {sn.description}
                      </div>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      disabled={Boolean(runningSnippet) || sending || conn === 'disabled'}
                      onClick={() => void handleRunSnippet(sn.name)}
                    >
                      <Play size={10} aria-hidden />
                      <span>{runningSnippet === sn.name ? 'Running…' : 'Run (0-tok)'}</span>
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-4" ref={feedRef}>
          {errorMsg && conn !== 'disabled' && (
            <div className="rounded-md border border-[var(--risk-border)] bg-[var(--risk-bg)] px-3 py-2 text-xs text-destructive">
              {errorMsg}
            </div>
          )}

          {runs.length === 0 ? (
            <div className="mx-auto flex max-w-sm flex-col items-center gap-2 py-12 text-center text-xs text-muted-foreground">
              <Sparkles size={18} className="text-[var(--color-accent-ink)]" aria-hidden />
              <strong className="text-sm text-foreground">Cloudflare Native Read-Only Companion</strong>
              <span>
                Runs isolated Code Mode scripts in Cloudflare Dynamic Workers with zero host RAM impact.
                Open alongside local cos in split-pane mode to compare turns, tokens, and latency.
              </span>
            </div>
          ) : (
            runs.map((run) => <RunCard key={run.runId} run={run} />)
          )}
        </div>

        <CfHarnessComposer
          label={displayName}
          disabled={conn === 'disabled'}
          disabledReason={errorMsg}
          sending={sending || Boolean(runningSnippet)}
          onSend={handleSendPrompt}
        />
      </div>
    </TooltipProvider>
  )
}
