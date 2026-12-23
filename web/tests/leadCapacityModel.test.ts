/**
 * Lead capacity model: the three labelled counts the Workspace pulse renders beside the
 * pool's live free slots. Every lead row carries coding workers, PRs waiting on CI or the
 * merge queue and deferred holds separately; the model totals them without folding one
 * into another, and never invents a number a payload did not carry.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { capacityLine, leadCapacity, poolFreeSlots } from '../src/views/leadCapacityModel.ts'
import type { LeadRow, UsageResponse } from '../src/types.ts'

function lead(over: Partial<LeadRow>): LeadRow {
  return {
    lead: 'north-lane',
    slug: 'north',
    state: 'working',
    receipt_age: '',
    active_workers_estimate: true,
    stale_workers: 0,
    is_stale: false,
    current: null,
    coding_workers: 0,
    pr_pending: 0,
    deferred_holds: 0,
    ...over,
  }
}

const usage = (colab: Record<string, unknown> | null): UsageResponse =>
  ({ compute: colab ? { colab: { available: true, ...colab } } : {} }) as unknown as UsageResponse

describe('leadCapacity', () => {
  it('totals the three counts across leads without folding one into another', () => {
    const cap = leadCapacity([
      lead({ coding_workers: 2, pr_pending: 1, deferred_holds: 3 }),
      lead({ coding_workers: 1, pr_pending: 4, deferred_holds: 0 }),
    ])
    assert.deepEqual(cap, { coding: 3, prPending: 5, deferredHolds: 3, slotsTaken: 8 })
  })

  it('treats a missing count as zero, so an older payload still renders', () => {
    const older = { lead: 'x', slug: 'x', state: 'idle', receipt_age: '', active_workers_estimate: false, stale_workers: 0, is_stale: false, current: null } as LeadRow
    assert.deepEqual(leadCapacity([older]), { coding: 0, prPending: 0, deferredHolds: 0, slotsTaken: 0 })
  })

  it('ignores a paused or coordinator lead, whose counts are null', () => {
    const cap = leadCapacity([
      lead({ coding_workers: 2, pr_pending: 1, deferred_holds: 1 }),
      lead({ slug: 'paused', coding_workers: null, pr_pending: null, deferred_holds: null }),
    ])
    assert.deepEqual(cap, { coding: 2, prPending: 1, deferredHolds: 1, slotsTaken: 3 })
  })

  it('never counts a negative or non-finite number', () => {
    const cap = leadCapacity([lead({ coding_workers: -1, pr_pending: Number.NaN, deferred_holds: Number.POSITIVE_INFINITY })])
    assert.deepEqual(cap, { coding: 0, prPending: 0, deferredHolds: 0, slotsTaken: 0 })
  })

  it('gives the slots taken as coding plus PR waits, never including holds', () => {
    const cap = leadCapacity([lead({ coding_workers: 2, pr_pending: 3, deferred_holds: 7 })])
    assert.equal(cap.slotsTaken, 5)
  })
})

describe('poolFreeSlots', () => {
  it('is capacity minus the workers running on the pool', () => {
    assert.equal(poolFreeSlots(usage({ remote_active_workers: 5, remote_capacity: 8 })), 3)
  })

  it('falls back to max_capacity when no schedulable capacity is carried', () => {
    assert.equal(poolFreeSlots(usage({ remote_active_workers: 2, max_capacity: 6 })), 4)
  })

  it('is null when the pool is unavailable or carries no capacity: never a made-up zero', () => {
    assert.equal(poolFreeSlots(null), null)
    assert.equal(poolFreeSlots(usage(null)), null)
    assert.equal(poolFreeSlots(usage({ available: false, remote_active_workers: 1, remote_capacity: 4 })), null)
    assert.equal(poolFreeSlots(usage({ remote_active_workers: 1 })), null)
  })

  it('never reports negative free slots when more workers run than capacity', () => {
    assert.equal(poolFreeSlots(usage({ remote_active_workers: 9, remote_capacity: 8 })), 0)
  })
})

describe('capacityLine', () => {
  it('names each count separately, with free pool slots last', () => {
    assert.equal(
      capacityLine({ coding: 3, prPending: 2, deferredHolds: 1 }, 4),
      '3 coding · 2 PRs in CI or merge queue · 1 deferred hold · 4 pool slots free',
    )
  })

  it('keeps every label distinct when a count is zero rather than dropping it', () => {
    assert.equal(
      capacityLine({ coding: 0, prPending: 0, deferredHolds: 0 }, 0),
      '0 coding · 0 PRs in CI or merge queue · 0 deferred holds · 0 pool slots free',
    )
  })

  it('omits the free-slot label when the pool carries no capacity', () => {
    assert.equal(
      capacityLine({ coding: 1, prPending: 1, deferredHolds: 2 }, null),
      '1 coding · 1 PR in CI or merge queue · 2 deferred holds',
    )
  })

  it('pluralises PR and slot separately from the rest', () => {
    assert.equal(
      capacityLine({ coding: 1, prPending: 1, deferredHolds: 1 }, 1),
      '1 coding · 1 PR in CI or merge queue · 1 deferred hold · 1 pool slot free',
    )
  })
})
