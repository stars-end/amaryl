import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  DECISION_LAYOUT_CATALOG_VERSION,
  MAX_LAYOUT_NODES,
  bindDecisionLayout,
  buildAnswerBody,
  evalSafeExpr,
  fallbackDecisionLayout,
  formatBindingsPayload,
  parseBindingsPayload,
  validateDecisionLayout,
} from '../src/lib/decisionLayout.ts'
import type { DecisionSafeExpr, DecisionSafeExprOp } from '../src/types.ts'

const artifactIds = ['table1', 'diagram1']

function validLayout() {
  return {
    catalog_version: DECISION_LAYOUT_CATALOG_VERSION,
    root: 'root',
    elements: {
      root: { type: 'Canvas', children: ['row1'] },
      row1: { type: 'GridRow', columns: 2, ratio: '2:1', children: ['a1', 'a2'] },
      a1: { type: 'Artifact', artifact_ref: 'table1', span: 1, children: [] },
      a2: { type: 'Artifact', artifact_ref: 'diagram1', span: 1, children: [] },
    },
  }
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value))
}

describe('decision layout binding (decision-card-layout.v1)', () => {
  it('accepts a valid Canvas -> GridRow -> Artifact layout unchanged', () => {
    const layout = validLayout()
    const res = validateDecisionLayout(layout, artifactIds)
    assert.equal(res.ok, true)
    assert.deepEqual(res.errors, [])
    assert.deepEqual(res.layout, layout)
    const bound = bindDecisionLayout(layout, artifactIds.map((id) => ({ id })))
    assert.equal(bound.usedFallback, false)
    assert.deepEqual(bound.layout, layout)
    assert.deepEqual(bound.warnings, [])
  })

  it('builds a deterministic single-column fallback in artifact order', () => {
    const layout = fallbackDecisionLayout([{ id: 'table1' }, { id: 'diagram1' }])!
    assert.ok(layout)
    assert.equal(layout.catalog_version, DECISION_LAYOUT_CATALOG_VERSION)
    assert.equal(layout.root, 'root')
    const root = layout.elements.root as { type: string; children: string[] }
    assert.equal(root.type, 'Canvas')
    assert.equal(root.children.length, 1)
    const row = layout.elements[root.children[0]] as { type: string; columns: number; children: string[] }
    assert.equal(row.type, 'GridRow')
    assert.equal(row.columns, 1)
    assert.equal(row.children.length, 2)
    const refs = row.children.map((id) => (layout.elements[id] as { artifact_ref: string }).artifact_ref)
    assert.deepEqual(refs, ['table1', 'diagram1'])
    for (const id of row.children) {
      const node = layout.elements[id] as { type: string; children: unknown[] }
      assert.equal(node.type, 'Artifact')
      assert.deepEqual(node.children, [])
    }
    assert.equal(fallbackDecisionLayout([]), null)
  })

  it('rejects cycles, orphans, unknown or duplicate artifact refs, and malformed nodes', () => {
    const cases: Array<[string, unknown]> = []

    const cycle = validLayout()
    ;(cycle.elements.root as { children: string[] }).children = ['row1']
    ;(cycle.elements.row1 as { children: string[] }).children = ['root']
    cases.push(['cycle', cycle])

    const orphan = validLayout()
    ;(orphan.elements as Record<string, unknown>).ghost = { type: 'Artifact', artifact_ref: 'diagram1', children: [] }
    cases.push(['orphan', orphan])

    const unknown = validLayout()
    ;(unknown.elements.a2 as { artifact_ref: string }).artifact_ref = 'missing'
    cases.push(['unknown ref', unknown])

    const duplicate = validLayout()
    ;(duplicate.elements.a2 as { artifact_ref: string }).artifact_ref = 'table1'
    cases.push(['duplicate ref', duplicate])

    const badRatio = validLayout()
    ;(badRatio.elements.row1 as { ratio: string }).ratio = '3:1'
    cases.push(['bad ratio', badRatio])

    const badColumns = validLayout()
    ;(badColumns.elements.row1 as { columns: number }).columns = 3
    cases.push(['bad columns', badColumns])

    const artifactChildren = validLayout()
    ;(artifactChildren.elements.a1 as { children: string[] }).children = ['a2']
    cases.push(['artifact children', artifactChildren])

    const badSpan = validLayout()
    ;(badSpan.elements.a1 as { span: number }).span = 5
    cases.push(['bad span', badSpan])

    const badCatalog = validLayout()
    badCatalog.catalog_version = 'other.v9'
    cases.push(['bad catalog', badCatalog])

    const extraKey = validLayout()
    ;(extraKey.elements.a1 as Record<string, unknown>).onclick = 'alert(1)'
    cases.push(['extra key', extraKey])

    const noRoot = validLayout()
    noRoot.root = 'missing-root'
    cases.push(['missing root', noRoot])

    const renamedRoot = validLayout()
    const elementsWithCanvas = renamedRoot.elements as Record<string, unknown>
    elementsWithCanvas.canvas = elementsWithCanvas.root
    delete elementsWithCanvas.root
    renamedRoot.root = 'canvas'
    cases.push(['root must be named root', renamedRoot])

    const nonCanvasRoot = validLayout()
    ;(nonCanvasRoot.elements as Record<string, unknown>).root = {
      type: 'GridRow',
      columns: 1,
      children: ['row1'],
    }
    cases.push(['root must be Canvas', nonCanvasRoot])

    const duplicateChild = validLayout()
    ;(duplicateChild.elements.root as { children: string[] }).children = ['row1', 'row1']
    cases.push(['duplicate child', duplicateChild])

    const multiParent = validLayout()
    ;(multiParent.elements.root as { children: string[] }).children = ['row1', 'a1']
    cases.push(['multiple parents', multiParent])

    for (const [label, layout] of cases) {
      const res = validateDecisionLayout(layout, artifactIds)
      assert.equal(res.ok, false, label)
      assert.ok(res.errors.length > 0, label)
      const bound = bindDecisionLayout(layout, artifactIds.map((id) => ({ id })))
      assert.equal(bound.usedFallback, true, label)
      assert.ok(bound.warnings.length > 0, label)
      assert.match(bound.warnings.join(' '), /fallback/i, label)
      const root = bound.layout!.elements[bound.layout!.root] as { children: string[] }
      const row = bound.layout!.elements[root.children[0]] as { columns: number; children: string[] }
      assert.equal(row.columns, 1, label)
      assert.deepEqual(
        row.children.map((id) => (bound.layout!.elements[id] as { artifact_ref: string }).artifact_ref),
        artifactIds,
        label,
      )
    }
  })

  it('rejects layouts with more than the node cap and non-object input', () => {
    const elements: Record<string, unknown> = {
      root: { type: 'Canvas', children: [] },
    }
    let prev = 'root'
    for (let i = 0; i < MAX_LAYOUT_NODES + 1; i += 1) {
      const id = `n${i}`
      elements[prev] = { type: 'Canvas', children: [id] }
      elements[id] = { type: 'Canvas', children: [] }
      prev = id
    }
    const tooMany = { catalog_version: DECISION_LAYOUT_CATALOG_VERSION, root: 'root', elements }
    assert.equal(Object.keys(elements).length, MAX_LAYOUT_NODES + 2)
    const res = validateDecisionLayout(tooMany, [])
    assert.equal(res.ok, false)
    assert.match(res.errors.join(' '), /nodes/i)

    for (const raw of [null, undefined, 'x', 42, [], {}]) {
      assert.equal(validateDecisionLayout(raw, artifactIds).ok, false)
    }
  })

  it('missing layout falls back without a warning; invalid layout warns; no artifacts yields null', () => {
    const artifacts = artifactIds.map((id) => ({ id }))
    const absent = bindDecisionLayout(undefined, artifacts)
    assert.equal(absent.usedFallback, true)
    assert.deepEqual(absent.warnings, [])
    assert.ok(absent.layout)
    assert.equal((absent.layout!.elements[absent.layout!.root] as { children: string[] }).children.length, 1)

    const invalid = bindDecisionLayout(clone({ catalog_version: 'bad', root: 'root', elements: {} }), artifacts)
    assert.equal(invalid.usedFallback, true)
    assert.match(invalid.warnings.join(' '), /1-column fallback/i)
    assert.ok(invalid.layout)

    const none = bindDecisionLayout(validLayout(), [])
    assert.equal(none.layout, null)
    assert.deepEqual(none.warnings, [])
    assert.equal(none.usedFallback, false)
  })
})

function seededRandom(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x100000000
  }
}

function nestedExpr(depth: number): DecisionSafeExpr {
  let expr: DecisionSafeExpr = 1
  for (let i = 1; i < depth; i += 1) {
    expr = { op: 'add', args: [expr, 1] }
  }
  return expr
}

describe('SafeExpr evaluation (decision-card-layout.v1)', () => {
  const params = { count: 4, ratio: 2.5, enabled: true, disabled: false, zero: 0 }
  const liveData = {
    quota: { status: 'ok', remaining: 120, used: 30.5 },
    plain: { remaining: 5 },
    offline: { status: 'unavailable', reason: 'reader offline', remaining: 999 },
    bad: {
      status: 'ok',
      nan: Number.NaN,
      inf: Number.POSITIVE_INFINITY,
      text: '12',
      flag: true,
    },
  }

  it('evaluates literals, params, and live refs', () => {
    assert.equal(evalSafeExpr(3.5, params, liveData), 3.5)
    assert.equal(evalSafeExpr({ ref: 'count' }, params, liveData), 4)
    assert.equal(evalSafeExpr({ ref: 'ratio' }, params, liveData), 2.5)
    assert.equal(evalSafeExpr({ ref: 'enabled' }, params, liveData), 1)
    assert.equal(evalSafeExpr({ ref: 'disabled' }, params, liveData), 0)
    assert.equal(evalSafeExpr({ live_ref: 'quota.remaining' }, params, liveData), 120)
    assert.equal(evalSafeExpr({ live_ref: 'plain.remaining' }, params, liveData), 5)
  })

  it('evaluates every op with deterministic table cases', () => {
    const cases: Array<[string, DecisionSafeExpr, number | null]> = [
      ['add', { op: 'add', args: [1, { ref: 'count' }, { live_ref: 'quota.used' }] }, 35.5],
      ['sub', { op: 'sub', args: [10, 3] }, 7],
      ['mul', { op: 'mul', args: [2, 3, 4] }, 24],
      ['div', { op: 'div', args: [7, 2] }, 3.5],
      ['min', { op: 'min', args: [5, 2, 9] }, 2],
      ['max', { op: 'max', args: [5, 2, 9] }, 9],
      ['round', { op: 'round', args: [2.6] }, 3],
      ['ceil', { op: 'ceil', args: [2.1] }, 3],
      ['floor', { op: 'floor', args: [2.9] }, 2],
      [
        'nested',
        {
          op: 'add',
          args: [
            { op: 'mul', args: [{ ref: 'count' }, 2] },
            { op: 'div', args: [10, 4] },
          ],
        },
        10.5,
      ],
      [
        'nested min/max',
        {
          op: 'min',
          args: [
            { op: 'max', args: [{ ref: 'ratio' }, 1] },
            { op: 'ceil', args: [{ ref: 'count' }] },
            3,
          ],
        },
        2.5,
      ],
    ]
    for (const [label, expr, expected] of cases) {
      assert.equal(evalSafeExpr(expr, params, liveData), expected, label)
      assert.equal(evalSafeExpr(expr, params, liveData), expected, `${label} deterministic`)
    }
  })

  it('returns null on division by zero, non-finite values, and null operands', () => {
    const cases: Array<[string, DecisionSafeExpr]> = [
      ['div literal zero', { op: 'div', args: [1, 0] }],
      ['div zero ref', { op: 'div', args: [1, { ref: 'zero' }] }],
      ['div zero over zero', { op: 'div', args: [0, 0] }],
      ['mul overflow', { op: 'mul', args: [1e308, 10] }],
      ['add overflow', { op: 'add', args: [Number.MAX_VALUE, Number.MAX_VALUE] }],
    ]
    for (const [label, expr] of cases) {
      assert.equal(evalSafeExpr(expr, params, liveData), null, label)
    }
    for (const raw of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      assert.equal(evalSafeExpr(raw, params, liveData), null, String(raw))
    }
    const nullCases: Array<[string, DecisionSafeExpr]> = [
      ['missing ref', { ref: 'missing' }],
      ['empty ref', { ref: '' }],
      ['non-numeric ref', { ref: 'label' }],
      ['proto ref', { ref: 'toString' }],
      ['nan param', { ref: 'nan' }],
      ['inf param', { ref: 'inf' }],
      ['add with null operand', { op: 'add', args: [1, { ref: 'missing' }] }],
      ['nested null propagates', { op: 'max', args: [{ op: 'div', args: [4, 0] }, 100] }],
      ['round null operand', { op: 'round', args: [{ ref: 'missing' }] }],
    ]
    for (const [label, expr] of nullCases) {
      assert.equal(
        evalSafeExpr(expr, { ...params, label: 'x', nan: Number.NaN, inf: Number.POSITIVE_INFINITY }, liveData),
        null,
        label,
      )
    }
  })

  it('returns null for unavailable, missing, or non-finite live_ref values', () => {
    const cases: Array<[string, string]> = [
      ['unavailable status', 'offline.remaining'],
      ['missing live id', 'nope.remaining'],
      ['missing field', 'quota.missing'],
      ['empty field', 'quota.'],
      ['empty live id', '.remaining'],
      ['no dot', 'quota'],
      ['bad field with dot', 'quota..remaining'],
      ['non-finite nan', 'bad.nan'],
      ['non-finite inf', 'bad.inf'],
      ['non-numeric text', 'bad.text'],
      ['boolean field', 'bad.flag'],
    ]
    for (const [label, ref] of cases) {
      assert.equal(evalSafeExpr({ live_ref: ref }, params, liveData), null, label)
    }
    assert.equal(evalSafeExpr({ live_ref: 'quota.remaining' }, params, null), null)
    assert.equal(evalSafeExpr({ live_ref: 'quota.remaining' }, params, {}), null)
    assert.equal(evalSafeExpr({ live_ref: 'quota.remaining' }, params, { quota: null }), null)
    assert.equal(evalSafeExpr({ live_ref: 'quota.remaining' }, params, { quota: 'ok' }), null)
    assert.equal(evalSafeExpr({ live_ref: 'quota.remaining' }, null, liveData), 120)
    assert.equal(evalSafeExpr({ ref: 'count' }, null, liveData), null)
  })

  it('rejects malformed AST shapes, wrong arities, and caps depth and node count', () => {
    const malformed: unknown[] = [
      null,
      undefined,
      true,
      '1',
      [],
      {},
      { ref: 1 },
      { ref: 'count', extra: 1 },
      { live_ref: 1 },
      { live_ref: 'quota.remaining', extra: 1 },
      { op: 'pow', args: [1, 2] },
      { op: 'add', args: [] },
      { op: 'add', args: 1 },
      { op: 'add', args: [1] },
      { op: 'sub', args: [1] },
      { op: 'sub', args: [1, 2, 3] },
      { op: 'div', args: [1] },
      { op: 'round', args: [1, 2] },
      { op: 'ceil', args: [] },
      { op: 'floor', args: '1' },
      { op: 'add', args: [1, 2], extra: 1 },
      { op: 'add', args: [1, true] },
    ]
    for (const expr of malformed) {
      assert.equal(evalSafeExpr(expr, params, liveData), null, JSON.stringify(expr))
    }

    assert.equal(evalSafeExpr(nestedExpr(6), params, liveData), 6)
    assert.equal(evalSafeExpr(nestedExpr(7), params, liveData), null)
    assert.equal(evalSafeExpr(nestedExpr(12), params, liveData), null)

    assert.equal(evalSafeExpr({ op: 'add', args: Array(31).fill(1) }, params, liveData), 31)
    assert.equal(evalSafeExpr({ op: 'add', args: Array(32).fill(1) }, params, liveData), null)
    assert.equal(evalSafeExpr({ op: 'max', args: Array(32).fill(1) }, params, liveData), null)
  })

  it('seeded random expressions are deterministic and always finite or null', () => {
    const rand = seededRandom(0xc0ffee)
    const leaves = (): DecisionSafeExpr => {
      const pick = Math.floor(rand() * 8)
      if (pick === 0) return 0
      if (pick === 1) return 1
      if (pick === 2) return -2.5
      if (pick === 3) return 100
      if (pick === 4) return { ref: 'count' }
      if (pick === 5) return { ref: 'ratio' }
      if (pick === 6) return { live_ref: 'quota.remaining' }
      return { live_ref: 'offline.remaining' }
    }
    const ops: Array<{ op: DecisionSafeExprOp; min: number; max: number }> = [
      { op: 'add', min: 2, max: 3 },
      { op: 'sub', min: 2, max: 2 },
      { op: 'mul', min: 2, max: 3 },
      { op: 'div', min: 2, max: 2 },
      { op: 'min', min: 2, max: 3 },
      { op: 'max', min: 2, max: 3 },
      { op: 'round', min: 1, max: 1 },
      { op: 'ceil', min: 1, max: 1 },
      { op: 'floor', min: 1, max: 1 },
    ]
    const makeExpr = (depth: number): DecisionSafeExpr => {
      if (depth >= 4 || rand() < 0.3) return leaves()
      const spec = ops[Math.floor(rand() * ops.length)]
      const arity = spec.min + Math.floor(rand() * (spec.max - spec.min + 1))
      const args: DecisionSafeExpr[] = []
      for (let i = 0; i < arity; i += 1) args.push(makeExpr(depth + 1))
      return { op: spec.op, args }
    }
    let sawNull = false
    let sawNumber = false
    for (let i = 0; i < 400; i += 1) {
      const expr = makeExpr(0)
      const first = evalSafeExpr(expr, params, liveData)
      const second = evalSafeExpr(JSON.parse(JSON.stringify(expr)), params, liveData)
      assert.equal(first, second, `deterministic expression #${i}`)
      assert.ok(first === null || (typeof first === 'number' && Number.isFinite(first)), `finite-or-null #${i}`)
      if (first === null) sawNull = true
      else sawNumber = true
    }
    assert.ok(sawNumber, 'random loop should exercise numeric results')
    assert.ok(sawNull, 'random loop should exercise unavailable live_ref / div0 nulls')
  })
})

function reverseKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reverseKeysDeep)
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).reverse()) {
      out[key] = reverseKeysDeep((value as Record<string, unknown>)[key])
    }
    return out
  }
  return value
}

function randomJsonValue(rand: () => number, depth: number): unknown {
  const pick = Math.floor(rand() * (depth >= 3 ? 4 : 6))
  if (pick === 0) return null
  if (pick === 1) return rand() < 0.5
  if (pick === 2) return Math.round((rand() * 2000 - 1000) * 10) / 10
  if (pick === 3) return `v${Math.floor(rand() * 1000)}`
  if (pick === 4) {
    const length = Math.floor(rand() * 4)
    const out: unknown[] = []
    for (let i = 0; i < length; i += 1) out.push(randomJsonValue(rand, depth + 1))
    return out
  }
  const keys = ['z', 'a', 'm', 'k1', 'b']
  const count = Math.floor(rand() * 5)
  const out: Record<string, unknown> = {}
  for (let i = 0; i < count; i += 1) {
    out[keys[Math.floor(rand() * keys.length)]] = randomJsonValue(rand, depth + 1)
  }
  return out
}

function randomBindingsObject(rand: () => number): Record<string, unknown> {
  const keys = ['extra_budget', 'approvals', 'mode', 'count', 'z_note']
  const count = 1 + Math.floor(rand() * keys.length)
  const out: Record<string, unknown> = {}
  for (let i = 0; i < count; i += 1) {
    out[keys[Math.floor(rand() * keys.length)]] = randomJsonValue(rand, 0)
  }
  return out
}

describe('canonical [bindings] payload', () => {
  it('formats compact JSON with recursively sorted keys', () => {
    assert.equal(formatBindingsPayload({}), '{}')
    assert.equal(formatBindingsPayload({ b: 2, a: 1 }), '{"a":1,"b":2}')
    assert.equal(
      formatBindingsPayload({ z: { b: 1, a: 2 }, a: [{ y: 1, x: 2 }], m: true }),
      '{"a":[{"x":2,"y":1}],"m":true,"z":{"a":2,"b":1}}',
    )
    assert.equal(
      formatBindingsPayload({ b: { d: 4, c: 3 }, a: 1 }),
      formatBindingsPayload({ a: 1, b: { c: 3, d: 4 } }),
    )
  })

  it('builds answer bodies with an optional bindings block and note', () => {
    assert.equal(
      buildAnswerBody('Approve', { extra_budget: 180 }, 'Ship it'),
      'Approve\n[bindings]\n{"extra_budget":180}\n[/bindings]\n\nShip it',
    )
    assert.equal(
      buildAnswerBody('Approve', { b: 2, a: 1 }),
      'Approve\n[bindings]\n{"a":1,"b":2}\n[/bindings]',
    )
    assert.equal(
      buildAnswerBody('Approve', { extra_budget: 180 }),
      'Approve\n[bindings]\n{"extra_budget":180}\n[/bindings]',
    )
    assert.equal(buildAnswerBody('Defer', null, 'Later'), 'Defer\n\nLater')
    assert.equal(buildAnswerBody('Defer', null, ''), 'Defer')
    assert.equal(buildAnswerBody('Defer', null), 'Defer')
    assert.equal(buildAnswerBody('Approve', {}, 'note'), 'Approve\n[bindings]\n{}\n[/bindings]\n\nnote')
  })

  it('parses the block between [bindings] and [/bindings] or returns null', () => {
    assert.deepEqual(
      parseBindingsPayload('Approve\n[bindings]\n{"extra_budget":180}\n[/bindings]\n\nShip it'),
      { extra_budget: 180 },
    )
    assert.deepEqual(
      parseBindingsPayload('Approve\r\n[bindings]\r\n{"a":1,"b":[2,3]}\r\n[/bindings]'),
      { a: 1, b: [2, 3] },
    )
    assert.deepEqual(
      parseBindingsPayload('prefix\n[bindings]\n{\n  "a": 1\n}\n[/bindings]\nsuffix'),
      { a: 1 },
    )
    const invalid: Array<string | null | undefined> = [
      null,
      undefined,
      '',
      'Approve',
      'Approve\n[bindings]\n{"a":1}',
      'Approve\n[bindings]\nnot json\n[/bindings]',
      'Approve\n[bindings]\n[1,2]\n[/bindings]',
      'Approve\n[bindings]\n"x"\n[/bindings]',
      'Approve\n[bindings]\nnull\n[/bindings]',
      'Approve\n[bindings]\n\n[/bindings]',
      'Approve\n[/bindings]\n{"a":1}\n[bindings]',
    ]
    for (const body of invalid) {
      assert.equal(parseBindingsPayload(body), null, String(body))
    }
  })

  it('rejects __proto__ keys instead of silently dropping them', () => {
    const ownProto = JSON.parse('{"__proto__":{"polluted":true},"a":1}') as Record<string, unknown>
    assert.ok(Object.prototype.hasOwnProperty.call(ownProto, '__proto__'))
    assert.throws(() => formatBindingsPayload(ownProto), /__proto__/)
    assert.equal(({} as Record<string, unknown>).polluted, undefined)

    const nestedProto = JSON.parse('{"nested":[{"__proto__":1}]}') as Record<string, unknown>
    assert.throws(() => formatBindingsPayload(nestedProto), /__proto__/)
    assert.equal(({} as Record<string, unknown>).polluted, undefined)

    const definedProto: Record<string, unknown> = { a: 1 }
    Object.defineProperty(definedProto, '__proto__', { value: 'x', enumerable: true, configurable: true })
    assert.throws(() => formatBindingsPayload(definedProto), /__proto__/)
    assert.equal(formatBindingsPayload({ a: 1 }), '{"a":1}')
  })

  it('throws on non-finite numbers instead of emitting null', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      assert.throws(() => formatBindingsPayload({ value: bad }), /finite/i, String(bad))
      assert.throws(() => formatBindingsPayload({ nested: [{ value: bad }] }), /finite/i, String(bad))
      assert.throws(
        () => formatBindingsPayload({ ok: 1, bad }),
        /finite/i,
        `${String(bad)} alongside a finite value`,
      )
    }
    assert.throws(() => buildAnswerBody('Approve', { amount: Number.NaN }), /finite/i)
    assert.equal(formatBindingsPayload({ ok: 1, zero: 0, neg: -2.5 }), '{"neg":-2.5,"ok":1,"zero":0}')
  })

  it('round-trips seeded random bindings values through build and parse', () => {
    const rand = seededRandom(0xbeef)
    const options = ['Approve', 'Hold', 'Defer']
    for (let i = 0; i < 200; i += 1) {
      const values = randomBindingsObject(rand)
      const option = options[Math.floor(rand() * options.length)]
      const note = rand() < 0.5 ? `note ${i}` : ''
      const body = buildAnswerBody(option, values, note)
      assert.deepEqual(parseBindingsPayload(body), values, `round-trip #${i}`)
      assert.equal(body.split('\n')[0], option, `option line #${i}`)
      assert.ok(body.includes('\n[bindings]\n'), `block start #${i}`)
      assert.ok(body.includes('\n[/bindings]'), `block end #${i}`)
      const canonical = formatBindingsPayload(values)
      assert.equal(canonical, JSON.stringify(JSON.parse(canonical)), `compact #${i}`)
      assert.equal(canonical, formatBindingsPayload(reverseKeysDeep(values)), `key order #${i}`)
      if (note) assert.ok(body.endsWith(`\n\n${note}`), `note #${i}`)
    }
  })
})
