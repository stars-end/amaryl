/**
 * Decision Card Layout v1 (`decision-card-layout.v1`) — pure TypeScript mirror of
 * `amaryl/decision_artifacts.py::validate_layout`.
 *
 * The server validates the layout metadata and falls back to one column in artifact
 * order before sending `decision_view`; the client re-validates defensively so a
 * malformed/cached payload still renders every artifact in a single column.
 */

export const DECISION_LAYOUT_CATALOG_VERSION = 'decision-card-layout.v1'
export const MAX_LAYOUT_NODES = 24

const MAX_SAFE_EXPR_DEPTH = 6
const MAX_SAFE_EXPR_NODES = 32

const SAFE_OPS = new Set(['add', 'sub', 'mul', 'div', 'min', 'max', 'round', 'ceil', 'floor'])
const EXACT_ONE_OPS = new Set(['round', 'ceil', 'floor'])
const EXACT_TWO_OPS = new Set(['sub', 'div'])
const MIN_TWO_OPS = new Set(['add', 'mul', 'min', 'max'])

export interface DecisionCanvasNode {
  type: 'Canvas'
  children: string[]
}

export interface DecisionGridRowNode {
  type: 'GridRow'
  columns: 1 | 2
  ratio?: '1:1' | '2:1' | '1:2'
  children: string[]
}

export interface DecisionArtifactNode {
  type: 'Artifact'
  artifact_ref: string
  span?: 1 | 2
  children: []
}

export type DecisionLayoutNode = DecisionCanvasNode | DecisionGridRowNode | DecisionArtifactNode

export interface DecisionLayout {
  catalog_version: string
  root: string
  elements: Record<string, DecisionLayoutNode>
}

export interface DecisionLayoutValidation {
  ok: boolean
  errors: string[]
  layout?: DecisionLayout
}

export interface DecisionLayoutBinding {
  layout: DecisionLayout | null
  usedFallback: boolean
  warnings: string[]
}

export interface DecisionLayoutArtifact {
  id: string
}

const LAYOUT_KEYS = new Set(['catalog_version', 'root', 'elements'])
const RATIOS = new Set(['1:1', '2:1', '1:2'])
const CANVAS_KEYS = new Set(['type', 'children'])
const GRID_ROW_KEYS = new Set(['type', 'columns', 'ratio', 'children'])
const ARTIFACT_KEYS = new Set(['type', 'artifact_ref', 'span', 'children'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function extraKeys(obj: Record<string, unknown>, allowed: Set<string>): string[] {
  return Object.keys(obj).filter((key) => !allowed.has(key))
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

/**
 * Validate one `decision-card-layout.v1` object against the validated artifact ids.
 * Closed keys at every depth; acyclic from root; no orphan nodes; every artifact_ref
 * exists and is used at most once.
 */
export function validateDecisionLayout(
  layout: unknown,
  artifactIds: string[],
): DecisionLayoutValidation {
  const errors: string[] = []
  if (!isRecord(layout)) return { ok: false, errors: ['layout must be a JSON object'] }

  const extra = extraKeys(layout, LAYOUT_KEYS)
  if (extra.length > 0) errors.push(`layout: unexpected field(s) ${JSON.stringify(extra)}`)
  for (const key of ['catalog_version', 'root', 'elements']) {
    if (!(key in layout)) errors.push(`layout: missing ${key}`)
  }
  if ('catalog_version' in layout && layout.catalog_version !== DECISION_LAYOUT_CATALOG_VERSION) {
    errors.push(`layout: catalog_version must be ${JSON.stringify(DECISION_LAYOUT_CATALOG_VERSION)}`)
  }
  const root = layout.root
  const elements = layout.elements
  if (typeof root !== 'string' || root.trim().length === 0) {
    errors.push('layout.root must be a non-empty element id')
  } else if (root !== 'root') {
    errors.push('layout.root must be "root"')
  }
  if (!isRecord(elements)) {
    errors.push('layout.elements must be an object')
    return { ok: false, errors }
  }
  const rootNode = elements.root
  if (!isRecord(rootNode) || rootNode.type !== 'Canvas') {
    errors.push('layout.elements.root must be a Canvas node')
  }
  const nodeIds = Object.keys(elements)
  if (nodeIds.length === 0) errors.push('layout.elements must contain a root node')
  if (nodeIds.length > MAX_LAYOUT_NODES) {
    errors.push(`layout has ${nodeIds.length} nodes (max ${MAX_LAYOUT_NODES})`)
  }

  const allowedRefs = new Set(artifactIds.map((id) => String(id)))
  const refsSeen = new Set<string>()
  const parentOf = new Map<string, string>()
  const trackChildren = (nid: string, children: unknown): void => {
    if (!Array.isArray(children)) return
    const seen = new Set<string>()
    for (const child of children) {
      if (typeof child !== 'string') continue
      if (seen.has(child)) {
        errors.push(`layout: node ${JSON.stringify(nid)} lists duplicate child ${JSON.stringify(child)}`)
        continue
      }
      seen.add(child)
      const prev = parentOf.get(child)
      if (prev !== undefined) {
        errors.push(`layout: node ${JSON.stringify(child)} has multiple parents (${JSON.stringify(prev)}, ${JSON.stringify(nid)})`)
      } else {
        parentOf.set(child, nid)
      }
    }
  }
  for (const nid of nodeIds) {
    const raw = elements[nid]
    const where = `layout.elements[${JSON.stringify(nid)}]`
    if (!isRecord(raw)) {
      errors.push(`${where} must be an object`)
      continue
    }
    const type = raw.type
    if (type === 'Canvas') {
      const nodeExtra = extraKeys(raw, CANVAS_KEYS)
      if (nodeExtra.length > 0) errors.push(`${where}: unexpected field(s) ${JSON.stringify(nodeExtra)}`)
      if (!isStringArray(raw.children)) errors.push(`${where}.children must be a list of element ids`)
      trackChildren(nid, raw.children)
    } else if (type === 'GridRow') {
      const nodeExtra = extraKeys(raw, GRID_ROW_KEYS)
      if (nodeExtra.length > 0) errors.push(`${where}: unexpected field(s) ${JSON.stringify(nodeExtra)}`)
      const columns = raw.columns
      if (columns !== 1 && columns !== 2) errors.push(`${where}.columns must be 1 or 2`)
      if ('ratio' in raw && !(typeof raw.ratio === 'string' && RATIOS.has(raw.ratio))) {
        errors.push(`${where}.ratio must be one of 1:1, 2:1, 1:2`)
      }
      if (!isStringArray(raw.children)) errors.push(`${where}.children must be a list of element ids`)
      trackChildren(nid, raw.children)
    } else if (type === 'Artifact') {
      const nodeExtra = extraKeys(raw, ARTIFACT_KEYS)
      if (nodeExtra.length > 0) errors.push(`${where}: unexpected field(s) ${JSON.stringify(nodeExtra)}`)
      const ref = raw.artifact_ref
      if (typeof ref !== 'string' || ref.trim().length === 0) {
        errors.push(`${where}.artifact_ref must be a non-empty artifact id`)
      } else {
        if (!allowedRefs.has(ref)) {
          errors.push(`${where}.artifact_ref ${JSON.stringify(ref)} does not match a validated artifact`)
        }
        if (refsSeen.has(ref)) {
          errors.push(`${where}.artifact_ref ${JSON.stringify(ref)} is used more than once`)
        }
        refsSeen.add(ref)
      }
      const span = raw.span
      if ('span' in raw && span !== 1 && span !== 2) errors.push(`${where}.span must be 1 or 2`)
      if (!Array.isArray(raw.children) || raw.children.length !== 0) {
        errors.push(`${where}.children must be an empty list on Artifact nodes`)
      }
      trackChildren(nid, raw.children)
    } else {
      errors.push(`${where}.type must be Canvas, GridRow or Artifact`)
    }
  }
  if (typeof root === 'string' && parentOf.has(root)) {
    errors.push(`layout: root node ${JSON.stringify(root)} must not be a child of another node`)
  }

  if (typeof root === 'string' && root.length > 0) {
    if (!(root in elements)) {
      errors.push(`layout.root ${JSON.stringify(root)} is not in elements`)
    } else {
      const state = new Map<string, 1 | 2>()
      const reachable = new Set<string>()
      const walk = (nid: string, stack: Set<string>): void => {
        state.set(nid, 1)
        stack.add(nid)
        reachable.add(nid)
        const node = elements[nid]
        const children = isRecord(node) ? node.children : null
        if (Array.isArray(children)) {
          for (const child of children) {
            if (typeof child !== 'string') continue
            if (!(child in elements)) {
              errors.push(`layout: node ${JSON.stringify(nid)} references missing element ${JSON.stringify(child)}`)
            } else if (stack.has(child)) {
              errors.push(`layout: cycle detected through ${JSON.stringify(child)}`)
            } else if (!state.has(child)) {
              walk(child, stack)
            }
          }
        }
        stack.delete(nid)
        state.set(nid, 2)
      }
      walk(root, new Set())
      const orphans = nodeIds.filter((id) => !reachable.has(id)).sort()
      if (orphans.length > 0) {
        errors.push(`layout: unreachable node(s) ${JSON.stringify(orphans)}`)
      }
    }
  }

  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, errors: [], layout: layout as unknown as DecisionLayout }
}

/** Deterministic one-column layout in artifact order (the fail-closed fallback). */
export function fallbackDecisionLayout(artifacts: DecisionLayoutArtifact[]): DecisionLayout | null {
  if (artifacts.length === 0) return null
  const elements: Record<string, DecisionLayoutNode> = {
    root: { type: 'Canvas', children: ['row'] },
    row: {
      type: 'GridRow',
      columns: 1,
      children: artifacts.map((_, i) => `a${i}`),
    },
  }
  artifacts.forEach((artifact, i) => {
    elements[`a${i}`] = { type: 'Artifact', artifact_ref: artifact.id, children: [] }
  })
  return { catalog_version: DECISION_LAYOUT_CATALOG_VERSION, root: 'root', elements }
}

/**
 * Bind an optional layout to the validated artifacts:
 * - no artifacts -> no layout, no warning;
 * - absent layout -> 1-column fallback, no warning;
 * - invalid layout -> 1-column fallback + warning matching /1-column fallback/i.
 */
export function bindDecisionLayout(
  layout: unknown,
  artifacts: DecisionLayoutArtifact[],
): DecisionLayoutBinding {
  if (artifacts.length === 0) return { layout: null, usedFallback: false, warnings: [] }
  if (layout === undefined || layout === null) {
    return { layout: fallbackDecisionLayout(artifacts), usedFallback: true, warnings: [] }
  }
  const res = validateDecisionLayout(
    layout,
    artifacts.map((artifact) => artifact.id),
  )
  if (res.ok && res.layout) {
    return { layout: res.layout, usedFallback: false, warnings: [] }
  }
  return {
    layout: fallbackDecisionLayout(artifacts),
    usedFallback: true,
    warnings: [`Invalid decision layout (${res.errors.slice(0, 4).join('; ')}); using 1-column fallback.`],
  }
}

function asFiniteNumber(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return value === 0 ? 0 : value
}

function lookupLiveField(liveData: unknown, liveId: string, field: string): unknown {
  if (!isRecord(liveData) || !Object.prototype.hasOwnProperty.call(liveData, liveId)) return undefined
  let current: unknown = liveData[liveId]
  if (!isRecord(current)) return undefined
  if ('status' in current && current.status !== 'ok') return undefined
  if (Object.prototype.hasOwnProperty.call(current, field)) return current[field]
  if (!field.includes('.')) return undefined
  for (const part of field.split('.')) {
    if (!part || !isRecord(current) || !Object.prototype.hasOwnProperty.call(current, part)) return undefined
    current = current[part]
  }
  return current
}

/**
 * Evaluate a closed server-validated SafeExpr AST deterministically.
 * Any null/invalid operand, division by zero, unavailable/missing/non-finite
 * value, or expression beyond the depth/node caps yields null (never NaN/Infinity).
 */
export function evalSafeExpr(
  expr: unknown,
  params: Record<string, unknown> | null | undefined,
  liveData: Record<string, unknown> | null | undefined,
): number | null {
  let nodeCount = 0

  const visit = (node: unknown, depth: number): number | null => {
    nodeCount += 1
    if (depth > MAX_SAFE_EXPR_DEPTH || nodeCount > MAX_SAFE_EXPR_NODES) return null
    if (typeof node === 'number') return asFiniteNumber(node)
    if (!isRecord(node)) return null

    const keys = Object.keys(node)
    if (keys.length === 1 && keys[0] === 'ref') {
      const key = node.ref
      if (typeof key !== 'string' || !key) return null
      if (!isRecord(params) || !Object.prototype.hasOwnProperty.call(params, key)) return null
      const value = params[key]
      if (typeof value === 'boolean') return value ? 1 : 0
      return asFiniteNumber(value)
    }

    if (keys.length === 1 && keys[0] === 'live_ref') {
      const liveRef = node.live_ref
      if (typeof liveRef !== 'string' || liveRef.length === 0) return null
      if (/\s/.test(liveRef)) return null
      const dot = liveRef.indexOf('.')
      if (dot <= 0 || dot === liveRef.length - 1) return null
      const liveId = liveRef.slice(0, dot)
      const field = liveRef.slice(dot + 1)
      return asFiniteNumber(lookupLiveField(liveData, liveId, field))
    }

    if (keys.length === 2 && 'op' in node && 'args' in node) {
      const op = node.op
      const args = node.args
      if (typeof op !== 'string' || !SAFE_OPS.has(op)) return null
      if (!Array.isArray(args) || args.length === 0) return null
      if (EXACT_ONE_OPS.has(op) && args.length !== 1) return null
      if (EXACT_TWO_OPS.has(op) && args.length !== 2) return null
      if (MIN_TWO_OPS.has(op) && args.length < 2) return null

      const values: number[] = []
      for (const arg of args) {
        const value = visit(arg, depth + 1)
        if (value === null) return null
        values.push(value)
      }

      let result: number
      switch (op) {
        case 'add':
          result = values.reduce((sum, value) => sum + value, 0)
          break
        case 'sub':
          result = values[0] - values[1]
          break
        case 'mul':
          result = values.reduce((product, value) => product * value, 1)
          break
        case 'div':
          if (values[1] === 0) return null
          result = values[0] / values[1]
          break
        case 'min':
          result = Math.min(...values)
          break
        case 'max':
          result = Math.max(...values)
          break
        case 'round':
          result = Math.round(values[0])
          break
        case 'ceil':
          result = Math.ceil(values[0])
          break
        case 'floor':
          result = Math.floor(values[0])
          break
        default:
          return null
      }
      return asFiniteNumber(result)
    }
    return null
  }

  return visit(expr, 1)
}

function canonicalizeJson(value: unknown): unknown {
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new RangeError(`Cannot serialize non-finite number in bindings payload: ${String(value)}`)
  }
  if (Array.isArray(value)) return value.map(canonicalizeJson)
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>
    const record = value as Record<string, unknown>
    for (const key of Object.keys(record).sort()) {
      if (key === '__proto__') {
        throw new TypeError('Cannot serialize "__proto__" key in bindings payload')
      }
      out[key] = canonicalizeJson(record[key])
    }
    return out
  }
  return value
}

/** Canonical compact JSON with recursively sorted object keys. */
export function formatBindingsPayload(values: Record<string, unknown>): string {
  return JSON.stringify(canonicalizeJson(values)) ?? '{}'
}

/** Extract the object between a `[bindings]` line and a `[/bindings]` line; null if absent/invalid. */
export function parseBindingsPayload(answerBody: string | null | undefined): Record<string, unknown> | null {
  if (typeof answerBody !== 'string') return null
  const lines = answerBody.split(/\r?\n/)
  let start = -1
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].trim() === '[bindings]') {
      start = i
      break
    }
  }
  if (start < 0) return null
  let end = -1
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '[/bindings]') {
      end = i
      break
    }
  }
  if (end < 0) return null
  const raw = lines.slice(start + 1, end).join('\n').trim()
  if (!raw) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return null
  } catch {
    return null
  }
}

/** Build the configured answer body: option, optional canonical [bindings] block, optional note. */
export function buildAnswerBody(
  option: string,
  bindings: Record<string, unknown> | null,
  note?: string | null,
): string {
  let body = option
  if (bindings !== null && bindings !== undefined) {
    body += `\n[bindings]\n${formatBindingsPayload(bindings)}\n[/bindings]`
  }
  if (note) body += `\n\n${note}`
  return body
}
