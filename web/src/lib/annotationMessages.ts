/**
 * Messages that cross the HTML artifact sandbox boundary.
 *
 * The parent toggles Annotate with `{type: "amaryl-annotate", on: boolean}` and
 * the frame's parent-owned shim answers a click with
 * `{type: "amaryl-annotate-pick", selector, outerText, box}`. That answer is
 * untrusted input: the parent accepts it only when `event.source` is the
 * frame's own `contentWindow` and the payload is exactly the allowed shape.
 * Unknown keys, `__proto__`, over-long strings, non-finite or out-of-range box
 * numbers, and selectors that are not a plain CSS path are all dropped.
 */
import type { NormalizedBox } from './annotations.ts'

export const ANNOTATE_TOGGLE_TYPE = 'amaryl-annotate'
export const ANNOTATE_PICK_TYPE = 'amaryl-annotate-pick'

/** Caps on the strings a frame may send across the boundary. */
export const MAX_SELECTOR_LENGTH = 200
export const MAX_OUTER_TEXT_LENGTH = 200

export interface AnnotateToggleMessage {
  type: typeof ANNOTATE_TOGGLE_TYPE
  on: boolean
}

/** A validated HTML element pick from the sandboxed shim. */
export interface HtmlAnnotatePick {
  type: typeof ANNOTATE_PICK_TYPE
  selector: string
  outerText: string
  box: NormalizedBox
}

const PICK_KEYS = ['type', 'selector', 'outerText', 'box'] as const
const BOX_KEYS = ['x', 'y', 'w', 'h'] as const
const TOGGLE_KEYS = ['type', 'on'] as const

const own = (value: object, key: string): boolean => Object.prototype.hasOwnProperty.call(value, key)

/** A plain object with exactly `allowed` own string keys and no own `__proto__`. */
function exactRecord(value: unknown, allowed: readonly string[]): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return null
  const record = value as Record<string, unknown>
  if (own(record, '__proto__')) return null
  const keys = Reflect.ownKeys(record)
  for (const key of keys) {
    if (typeof key !== 'string' || !allowed.includes(key)) return null
  }
  for (const key of allowed) {
    if (!own(record, key)) return null
  }
  return record
}

// A plain CSS path: tag / #id / .class segments joined by `>` or a single space.
const TAG = '[a-z][a-z0-9-]*'
const IDENT = '[A-Za-z_][A-Za-z0-9_-]*'
const SEGMENT = `(?:${TAG}(?:[.#]${IDENT})*|#${IDENT})`
const CSS_PATH_RE = new RegExp(`^${SEGMENT}(?:(?: > | )${SEGMENT})*$`)
const SCRIPT_LIKE_RE = /\bscript\b|javascript/i

function validSelector(value: unknown): string | null {
  if (typeof value !== 'string') return null
  if (value.length === 0 || value.length > MAX_SELECTOR_LENGTH) return null
  if (value !== value.trim()) return null
  if (!CSS_PATH_RE.test(value)) return null
  if (SCRIPT_LIKE_RE.test(value)) return null
  return value
}

function coordinate(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  if (value < 0 || value > 1) return null
  return Object.is(value, -0) ? 0 : value
}

function extent(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  if (value <= 0 || value > 1) return null
  return Object.is(value, -0) ? 0 : value
}

function validBox(value: unknown): NormalizedBox | null {
  const record = exactRecord(value, BOX_KEYS)
  if (!record) return null
  const x = coordinate(record.x)
  const y = coordinate(record.y)
  const w = extent(record.w)
  const h = extent(record.h)
  if (x === null || y === null || w === null || h === null) return null
  const EPSILON = 1e-9
  if (x + w > 1 + EPSILON || y + h > 1 + EPSILON) return null
  return { x, y, w, h }
}

/** Validate an annotate pick payload; null when any field is not exact. */
export function validateAnnotatePickMessage(value: unknown): HtmlAnnotatePick | null {
  const record = exactRecord(value, PICK_KEYS)
  if (!record) return null
  if (record.type !== ANNOTATE_PICK_TYPE) return null
  const selector = validSelector(record.selector)
  if (selector === null) return null
  if (typeof record.outerText !== 'string') return null
  if (record.outerText.length > MAX_OUTER_TEXT_LENGTH) return null
  const box = validBox(record.box)
  if (!box) return null
  return { type: ANNOTATE_PICK_TYPE, selector, outerText: record.outerText, box }
}

/**
 * Accept a pick only when it came from the frame's own window. Anything from
 * the top window, a sibling iframe, or a missing source is dropped silently.
 */
export function parseAnnotatePickEvent(
  source: unknown,
  data: unknown,
  frameWindow: unknown,
): HtmlAnnotatePick | null {
  if (frameWindow === null || frameWindow === undefined) return null
  if (source !== frameWindow) return null
  return validateAnnotatePickMessage(data)
}

/** Validate the parent's toggle message (the shim reads the same exact shape). */
export function validateAnnotateToggleMessage(value: unknown): AnnotateToggleMessage | null {
  const record = exactRecord(value, TOGGLE_KEYS)
  if (!record) return null
  if (record.type !== ANNOTATE_TOGGLE_TYPE) return null
  if (typeof record.on !== 'boolean') return null
  return { type: ANNOTATE_TOGGLE_TYPE, on: record.on }
}
