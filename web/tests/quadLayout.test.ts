import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { AGY_MIN_PX, OPENCODE_MIN_PX, planQuad, slotMinPx } from '../src/sessions/quadLayout.ts'

const agy = [AGY_MIN_PX, AGY_MIN_PX, AGY_MIN_PX, AGY_MIN_PX]
const mixed = [OPENCODE_MIN_PX, AGY_MIN_PX, AGY_MIN_PX, AGY_MIN_PX]

describe('quadLayout: responsive four-slot presets', () => {
  it('four agy panes fit in a row at 3440 (canvas ~2794 after sidebar + docked Feed)', () => {
    const p = planQuad({ preset: 'row', width: 2794, mins: agy })
    assert.equal(p.arrangement, 'row')
    assert.equal(p.columns, 'minmax(380px, 1fr) minmax(380px, 1fr) minmax(380px, 1fr) minmax(380px, 1fr)')
    assert.deepEqual(p.visible, [0, 1, 2, 3])
  })

  it('row is refused the moment one column would fall under its min width', () => {
    assert.equal(planQuad({ preset: 'row', width: 1520, mins: agy }).arrangement, 'row')
    assert.equal(planQuad({ preset: 'row', width: 1519, mins: agy }).arrangement, 'grid')
  })

  it('falls back to 2x2 at 2200-2560 for mixed OpenCode + agy (OpenCode needs 780)', () => {
    for (const width of [1160, 1554, 1800, 1919]) {
      const p = planQuad({ preset: 'row', width, mins: mixed })
      assert.equal(p.arrangement, 'grid', `width=${width}`)
      assert.equal(p.columns, 'minmax(780px, 1fr) minmax(380px, 1fr)', `width=${width}`)
    }
    // Once all four columns fit (>=1920 of canvas), a row is allowed again.
    assert.equal(planQuad({ preset: 'row', width: 1920, mins: mixed }).arrangement, 'row')
  })

  it('the 2x2 preset always arranges as a grid when two columns fit', () => {
    const p = planQuad({ preset: 'grid', width: 2794, mins: agy })
    assert.equal(p.arrangement, 'grid')
    assert.equal(p.columns.match(/minmax/g)?.length, 2)
    const gridMixed = planQuad({ preset: 'grid', width: 2794, mins: [AGY_MIN_PX, OPENCODE_MIN_PX, AGY_MIN_PX, AGY_MIN_PX] })
    assert.equal(gridMixed.columns, 'minmax(380px, 1fr) minmax(780px, 1fr)')
  })

  it('falls back to two panes when not even two columns fit, and never renders a pane under its min', () => {
    // Grid columns would be 780 + 780 (the wider of each pane pair); the first two panes still fit side by side.
    const p = planQuad({ preset: 'grid', width: 1200, mins: [OPENCODE_MIN_PX, AGY_MIN_PX, AGY_MIN_PX, OPENCODE_MIN_PX] })
    assert.equal(p.arrangement, 'fallback')
    assert.deepEqual(p.visible, [0, 1])
    assert.equal(p.columns, 'minmax(780px, 1fr) minmax(380px, 1fr)')
    assert.equal(planQuad({ preset: 'row', width: 0, mins: agy }).arrangement, 'fallback')
    assert.equal(planQuad({ preset: 'row', width: 2794, mins: [380, 380] }).arrangement, 'fallback')
  })

  it('falls back to a single pane when the first two slots cannot sit side by side', () => {
    // Same fixture as above one pixel under 780 + 380: the first two panes no longer fit either.
    const mins = [OPENCODE_MIN_PX, AGY_MIN_PX, AGY_MIN_PX, OPENCODE_MIN_PX]
    const p = planQuad({ preset: 'grid', width: 1159, mins })
    assert.equal(p.arrangement, 'fallback')
    assert.deepEqual(p.visible, [0])
    assert.equal(p.columns, '1fr')
    assert.deepEqual(planQuad({ preset: 'row', width: 1159, mins }).visible, [0])
    // Four equal agy panes can always pair up into a 2x2 down to two minimums, then only one remains.
    assert.equal(planQuad({ preset: 'row', width: 760, mins: agy }).arrangement, 'grid')
    assert.deepEqual(planQuad({ preset: 'row', width: 759, mins: agy }).visible, [0])
    assert.equal(planQuad({ preset: 'grid', width: 759, mins: agy }).columns, '1fr')
  })

  it('slot minimums follow pane kind', () => {
    assert.equal(slotMinPx('agy'), 380)
    assert.equal(slotMinPx('opencode'), 780)
  })
})
