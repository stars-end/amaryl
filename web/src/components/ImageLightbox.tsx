/**
 * Full-screen lightbox shared by decision-card screenshot compare, session-widget
 * galleries, inline images and Mermaid diagrams. A raster image is already validated at
 * its source (https only); an SVG arrives sanitized (`sanitizeMermaidSvg`). This presents it
 * with zoom (Ctrl+wheel, pinch, buttons, double-click), pan (drag once zoomed), a close
 * control and Escape support.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Maximize2, Minus, Plus, RotateCcw, X } from 'lucide-react'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { cn } from '@/lib/utils'

export interface LightboxImage {
  src: string
  alt: string
  title: string
  caption?: string
}

/** A vector (Mermaid) subject: inert SVG markup rendered at its natural size and scaled as one unit. */
export interface LightboxDiagram {
  svg: string
  alt: string
  title: string
  caption?: string
}

export type LightboxSubject = LightboxImage | LightboxDiagram

export function isLightboxDiagram(subject: LightboxSubject | null): subject is LightboxDiagram {
  return subject !== null && 'svg' in subject
}

const MIN_SCALE = 1
const MAX_SCALE = 8
const round2 = (n: number) => Math.round(n * 100) / 100

function ZoomControls({
  scale,
  onZoom,
  onReset,
}: {
  scale: number
  onZoom: (factor: number) => void
  onReset: () => void
}) {
  const btn =
    'inline-flex size-8 cursor-pointer items-center justify-center rounded-md border border-border bg-background text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-default disabled:opacity-40'
  return (
    <div
      role="toolbar"
      aria-label="Lightbox zoom"
      data-testid="lightbox-zoom"
      data-scale={scale.toFixed(2)}
      className="absolute bottom-2.5 left-1/2 z-10 inline-flex -translate-x-1/2 items-center gap-1 rounded-md border border-border bg-background/95 p-1 shadow-[var(--shadow-popover)]"
    >
      <button
        type="button"
        className={btn}
        aria-label="Zoom out"
        onClick={() => onZoom(1 / 1.5)}
        disabled={scale <= MIN_SCALE + 1e-6}
      >
        <Minus className="size-4" />
      </button>
      <span className="min-w-10 text-center font-mono text-[11px] text-muted-foreground" aria-live="polite">
        {Math.round(scale * 100)}%
      </span>
      <button
        type="button"
        className={btn}
        aria-label="Zoom in"
        onClick={() => onZoom(1.5)}
        disabled={scale >= MAX_SCALE - 1e-6}
      >
        <Plus className="size-4" />
      </button>
      <button
        type="button"
        className={cn(btn, 'ml-1')}
        aria-label="Reset zoom"
        data-testid="lightbox-reset"
        onClick={onReset}
        disabled={scale <= MIN_SCALE + 1e-6}
      >
        <RotateCcw className="size-4" />
      </button>
    </div>
  )
}

export function ImageLightbox({
  open,
  onClose,
  testId,
  closeLabel = 'Close image',
  fallback = 'lightbox',
}: {
  open: LightboxSubject | null
  onClose: () => void
  testId: string
  closeLabel?: string
  /** Value recorded on the image when its source fails to load. */
  fallback?: string
}) {
  const [scale, setScale] = useState(1)
  const [offset, setOffset] = useState({ x: 0, y: 0 })
  const [dragging, setDragging] = useState(false)
  const drag = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null)
  const isDiagram = isLightboxDiagram(open)

  // Every new subject starts fitted; a pan or zoom never carries over to the next one.
  useEffect(() => {
    setScale(1)
    setOffset({ x: 0, y: 0 })
    setDragging(false)
    drag.current = null
  }, [open])

  const zoomBy = useCallback((factor: number) => {
    setScale((s) => Math.min(MAX_SCALE, Math.max(MIN_SCALE, round2(s * factor))))
  }, [])
  const reset = useCallback(() => {
    setScale(1)
    setOffset({ x: 0, y: 0 })
  }, [])

  const onWheel = useCallback(
    (e: React.WheelEvent<HTMLDivElement>) => {
      // A plain wheel still scrolls a tall fitted image; only Ctrl+wheel (a pinch trackpad
      // gesture reports ctrlKey too) zooms, as on any image viewer.
      if (!e.ctrlKey && !e.metaKey) return
      e.preventDefault()
      zoomBy(e.deltaY < 0 ? 1.15 : 1 / 1.15)
    },
    [zoomBy],
  )

  const onPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (scale <= 1 || e.button !== 0) return
      drag.current = { x: e.clientX, y: e.clientY, ox: offset.x, oy: offset.y }
      setDragging(true)
      e.currentTarget.setPointerCapture(e.pointerId)
    },
    [scale, offset],
  )
  const onPointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const d = drag.current
      if (!d) return
      setOffset({ x: d.ox + (e.clientX - d.x), y: d.oy + (e.clientY - d.y) })
    },
    [],
  )
  const onPointerUp = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    drag.current = null
    setDragging(false)
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
  }, [])

  return (
    <Dialog open={open !== null} onOpenChange={(o) => !o && onClose()}>
      {/* A flex column, not the dialog's grid: the stage takes what is left and the caption keeps
          its natural one-line height (a grid would split a fixed-height modal evenly between the two). */}
      <DialogContent
        showCloseButton={false}
        data-testid={testId}
        data-zoomed={scale > 1 || undefined}
        className={cn(
          'flex flex-col gap-0 overflow-hidden p-0 sm:max-w-[min(1200px,calc(100vw-2rem))]',
          'max-w-[min(1200px,calc(100vw-2rem))]',
          isDiagram ? 'h-[min(85vh,900px)]' : 'max-h-[calc(100dvh-2rem)]',
        )}
        onWheel={onWheel}
      >
        {open && (
          <>
            <DialogTitle className="sr-only">{open.title}</DialogTitle>
            <DialogDescription className="sr-only">
              {isDiagram
                ? 'Diagram. Ctrl and scroll, or use the buttons, to zoom; drag to pan; Escape closes.'
                : 'Image. Ctrl and scroll, or use the buttons, to zoom; drag to pan; Escape closes.'}
            </DialogDescription>
            {/* The stage is the positioning context for the zoom toolbar, so the toolbar can only
                overlay media, never the caption strip below it. Its floor keeps the toolbar clear of
                a tiny thumbnail. */}
            <div
              className={cn(
                'relative touch-none select-none overflow-hidden bg-muted',
                isDiagram ? 'min-h-[12rem] flex-1' : 'max-h-[85vh] shrink-0',
              )}
              data-testid={`${testId}-stage`}
            >
              <div
                className={cn('grid w-full place-items-center overflow-hidden', isDiagram ? 'h-full min-h-0' : 'max-h-[85vh] min-h-[6rem]')}
                style={{
                  transform: `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${scale})`,
                  transition: dragging ? 'none' : 'transform 120ms ease-out',
                  cursor: scale > 1 ? (dragging ? 'grabbing' : 'grab') : 'default',
                }}
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
                onPointerCancel={onPointerUp}
                onDoubleClick={() => (scale > 1 ? reset() : zoomBy(2))}
              >
                {isDiagram && open ? (
                  <div
                    data-testid={`${testId}-diagram`}
                    className="grid min-h-0 place-items-center p-4 [&_svg]:h-auto [&_svg]:max-h-full [&_svg]:max-w-full"
                    // Sanitized by the caller (sanitizeMermaidSvg): no scripts, handlers or foreign URLs.
                    dangerouslySetInnerHTML={{ __html: open.svg }}
                  />
                ) : (
                  <img
                    src={(open as LightboxImage).src}
                    alt={open.alt}
                    loading="lazy"
                    decoding="async"
                    referrerPolicy="no-referrer"
                    draggable={false}
                    onError={(e) => {
                      const el = e.currentTarget
                      el.onerror = null
                      el.removeAttribute('src')
                      el.setAttribute('data-fallback', fallback)
                      el.alt = open.alt
                    }}
                    className="mx-auto block max-h-[85vh] w-auto max-w-full object-contain"
                  />
                )}
              </div>
              <ZoomControls scale={scale} onZoom={zoomBy} onReset={reset} />
            </div>
            {open.caption && (
              <p
                data-testid={`${testId}-caption`}
                className="shrink-0 border-t border-border px-4 py-2.5 text-xs text-muted-foreground"
              >
                {open.caption}
              </p>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label={closeLabel}
              className="absolute top-2.5 right-2.5 z-10 inline-flex size-8 cursor-pointer items-center justify-center rounded-md border border-border bg-background text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              <X className="size-4" />
            </button>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}

/** The affordance overlaid on a thumbnail or diagram that opens the lightbox. */
export function LightboxHint({ label = 'Open in lightbox' }: { label?: string }) {
  return (
    <span
      aria-hidden
      data-testid="lightbox-hint"
      title={label}
      className="pointer-events-none absolute top-1.5 right-1.5 inline-flex size-6 items-center justify-center rounded-md border border-border/60 bg-background/85 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100"
    >
      <Maximize2 className="size-3.5" />
    </span>
  )
}
