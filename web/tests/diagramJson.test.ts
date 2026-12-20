/**
 * The editable `.diagram.json` artifact model: a small strict schema, pure
 * client-side edits, canonical JSON and the Markdown draft an Export queues.
 *
 * The file is untrusted agent output. Every test here is about refusing what
 * is not exactly the schema: unknown keys, own `__proto__`, wrong types,
 * dangling edges, duplicate ids, caps and oversized input.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  DIAGRAM_FENCE_INFO,
  DiagramJsonError,
  MAX_DIAGRAM_EDGES,
  MAX_DIAGRAM_ID_LENGTH,
  MAX_DIAGRAM_JSON_CHARS,
  MAX_DIAGRAM_LABEL_LENGTH,
  MAX_DIAGRAM_NODES,
  addDiagramEdge,
  moveDiagramNode,
  nextEdgeId,
  parseDiagramDraft,
  parseDiagramJson,
  removeDiagramEdge,
  renameDiagramEdge,
  renameDiagramNode,
  serializeDiagramDraft,
  serializeDiagramJson,
  validateDiagramJson,
  type DiagramJson,
} from '../src/lib/diagramJson.ts'

const valid = (): DiagramJson => ({
  version: 1,
  nodes: [
    { id: 'cart', label: 'Cart', x: 80, y: 120, w: 150, h: 60 },
    { id: 'pay', label: 'Payment', x: 420, y: 120 },
  ],
  edges: [{ id: 'e1', from: 'cart', to: 'pay', label: 'checkout' }],
})

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

describe('validateDiagramJson: the exact schema', () => {
  it('accepts a minimal diagram and keeps optional fields only when present', () => {
    const out = validateDiagramJson(valid())
    assert.deepEqual(out, valid())
    assert.equal('w' in out.nodes[1], false)
    assert.equal('h' in out.nodes[1], false)
    assert.equal('label' in out.edges[0], true)

    const bare = validateDiagramJson({
      version: 1,
      nodes: [{ id: 'a', label: 'A', x: 0, y: 0 }],
      edges: [],
    })
    assert.deepEqual(bare, { version: 1, nodes: [{ id: 'a', label: 'A', x: 0, y: 0 }], edges: [] })
  })

  it('allows an empty diagram, but not a wrong version or missing arrays', () => {
    assert.deepEqual(validateDiagramJson({ version: 1, nodes: [], edges: [] }), { version: 1, nodes: [], edges: [] })
    assert.throws(() => validateDiagramJson({ version: 2, nodes: [], edges: [] }), /version/)
    assert.throws(() => validateDiagramJson({ version: '1', nodes: [], edges: [] }), /version/)
    assert.throws(() => validateDiagramJson({ version: 1, nodes: [] }), /edges/)
    assert.throws(() => validateDiagramJson({ version: 1, edges: [] }), /nodes/)
    assert.throws(() => validateDiagramJson({ version: 1, nodes: {}, edges: [] }), /nodes/)
  })

  it('rejects unknown keys at every level, including own __proto__', () => {
    const extraRoot = { ...clone(valid()), extra: true }
    assert.throws(() => validateDiagramJson(extraRoot), /extra/)

    const extraNode = clone(valid()) as unknown as { nodes: Array<Record<string, unknown>> }
    extraNode.nodes[0].fill = '#fff'
    assert.throws(() => validateDiagramJson(extraNode), /fill/)

    const extraEdge = clone(valid()) as unknown as { edges: Array<Record<string, unknown>> }
    extraEdge.edges[0].weight = 2
    assert.throws(() => validateDiagramJson(extraEdge), /weight/)

    // JSON.parse creates an own data property for "__proto__"; it must be refused,
    // never read as a prototype or silently dropped.
    const polluted = JSON.parse(
      '{"version":1,"nodes":[{"id":"a","label":"A","x":0,"y":0,"__proto__":{"polluted":true}}],"edges":[]}',
    ) as unknown
    assert.throws(() => validateDiagramJson(polluted), /__proto__/)
    assert.equal(({} as Record<string, unknown>).polluted, undefined)
  })

  it('refuses non-plain objects, arrays, symbols and exotic prototypes', () => {
    assert.throws(() => validateDiagramJson(null), /object/)
    assert.throws(() => validateDiagramJson([]), /object/)
    assert.throws(() => validateDiagramJson(new Date()), /plain object/)
    const root = clone(valid()) as unknown as Record<string | symbol, unknown>
    root[Symbol('x')] = 1
    assert.throws(() => validateDiagramJson(root), /symbol/)
  })

  it('requires non-empty unique node ids, and edges that name existing nodes', () => {
    const missingId = clone(valid()) as unknown as { nodes: Array<Record<string, unknown>> }
    delete missingId.nodes[0].id
    assert.throws(() => validateDiagramJson(missingId), /nodes\[0\]\.id/)

    const blankId = clone(valid())
    blankId.nodes[0].id = '   '
    assert.throws(() => validateDiagramJson(blankId), /nodes\[0\]\.id/)

    const duplicateNode = clone(valid())
    duplicateNode.nodes[1].id = 'cart'
    assert.throws(() => validateDiagramJson(duplicateNode), /duplicate node id/)

    const dangling = clone(valid())
    dangling.edges[0].to = 'missing'
    assert.throws(() => validateDiagramJson(dangling), /edges\[0\]\.to/)

    const duplicateEdge = clone(valid())
    duplicateEdge.edges.push({ id: 'e1', from: 'pay', to: 'cart' })
    assert.throws(() => validateDiagramJson(duplicateEdge), /duplicate edge id/)
  })

  it('requires finite coordinates and positive finite node sizes', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '10']) {
      const node = clone(valid()) as unknown as { nodes: Array<Record<string, unknown>> }
      node.nodes[0].x = bad
      assert.throws(() => validateDiagramJson(node), /nodes\[0\]\.x/)
    }
    for (const bad of [0, -10, Number.NaN, '20']) {
      const node = clone(valid()) as unknown as { nodes: Array<Record<string, unknown>> }
      node.nodes[0].w = bad
      assert.throws(() => validateDiagramJson(node), /nodes\[0\]\.w/)
    }
  })

  it('caps node and edge counts, id and label lengths', () => {
    const tooManyNodes = { version: 1, nodes: [], edges: [] }
    for (let i = 0; i <= MAX_DIAGRAM_NODES; i += 1) {
      tooManyNodes.nodes.push({ id: `n${i}`, label: 'N', x: 0, y: 0 } as never)
    }
    assert.throws(() => validateDiagramJson(tooManyNodes), /nodes/)

    const tooManyEdges = clone(valid())
    for (let i = 0; i <= MAX_DIAGRAM_EDGES; i += 1) {
      tooManyEdges.edges.push({ id: `x${i}`, from: 'cart', to: 'pay' })
    }
    assert.throws(() => validateDiagramJson(tooManyEdges), /edges/)

    const longId = clone(valid())
    longId.nodes[0].id = 'a'.repeat(MAX_DIAGRAM_ID_LENGTH + 1)
    assert.throws(() => validateDiagramJson(longId), /nodes\[0\]\.id/)

    const longLabel = clone(valid())
    longLabel.nodes[0].label = 'a'.repeat(MAX_DIAGRAM_LABEL_LENGTH + 1)
    assert.throws(() => validateDiagramJson(longLabel), /nodes\[0\]\.label/)

    const longEdgeLabel = clone(valid())
    longEdgeLabel.edges[0].label = 'a'.repeat(MAX_DIAGRAM_LABEL_LENGTH + 1)
    assert.throws(() => validateDiagramJson(longEdgeLabel), /edges\[0\]\.label/)
  })

  it('parseDiagramJson reports readable errors and refuses oversized input before parsing', () => {
    assert.deepEqual(parseDiagramJson('{"version":1,"nodes":[],"edges":[]}'), { version: 1, nodes: [], edges: [] })
    assert.deepEqual(parseDiagramJson('{"version":1,"nodes":[{"id":"a","label":"A","x":1,"y":2}],"edges":[]}'), {
      version: 1,
      nodes: [{ id: 'a', label: 'A', x: 1, y: 2 }],
      edges: [],
    })
    // A UTF-8 BOM is whitespace to the server sniffer and must not break the browser parse.
    assert.deepEqual(parseDiagramJson('\ufeff{"version":1,"nodes":[],"edges":[]}'), { version: 1, nodes: [], edges: [] })
    assert.throws(
      () => parseDiagramJson('{"version":1,'),
      (err: unknown) => err instanceof DiagramJsonError && /invalid diagram json|not valid json/i.test(err.message),
    )
    assert.throws(
      () => parseDiagramJson('{"version":1,"nodes":[{"id":"a","label":"A","x":0,"y":0,"extra":1}],"edges":[]}'),
      (err: unknown) => err instanceof DiagramJsonError && /extra/.test(err.message),
    )
    assert.throws(
      () => parseDiagramJson(' '.repeat(MAX_DIAGRAM_JSON_CHARS + 1)),
      (err: unknown) => err instanceof DiagramJsonError && /too large|too long/i.test(err.message),
    )
  })
})

describe('client-side edits', () => {
  it('moves a node and renames node and edge labels without mutating the input', () => {
    const start = valid()
    const moved = moveDiagramNode(start, 'cart', 123.5, 77.5)
    assert.deepEqual(start, valid(), 'the original stays untouched')
    assert.deepEqual(moved.nodes[0], { id: 'cart', label: 'Cart', x: 123.5, y: 77.5, w: 150, h: 60 })

    const renamed = renameDiagramNode(moved, 'pay', 'Pay & confirm')
    assert.equal(renamed.nodes[1].label, 'Pay & confirm')
    assert.equal(renamed.nodes[0].label, 'Cart')

    const edgeRenamed = renameDiagramEdge(renamed, 'e1', 'take payment')
    assert.equal(edgeRenamed.edges[0].label, 'take payment')
    const cleared = renameDiagramEdge(edgeRenamed, 'e1', '   ')
    assert.equal('label' in cleared.edges[0], false, 'an empty edge label is omitted')
  })

  it('adds and removes edges with fresh unique ids, and refuses dangling ends', () => {
    const start = valid()
    const withEdge = addDiagramEdge(start, 'pay', 'cart', 'refund')
    assert.equal(withEdge.edges.length, 2)
    const added = withEdge.edges[1]
    assert.equal(added.from, 'pay')
    assert.equal(added.to, 'cart')
    assert.equal(added.label, 'refund')
    assert.ok(added.id && added.id !== 'e1')
    assert.equal(start.edges.length, 1, 'the original stays untouched')

    const without = removeDiagramEdge(withEdge, added.id)
    assert.deepEqual(without.edges.map((e) => e.id), ['e1'])

    assert.notEqual(nextEdgeId(withEdge), added.id)
    assert.throws(() => addDiagramEdge(start, 'cart', 'nope'), /unknown node/)
  })
})

describe('canonical JSON and the Export draft', () => {
  it('serializes canonical schema-order compact JSON that round-trips exactly', () => {
    const text = serializeDiagramJson(valid())
    assert.equal(
      text,
      '{"version":1,"nodes":[{"id":"cart","label":"Cart","x":80,"y":120,"w":150,"h":60},{"id":"pay","label":"Payment","x":420,"y":120}],"edges":[{"id":"e1","from":"cart","to":"pay","label":"checkout"}]}',
    )
    assert.deepEqual(parseDiagramJson(text), valid())
  })

  it('wraps the JSON in a canonical Markdown draft that parseDiagramDraft round-trips', () => {
    const draft = serializeDiagramDraft(valid(), 'Checkout flow')
    assert.equal(
      draft,
      [
        '## Diagram changes · Checkout flow',
        `\`\`\`${DIAGRAM_FENCE_INFO}`,
        serializeDiagramJson(valid()),
        '```',
      ].join('\n'),
    )
    assert.deepEqual(parseDiagramDraft(draft), valid())
    assert.equal(parseDiagramDraft('no fence here'), null)
    assert.equal(parseDiagramDraft('```amaryl-diagram\n{"version":1}\n```'), null)
  })

  it('collapses and caps the draft title, falling back to Untitled artifact', () => {
    assert.match(serializeDiagramDraft(valid(), '  Checkout\n  flow  '), /^## Diagram changes · Checkout flow\n/)
    assert.match(serializeDiagramDraft(valid(), '   '), /^## Diagram changes · Untitled artifact\n/)
    const long = serializeDiagramDraft(valid(), 'x'.repeat(200))
    const heading = long.split('\n')[0]
    assert.ok(heading.length <= '## Diagram changes · '.length + 120)
    assert.ok(heading.endsWith('…'))
  })
})


describe('DiagramJsonViewer source: SVG is built from React elements only', () => {
  const source = readFileSync(new URL('../src/components/artifacts/DiagramJsonViewer.tsx', import.meta.url), 'utf8')

  it('has no markup sink or script evaluation', () => {
    assert.doesNotMatch(source, /innerHTML|dangerouslySetInnerHTML|insertAdjacentHTML|createContextualFragment/)
    assert.doesNotMatch(source, /\beval\s*\(|new Function\b/)
  })

  it('draws nodes, edges and labels as SVG elements', () => {
    assert.match(source, /<svg\b/)
    assert.match(source, /<rect\b/)
    assert.match(source, /<text\b/)
    assert.match(source, /<line\b/)
    assert.match(source, /<path\b/)
  })
})
