import { memo, useCallback, useMemo, useState, type ReactNode } from 'react'
import { Check, ChevronDown, ChevronRight, Copy, X } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import type { AgyToolCall, AgyToolDiff } from '../types'
import { AgyStar } from '../shell/Emblem'
import { formatPT, formatPTTooltip } from '../utils/time'
import { getCachedLineDiff } from './agyDiff'
import {
  AGY_NOISE_LABELS,
  shouldShowTool,
  type AgyNoiseMode,
  type DiffAnnotation,
} from './agyHandoff'
import {
  TRANSCRIPT_SIZE_OPTIONS,
  type TranscriptSize,
} from '../hooks/transcriptSize'
import {
  isStructuredMarkdown,
  parseMarkdown,
  tokenizeInline,
  type HeadingLevel,
  type InlineToken,
} from './markdownParser'
import { isSafeImageSrc, resolveRichBlocks } from './chat-blocks/schema'
import { AmarylRichBlock } from './chat-blocks/AmarylRichBlock'
import { LightboxHint } from '@/components/ImageLightbox'
import { useLightbox } from '@/components/lightboxContext'
import { MermaidBlock } from './chat-blocks/MermaidBlock'
import { ThinkingHeadlinePill } from './ThinkingHeadlinePill'
import { resolveThinkingHeadline, resolveThinkingTooltip } from '../lib/thinkingHeadlines'
import { splitSessionWidgets, type WidgetFenceEntry } from '../lib/sessionWidgets'
import { WidgetList, type WidgetChoiceHandler } from '../inbox/WidgetView'
import { WidgetKindIcon, widgetTitle } from '../inbox/widgetKind'
import type { WidgetV1 } from '../types'
import {
  groupToolsForDisplay,
  isToolErrorStatus,
  isToolRunningStatus,
  normalizeToolDisplay,
  reconcileMessageTools,
  type ReconciledTool,
  type ToolGroupEntry,
} from './agyToolFormat'

export const GROUP_INITIAL_TOOLS = 30

export function formatTokens(used?: number, size?: number): string {
  if (!used || used <= 0) return ''
  const fmt = (n: number) =>
    n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : `${n}`
  return size && size > 0 ? `${fmt(used)} / ${fmt(size)}` : fmt(used)
}

export function formatCost(cost?: number): string {
  if (typeof cost !== 'number' || !Number.isFinite(cost) || cost <= 0) return ''
  return cost >= 0.01 ? `$${cost.toFixed(2)}` : `$${cost.toFixed(4)}`
}

/**
 * A markdown image inside reply text: a thumbnail button that opens the surface lightbox. A source
 * the block schema would not display (anything but http(s), same-origin or an inline raster data
 * URL) renders as its alt text, so a hostile link never becomes an <img src>.
 */
export function InlineImage({ src, alt }: { src: string; alt: string }) {
  const openLightbox = useLightbox()
  const safe = isSafeImageSrc(src)
  if (!safe) return <span className="text-muted-foreground">{alt || 'image'}</span>
  const label = alt || 'Inline image'
  return (
    <button
      type="button"
      data-testid="inline-image-open"
      aria-label={`Open image: ${label}`}
      onClick={() => openLightbox({ src, alt: label, title: label, caption: alt || undefined })}
      className="group relative my-1 inline-block max-w-full cursor-pointer overflow-hidden rounded-md border border-border bg-muted align-top text-left hover:border-input focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
    >
      <img
        src={src}
        alt={label}
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        draggable={false}
        data-testid="inline-image"
        className="block max-h-72 w-auto max-w-full min-w-24 object-contain"
      />
      <LightboxHint />
    </button>
  )
}

function renderInlineTokens(tokens: InlineToken[]): ReactNode[] {
  return tokens.map((tok, key) => {
    if (tok.type === 'image') return <InlineImage key={key} src={tok.src} alt={tok.alt} />
    if (tok.type === 'code') return <code key={key}>{tok.value}</code>
    if (tok.type === 'strong') return <strong key={key}>{renderInlineTokens(tok.children)}</strong>
    if (tok.type === 'em') return <em key={key}>{renderInlineTokens(tok.children)}</em>
    if (tok.type === 'link') {
      return (
        <a key={key} href={tok.href} target="_blank" rel="noreferrer">
          {renderInlineTokens(tok.children)}
        </a>
      )
    }
    return tok.value
  })
}

export function renderInline(text: string): ReactNode[] {
  return renderInlineTokens(tokenizeInline(text))
}

export const CodeBlock = memo(function CodeBlock({ code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false)
  const copy = useCallback(() => {
    navigator.clipboard
      ?.writeText(code)
      .then(() => {
        setCopied(true)
        window.setTimeout(() => setCopied(false), 1400)
      })
      .catch(() => {})
  }, [code])
  return (
    <div className="agy-code group relative min-w-0 max-w-full">
      <button
        type="button"
        className="absolute top-1.5 right-1.5 inline-flex size-6 cursor-pointer items-center justify-center rounded-sm border border-border bg-card text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100"
        onClick={copy}
        aria-label={copied ? 'Copied' : 'Copy code'}
        title="Copy"
      >
        {copied ? <Check size={11} className="text-[var(--color-live)]" /> : <Copy size={11} />}
      </button>
      <pre>
        <code>{code}</code>
      </pre>
    </div>
  )
})

/** Markdown with a leading/embedded heading, list, table, or code fence becomes a structured card; plain prose stays message text. */
export function isStructured(text: string) {
  return isStructuredMarkdown(text)
}

function renderHeading(level: HeadingLevel, content: ReactNode[], key: number): ReactNode {
  switch (level) {
    case 1:
      return <h1 key={key}>{content}</h1>
    case 2:
      return <h2 key={key}>{content}</h2>
    case 3:
      return <h3 key={key}>{content}</h3>
    case 4:
      return <h4 key={key}>{content}</h4>
    case 5:
      return <h5 key={key}>{content}</h5>
    default:
      return <h6 key={key}>{content}</h6>
  }
}

function parseMarkdownBlocks(
  text: string,
  onSelectDecision?: (replyText: string) => void,
): ReactNode[] {
  return resolveRichBlocks(parseMarkdown(text)).map((item, k) => {
    if (item.kind === 'amaryl-ui') {
      return <AmarylRichBlock key={k} spec={item.spec} onSelectDecision={onSelectDecision} />
    }
    if (item.kind === 'mermaid') {
      return <MermaidBlock key={k} code={item.code} />
    }
    const block = item.block
    switch (block.type) {
      case 'code':
        return <CodeBlock key={k} lang={block.lang} code={block.code} />
      case 'table':
        return (
          <div key={k} className="agy-table-wrap" tabIndex={0} role="region" aria-label="Markdown table">
            <table className="agy-table">
              <thead>
                <tr>
                  {block.headers.map((h, hi) => (
                    <th key={hi}>{renderInline(h)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((r, ri) => (
                  <tr key={ri}>
                    {block.headers.map((_, ci) => (
                      <td key={ci}>{renderInline(r[ci] ?? '')}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      case 'hr':
        return <hr key={k} className="my-1 border-0 border-t border-border" />
      case 'blockquote':
        return (
          <blockquote key={k} className="agy-quote">
            {renderInline(block.text)}
          </blockquote>
        )
      case 'heading':
        return renderHeading(block.level, renderInline(block.text), k)
      case 'list': {
        const items = block.items.map((item, idx) => (
          <li key={idx} className={item.nested ? 'agy-li--nested' : undefined}>
            {renderInline(item.text)}
            {item.subItems && item.subItems.length > 0 && (
              <ul>
                {item.subItems.map((sub, si) => (
                  <li key={si} className={sub.nested ? 'agy-li--nested' : undefined}>
                    {renderInline(sub.text)}
                  </li>
                ))}
              </ul>
            )}
            {item.codeBlocks?.map((cb, ci) => (
              <CodeBlock key={ci} lang={cb.lang} code={cb.code} />
            ))}
          </li>
        ))
        if (!block.ordered) return <ul key={k}>{items}</ul>
        const start = block.start ?? 1
        return (
          <ol key={k} start={block.start} style={{ counterReset: `agy-ol ${start - 1}` }}>
            {items}
          </ol>
        )
      }
      case 'paragraph':
        return <p key={k}>{renderInline(block.text)}</p>
    }
  })
}

export const SimpleMarkdown = memo(function SimpleMarkdown({
  text,
  onSelectDecision,
  widgets,
  role,
}: {
  text: string
  onSelectDecision?: (replyText: string) => void
  /**
   * The server's `widgets[]` for an assistant message. Exactly the fences it
   * promoted are left out of the markdown (they render as widgets elsewhere);
   * a block the server rejected is not in it and stays ordinary markdown.
   */
  widgets?: readonly WidgetFenceEntry[]
  role?: string
}) {
  // Only an assistant message has its widget fences hidden; a user message is never promoted.
  const shown = useMemo(() => splitSessionWidgets(text, widgets, role), [text, widgets, role])
  const blocks = useMemo(
    () => parseMarkdownBlocks(shown.text, onSelectDecision),
    [shown.text, onSelectDecision],
  )
  return <div className="agy-md">{blocks}</div>
})

/** A collapsible disclosure card that lazy-mounts its body only when open. */
export const Block = memo(function Block({
  title,
  badge,
  meta,
  right,
  initiallyOpen = false,
  className = '',
  children,
}: {
  title?: string
  badge?: string
  meta?: string
  right?: ReactNode
  initiallyOpen?: boolean
  className?: string
  children?: ReactNode
}) {
  const [open, setOpen] = useState(initiallyOpen)
  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      className={cn(
        'overflow-hidden rounded-md border border-border bg-card text-foreground',
        className,
      )}
    >
      <CollapsibleTrigger asChild>
        <button
          type="button"
          className="flex w-full cursor-pointer items-center justify-between gap-2 px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-accent/50"
        >
          <span className="flex min-w-0 flex-1 items-center gap-1.5">
            <ChevronRight
              size={13}
              className={cn(
                'shrink-0 text-muted-foreground transition-transform',
                open && 'rotate-90',
              )}
              aria-hidden
            />
            {badge && (
              <span className="shrink-0 rounded-sm border border-border bg-secondary px-1.5 py-0 font-mono text-[10px] font-medium text-foreground">
                {badge}
              </span>
            )}
            {title && <span className="truncate font-medium text-foreground">{title}</span>}
            {meta && <span className="truncate font-mono text-[11px] text-muted-foreground">{meta}</span>}
          </span>
          {right}
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent>{open ? children : null}</CollapsibleContent>
    </Collapsible>
  )
})

export interface DiffNoteHandlers {
  notes: DiffAnnotation[]
  onAddNote: (note: Omit<DiffAnnotation, 'id' | 'resolved'>) => void
  onToggleResolve: (id: string) => void
  onDeleteNote: (id: string) => void
}

export const DiffView = memo(function DiffView({
  diffs,
  handlers,
}: {
  diffs: AgyToolDiff[]
  handlers?: DiffNoteHandlers
}) {
  const [draftKey, setDraftKey] = useState<string | null>(null)
  const [draftText, setDraftText] = useState('')

  const computedList = useMemo(
    () =>
      diffs.map((d, di) => ({
        diff: d,
        filePath: d.path || `diff-${di + 1}`,
        computed: getCachedLineDiff(d),
      })),
    [diffs],
  )

  const notesByLine = useMemo(() => {
    const map = new Map<string, DiffAnnotation[]>()
    for (const n of handlers?.notes || []) {
      const k = `${n.path}:${n.ln}:${n.kind}`
      const arr = map.get(k)
      if (arr) arr.push(n)
      else map.set(k, [n])
    }
    return map
  }, [handlers?.notes])

  const openLine = useCallback((key: string) => {
    setDraftKey((cur) => (cur === key ? null : key))
    setDraftText('')
  }, [])

  const commit = useCallback(
    (path: string, ln: number, kind: 'add' | 'del' | 'ctx', code: string) => {
      const clean = draftText.trim()
      if (!clean || !handlers) return
      handlers.onAddNote({ path, ln, kind, code, comment: clean })
      setDraftKey(null)
      setDraftText('')
    },
    [draftText, handlers],
  )

  return (
    <div
      className="overflow-x-auto border-t border-border bg-[var(--color-code)] py-2 font-mono text-[12px] leading-relaxed"
      role="table"
      aria-label="Diff"
    >
      {computedList.map(({ diff: d, filePath, computed }, di) => (
        <div key={`${di}:${filePath}`} role="rowgroup">
          {diffs.length > 1 && d.path && (
            <div className="flex whitespace-pre px-3 text-muted-foreground">{d.path}</div>
          )}
          {computed.rows.map((row, ri) => {
            if (row.kind === 'skip') {
              return (
                <div
                  key={`s${ri}`}
                  className="flex whitespace-pre border-y border-border bg-card px-3 py-0.5 italic text-muted-foreground"
                  role="row"
                >
                  <span className="w-8 shrink-0 pr-1.5 text-right tabular-nums opacity-70 select-none">···</span>
                  <span className="w-8 shrink-0 pr-2 text-right tabular-nums select-none" aria-hidden />
                  <span className="w-4 shrink-0 select-none"> </span>
                  <span>{row.text}</span>
                </div>
              )
            }
            const cls =
              row.kind === 'del'
                ? 'agy-diff__del'
                : row.kind === 'add'
                  ? 'agy-diff__add'
                  : 'text-muted-foreground'
            const sign = row.kind === 'del' ? '-' : row.kind === 'add' ? '+' : ' '
            const ln = row.ln ?? ri + 1
            const rowKey = `${di}:${filePath}:${ln}:${row.kind}:${ri}`
            const lineNotes = notesByLine.get(`${filePath}:${ln}:${row.kind}`)
            const editing = draftKey === rowKey
            return (
              <div key={`r${ri}`}>
                <div
                  className={cn(
                    'group relative flex whitespace-pre px-3 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                    cls,
                  )}
                  data-annotated={lineNotes || editing ? 'true' : undefined}
                  role="row"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === 'c' && !e.metaKey && !e.ctrlKey && !e.altKey) {
                      e.preventDefault()
                      openLine(rowKey)
                    }
                  }}
                >
                  <button
                    type="button"
                    className={cn(
                      'mr-1 inline-flex size-4 shrink-0 cursor-pointer items-center justify-center self-center rounded-sm bg-primary text-[11px] font-bold text-primary-foreground opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100',
                      (lineNotes || editing) && 'opacity-100',
                    )}
                    title="Annotate line (c)"
                    aria-label={`Annotate ${filePath} line ${ln}`}
                    onClick={(e) => {
                      e.stopPropagation()
                      openLine(rowKey)
                    }}
                  >
                    +
                  </button>
                  <span className="w-7 shrink-0 pr-1.5 text-right tabular-nums text-muted-foreground/70 select-none">
                    {row.oldLn ?? ''}
                  </span>
                  <span className="w-7 shrink-0 pr-2 text-right tabular-nums text-muted-foreground select-none">
                    {row.newLn ?? ''}
                  </span>
                  <span
                    className={cn(
                      'w-4 shrink-0 select-none',
                      row.kind === 'del'
                        ? 'text-destructive'
                        : row.kind === 'add'
                          ? 'text-[var(--color-live)]'
                          : '',
                    )}
                  >
                    {sign}
                  </span>
                  <span className="cursor-pointer" onClick={() => openLine(rowKey)}>
                    {row.text}
                  </span>
                </div>
                {lineNotes?.map((n) => (
                  <div
                    key={n.id}
                    className={cn(
                      'flex items-center gap-2 border-y border-border bg-muted px-3 py-1.5 font-sans text-xs',
                      n.resolved && 'opacity-60',
                    )}
                    data-resolved={n.resolved ? 'true' : undefined}
                  >
                    <Badge variant="accent" className="font-mono text-[10px]">
                      {filePath.split('/').pop()}:{n.ln}
                    </Badge>
                    <span className={cn('min-w-0 flex-1 text-foreground', n.resolved && 'line-through')}>
                      {n.comment}
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="size-5"
                        title={n.resolved ? 'Reopen note' : 'Resolve note'}
                        aria-label={n.resolved ? 'Reopen note' : 'Resolve note'}
                        onClick={() => handlers?.onToggleResolve(n.id)}
                      >
                        <Check size={11} />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="size-5"
                        title="Delete note"
                        aria-label="Delete note"
                        onClick={() => handlers?.onDeleteNote(n.id)}
                      >
                        <X size={11} />
                      </Button>
                    </span>
                  </div>
                ))}
                {editing && (
                  <div className="flex items-center gap-1.5 border-y border-border bg-muted px-3 py-1.5 font-sans">
                    <Input
                      type="text"
                      autoFocus
                      placeholder={`Add revision note for ${filePath.split('/').pop()}:${ln}…`}
                      value={draftText}
                      onChange={(e) => setDraftText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.shiftKey) {
                          e.preventDefault()
                          commit(filePath, ln, row.kind as 'add' | 'del' | 'ctx', row.text)
                        } else if (e.key === 'Escape') {
                          e.preventDefault()
                          setDraftKey(null)
                        }
                      }}
                      className="h-7 flex-1 text-xs"
                    />
                    <Button
                      type="button"
                      size="sm"
                      disabled={!draftText.trim()}
                      onClick={() => commit(filePath, ln, row.kind as 'add' | 'del' | 'ctx', row.text)}
                    >
                      Pin
                    </Button>
                    <Button type="button" variant="ghost" size="sm" onClick={() => setDraftKey(null)}>
                      Cancel
                    </Button>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      ))}
    </div>
  )
})

export const ToolRow = memo(function ToolRow({
  tool,
  diffHandlers,
  autoExpandDiff = false,
  nested = false,
}: {
  tool: ReconciledTool
  diffHandlers?: DiffNoteHandlers
  autoExpandDiff?: boolean
  nested?: boolean
}) {
  const diffs = tool.diffs || []
  const display = useMemo(() => normalizeToolDisplay(tool), [tool])
  const stats = useMemo(
    () =>
      diffs.reduce(
        (acc, d) => {
          const c = getCachedLineDiff(d)
          return { added: acc.added + c.added, removed: acc.removed + c.removed }
        },
        { added: 0, removed: 0 },
      ),
    [diffs],
  )

  const path = diffs.length === 1 ? diffs[0].path : diffs.length > 1 ? `${diffs.length} files` : ''
  const meta =
    path && !display.title.includes(path.split('/').pop() || '') ? `${display.title} · ${path}` : display.title
  const inProgress = isToolRunningStatus(tool.status)
  const isErr = isToolErrorStatus(tool.status)

  const right = diffs.length ? (
    <span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-[11px] tabular-nums">
      <span className="text-[var(--color-live)]">+{stats.added}</span>
      <span className="text-destructive">-{stats.removed}</span>
    </span>
  ) : inProgress ? (
    <span className="inline-flex shrink-0 items-center gap-1.5 text-[11px] text-[var(--color-live)]">
      <span className="sb-dot sb-dot--live" aria-hidden />
      <span>running</span>
    </span>
  ) : tool.status === 'background' ? (
    <Badge variant="outline">scheduled</Badge>
  ) : isErr ? (
    <Badge variant="risk">{tool.status}</Badge>
  ) : tool.status && tool.status !== 'completed' ? (
    <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{tool.status}</span>
  ) : undefined

  const showRawTitle = display.wasNormalized && Boolean(display.rawTitle)
  const hasBody = diffs.length > 0 || Boolean(tool.input) || Boolean(tool.summary) || showRawTitle

  return (
    <Block
      badge={display.verb}
      meta={meta}
      right={right}
      initiallyOpen={diffs.length > 0 && autoExpandDiff}
      className={nested ? 'border-border/70 bg-muted/40' : ''}
    >
      {hasBody && (
        <>
          {(showRawTitle || tool.input || tool.summary) && (
            <div className="space-y-1.5 border-t border-border px-3 py-2 text-xs text-muted-foreground">
              {showRawTitle && (
                <div className="break-all font-mono text-[11px] text-foreground">{display.rawTitle}</div>
              )}
              {tool.input && tool.input !== display.rawTitle && (
                <div className="break-all font-mono text-[11px] text-foreground">{tool.input}</div>
              )}
              {tool.summary && <div className="whitespace-pre-wrap">{tool.summary}</div>}
            </div>
          )}
          {diffs.length > 0 && <DiffView diffs={diffs} handlers={diffHandlers} />}
        </>
      )}
    </Block>
  )
})

export const ToolGroupRow = memo(function ToolGroupRow({
  entry,
  diffHandlers,
}: {
  entry: ToolGroupEntry
  diffHandlers?: DiffNoteHandlers
}) {
  const [showAll, setShowAll] = useState(false)
  const visibleTools =
    showAll || entry.tools.length <= GROUP_INITIAL_TOOLS
      ? entry.tools
      : entry.tools.slice(0, GROUP_INITIAL_TOOLS)
  const remaining = entry.tools.length - visibleTools.length

  const right = entry.durationLabel ? (
    <span className="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
      {entry.durationLabel}
    </span>
  ) : undefined

  return (
    <Block title={entry.summary} meta={entry.meta} right={right} className="bg-muted/30">
      <div className="space-y-1.5 border-t border-border p-2">
        {visibleTools.map((t) => (
          <ToolRow key={t.id} tool={t} diffHandlers={diffHandlers} nested />
        ))}
        {remaining > 0 && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 text-[11px]"
            onClick={() => setShowAll(true)}
          >
            Show {remaining} more tool{remaining === 1 ? '' : 's'}
          </Button>
        )}
      </div>
    </Block>
  )
})

export interface SessionMessageShape {
  id: string
  role: 'user' | 'assistant' | 'system' | string
  text: string
  thoughts?: string
  reasoning?: string
  thinking_title?: string
  thinking_update?: string
  thinking_updates?: string[]
  tools?: AgyToolCall[]
  tool_calls?: AgyToolCall[]
  images?: Array<{ mimeType: string }>
  source?: string
  at?: string
  created_at?: string
  carried_over_from?: string
  carried_over_turns?: number
  /** Server-validated session widgets (protocol v1), attached to assistant messages only. */
  widgets?: WidgetFenceEntry[]
}

export const SessionMessageItem = memo(function SessionMessageItem({
  msg,
  label,
  avatar,
  footnote,
  thinking,
  noiseMode,
  isLastMessage,
  isActiveTurn,
  isRecent,
  isTailRecent,
  fallbackAt,
  sessionState,
  diffHandlers,
  onSelectDecision,
  onWidgetChoice,
  widgetsPresentation = 'inline',
  onOpenStageWidgets,
}: {
  msg: SessionMessageShape
  label: string
  avatar?: ReactNode
  footnote?: string
  thinking?: string
  noiseMode: AgyNoiseMode
  isLastMessage: boolean
  isActiveTurn: boolean
  isRecent: boolean
  isTailRecent: boolean
  fallbackAt?: string
  sessionState?: string
  diffHandlers?: DiffNoteHandlers
  onSelectDecision?: (replyText: string) => void
  /** A pick in a choices widget composes an ordinary message to the owning session. */
  onWidgetChoice?: WidgetChoiceHandler
  /**
   * How a turn's validated widgets are drawn in the transcript. `inline` (the
   * default, and the only mode while the Right Rail is closed or on a phone)
   * renders them in place. `chip` collapses them to a one-line chip that opens
   * that turn in the Right Rail's Stage, so the transcript is never duplicated.
   */
  widgetsPresentation?: 'inline' | 'chip'
  /** Opens the Stage on this message's widgets (chip mode). */
  onOpenStageWidgets?: (messageId: string) => void
}) {
  const [revealHidden, setRevealHidden] = useState(false)

  const effectiveAt = msg.at || msg.created_at || (isLastMessage ? fallbackAt : undefined)
  const timeLabel = formatPT(effectiveAt)
  const timeTooltip = formatPTTooltip(effectiveAt)

  const rawTools = msg.tools && msg.tools.length > 0 ? msg.tools : msg.tool_calls
  const thoughtsText = msg.thoughts || msg.reasoning || ''

  const reconciledTools = useMemo(
    () =>
      reconcileMessageTools(rawTools, {
        isWorking: isActiveTurn,
        isLastMessage,
        sessionState,
      }),
    [rawTools, isActiveTurn, isLastMessage, sessionState],
  )

  const visibleTools = useMemo(
    () => (revealHidden ? reconciledTools : reconciledTools.filter((t) => shouldShowTool(t, noiseMode))),
    [reconciledTools, revealHidden, noiseMode],
  )

  const displayEntries = useMemo(
    () =>
      groupToolsForDisplay(visibleTools, {
        groupConsecutive: noiseMode === 'compact' && !revealHidden,
      }),
    [visibleTools, noiseMode, revealHidden],
  )

  const hasDiffs = useMemo(
    () => reconciledTools.some((t) => t.diffs && t.diffs.length > 0),
    [reconciledTools],
  )

  if (msg.role === 'system') {
    return (
      <div
        className="agy-turn my-2 flex items-center gap-2 text-[11px] text-muted-foreground before:h-px before:flex-1 before:bg-border after:h-px after:flex-1 after:bg-border"
        data-recent={isTailRecent ? 'true' : undefined}
      >
        <span>{msg.text || 'System event'}</span>
      </div>
    )
  }

  if (msg.role === 'user') {
    const tag = msg.source && msg.source !== 'web' ? msg.source : ''
    return (
      <div className="agy-turn agy-user flex justify-end" data-recent={isTailRecent ? 'true' : undefined}>
        <div className="max-w-[88%] rounded-lg border border-[var(--transcript-user-border)] bg-[var(--transcript-user-bg)] px-3.5 py-2.5 text-[var(--transcript-ink)]">
          <div className="mb-1 flex items-center justify-between gap-3 text-[11px] text-muted-foreground">
            <span className="flex flex-wrap items-center gap-1.5">
              {tag ? (
                <Badge variant="accent" className="text-[10px]">
                  {tag}
                </Badge>
              ) : (
                <span className="font-medium text-foreground">You</span>
              )}
              {msg.carried_over_from && (
                <Badge variant="accent" data-testid="agy-user-carryover-badge">
                  Carried over{' '}
                  {msg.carried_over_turns
                    ? `${msg.carried_over_turns} ${msg.carried_over_turns === 1 ? 'turn' : 'turns'} `
                    : ''}
                  from {msg.carried_over_from}
                </Badge>
              )}
            </span>
            <span className="font-mono text-[10px] tabular-nums" title={timeTooltip || undefined}>
              {msg.images &&
                msg.images.length > 0 &&
                `${msg.images.length} image${msg.images.length > 1 ? 's' : ''} · `}
              {timeLabel}
            </span>
          </div>
          <div className="agy-text whitespace-pre-wrap break-words text-[length:var(--transcript-font-size)] leading-[var(--transcript-line-height)]">
            {msg.text ? (
              isStructured(msg.text) ? (
                <SimpleMarkdown text={msg.text} onSelectDecision={onSelectDecision} />
              ) : (
                renderInline(msg.text)
              )
            ) : (
              '[image]'
            )}
          </div>
        </div>
      </div>
    )
  }

  const hiddenToolsCount = reconciledTools.length - visibleTools.length
  const hasThinking = Boolean(
    thoughtsText.trim() ||
      msg.thinking_title ||
      msg.thinking_update ||
      (msg.thinking_updates && msg.thinking_updates.length > 0),
  )
  const showThinking = Boolean(thoughtsText.trim() && (noiseMode === 'all' || revealHidden))
  const thinkingHeadline = !showThinking && hasThinking ? resolveThinkingHeadline(msg) : ''
  const hiddenThinking = Boolean(thoughtsText.trim() && !showThinking && !thinkingHeadline)
  const hiddenParts = [
    hiddenThinking ? 'thinking' : '',
    hiddenToolsCount > 0 ? `${hiddenToolsCount} tool call${hiddenToolsCount === 1 ? '' : 's'}` : '',
  ].filter(Boolean)

  const effectiveDiffHandlers = hasDiffs ? diffHandlers : undefined

  // The server-validated widgets of this message, and the prose that is left once their
  // fences are hidden (lib/sessionWidgets.ts). A rejected block is not in `widgets[]`
  // and so stays in the prose as an ordinary code block.
  const shown = useMemo(() => splitSessionWidgets(msg.text, msg.widgets, msg.role), [msg.text, msg.widgets, msg.role])
  // The server validated each widget against the published schema before attaching it; the
  // client renderer (WidgetView) checks shape again before it draws anything.
  const widgets: WidgetV1[] = shown.widgets.map((w) => w.widget) as WidgetV1[]
  const chipMode = widgets.length > 0 && widgetsPresentation === 'chip'
  const inlineWidgets: WidgetV1[] = widgets.length > 0 && !chipMode ? widgets : []
  const body = shown.text

  return (
    <div className="agy-turn flex flex-col gap-2" data-recent={isTailRecent ? 'true' : undefined}>
      {thinkingHeadline && (
        <ThinkingHeadlinePill
          headline={thinkingHeadline}
          tooltip={resolveThinkingTooltip(msg) || thinking}
          live={isActiveTurn && isLastMessage}
          testId="thinking-headline-pill"
          onClick={thoughtsText.trim() ? () => setRevealHidden(true) : undefined}
        />
      )}
      {showThinking && thoughtsText && (
        <Block title="Thinking" meta={thinking}>
          <div className="border-t border-border px-3 py-2 text-muted-foreground">
            <SimpleMarkdown text={thoughtsText} />
          </div>
        </Block>
      )}
      {displayEntries.map((entry) =>
        entry.kind === 'group' ? (
          <ToolGroupRow key={entry.id} entry={entry} diffHandlers={effectiveDiffHandlers} />
        ) : (
          <ToolRow
            key={entry.tool.id}
            tool={entry.tool}
            diffHandlers={effectiveDiffHandlers}
            autoExpandDiff={isRecent}
          />
        ),
      )}
      {hiddenParts.length > 0 && (
        <button
          type="button"
          className="self-start cursor-pointer rounded-sm px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          onClick={() => setRevealHidden(true)}
          title="Reveal filtered steps for this message"
        >
          <span>
            {hiddenParts.join(' + ')} hidden in {AGY_NOISE_LABELS[noiseMode]} mode ·{' '}
            <span className="underline underline-offset-2 text-foreground/80 hover:text-foreground">show</span>
          </span>
        </button>
      )}
      {(body.trim() || inlineWidgets.length > 0 || chipMode) && (
        <article
          className="agy-msg flex items-start gap-2.5"
          data-session-widgets={shown.widgets.length > 0 ? shown.widgets.length : undefined}
        >
          <span
            className="mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-md border border-border bg-card text-[var(--color-accent-ink)]"
            aria-hidden
          >
            {avatar ?? <AgyStar size={12} />}
          </span>
          {/* A selection inside this body is offered Quote-to-Reply (hooks/useTranscriptQuote.ts). */}
          <div className="agy-msg__body min-w-0 flex-1 space-y-1.5" data-quote-surface="">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="font-semibold text-foreground">{label}</span>
              {timeLabel && (
                <span
                  className="font-mono text-[10px] text-muted-foreground tabular-nums"
                  title={timeTooltip || undefined}
                >
                  {timeLabel}
                </span>
              )}
            </div>
            {body.trim() ? (
              isStructured(body) ? (
                <div className="rounded-lg border border-border bg-card px-3.5 py-3">
                  <SimpleMarkdown text={body} onSelectDecision={onSelectDecision} />
                </div>
              ) : (
                <div className="agy-text text-[length:var(--transcript-font-size)] leading-[var(--transcript-line-height)] text-[var(--transcript-ink)]">
                  <SimpleMarkdown text={body} onSelectDecision={onSelectDecision} />
                </div>
              )
            ) : null}
            {chipMode && (
              <button
                type="button"
                data-testid="session-widget-chip"
                data-message-id={msg.id}
                data-widget-count={widgets.length}
                onClick={() => onOpenStageWidgets?.(msg.id)}
                title="Open in Stage"
                className="flex w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md border border-border bg-card px-2 py-1 text-left text-[11px] transition-colors hover:bg-accent"
              >
                <WidgetKindIcon kind={widgets[0]?.kind} className="size-3.5 shrink-0 text-[var(--color-accent-ink)]" />
                <span className="min-w-0 flex-1 truncate font-medium text-foreground">{widgetTitle(widgets[0])}</span>
                {widgets.length > 1 && (
                  <span className="shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground">
                    +{widgets.length - 1}
                  </span>
                )}
                <span className="shrink-0 text-[10px] text-muted-foreground">Open in Stage</span>
              </button>
            )}
            {inlineWidgets.length > 0 && (
              <div className="agy-session-widgets" data-testid="session-inline-widgets">
                <WidgetList widgets={inlineWidgets} onWidgetChoice={onWidgetChoice} />
              </div>
            )}
            {(footnote || timeLabel) && (
              <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-[11px] text-muted-foreground">
                {footnote && <span>{footnote}</span>}
                {timeLabel && (
                  <span className="font-mono text-[10px] tabular-nums" title={timeTooltip || undefined}>
                    {timeLabel}
                  </span>
                )}
              </div>
            )}
          </div>
        </article>
      )}
    </div>
  )
})

export function Chip({
  icon,
  label,
  value,
  children,
}: {
  icon?: ReactNode
  label?: string
  value: string
  children: ReactNode
}) {
  return (
    <span className="relative inline-flex h-6 items-center gap-1 rounded-sm border border-border bg-secondary px-2 text-[11px] text-foreground transition-colors hover:border-input hover:bg-accent">
      {icon}
      {label && <span className="text-muted-foreground">{label}</span>}
      <span className="max-w-28 truncate font-medium">{value}</span>
      <ChevronDown size={11} className="shrink-0 text-muted-foreground" aria-hidden />
      {children}
    </span>
  )
}

export const TranscriptSizeToggle = memo(function TranscriptSizeToggle({
  size,
  onChange,
}: {
  size: TranscriptSize
  onChange: (next: TranscriptSize) => void
}) {
  return (
    <div
      className="inline-flex h-6 items-center rounded-sm border border-border bg-muted p-0.5"
      role="group"
      aria-label="Transcript text size"
      data-testid="transcript-size-toggle"
    >
      {TRANSCRIPT_SIZE_OPTIONS.map((opt) => {
        const active = size === opt.id
        return (
          <button
            key={opt.id}
            type="button"
            className={cn(
              'inline-flex h-full cursor-pointer items-center justify-center rounded-sm px-1.5 font-mono text-[10px] font-medium transition-colors',
              active
                ? 'bg-accent text-accent-foreground'
                : 'text-muted-foreground hover:text-foreground',
            )}
            data-size={opt.id}
            data-testid={`transcript-size-${opt.id}`}
            aria-pressed={active}
            title={opt.title}
            onClick={() => onChange(opt.id)}
          >
            {opt.label}
          </button>
        )
      })}
    </div>
  )
})

export const SessionErrorBanner = memo(function SessionErrorBanner({
  message,
  onDismiss,
}: {
  message: string
  onDismiss: () => void
}) {
  if (!message) return null
  return (
    <div className="agy-error" role="alert" data-testid="session-error-banner">
      <span className="min-w-0 flex-1 break-words">{message}</span>
      <button
        type="button"
        className="agy-error__dismiss"
        onClick={onDismiss}
        aria-label="Dismiss error"
        title="Dismiss error"
      >
        <X size={12} aria-hidden />
      </button>
    </div>
  )
})
