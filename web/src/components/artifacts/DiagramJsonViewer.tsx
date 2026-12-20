/**
 * The editable `.diagram.json` viewer: a strict parse of the artifact text,
 * then an SVG diagram drawn through React SVG elements only (never a markup
 * sink), with client-side zoom/pan, node dragging, label editing and edge
 * add/remove.
 *
 * Nothing here writes to the store or sends. **Export changes** hands the
 * validated edited diagram to `onExport`, which only queues a composer draft
 * through the same Pick path as annotations; the founder presses Send.
 *
 * Hostile or oversized JSON never reaches the SVG: the parser throws a
 * readable error and this component renders only the error, no diagram.
 */
import { useEffect, useId, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import {
  DEFAULT_DIAGRAM_NODE_HEIGHT,
  DEFAULT_DIAGRAM_NODE_WIDTH,
  MAX_DIAGRAM_LABEL_LENGTH,
  addDiagramEdge,
  moveDiagramNode,
  parseDiagramJson,
  removeDiagramEdge,
  renameDiagramEdge,
  renameDiagramNode,
  validateDiagramJson,
  type DiagramJson,
  type DiagramNode,
} from '@/lib/diagramJson'
import type { ArtifactFile, ArtifactManifest } from '@/lib/artifactsGallery'

export interface DiagramJsonViewerProps {
  manifest: ArtifactManifest
  file: ArtifactFile
  text: string | null
  textLoading: boolean
  textError: string | null
  /**
   * Queue the edited diagram as a composer draft for the owning session.
   * Returns true when a draft was queued, false when no live session owns it.
   * Never sends. The viewer validates before calling.
   */
  onExport?: (manifest: ArtifactManifest, diagram: DiagramJson) => boolean
  /** Test id for the alert wrapper, so the gallery and carousel keep their own error hooks. */
  errorTestId?: string
}

const WORLD_WIDTH = 800
const WORLD_HEIGHT = 480
const ZOOM_MIN = 0.25
const ZOOM_MAX = 4
const ZOOM_STEP = 1.25
const PAN_SLOP = 0

interface ViewState {
  scale: number
  tx: number
  ty: number
}

interface Point {
  x: number
  y: number
}

type DragState =
  | {
      kind: 'node'
      pointerId: number
      nodeId: string
      startDiagram: Point
      origX: number
      origY: number
    }
  | { kind: 'pan'; pointerId: number; startView: Point; origTx: number; origTy: number }

const roundCoord = (value: number): number => Math.round(value * 10) / 10
const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value))

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function screenToViewBox(svg: SVGSVGElement, clientX: number, clientY: number): Point | null {
  const ctm = svg.getScreenCTM()
  if (!ctm) return null
  const point = new DOMPoint(clientX, clientY).matrixTransform(ctm.inverse())
  return { x: point.x, y: point.y }
}

function viewToDiagram(point: Point, view: ViewState): Point {
  return { x: (point.x - view.tx) / view.scale, y: (point.y - view.ty) / view.scale }
}

function displayLabel(raw: string, max = 22): string {
  const flat = raw.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat
}

function nodeSize(node: DiagramNode): { w: number; h: number } {
  return {
    w: node.w ?? DEFAULT_DIAGRAM_NODE_WIDTH,
    h: node.h ?? DEFAULT_DIAGRAM_NODE_HEIGHT,
  }
}

function edgeGeometry(from: DiagramNode, to: DiagramNode) {
  const f = nodeSize(from)
  const t = nodeSize(to)
  const c1 = { x: from.x + f.w / 2, y: from.y + f.h / 2 }
  const c2 = { x: to.x + t.w / 2, y: to.y + t.h / 2 }
  if (from.id === to.id) {
    const start = { x: c1.x, y: from.y }
    const end = { x: c1.x + 28, y: from.y }
    return {
      kind: 'path' as const,
      d: `M ${start.x} ${start.y} C ${start.x - 44} ${from.y - 56}, ${end.x + 44} ${from.y - 56}, ${end.x} ${end.y}`,
      labelX: c1.x,
      labelY: from.y - 52,
    }
  }
  const dx = c2.x - c1.x
  const dy = c2.y - c1.y
  const len = Math.hypot(dx, dy)
  if (len === 0) {
    return { kind: 'line' as const, x1: c1.x, y1: c1.y, x2: c2.x, y2: c2.y, labelX: c1.x, labelY: c1.y }
  }
  const ux = dx / len
  const uy = dy / len
  const exitDistance = (halfW: number, halfH: number): number => {
    const tx = Math.abs(ux) > 1e-9 ? halfW / Math.abs(ux) : Number.POSITIVE_INFINITY
    const ty = Math.abs(uy) > 1e-9 ? halfH / Math.abs(uy) : Number.POSITIVE_INFINITY
    return Math.min(tx, ty)
  }
  const d1 = exitDistance(f.w / 2, f.h / 2)
  const d2 = exitDistance(t.w / 2, t.h / 2)
  const x1 = c1.x + ux * d1
  const y1 = c1.y + uy * d1
  const x2 = c2.x - ux * d2
  const y2 = c2.y - uy * d2
  return {
    kind: 'line' as const,
    x1,
    y1,
    x2,
    y2,
    labelX: (x1 + x2) / 2,
    labelY: (y1 + y2) / 2,
  }
}

function DiagramError({ message, testId }: { message: string; testId: string }) {
  return (
    <div
      className="m-3 self-start rounded-md border border-[var(--risk-border)] bg-[var(--risk-bg)] px-3 py-2 text-[12px] text-foreground"
      role="alert"
      data-testid={testId}
      data-diagram-json-error="true"
    >
      <p className="m-0 font-medium">This .diagram.json cannot be shown</p>
      <p className="m-0 mt-1 break-words font-mono text-[11px]" data-testid="diagram-json-error">{message}</p>
    </div>
  )
}

function DiagramEditor({
  manifest,
  initial,
  onExport,
}: {
  manifest: ArtifactManifest
  initial: DiagramJson
  onExport?: (manifest: ArtifactManifest, diagram: DiagramJson) => boolean
}) {
  const [diagram, setDiagram] = useState<DiagramJson>(initial)
  const [selectedId, setSelectedId] = useState<string | null>(initial.nodes[0]?.id ?? null)
  const [view, setView] = useState<ViewState>({ scale: 1, tx: 0, ty: 0 })
  const [dragging, setDragging] = useState(false)
  const [panning, setPanning] = useState(false)
  const [exportNote, setExportNote] = useState<string | null>(null)
  const [editError, setEditError] = useState<string | null>(null)
  const [addFrom, setAddFrom] = useState(initial.nodes[0]?.id ?? '')
  const [addTo, setAddTo] = useState(initial.nodes[1]?.id ?? initial.nodes[0]?.id ?? '')
  const [addLabel, setAddLabel] = useState('')
  const svgRef = useRef<SVGSVGElement>(null)
  const dragRef = useRef<DragState | null>(null)
  const rawId = useId()
  const markerId = `diagram-arrow-${rawId.replace(/[^A-Za-z0-9_-]/g, '')}`

  const nodeIds = useMemo(() => diagram.nodes.map((node) => node.id), [diagram.nodes])
  const nodeById = useMemo(() => new Map(diagram.nodes.map((node) => [node.id, node])), [diagram.nodes])
  const fromValue = nodeIds.includes(addFrom) ? addFrom : nodeIds[0] ?? ''
  const toValue = nodeIds.includes(addTo) ? addTo : nodeIds[1] ?? nodeIds[0] ?? ''

  const markEdited = () => {
    setExportNote(null)
    setEditError(null)
  }

  const zoomAt = (anchor: Point, factor: number) => {
    setView((previous) => {
      const scale = clamp(previous.scale * factor, ZOOM_MIN, ZOOM_MAX)
      if (scale === previous.scale) return previous
      const anchorDiagram = viewToDiagram(anchor, previous)
      return {
        scale,
        tx: anchor.x - anchorDiagram.x * scale,
        ty: anchor.y - anchorDiagram.y * scale,
      }
    })
  }

  const zoomButton = (factor: number) => {
    zoomAt({ x: WORLD_WIDTH / 2, y: WORLD_HEIGHT / 2 }, factor)
  }

  const resetView = () => setView({ scale: 1, tx: 0, ty: 0 })

  // Wheel zoom uses a native non-passive listener so preventDefault actually stops the
  // page from scrolling and React never warns about a passive listener.
  useEffect(() => {
    const svg = svgRef.current
    if (!svg) return
    const onWheel = (event: WheelEvent) => {
      event.preventDefault()
      const anchor = screenToViewBox(svg, event.clientX, event.clientY)
      if (!anchor) return
      setView((previous) => {
        const scale = clamp(previous.scale * (event.deltaY < 0 ? 1.15 : 1 / 1.15), ZOOM_MIN, ZOOM_MAX)
        if (scale === previous.scale) return previous
        const anchorDiagram = viewToDiagram(anchor, previous)
        return {
          scale,
          tx: anchor.x - anchorDiagram.x * scale,
          ty: anchor.y - anchorDiagram.y * scale,
        }
      })
    }
    svg.addEventListener('wheel', onWheel, { passive: false })
    return () => svg.removeEventListener('wheel', onWheel)
  }, [])

  const startNodeDrag = (event: ReactPointerEvent<SVGGElement>, node: DiagramNode) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return
    event.stopPropagation()
    event.preventDefault()
    setSelectedId(node.id)
    markEdited()
    const svg = svgRef.current
    if (!svg) return
    const point = screenToViewBox(svg, event.clientX, event.clientY)
    if (!point) return
    try {
      svg.setPointerCapture(event.pointerId)
    } catch {
      /* pointer capture is best-effort */
    }
    dragRef.current = {
      kind: 'node',
      pointerId: event.pointerId,
      nodeId: node.id,
      startDiagram: viewToDiagram(point, view),
      origX: node.x,
      origY: node.y,
    }
    setDragging(true)
  }

  const startPan = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return
    const svg = svgRef.current
    if (!svg) return
    const point = screenToViewBox(svg, event.clientX, event.clientY)
    if (!point) return
    try {
      svg.setPointerCapture(event.pointerId)
    } catch {
      /* pointer capture is best-effort */
    }
    dragRef.current = {
      kind: 'pan',
      pointerId: event.pointerId,
      startView: point,
      origTx: view.tx,
      origTy: view.ty,
    }
    setPanning(true)
  }

  const onPointerMove = (event: ReactPointerEvent<SVGSVGElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    const svg = svgRef.current
    if (!svg) return
    const point = screenToViewBox(svg, event.clientX, event.clientY)
    if (!point) return
    if (drag.kind === 'pan') {
      const dx = point.x - drag.startView.x
      const dy = point.y - drag.startView.y
      if (Math.abs(dx) <= PAN_SLOP && Math.abs(dy) <= PAN_SLOP) return
      setView((previous) => ({ ...previous, tx: drag.origTx + dx, ty: drag.origTy + dy }))
      return
    }
    const current = viewToDiagram(point, view)
    const nextX = roundCoord(drag.origX + (current.x - drag.startDiagram.x))
    const nextY = roundCoord(drag.origY + (current.y - drag.startDiagram.y))
    setDiagram((previous) => {
      try {
        return moveDiagramNode(previous, drag.nodeId, nextX, nextY)
      } catch {
        return previous
      }
    })
  }

  const endDrag = (event: ReactPointerEvent<SVGSVGElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    dragRef.current = null
    const svg = svgRef.current
    try {
      if (svg?.hasPointerCapture(event.pointerId)) svg.releasePointerCapture(event.pointerId)
    } catch {
      /* pointer capture is best-effort */
    }
    setDragging(false)
    setPanning(false)
  }

  const onNodeLabel = (nodeId: string, label: string) => {
    markEdited()
    try {
      setDiagram(renameDiagramNode(diagram, nodeId, label))
    } catch (err: unknown) {
      setEditError(errorMessage(err))
    }
  }

  const onEdgeLabel = (edgeId: string, label: string) => {
    markEdited()
    try {
      setDiagram(renameDiagramEdge(diagram, edgeId, label))
    } catch (err: unknown) {
      setEditError(errorMessage(err))
    }
  }

  const onRemoveEdge = (edgeId: string) => {
    markEdited()
    try {
      setDiagram(removeDiagramEdge(diagram, edgeId))
    } catch (err: unknown) {
      setEditError(errorMessage(err))
    }
  }

  const onAddEdge = () => {
    markEdited()
    if (!fromValue || !toValue) return
    try {
      setDiagram(addDiagramEdge(diagram, fromValue, toValue, addLabel))
      setAddLabel('')
    } catch (err: unknown) {
      setEditError(errorMessage(err))
    }
  }

  const onExportClick = () => {
    if (typeof onExport !== 'function') {
      setExportNote('No session is wired here, so nothing was drafted.')
      return
    }
    let valid: DiagramJson
    try {
      valid = validateDiagramJson(diagram)
    } catch (err: unknown) {
      setExportNote(`Cannot draft these changes: ${errorMessage(err)}`)
      return
    }
    let drafted = false
    try {
      drafted = onExport(manifest, valid)
    } catch {
      drafted = false
    }
    setExportNote(
      drafted
        ? 'Draft queued in the owning session’s composer. Nothing was sent.'
        : 'No live session owns this artifact, so nothing was drafted.',
    )
  }

  const exportEnabled = typeof onExport === 'function'
  const cursorClass = dragging ? 'cursor-grabbing' : panning ? 'cursor-grabbing' : 'cursor-grab'

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background" data-testid="diagram-json-viewer">
      <div
        className="flex min-h-9 shrink-0 flex-wrap items-center gap-1.5 border-b border-border bg-card px-2 py-1"
        data-testid="diagram-json-toolbar"
      >
        <div className="flex items-center gap-0.5 rounded-md border border-border bg-muted p-0.5" role="group" aria-label="Zoom">
          <button
            type="button"
            data-testid="diagram-zoom-out"
            aria-label="Zoom out"
            title="Zoom out"
            onClick={() => zoomButton(1 / ZOOM_STEP)}
            className="inline-flex h-5 cursor-pointer items-center justify-center rounded-sm px-1.5 text-[11px] font-medium text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring max-sm:h-8 max-sm:px-2"
          >
            −
          </button>
          <span className="min-w-[42px] text-center text-[10.5px] tabular-nums text-muted-foreground" data-testid="diagram-zoom-level" aria-live="polite">
            {Math.round(view.scale * 100)}%
          </span>
          <button
            type="button"
            data-testid="diagram-zoom-in"
            aria-label="Zoom in"
            title="Zoom in"
            onClick={() => zoomButton(ZOOM_STEP)}
            className="inline-flex h-5 cursor-pointer items-center justify-center rounded-sm px-1.5 text-[11px] font-medium text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring max-sm:h-8 max-sm:px-2"
          >
            +
          </button>
          <button
            type="button"
            data-testid="diagram-zoom-reset"
            aria-label="Reset zoom and pan"
            title="Reset view"
            onClick={resetView}
            className="inline-flex h-5 cursor-pointer items-center justify-center rounded-sm px-1.5 text-[10.5px] font-medium text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring max-sm:h-8 max-sm:px-2"
          >
            Reset
          </button>
        </div>
        <span className="hidden min-w-0 flex-1 truncate text-[11px] text-muted-foreground sm:inline" data-testid="diagram-edit-hint">
          Drag a node to move it · drag the canvas to pan · scroll to zoom
        </span>
        <button
          type="button"
          data-testid="diagram-export-changes"
          disabled={!exportEnabled}
          onClick={onExportClick}
          title="Draft these diagram changes into the owning session's composer. Nothing is sent until you press Send."
          className="inline-flex h-6 shrink-0 cursor-pointer items-center rounded-sm border border-input bg-accent px-2 text-[11px] font-medium text-foreground hover:bg-accent/80 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 max-sm:h-8"
        >
          Export changes
        </button>
      </div>

      {exportNote && (
        <div
          className="shrink-0 border-b border-border bg-muted px-3 py-1.5 text-[11.5px] text-muted-foreground"
          role="status"
          data-testid="diagram-export-note"
        >
          {exportNote}
        </div>
      )}
      {editError && (
        <div
          className="shrink-0 border-b border-border bg-[var(--risk-bg)] px-3 py-1.5 text-[11.5px] text-foreground"
          role="alert"
          data-testid="diagram-edit-error"
        >
          {editError}
        </div>
      )}

      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        <div className="relative min-h-[220px] min-w-0 flex-1 overflow-hidden bg-muted" data-testid="diagram-canvas">
          <svg
            ref={svgRef}
            viewBox={`0 0 ${WORLD_WIDTH} ${WORLD_HEIGHT}`}
            preserveAspectRatio="xMidYMid meet"
            role="img"
            aria-label={`Diagram for ${manifest.title}`}
            data-testid="diagram-json-svg"
            className={`h-full w-full touch-none select-none ${cursorClass}`}
            onPointerDown={startPan}
            onPointerMove={onPointerMove}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
          >
            <defs>
              <marker id={markerId} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M 0 0 L 10 5 L 0 10 z" style={{ fill: 'var(--t3)' }} />
              </marker>
            </defs>
            <g transform={`translate(${view.tx} ${view.ty}) scale(${view.scale})`}>
              {diagram.edges.map((edge) => {
                const from = nodeById.get(edge.from)
                const to = nodeById.get(edge.to)
                if (!from || !to) return null
                const geometry = edgeGeometry(from, to)
                const selected = selectedId === edge.from || selectedId === edge.to
                return (
                  <g key={edge.id} data-testid="diagram-edge" data-edge-id={edge.id} data-from={edge.from} data-to={edge.to}>
                    {geometry.kind === 'line' ? (
                      <line
                        x1={geometry.x1}
                        y1={geometry.y1}
                        x2={geometry.x2}
                        y2={geometry.y2}
                        strokeWidth={selected ? 2 : 1.5}
                        markerEnd={`url(#${markerId})`}
                        style={{ stroke: selected ? 'var(--accent)' : 'var(--t3)' }}
                      />
                    ) : (
                      <path
                        d={geometry.d}
                        fill="none"
                        strokeWidth={selected ? 2 : 1.5}
                        markerEnd={`url(#${markerId})`}
                        style={{ stroke: selected ? 'var(--accent)' : 'var(--t3)' }}
                      />
                    )}
                    {edge.label ? (
                      <text
                        x={geometry.labelX}
                        y={geometry.labelY - 6}
                        textAnchor="middle"
                        fontSize={10.5}
                        data-testid="diagram-edge-text"
                        style={{ fill: 'var(--t3)' }}
                      >
                        {displayLabel(edge.label, 28)}
                      </text>
                    ) : null}
                  </g>
                )
              })}
              {diagram.nodes.map((node) => {
                const { w, h } = nodeSize(node)
                const selected = selectedId === node.id
                const text = displayLabel(node.label || node.id, 20)
                return (
                  <g
                    key={node.id}
                    data-testid="diagram-node"
                    data-node-id={node.id}
                    data-x={node.x}
                    data-y={node.y}
                    data-selected={selected ? 'true' : undefined}
                    tabIndex={0}
                    role="button"
                    aria-label={`Node ${node.label || node.id}. Drag to move, or edit its label in the panel.`}
                    className="cursor-grab outline-none focus-visible:outline-none"
                    onPointerDown={(event) => startNodeDrag(event, node)}
                    onFocus={() => setSelectedId(node.id)}
                  >
                    <title>{node.label || node.id}</title>
                    <rect
                      x={node.x}
                      y={node.y}
                      width={w}
                      height={h}
                      rx={8}
                      strokeWidth={selected ? 2 : 1.25}
                      style={{ fill: 'var(--s3)', stroke: selected ? 'var(--accent)' : 'var(--line-strong)' }}
                    />
                    <text
                      x={node.x + w / 2}
                      y={node.y + h / 2}
                      textAnchor="middle"
                      dominantBaseline="central"
                      fontSize={12}
                      data-testid="diagram-node-text"
                      style={{ fill: 'var(--t1)' }}
                    >
                      {text}
                    </text>
                  </g>
                )
              })}
            </g>
          </svg>
        </div>

        <aside
          className="flex max-h-[46%] min-h-0 w-full shrink-0 flex-col overflow-y-auto border-t border-border bg-card p-2.5 md:max-h-none md:w-[270px] md:border-t-0 md:border-l"
          aria-label="Diagram editor"
          data-testid="diagram-editor"
        >
          <section className="flex flex-col gap-1.5" aria-label="Nodes">
            <h3 className="m-0 text-[10.5px] font-semibold uppercase tracking-wide text-muted-foreground">Nodes</h3>
            {diagram.nodes.length === 0 ? (
              <p className="m-0 text-[11px] text-muted-foreground" data-testid="diagram-nodes-empty">
                This diagram has no nodes.
              </p>
            ) : (
              <div className="flex flex-col gap-1.5">
                {diagram.nodes.map((node) => (
                  <div key={node.id} data-testid="diagram-node-row" data-node-id={node.id} className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setSelectedId(node.id)}
                      title={`${node.id} · (${node.x}, ${node.y})`}
                      className={`w-16 shrink-0 cursor-pointer truncate rounded-sm border px-1 py-1 text-left font-mono text-[10px] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring ${
                        selectedId === node.id ? 'border-input bg-accent text-foreground' : 'border-border bg-transparent text-muted-foreground hover:bg-accent/50'
                      }`}
                    >
                      {node.id}
                    </button>
                    <input
                      type="text"
                      data-testid="diagram-node-label"
                      data-node-id={node.id}
                      aria-label={`Label for node ${node.id}`}
                      value={node.label}
                      maxLength={MAX_DIAGRAM_LABEL_LENGTH}
                      onChange={(event) => onNodeLabel(node.id, event.target.value)}
                      className="h-6 min-w-0 flex-1 rounded-sm border border-border bg-background px-1.5 text-[11px] text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    />
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="mt-3 flex flex-col gap-1.5" aria-label="Edges">
            <h3 className="m-0 text-[10.5px] font-semibold uppercase tracking-wide text-muted-foreground">Edges</h3>
            {diagram.edges.length === 0 ? (
              <p className="m-0 text-[11px] text-muted-foreground" data-testid="diagram-edges-empty">
                No edges yet.
              </p>
            ) : (
              <div className="flex flex-col gap-1.5">
                {diagram.edges.map((edge) => (
                  <div key={edge.id} data-testid="diagram-edge-row" data-edge-id={edge.id} className="flex flex-col gap-1 rounded-sm border border-border p-1.5">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-muted-foreground" title={`${edge.from} → ${edge.to}`}>
                        {edge.from} → {edge.to}
                      </span>
                      <button
                        type="button"
                        data-testid="diagram-edge-remove"
                        data-edge-id={edge.id}
                        aria-label={`Remove edge ${edge.id}`}
                        title="Remove edge"
                        onClick={() => onRemoveEdge(edge.id)}
                        className="inline-flex h-5 shrink-0 cursor-pointer items-center justify-center rounded-sm border border-border px-1.5 text-[10px] text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring max-sm:h-8 max-sm:px-2"
                      >
                        Remove
                      </button>
                    </div>
                    <input
                      type="text"
                      data-testid="diagram-edge-label"
                      data-edge-id={edge.id}
                      aria-label={`Label for edge ${edge.id}`}
                      placeholder="Label (optional)"
                      value={edge.label ?? ''}
                      maxLength={MAX_DIAGRAM_LABEL_LENGTH}
                      onChange={(event) => onEdgeLabel(edge.id, event.target.value)}
                      className="h-6 min-w-0 w-full rounded-sm border border-border bg-background px-1.5 text-[11px] text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    />
                  </div>
                ))}
              </div>
            )}

            <div className="mt-1 flex flex-col gap-1.5 rounded-sm border border-border p-1.5" data-testid="diagram-add-edge">
              <div className="flex min-w-0 items-center gap-1.5">
                <select
                  data-testid="diagram-edge-from"
                  aria-label="Edge from node"
                  value={fromValue}
                  onChange={(event) => setAddFrom(event.target.value)}
                  disabled={nodeIds.length === 0}
                  className="h-6 min-w-0 flex-1 rounded-sm border border-border bg-background px-1 text-[11px] text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  {nodeIds.map((id) => (
                    <option key={id} value={id}>
                      {id}
                    </option>
                  ))}
                </select>
                <span aria-hidden className="text-[11px] text-muted-foreground">
                  →
                </span>
                <select
                  data-testid="diagram-edge-to"
                  aria-label="Edge to node"
                  value={toValue}
                  onChange={(event) => setAddTo(event.target.value)}
                  disabled={nodeIds.length === 0}
                  className="h-6 min-w-0 flex-1 rounded-sm border border-border bg-background px-1 text-[11px] text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  {nodeIds.map((id) => (
                    <option key={id} value={id}>
                      {id}
                    </option>
                  ))}
                </select>
              </div>
              <div className="flex min-w-0 items-center gap-1.5">
                <input
                  type="text"
                  data-testid="diagram-edge-new-label"
                  aria-label="New edge label"
                  placeholder="Label (optional)"
                  value={addLabel}
                  maxLength={MAX_DIAGRAM_LABEL_LENGTH}
                  onChange={(event) => setAddLabel(event.target.value)}
                  className="h-6 min-w-0 flex-1 rounded-sm border border-border bg-background px-1.5 text-[11px] text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                />
                <button
                  type="button"
                  data-testid="diagram-add-edge-button"
                  disabled={!fromValue || !toValue}
                  onClick={onAddEdge}
                  className="inline-flex h-6 shrink-0 cursor-pointer items-center rounded-sm border border-border bg-card px-2 text-[11px] font-medium text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 max-sm:h-8"
                >
                  Add edge
                </button>
              </div>
            </div>
          </section>
        </aside>
      </div>
    </div>
  )
}

export function DiagramJsonViewer({ manifest, file, text, textLoading, textError, onExport, errorTestId = 'artifact-viewer-error' }: DiagramJsonViewerProps) {
  if (textError) return <DiagramError message={textError} testId={errorTestId} />
  if (textLoading || text === null) {
    return (
      <div className="px-3 py-6 text-[12px] text-muted-foreground" data-testid="diagram-json-loading">
        Loading diagram…
      </div>
    )
  }
  let parsed: DiagramJson
  try {
    parsed = parseDiagramJson(text)
  } catch (err: unknown) {
    return <DiagramError message={errorMessage(err)} testId={errorTestId} />
  }
  return <DiagramEditor key={`${manifest.id}/${file.name}`} manifest={manifest} initial={parsed} onExport={onExport} />
}
