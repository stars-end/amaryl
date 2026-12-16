import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  COOLDOWN_MS,
  HOLD_MS,
  attentionTier,
  decideSwaps,
  emptyHysteresis,
  rankByAttention,
  type AttentionCandidate,
} from '../src/sessions/attentionRanking.ts'

const NOW = Date.parse('2026-12-16T12:00:00Z')
const ago = (ms: number) => new Date(NOW - ms).toISOString()

const c = (targetName: string, extra: Partial<AttentionCandidate> = {}): AttentionCandidate => ({
  targetName,
  state: 'idle',
  updatedAt: ago(60 * 60_000),
  ...extra,
})

describe('attentionRanking: tiers', () => {
  it('ranks needs founder above error/stalled (same tier, newest first), finished unread, streaming, idle', () => {
    const ranked = rankByAttention(
      [
        c('idle'),
        c('stream', { state: 'working', updatedAt: ago(60_000) }),
        c('unread', { unread: true }),
        c('stalled', { state: 'working', updatedAt: ago(50 * 60_000) }),
        c('error', { state: 'error' }),
        c('needs', { needsAttention: 'question' }),
      ],
      NOW,
    )
    assert.deepEqual(
      ranked.map((r) => r.targetName),
      ['needs', 'stalled', 'error', 'unread', 'stream', 'idle'],
    )
    assert.deepEqual(ranked.map((r) => r.tier), [0, 1, 1, 2, 3, 4])
  })

  it('streaming only counts within five minutes and needs founder wins over everything', () => {
    assert.equal(attentionTier(c('a', { state: 'working', updatedAt: ago(4 * 60_000) }), NOW), 3)
    assert.equal(attentionTier(c('a', { state: 'working', updatedAt: ago(5 * 60_000 + 1) }), NOW), 4)
    assert.equal(attentionTier(c('a', { state: 'working', updatedAt: ago(10 * 60_000 + 1) }), NOW), 1)
    assert.equal(attentionTier(c('a', { state: 'working', needsAttention: 'permission' }), NOW), 0)
    assert.equal(attentionTier(c('a', { unread: true, state: 'working', updatedAt: ago(30_000) }), NOW), 3)
    assert.equal(attentionTier(c('a'), NOW), 4)
  })

  it('orders equal tiers by recency, newest first, and is stable for ties', () => {
    const ranked = rankByAttention([c('old', { updatedAt: ago(90_000) }), c('new', { updatedAt: ago(10_000) }), c('tie', { updatedAt: ago(90_000) })], NOW)
    assert.deepEqual(ranked.map((r) => r.targetName), ['new', 'old', 'tie'])
  })
})

describe('attentionRanking: hysteresis', () => {
  const base = () => ({
    state: emptyHysteresis(),
    now: NOW,
    candidates: [
      c('needs', { needsAttention: 'question' }),
      c('idle-a'),
      c('idle-b'),
    ],
  })

  it('a higher-ranked challenger must hold for 45s before it displaces an occupant', () => {
    const slots = [{ index: 2, current: 'idle-b', pinned: false, locked: false }]
    const first = decideSwaps({ ...base(), slots })
    assert.deepEqual(first.swaps, [], 'no swap on the first sighting')
    const tooSoon = decideSwaps({ ...base(), slots, state: first.state, now: NOW + HOLD_MS - 1_000 })
    assert.deepEqual(tooSoon.swaps, [], 'no swap before 45s')
    const held = decideSwaps({ ...base(), slots, state: tooSoon.state, now: NOW + HOLD_MS })
    assert.deepEqual(held.swaps, [{ index: 2, targetName: 'needs' }])
  })

  it('the challenger must keep its rank for the whole hold; dropping clears the timer', () => {
    const slots = [{ index: 2, current: 'idle-b', pinned: false, locked: false }]
    const first = decideSwaps({ ...base(), slots })
    // The challenger is no longer urgent, so the pending swap is forgotten.
    const dropped = decideSwaps({ ...base(), slots, state: first.state, now: NOW + 10_000, candidates: [c('needs', { updatedAt: ago(3 * 60 * 60_000) }), c('idle-a'), c('idle-b', { updatedAt: ago(30_000) })] })
    assert.deepEqual(dropped.swaps, [])
    assert.equal(Object.keys(dropped.state.since).length, 0)
    const again = decideSwaps({ ...base(), slots, state: dropped.state, now: NOW + 100_000 })
    assert.deepEqual(again.swaps, [], 'the 45s hold restarts from zero')
  })

  it('a slot swapped out cannot be swapped again for 2 minutes', () => {
    const slots = () => [{ index: 2, current: 'idle-b', pinned: false, locked: false }]
    const first = decideSwaps({ ...base(), slots: slots() })
    const swapped = decideSwaps({ ...base(), slots: slots(), state: first.state, now: NOW + HOLD_MS })
    assert.equal(swapped.state.swappedOut['idle-b'], NOW + HOLD_MS)
    // Now 'idle-b' is back as the occupant of another slot and something outranks it again.
    const other = [{ index: 3, current: 'idle-b', pinned: false, locked: false }]
    const tooSoon = decideSwaps({ ...base(), slots: other, state: swapped.state, now: NOW + HOLD_MS + 30_000, candidates: [c('urgent', { needsAttention: 'error' }), c('idle-a'), c('idle-b')] })
    assert.deepEqual(tooSoon.swaps, [])
    const ok = decideSwaps({ ...base(), slots: other, state: tooSoon.state, now: NOW + HOLD_MS + COOLDOWN_MS, candidates: [c('urgent', { needsAttention: 'error' }), c('idle-a'), c('idle-b')] })
    assert.deepEqual(ok.swaps, [{ index: 3, targetName: 'urgent' }])
  })

  it('pinned, focused and scrolled slots never swap, even for a needs-founder session', () => {
    for (const lock of [{ pinned: true, locked: false }, { pinned: false, locked: true }]) {
      const slots = [{ index: 2, current: 'idle-b', ...lock }]
      let state = emptyHysteresis()
      for (const now of [NOW, NOW + HOLD_MS, NOW + 10 * HOLD_MS]) {
        const out = decideSwaps({ ...base(), slots, state, now })
        state = out.state
        assert.deepEqual(out.swaps, [], JSON.stringify(lock))
      }
      assert.equal(Object.keys(state.since).length, 0, 'no timer is even started for a locked slot')
    }
  })

  it('only swaps when the challenger outranks the occupant; never duplicates a session already on screen', () => {
    const slots = [{ index: 2, current: 'needs', pinned: false, locked: false }]
    const out = decideSwaps({ ...base(), slots, now: NOW + 10 * HOLD_MS })
    assert.deepEqual(out.swaps, [])
    // Two empty auto slots and only one free candidate: one swap, not two.
    const two = [
      { index: 2, current: '', pinned: false, locked: false },
      { index: 3, current: '', pinned: false, locked: false },
    ]
    const started = decideSwaps({ ...base(), slots: two, now: NOW, candidates: [c('needs', { needsAttention: 'q' }), c('idle-a')] })
    const one = decideSwaps({ ...base(), slots: two, state: started.state, now: NOW + HOLD_MS, candidates: [c('needs', { needsAttention: 'q' }), c('idle-a')] })
    assert.deepEqual(one.swaps, [{ index: 2, targetName: 'needs' }])
  })
})
