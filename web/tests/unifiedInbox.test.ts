import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  HOME_INBOX_SECTION_ORDER,
  askKey,
  buildHomeInboxData,
  defaultHomeInboxSelection,
  findHomeInboxSelection,
  gatePillLabel,
  parseSelectionKey,
} from '../src/inbox/inboxUnifiedModel.ts'
import type { FeedItem } from '../src/shell/feedModel.ts'
import type { QueueItem, SoftAlert } from '../src/types.ts'

const gate = (over: Partial<QueueItem> & { id: string }): QueueItem => ({
  title: over.id,
  subtitle: '',
  detail: '',
  section: 'NEEDS YOU',
  needs_you: true,
  ask: over.id,
  ask_headline: over.id,
  ...over,
})

const feedItem = (over: Partial<FeedItem> & { id: string }): FeedItem => ({
  kind: 'shipped',
  title: over.id,
  meta: 'Shipped',
  age: '1m',
  ts: 1,
  ...over,
})

const alert = (over: Partial<SoftAlert> & { key: string }): SoftAlert => ({
  version: 1,
  severity: 'warn',
  status: 'active',
  source: 'fixture',
  repo: 'repo-one',
  bead: 'fx-1',
  summary: over.key,
  action: 'Inspect',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  resolved_at: null,
  ttl_seconds: 600,
  ...over,
})

describe('unified Home inbox slice: sections, pill and selection', () => {
  it('lists Needs Decision then Updates in that fixed order', () => {
    assert.deepEqual([...HOME_INBOX_SECTION_ORDER], ['decisions', 'updates'])
    const data = buildHomeInboxData({
      needs: [gate({ id: 'a', bucket: 'priority' })],
      feed: [feedItem({ id: 'f1', ts: 10 })],
    })
    assert.deepEqual(data.sections, ['decisions', 'updates'])
  })

  it('orders gates Priority then Everything else, oldest wait first, and updates newest first', () => {
    const data = buildHomeInboxData({
      needs: [
        gate({ id: 'other-new', bucket: 'other', wait_since: '2026-01-05T00:00:00Z' }),
        gate({ id: 'prio-late', bucket: 'priority', wait_since: '2026-01-03T00:00:00Z' }),
        gate({ id: 'other-old', bucket: 'other', wait_since: '2026-01-01T00:00:00Z' }),
        gate({ id: 'prio-old', bucket: 'priority', wait_since: '2026-01-02T00:00:00Z' }),
      ],
      feed: [
        feedItem({ id: 'f-old', ts: Date.parse('2026-01-01T00:00:00Z') }),
        feedItem({ id: 'f-new', ts: Date.parse('2026-01-03T00:00:00Z') }),
      ],
      alerts: [alert({ key: 'a1', updated_at: '2026-01-02T00:00:00Z' })],
    })
    assert.deepEqual(data.priority.map((i) => i.id), ['prio-old', 'prio-late'])
    assert.deepEqual(data.other.map((i) => i.id), ['other-old', 'other-new'])
    assert.deepEqual(data.gates.map((i) => i.id), ['prio-old', 'prio-late', 'other-old', 'other-new'])
    assert.deepEqual(
      data.updates.map((i) => i.title),
      ['f-new', 'a1', 'f-old'],
    )
  })

  it('collapses empty gates to the one-line 0 gates pill and omits it when gates exist', () => {
    assert.equal(gatePillLabel(0), '0 gates')
    assert.equal(gatePillLabel(1), '1 gate')
    assert.equal(gatePillLabel(3), '3 gates')
    const empty = buildHomeInboxData({
      needs: [],
      feed: [feedItem({ id: 'f1' })],
    })
    assert.equal(empty.gateCount, 0)
    assert.equal(empty.gatesPill, '0 gates')
    const nonEmpty = buildHomeInboxData({ needs: [gate({ id: 'a', bucket: 'priority' })] })
    assert.equal(nonEmpty.gateCount, 1)
    assert.equal(nonEmpty.gatesPill, null)
  })

  it('selects the first gate by default, falls back to the first update when no gates exist', () => {
    const withGate = buildHomeInboxData({
      needs: [
        gate({ id: 'other', bucket: 'other', wait_since: '2026-01-01T00:00:00Z' }),
        gate({ id: 'prio', bucket: 'priority', wait_since: '2026-01-02T00:00:00Z' }),
      ],
      feed: [feedItem({ id: 'f1' })],
    })
    assert.equal(defaultHomeInboxSelection(withGate), askKey('prio'))
    assert.equal(defaultHomeInboxSelection(withGate, { routeAskId: 'other' }), askKey('other'))

    const noGates = buildHomeInboxData({
      needs: [],
      feed: [feedItem({ id: 'f1', ts: 1 }), feedItem({ id: 'f2', ts: 2 })],
    })
    assert.equal(defaultHomeInboxSelection(noGates), 'update:f2')

    const empty = buildHomeInboxData({ needs: [], feed: [] })
    assert.equal(defaultHomeInboxSelection(empty), null)
  })

  it('resolves a selected key to either a gate or an update', () => {
    assert.deepEqual(parseSelectionKey('ask:g1'), { kind: 'ask', key: 'ask:g1' })
    assert.deepEqual(parseSelectionKey('update:u1'), { kind: 'update', key: 'update:u1' })
    const data = buildHomeInboxData({
      needs: [gate({ id: 'g1', bucket: 'priority' })],
      feed: [feedItem({ id: 'u1', title: 'Merged PR #9' })],
    })
    const gateSel = findHomeInboxSelection(data, askKey('g1'))
    assert.equal(gateSel.kind, 'gate')
    assert.equal(gateSel.kind === 'gate' ? gateSel.item.id : '', 'g1')
    const updateSel = findHomeInboxSelection(data, 'update:u1')
    assert.equal(updateSel.kind, 'update')
    assert.equal(updateSel.kind === 'update' ? updateSel.item.title : '', 'Merged PR #9')
    assert.equal(findHomeInboxSelection(data, 'update:missing').kind, 'none')
    assert.equal(findHomeInboxSelection(data, null).kind, 'none')
  })
})
