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
