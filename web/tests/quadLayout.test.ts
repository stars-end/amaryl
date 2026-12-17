import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { planQuad } from '../src/sessions/quadLayout.ts'

describe('quadLayout: equal tracks for the four-slot presets', () => {
  it('4x1: four equal tracks that can all shrink (no per-harness minimum)', () => {
    const p = planQuad({ preset: 'row' })
    assert.equal(p.arrangement, 'row')
    assert.equal(p.columns, 'repeat(4, minmax(0, 1fr))')
    assert.deepEqual(p.visible, [0, 1, 2, 3])
  })

  it('2x2: two equal tracks, two rows', () => {
    const p = planQuad({ preset: 'grid' })
    assert.equal(p.arrangement, 'grid')
    assert.equal(p.columns, 'repeat(2, minmax(0, 1fr))')
    assert.deepEqual(p.visible, [0, 1, 2, 3])
  })

  it('the plan never depends on the canvas width or on what a slot renders', () => {
    assert.deepEqual(planQuad({ preset: 'row' }), planQuad({ preset: 'row', width: 320 }))
    assert.deepEqual(planQuad({ preset: 'grid' }), planQuad({ preset: 'grid', width: 4000 }))
  })
})
