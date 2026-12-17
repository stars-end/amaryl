/**
 * Unit tests for the uniform slot reducer: click rules, shortcuts, layout
 * persistence, and the session-keyed store.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import {
  FLASH_MS,
  UNDO_MS,
  initialSlotState,
  isVisible,
  slots,
  undoLive,
  type SlotState,
} from '../src/sessions/slotReducer.ts'
import { createSessionStore } from '../src/sessions/sessionStore.ts'
import {
  applyLayoutChoice,
  defaultLayout,
  makeSlot,
  SLOTS_KEY,
  type SlotsLayout,
} from '../src/sessions/paneSlots.ts'
import { PROFILES_KEY } from '../src/sessions/layoutProfiles.ts'

const S = (sessionId: string) => ({ sessionId, url: `http://127.0.0.1:1/s/${sessionId}` })

const four = (...ids: string[]): SlotState => {
  const layout = applyLayoutChoice(defaultLayout(), '4x1', () => ids.map((id) => makeSlot(id, `u:${id}`)))
  return initialSlotState(layout)
}

const two = (...ids: string[]): SlotState => {
  const layout: SlotsLayout = { version: 3, slots: ids.map((id) => makeSlot(id, `u:${id}`)), visible: 2 }
  return initialSlotState(layout)
}

describe('click rules', () => {
  it('already visible -> focus it plus a single 400ms ring flash; nothing moves', () => {
    const s = four('a', 'b', 'c', 'd')
    const next = slots(s, { type: 'open', session: S('c'), now: 1_000 })
    assert.equal(next.active, 2)
    assert.deepEqual(next.layout.slots.map((x) => x.targetName), ['a', 'b', 'c', 'd'])
    assert.deepEqual(next.flash, { slot: 2, tick: 1_000 })
    assert.equal(next.undo, null, 'no replace, no toast')
    // The flash is a single ring: it lives for exactly FLASH_MS and clears on the next tick.
    assert.equal(slots(next, { type: 'tick-flash', now: 1_000 + FLASH_MS - 1 }).flash?.slot, 2)
    assert.equal(slots(next, { type: 'tick-flash', now: 1_000 + FLASH_MS }).flash, null)
    // Re-clicking while flashing restarts the same single ring, never a second one.
    const again = slots(next, { type: 'open', session: S('c'), now: 1_100 })
    assert.deepEqual(again.flash, { slot: 2, tick: 1_100 })
  })

  it('in a hidden slot -> swap with the active slot; both sessions stay on screen', () => {
    const s = two('a', 'b')
    const hidden = initialSlotState(applyLayoutChoice(s.layout, '4x1', () => [makeSlot('h', 'u:h'), makeSlot('x', 'u:x')]))
    const shrunk = slots(hidden, { type: 'layout', choice: '2x1' }) // h and x now hidden
    assert.equal(isVisible(shrunk, 2), false)
    const next = slots(shrunk, { type: 'open', session: S('h'), now: 5 })
    assert.equal(next.active, 0, 'the active slot received the swap and stays active')
    assert.equal(next.layout.slots[0].targetName, 'h')
    assert.equal(next.layout.slots[2].targetName, 'a', 'the displaced session took the hidden slot')
    assert.equal(next.undo, null, 'a swap loses nothing, so there is nothing to undo')
  })

  it('unopened -> first empty visible slot', () => {
    const s = two('a', 'b')
    const wide = slots(s, { type: 'layout', choice: '4x1' }) // slots 2, 3 empty
    const next = slots(wide, { type: 'open', session: S('new'), now: 1 })
    assert.equal(next.layout.slots[2].targetName, 'new')
    assert.equal(next.layout.slots[3].targetName, '')
    assert.equal(next.active, 2, 'the opened slot becomes active')
    assert.equal(next.undo, null, 'nothing was replaced')
  })

  it('unopened with no empty visible slot -> replace the active slot, with an undo toast', () => {
    const s = slots(two('a', 'b'), { type: 'focus', slot: 1 })
    const next = slots(s, { type: 'open', session: S('new'), now: 10 })
    assert.equal(next.layout.slots[1].targetName, 'new')
    assert.equal(next.layout.slots[0].targetName, 'a')
    assert.equal(next.active, 1)
    assert.deepEqual(next.undo, { slot: 1, entry: { sessionId: 'b', url: 'u:b', id: 10 }, tick: 10 })
    assert.equal(undoLive(next.undo, 10 + UNDO_MS - 1), true)
    assert.equal(undoLive(next.undo, 10 + UNDO_MS), false, 'toast lives 4s')
  })

  it('focus is a plain reducer action and ignores hidden slots', () => {
    const s = two('a', 'b')
    const next = slots(s, { type: 'focus', slot: 1 })
    assert.equal(next.active, 1)
    assert.equal(slots(two('a', 'b'), { type: 'focus', slot: 3 }).active, 0, 'hidden slot: ignored')
  })
})

describe('per-slot back stack', () => {
  it('a replace pushes the old session; back restores it and clears the toast', () => {
    const s = two('a', 'b')
    const replaced = slots(s, { type: 'open', session: S('c'), now: 1 })
    assert.equal(replaced.undo?.slot, 0)
    const back = slots(replaced, { type: 'back', now: 2 })
    assert.deepEqual(back.layout.slots.map((x) => x.targetName), ['a', 'b', '', ''])
    assert.equal(back.back[0].length, 0)
    assert.equal(back.undo, null)
  })

  it('back stacks are per slot: replacing slot 1 never touches slot 0', () => {
    const s = two('a', 'b')
    const r0 = slots(s, { type: 'place', slot: 0, session: S('c'), now: 1 })
    const r1 = slots(r0, { type: 'place', slot: 1, session: S('d'), now: 2 })
    assert.deepEqual(r1.back[0].map((e) => e.sessionId), ['a'])
    assert.deepEqual(r1.back[1].map((e) => e.sessionId), ['b'])
    const b0 = slots(r1, { type: 'back', slot: 0 })
    assert.deepEqual(b0.layout.slots.map((x) => x.targetName), ['a', 'd', '', ''])
    const b1 = slots(b0, { type: 'back', slot: 1 })
    assert.deepEqual(b1.layout.slots.map((x) => x.targetName), ['a', 'b', '', ''])
  })

  it('back with an empty stack is a no-op', () => {
    const s = two('a', 'b')
    assert.equal(slots(s, { type: 'back' }), s)
  })

  it('back restores the entry session even if it moved to another slot meanwhile (no duplicates)', () => {
    const s = two('a', 'b')
    const r = slots(s, { type: 'place', slot: 0, session: S('c'), now: 1 }) // stack0 = [a]
    const moved = slots(r, { type: 'place', slot: 1, session: S('a'), now: 2 }) // a now in slot 1
    const back = slots(moved, { type: 'back', slot: 0 })
    assert.equal(back.layout.slots[0].targetName, 'a')
    assert.equal(back.layout.slots[1].targetName, '', 'a was pulled out of slot 1: no session in two slots')
  })
})

describe('keyboard shortcuts', () => {
  it('Cmd+Shift+N places the session into slot N and makes it active', () => {
    const s = two('a', 'b')
    const next = slots(s, { type: 'place', slot: 3, session: S('c'), now: 1 })
    assert.equal(next.layout.slots[3].targetName, 'c')
    assert.equal(next.active, 3)
    assert.equal(next.layout.visible, 4, 'placing into a hidden slot grows the layout so it is on screen')
    assert.equal(slots(s, { type: 'place', slot: 99, session: S('c') }).layout.slots[3].targetName, 'c', 'out-of-range clamps')
  })

  it('Cmd+W closes the active slot; focus falls to the nearest filled visible slot', () => {
    const s = four('a', 'b', 'c', 'd')
    const focused = slots(s, { type: 'focus', slot: 2 })
    const closed = slots(focused, { type: 'close' })
    assert.equal(closed.layout.slots[2].targetName, '')
    assert.ok(closed.layout.slots[closed.active].targetName, 'active slot is filled')
    assert.equal(isVisible(closed, closed.active), true)
    // Closing the only filled slot leaves an empty active slot that is still visible.
    const one = initialSlotState({ version: 3, slots: [makeSlot('a', 'u')], visible: 1 })
    const gone = slots(one, { type: 'close' })
    assert.equal(gone.layout.slots[0].targetName, '')
    assert.equal(gone.active, 0)
  })
})

describe('layout switch flows through the reducer', () => {
  it('2x1 -> 4x1 -> 2x2 -> 2x1 keeps hidden slots and the preset', () => {
    const s = two('a', 'b')
    const row = slots(s, { type: 'layout', choice: '4x1', fill: [S('c'), S('d')] })
    assert.deepEqual(row.layout.slots.map((x) => x.targetName), ['a', 'b', 'c', 'd'])
    const grid = slots(row, { type: 'layout', choice: '2x2' })
    assert.equal(grid.layout.preset, 'grid')
    const back = slots(grid, { type: 'layout', choice: '2x1' })
    assert.equal(back.layout.visible, 2)
    assert.deepEqual(back.layout.slots.map((x) => x.targetName), ['a', 'b', 'c', 'd'], 'hidden slots retained')
  })

  it('shrinking moves the active slot on screen; regrowing does not need to move it back', () => {
    const s = four('a', 'b', 'c', 'd')
    const focused = slots(s, { type: 'focus', slot: 3 })
    const shrunk = slots(focused, { type: 'layout', choice: '2x1' })
    assert.ok(isVisible(shrunk, shrunk.active))
    assert.ok(shrunk.active < 2)
    const regrown = slots(shrunk, { type: 'layout', choice: '4x1' })
    assert.ok(isVisible(regrown, regrown.active))
  })
})

describe('device-local layout persistence', () => {
  it('usePanes persists every tier layout under the device-local profiles key and nothing else', () => {
    const src = readFileSync(new URL('../src/sessions/usePanes.ts', import.meta.url), 'utf8')
    // The reducer layout is the *active tier's* profile; it is folded into the document, and
    // the whole document (all three tiers) is what reaches storage.
    assert.match(src, /setProfiles\(\(cur\) => withProfile\(cur, tierRef\.current, state\.layout\)\)/)
    assert.match(src, /window\.localStorage\.setItem\(PROFILES_KEY, serializeProfiles\(profiles\)\)/)
    assert.equal(SLOTS_KEY, 'amaryl.cockpit.slots.v3')
    assert.equal(PROFILES_KEY, 'amaryl.cockpit.profiles.v1')
  })
})

describe('open rule (sidebar click): focus, else empty, else the active column', () => {
  it('focuses a session already on screen and never moves it', () => {
    const s = two('a', 'b')
    const next = slots(s, { type: 'open', session: S('a'), now: 1 })
    assert.deepEqual(next.layout.slots.map((x) => x.targetName), ['a', 'b', '', ''])
    assert.equal(next.active, 0)
  })
  it('a session in a hidden slot trades with the active column so it comes on screen', () => {
    const wide = slots(two('a', 'b'), { type: 'layout', choice: '4x1' })
    const withC = slots(wide, { type: 'place', slot: 2, session: S('c'), now: 1 })
    const hidden = slots(withC, { type: 'layout', choice: '2x1' })
    const next = slots(hidden, { type: 'open', session: S('c'), now: 1 })
    assert.equal(next.layout.slots[0].targetName, 'c')
    assert.equal(next.layout.slots[2].targetName, 'a', 'the displaced session takes the hidden slot')
    assert.equal(next.undo, null)
  })
  it('an unopened session fills the first empty visible column, else replaces the active one', () => {
    const wide = slots(two('a', 'b'), { type: 'layout', choice: '4x1' })
    const next = slots(wide, { type: 'open', session: S('z'), now: 1 })
    assert.equal(next.layout.slots[2].targetName, 'z')
    assert.equal(next.undo, null, 'an empty column displaces nothing')
    const full = slots(next, { type: 'place', slot: 3, session: S('d'), now: 1 })
    const active = slots(slots(full, { type: 'focus', slot: 1 }), { type: 'open', session: S('y'), now: 2 })
    assert.equal(active.layout.slots[1].targetName, 'y', 'the active column is replaced')
    assert.ok(active.undo && active.undo.slot === 1)
  })
})

describe('session-keyed store: a slot move keeps draft and scroll', () => {
  it('draft and scroll are keyed by session id, so moving a slot changes nothing', () => {
    const store = createSessionStore()
    store.setDraft('lead-a', 'half-written thought')
    store.setScroll('lead-a', { scrollTop: 640, stickToBottom: false })
    const s = two('lead-a', 'b')
    // Move lead-a from slot 0 to slot 3 (Cmd+Shift+4): the store is not part of the slot state.
    const moved = slots(s, { type: 'place', slot: 3, session: S('lead-a'), now: 1 })
    assert.equal(moved.layout.slots[3].targetName, 'lead-a')
    assert.equal(store.draft('lead-a'), 'half-written thought')
    assert.deepEqual(store.scroll('lead-a'), { scrollTop: 640, stickToBottom: false })
    // Swap it with the active slot: still the same record.
    const shrunk = slots(moved, { type: 'layout', choice: '2x1' })
    const swapped = slots(shrunk, { type: 'open', session: S('lead-a'), now: 2 })
    assert.equal(swapped.layout.slots[swapped.active].targetName, 'lead-a')
    assert.equal(store.draft('lead-a'), 'half-written thought')
    assert.equal(store.scroll('lead-a').stickToBottom, false, 'a scrolled-up pane is never re-pinned by a move')
  })

  it('a tick for one session wakes only that session; identical writes are silent', () => {
    const store = createSessionStore()
    const hits: Record<string, number> = { a: 0, b: 0 }
    store.subscribe('a', () => (hits.a += 1))
    store.subscribe('b', () => (hits.b += 1))
    store.setDraft('a', 'x')
    assert.deepEqual(hits, { a: 1, b: 0 })
    store.setDraft('a', 'x')
    assert.deepEqual(hits, { a: 1, b: 0 }, 'no change, no wake')
    assert.deepEqual(store.get('unknown'), { draft: '', scroll: { scrollTop: 0, stickToBottom: true } })
  })
})

describe('heal reads the layout at reduce time (never a stale snapshot)', () => {
  it('a heal dispatched after the ultrawide seed in the same effect pass keeps the filled slots', () => {
    // Boot pass 1: the default lead is seeded into slot 0 of an otherwise empty layout.
    const before = two('lead-a:oc')
    const snapshot = before.layout
    // Boot pass 2 (same tick): the ultrawide seed grows to 4x1 and fills slots 1..3 ...
    const seeded = slots(before, { type: 'layout', choice: '4x1', fill: [S('lead-a:agy'), S('lead-b:agy'), S('lead-c:agy')] })
    assert.deepEqual(seeded.layout.slots.map((s) => s.targetName), ['lead-a:oc', 'lead-a:agy', 'lead-b:agy', 'lead-c:agy'])
    // ... and the heal rule, written against the stale pre-seed snapshot (what a ref would
    // have handed it), must not wipe them: the rule is applied to the reducer's own layout.
    const staleRule = (layout: SlotsLayout) => layout.slots.map((p) => ({ ...p, url: `healed:${p.targetName}` }))
    assert.equal(snapshot.slots[3].targetName, '', 'sanity: the stale snapshot still has slot 4 empty')
    assert.equal(snapshot.visible, 2)
    const healed = slots(seeded, { type: 'heal', rule: staleRule })
    assert.deepEqual(healed.layout.slots.map((s) => s.targetName), ['lead-a:oc', 'lead-a:agy', 'lead-b:agy', 'lead-c:agy'])
    assert.equal(healed.layout.visible, 4)
    assert.equal(healed.layout.slots[3].url, 'healed:lead-c:agy', 'the rule saw the seeded slot, not the snapshot')
  })

  it('a rule that changes nothing keeps the state identity (no wake)', () => {
    const s = two('a', 'b')
    assert.equal(slots(s, { type: 'heal', rule: (layout) => layout.slots }), s)
  })
})
