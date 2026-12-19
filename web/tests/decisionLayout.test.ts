import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  DECISION_LAYOUT_CATALOG_VERSION,
  MAX_LAYOUT_NODES,
  bindDecisionLayout,
  fallbackDecisionLayout,
  validateDecisionLayout,
} from '../src/lib/decisionLayout.ts'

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
