/**
 * Property tests for the uniform slot reducer (fast-check).
 *
 * Invariants, proven over random action sequences:
 *   1. no session is ever in two slots
 *   2. the active slot is always visible
 *   3. back after open restores the prior state
 *   4. shrink then regrow restores hidden slots losslessly
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fc from 'fast-check'

import {
  EMPTY_BACK,
  initialSlotState,
  isVisible,
  previewOpen,
  slots,
  undoLive,
  type OpenedSession,
  type SlotAction,
  type SlotState,
} from '../src/sessions/slotReducer.ts'
import { defaultLayout, MAX_SLOTS, type SlotsLayout } from '../src/sessions/paneSlots.ts'

const SESSIONS = ['lead-a', 'lead-b', 'lead-c', 'worker:w1', 'worker:w2', 'agy:a', 'cf:c']
const LABELS = [undefined, 'Alpha', 'W1']

const sessionArb = fc.record({
  sessionId: fc.constantFrom(...SESSIONS),
  url: fc.option(fc.constantFrom('http://127.0.0.1:1/s/s1', 'rex-terminal://a', null)),
  label: fc.constantFrom(...LABELS),
}) as fc.Arbitrary<OpenedSession>

const nowArb = fc.nat().map((n) => 1_000 + n)

/** Random action; biased toward open/place so back stacks fill up. */
const actionArb: fc.Arbitrary<SlotAction> = fc.oneof(
  { maxWeight: 5 },
  { arbitrary: fc.tuple(sessionArb, nowArb).map(([session, now]) => ({ type: 'open', session, now }) as SlotAction), weight: 5 },
  { arbitrary: fc.tuple(fc.nat({ max: MAX_SLOTS - 1 }), sessionArb, nowArb).map(([slot, session, now]) => ({ type: 'place', slot, session, now }) as SlotAction), weight: 3 },
  { arbitrary: fc.option(fc.nat({ max: MAX_SLOTS - 1 })).map((slot) => ({ type: 'back', slot: slot ?? undefined }) as SlotAction), weight: 2 },
  { arbitrary: fc.option(fc.nat({ max: MAX_SLOTS - 1 })).map((slot) => ({ type: 'close', slot: slot ?? undefined }) as SlotAction), weight: 1 },
  { arbitrary: fc.constantFrom('2x1', '4x1', '2x2').map((choice) => ({ type: 'layout', choice } as SlotAction)), weight: 2 },
  { arbitrary: fc.nat({ max: MAX_SLOTS - 1 }).map((slot) => ({ type: 'focus', slot }) as SlotAction), weight: 1 },
  { arbitrary: fc.option(fc.nat({ max: MAX_SLOTS - 1 })).map((slot) => ({ type: 'maximize', slot }) as SlotAction), weight: 1 },
)

const run = (state: SlotState, actions: SlotAction[]): SlotState => actions.reduce(slots, state)

const visibleIndices = (s: SlotState) => s.layout.slots.map((_, i) => i).filter((i) => isVisible(s, i))

describe('slot reducer invariants (property tests)', () => {
  it('no session is ever in two slots', () => {
    fc.assert(
      fc.property(fc.array(actionArb, { maxLength: 40 }), (actions) => {
        const s = run(initialSlotState(defaultLayout()), actions)
        const ids = s.layout.slots.map((x) => x.targetName).filter(Boolean)
        assert.equal(new Set(ids).size, ids.length, `duplicate: ${ids.join(',')}`)
      }),
      { numRuns: 300 },
    )
  })

  it('the active slot is always visible', () => {
    fc.assert(
      fc.property(fc.array(actionArb, { maxLength: 40 }), (actions) => {
        let s = initialSlotState(defaultLayout())
        for (const a of actions) {
          s = slots(s, a)
          assert.ok(isVisible(s, s.active), `active ${s.active} hidden (visible=${s.layout.visible}, max=${s.maximized}) after ${a.type}`)
        }
      }),
      { numRuns: 300 },
    )
  })

  it('back after open restores the prior state', () => {
    fc.assert(
      fc.property(fc.array(actionArb, { minLength: 1, maxLength: 20 }), sessionArb, nowArb, (before, session, now) => {
        const s0 = run(initialSlotState(defaultLayout()), before)
        const opened = slots(s0, { type: 'open', session, now })
        if (opened.undo === null) return // nothing was replaced (focus/empty): back is a no-op by design
        const restored = slots(opened, { type: 'back', slot: opened.undo.slot, now: now + 1 })
        assert.equal(restored.layout.slots[opened.undo.slot].targetName, opened.undo.entry.sessionId)
        assert.deepEqual(restored.layout.slots[opened.undo.slot], s0.layout.slots[opened.undo.slot])
        assert.deepEqual(
          restored.layout.slots.map((x) => x.targetName),
          s0.layout.slots.map((x) => x.targetName),
          'the whole slot list is restored',
        )
        assert.equal(restored.undo, null)
      }),
      { numRuns: 300 },
    )
  })

  it('shrink then regrow restores hidden slots losslessly', () => {
    fc.assert(
      fc.property(fc.array(actionArb, { maxLength: 30 }), fc.constantFrom('2x1', '1' as const), (before, shrinkTo) => {
        const s0 = run(initialSlotState(defaultLayout()), before)
        const grown = slots(s0, { type: 'layout', choice: '4x1' })
        const shrunk = slots(grown, { type: 'layout', choice: '2x1' })
        const regrown = slots(shrunk, { type: 'layout', choice: '4x1' })
        assert.deepEqual(regrown.layout.slots, grown.layout.slots, 'slots survive a shrink/regrow untouched')
        assert.equal(regrown.layout.preset, grown.layout.preset)
      }),
      { numRuns: 200 },
    )
  })

  it('previewOpen is a faithful dry run of open', () => {
    fc.assert(
      fc.property(fc.array(actionArb, { maxLength: 20 }), sessionArb, (before, session) => {
        const s0 = run(initialSlotState(defaultLayout()), before)
        const p = previewOpen(s0, session.sessionId)
        const after = slots(s0, { type: 'open', session, now: 42 })
        assert.equal(after.layout.slots[p.slot].targetName, session.sessionId, `${p.kind} -> slot ${p.slot}`)
        assert.equal(after.active, p.slot)
      }),
      { numRuns: 200 },
    )
  })
})

describe('slot reducer: pinned state and target-vs-focus are gone', () => {
  it('SlotState has exactly one focus concept (active) and no pin fields', () => {
    const s = initialSlotState(defaultLayout())
    assert.deepEqual(Object.keys(s).sort(), ['active', 'back', 'flash', 'layout', 'maximized', 'reloads', 'undo'])
    assert.equal(s.back.length, MAX_SLOTS)
    assert.equal(EMPTY_BACK.length, MAX_SLOTS)
  })
})
