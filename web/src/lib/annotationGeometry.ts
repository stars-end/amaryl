/**
 * Pure geometry and offset math for the artifact viewer's Annotate mode.
 *
 * Image coordinates are normalized to 0..1 relative to the rendered image
 * content (the object-fit: contain rectangle, not the element box if it is
 * letterboxed), rounded to a 1e-4 grid. Text offsets are JS string offsets
 * (UTF-16 code units) measured against the source text, and quotes are sliced
 * from that source so a rendered highlight split cannot shift them.
 */
import type { ImageBoxTarget, ImagePinTarget, MarkdownHighlightTarget } from './annotations.ts'

export interface Rect {
  left: number
  top: number
  width: number
  height: number
}

export interface Size {
  width: number
  height: number
}

export interface HighlightRange {
  id: string
  startOffset: number
  endOffset: number
}

export interface HighlightSegment {
  startOffset: number
  endOffset: number
  text: string
  ids: string[]
}

const ANNOTATABLE_IMAGE_KINDS: ReadonlySet<string> = new Set(['png', 'jpeg', 'webp'])
const ANNOTATABLE_VIDEO_KINDS: ReadonlySet<string> = new Set(['mp4', 'webm', 'mov'])
const ANNOTATABLE_TEXT_KINDS: ReadonlySet<string> = new Set(['md', 'txt', 'mmd', 'dot', 'svg'])
const ANNOTATABLE_HTML_KINDS: ReadonlySet<string> = new Set(['html'])
const GRID = 10_000

/** The viewer's Annotate mode covers image, video, text and sandboxed HTML artifacts. */
export function isAnnotatableFileKind(kind: string): boolean {
  return (
    ANNOTATABLE_IMAGE_KINDS.has(kind) ||
    ANNOTATABLE_VIDEO_KINDS.has(kind) ||
    ANNOTATABLE_TEXT_KINDS.has(kind) ||
    ANNOTATABLE_HTML_KINDS.has(kind)
  )
}

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

const clamp01 = (value: number): number => (value <= 0 ? 0 : value >= 1 ? 1 : value)

/** Snap a normalized value to the 1e-4 grid, clamped to 0..1. */
function gridCoordinate(value: number): number {
  const snapped = Math.round(clamp01(value) * GRID) / GRID
  return Object.is(snapped, -0) ? 0 : snapped
}

function validRect(rect: Rect): boolean {
  return (
    isFiniteNumber(rect.left) &&
    isFiniteNumber(rect.top) &&
    isFiniteNumber(rect.width) &&
    isFiniteNumber(rect.height) &&
    rect.width > 0 &&
    rect.height > 0
  )
}

/**
 * The rectangle an image's pixels actually occupy inside its element box under
 * `object-fit: contain`: centered and aspect-preserving. Missing intrinsic
 * dimensions fall back to the box itself.
 */
export function fittedImageRect(box: Rect, natural: Size | null | undefined): Rect {
  if (!isFiniteNumber(box.width) || !isFiniteNumber(box.height) || box.width <= 0 || box.height <= 0) {
    return { ...box }
  }
  if (!natural || !isFiniteNumber(natural.width) || !isFiniteNumber(natural.height) || natural.width <= 0 || natural.height <= 0) {
    return { ...box }
  }
  const scale = Math.min(box.width / natural.width, box.height / natural.height)
  const width = natural.width * scale
  const height = natural.height * scale
  return {
    left: box.left + (box.width - width) / 2,
    top: box.top + (box.height - height) / 2,
    width,
    height,
  }
}

/** A click at (x, y) in the rect's coordinate space as a normalized image pin. */
export function normalizeImagePoint(rect: Rect, x: number, y: number): ImagePinTarget | null {
  if (!validRect(rect) || !isFiniteNumber(x) || !isFiniteNumber(y)) return null
  return {
    x: gridCoordinate((x - rect.left) / rect.width),
    y: gridCoordinate((y - rect.top) / rect.height),
  }
}

/** A drag from (startX, startY) to (endX, endY) as a normalized image box, or null when degenerate. */
export function normalizeImageBox(
  rect: Rect,
  startX: number,
  startY: number,
  endX: number,
  endY: number,
): ImageBoxTarget | null {
  if (
    !validRect(rect) ||
    !isFiniteNumber(startX) ||
    !isFiniteNumber(startY) ||
    !isFiniteNumber(endX) ||
    !isFiniteNumber(endY)
  ) {
    return null
  }
  const snap = (value: number, low: number, span: number): number =>
    Math.round(clamp01((value - low) / span) * GRID)
  const x1 = snap(startX, rect.left, rect.width)
  const x2 = snap(endX, rect.left, rect.width)
  const y1 = snap(startY, rect.top, rect.height)
  const y2 = snap(endY, rect.top, rect.height)
  const left = Math.min(x1, x2)
  const right = Math.max(x1, x2)
  const top = Math.min(y1, y2)
  const bottom = Math.max(y1, y2)
  if (right <= left || bottom <= top) return null
  return {
    x: left / GRID,
    y: top / GRID,
    w: (right - left) / GRID,
    h: (bottom - top) / GRID,
  }
}

function textOffsetAt(texts: readonly string[], nodeIndex: number, nodeOffset: number): number | null {
  if (!Number.isInteger(nodeIndex) || nodeIndex < 0 || nodeIndex >= texts.length) return null
  if (!Number.isInteger(nodeOffset) || nodeOffset < 0 || nodeOffset > texts[nodeIndex].length) return null
  let prefix = 0
  for (let i = 0; i < nodeIndex; i += 1) prefix += texts[i].length
  return prefix + nodeOffset
}

/**
 * Convert a selection endpoint expressed as (text node index, offset in node)
 * into absolute source offsets. Reversed endpoints are ordered; an empty range
 * or any out-of-bounds endpoint returns null.
 */
export function textOffsetsFromNodes(
  texts: readonly string[],
  startNode: number,
  startNodeOffset: number,
  endNode: number,
  endNodeOffset: number,
): { startOffset: number; endOffset: number } | null {
  const a = textOffsetAt(texts, startNode, startNodeOffset)
  const b = textOffsetAt(texts, endNode, endNodeOffset)
  if (a === null || b === null) return null
  const startOffset = Math.min(a, b)
  const endOffset = Math.max(a, b)
  if (endOffset <= startOffset) return null
  return { startOffset, endOffset }
}

/** The source slice for a half-open [startOffset, endOffset) range, or null when invalid. */
export function quoteFromOffsets(source: string, startOffset: number, endOffset: number): string | null {
  if (typeof source !== 'string') return null
  if (!Number.isInteger(startOffset) || !Number.isInteger(endOffset)) return null
  if (startOffset < 0 || endOffset > source.length || endOffset <= startOffset) return null
  return source.slice(startOffset, endOffset)
}

/** A Markdown highlight target from absolute source offsets. */
export function highlightFromOffsets(source: string, startOffset: number, endOffset: number): MarkdownHighlightTarget | null {
  const quote = quoteFromOffsets(source, startOffset, endOffset)
  if (quote === null) return null
  return { startOffset, endOffset, quote }
}

/**
 * A Markdown highlight target from DOM-style selection endpoints. The joined
 * text nodes must be the exact source text; otherwise offsets would not match
 * the artifact source and the selection is refused.
 */
export function highlightFromSelection(
  source: string,
  texts: readonly string[],
  startNode: number,
  startNodeOffset: number,
  endNode: number,
  endNodeOffset: number,
): MarkdownHighlightTarget | null {
  if (typeof source !== 'string') return null
  if (texts.join('') !== source) return null
  const range = textOffsetsFromNodes(texts, startNode, startNodeOffset, endNode, endNodeOffset)
  if (!range) return null
  return highlightFromOffsets(source, range.startOffset, range.endOffset)
}

/**
 * Split source into unmarked/marked segments for rendering highlights without
 * changing its text content. Overlapping highlights merge for display; their
 * ids stay on the segment sort-stable. Invalid ranges are ignored.
 */
export function highlightSegments(source: string, ranges: readonly HighlightRange[]): HighlightSegment[] {
  if (typeof source !== 'string' || source.length === 0) return []
  const valid = ranges.filter(
    (range) =>
      typeof range.id === 'string' &&
      Number.isInteger(range.startOffset) &&
      Number.isInteger(range.endOffset) &&
      range.startOffset >= 0 &&
      range.endOffset <= source.length &&
      range.endOffset > range.startOffset,
  )
  if (valid.length === 0) {
    return [{ startOffset: 0, endOffset: source.length, text: source, ids: [] }]
  }
  const merged: Array<{ startOffset: number; endOffset: number }> = []
  for (const range of [...valid].sort((a, b) => a.startOffset - b.startOffset || a.endOffset - b.endOffset)) {
    const last = merged[merged.length - 1]
    if (last && range.startOffset <= last.endOffset) {
      last.endOffset = Math.max(last.endOffset, range.endOffset)
    } else {
      merged.push({ startOffset: range.startOffset, endOffset: range.endOffset })
    }
  }
  const segments: HighlightSegment[] = []
  const emit = (startOffset: number, endOffset: number, ids: string[]) => {
    if (endOffset > startOffset) {
      segments.push({ startOffset, endOffset, text: source.slice(startOffset, endOffset), ids })
    }
  }
  let cursor = 0
  for (const span of merged) {
    emit(cursor, span.startOffset, [])
    const ids = valid
      .filter((range) => range.startOffset < span.endOffset && range.endOffset > span.startOffset)
      .map((range) => range.id)
      .sort()
    emit(span.startOffset, span.endOffset, ids)
    cursor = span.endOffset
  }
  emit(cursor, source.length, [])
  return segments
}
