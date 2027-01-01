import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  coverageSummary,
  formatStrategyTimestamp,
  mergeAgySnapshot,
  parseStrategyHandoffSnapshot,
  strategyHandoffEventsUrl,
  strategyHandoffSnapshotUrl,
} from '../src/api.ts'

const KEY = 'hk1_' + 'a'.repeat(32)

function rawSnapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ok: true,
    kind: 'strategy',
    client: 'agy',
    handoff_key: KEY,
    available: true,
    reason: '',
    state: 'idle',
    title: 'Planning',
    messages: [
      { id: 'm1', role: 'user', text: 'Hello' },
      { id: 'm2', role: 'assistant', text: 'Hi there' },
    ],
    total_messages: 2,
    window_offset: 0,
    has_more: false,
    responding_client: 'antigravity-cli',
    responding_model: 'model-demo',
    imported: true,
    source: { host: 'native' },
    coverage: { total_messages: 2, complete: true },
    omissions: [],
    no_sync_notice: 'One-time copy only.',
    updated_at: '2026-12-31T12:00:00Z',
    ...overrides,
  }
}

function messageRange(start: number, end: number) {
  const out: Array<{ id: string; role: string; text: string }> = []
  for (let index = start; index <= end; index += 1) {
    out.push({
      id: `m${index}`,
      role: index % 2 === 0 ? 'assistant' : 'user',
      text: `Message ${String(index).padStart(2, '0')}`,
    })
  }
  return out
}

describe('Strategy handoff snapshot parsing', () => {
  it('parses the full paginated snapshot payload', () => {
    const parsed = parseStrategyHandoffSnapshot(
      rawSnapshot({
        total_messages: 40,
        window_offset: 10,
        has_more: true,
        updated_at: '2026-12-31T12:00:00Z',
      }),
    )
    assert.equal(parsed.ok, true)
    assert.equal(parsed.handoff_key, KEY)
    assert.equal(parsed.available, true)
    assert.equal(parsed.state, 'idle')
    assert.equal(parsed.total_messages, 40)
    assert.equal(parsed.window_offset, 10)
    assert.equal(parsed.has_more, true)
    assert.deepEqual(parsed.messages, [
      { id: 'm1', role: 'user', text: 'Hello' },
      { id: 'm2', role: 'assistant', text: 'Hi there' },
    ])
    assert.deepEqual(parsed.coverage, { total_messages: 2, complete: true })
    assert.equal(parsed.responding_client, 'antigravity-cli')
    assert.equal(parsed.updated_at, '2026-12-31T12:00:00Z')
  })

  it('fills safe defaults when fields are missing or malformed', () => {
    const parsed = parseStrategyHandoffSnapshot({})
    assert.equal(parsed.ok, true)
    assert.equal(parsed.kind, 'strategy')
    assert.equal(parsed.client, 'agy')
    assert.equal(parsed.available, false)
    assert.deepEqual(parsed.messages, [])
    assert.equal(parsed.total_messages, 0)
    assert.equal(parsed.window_offset, 0)
    assert.equal(parsed.has_more, false)
    assert.deepEqual(parsed.source, {})
    assert.deepEqual(parsed.coverage, {})
    assert.deepEqual(parsed.omissions, [])
  })

  it('skips malformed message entries and defaults missing ids in order', () => {
    const parsed = parseStrategyHandoffSnapshot(
      rawSnapshot({
        messages: [
          null,
          'not-a-message',
          { role: 'user', text: 'First' },
          { id: 'm9', role: 'assistant', text: 42 },
        ],
      }),
    )
    assert.deepEqual(parsed.messages, [
      { id: 'm1', role: 'user', text: 'First' },
      { id: 'm9', role: 'assistant', text: '' },
    ])
  })

  it('strips the internal source prefix from user messages only', () => {
    const parsed = parseStrategyHandoffSnapshot(
      rawSnapshot({
        messages: [
          { id: 'm1', role: 'user', text: '[source: strategy]\nQuestion' },
          { id: 'm2', role: 'user', text: '[source: strategy]\n\nSecond question' },
          { id: 'm3', role: 'assistant', text: '[source: strategy]\nAssistant literal' },
          { id: 'm4', role: 'user', text: 'Question [source: strategy] inline' },
        ],
      }),
    )
    assert.deepEqual(
      parsed.messages.map((message) => message.text),
      ['Question', 'Second question', '[source: strategy]\nAssistant literal', 'Question [source: strategy] inline'],
    )
  })
})

describe('Strategy coverage and timestamps', () => {
  it('renders null and undefined coverage values as unknown instead of hiding them', () => {
    assert.deepEqual(
      coverageSummary({
        total_messages: null,
        covered_messages: undefined,
        omitted_messages: null,
        complete: null,
        omissions: [],
      }),
      [
        'total_messages: unknown',
        'covered_messages: unknown',
        'omitted_messages: unknown',
        'complete: unknown',
      ],
    )
  })

  it('renders known numbers, booleans, strings, and non-empty arrays', () => {
    assert.deepEqual(
      coverageSummary({
        total_messages: 40,
        covered_messages: 40,
        omitted_messages: 0,
        complete: true,
        incomplete: false,
        note: 'ok',
        blank: '   ',
        omissions: ['a', 'b', ''],
        empty: [],
      }),
      [
        'total_messages: 40',
        'covered_messages: 40',
        'omitted_messages: 0',
        'complete: true',
        'incomplete: false',
        'note: ok',
        'omissions: a, b',
      ],
    )
    assert.deepEqual(coverageSummary({}), [])
  })

  it('formats ISO and space-separated timestamps compactly', () => {
    assert.equal(formatStrategyTimestamp('2026-12-31T09:30:00Z'), '2026-12-31 09:30')
    assert.equal(formatStrategyTimestamp('2026-12-31 09:30'), '2026-12-31 09:30')
    assert.equal(formatStrategyTimestamp(' 2026-12-31T09:30:00Z '), '2026-12-31 09:30')
    assert.equal(formatStrategyTimestamp(''), '')
    assert.equal(formatStrategyTimestamp('   '), '')
    assert.equal(formatStrategyTimestamp('2026-12-31'), '2026-12-31')
    assert.equal(formatStrategyTimestamp('yesterday'), 'yesterday')
  })
})

describe('Strategy handoff URLs', () => {
  it('builds encoded snapshot URLs with optional paging params', () => {
    assert.equal(
      strategyHandoffSnapshotUrl('hk1_abc'),
      '/api/strategy/handoffs/hk1_abc/snapshot',
    )
    assert.equal(
      strategyHandoffSnapshotUrl('hk1_a/b c'),
      '/api/strategy/handoffs/hk1_a%2Fb%20c/snapshot',
    )
    assert.equal(
      strategyHandoffSnapshotUrl('k', { limit: 10, before: 10 }),
      '/api/strategy/handoffs/k/snapshot?limit=10&before=10',
    )
    assert.equal(
      strategyHandoffSnapshotUrl('k', { limit: 30 }),
      '/api/strategy/handoffs/k/snapshot?limit=30',
    )
    assert.equal(
      strategyHandoffSnapshotUrl('k', { before: 0 }),
      '/api/strategy/handoffs/k/snapshot?before=0',
    )
    assert.equal(
      strategyHandoffSnapshotUrl('k', { before: -5, limit: Number.NaN }),
      '/api/strategy/handoffs/k/snapshot?before=0',
    )
    assert.equal(
      strategyHandoffSnapshotUrl('k', { limit: 12.9, before: 3.9 }),
      '/api/strategy/handoffs/k/snapshot?limit=12&before=3',
    )
  })

  it('builds encoded event-stream URLs', () => {
    assert.equal(
      strategyHandoffEventsUrl('hk1_abc'),
      '/api/strategy/handoffs/hk1_abc/events',
    )
    assert.equal(
      strategyHandoffEventsUrl('hk1_a/b c'),
      '/api/strategy/handoffs/hk1_a%2Fb%20c/events',
    )
  })
})

describe('Strategy snapshot window merging', () => {
  it('returns the fresh snapshot when there is no prior window or key changed', () => {
    const next = parseStrategyHandoffSnapshot(rawSnapshot())
    assert.equal(mergeAgySnapshot(null, next), next)
    const other = parseStrategyHandoffSnapshot(rawSnapshot({ handoff_key: 'hk1_' + 'b'.repeat(32) }))
    assert.equal(mergeAgySnapshot(next, other), other)
  })

  it('prepends an earlier page while keeping the current tail', () => {
    const tail = parseStrategyHandoffSnapshot(
      rawSnapshot({
        messages: messageRange(11, 40),
        total_messages: 40,
        window_offset: 10,
        has_more: true,
      }),
    )
    const earlier = parseStrategyHandoffSnapshot(
      rawSnapshot({
        messages: messageRange(1, 10),
        total_messages: 40,
        window_offset: 0,
        has_more: false,
      }),
    )
    const merged = mergeAgySnapshot(tail, earlier)
    assert.deepEqual(
      merged.messages.map((message) => message.id),
      messageRange(1, 40).map((message) => message.id),
    )
    assert.equal(merged.window_offset, 0)
    assert.equal(merged.total_messages, 40)
    assert.equal(merged.has_more, false)
  })

  it('merges a live tail refresh with already loaded earlier pages', () => {
    const tail = parseStrategyHandoffSnapshot(
      rawSnapshot({
        messages: messageRange(11, 40),
        total_messages: 40,
        window_offset: 10,
        has_more: true,
      }),
    )
    const earlier = parseStrategyHandoffSnapshot(
      rawSnapshot({
        messages: messageRange(1, 10),
        total_messages: 40,
        window_offset: 0,
        has_more: false,
      }),
    )
    const loadedAll = mergeAgySnapshot(tail, earlier)
    const refreshed = parseStrategyHandoffSnapshot(
      rawSnapshot({
        messages: [
          ...messageRange(11, 40),
          { id: 'm41', role: 'assistant', text: 'New reply' },
        ],
        total_messages: 41,
        window_offset: 11,
        has_more: true,
        state: 'working',
      }),
    )
    const merged = mergeAgySnapshot(loadedAll, refreshed)
    assert.equal(merged.messages.length, 41)
    assert.equal(merged.messages[0].id, 'm1')
    assert.equal(merged.messages[40].id, 'm41')
    assert.equal(merged.messages[40].text, 'New reply')
    assert.equal(merged.window_offset, 0)
    assert.equal(merged.has_more, false)
    assert.equal(merged.total_messages, 41)
    assert.equal(merged.state, 'working')
  })

  it('updates overlapping message ids in place and tracks a paginated live tail', () => {
    const tail = parseStrategyHandoffSnapshot(
      rawSnapshot({
        messages: messageRange(11, 40),
        total_messages: 40,
        window_offset: 10,
        has_more: true,
      }),
    )
    const refreshed = parseStrategyHandoffSnapshot(
      rawSnapshot({
        messages: [
          { id: 'm11', role: 'user', text: 'Message 11 updated' },
          ...messageRange(12, 41),
        ],
        total_messages: 41,
        window_offset: 11,
        has_more: true,
      }),
    )
    const merged = mergeAgySnapshot(tail, refreshed)
    assert.deepEqual(
      merged.messages.map((message) => message.id),
      messageRange(11, 41).map((message) => message.id),
    )
    assert.equal(merged.messages[0].text, 'Message 11 updated')
    assert.equal(merged.window_offset, 10)
    assert.equal(merged.has_more, true)
    assert.equal(merged.total_messages, 41)
  })

  it('falls back to the lower window offset for non-numeric message ids', () => {
    const prev = parseStrategyHandoffSnapshot(
      rawSnapshot({
        messages: [{ id: 'alpha-1', role: 'user', text: 'Alpha' }],
        total_messages: 2,
        window_offset: 0,
        has_more: true,
      }),
    )
    const next = parseStrategyHandoffSnapshot(
      rawSnapshot({
        messages: [{ id: 'beta-2', role: 'assistant', text: 'Beta' }],
        total_messages: 2,
        window_offset: 1,
        has_more: true,
      }),
    )
    const merged = mergeAgySnapshot(prev, next)
    assert.deepEqual(
      merged.messages.map((message) => message.id),
      ['alpha-1', 'beta-2'],
    )
    assert.equal(merged.window_offset, 0)
    assert.equal(merged.has_more, false)
  })
})
