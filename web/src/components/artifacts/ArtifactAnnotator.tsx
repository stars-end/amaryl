/**
 * Annotate mode for the artifact viewer: image pins/boxes and Markdown
 * highlight-comments, with a list, delete and Send to draft.
 *
 * The geometry and offset math live in `lib/annotationGeometry.ts`; this file
 * only turns gestures and selections into those targets. Nothing here sends:
 * Send to draft calls `onSendDraft`, which validates and queues a composer
 * draft through the viewer's callback.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import type {
  Annotation,
  HtmlElementTarget,
  ImageBoxTarget,
  ImagePinTarget,
  MarkdownHighlightTarget,
  VideoFrameTarget,
} from '@/lib/annotations'
import { SandboxedArtifactFrame } from '@/components/artifacts/SandboxedArtifactFrame'
import type { ArtifactDraft, ArtifactError } from '@/lib/artifactMessages'
import {
  fittedImageRect,
  highlightFromOffsets,
  highlightFromSelection,
  highlightSegments,
  normalizeImageBox,
  normalizeImagePoint,
  type Rect,
} from '@/lib/annotationGeometry'
import type { ArtifactFile, ArtifactManifest } from '@/lib/artifactsGallery'
import { uploadArtifactFrame } from '../../api'

export type AnnotationDraft =
  | { kind: 'image_pin'; target: ImagePinTarget }
  | { kind: 'image_box'; target: ImageBoxTarget }
  | { kind: 'md_highlight'; target: MarkdownHighlightTarget }
  | { kind: 'html_element'; target: HtmlElementTarget }
  | { kind: 'video_frame'; target: VideoFrameTarget }

export interface ArtifactAnnotatorProps {
  manifest: ArtifactManifest
  file: ArtifactFile
  text: string | null
  textLoading: boolean
  textError: string | null
  annotations: Annotation[]
  onAddAnnotation: (draft: AnnotationDraft) => void
  onCommentChange: (id: string, comment: string) => void
  onDeleteAnnotation: (id: string) => void
  onSendDraft: () => void
  canSend: boolean
  sendNote: string | null
  /** A runtime error, console.error, rejection or CSP violation raised inside the HTML frame. */
  onArtifactError?: (error: ArtifactError) => void
  /** An unsent draft the HTML frame handed to `window.amaryl.sendDraft`. */
  onArtifactDraft?: (draft: ArtifactDraft) => void
}

const IMAGE_KINDS: ReadonlySet<string> = new Set(['png', 'jpeg', 'webp'])
const VIDEO_KINDS: ReadonlySet<string> = new Set(['mp4', 'webm', 'mov'])
const DRAG_THRESHOLD = 4
const KEYBOARD_BOX = 0.2

function fileSrc(manifest: ArtifactManifest, file: ArtifactFile): string {
  return `/api/artifacts/${encodeURIComponent(manifest.id)}/files/${encodeURIComponent(file.name)}`
}

function frameFileSrc(manifest: ArtifactManifest, frameFile: string): string {
  return `/api/artifacts/${encodeURIComponent(manifest.id)}/frames/${encodeURIComponent(frameFile)}`
}

function formatCoord(value: number): string {
  return String(Number(value.toFixed(4)))
}

function formatTime(value: number): string {
  return `${String(Number(value.toFixed(3)))}s`
}

function annotationLabel(annotation: Annotation): string {
  switch (annotation.kind) {
    case 'image_pin':
      return `image_pin (${formatCoord(annotation.target.x)}, ${formatCoord(annotation.target.y)})`
    case 'image_box': {
      const { x, y, w, h } = annotation.target
      return `image_box (${formatCoord(x)}, ${formatCoord(y)}, ${formatCoord(w)}, ${formatCoord(h)})`
    }
    case 'md_highlight': {
      const { startOffset, endOffset, quote } = annotation.target
      const flat = quote.replace(/\s+/g, ' ')
      const shown = flat.length > 48 ? `${flat.slice(0, 47)}…` : flat
      return `md_highlight ${startOffset}–${endOffset} ${JSON.stringify(shown)}`
    }
    case 'html_element':
      return `html_element ${annotation.target.selector}`
    case 'video_frame':
      return `video_frame ${formatTime(annotation.target.timeSec)} ${annotation.target.frameFile}`
    case 'code_line':
      return `code_line ${annotation.target.file}:${annotation.target.line} (${annotation.target.side})`
    case 'review_global':
      return 'review_global'
  }
}

function sameRect(a: Rect | null, b: Rect): boolean {
  return a !== null && a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height
}

function ImageAnnotationWorkspace({
  manifest,
  file,
  annotations,
  onAddAnnotation,
  onCommentChange,
  onDeleteAnnotation,
  onSendDraft,
  canSend,
  sendNote,
}: Omit<ArtifactAnnotatorProps, 'text' | 'textLoading' | 'textError'>) {
  const stageRef = useRef<HTMLDivElement>(null)
  const frameRef = useRef<HTMLDivElement>(null)
  const imgRef = useRef<HTMLImageElement>(null)
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null)
  const [contentRect, setContentRect] = useState<Rect | null>(null)
  const [dragPreview, setDragPreview] = useState<ImageBoxTarget | null>(null)
  const [cursor, setCursor] = useState<ImagePinTarget>({ x: 0.5, y: 0.5 })
  const [showCursor, setShowCursor] = useState(false)
  const dragRef = useRef<{ pointerId: number; startClientX: number; startClientY: number; moved: boolean } | null>(null)
  const src = fileSrc(manifest, file)

  const viewportContentRect = (): Rect | null => {
    const img = imgRef.current
    if (!img) return null
    const imageRect = img.getBoundingClientRect()
    if (imageRect.width <= 0 || imageRect.height <= 0) return null
    const naturalSize =
      img.naturalWidth > 0 && img.naturalHeight > 0
        ? { width: img.naturalWidth, height: img.naturalHeight }
        : null
    return fittedImageRect(
      { left: imageRect.left, top: imageRect.top, width: imageRect.width, height: imageRect.height },
      naturalSize,
    )
  }

  const syncNatural = () => {
    const img = imgRef.current
    if (!img || img.naturalWidth <= 0 || img.naturalHeight <= 0) return
    const width = img.naturalWidth
    const height = img.naturalHeight
    setNatural((previous) =>
      previous && previous.width === width && previous.height === height ? previous : { width, height },
    )
  }

  const measure = () => {
    // The frame is the tight wrapper around the <img>; measuring inside it keeps
    // the overlay pinned to the image no matter where the centering stage moves
    // the frame (for example when the phone's Annotations panel grows).
    const frame = frameRef.current
    const rect = viewportContentRect()
    if (!frame || !rect) {
      setContentRect(null)
      return
    }
    const frameRect = frame.getBoundingClientRect()
    const local: Rect = {
      left: rect.left - frameRect.left + frame.scrollLeft,
      top: rect.top - frameRect.top + frame.scrollTop,
      width: rect.width,
      height: rect.height,
    }
    setContentRect((previous) => (sameRect(previous, local) ? previous : local))
  }

  useEffect(() => {
    setNatural(null)
    setContentRect(null)
    syncNatural()
    measure()
    const stage = stageRef.current
    const frame = frameRef.current
    const img = imgRef.current
    const onResize = () => measure()
    window.addEventListener('resize', onResize)
    let observer: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => measure())
      if (stage) observer.observe(stage)
      if (frame) observer.observe(frame)
      if (img) observer.observe(img)
    }
    return () => {
      window.removeEventListener('resize', onResize)
      observer?.disconnect()
    }
    // `src` is the image identity; layout changes are observed, not re-subscribed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src])

  const clearDrag = () => {
    dragRef.current = null
    setDragPreview(null)
  }

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return
    const rect = viewportContentRect()
    if (!rect) return
    // A click in the stage's padding is not on the image.
    if (
      event.clientX < rect.left ||
      event.clientX > rect.left + rect.width ||
      event.clientY < rect.top ||
      event.clientY > rect.top + rect.height
    ) {
      return
    }
    event.preventDefault()
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      /* pointer capture is best-effort */
    }
    stageRef.current?.focus({ preventScroll: true })
    setShowCursor(false)
    dragRef.current = {
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      moved: false,
    }
  }

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    if (!drag.moved && Math.hypot(event.clientX - drag.startClientX, event.clientY - drag.startClientY) > DRAG_THRESHOLD) {
      drag.moved = true
    }
    if (!drag.moved) return
    const rect = viewportContentRect()
    if (!rect) return
    setDragPreview(normalizeImageBox(rect, drag.startClientX, drag.startClientY, event.clientX, event.clientY))
  }

  const onPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    try {
      event.currentTarget.releasePointerCapture(event.pointerId)
    } catch {
      /* pointer capture is best-effort */
    }
    const moved = drag.moved
    const rect = viewportContentRect()
    clearDrag()
    if (!rect) return
    if (!moved) {
      const point = normalizeImagePoint(rect, event.clientX, event.clientY)
      if (point) onAddAnnotation({ kind: 'image_pin', target: point })
      return
    }
    const box = normalizeImageBox(rect, drag.startClientX, drag.startClientY, event.clientX, event.clientY)
    if (box) onAddAnnotation({ kind: 'image_box', target: box })
  }

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const consume = () => {
      // The app's global shortcuts (b = Home, ...) must not fire while the
      // annotation surface is taking keys.
      event.preventDefault()
      event.stopPropagation()
    }
    const step = event.shiftKey ? 0.05 : 0.01
    const clamp = (value: number) => Math.min(1, Math.max(0, Math.round(value * 10_000) / 10_000))
    let dx = 0
    let dy = 0
    if (event.key === 'ArrowLeft') dx = -step
    else if (event.key === 'ArrowRight') dx = step
    else if (event.key === 'ArrowUp') dy = -step
    else if (event.key === 'ArrowDown') dy = step
    if (dx !== 0 || dy !== 0) {
      consume()
      setShowCursor(true)
      setCursor((previous) => ({ x: clamp(previous.x + dx), y: clamp(previous.y + dy) }))
      return
    }
    if (event.key === 'Enter' || event.key === ' ') {
      consume()
      onAddAnnotation({ kind: 'image_pin', target: { x: cursor.x, y: cursor.y } })
      return
    }
    if (event.key === 'b' || event.key === 'B') {
      consume()
      const x = clamp(Math.min(cursor.x - KEYBOARD_BOX / 2, 1 - KEYBOARD_BOX))
      const y = clamp(Math.min(cursor.y - KEYBOARD_BOX / 2, 1 - KEYBOARD_BOX))
      onAddAnnotation({ kind: 'image_box', target: { x, y, w: KEYBOARD_BOX, h: KEYBOARD_BOX } })
    }
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden md:flex-row" data-testid="artifact-annotator">
      <div
        ref={stageRef}
        className="relative flex min-h-0 min-w-0 flex-1 touch-none items-center justify-center overflow-auto bg-muted p-3 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        data-testid="artifact-annotate-image-stage"
        role="group"
        aria-label="Image annotation surface. Click the image to add a pin, drag to add a box. Keyboard: arrow keys move the cursor, Enter adds a pin, B adds a box."
        tabIndex={0}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={clearDrag}
        onKeyDown={onKeyDown}
        onFocus={() => setShowCursor(true)}
        onBlur={() => setShowCursor(false)}
      >
        <div
          ref={frameRef}
          data-testid="artifact-annotate-image-frame"
          className="relative max-h-full max-w-full shrink-0"
          style={natural ? { aspectRatio: `${natural.width} / ${natural.height}` } : undefined}
        >
          <img
            ref={imgRef}
            src={src}
            alt={manifest.title}
            title={file.name}
            data-testid="artifact-viewer-image"
            data-file={file.name}
            loading="lazy"
            decoding="async"
            referrerPolicy="no-referrer"
            draggable={false}
            onLoad={() => {
              syncNatural()
              measure()
            }}
            className={
              natural
                ? 'block h-full w-full select-none object-contain'
                : 'block max-h-full max-w-full select-none object-contain'
            }
          />
          {contentRect && (
            <div
              className="pointer-events-none absolute"
              data-testid="artifact-annotate-overlay"
              style={{
                left: contentRect.left,
                top: contentRect.top,
                width: contentRect.width,
                height: contentRect.height,
              }}
            >
              {dragPreview && (
                <div
                  data-testid="annotation-drag-preview"
                  className="absolute border-2 border-dashed border-primary bg-accent/30"
                  style={{
                    left: `${dragPreview.x * 100}%`,
                    top: `${dragPreview.y * 100}%`,
                    width: `${dragPreview.w * 100}%`,
                    height: `${dragPreview.h * 100}%`,
                  }}
                />
              )}
              {annotations.map((annotation, index) => {
                if (annotation.kind === 'image_pin') {
                  return (
                    <span
                      key={annotation.id}
                      data-testid="annotation-pin"
                      data-annotation-id={annotation.id}
                      data-x={annotation.target.x}
                      data-y={annotation.target.y}
                      className="absolute inline-flex size-5 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border border-primary bg-primary text-[10px] font-bold text-primary-foreground shadow-[var(--shadow-popover)]"
                      style={{ left: `${annotation.target.x * 100}%`, top: `${annotation.target.y * 100}%` }}
                    >
                      {index + 1}
                    </span>
                  )
                }
                if (annotation.kind === 'image_box') {
                  return (
                    <span
                      key={annotation.id}
                      data-testid="annotation-box"
                      data-annotation-id={annotation.id}
                      data-x={annotation.target.x}
                      data-y={annotation.target.y}
                      data-w={annotation.target.w}
                      data-h={annotation.target.h}
                      className="absolute border-2 border-primary bg-accent/30"
                      style={{
                        left: `${annotation.target.x * 100}%`,
                        top: `${annotation.target.y * 100}%`,
                        width: `${annotation.target.w * 100}%`,
                        height: `${annotation.target.h * 100}%`,
                      }}
                    >
                      <span className="absolute -top-5 left-0 inline-flex size-5 items-center justify-center rounded-full border border-primary bg-primary text-[10px] font-bold text-primary-foreground">
                        {index + 1}
                      </span>
                    </span>
                  )
                }
                return null
              })}
              {showCursor && (
                <span
                  data-testid="annotation-keyboard-cursor"
                  className="absolute inline-flex size-4 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border border-dashed border-primary bg-card text-[10px] font-bold text-foreground"
                  style={{ left: `${cursor.x * 100}%`, top: `${cursor.y * 100}%` }}
                >
                  +
                </span>
              )}
            </div>
          )}
        </div>
      </div>
      <AnnotationPanel
        annotations={annotations}
        onCommentChange={onCommentChange}
        onDeleteAnnotation={onDeleteAnnotation}
        onSendDraft={onSendDraft}
        canSend={canSend}
        sendNote={sendNote}
        help="Click the image for a pin, drag for a box. Keyboard: arrows move, Enter pins, B boxes."
      />
    </div>
  )
}

function TextAnnotationWorkspace({
  text,
  textLoading,
  textError,
  annotations,
  onAddAnnotation,
  onCommentChange,
  onDeleteAnnotation,
  onSendDraft,
  canSend,
  sendNote,
}: Pick<ArtifactAnnotatorProps, 'text' | 'textLoading' | 'textError' | 'annotations' | 'onAddAnnotation' | 'onCommentChange' | 'onDeleteAnnotation' | 'onSendDraft' | 'canSend' | 'sendNote'>) {
  const preRef = useRef<HTMLPreElement>(null)

  const captureSelection = () => {
    const root = preRef.current
    const source = text
    if (!root || source == null || textLoading) return
    const selection = window.getSelection()
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return
    const range = selection.getRangeAt(0)
    if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return
    const nodes: Text[] = []
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    let node = walker.nextNode()
    while (node) {
      if (node.nodeType === Node.TEXT_NODE) nodes.push(node as Text)
      node = walker.nextNode()
    }
    const startIndex = nodes.indexOf(range.startContainer as Text)
    const endIndex = nodes.indexOf(range.endContainer as Text)
    let target: MarkdownHighlightTarget | null = null
    if (startIndex >= 0 && endIndex >= 0) {
      target = highlightFromSelection(
        source,
        nodes.map((textNode) => textNode.nodeValue ?? ''),
        startIndex,
        range.startOffset,
        endIndex,
        range.endOffset,
      )
    }
    if (!target) {
      // A selection can end on an element boundary (for example select-all); measure
      // the prefix text through a Range, which stays source-relative across mark splits.
      const startRange = document.createRange()
      startRange.selectNodeContents(root)
      startRange.setEnd(range.startContainer, range.startOffset)
      const endRange = document.createRange()
      endRange.selectNodeContents(root)
      endRange.setEnd(range.endContainer, range.endOffset)
      target = highlightFromOffsets(source, startRange.toString().length, endRange.toString().length)
    }
    if (!target) return
    selection.removeAllRanges()
    onAddAnnotation({ kind: 'md_highlight', target })
  }

  const highlights = annotations.filter(
    (annotation): annotation is Extract<Annotation, { kind: 'md_highlight' }> => annotation.kind === 'md_highlight',
  )
  const segments = highlightSegments(
    text ?? '',
    highlights.map((annotation) => ({
      id: annotation.id,
      startOffset: annotation.target.startOffset,
      endOffset: annotation.target.endOffset,
    })),
  )

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden md:flex-row" data-testid="artifact-annotator">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden" data-testid="artifact-annotate-text-stage">
        {textError ? (
          <div
            className="m-3 self-start rounded-md border border-[var(--risk-border)] bg-[var(--risk-bg)] px-3 py-2 text-[12px] text-foreground"
            role="alert"
            data-testid="artifact-viewer-error"
          >
            {textError}
          </div>
        ) : (
          <pre
            ref={preRef}
            tabIndex={0}
            aria-label="Text annotation surface. Select text to add a highlight and comment, then add a comment; Ctrl+Enter adds it, or focus Highlight selection."
            onMouseUp={captureSelection}
            onTouchEnd={captureSelection}
            onKeyDown={(event) => {
              // While the text surface has focus the app's single-key shortcuts (b = Home,
              // ...) must not navigate away from the selection being made.
              if (event.key !== 'Escape' && event.key !== 'Tab') event.stopPropagation()
              if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
                event.preventDefault()
                captureSelection()
              }
            }}
            className="m-0 min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words p-3 font-mono text-[12px] leading-5 text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            data-testid="artifact-viewer-text"
          >
            {textLoading
              ? 'Loading…'
              : segments.map((segment) =>
                  segment.ids.length > 0 ? (
                    <mark
                      key={`${segment.startOffset}-${segment.endOffset}`}
                      data-testid="artifact-viewer-md-highlight"
                      data-annotation-ids={segment.ids.join(' ')}
                      data-start-offset={segment.startOffset}
                      data-end-offset={segment.endOffset}
                      className="rounded-sm bg-accent text-foreground underline decoration-[var(--color-accent-ink)] decoration-2 underline-offset-2"
                    >
                      {segment.text}
                    </mark>
                  ) : (
                    <span key={`text-${segment.startOffset}-${segment.endOffset}`}>{segment.text}</span>
                  ),
                )}
          </pre>
        )}
      </div>
      <AnnotationPanel
        annotations={annotations}
        onCommentChange={onCommentChange}
        onDeleteAnnotation={onDeleteAnnotation}
        onSendDraft={onSendDraft}
        canSend={canSend}
        sendNote={sendNote}
        action={
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="h-6 px-2 text-[11px] max-sm:h-8"
            data-testid="annotations-highlight-selection"
            title="Select text in the artifact, then add a highlight comment. Selecting text also opens a comment field."
            // Keep the browser selection alive while the click lands on this button.
            onMouseDown={(event) => event.preventDefault()}
            onClick={captureSelection}
          >
            Highlight selection
          </Button>
        }
        help="Select text to add a highlight, then write a comment."
      />
    </div>
  )
}

function VideoAnnotationWorkspace({
  manifest,
  file,
  annotations,
  onAddAnnotation,
  onCommentChange,
  onDeleteAnnotation,
  onSendDraft,
  canSend,
  sendNote,
}: Omit<ArtifactAnnotatorProps, 'text' | 'textLoading' | 'textError'>) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const [paused, setPaused] = useState(true)
  const [ready, setReady] = useState(false)
  const [seeking, setSeeking] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [captureNote, setCaptureNote] = useState<string | null>(null)
  const [frameUrls, setFrameUrls] = useState<Record<string, string>>({})
  const frameUrlsRef = useRef<Map<string, string>>(new Map())
  const generationRef = useRef(0)
  const src = fileSrc(manifest, file)

  // A new video starts from scratch: its own readiness, paused state, note and
  // frame previews. Object URLs from the previous video are revoked here and
  // again on unmount.
  useEffect(() => {
    generationRef.current += 1
    setReady(false)
    setPaused(true)
    setSeeking(false)
    setUploading(false)
    setCaptureNote(null)
    for (const url of frameUrlsRef.current.values()) URL.revokeObjectURL(url)
    frameUrlsRef.current.clear()
    setFrameUrls({})
    return () => {
      generationRef.current += 1
      for (const url of frameUrlsRef.current.values()) URL.revokeObjectURL(url)
      frameUrlsRef.current.clear()
    }
  }, [src])

  const syncReady = () => {
    const video = videoRef.current
    if (!video) return
    setReady(video.readyState >= 2)
    setSeeking(video.seeking)
  }

  const deleteAnnotation = (id: string) => {
    const target = annotations.find((annotation) => annotation.id === id)
    if (target?.kind === 'video_frame') {
      const frameFile = target.target.frameFile
      const stillUsed = annotations.some(
        (annotation) => annotation.id !== id && annotation.kind === 'video_frame' && annotation.target.frameFile === frameFile,
      )
      if (!stillUsed) {
        const url = frameUrlsRef.current.get(frameFile)
        if (url) {
          URL.revokeObjectURL(url)
          frameUrlsRef.current.delete(frameFile)
          setFrameUrls(Object.fromEntries(frameUrlsRef.current))
        }
      }
    }
    onDeleteAnnotation(id)
  }

  const canCapture = paused && ready && !seeking && !uploading

  const captureFrame = () => {
    const video = videoRef.current
    if (!video || uploading) return
    if (!canCapture || video.readyState < 2 || video.seeking || !video.paused) {
      setCaptureNote('Pause the video and wait for the frame to settle.')
      return
    }
    const width = video.videoWidth
    const height = video.videoHeight
    if (!width || !height) {
      setCaptureNote('The video frame is not ready yet.')
      return
    }
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const context = canvas.getContext('2d')
    if (!context) {
      setCaptureNote('Could not draw the video frame.')
      return
    }
    context.drawImage(video, 0, 0, width, height)
    const timeSec = Number.isFinite(video.currentTime) && video.currentTime >= 0 ? video.currentTime : 0
    const generation = generationRef.current
    setUploading(true)
    setCaptureNote(null)
    canvas.toBlob((blob) => {
      if (generation !== generationRef.current) return
      if (!blob) {
        setUploading(false)
        setCaptureNote('Could not encode the video frame as PNG.')
        return
      }
      uploadArtifactFrame(manifest.id, blob)
        .then((descriptor) => {
          if (generation !== generationRef.current) return
          const frameFile = descriptor.frameFile
          if (!frameUrlsRef.current.has(frameFile)) {
            const url = URL.createObjectURL(blob)
            frameUrlsRef.current.set(frameFile, url)
            setFrameUrls(Object.fromEntries(frameUrlsRef.current))
          }
          onAddAnnotation({ kind: 'video_frame', target: { timeSec, frameFile } })
        })
        .catch((err: unknown) => {
          if (generation !== generationRef.current) return
          setCaptureNote(err instanceof Error ? err.message : String(err))
        })
        .finally(() => {
          if (generation === generationRef.current) setUploading(false)
        })
    }, 'image/png')
  }

  const statusText = !paused
    ? 'Playing — pause the video to comment on a frame.'
    : seeking
      ? 'Seeking — wait for the frame to settle.'
      : !ready
        ? 'Loading the video frame…'
        : 'Paused — add a comment on this frame.'

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden md:flex-row" data-testid="artifact-annotator">
      <div
        className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
        data-testid="artifact-annotate-video-stage"
      >
        <div
          className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-card px-3 py-1.5"
          data-testid="artifact-annotate-video-bar"
        >
          <p
            className="m-0 min-w-0 flex-1 text-[11px] leading-4 text-muted-foreground"
            role="status"
            data-testid="artifact-annotate-video-status"
          >
            {statusText}
          </p>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="h-6 shrink-0 whitespace-nowrap px-2 text-[11px] max-sm:h-8"
            data-testid="annotations-add-frame"
            disabled={!canCapture}
            title={
              !paused
                ? 'Pause the video to comment on a frame.'
                : seeking
                  ? 'Wait for the video to finish seeking.'
                  : !ready
                    ? 'The video frame is still loading.'
                    : uploading
                      ? 'Capturing the paused frame…'
                      : 'Upload the paused frame and add a comment anchored to it.'
            }
            onClick={captureFrame}
          >
            {uploading ? 'Capturing…' : 'Comment on frame'}
          </Button>
        </div>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-2 overflow-auto bg-muted p-3">
          <video
            ref={videoRef}
            src={src}
            controls
            preload="metadata"
            playsInline
            title={file.name}
            data-testid="artifact-annotate-video"
            data-file={file.name}
            onLoadedMetadata={syncReady}
            onLoadedData={syncReady}
            onCanPlay={syncReady}
            onCanPlayThrough={syncReady}
            onPlaying={syncReady}
            onWaiting={syncReady}
            onStalled={syncReady}
            onSeeking={() => {
              syncReady()
              setSeeking(true)
            }}
            onSeeked={() => {
              setSeeking(false)
              syncReady()
            }}
            onPlay={() => {
              setPaused(false)
              syncReady()
            }}
            onPause={() => {
              setPaused(true)
              syncReady()
            }}
            className="max-h-full max-w-full bg-black object-contain"
          />
          {captureNote && (
            <div
              className="max-w-full rounded-md border border-[var(--risk-border)] bg-[var(--risk-bg)] px-3 py-2 text-[12px] text-foreground"
              role="alert"
              data-testid="artifact-annotate-video-error"
            >
              {captureNote}
            </div>
          )}
        </div>
      </div>
      <AnnotationPanel
        annotations={annotations}
        onCommentChange={onCommentChange}
        onDeleteAnnotation={deleteAnnotation}
        onSendDraft={onSendDraft}
        canSend={canSend}
        sendNote={sendNote}
        videoFrameUrls={frameUrls}
        videoFrameSrc={(frameFile) => frameFileSrc(manifest, frameFile)}
        help="Pause the video to comment on a frame. The paused frame is uploaded and attached to your comment."
      />
    </div>
  )
}

function HtmlAnnotationWorkspace({
  manifest,
  file,
  annotations,
  onAddAnnotation,
  onCommentChange,
  onDeleteAnnotation,
  onSendDraft,
  canSend,
  sendNote,
  onArtifactError,
  onArtifactDraft,
}: Omit<ArtifactAnnotatorProps, 'text' | 'textLoading' | 'textError'>) {
  const htmlAnnotations = annotations.filter(
    (annotation): annotation is Extract<Annotation, { kind: 'html_element' }> => annotation.kind === 'html_element',
  )
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden md:flex-row" data-testid="artifact-annotator">
      <div
        className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
        data-testid="artifact-annotate-html-stage"
      >
        <p
          className="m-0 shrink-0 border-b border-border bg-muted px-3 py-1.5 text-[11px] leading-4 text-muted-foreground"
          role="status"
          data-testid="artifact-annotate-html-status"
        >
          Annotate mode · prototype clicks are paused — click any element to anchor a note
        </p>
        <div
          className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
          data-testid="artifact-annotate-html-frame"
        >
          <SandboxedArtifactFrame
            artifactId={manifest.id}
            fileName={file.name}
            title={manifest.title}
            className="min-h-0 flex-1"
            annotate
            onArtifactError={onArtifactError}
            onArtifactDraft={onArtifactDraft}
            onAnnotatePick={(pick) => {
              onAddAnnotation({
                kind: 'html_element',
                target: { selector: pick.selector, outerText: pick.outerText, box: pick.box },
              })
            }}
          />
          {htmlAnnotations.length > 0 && (
            <div
              className="pointer-events-none absolute inset-0 overflow-hidden"
              data-testid="artifact-annotate-html-overlay"
            >
              {htmlAnnotations.map((annotation, index) => (
                <span
                  key={annotation.id}
                  data-testid="annotation-html-box"
                  data-annotation-id={annotation.id}
                  data-selector={annotation.target.selector}
                  className="absolute border-2 border-primary bg-accent/20"
                  style={{
                    left: `${annotation.target.box.x * 100}%`,
                    top: `${annotation.target.box.y * 100}%`,
                    width: `${annotation.target.box.w * 100}%`,
                    height: `${annotation.target.box.h * 100}%`,
                  }}
                >
                  <span className="absolute -top-5 left-0 inline-flex size-5 items-center justify-center rounded-full border border-primary bg-primary text-[10px] font-bold text-primary-foreground">
                    {index + 1}
                  </span>
                </span>
              ))}
            </div>
          )}
        </div>
      </div>
      <AnnotationPanel
        annotations={annotations}
        onCommentChange={onCommentChange}
        onDeleteAnnotation={onDeleteAnnotation}
        onSendDraft={onSendDraft}
        canSend={canSend}
        sendNote={sendNote}
        help="Click an element in the prototype to anchor an annotation, then write a comment."
      />
    </div>
  )
}

function AnnotationPanel({
  annotations,
  onCommentChange,
  onDeleteAnnotation,
  onSendDraft,
  canSend,
  sendNote,
  action,
  help,
  videoFrameUrls,
  videoFrameSrc,
}: {
  annotations: Annotation[]
  onCommentChange: (id: string, comment: string) => void
  onDeleteAnnotation: (id: string) => void
  onSendDraft: () => void
  canSend: boolean
  sendNote: string | null
  action?: ReactNode
  help: string
  videoFrameUrls?: Record<string, string>
  videoFrameSrc?: (frameFile: string) => string
}) {
  return (
    <aside
      className="flex h-[45%] min-h-0 min-w-0 shrink-0 flex-col overflow-hidden border-t border-border bg-card md:h-auto md:w-[300px] md:border-t-0 md:border-l"
      aria-label="Annotations"
      data-testid="artifact-annotations-panel"
    >
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border px-3 py-1.5" data-testid="annotations-panel-header">
        <h3 className="min-w-0 flex-1 truncate text-[12px] font-semibold text-foreground">
          Annotations{' '}
          <span className="tabular-nums text-muted-foreground" data-testid="annotations-count">
            {annotations.length}
          </span>
        </h3>
        {action}
        <Button
          type="button"
          variant="default"
          size="sm"
          className="h-6 shrink-0 whitespace-nowrap px-2 text-[11px] max-sm:h-8"
          data-testid="annotations-send-draft"
          disabled={!canSend}
          title={
            canSend
              ? "Draft these annotations into the owning session's composer. Nothing is sent until you press Send."
              : 'Add a comment to every annotation before drafting.'
          }
          onClick={onSendDraft}
        >
          Send to draft
        </Button>
      </div>
      {sendNote && (
        <div
          className="mx-3 mt-2 rounded-md border border-border bg-muted px-2.5 py-1.5 text-[11.5px] text-muted-foreground"
          role="status"
          data-testid="annotations-send-note"
        >
          {sendNote}
        </div>
      )}
      {annotations.length === 0 ? (
        <p className="m-0 min-h-0 flex-1 overflow-y-auto px-3 py-3 text-[11.5px] text-muted-foreground" data-testid="annotations-empty">
          {help}
        </p>
      ) : (
        <>
          <ol className="m-0 min-h-0 flex-1 list-none overflow-y-auto p-2" aria-label="Annotation list" data-testid="annotation-list">
            {annotations.map((annotation, index) => (
              <li
                key={annotation.id}
                data-testid="annotation-item"
                data-kind={annotation.kind}
                data-annotation-id={annotation.id}
                data-created-at={annotation.createdAt}
                data-frame-file={annotation.kind === 'video_frame' ? annotation.target.frameFile : undefined}
                className="mb-1.5 rounded-md border border-border bg-background p-2 last:mb-0"
              >
                <div className="flex items-start gap-1.5">
                  <span className="mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-primary text-[10px] font-semibold tabular-nums text-primary-foreground">
                    {index + 1}
                  </span>
                  <div className="min-w-0 flex-1">
                    {annotation.kind === 'video_frame' ? (
                      <div className="mb-1.5 flex items-center gap-2" data-testid="annotation-frame">
                        <img
                          src={videoFrameUrls?.[annotation.target.frameFile] ?? videoFrameSrc?.(annotation.target.frameFile) ?? ''}
                          alt={`Frame at ${formatTime(annotation.target.timeSec)}`}
                          title={annotation.target.frameFile}
                          data-frame-file={annotation.target.frameFile}
                          data-testid="annotation-frame-thumbnail"
                          className="h-12 w-20 shrink-0 rounded-sm border border-border bg-black object-contain"
                        />
                        <div className="min-w-0 flex-1">
                          <div
                            className="truncate text-[11px] font-medium text-foreground"
                            title={annotation.target.frameFile}
                            data-frame-file={annotation.target.frameFile}
                            data-testid="annotation-frame-time"
                          >
                            Frame at {formatTime(annotation.target.timeSec)}
                          </div>
                          <div
                            className="truncate font-mono text-[10px] text-muted-foreground"
                            title={annotation.target.frameFile}
                            data-frame-file={annotation.target.frameFile}
                          >
                            {annotation.target.frameFile}
                          </div>
                        </div>
                      </div>
                    ) : (
                      <div className="mb-1 truncate text-[11px] text-muted-foreground" title={annotationLabel(annotation)} data-testid="annotation-summary">
                        {annotationLabel(annotation)}
                      </div>
                    )}
                    <textarea
                      value={annotation.comment}
                      onChange={(event) => onCommentChange(annotation.id, event.target.value)}
                      rows={2}
                      placeholder="Add a comment…"
                      aria-label={`Comment on annotation ${index + 1}`}
                      data-testid="annotation-comment-input"
                      data-annotation-id={annotation.id}
                      autoFocus={index === annotations.length - 1 && annotation.comment === ''}
                      className="block min-h-[44px] w-full resize-none rounded-sm border border-input bg-card px-1.5 py-1 font-sans text-[12px] leading-4 text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    />
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-6 p-0 max-sm:size-8"
                    aria-label={`Delete annotation ${index + 1}`}
                    title="Delete annotation"
                    data-testid="annotation-delete"
                    data-annotation-id={annotation.id}
                    onClick={() => onDeleteAnnotation(annotation.id)}
                  >
                    <Trash2 size={12} />
                  </Button>
                </div>
              </li>
            ))}
          </ol>
          <p className="m-0 shrink-0 border-t border-border px-3 py-1.5 text-[10.5px] text-muted-foreground">{help}</p>
        </>
      )}
    </aside>
  )
}

export function ArtifactAnnotator(props: ArtifactAnnotatorProps) {
  if (props.file.kind === 'html') {
    return (
      <HtmlAnnotationWorkspace
        manifest={props.manifest}
        file={props.file}
        annotations={props.annotations}
        onAddAnnotation={props.onAddAnnotation}
        onCommentChange={props.onCommentChange}
        onDeleteAnnotation={props.onDeleteAnnotation}
        onSendDraft={props.onSendDraft}
        canSend={props.canSend}
        sendNote={props.sendNote}
        onArtifactError={props.onArtifactError}
        onArtifactDraft={props.onArtifactDraft}
      />
    )
  }
  if (IMAGE_KINDS.has(props.file.kind)) {
    return (
      <ImageAnnotationWorkspace
        manifest={props.manifest}
        file={props.file}
        annotations={props.annotations}
        onAddAnnotation={props.onAddAnnotation}
        onCommentChange={props.onCommentChange}
        onDeleteAnnotation={props.onDeleteAnnotation}
        onSendDraft={props.onSendDraft}
        canSend={props.canSend}
        sendNote={props.sendNote}
      />
    )
  }
  if (VIDEO_KINDS.has(props.file.kind)) {
    return (
      <VideoAnnotationWorkspace
        manifest={props.manifest}
        file={props.file}
        annotations={props.annotations}
        onAddAnnotation={props.onAddAnnotation}
        onCommentChange={props.onCommentChange}
        onDeleteAnnotation={props.onDeleteAnnotation}
        onSendDraft={props.onSendDraft}
        canSend={props.canSend}
        sendNote={props.sendNote}
      />
    )
  }
  return (
    <TextAnnotationWorkspace
      text={props.text}
      textLoading={props.textLoading}
      textError={props.textError}
      annotations={props.annotations}
      onAddAnnotation={props.onAddAnnotation}
      onCommentChange={props.onCommentChange}
      onDeleteAnnotation={props.onDeleteAnnotation}
      onSendDraft={props.onSendDraft}
      canSend={props.canSend}
      sendNote={props.sendNote}
    />
  )
}
