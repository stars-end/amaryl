/**
 * Renderer for session widgets (widget protocol v1, `amaryl-widget` blocks).
 *
 * A widget is a discussion artifact an agent put in its reply: a choice list, a
 * comparison, a table, a diagram, a gallery, a KPI strip, a chart, a diff or a checklist. The server has already validated
 * and parsed it (amaryl/widgets.py) and attached it to the assistant message;
 * the client never parses widget fences itself.
 *
 * Invariant (SPEC.md, session widgets): a widget is never a gate and can never
 * write to Beads. A `choices` widget can compose an ordinary user message to
 * the owning session when the inbox wires `onWidgetChoice`; nothing here calls
 * the gate answer API. Otherwise only local view controls (table sort, gallery
 * lightbox/scrub) are clickable.
 *
 * Every string is rendered as text (React escapes it); diagram SVG is rendered
 * by Mermaid in strict mode and sanitized; gallery images are re-checked here
 * even though the server only admits https URLs. The client repeats the
 * server's shape and size limits defensively so a hostile or malformed payload
 * reaching the browser falls back to inert text instead of rendering.
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { Ban, Check, Circle, Maximize2, Minus, Workflow, X } from 'lucide-react'
import { ImageLightbox, LightboxHint } from '@/components/ImageLightbox'
import { LightboxHost, useLightbox } from '@/components/lightboxContext'
import { loadMermaid, sanitizeMermaidSvg } from '@/components/chat-blocks/mermaidLoader'
import { isSafeImageSrc } from '@/components/chat-blocks/schema'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { cn } from '@/lib/utils'
import type {
  WidgetChartSeries,
  WidgetChartTone,
  WidgetChecklist,
  WidgetChecklistStatus,
  WidgetChartType,
  WidgetChoiceOption,
  WidgetChoices,
  WidgetColumnUnit,
  WidgetDiff,
  WidgetDiffHunk,
  WidgetDiffLanguage,
  WidgetDiffMode,
  WidgetDiffOp,
  WidgetKpiTone,
  WidgetKpiUnit,
  WidgetV1,
} from '../types'

const COLUMN_UNITS: readonly WidgetColumnUnit[] = ['usd', 'percent', 'count', 'duration_ms']
const KPI_UNITS: readonly WidgetKpiUnit[] = COLUMN_UNITS
const KPI_TONES: readonly WidgetKpiTone[] = ['neutral', 'live', 'attn', 'risk']
const CHART_TYPES: readonly WidgetChartType[] = ['bar', 'line']
const CHART_TONES: readonly WidgetChartTone[] = ['accent', 'live', 'attn', 'risk', 'muted']
const MAX_CHART_POINTS = 24
const MAX_CHART_SERIES = 4
const DIFF_MODES: readonly WidgetDiffMode[] = ['unified', 'before_after']
const DIFF_OPS: readonly WidgetDiffOp[] = ['add', 'del', 'ctx']
const DIFF_LANGUAGES: readonly WidgetDiffLanguage[] = ['js', 'python', 'json', 'css', 'shell', 'yaml', 'sql', 'plain']
const MAX_DIFF_HUNKS = 20
const MAX_DIFF_LINES = 200
const MAX_DIFF_LINE_CHARS = 400
const MAX_DIFF_TEXT_CHARS = 4_000
const DIFF_COLLAPSE_THRESHOLD = 20
const CHECKLIST_STATUSES: readonly WidgetChecklistStatus[] = ['done', 'pending', 'blocked', 'failed', 'skipped']
const MAX_CHECKLIST_ITEMS = 30
const MAX_CHECKLIST_LABEL_CHARS = 200
const MAX_CHECKLIST_NOTE_CHARS = 300

const MAX_DIAGRAM_CHARS = 8_000
const MAX_WIDGET_CHARS = 32_000
const MAX_TITLE_CHARS = 120
const MAX_TEXT_CHARS = 500
const MAX_SHORT_CHARS = 120
const MAX_URL_CHARS = 2_000
const MAX_ROWS = 50
const MAX_COLS = 8
const MAX_GALLERY_ITEMS = 12
const MAX_KPI_ITEMS = 6

/** Server-side rules mirrored defensively: hostile payloads reaching the client stay inert. */
type UnknownRecord = Record<string, unknown>

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isText(value: unknown, maxChars = MAX_TEXT_CHARS): value is string {
  return typeof value === 'string' && value.length <= maxChars
}

function isCell(value: unknown): boolean {
  if (value === null || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  return isText(value)
}

function widgetFits(widget: unknown): boolean {
  if (!isRecord(widget)) return false
  if (widget.title !== undefined && !isText(widget.title, MAX_TITLE_CHARS)) return false
  try {
    const json = JSON.stringify(widget)
    return typeof json === 'string' && json.length <= MAX_WIDGET_CHARS
  } catch {
    return false
  }
}

function columnsFit(
  columns: unknown,
  minCols: number,
): columns is Array<{ label: string; align?: 'left' | 'center' | 'right'; unit?: WidgetColumnUnit }> {
  if (!Array.isArray(columns) || columns.length < minCols || columns.length > MAX_COLS) return false
  return columns.every(
    (col) =>
      isRecord(col) &&
      isText(col.label) &&
      (col.align === undefined || col.align === 'left' || col.align === 'center' || col.align === 'right') &&
      (col.unit === undefined || (typeof col.unit === 'string' && (COLUMN_UNITS as readonly string[]).includes(col.unit))),
  )
}

function tableFits(widget: Extract<WidgetV1, { kind: 'table' }>): boolean {
  if (!widgetFits(widget) || !columnsFit(widget.columns, 1)) return false
  if (!Array.isArray(widget.rows) || widget.rows.length < 1 || widget.rows.length > MAX_ROWS) return false
  return widget.rows.every(
    (row) => Array.isArray(row) && row.length === widget.columns.length && row.every(isCell),
  )
}

function compareFits(widget: Extract<WidgetV1, { kind: 'compare' }>): boolean {
  if (!widgetFits(widget) || !columnsFit(widget.columns, 2)) return false
  if (!Array.isArray(widget.rows) || widget.rows.length < 1 || widget.rows.length > MAX_ROWS) return false
  return widget.rows.every((row) => {
    if (Array.isArray(row)) return row.length === widget.columns.length && row.every(isCell)
    if (!isRecord(row)) return false
    return isText(row.label) && isCell(row.left) && isCell(row.right)
  })
}

function galleryFits(widget: Extract<WidgetV1, { kind: 'gallery' }>): boolean {
  if (!widgetFits(widget)) return false
  if (!Array.isArray(widget.items) || widget.items.length < 1 || widget.items.length > MAX_GALLERY_ITEMS) return false
  return widget.items.every(
    (item) =>
      isRecord(item) &&
      typeof item.src === 'string' &&
      item.src.length <= MAX_URL_CHARS &&
      (item.caption === undefined || isText(item.caption)),
  )
}

function diagramFits(widget: Extract<WidgetV1, { kind: 'diagram' }>): boolean {
  if (!widgetFits(widget)) return false
  return typeof widget.source === 'string' && widget.source.length > 0 && widget.source.length <= MAX_DIAGRAM_CHARS
}

const KPI_STRIP_KEYS = new Set(['kind', 'title', 'items'])
const KPI_ITEM_KEYS = new Set(['label', 'value', 'unit', 'delta', 'tone', 'detail'])

function kpiText(value: unknown, maxChars = MAX_SHORT_CHARS): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxChars
}

function onlyKeys(record: UnknownRecord, allowed: Set<string>): boolean {
  return Object.keys(record).every((key) => allowed.has(key))
}

function kpiStripFits(widget: Extract<WidgetV1, { kind: 'kpi_strip' }>): boolean {
  if (!widgetFits(widget)) return false
  if (!onlyKeys(widget as unknown as UnknownRecord, KPI_STRIP_KEYS)) return false
  if (widget.title !== undefined && !kpiText(widget.title, MAX_TITLE_CHARS)) return false
  if (!Array.isArray(widget.items) || widget.items.length < 1 || widget.items.length > MAX_KPI_ITEMS) return false
  return widget.items.every((item) => {
    if (!isRecord(item) || !onlyKeys(item, KPI_ITEM_KEYS)) return false
    if (!kpiText(item.label, MAX_SHORT_CHARS)) return false
    const value = item.value
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) return false
    } else if (!kpiText(value, MAX_TEXT_CHARS)) {
      return false
    }
    if (
      item.unit !== undefined &&
      !(typeof item.unit === 'string' && (KPI_UNITS as readonly string[]).includes(item.unit))
    ) {
      return false
    }
    if (
      item.tone !== undefined &&
      !(typeof item.tone === 'string' && (KPI_TONES as readonly string[]).includes(item.tone))
    ) {
      return false
    }
    if (item.delta !== undefined && !kpiText(item.delta, MAX_SHORT_CHARS)) return false
    if (item.detail !== undefined && !kpiText(item.detail, MAX_SHORT_CHARS)) return false
    return true
  })
}

const CHART_KEYS = new Set(['kind', 'title', 'chart_type', 'unit', 'labels', 'series', 'reference_line'])
const CHART_SERIES_KEYS = new Set(['name', 'values', 'tone'])
const CHART_REFERENCE_KEYS = new Set(['value', 'label'])

function chartFits(widget: Extract<WidgetV1, { kind: 'chart' }>): boolean {
  if (!widgetFits(widget)) return false
  if (!onlyKeys(widget as unknown as UnknownRecord, CHART_KEYS)) return false
  if (widget.title !== undefined && !kpiText(widget.title, MAX_TITLE_CHARS)) return false
  if (!(CHART_TYPES as readonly string[]).includes(widget.chart_type)) return false
  if (widget.unit !== undefined && !(KPI_UNITS as readonly string[]).includes(widget.unit)) return false
  if (!Array.isArray(widget.labels) || widget.labels.length < 2 || widget.labels.length > MAX_CHART_POINTS) {
    return false
  }
  if (!widget.labels.every((label) => kpiText(label, MAX_SHORT_CHARS))) return false
  if (!Array.isArray(widget.series) || widget.series.length < 1 || widget.series.length > MAX_CHART_SERIES) {
    return false
  }
  const pointCount = widget.labels.length
  const seriesOk = widget.series.every((item) => {
    if (!isRecord(item) || !onlyKeys(item, CHART_SERIES_KEYS)) return false
    if (!kpiText(item.name, MAX_SHORT_CHARS)) return false
    if (!Array.isArray(item.values) || item.values.length !== pointCount) return false
    if (!item.values.every((value) => value === null || (typeof value === 'number' && Number.isFinite(value)))) {
      return false
    }
    if (
      item.tone !== undefined &&
      !(typeof item.tone === 'string' && (CHART_TONES as readonly string[]).includes(item.tone))
    ) {
      return false
    }
    return true
  })
  if (!seriesOk) return false
  if (widget.reference_line !== undefined) {
    const ref = widget.reference_line
    if (!isRecord(ref) || !onlyKeys(ref, CHART_REFERENCE_KEYS)) return false
    if (!kpiText(ref.label, MAX_SHORT_CHARS)) return false
    if (typeof ref.value !== 'number' || !Number.isFinite(ref.value)) return false
  }
  return true
}

const DIFF_UNIFIED_KEYS = new Set(['kind', 'title', 'path', 'language', 'mode', 'hunks'])
const DIFF_BEFORE_AFTER_KEYS = new Set(['kind', 'title', 'path', 'language', 'mode', 'before', 'after'])
const DIFF_HUNK_KEYS = new Set(['header', 'lines'])
const DIFF_LINE_KEYS = new Set(['op', 'text'])
// Mirrors the server plain-text rule for labels (title, path, hunk header).
const DIFF_UNSAFE_LABEL_RE = /<\s*\/?\s*[a-zA-Z!?]|&#?\w+;|javascript\s*:|\bdata\s*:/i

function isPlainLabel(value: unknown, maxChars = MAX_SHORT_CHARS): value is string {
  if (!kpiText(value, maxChars)) return false
  if (DIFF_UNSAFE_LABEL_RE.test(value)) return false
  if (/\bscript\b/i.test(value) && /[<>{}()`]/.test(value)) return false
  return true
}

/** Diff line text is rendered literally as text, so markup-looking characters are allowed. */
function isDiffLineText(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_DIFF_LINE_CHARS
}

function isDiffTextBlock(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= MAX_DIFF_TEXT_CHARS
}

function diffFits(widget: Extract<WidgetV1, { kind: 'diff' }>): boolean {
  if (!widgetFits(widget)) return false
  const raw = widget as unknown as UnknownRecord
  if (raw.kind !== 'diff') return false
  if (!DIFF_MODES.includes(raw.mode as WidgetDiffMode)) return false
  if (raw.title !== undefined && !isPlainLabel(raw.title, MAX_TITLE_CHARS)) return false
  if (raw.path !== undefined && !isPlainLabel(raw.path, MAX_SHORT_CHARS)) return false
  if (
    raw.language !== undefined &&
    !(typeof raw.language === 'string' && (DIFF_LANGUAGES as readonly string[]).includes(raw.language))
  ) {
    return false
  }
  if (raw.mode === 'unified') {
    if (!onlyKeys(raw, DIFF_UNIFIED_KEYS)) return false
    if (!Array.isArray(raw.hunks) || raw.hunks.length < 1 || raw.hunks.length > MAX_DIFF_HUNKS) return false
    let totalLines = 0
    for (const hunk of raw.hunks) {
      if (!isRecord(hunk) || !onlyKeys(hunk, DIFF_HUNK_KEYS)) return false
      if (hunk.header !== undefined && !isPlainLabel(hunk.header, MAX_SHORT_CHARS)) return false
      if (!Array.isArray(hunk.lines) || hunk.lines.length < 1) return false
      totalLines += hunk.lines.length
      if (totalLines > MAX_DIFF_LINES) return false
      for (const line of hunk.lines) {
        if (!isRecord(line) || !onlyKeys(line, DIFF_LINE_KEYS)) return false
        if (typeof line.op !== 'string' || !(DIFF_OPS as readonly string[]).includes(line.op)) return false
        if (!isDiffLineText(line.text)) return false
      }
    }
    return true
  }
  if (!onlyKeys(raw, DIFF_BEFORE_AFTER_KEYS)) return false
  return isDiffTextBlock(raw.before) && isDiffTextBlock(raw.after)
}

const CHECKLIST_KEYS = new Set(['kind', 'title', 'items'])
const CHECKLIST_ITEM_KEYS = new Set(['label', 'status', 'note'])

function checklistFits(widget: Extract<WidgetV1, { kind: 'checklist' }>): boolean {
  if (!widgetFits(widget)) return false
  const raw = widget as unknown as UnknownRecord
  if (raw.kind !== 'checklist') return false
  if (!onlyKeys(raw, CHECKLIST_KEYS)) return false
  if (raw.title !== undefined && !isPlainLabel(raw.title, MAX_TITLE_CHARS)) return false
  if (!Array.isArray(raw.items) || raw.items.length < 1 || raw.items.length > MAX_CHECKLIST_ITEMS) return false
  return raw.items.every((item) => {
    if (!isRecord(item) || !onlyKeys(item, CHECKLIST_ITEM_KEYS)) return false
    if (!isPlainLabel(item.label, MAX_CHECKLIST_LABEL_CHARS)) return false
    if (
      typeof item.status !== 'string' ||
      !(CHECKLIST_STATUSES as readonly string[]).includes(item.status)
    ) {
      return false
    }
    if (item.note !== undefined && !isPlainLabel(item.note, MAX_CHECKLIST_NOTE_CHARS)) return false
    return true
  })
}

function WidgetFallback({ kind }: { kind: Exclude<WidgetV1['kind'], 'choices'> }) {
  return (
    <div
      data-testid="widget-fallback"
      data-widget-kind={kind}
      role="note"
      className="rounded-md border border-border bg-muted/60 px-3 py-2.5 text-[12px] text-muted-foreground"
    >
      This widget is too large or malformed to display safely.
    </div>
  )
}

/** Diagram source is plain Mermaid text: no markup, script/data URLs or click/callback bindings. */
const UNSAFE_DIAGRAM_SOURCE_RE = /<\s*\/?\s*[a-zA-Z!?]|&#?\w+;|javascript\s*:|\bdata\s*:|^\s*(?:click|callback)\b/im

function unsafeDiagramSource(source: string): boolean {
  if (source.length > MAX_DIAGRAM_CHARS) return true
  if (UNSAFE_DIAGRAM_SOURCE_RE.test(source)) return true
  return /\bscript\b/i.test(source) && /[<>{}()`]/.test(source)
}

/** Gallery images are https only, as the server enforces; anything else is dropped. */
function isHttpsImage(raw: unknown): raw is string {
  if (!isSafeImageSrc(raw)) return false
  if (typeof raw !== 'string') return false
  const s = raw.trim()
  if (/[\u0000-\u001f\u007f]/.test(s)) return false
  const authority = s.replace(/^https:\/\//i, '').split(/[/?#]/, 1)[0] ?? ''
  if (authority.includes('@') || authority.startsWith('[')) return false
  if (authority.includes(':')) {
    const port = authority.slice(authority.lastIndexOf(':') + 1)
    if (!/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535) return false
  }
  try {
    const parsed = new URL(s)
    if (parsed.protocol !== 'https:') return false
    if (parsed.username || parsed.password) return false
    return true
  } catch {
    return false
  }
}

function alignClass(align?: 'left' | 'center' | 'right'): string {
  if (align === 'right') return 'text-right'
  if (align === 'center') return 'text-center'
  return 'text-left'
}

function cellText(cell: string | number | boolean | null | undefined): string {
  if (cell === null || cell === undefined) return '—'
  return String(cell)
}

function trimmedNumber(value: number): string {
  const rounded = Math.round(value * 100) / 100
  return String(rounded === 0 ? 0 : rounded)
}

function groupedNumber(value: number, maximumFractionDigits = 2): string {
  return new Intl.NumberFormat('en-US', { maximumFractionDigits }).format(value)
}

/** Human-readable milliseconds: `450 ms`, `1.5 s`, `1m 30s`, `1h 15m`. */
export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms)) return String(ms)
  const sign = ms < 0 ? '-' : ''
  const abs = Math.abs(ms)
  if (abs < 1000) return `${sign}${trimmedNumber(abs)} ms`
  if (abs < 60_000) return `${sign}${trimmedNumber(abs / 1000)} s`
  const totalSeconds = Math.round(abs / 1000)
  if (totalSeconds < 3600) {
    const mins = Math.floor(totalSeconds / 60)
    const secs = totalSeconds % 60
    return `${sign}${mins}m${secs ? ` ${secs}s` : ''}`
  }
  const totalMinutes = Math.round(abs / 60_000)
  const hours = Math.floor(totalMinutes / 60)
  const mins = totalMinutes % 60
  return `${sign}${hours}h${mins ? ` ${mins}m` : ''}`
}

/**
 * Display-only typed formatting for a table/compare cell. Only finite numbers are
 * formatted; every other value (including numeric strings) stays raw text, and
 * null/undefined remain the em dash `cellText` has always shown.
 */
export function formatUnitCell(
  cell: string | number | boolean | null | undefined,
  unit?: WidgetColumnUnit,
): { text: string; numeric: boolean } {
  if (unit === undefined || typeof cell !== 'number' || !Number.isFinite(cell)) {
    return { text: cellText(cell), numeric: false }
  }
  switch (unit) {
    case 'usd':
      return {
        text: new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(cell),
        numeric: true,
      }
    case 'percent':
      return { text: `${groupedNumber(cell)}%`, numeric: true }
    case 'count':
      return { text: groupedNumber(cell), numeric: true }
    case 'duration_ms':
      return { text: formatDurationMs(cell), numeric: true }
  }
}

/** Mermaid diagram, lazy-loaded, strict, sanitized; falls back to its source. */
export function WidgetDiagram({ source }: { source: string }) {
  const openLightbox = useLightbox()
  const rawId = useId()
  const renderId = `amaryl-widget-mmd-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`
  const [svg, setSvg] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const blocked = unsafeDiagramSource(source)

  useEffect(() => {
    if (blocked) return
    let cancelled = false
    setFailed(false)
    setSvg(null)
    void loadMermaid()
      .then((mermaid) => mermaid.render(renderId, source))
      .then((res) => sanitizeMermaidSvg(res.svg))
      .then((clean) => {
        if (cancelled) return
        if (clean) setSvg(clean)
        else setFailed(true)
      })
      .catch(() => {
        if (!cancelled) setFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [source, renderId, blocked])

  if (failed || blocked) {
    return (
      <pre
        data-testid="widget-diagram-fallback"
        className="m-0 max-w-full overflow-x-auto whitespace-pre-wrap break-words rounded-md border border-border bg-muted/60 p-3 font-mono text-[12px] leading-relaxed text-foreground"
      >
        <code>{source}</code>
      </pre>
    )
  }
  return svg ? (
    <button
      type="button"
      data-testid="widget-diagram-open"
      aria-label="Open diagram in lightbox"
      onClick={() => openLightbox({ svg, alt: 'Briefing diagram', title: 'Diagram', caption: 'Diagram' })}
      className="group relative block w-full min-w-0 max-w-full cursor-pointer overflow-x-auto rounded-md border border-border bg-card p-3 text-left hover:border-input focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring [&_svg]:mx-auto [&_svg]:h-auto [&_svg]:max-w-full"
    >
      <span data-testid="widget-diagram-svg" className="block" dangerouslySetInnerHTML={{ __html: svg }} />
      <LightboxHint label="Open diagram in lightbox" />
    </button>
  ) : (
    <div className="flex h-20 items-center justify-center rounded-md border border-border bg-card text-xs text-muted-foreground">
      Rendering diagram…
    </div>
  )
}

function WidgetTitle({ title, kind }: { title?: string; kind: WidgetV1['kind'] }) {
  if (title) {
    return <h3 className="m-0 text-[14px] leading-5 font-semibold tracking-tight text-foreground">{title}</h3>
  }
  const label =
    kind === 'compare'
      ? 'Comparison'
      : kind === 'table'
        ? 'Table'
        : kind === 'diagram'
          ? 'Diagram'
          : kind === 'gallery'
            ? 'Gallery'
            : kind === 'kpi_strip'
              ? 'KPI strip'
              : kind === 'chart'
                ? 'Chart'
                : kind === 'diff'
                  ? 'Diff'
                  : kind === 'checklist'
                    ? 'Checklist'
                    : 'Choices'
  return <h3 className="m-0 text-[14px] leading-5 font-semibold tracking-tight text-foreground">{label}</h3>
}

/** What a pick (and optional note) sends to the owning session's callback. */
export interface WidgetChoiceSelection {
  widget: WidgetChoices
  option: WidgetChoiceOption
  note: string
}

export type WidgetChoiceHandler = (selection: WidgetChoiceSelection) => void | Promise<void>

/** The ordinary user message composed from a pick: `<label>` or `<label>: <note>`. */
export function composeWidgetChoiceMessage(option: WidgetChoiceOption, note = ''): string {
  const label = option.label.trim()
  const cleanNote = note.trim()
  return cleanNote ? `${label}: ${cleanNote}` : label
}

function widgetChoiceSignature(widget: WidgetChoices): string {
  return [
    widget.title ?? '',
    widget.prompt,
    ...widget.options.map((option) => `${option.label}\u0000${option.detail ?? ''}`),
  ].join('\u0001')
}

function ChoicesWidget({
  widget,
  onWidgetChoice,
}: {
  widget: WidgetChoices
  onWidgetChoice?: WidgetChoiceHandler
}) {
  const noteId = useId()
  const [note, setNote] = useState('')
  const [answered, setAnswered] = useState<WidgetChoiceSelection | null>(null)
  const [error, setError] = useState('')
  const [sending, setSending] = useState(false)
  const answeredRef = useRef(false)
  const runRef = useRef(0)
  const signature = widgetChoiceSignature(widget)

  // A different widget in the same slot starts fresh; an unchanged one (the same
  // message re-read on a poll) keeps its answered state.
  useEffect(() => {
    runRef.current += 1
    answeredRef.current = false
    setAnswered(null)
    setError('')
    setSending(false)
    setNote('')
  }, [signature])

  const fail = (e: unknown) => {
    answeredRef.current = false
    setAnswered(null)
    setSending(false)
    setError(e instanceof Error && e.message.trim() ? e.message : 'Could not send your choice.')
  }

  const pickChoice = (option: WidgetChoiceOption) => {
    if (!onWidgetChoice || answeredRef.current) return
    const selection: WidgetChoiceSelection = { widget, option, note: note.trim() }
    answeredRef.current = true
    const runId = ++runRef.current
    setError('')
    setAnswered(selection)
    setSending(true)
    let result: void | Promise<void>
    try {
      result = onWidgetChoice(selection)
    } catch (e) {
      if (runRef.current === runId) fail(e)
      return
    }
    void Promise.resolve(result).then(
      () => {
        if (runRef.current === runId) setSending(false)
      },
      (e: unknown) => {
        if (runRef.current === runId) fail(e)
      },
    )
  }

  // The first reply stays sent; this only re-opens the choices for a follow-up. The
  // note qualified the reply that went out, so it never carries over to the next pick.
  const replyAgain = () => {
    if (!answeredRef.current) return
    runRef.current += 1
    answeredRef.current = false
    setAnswered(null)
    setSending(false)
    setError('')
    setNote('')
  }

  const interactive = Boolean(onWidgetChoice)
  const options = widget.options.map((option, i) => (
    <li
      key={`${option.label}-${i}`}
      data-testid="widget-choice"
      className={cn(
        'flex min-w-0 items-start gap-2.5 rounded-md text-[13px] leading-5 text-foreground',
        !interactive && 'px-2.5 py-2',
      )}
    >
      {interactive ? (
        <button
          type="button"
          data-testid="widget-choice-option"
          data-choice-index={i}
          onClick={() => pickChoice(option)}
          className="flex w-full cursor-pointer items-start gap-2.5 rounded-md border-0 bg-transparent px-2.5 py-2 text-left font-[inherit] text-[inherit] text-foreground transition-colors hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          <span className="mt-[7px] size-2 shrink-0 rounded-full border border-muted-foreground/60 bg-transparent" aria-hidden />
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="min-w-0 break-words">{option.label}</span>
            {option.detail && <span className="min-w-0 break-words text-[11.5px] leading-4 text-muted-foreground">{option.detail}</span>}
          </span>
        </button>
      ) : (
        <>
          <span className="mt-[7px] size-2 shrink-0 rounded-full border border-muted-foreground/60 bg-transparent" aria-hidden />
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="min-w-0 break-words">{option.label}</span>
            {option.detail && <span className="min-w-0 break-words text-[11.5px] leading-4 text-muted-foreground">{option.detail}</span>}
          </span>
        </>
      )}
    </li>
  ))

  return (
    <div
      data-testid="widget-choices"
      data-widget-kind="choices"
      data-answered={answered ? 'true' : undefined}
      className="flex min-w-0 flex-col gap-2"
    >
      <WidgetTitle title={widget.title} kind="choices" />
      <p className="m-0 text-[12.5px] leading-5 text-muted-foreground">{widget.prompt}</p>
      {answered ? (
        <div
          data-testid="widget-choice-answered"
          data-pending={sending ? 'true' : undefined}
          className="flex min-w-0 flex-wrap items-start gap-2 rounded-lg border border-border bg-card px-3 py-2.5 text-[13px] leading-5"
        >
          <span className="mt-1.5 size-2 shrink-0 rounded-full bg-[var(--color-live)]" aria-hidden />
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="text-[11.5px] text-muted-foreground">{sending ? 'Sending…' : 'You answered'}</span>
            <span className="min-w-0 break-words text-foreground">{answered.option.label}</span>
            {answered.note && (
              <span className="min-w-0 break-words text-[11.5px] leading-4 text-muted-foreground">{answered.note}</span>
            )}
          </span>
          <button
            type="button"
            data-testid="widget-choice-reply"
            title="Your reply was sent. Pick again to send a follow-up message."
            onClick={replyAgain}
            className="shrink-0 cursor-pointer rounded-md border border-input bg-transparent px-2 py-1 text-[11.5px] font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            Reply again
          </button>
        </div>
      ) : (
        <>
          <ul
            className="m-0 list-none rounded-lg border border-border bg-card p-1.5 focus-visible:outline-none"
            data-testid="widget-choice-list"
          >
            {options}
          </ul>
          {interactive && (
            <div className="flex min-w-0 flex-col gap-1">
              <label htmlFor={noteId} className="sr-only">
                Add a note (optional)
              </label>
              <textarea
                id={noteId}
                data-testid="widget-choice-note"
                rows={2}
                defaultValue={note}
                onInput={(e) => setNote(e.currentTarget.value)}
                placeholder="Add a note (optional)"
                className="min-h-14 w-full resize-y rounded-md border border-input bg-muted px-2.5 py-1.5 text-[13px] leading-relaxed text-foreground transition-colors placeholder:text-muted-foreground selection:bg-primary selection:text-primary-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              />
            </div>
          )}
          {error && (
            <p
              role="alert"
              data-testid="widget-choice-error"
              className="m-0 rounded-md border border-[var(--risk-border)] bg-[var(--risk-bg)] px-2.5 py-1.5 text-[12px] text-destructive"
            >
              {error}
            </p>
          )}
        </>
      )}
    </div>
  )
}

type CompareObjectRow = {
  label: string
  left: string | number | boolean | null
  right: string | number | boolean | null
}
type CompareCell = string | number | boolean | null

function compareCellText(cell: CompareCell | undefined): string {
  return cellText(cell)
}

function CompareWidget({ widget }: { widget: Extract<WidgetV1, { kind: 'compare' }> }) {
  const highlight = Boolean(widget.highlight_diff)
  const hasObjectRows = widget.rows.some((row) => !Array.isArray(row))
  const columns = widget.columns
  return (
    <div
      data-testid="widget-compare"
      data-widget-kind="compare"
      data-diff={highlight ? 'true' : undefined}
      className="flex min-w-0 flex-col gap-2"
    >
      <WidgetTitle title={widget.title} kind="compare" />
      <div className="min-w-0 overflow-x-auto rounded-lg border border-border bg-card">
        <Table className="text-[12.5px]">
          <TableHeader>
            <TableRow className="bg-muted/50 hover:bg-muted/50">
              {hasObjectRows && <TableHead className="pl-3.5 text-[11.5px]">Metric</TableHead>}
              {columns.map((col, i) => (
                <TableHead
                  key={`${col.label}-${i}`}
                  className={cn(
                    'text-[11.5px]',
                    alignClass(col.align),
                    !hasObjectRows && i === 0 && 'pl-3.5',
                    i === columns.length - 1 && 'pr-3.5',
                  )}
                >
                  {col.label}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {widget.rows.map((row, i) => {
              if (Array.isArray(row)) {
                const baseline = compareCellText(row[0])
                return (
                  <TableRow key={`row-${i}`}>
                    {hasObjectRows && <TableCell className="py-2 pl-3.5 text-muted-foreground">—</TableCell>}
                    {columns.map((col, j) => {
                      const cell = row[j]
                      const differs = highlight && j > 0 && compareCellText(cell) !== baseline
                      const formatted = formatUnitCell(cell, col.unit)
                      return (
                        <TableCell
                          key={j}
                          data-diff-cell={differs ? 'true' : undefined}
                          data-unit={col.unit}
                          className={cn(
                            'py-2 text-muted-foreground',
                            alignClass(col.align),
                            formatted.numeric && 'tabular-nums',
                            j === 0 && 'font-medium text-foreground',
                            j === 0 && !hasObjectRows && 'pl-3.5',
                            j === columns.length - 1 && 'pr-3.5',
                            differs && 'bg-muted font-medium text-foreground',
                          )}
                        >
                          {formatted.text}
                        </TableCell>
                      )
                    })}
                  </TableRow>
                )
              }
              const objectRow = row as CompareObjectRow
              const differs = highlight && compareCellText(objectRow.left) !== compareCellText(objectRow.right)
              const left = formatUnitCell(objectRow.left, columns[0]?.unit)
              const right = formatUnitCell(objectRow.right, columns[1]?.unit)
              return (
                <TableRow key={`${objectRow.label}-${i}`}>
                  <TableCell className="py-2 pl-3.5 font-medium text-foreground">{objectRow.label}</TableCell>
                  <TableCell
                    data-diff-cell={differs ? 'true' : undefined}
                    data-unit={columns[0]?.unit}
                    className={cn(
                      'py-2 text-muted-foreground',
                      left.numeric && 'tabular-nums',
                      differs && 'bg-muted font-medium text-foreground',
                    )}
                  >
                    {left.text}
                  </TableCell>
                  <TableCell
                    data-diff-cell={differs ? 'true' : undefined}
                    data-unit={columns[1]?.unit}
                    className={cn(
                      'py-2 pr-3.5 text-muted-foreground',
                      right.numeric && 'tabular-nums',
                      differs && 'bg-muted font-medium text-foreground',
                    )}
                  >
                    {right.text}
                  </TableCell>
                </TableRow>
              )
            })}
          </TableBody>
        </Table>
      </div>
    </div>
  )
}

function sortKey(value: string | number | boolean | null | undefined): [number, string | number] {
  if (value === null || value === undefined) return [2, '']
  if (typeof value === 'number') return [0, value]
  return [1, typeof value === 'boolean' ? (value ? 'true' : 'false') : value]
}

function TableWidget({ widget }: { widget: Extract<WidgetV1, { kind: 'table' }> }) {
  // Session widgets carry no sortable flag and are always sortable; a decision artifact may opt out.
  const sortable = widget.sortable !== false
  const [sortCol, setSortCol] = useState<number | null>(null)
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc')
  const rows = useMemo(() => {
    if (!sortable || sortCol === null) return widget.rows
    const dir = sortDir === 'asc' ? 1 : -1
    return [...widget.rows].sort((a, b) => {
      const [ka, va] = sortKey(a[sortCol])
      const [kb, vb] = sortKey(b[sortCol])
      if (ka !== kb) return (ka - kb) * dir
      if (typeof va === 'number' && typeof vb === 'number') return (va - vb) * dir
      return String(va).localeCompare(String(vb)) * dir
    })
  }, [sortable, sortCol, sortDir, widget.rows])
  const toggleSort = (col: number) => {
    if (!sortable) return
    if (sortCol === col) {
      setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'))
    } else {
      setSortCol(col)
      setSortDir('asc')
    }
  }
  return (
    <div data-testid="widget-table" data-widget-kind="table" className="flex min-w-0 flex-col gap-2">
      <WidgetTitle title={widget.title} kind="table" />
      <div
        data-testid="widget-table-scroll"
        className="min-w-0 max-h-80 overflow-auto rounded-lg border border-border bg-card"
      >
        <Table className="text-[12.5px]">
          <TableHeader>
            <TableRow className="bg-muted/50 hover:bg-muted/50">
              {widget.columns.map((col, i) => (
                <TableHead key={`${col.label}-${i}`} className={cn('text-[11.5px]', alignClass(col.align), i === 0 && 'pl-3.5')}>
                  {sortable ? (
                    <button
                      type="button"
                      data-testid="widget-table-sort"
                      data-sort-col={i}
                      aria-label={`Sort by ${col.label}`}
                      onClick={() => toggleSort(i)}
                      className="inline-flex cursor-pointer items-center gap-1 border-0 bg-transparent p-0 font-[inherit] text-[inherit] text-muted-foreground hover:text-foreground"
                    >
                      <span>{col.label}</span>
                      <span aria-hidden className="text-[9px]">
                        {sortCol === i ? (sortDir === 'asc' ? '▲' : '▼') : '↕'}
                      </span>
                    </button>
                  ) : (
                    col.label
                  )}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row, i) => (
              <TableRow key={i}>
                {row.map((cell, j) => {
                  const formatted = formatUnitCell(cell, widget.columns[j]?.unit)
                  return (
                    <TableCell
                      key={j}
                      data-unit={widget.columns[j]?.unit}
                      className={cn(
                        'py-2 align-top text-foreground',
                        alignClass(widget.columns[j]?.align),
                        formatted.numeric && 'tabular-nums',
                        j === 0 && 'pl-3.5 font-medium',
                      )}
                    >
                      {formatted.text}
                    </TableCell>
                  )
                })}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </div>
  )
}

function GalleryWidget({ widget }: { widget: Extract<WidgetV1, { kind: 'gallery' }> }) {
  const items = widget.items.filter((item) => isHttpsImage(item.src))
  const hasBefore = items.some((item) => item.role === 'before')
  const hasAfter = items.some((item) => item.role === 'after')
  const scrub = Boolean(widget.compare_slider) && hasBefore && hasAfter
  const [role, setRole] = useState<'before' | 'after'>('before')
  const [lightbox, setLightbox] = useState<{ src: string; caption?: string } | null>(null)
  const active = scrub
    ? items.filter((item) => item.role === role)
    : items
  const shown = scrub && active.length === 0 ? items.filter((item) => item.role === (role === 'before' ? 'after' : 'before')) : active
  const renderItem = (item: { src: string; caption?: string }, i: number) => (
    <li key={`${item.src}-${i}`} className="flex min-w-0 flex-col gap-1" data-testid="widget-gallery-item">
      <button
        type="button"
        data-testid="widget-gallery-open"
        aria-label={`Open image${item.caption ? `: ${item.caption}` : ''}`}
        onClick={() => setLightbox({ src: item.src, caption: item.caption })}
        className="group relative block w-full cursor-pointer overflow-hidden rounded-md border border-border bg-muted p-0 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <img
          src={item.src}
          alt={item.caption || ''}
          loading="lazy"
          referrerPolicy="no-referrer"
          className="block aspect-video w-full object-cover"
        />
        <span
          aria-hidden
          className="absolute top-1.5 right-1.5 inline-flex size-6 items-center justify-center rounded-md border border-border/60 bg-background/85 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"
        >
          <Maximize2 className="size-3.5" />
        </span>
      </button>
      {item.caption && <span className="min-w-0 break-words text-[11.5px] leading-4 text-muted-foreground">{item.caption}</span>}
    </li>
  )
  return (
    <div data-testid="widget-gallery" data-widget-kind="gallery" className="flex min-w-0 flex-col gap-2">
      <WidgetTitle title={widget.title} kind="gallery" />
      {scrub && (
        <div
          data-testid="decision-gallery-scrub"
          role="group"
          aria-label="Before and after images"
          className="inline-flex w-fit items-center gap-1 rounded-md border border-border bg-muted/40 p-0.5"
        >
          {(['before', 'after'] as const).map((option) => (
            <button
              key={option}
              type="button"
              data-testid={`decision-gallery-scrub-${option}`}
              aria-pressed={role === option}
              onClick={() => setRole(option)}
              className={cn(
                'cursor-pointer rounded px-2.5 py-1 text-[11.5px] font-medium capitalize',
                role === option ? 'bg-card text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground',
              )}
            >
              {option}
            </button>
          ))}
        </div>
      )}
      {items.length === 0 ? (
        <p className="m-0 text-[12px] text-muted-foreground">No displayable images.</p>
      ) : scrub ? (
        <ul className="m-0 grid list-none grid-cols-1 gap-2 p-0">{shown.map(renderItem)}</ul>
      ) : (
        <ul className="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-2 p-0">
          {items.map(renderItem)}
        </ul>
      )}
      <ImageLightbox
        open={
          lightbox
            ? {
                src: lightbox.src,
                alt: lightbox.caption || 'Gallery image',
                title: lightbox.caption || 'Gallery image',
                caption: lightbox.caption,
              }
            : null
        }
        onClose={() => setLightbox(null)}
        testId="widget-gallery-lightbox"
        closeLabel="Close image"
        fallback="gallery-lightbox"
      />
    </div>
  )
}

function DiagramWidget({ widget }: { widget: Extract<WidgetV1, { kind: 'diagram' }> }) {
  return (
    <div data-testid="widget-diagram" data-widget-kind="diagram" className="flex min-w-0 flex-col gap-2">
      <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        <Workflow className="size-3.5" aria-hidden />
        <WidgetTitle title={widget.title} kind="diagram" />
      </div>
      <WidgetDiagram source={widget.source} />
    </div>
  )
}

function kpiToneClass(tone: WidgetKpiTone): string {
  switch (tone) {
    case 'live':
      return 'border-[var(--live-bg)] bg-[var(--live-bg)] text-[var(--color-live)]'
    case 'attn':
      return 'border-[var(--attn-border)] bg-[var(--attn-bg)] text-[var(--color-attn)]'
    case 'risk':
      return 'border-[var(--risk-border)] bg-[var(--risk-bg)] text-[var(--color-risk)]'
    default:
      return 'border-border bg-muted/60 text-muted-foreground'
  }
}

function KpiStripWidget({ widget }: { widget: Extract<WidgetV1, { kind: 'kpi_strip' }> }) {
  return (
    <div
      data-testid="widget-kpi-strip"
      data-widget-kind="kpi_strip"
      className="@container flex min-w-0 flex-col gap-2"
    >
      <WidgetTitle title={widget.title} kind="kpi_strip" />
      <div
        data-testid="kpi-strip-grid"
        className="grid min-w-0 grid-cols-2 gap-2 @[380px]:grid-cols-3 @[760px]:grid-cols-4"
      >
        {widget.items.map((item, i) => {
          const tone = item.tone ?? 'neutral'
          const formatted = formatUnitCell(item.value, item.unit)
          const numeric = formatted.numeric || (typeof item.value === 'number' && Number.isFinite(item.value))
          return (
            <div
              key={`${item.label}-${i}`}
              data-testid="kpi-strip-item"
              data-tone={tone}
              data-unit={item.unit}
              className="flex min-w-0 flex-col gap-1 rounded-md border border-border bg-muted/40 px-2.5 py-2"
            >
              <span
                data-testid="kpi-strip-label"
                className="min-w-0 break-words text-[10.5px] leading-4 font-medium tracking-wide text-muted-foreground uppercase"
              >
                {item.label}
              </span>
              <span
                data-testid="kpi-strip-value"
                className={cn(
                  'min-w-0 break-words font-mono text-[15px] leading-5 font-semibold text-foreground',
                  numeric && 'tabular-nums',
                )}
              >
                {formatted.text}
              </span>
              {item.delta ? (
                <span
                  data-testid="kpi-strip-delta"
                  className={cn(
                    'inline-block max-w-full self-start whitespace-normal break-words rounded border px-1.5 py-0.5 text-[10.5px] leading-4 font-medium',
                    kpiToneClass(tone),
                  )}
                >
                  {item.delta}
                </span>
              ) : null}
              {item.detail ? (
                <span
                  data-testid="kpi-strip-detail"
                  className="min-w-0 break-words text-[10.5px] leading-4 text-muted-foreground"
                >
                  {item.detail}
                </span>
              ) : null}
            </div>
          )
        })}
      </div>
    </div>
  )
}

function chartToneClass(tone: WidgetChartTone): string {
  switch (tone) {
    case 'live':
      return 'border-[var(--color-live)]/30 bg-[var(--live-bg)] text-[var(--color-live)]'
    case 'attn':
      return 'border-[var(--attn-border)] bg-[var(--attn-bg)] text-[var(--color-attn)]'
    case 'risk':
      return 'border-[var(--risk-border)] bg-[var(--risk-bg)] text-destructive'
    case 'accent':
      return 'border-[var(--accent-ink-line)] bg-[var(--accent-ink-bg)] text-[var(--color-accent-ink)]'
    default:
      return 'border-border bg-muted/60 text-muted-foreground'
  }
}

function chartToneStroke(tone: WidgetChartTone): string {
  switch (tone) {
    case 'live':
      return 'var(--color-live)'
    case 'attn':
      return 'var(--color-attn)'
    case 'risk':
      return 'var(--color-risk)'
    case 'accent':
      return 'var(--color-accent-ink)'
    default:
      return 'var(--muted-foreground)'
  }
}

function truncateChartLabel(label: string, maxChars: number): string {
  return label.length > maxChars ? `${label.slice(0, Math.max(1, maxChars - 1))}…` : label
}

const CHART_WIDTH = 340
const CHART_HEIGHT = 190
const CHART_LEFT = 54
const CHART_RIGHT = 332
const CHART_TOP = 14
const CHART_BOTTOM = 138
const CHART_MAX_AXIS_LABELS = 4

function ChartWidget({ widget }: { widget: Extract<WidgetV1, { kind: 'chart' }> }) {
  const n = widget.labels.length
  const unit = widget.unit
  const plotWidth = CHART_RIGHT - CHART_LEFT
  const plotHeight = CHART_BOTTOM - CHART_TOP
  const dataValues: number[] = []
  for (const series of widget.series) {
    for (const value of series.values) {
      if (value !== null && Number.isFinite(value)) dataValues.push(value)
    }
  }
  const dataMin = dataValues.length ? Math.min(...dataValues) : 0
  const dataMax = dataValues.length ? Math.max(...dataValues) : 0
  const scaleValues = [...dataValues]
  if (widget.reference_line) scaleValues.push(widget.reference_line.value)
  let lo: number
  let hi: number
  if (widget.chart_type === 'bar') {
    lo = scaleValues.length ? Math.min(0, ...scaleValues) : 0
    hi = scaleValues.length ? Math.max(0, ...scaleValues) : 1
    if (lo === hi) hi = lo + 1
  } else if (scaleValues.length) {
    lo = Math.min(...scaleValues)
    hi = Math.max(...scaleValues)
    if (lo === hi) {
      const pad = Math.abs(lo) > 0 ? Math.abs(lo) * 0.1 : 1
      lo -= pad
      hi += pad
    } else {
      const pad = (hi - lo) * 0.1
      lo -= pad
      hi += pad
    }
  } else {
    lo = 0
    hi = 1
  }
  const yAt = (value: number) => CHART_TOP + ((hi - value) / (hi - lo)) * plotHeight
  const xAt = (index: number) => CHART_LEFT + (plotWidth / n) * (index + 0.5)
  const ticks = Array.from({ length: 5 }, (_, i) => lo + ((hi - lo) * i) / 4)
  const seriesTone = (series: WidgetChartSeries): WidgetChartTone => series.tone ?? 'accent'

  // Thin x labels with a fixed stride so neighbours stay at least ~70 viewBox
  // units apart, then rotate longer labels: at 390x844 the axis never collides.
  const labelStep = Math.max(1, Math.ceil(n / CHART_MAX_AXIS_LABELS))
  const visibleLabelIndexes: number[] = []
  for (let i = 0; i < n; i += labelStep) visibleLabelIndexes.push(i)
  const rotateLabels = visibleLabelIndexes.some((i) => widget.labels[i].length > 5)
  const labelY = CHART_BOTTOM + 12
  const rangeText = dataValues.length
    ? `${formatUnitCell(dataMin, unit).text} to ${formatUnitCell(dataMax, unit).text}`
    : 'no values'
  const referenceText = widget.reference_line
    ? `. Reference line ${widget.reference_line.label} at ${formatUnitCell(widget.reference_line.value, unit).text}`
    : ''
  const ariaLabel =
    `${widget.chart_type === 'bar' ? 'Bar' : 'Line'} chart${widget.title ? `: ${widget.title}` : ''}. ` +
    `Series: ${widget.series.map((s) => s.name).join(', ')}. Range: ${rangeText}${referenceText}.`
  const barGroupWidth = plotWidth / n
  const barSlotWidth = (barGroupWidth * 0.72) / widget.series.length
  const barBaseY = yAt(0)
  const refY = widget.reference_line ? yAt(widget.reference_line.value) : null

  return (
    <div
      data-testid="widget-chart"
      data-widget-kind="chart"
      data-chart-type={widget.chart_type}
      data-unit={widget.unit}
      className="@container flex min-w-0 flex-col gap-2"
    >
      <WidgetTitle title={widget.title} kind="chart" />
      {widget.series.length > 1 ? (
        <ul data-testid="chart-legend" className="m-0 flex list-none flex-wrap gap-1.5 p-0">
          {widget.series.map((series, i) => {
            const tone = seriesTone(series)
            return (
              <li
                key={`${series.name}-${i}`}
                data-testid="chart-legend-item"
                data-tone={tone}
                className={cn(
                  'inline-flex max-w-full items-center gap-1.5 rounded-sm border px-1.5 py-0.5 text-[11px] leading-4 font-medium',
                  chartToneClass(tone),
                )}
              >
                <span
                  aria-hidden
                  className="inline-block size-2 shrink-0 rounded-full"
                  style={{ background: chartToneStroke(tone) }}
                />
                <span className="min-w-0 break-words">{series.name}</span>
              </li>
            )
          })}
        </ul>
      ) : null}
      <div className="min-w-0 w-full max-w-[560px]">
        <svg
          role="img"
          aria-label={ariaLabel}
          data-testid="chart-svg"
          viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
          preserveAspectRatio="xMidYMid meet"
          className="block h-auto w-full max-w-full"
        >
          {ticks.map((tick, i) => {
            const y = yAt(tick)
            return (
              <g key={`y-${i}`}>
                <line x1={CHART_LEFT} x2={CHART_RIGHT} y1={y} y2={y} stroke="var(--border)" strokeWidth={0.75} />
                <text
                  data-testid="chart-y-tick"
                  x={CHART_LEFT - 5}
                  y={y + 3}
                  textAnchor="end"
                  fontSize={9.5}
                  fill="var(--muted-foreground)"
                  className="tabular-nums"
                >
                  {formatUnitCell(Math.round(tick * 100) / 100, unit).text}
                </text>
              </g>
            )
          })}
          <line
            x1={CHART_LEFT}
            x2={CHART_RIGHT}
            y1={CHART_BOTTOM}
            y2={CHART_BOTTOM}
            stroke="var(--border)"
            strokeWidth={0.75}
          />
          {widget.chart_type === 'bar'
            ? widget.series.map((series, si) => {
                const tone = seriesTone(series)
                const color = chartToneStroke(tone)
                return (
                  <g key={`bars-${series.name}-${si}`} data-tone={tone}>
                    {series.values.map((value, i) => {
                      if (value === null) return null
                      const x =
                        CHART_LEFT + barGroupWidth * i + barGroupWidth * 0.14 + barSlotWidth * si
                      const y = yAt(value)
                      const top = Math.min(y, barBaseY)
                      const height = Math.max(1, Math.abs(barBaseY - y))
                      return (
                        <rect
                          key={`bar-${si}-${i}`}
                          data-testid="chart-bar"
                          data-tone={tone}
                          x={x}
                          y={top}
                          width={Math.max(1, barSlotWidth - 1)}
                          height={height}
                          rx={1.5}
                          fill={color}
                        />
                      )
                    })}
                  </g>
                )
              })
            : widget.series.map((series, si) => {
                const tone = seriesTone(series)
                const color = chartToneStroke(tone)
                const commands: string[] = []
                let penDown = false
                series.values.forEach((value, i) => {
                  if (value === null) {
                    penDown = false
                    return
                  }
                  const x = xAt(i)
                  const y = yAt(value)
                  commands.push(`${penDown ? 'L' : 'M'}${x.toFixed(2)} ${y.toFixed(2)}`)
                  penDown = true
                })
                return (
                  <g key={`line-${series.name}-${si}`} data-tone={tone}>
                    <path
                      data-testid="chart-line"
                      data-tone={tone}
                      d={commands.join(' ')}
                      fill="none"
                      stroke={color}
                      strokeWidth={2}
                      strokeLinejoin="round"
                      strokeLinecap="round"
                    />
                    {series.values.map((value, i) => {
                      if (value === null) return null
                      return (
                        <circle
                          key={`point-${si}-${i}`}
                          data-testid="chart-line-point"
                          data-tone={tone}
                          cx={xAt(i)}
                          cy={yAt(value)}
                          r={2.5}
                          fill={color}
                        />
                      )
                    })}
                  </g>
                )
              })}
          {refY !== null && widget.reference_line ? (
            <g data-testid="chart-reference">
              <line
                data-testid="chart-reference-line"
                x1={CHART_LEFT}
                x2={CHART_RIGHT}
                y1={refY}
                y2={refY}
                stroke="var(--muted-foreground)"
                strokeWidth={1}
                strokeDasharray="4 3"
              />
              <text
                data-testid="chart-reference-label"
                x={CHART_RIGHT - 2}
                y={refY - 3}
                textAnchor="end"
                fontSize={9.5}
                fill="var(--muted-foreground)"
                paintOrder="stroke"
                stroke="var(--card)"
                strokeWidth={3}
                strokeLinejoin="round"
              >
                {truncateChartLabel(widget.reference_line.label, 20)}
              </text>
            </g>
          ) : null}
          {visibleLabelIndexes.map((i) => {
              const label = widget.labels[i]
              const x = xAt(i)
              return (
                <text
                  key={`x-${i}`}
                  data-testid="chart-axis-label"
                  data-label={label}
                  x={x}
                  y={labelY}
                  textAnchor={rotateLabels ? 'end' : 'middle'}
                  transform={rotateLabels ? `rotate(-35 ${x} ${labelY})` : undefined}
                  fontSize={9.5}
                  fill="var(--muted-foreground)"
                >
                  {truncateChartLabel(label, rotateLabels ? 10 : 14)}
                </text>
              )
            })}
        </svg>
      </div>
      <div className="sr-only" data-testid="chart-data-table">
        <table>
          <caption>{widget.title ?? (widget.chart_type === 'bar' ? 'Bar chart' : 'Line chart')}</caption>
          <thead>
            <tr>
              <th scope="col">Label</th>
              {widget.series.map((series, i) => (
                <th scope="col" key={`head-${series.name}-${i}`}>
                  {series.name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {widget.labels.map((label, rowIndex) => (
              <tr key={`row-${label}-${rowIndex}`}>
                <th scope="row">{label}</th>
                {widget.series.map((series, si) => {
                  const formatted = formatUnitCell(series.values[rowIndex] ?? null, unit)
                  return (
                    <td
                      key={`cell-${si}`}
                      data-testid="chart-data-value"
                      className={cn(formatted.numeric && 'tabular-nums')}
                    >
                      {formatted.text}
                    </td>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

interface NumberedDiffLine {
  op: WidgetDiffOp
  text: string
  oldNo: number | null
  newNo: number | null
}

interface NumberedDiffHunk {
  header?: string
  lines: NumberedDiffLine[]
}

function hunkStarts(header?: string): { oldStart: number; newStart: number } {
  if (header) {
    const match = /^@@\s*-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s*@@/.exec(header)
    if (match) return { oldStart: Number(match[1]), newStart: Number(match[2]) }
  }
  return { oldStart: 1, newStart: 1 }
}

function numberUnifiedHunks(hunks: WidgetDiffHunk[]): NumberedDiffHunk[] {
  return hunks.map((hunk) => {
    const { oldStart, newStart } = hunkStarts(hunk.header)
    let oldNo = oldStart
    let newNo = newStart
    const lines = hunk.lines.map((line): NumberedDiffLine => {
      if (line.op === 'ctx') {
        const out = { op: line.op, text: line.text, oldNo, newNo }
        oldNo += 1
        newNo += 1
        return out
      }
      if (line.op === 'del') {
        const out = { op: line.op, text: line.text, oldNo, newNo: null }
        oldNo += 1
        return out
      }
      const out = { op: line.op, text: line.text, oldNo: null, newNo }
      newNo += 1
      return out
    })
    return { ...(hunk.header !== undefined ? { header: hunk.header } : {}), lines }
  })
}

function splitDiffLines(text: string): string[] {
  if (!text) return []
  const lines = text.split('\n')
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

function beforeAfterCounts(before: string, after: string): { added: number; removed: number } {
  if (before === after) return { added: 0, removed: 0 }
  const a = splitDiffLines(before)
  const b = splitDiffLines(after)
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1
    endB -= 1
  }
  return { added: endB - start, removed: endA - start }
}

function diffLineClass(op: WidgetDiffOp): string {
  if (op === 'add') return 'bg-[var(--live-bg)]'
  if (op === 'del') return 'bg-[var(--risk-bg)]'
  return ''
}

function diffMarker(op: WidgetDiffOp): string {
  if (op === 'add') return '+'
  if (op === 'del') return '-'
  return ' '
}

function diffMarkerClass(op: WidgetDiffOp): string {
  if (op === 'add') return 'text-[var(--color-diff-add)]'
  if (op === 'del') return 'text-[var(--color-diff-del)]'
  return 'text-muted-foreground'
}

/**
 * Display-only diff. Line and before/after text is rendered as a React text
 * node (never markup). Long unified diffs collapse behind a Show all
 * disclosure; horizontal overflow stays inside the block.
 */
function DiffWidget({ widget }: { widget: WidgetDiff }) {
  const [expanded, setExpanded] = useState(false)
  const unified = widget.mode === 'unified'
  const hunks = unified ? numberUnifiedHunks(widget.hunks) : []
  const totalLines = unified ? hunks.reduce((sum, hunk) => sum + hunk.lines.length, 0) : 0
  const counts = unified
    ? widget.hunks.reduce(
        (acc, hunk) => {
          for (const line of hunk.lines) {
            if (line.op === 'add') acc.added += 1
            else if (line.op === 'del') acc.removed += 1
          }
          return acc
        },
        { added: 0, removed: 0 },
      )
    : beforeAfterCounts(widget.before, widget.after)
  const canCollapse = unified && totalLines > DIFF_COLLAPSE_THRESHOLD
  const visibleLimit = canCollapse && !expanded ? DIFF_COLLAPSE_THRESHOLD : Number.POSITIVE_INFINITY
  const summary = `${counts.added} added · ${counts.removed} removed`
  const ariaLabel = `Diff${widget.title ? `: ${widget.title}` : ''}. ${summary}.`
  let cursor = 0
  const renderedHunks = hunks.map((hunk, hi) => {
    const offset = cursor
    cursor += hunk.lines.length
    return { hunk, hi, visibleCount: Math.max(0, Math.min(hunk.lines.length, visibleLimit - offset)) }
  })
  const hasMeta = widget.path !== undefined || widget.language !== undefined

  return (
    <div
      data-testid="widget-diff"
      data-widget-kind="diff"
      data-diff-mode={widget.mode}
      role="group"
      aria-label={ariaLabel}
      className="@container flex min-w-0 max-w-[960px] flex-col gap-2"
    >
      <WidgetTitle title={widget.title} kind="diff" />
      {hasMeta ? (
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          {widget.path !== undefined ? (
            <span
              data-testid="diff-path"
              className="min-w-0 break-all font-mono text-[11.5px] text-foreground"
            >
              {widget.path}
            </span>
          ) : null}
          {widget.language !== undefined ? (
            <span
              data-testid="diff-language"
              data-language={widget.language}
              className="rounded border border-border bg-muted/60 px-1.5 py-0.5 font-mono text-[10px] tracking-wide text-muted-foreground uppercase"
            >
              {widget.language}
            </span>
          ) : null}
        </div>
      ) : null}
      <span data-testid="diff-summary" className="text-[11px] text-muted-foreground">
        {summary}
      </span>
      {unified ? (
        <>
          <div
            data-testid="diff-scroll"
            className="min-w-0 max-w-full overflow-x-auto rounded-md border border-border bg-card"
          >
            <div className="w-max min-w-full">
              {renderedHunks.map(({ hunk, hi, visibleCount }) => {
                if (visibleCount === 0) return null
                return (
                  <div key={`hunk-${hi}`} data-testid="diff-hunk" className="min-w-0">
                    {hunk.header !== undefined ? (
                      <div
                        data-testid="diff-hunk-header"
                        className="whitespace-pre border-y border-border bg-muted/50 px-2 py-0.5 font-mono text-[10.5px] leading-5 text-muted-foreground"
                      >
                        {hunk.header}
                      </div>
                    ) : null}
                    {hunk.lines.slice(0, visibleCount).map((line, li) => (
                      <div
                        key={`line-${li}`}
                        data-testid="diff-line"
                        data-op={line.op}
                        className={cn(
                          'flex w-max min-w-full items-start gap-2 px-2 font-mono text-[11.5px] leading-[1.55]',
                          diffLineClass(line.op),
                        )}
                      >
                        <span
                          data-testid="diff-old-line"
                          aria-hidden="true"
                          className="w-7 shrink-0 text-right text-[10.5px] leading-[1.55] text-muted-foreground tabular-nums select-none"
                        >
                          {line.oldNo ?? ''}
                        </span>
                        <span
                          data-testid="diff-new-line"
                          aria-hidden="true"
                          className="w-7 shrink-0 text-right text-[10.5px] leading-[1.55] text-muted-foreground tabular-nums select-none"
                        >
                          {line.newNo ?? ''}
                        </span>
                        <span
                          data-testid="diff-marker"
                          aria-hidden="true"
                          className={cn('w-3 shrink-0 text-center font-semibold select-none', diffMarkerClass(line.op))}
                        >
                          {diffMarker(line.op)}
                        </span>
                        <span data-testid="diff-line-text" className="whitespace-pre text-foreground">
                          {line.text}
                        </span>
                      </div>
                    ))}
                  </div>
                )
              })}
            </div>
          </div>
          {canCollapse ? (
            <button
              type="button"
              data-testid="diff-show-all"
              aria-expanded={expanded}
              onClick={() => setExpanded((value) => !value)}
              className="self-start rounded-md border border-border bg-muted/60 px-2 py-1 text-[11px] leading-4 font-medium text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              {expanded ? 'Show less' : 'Show all'}
            </button>
          ) : null}
        </>
      ) : (
        <div
          data-testid="diff-before-after-grid"
          className="grid min-w-0 grid-cols-1 gap-2 @[560px]:grid-cols-2"
        >
          <div data-testid="diff-before" className="flex min-w-0 flex-col gap-1">
            <span className="text-[10.5px] font-medium tracking-wide text-muted-foreground uppercase">Before</span>
            <div className="min-w-0 max-w-full overflow-x-auto rounded-md border border-border bg-[var(--risk-bg)]">
              <pre className="m-0 w-max min-w-full whitespace-pre px-2 py-1.5 font-mono text-[11.5px] leading-[1.55] text-foreground">
                {widget.before}
              </pre>
            </div>
          </div>
          <div data-testid="diff-after" className="flex min-w-0 flex-col gap-1">
            <span className="text-[10.5px] font-medium tracking-wide text-muted-foreground uppercase">After</span>
            <div className="min-w-0 max-w-full overflow-x-auto rounded-md border border-border bg-[var(--live-bg)]">
              <pre className="m-0 w-max min-w-full whitespace-pre px-2 py-1.5 font-mono text-[11.5px] leading-[1.55] text-foreground">
                {widget.after}
              </pre>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

const CHECKLIST_STATUS_LABELS: Record<WidgetChecklistStatus, string> = {
  done: 'Done',
  pending: 'Pending',
  blocked: 'Blocked',
  failed: 'Failed',
  skipped: 'Skipped',
}

function checklistStatusClass(status: WidgetChecklistStatus): string {
  switch (status) {
    case 'done':
      return 'border-[var(--live-bg)] bg-[var(--live-bg)] text-[var(--color-live)]'
    case 'blocked':
      return 'border-[var(--attn-border)] bg-[var(--attn-bg)] text-[var(--color-attn)]'
    case 'failed':
      return 'border-[var(--risk-border)] bg-[var(--risk-bg)] text-[var(--color-risk)]'
    default:
      return 'border-border bg-muted/60 text-muted-foreground'
  }
}

function ChecklistStatusIcon({ status }: { status: WidgetChecklistStatus }) {
  const props = { 'data-testid': 'checklist-status-icon', 'aria-hidden': true, className: 'size-3 shrink-0' }
  switch (status) {
    case 'done':
      return <Check {...props} />
    case 'pending':
      return <Circle {...props} />
    case 'blocked':
      return <Ban {...props} />
    case 'failed':
      return <X {...props} />
    default:
      return <Minus {...props} />
  }
}

/**
 * Display-only checklist: each item shows a status icon plus a visible text
 * status label (never colour alone), and the group carries a counts summary.
 * Labels and notes are rendered as text nodes and wrap inside a capped width.
 */
function ChecklistWidget({ widget }: { widget: WidgetChecklist }) {
  const counts: Record<WidgetChecklistStatus, number> = {
    done: 0,
    pending: 0,
    blocked: 0,
    failed: 0,
    skipped: 0,
  }
  for (const item of widget.items) counts[item.status] += 1
  const total = widget.items.length
  const itemWord = total === 1 ? 'item' : 'items'
  const summaryParts = CHECKLIST_STATUSES.map((status) => `${counts[status]} ${status}`)
  const summary = `${total} ${itemWord} · ${summaryParts.join(' · ')}`
  const ariaLabel = `Checklist${widget.title ? `: ${widget.title}` : ''}. ${total} ${itemWord}: ${summaryParts.join(', ')}.`

  return (
    <div
      data-testid="widget-checklist"
      data-widget-kind="checklist"
      role="group"
      aria-label={ariaLabel}
      className="@container flex min-w-0 max-w-[760px] flex-col gap-2"
    >
      <WidgetTitle title={widget.title} kind="checklist" />
      <span
        data-testid="checklist-summary"
        className="min-w-0 break-words text-[11px] text-muted-foreground"
      >
        {summary}
      </span>
      <ul
        data-testid="checklist-items"
        className="m-0 flex min-w-0 list-none flex-col divide-y divide-border overflow-hidden rounded-md border border-border bg-card p-0"
      >
        {widget.items.map((item, i) => (
          <li
            key={`${item.label}-${i}`}
            data-testid="checklist-item"
            data-status={item.status}
            className="flex min-w-0 items-start gap-2 px-2.5 py-2"
          >
            <span
              data-testid="checklist-status"
              data-status={item.status}
              className={cn(
                'mt-0.5 inline-flex shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 text-[10.5px] leading-4 font-medium',
                checklistStatusClass(item.status),
              )}
            >
              <ChecklistStatusIcon status={item.status} />
              <span>{CHECKLIST_STATUS_LABELS[item.status]}</span>
            </span>
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span
                data-testid="checklist-label"
                className="min-w-0 break-words whitespace-pre-wrap text-[12.5px] leading-5 text-foreground"
              >
                {item.label}
              </span>
              {item.note ? (
                <span
                  data-testid="checklist-note"
                  className="min-w-0 break-words whitespace-pre-wrap text-[11px] leading-4 text-muted-foreground"
                >
                  {item.note}
                </span>
              ) : null}
            </div>
          </li>
        ))}
      </ul>
    </div>
  )
}

/** One validated widget, by kind. Unknown kinds render nothing rather than guessing. */
export function WidgetView({
  widget,
  onWidgetChoice,
}: {
  widget: WidgetV1
  onWidgetChoice?: WidgetChoiceHandler
}) {
  switch (widget.kind) {
    case 'choices':
      return <ChoicesWidget widget={widget} onWidgetChoice={onWidgetChoice} />
    case 'compare':
      return compareFits(widget) ? <CompareWidget widget={widget} /> : <WidgetFallback kind="compare" />
    case 'table':
      return tableFits(widget) ? <TableWidget widget={widget} /> : <WidgetFallback kind="table" />
    case 'diagram':
      return diagramFits(widget) ? <DiagramWidget widget={widget} /> : <WidgetFallback kind="diagram" />
    case 'gallery':
      return galleryFits(widget) ? <GalleryWidget widget={widget} /> : <WidgetFallback kind="gallery" />
    case 'kpi_strip':
      return kpiStripFits(widget) ? <KpiStripWidget widget={widget} /> : <WidgetFallback kind="kpi_strip" />
    case 'chart':
      return chartFits(widget) ? <ChartWidget widget={widget} /> : <WidgetFallback kind="chart" />
    case 'diff':
      return diffFits(widget) ? <DiffWidget widget={widget} /> : <WidgetFallback kind="diff" />
    case 'checklist':
      return checklistFits(widget) ? <ChecklistWidget widget={widget} /> : <WidgetFallback kind="checklist" />
    default:
      return null
  }
}

/** All widgets of one message, in order. */
export function WidgetList({
  widgets,
  onWidgetChoice,
}: {
  widgets: WidgetV1[]
  onWidgetChoice?: WidgetChoiceHandler
}) {
  return (
    <LightboxHost testId="widget-list-lightbox">
      <div data-testid="widget-list" className="flex min-w-0 flex-col gap-4">
        {widgets.map((widget, i) => (
          <WidgetView key={`${widget.kind}-${i}`} widget={widget} onWidgetChoice={onWidgetChoice} />
        ))}
      </div>
    </LightboxHost>
  )
}
