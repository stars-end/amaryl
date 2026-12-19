/**
 * Renderer for session widgets (widget protocol v1, `amaryl-widget` blocks).
 *
 * A widget is a discussion artifact an agent put in its reply: a choice list, a
 * comparison, a table, a diagram or a gallery. The server has already validated
 * and parsed it (amaryl/widgets.py) and attached it to the assistant message;
 * the client never parses widget fences itself.
 *
 * Invariant (SPEC.md, session widgets): a widget is DISPLAY ONLY. It renders
 * nothing interactive: no button, link or input, so a `choices` widget cannot be
 * mistaken for an action and can never write to Beads. Replying to one is a
 * normal message to the owning session, sent from the session itself.
 *
 * Every string is rendered as text (React escapes it); diagram SVG is rendered
 * by Mermaid in strict mode and sanitized; gallery images are re-checked here
 * even though the server only admits https URLs.
 */
import { useEffect, useId, useState } from 'react'
import { Workflow } from 'lucide-react'
import { loadMermaid, sanitizeMermaidSvg } from '@/components/chat-blocks/mermaidLoader'
import { isSafeImageSrc } from '@/components/chat-blocks/schema'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { cn } from '@/lib/utils'
import type { WidgetV1 } from '../types'

const MAX_DIAGRAM_CHARS = 32_000

/** Gallery images are https only, as the server enforces; anything else is dropped. */
function isHttpsImage(raw: unknown): raw is string {
  if (!isSafeImageSrc(raw)) return false
  try {
    return new URL(raw.trim()).protocol === 'https:'
  } catch {
    return false
  }
}

function alignClass(align?: 'left' | 'center' | 'right'): string {
  if (align === 'right') return 'text-right'
  if (align === 'center') return 'text-center'
  return 'text-left'
}

function cellText(cell: string | number | null | undefined): string {
  if (cell === null || cell === undefined) return '—'
  return typeof cell === 'number' ? String(cell) : cell
}

/** Mermaid diagram, lazy-loaded, strict, sanitized; falls back to its source. */
export function WidgetDiagram({ source }: { source: string }) {
  const rawId = useId()
  const renderId = `amaryl-widget-mmd-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`
  const [svg, setSvg] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const tooLong = source.length > MAX_DIAGRAM_CHARS

  useEffect(() => {
    if (tooLong) return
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
  }, [source, renderId, tooLong])

  if (failed || tooLong) {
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

function CompareWidget({ widget }: { widget: Extract<WidgetV1, { kind: 'compare' }> }) {
  return (
    <div data-testid="widget-compare" data-widget-kind="compare" className="flex min-w-0 flex-col gap-2">
      <WidgetTitle title={widget.title} kind="compare" />
      <div className="min-w-0 overflow-x-auto rounded-lg border border-border bg-card">
        <Table className="text-[12.5px]">
          <TableHeader>
            <TableRow className="bg-muted/50 hover:bg-muted/50">
              <TableHead className="pl-3.5 text-[11.5px]">Metric</TableHead>
              {widget.columns.map((col, i) => (
                <TableHead key={`${col.label}-${i}`} className={cn('text-[11.5px]', alignClass(col.align), i === widget.columns.length - 1 && 'pr-3.5')}>
                  {col.label}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {widget.rows.map((row, i) => (
              <TableRow key={`${row.label}-${i}`}>
                <TableCell className="py-2 pl-3.5 font-medium text-foreground">{row.label}</TableCell>
                <TableCell className="py-2 text-muted-foreground">{cellText(row.left)}</TableCell>
                <TableCell className="py-2 pr-3.5 text-muted-foreground">{cellText(row.right)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </div>
  )
}

function TableWidget({ widget }: { widget: Extract<WidgetV1, { kind: 'table' }> }) {
  return (
    <div data-testid="widget-table" data-widget-kind="table" className="flex min-w-0 flex-col gap-2">
      <WidgetTitle title={widget.title} kind="table" />
      <div className="min-w-0 overflow-x-auto rounded-lg border border-border bg-card">
        <Table className="text-[12.5px]">
          <TableHeader>
            <TableRow className="bg-muted/50 hover:bg-muted/50">
              {widget.columns.map((col, i) => (
                <TableHead key={`${col.label}-${i}`} className={cn('text-[11.5px]', alignClass(col.align), i === 0 && 'pl-3.5')}>
                  {col.label}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {widget.rows.map((row, i) => (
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
  return (
    <div data-testid="widget-gallery" data-widget-kind="gallery" className="flex min-w-0 flex-col gap-2">
      <WidgetTitle title={widget.title} kind="gallery" />
      {items.length === 0 ? (
        <p className="m-0 text-[12px] text-muted-foreground">No displayable images.</p>
      ) : (
        <ul className="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-2 p-0">
          {items.map((item, i) => (
            <li key={`${item.src}-${i}`} className="flex min-w-0 flex-col gap-1" data-testid="widget-gallery-item">
              <img
                src={item.src}
                alt={item.caption || ''}
                loading="lazy"
                referrerPolicy="no-referrer"
                className="block aspect-video w-full rounded-md border border-border bg-muted object-cover"
              />
              {item.caption && <span className="min-w-0 break-words text-[11.5px] leading-4 text-muted-foreground">{item.caption}</span>}
            </li>
          ))}
        </ul>
      )}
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
      return <CompareWidget widget={widget} />
    case 'table':
      return <TableWidget widget={widget} />
    case 'diagram':
      return <DiagramWidget widget={widget} />
    case 'gallery':
      return <GalleryWidget widget={widget} />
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
