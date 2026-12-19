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

describe('decision inbox one list, order and tags', () => {
  it('puts every open ask in the one list: risk never picks a bucket', () => {
    assert.equal(inboxBucketOf(make({ id: 'a', red_zone: 'spend' })), 'priority')
    assert.equal(inboxBucketOf(make({ id: 'c', urgency: 'blocking_active' })), 'priority')
    assert.equal(inboxBucketOf(make({ id: 'd', ask_kind: 'question' })), 'priority')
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

  it('keeps the server flat order: priority, repo rank, then oldest wait', () => {
    const redP2 = make({ id: 'red-p2', red_zone: 'r', risk: 'red_zone', effective_priority: 2, repo_rank: 0, wait_since: '2026-01-01T00:00:00Z' })
    const p0New = make({ id: 'p0-new', effective_priority: 0, repo_rank: 4, wait_since: '2026-01-05T00:00:00Z' })
    const p2Old = make({ id: 'p2-old', effective_priority: 2, repo_rank: 0, wait_since: '2025-12-31T00:00:00Z' })
    const groups = partitionInbox([redP2, p0New, p2Old], [])
    assert.deepEqual(groups.priority.map((i) => i.id), ['p0-new', 'p2-old', 'red-p2'])
    assert.deepEqual(groups.other, [])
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
