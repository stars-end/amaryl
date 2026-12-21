/**
 * Artifact annotations: the pure payload model and the Markdown draft a
 * Send-to-draft queues into the owning session's composer.
 *
 * This module has no DOM or React dependency, so a later guided-code-review
 * viewer can reuse it as-is. A payload is untrusted until it has passed
 * `validateAnnotationsPayload`: the shape is exact (unknown keys are refused),
 * ids are the artifact store's 64 lowercase hex characters, image coordinates
 * are normalized to 0..1, comments are non-empty, and a `__proto__` key is
 * rejected at every level rather than silently dropped or applied.
 *
 * `serializeAnnotationsDraft` emits one compact Markdown block — a heading, one
 * line per annotation (whitespace collapsed so nothing can add a line), then a
 * fenced `amaryl-annotations` JSON block with object keys sorted canonically.
 * `parseAnnotationsDraft` reads that fence back and validates it, so the
 * round-trip is exact.
 */
import { ARTIFACT_ID_RE } from './artifactsGallery.ts'

/** The annotation kinds a viewer can produce. */
export const ANNOTATION_KINDS = [
  'image_pin',
  'image_box',
  'md_highlight',
  'html_element',
  'video_frame',
  'code_line',
  'review_global',
] as const
export type AnnotationKind = (typeof ANNOTATION_KINDS)[number]

/** The fenced code block's info string. */
export const ANNOTATIONS_FENCE_INFO = 'amaryl-annotations'

/** A normalized box on an image or rendered element: x, y, w, h each in 0..1. */
export interface NormalizedBox {
  x: number
  y: number
  w: number
  h: number
}

/** A normalized point on an image: x and y each in 0..1. */
export interface ImagePinTarget {
  x: number
  y: number
}

/** A normalized box on an image. */
export interface ImageBoxTarget extends NormalizedBox {}

/** A Markdown source range and the quote it covers. */
export interface MarkdownHighlightTarget {
  startOffset: number
  endOffset: number
  quote: string
}

/** A rendered HTML element: selector, its visible text, and its normalized box. */
export interface HtmlElementTarget {
  selector: string
  outerText: string
  box: NormalizedBox
}

/** A paused video frame: its playback time and the sha256-named PNG stored beside the artifact. */
export interface VideoFrameTarget {
  timeSec: number
  frameFile: string
}

/** Which side of a unified diff a line comment anchors to. */
export type CodeLineSide = 'old' | 'new'

/** A line in a guided code review diff, with the file, 1-based line, side, and quoted text. */
export interface CodeLineTarget {
  file: string
  line: number
  side: CodeLineSide
  quote: string
}

/** A global review comment: it anchors to the review as a whole, so its target is empty. */
export interface ReviewGlobalTarget {}

export type AnnotationTarget =
  | ImagePinTarget
  | ImageBoxTarget
  | MarkdownHighlightTarget
  | HtmlElementTarget
  | VideoFrameTarget
  | CodeLineTarget
  | ReviewGlobalTarget

interface AnnotationBase {
  id: string
  comment: string
  createdAt: string
}

export type Annotation =
  | (AnnotationBase & { kind: 'image_pin'; target: ImagePinTarget })
  | (AnnotationBase & { kind: 'image_box'; target: ImageBoxTarget })
  | (AnnotationBase & { kind: 'md_highlight'; target: MarkdownHighlightTarget })
  | (AnnotationBase & { kind: 'html_element'; target: HtmlElementTarget })
  | (AnnotationBase & { kind: 'video_frame'; target: VideoFrameTarget })
  | (AnnotationBase & { kind: 'code_line'; target: CodeLineTarget })
  | (AnnotationBase & { kind: 'review_global'; target: ReviewGlobalTarget })

/** The full payload sent to a session: which artifact revision, and what feedback. */
export interface AnnotationPayload {
  artifact_id: string
  revision: string
  annotations: Annotation[]
}

/** A strict validation failure, with the path of the offending field. */
export class AnnotationValidationError extends Error {
  readonly path: string

  constructor(path: string, message: string) {
    super(`${path}: ${message}`)
    this.name = 'AnnotationValidationError'
    this.path = path
  }
}

function fail(path: string, message: string): never {
  throw new AnnotationValidationError(path, message)
}

const PAYLOAD_KEYS = ['artifact_id', 'revision', 'annotations'] as const
const ANNOTATION_KEYS = ['id', 'kind', 'target', 'comment', 'createdAt'] as const
const PIN_KEYS = ['x', 'y'] as const
const BOX_KEYS = ['x', 'y', 'w', 'h'] as const
const MD_KEYS = ['startOffset', 'endOffset', 'quote'] as const
const HTML_KEYS = ['selector', 'outerText', 'box'] as const
const VIDEO_KEYS = ['timeSec', 'frameFile'] as const
const CODE_LINE_KEYS = ['file', 'line', 'side', 'quote'] as const
const GLOBAL_KEYS = [] as const

/** The paused-frame PNG's stored name: sha256 (64 lowercase hex) + `.png`. */
const FRAME_FILE_RE = /^[0-9a-f]{64}\.png$/

const own = (value: object, key: string): boolean => Object.prototype.hasOwnProperty.call(value, key)

/**
 * A plain object holding exactly `allowed` own string keys and no own
 * `__proto__` (even non-enumerable). Unknown keys, symbols, and exotic
 * prototypes are refused rather than ignored.
 */
function exactRecord(value: unknown, path: string, allowed: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(path, 'must be an object')
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) fail(path, 'must be a plain object')
  const record = value as Record<string, unknown>
  if (own(record, '__proto__')) fail(path, 'forbidden __proto__ key')
  const keys = Reflect.ownKeys(record)
  for (const key of keys) {
    if (typeof key !== 'string') fail(path, 'symbol keys are not allowed')
    if (!allowed.includes(key)) {
      fail(`${path}.${key}`, key === '__proto__' ? 'forbidden __proto__ key' : 'unexpected key')
    }
  }
  for (const key of allowed) {
    if (!own(record, key)) fail(`${path}.${key}`, 'missing key')
  }
  return record
}

/** A finite normalized coordinate in 0..1 (inclusive). */
function coordinate(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(path, 'must be a finite number')
  if (value < 0 || value > 1) fail(path, 'must be within 0..1')
  return Object.is(value, -0) ? 0 : value
}

/** A finite positive extent in 0..1; the caller also checks x + w <= 1. */
function extent(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(path, 'must be a finite number')
  if (value <= 0) fail(path, 'must be greater than 0')
  if (value > 1) fail(path, 'must be within 0..1')
  return value
}

const EDGE_EPSILON = 1e-9

function validateBox(value: unknown, path: string): NormalizedBox {
  const record = exactRecord(value, path, BOX_KEYS)
  const x = coordinate(record.x, `${path}.x`)
  const y = coordinate(record.y, `${path}.y`)
  const w = extent(record.w, `${path}.w`)
  const h = extent(record.h, `${path}.h`)
  if (x + w > 1 + EDGE_EPSILON) fail(`${path}.w`, 'box must stay within 0..1 (x + w <= 1)')
  if (y + h > 1 + EDGE_EPSILON) fail(`${path}.h`, 'box must stay within 0..1 (y + h <= 1)')
  return { x, y, w, h }
}

function validatePinTarget(value: unknown, path: string): ImagePinTarget {
  const record = exactRecord(value, path, PIN_KEYS)
  return {
    x: coordinate(record.x, `${path}.x`),
    y: coordinate(record.y, `${path}.y`),
  }
}

function validateBoxTarget(value: unknown, path: string): ImageBoxTarget {
  return validateBox(value, path)
}

function validateMdTarget(value: unknown, path: string): MarkdownHighlightTarget {
  const record = exactRecord(value, path, MD_KEYS)
  const offset = (raw: unknown, field: string): number => {
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) {
      fail(`${path}.${field}`, 'must be a non-negative safe integer')
    }
    return raw
  }
  const startOffset = offset(record.startOffset, 'startOffset')
  const endOffset = offset(record.endOffset, 'endOffset')
  if (endOffset <= startOffset) fail(`${path}.endOffset`, 'must be greater than startOffset')
  if (typeof record.quote !== 'string' || record.quote.length === 0) fail(`${path}.quote`, 'must be a non-empty string')
  return { startOffset, endOffset, quote: record.quote }
}

function validateHtmlTarget(value: unknown, path: string): HtmlElementTarget {
  const record = exactRecord(value, path, HTML_KEYS)
  if (typeof record.selector !== 'string' || record.selector.trim().length === 0) {
    fail(`${path}.selector`, 'must be a non-empty string')
  }
  if (typeof record.outerText !== 'string') fail(`${path}.outerText`, 'must be a string')
  return {
    selector: record.selector,
    outerText: record.outerText,
    box: validateBox(record.box, `${path}.box`),
  }
}

function validateVideoFrameTarget(value: unknown, path: string): VideoFrameTarget {
  const record = exactRecord(value, path, VIDEO_KEYS)
  if (typeof record.timeSec !== 'number' || !Number.isFinite(record.timeSec)) {
    fail(`${path}.timeSec`, 'must be a finite number')
  }
  if (record.timeSec < 0) fail(`${path}.timeSec`, 'must be greater than or equal to 0')
  if (typeof record.frameFile !== 'string' || !FRAME_FILE_RE.test(record.frameFile)) {
    fail(`${path}.frameFile`, 'must be 64 lowercase hex characters followed by .png')
  }
  return {
    timeSec: Object.is(record.timeSec, -0) ? 0 : record.timeSec,
    frameFile: record.frameFile,
  }
}

function validateCodeLineTarget(value: unknown, path: string): CodeLineTarget {
  const record = exactRecord(value, path, CODE_LINE_KEYS)
  if (typeof record.file !== 'string' || record.file.trim().length === 0) {
    fail(`${path}.file`, 'must be a non-empty string')
  }
  if (typeof record.line !== 'number' || !Number.isSafeInteger(record.line) || record.line < 1) {
    fail(`${path}.line`, 'must be a positive safe integer')
  }
  if (record.side !== 'old' && record.side !== 'new') fail(`${path}.side`, 'must be old or new')
  if (typeof record.quote !== 'string') fail(`${path}.quote`, 'must be a string')
  return { file: record.file, line: record.line, side: record.side, quote: record.quote }
}

function validateReviewGlobalTarget(value: unknown, path: string): ReviewGlobalTarget {
  exactRecord(value, path, GLOBAL_KEYS)
  return {}
}

function validateAnnotationAt(value: unknown, path: string): Annotation {
  const record = exactRecord(value, path, ANNOTATION_KEYS)
  if (typeof record.id !== 'string' || record.id.trim().length === 0) fail(`${path}.id`, 'must be a non-empty string')
  if (typeof record.comment !== 'string' || record.comment.trim().length === 0) {
    fail(`${path}.comment`, 'must not be empty')
  }
  if (typeof record.createdAt !== 'string' || record.createdAt.trim().length === 0) {
    fail(`${path}.createdAt`, 'must be a non-empty string')
  }
  if (typeof record.kind !== 'string' || !(ANNOTATION_KINDS as readonly string[]).includes(record.kind)) {
    fail(`${path}.kind`, `must be one of ${ANNOTATION_KINDS.join(', ')}`)
  }
  const base = { id: record.id, comment: record.comment, createdAt: record.createdAt }
  const targetPath = `${path}.target`
  switch (record.kind as AnnotationKind) {
    case 'image_pin':
      return { ...base, kind: 'image_pin', target: validatePinTarget(record.target, targetPath) }
    case 'image_box':
      return { ...base, kind: 'image_box', target: validateBoxTarget(record.target, targetPath) }
    case 'md_highlight':
      return { ...base, kind: 'md_highlight', target: validateMdTarget(record.target, targetPath) }
    case 'html_element':
      return { ...base, kind: 'html_element', target: validateHtmlTarget(record.target, targetPath) }
    case 'video_frame':
      return { ...base, kind: 'video_frame', target: validateVideoFrameTarget(record.target, targetPath) }
    case 'code_line':
      return { ...base, kind: 'code_line', target: validateCodeLineTarget(record.target, targetPath) }
    case 'review_global':
      return { ...base, kind: 'review_global', target: validateReviewGlobalTarget(record.target, targetPath) }
  }
}

/** Validate one annotation and return a fresh copy; throws `AnnotationValidationError`. */
export function validateAnnotation(value: unknown): Annotation {
  return validateAnnotationAt(value, 'annotation')
}

/**
 * Validate a full annotation payload and return a fresh copy; throws
 * `AnnotationValidationError` on any shape, range, id, comment, duplicate id,
 * or `__proto__` violation.
 */
export function validateAnnotationsPayload(value: unknown): AnnotationPayload {
  const record = exactRecord(value, 'payload', PAYLOAD_KEYS)
  if (typeof record.artifact_id !== 'string' || !ARTIFACT_ID_RE.test(record.artifact_id)) {
    fail('payload.artifact_id', 'must be 64 lowercase hex characters')
  }
  if (typeof record.revision !== 'string' || record.revision.trim().length === 0) {
    fail('payload.revision', 'must be a non-empty string')
  }
  if (!Array.isArray(record.annotations)) fail('payload.annotations', 'must be an array')
  if (record.annotations.length === 0) fail('payload.annotations', 'must contain at least one annotation')
  const seen = new Set<string>()
  const annotations = record.annotations.map((entry, index) => {
    const annotation = validateAnnotationAt(entry, `payload.annotations[${index}]`)
    if (seen.has(annotation.id)) fail(`payload.annotations[${index}].id`, 'duplicate annotation id')
    seen.add(annotation.id)
    return annotation
  })
  return { artifact_id: record.artifact_id, revision: record.revision, annotations }
}

/** Safe validator: the payload, or null when it fails validation. */
export function parseAnnotationsPayload(value: unknown): AnnotationPayload | null {
  try {
    return validateAnnotationsPayload(value)
  } catch {
    return null
  }
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort()) {
      if (key === '__proto__') fail('payload', 'forbidden __proto__ key')
      out[key] = canonicalize(record[key])
    }
    return out
  }
  return value
}

function canonicalJsonOfValid(payload: AnnotationPayload): string {
  return JSON.stringify(canonicalize(payload))
}

/** Compact JSON with object keys sorted recursively, in canonical key order. */
export function canonicalAnnotationsJson(payload: AnnotationPayload): string {
  return canonicalJsonOfValid(validateAnnotationsPayload(payload))
}

/** Collapse any whitespace run to one space and trim, so a fragment stays one line. */
function oneLine(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim()
}

const MAX_TITLE = 120

function draftTitle(title: string): string {
  const flat = oneLine(typeof title === 'string' ? title : '')
  if (!flat) return 'Untitled artifact'
  return flat.length > MAX_TITLE ? `${flat.slice(0, MAX_TITLE - 1).trimEnd()}…` : flat
}

/** Round a normalized coordinate for the human-readable line only; JSON keeps full precision. */
function displayCoordinate(value: number): string {
  return String(Number(value.toFixed(4)))
}

/** Round a frame time to milliseconds for the human-readable line only; JSON keeps full precision. */
function displayTime(value: number): string {
  return `${String(Number(value.toFixed(3)))}s`
}

function annotationLine(annotation: Annotation): string {
  const comment = oneLine(annotation.comment)
  switch (annotation.kind) {
    case 'image_pin': {
      const { x, y } = annotation.target
      return `- **image_pin** (${displayCoordinate(x)}, ${displayCoordinate(y)}): ${comment}`
    }
    case 'image_box': {
      const { x, y, w, h } = annotation.target
      return `- **image_box** (${displayCoordinate(x)}, ${displayCoordinate(y)}, ${displayCoordinate(w)}, ${displayCoordinate(h)}): ${comment}`
    }
    case 'md_highlight': {
      const { startOffset, endOffset, quote } = annotation.target
      return `- **md_highlight** ${startOffset}–${endOffset} ${JSON.stringify(oneLine(quote))}: ${comment}`
    }
    case 'html_element': {
      const { selector, outerText } = annotation.target
      return `- **html_element** ${JSON.stringify(oneLine(selector))} ${JSON.stringify(oneLine(outerText))}: ${comment}`
    }
    case 'video_frame': {
      const { timeSec, frameFile } = annotation.target
      return `- **video_frame** ${displayTime(timeSec)} ${frameFile}: ${comment}`
    }
    case 'code_line': {
      const { file, line, side, quote } = annotation.target
      return `- **code_line** ${oneLine(file)}:${line} (${side}) ${JSON.stringify(oneLine(quote))}: ${comment}`
    }
    case 'review_global':
      return `- **review_global**: ${comment}`
  }
}

/**
 * Serialize a payload as a compact Markdown draft:
 *
 * - a `## Annotation feedback · <title>` heading,
 * - one line per annotation (its kind, target, and comment),
 * - a fenced `amaryl-annotations` code block holding the canonical JSON.
 *
 * The payload is validated first, so an invalid payload throws instead of
 * producing a draft. `title` is collapsed to one line, cut at 120 characters,
 * and falls back to "Untitled artifact" when empty.
 */
export function serializeAnnotationsDraft(payload: AnnotationPayload, title: string): string {
  const valid = validateAnnotationsPayload(payload)
  const lines = [
    `## Annotation feedback · ${draftTitle(title)}`,
    ...valid.annotations.map(annotationLine),
    `\`\`\`${ANNOTATIONS_FENCE_INFO}`,
    canonicalJsonOfValid(valid),
    '```',
  ]
  return lines.join('\n')
}

const OPENING_FENCE_RE = new RegExp('^ {0,3}(`{3,})' + ANNOTATIONS_FENCE_INFO + '[ \\t]*$')

/**
 * Find the fenced `amaryl-annotations` block in Markdown, parse its JSON, and
 * validate it. Returns null when the fence is missing or unclosed, the JSON is
 * malformed, or the payload does not validate.
 */
export function parseAnnotationsDraft(markdown: string): AnnotationPayload | null {
  if (typeof markdown !== 'string') return null
  const lines = markdown.split(/\r?\n/)
  let opening = -1
  let fenceLength = 0
  for (let i = 0; i < lines.length; i += 1) {
    const match = OPENING_FENCE_RE.exec(lines[i])
    if (match) {
      opening = i
      fenceLength = match[1].length
      break
    }
  }
  if (opening < 0) return null
  const closingFenceRe = new RegExp('^ {0,3}`{' + fenceLength + ',}[ \\t]*$')
  let closing = -1
  for (let i = opening + 1; i < lines.length; i += 1) {
    if (closingFenceRe.test(lines[i])) {
      closing = i
      break
    }
  }
  if (closing < 0) return null
  const raw = lines.slice(opening + 1, closing).join('\n')
  try {
    return validateAnnotationsPayload(JSON.parse(raw))
  } catch {
    return null
  }
}
