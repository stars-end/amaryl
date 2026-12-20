/**
 * The editable `.diagram.json` artifact model: a small strict schema, pure
 * client-side edits, canonical JSON, and the Markdown draft an Export queues
 * into the owning session's composer.
 *
 * The file is untrusted agent output. `validateDiagramJson` accepts exactly
 * `{version: 1, nodes: [{id, label, x, y, w?, h?}], edges: [{id, from, to, label?}]}`
 * with capped counts and string lengths, unique ids, edges that name existing
 * nodes, finite numbers, no unknown keys and no own `__proto__` at any level.
 * Errors carry the offending field path and read as one line for the viewer.
 */

export const DIAGRAM_JSON_VERSION = 1 as const
/** The whole file is refused before JSON.parse when it is larger than this. */
export const MAX_DIAGRAM_JSON_CHARS = 256 * 1024
export const MAX_DIAGRAM_NODES = 64
export const MAX_DIAGRAM_EDGES = 128
export const MAX_DIAGRAM_ID_LENGTH = 64
export const MAX_DIAGRAM_LABEL_LENGTH = 120
/** Coordinates must be finite and within a sane world, so SVG transforms stay usable. */
export const MAX_DIAGRAM_COORD = 100_000
export const MIN_DIAGRAM_NODE_SIZE = 10
export const MAX_DIAGRAM_NODE_SIZE = 2_000
export const DEFAULT_DIAGRAM_NODE_WIDTH = 140
export const DEFAULT_DIAGRAM_NODE_HEIGHT = 56
export const DIAGRAM_FENCE_INFO = 'amaryl-diagram'

export interface DiagramNode {
  id: string
  label: string
  x: number
  y: number
  w?: number
  h?: number
}

export interface DiagramEdge {
  id: string
  from: string
  to: string
  label?: string
}

export interface DiagramJson {
  version: 1
  nodes: DiagramNode[]
  edges: DiagramEdge[]
}

/** A strict validation failure, with the path of the offending field. */
export class DiagramJsonError extends Error {
  readonly path: string

  constructor(path: string, message: string) {
    super(path && path !== '$' ? `${path}: ${message}` : message)
    this.name = 'DiagramJsonError'
    this.path = path
  }
}

function fail(path: string, message: string): never {
  throw new DiagramJsonError(path, message)
}

const ROOT_KEYS = ['version', 'nodes', 'edges'] as const
const NODE_KEYS = ['id', 'label', 'x', 'y', 'w', 'h'] as const
const EDGE_KEYS = ['id', 'from', 'to', 'label'] as const

const own = (value: object, key: string): boolean => Object.prototype.hasOwnProperty.call(value, key)

/** A plain object with exactly `allowed` own string keys, no own `__proto__`, no symbols. */
function exactRecord(value: unknown, path: string, allowed: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(path, 'must be an object')
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) fail(path, 'must be a plain object')
  const record = value as Record<string, unknown>
  if (own(record, '__proto__')) fail(path, 'forbidden __proto__ key')
  for (const key of Reflect.ownKeys(record)) {
    if (typeof key !== 'string') fail(path, 'symbol keys are not allowed')
    if (!allowed.includes(key)) fail(`${path}.${key}`, key === '__proto__' ? 'forbidden __proto__ key' : 'unexpected key')
  }
  return record
}

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/

function requireString(value: unknown, path: string, maxLength: number, allowEmpty = false): string {
  if (typeof value !== 'string') fail(path, 'must be a string')
  if (value.length > maxLength) fail(path, `must be at most ${maxLength} characters`)
  if (!allowEmpty && value.trim().length === 0) fail(path, 'must not be empty')
  if (CONTROL_CHARS_RE.test(value)) fail(path, 'must not contain control characters')
  return value
}

function requireFinite(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(path, 'must be a finite number')
  if (Math.abs(value) > MAX_DIAGRAM_COORD) fail(path, `must be within ±${MAX_DIAGRAM_COORD}`)
  return value
}

function requireNodeSize(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(path, 'must be a finite number')
  if (value < MIN_DIAGRAM_NODE_SIZE || value > MAX_DIAGRAM_NODE_SIZE) {
    fail(path, `must be between ${MIN_DIAGRAM_NODE_SIZE} and ${MAX_DIAGRAM_NODE_SIZE}`)
  }
  return value
}

/** Validate one untrusted value as the exact diagram schema; returns a fresh canonical copy. */
export function validateDiagramJson(value: unknown): DiagramJson {
  const root = exactRecord(value, '$', ROOT_KEYS)
  if (root.version !== DIAGRAM_JSON_VERSION) fail('version', 'must be 1')
  if (!Array.isArray(root.nodes)) fail('nodes', 'must be an array')
  if (!Array.isArray(root.edges)) fail('edges', 'must be an array')
  if (root.nodes.length > MAX_DIAGRAM_NODES) fail('nodes', `at most ${MAX_DIAGRAM_NODES} nodes are allowed`)
  if (root.edges.length > MAX_DIAGRAM_EDGES) fail('edges', `at most ${MAX_DIAGRAM_EDGES} edges are allowed`)

  const nodeIds = new Set<string>()
  const nodes: DiagramNode[] = root.nodes.map((raw, index) => {
    const path = `nodes[${index}]`
    const node = exactRecord(raw, path, NODE_KEYS)
    const id = requireString(node.id, `${path}.id`, MAX_DIAGRAM_ID_LENGTH)
    if (nodeIds.has(id)) fail(`${path}.id`, `duplicate node id "${id}"`)
    nodeIds.add(id)
    const label = requireString(node.label, `${path}.label`, MAX_DIAGRAM_LABEL_LENGTH, true)
    const x = requireFinite(node.x, `${path}.x`)
    const y = requireFinite(node.y, `${path}.y`)
    const out: DiagramNode = { id, label, x, y }
    if (own(node, 'w')) out.w = requireNodeSize(node.w, `${path}.w`)
    if (own(node, 'h')) out.h = requireNodeSize(node.h, `${path}.h`)
    return out
  })

  const edgeIds = new Set<string>()
  const edges: DiagramEdge[] = root.edges.map((raw, index) => {
    const path = `edges[${index}]`
    const edge = exactRecord(raw, path, EDGE_KEYS)
    const id = requireString(edge.id, `${path}.id`, MAX_DIAGRAM_ID_LENGTH)
    if (edgeIds.has(id)) fail(`${path}.id`, `duplicate edge id "${id}"`)
    edgeIds.add(id)
    const from = requireString(edge.from, `${path}.from`, MAX_DIAGRAM_ID_LENGTH)
    if (!nodeIds.has(from)) fail(`${path}.from`, `unknown node "${from}"`)
    const to = requireString(edge.to, `${path}.to`, MAX_DIAGRAM_ID_LENGTH)
    if (!nodeIds.has(to)) fail(`${path}.to`, `unknown node "${to}"`)
    const out: DiagramEdge = { id, from, to }
    if (own(edge, 'label')) out.label = requireString(edge.label, `${path}.label`, MAX_DIAGRAM_LABEL_LENGTH, true)
    return out
  })

  return { version: DIAGRAM_JSON_VERSION, nodes, edges }
}

/**
 * Parse untrusted text as a diagram. Oversized input is refused before
 * `JSON.parse`; malformed JSON and schema errors both throw `DiagramJsonError`
 * with a readable one-line message.
 */
export function parseDiagramJson(text: string): DiagramJson {
  if (typeof text !== 'string') fail('$', 'must be text')
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  if (source.length > MAX_DIAGRAM_JSON_CHARS) fail('$', `diagram JSON is too large (max ${MAX_DIAGRAM_JSON_CHARS} characters)`)
  let parsed: unknown
  try {
    parsed = JSON.parse(source)
  } catch {
    fail('$', 'Invalid diagram JSON: not valid JSON')
  }
  return validateDiagramJson(parsed)
}

/** Canonical compact JSON in schema key order: optional keys appear only when present. */
export function serializeDiagramJson(diagram: DiagramJson): string {
  const valid = validateDiagramJson(diagram)
  const nodes = valid.nodes.map((node) => ({
    id: node.id,
    label: node.label,
    x: node.x,
    y: node.y,
    ...(node.w !== undefined ? { w: node.w } : {}),
    ...(node.h !== undefined ? { h: node.h } : {}),
  }))
  const edges = valid.edges.map((edge) => ({
    id: edge.id,
    from: edge.from,
    to: edge.to,
    ...(edge.label !== undefined ? { label: edge.label } : {}),
  }))
  return JSON.stringify({ version: DIAGRAM_JSON_VERSION, nodes, edges })
}

/** Collapse whitespace to one line, cut at 120 characters with an ellipsis. */
function draftTitle(raw: string): string {
  const flat = (typeof raw === 'string' ? raw : '').replace(/\s+/g, ' ').trim()
  if (!flat) return 'Untitled artifact'
  return flat.length > 120 ? `${flat.slice(0, 119).trimEnd()}…` : flat
}

/**
 * Serialize the edited diagram as the Markdown draft Export queues:
 *
 * ```
 * ## Diagram changes · <title>
 * ```amaryl-diagram
 * {canonical JSON}
 * ```
 * ```
 */
export function serializeDiagramDraft(diagram: DiagramJson, title: string): string {
  const json = serializeDiagramJson(diagram)
  return [`## Diagram changes · ${draftTitle(title)}`, `\`\`\`${DIAGRAM_FENCE_INFO}`, json, '```'].join('\n')
}

const OPENING_FENCE_RE = new RegExp('^ {0,3}(`{3,})' + DIAGRAM_FENCE_INFO + '[ \\t]*$')

/** Read the fenced `amaryl-diagram` block back and validate it; null when absent or invalid. */
export function parseDiagramDraft(markdown: string): DiagramJson | null {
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
  try {
    return parseDiagramJson(lines.slice(opening + 1, closing).join('\n'))
  } catch {
    return null
  }
}

// --- pure client-side edits -------------------------------------------------

/** Return a copy with one node moved; the input is never mutated. */
export function moveDiagramNode(diagram: DiagramJson, nodeId: string, x: number, y: number): DiagramJson {
  const next: DiagramJson = {
    ...diagram,
    nodes: diagram.nodes.map((node) => (node.id === nodeId ? { ...node, x, y } : node)),
  }
  return validateDiagramJson(next)
}

/** Return a copy with one node's label changed. */
export function renameDiagramNode(diagram: DiagramJson, nodeId: string, label: string): DiagramJson {
  const next: DiagramJson = {
    ...diagram,
    nodes: diagram.nodes.map((node) => (node.id === nodeId ? { ...node, label } : node)),
  }
  return validateDiagramJson(next)
}

/** Return a copy with one edge's label changed; a blank label is omitted. */
export function renameDiagramEdge(diagram: DiagramJson, edgeId: string, label: string): DiagramJson {
  const next: DiagramJson = {
    ...diagram,
    edges: diagram.edges.map((edge) => {
      if (edge.id !== edgeId) return edge
      if (!label.trim()) {
        const { label: _drop, ...rest } = edge
        return rest
      }
      return { ...edge, label }
    }),
  }
  return validateDiagramJson(next)
}

/** The next free edge id in the `e1`, `e2`, ... series. */
export function nextEdgeId(diagram: Pick<DiagramJson, 'edges'>): string {
  const taken = new Set(diagram.edges.map((edge) => edge.id))
  for (let i = 1; i < 100_000; i += 1) {
    const id = `e${i}`
    if (!taken.has(id)) return id
  }
  fail('edges', 'no free edge id')
}

/** Return a copy with a new edge between two existing nodes. */
export function addDiagramEdge(diagram: DiagramJson, from: string, to: string, label = ''): DiagramJson {
  const id = nextEdgeId(diagram)
  const edge: DiagramEdge = { id, from, to, ...(label.trim() ? { label } : {}) }
  return validateDiagramJson({ ...diagram, edges: [...diagram.edges, edge] })
}

/** Return a copy without the named edge. */
export function removeDiagramEdge(diagram: DiagramJson, edgeId: string): DiagramJson {
  return validateDiagramJson({ ...diagram, edges: diagram.edges.filter((edge) => edge.id !== edgeId) })
}
