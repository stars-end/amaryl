/**
 * Renderer for session widgets (widget protocol v1, `amaryl-widget` blocks).
 *
 * A widget is a discussion artifact an agent put in its reply: a choice list, a
 * comparison, a table, a diagram or a gallery. The server has already validated
 * and parsed it (amaryl/widgets.py) and attached it to the assistant message;
 * the client never parses widget fences itself.
 *
 * Invariant (SPEC.md, session widgets): a widget is DISPLAY ONLY. It never
 * resolves a gate or writes to Beads: choices render as plain list items and
 * only local view controls (table sort, gallery lightbox/scrub) are clickable.
 * Replying to one is a normal message to the owning session, sent from the
 * session itself.
 *
 * Every string is rendered as text (React escapes it); diagram SVG is rendered
 * by Mermaid in strict mode and sanitized; gallery images are re-checked here
 * even though the server only admits https URLs. The client repeats the
 * server's shape and size limits defensively so a hostile or malformed payload
 * reaching the browser falls back to inert text instead of rendering.
 */
import { useEffect, useId, useMemo, useState } from 'react'
import { Maximize2, Workflow } from 'lucide-react'
import { ImageLightbox } from '@/components/ImageLightbox'
import { loadMermaid, sanitizeMermaidSvg } from '@/components/chat-blocks/mermaidLoader'
import { isSafeImageSrc } from '@/components/chat-blocks/schema'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { cn } from '@/lib/utils'
import type { WidgetV1 } from '../types'

const MAX_DIAGRAM_CHARS = 8_000
const MAX_WIDGET_CHARS = 32_000
const MAX_TITLE_CHARS = 120
const MAX_TEXT_CHARS = 500
const MAX_URL_CHARS = 2_000
const MAX_ROWS = 50
const MAX_COLS = 8
const MAX_GALLERY_ITEMS = 12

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

function columnsFit(columns: unknown, minCols: number): columns is Array<{ label: string; align?: 'left' | 'center' | 'right' }> {
  if (!Array.isArray(columns) || columns.length < minCols || columns.length > MAX_COLS) return false
  return columns.every(
    (col) =>
      isRecord(col) &&
      isText(col.label) &&
      (col.align === undefined || col.align === 'left' || col.align === 'center' || col.align === 'right'),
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

/** Mermaid diagram, lazy-loaded, strict, sanitized; falls back to its source. */
export function WidgetDiagram({ source }: { source: string }) {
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
    <div
      data-testid="widget-diagram-svg"
      className="min-w-0 max-w-full overflow-x-auto rounded-md border border-border bg-card p-3 [&_svg]:mx-auto [&_svg]:h-auto [&_svg]:max-w-full"
      dangerouslySetInnerHTML={{ __html: svg }}
    />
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
  const label = kind === 'compare' ? 'Comparison' : kind === 'table' ? 'Table' : kind === 'diagram' ? 'Diagram' : kind === 'gallery' ? 'Gallery' : 'Choices'
  return <h3 className="m-0 text-[14px] leading-5 font-semibold tracking-tight text-foreground">{label}</h3>
}

function ChoicesWidget({ widget }: { widget: Extract<WidgetV1, { kind: 'choices' }> }) {
  return (
    <div data-testid="widget-choices" data-widget-kind="choices" className="flex min-w-0 flex-col gap-2">
      <WidgetTitle title={widget.title} kind="choices" />
      <p className="m-0 text-[12.5px] leading-5 text-muted-foreground">{widget.prompt}</p>
      <ul className="m-0 list-none rounded-lg border border-border bg-card p-1.5 focus-visible:outline-none" data-testid="widget-choice-list">
        {widget.options.map((option, i) => (
          // Not a control: a choice is listed, never selected here (a reply is a normal session message).
          <li
            key={`${option.label}-${i}`}
            data-testid="widget-choice"
            className="flex min-w-0 items-start gap-2.5 rounded-md px-2.5 py-2 text-[13px] leading-5 text-foreground"
          >
            <span className="mt-[7px] size-2 shrink-0 rounded-full border border-muted-foreground/60 bg-transparent" aria-hidden />
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="min-w-0 break-words">{option.label}</span>
              {option.detail && <span className="min-w-0 break-words text-[11.5px] leading-4 text-muted-foreground">{option.detail}</span>}
            </span>
          </li>
        ))}
      </ul>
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
                    {columns.map((_, j) => {
                      const cell = row[j]
                      const differs = highlight && j > 0 && compareCellText(cell) !== baseline
                      return (
                        <TableCell
                          key={j}
                          data-diff-cell={differs ? 'true' : undefined}
                          className={cn(
                            'py-2 text-muted-foreground',
                            alignClass(columns[j]?.align),
                            j === 0 && 'font-medium text-foreground',
                            j === 0 && !hasObjectRows && 'pl-3.5',
                            j === columns.length - 1 && 'pr-3.5',
                            differs && 'bg-muted font-medium text-foreground',
                          )}
                        >
                          {cellText(cell)}
                        </TableCell>
                      )
                    })}
                  </TableRow>
                )
              }
              const objectRow = row as CompareObjectRow
              const differs = highlight && compareCellText(objectRow.left) !== compareCellText(objectRow.right)
              return (
                <TableRow key={`${objectRow.label}-${i}`}>
                  <TableCell className="py-2 pl-3.5 font-medium text-foreground">{objectRow.label}</TableCell>
                  <TableCell
                    data-diff-cell={differs ? 'true' : undefined}
                    className={cn('py-2 text-muted-foreground', differs && 'bg-muted font-medium text-foreground')}
                  >
                    {cellText(objectRow.left)}
                  </TableCell>
                  <TableCell
                    data-diff-cell={differs ? 'true' : undefined}
                    className={cn('py-2 pr-3.5 text-muted-foreground', differs && 'bg-muted font-medium text-foreground')}
                  >
                    {cellText(objectRow.right)}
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
                {row.map((cell, j) => (
                  <TableCell
                    key={j}
                    className={cn('py-2 align-top text-foreground', alignClass(widget.columns[j]?.align), j === 0 && 'pl-3.5 font-medium')}
                  >
                    {cellText(cell)}
                  </TableCell>
                ))}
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

/** One validated widget, by kind. Unknown kinds render nothing rather than guessing. */
export function WidgetView({ widget }: { widget: WidgetV1 }) {
  switch (widget.kind) {
    case 'choices':
      return <ChoicesWidget widget={widget} />
    case 'compare':
      return compareFits(widget) ? <CompareWidget widget={widget} /> : <WidgetFallback kind="compare" />
    case 'table':
      return tableFits(widget) ? <TableWidget widget={widget} /> : <WidgetFallback kind="table" />
    case 'diagram':
      return diagramFits(widget) ? <DiagramWidget widget={widget} /> : <WidgetFallback kind="diagram" />
    case 'gallery':
      return galleryFits(widget) ? <GalleryWidget widget={widget} /> : <WidgetFallback kind="gallery" />
    default:
      return null
  }
}

/** All widgets of one message, in order. */
export function WidgetList({ widgets }: { widgets: WidgetV1[] }) {
  return (
    <div data-testid="widget-list" className="flex min-w-0 flex-col gap-4">
      {widgets.map((widget, i) => (
        <WidgetView key={`${widget.kind}-${i}`} widget={widget} />
      ))}
    </div>
  )
}
