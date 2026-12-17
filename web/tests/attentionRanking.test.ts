import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  attentionTier,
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
