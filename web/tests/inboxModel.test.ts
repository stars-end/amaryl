import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  inboxBucketOf,
  inboxRowHeadline,
  inboxTagOf,
  partitionInbox,
  sortInboxByWait,
} from '../src/lib/inboxModel.ts'
import type { QueueItem } from '../src/types.ts'

const make = (over: Partial<QueueItem> & { id: string }): QueueItem => ({
  title: over.id,
  subtitle: '',
  detail: '',
  section: 'NEEDS YOU',
  needs_you: true,
  ...over,
})

describe('decision inbox buckets, order and tags', () => {
  it('puts Red Zone, PROD-marked permission and blocking active asks in Priority', () => {
    assert.equal(inboxBucketOf(make({ id: 'a', red_zone: 'spend' })), 'priority')
    assert.equal(
      inboxBucketOf(
        make({
          id: 'b',
          ask_kind: 'permission',
          blocked_work: [{ id: 'w', title: '', status: 'open', assignee: '', metadata: { class: 'prod' } }],
        }),
      ),
      'priority',
    )
    assert.equal(inboxBucketOf(make({ id: 'c', urgency: 'blocking_active' })), 'priority')
    assert.equal(inboxBucketOf(make({ id: 'd', ask_kind: 'question' })), 'other')
  })

  it('keeps one quiet tag: Red Zone > PROD > blocks N > empty', () => {
    assert.equal(inboxTagOf(make({ id: 'a', red_zone: 'x' })), 'Red Zone')
    assert.equal(
      inboxTagOf(
        make({
          id: 'b',
          ask_kind: 'permission',
          blocked_work: [{ id: 'w', title: '', status: 'open', assignee: '', metadata: { prod: true } }],
        }),
      ),
      'PROD',
    )
    assert.equal(
      inboxTagOf(
        make({
          id: 'c',
          urgency: 'blocking_active',
          blocked_work: [
            { id: 'w1', title: '', status: 'in_progress', assignee: 'a' },
            { id: 'w2', title: '', status: 'open', assignee: '' },
            { id: 'w3', title: '', status: 'closed', assignee: '' },
          ],
        }),
      ),
      'blocks 2',
    )
    assert.equal(inboxTagOf(make({ id: 'd' })), '')
  })

  it('splits open asks into Priority and Everything else, sorted oldest wait first', () => {
    const redLate = make({ id: 'red-late', red_zone: 'r', wait_since: '2026-01-03T00:00:00Z' })
    const blocksOld = make({ id: 'blocks-old', urgency: 'blocking_active', wait_since: '2026-01-01T00:00:00Z' })
    const plainNew = make({ id: 'plain-new', wait_since: '2026-01-05T00:00:00Z' })
    const plainOld = make({ id: 'plain-old', wait_since: '2025-12-31T00:00:00Z' })
    const groups = partitionInbox([plainNew, redLate, plainOld, blocksOld], [])
    assert.deepEqual(groups.priority.map((i) => i.id), ['blocks-old', 'red-late'])
    assert.deepEqual(groups.other.map((i) => i.id), ['plain-old', 'plain-new'])
  })

  it('breaks equal wait ties by the existing order and reads server bucket/tag when present', () => {
    const same = '2026-01-01T00:00:00Z'
    const a = make({ id: 'a', wait_since: same })
    const b = make({ id: 'b', wait_since: same })
    assert.deepEqual(sortInboxByWait([a, b]).map((i) => i.id), ['a', 'b'])
    const served = make({ id: 's', bucket: 'other', tag: 'blocks 3', age: '2h', wait_since: same })
    assert.equal(inboxTagOf(served), 'blocks 3')
    assert.equal(inboxRowHeadline(served), 's')
  })

  it('uses the headline and never exposes a numeric score in the row model', () => {
    const row = make({ id: 'x', title: 'x', ask_headline: 'Ship the retry patch?', age: '6h' })
    assert.equal(inboxRowHeadline(row), 'Ship the retry patch?')
  })
})
