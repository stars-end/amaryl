/**
 * Lead capacity model: the three counts the sidebar's Worker stats shows beside the pool's
 * slots. Every lead row carries coding workers, PRs waiting on CI or the merge queue and
 * deferred holds separately; the model totals them without folding one into another, and
 * never invents a number a payload did not carry.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { capacityLine, leadCapacity, leadCapacityRows } from '../src/views/leadCapacityModel.ts'
import type { LeadRow } from '../src/types.ts'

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
    assert.deepEqual(leadCapacity(null), { coding: 0, prPending: 0, deferredHolds: 0, slotsTaken: 0 })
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

describe('leadCapacityRows', () => {
  it('makes one row per lead with work, in the order the board lists them, keyed on the slug', () => {
    // The board already emits its leads in configured order; the rows keep that order.
    const rows = leadCapacityRows([
      lead({ slug: 'zeta', lead: 'zeta-lane', coding_workers: 0, pr_pending: 0, deferred_holds: 0 }),
      lead({ slug: 'alpha', lead: 'alpha-lane', coding_workers: 1, pr_pending: 0, deferred_holds: 0 }),
      lead({ slug: 'mid', lead: 'mid-lane', coding_workers: 0, pr_pending: 2, deferred_holds: 0 }),
    ])
    assert.deepEqual(
      rows.map((r) => [r.slug, r.label, r.coding, r.prPending, r.deferredHolds]),
      [
        ['alpha', 'alpha-lane', 1, 0, 0],
        ['mid', 'mid-lane', 0, 2, 0],
      ],
    )
  })

  it('labels a lead by its configured display name, falling back to its name and then its slug', () => {
    const rows = leadCapacityRows([
      lead({ slug: 'a', lead: 'a-lane', display_name: 'Harbor Crew', pr_pending: 1 }),
      lead({ slug: 'b', lead: 'b-lane', pr_pending: 1 }),
      lead({ slug: 'c', lead: '', pr_pending: 1 }),
      lead({ slug: 'd', lead: 'd-lane', display_name: '   ', pr_pending: 1 }),
    ])
    assert.deepEqual(
      rows.map((r) => r.label),
      ['Harbor Crew', 'b-lane', 'c', 'd-lane'],
    )
  })

  it('leaves out a paused or coordinator lead even when the payload carries counts for it', () => {
    const rows = leadCapacityRows([
      lead({ slug: 'paused', role: 'lead', paused: true, coding_workers: 3, pr_pending: 3, deferred_holds: 3 }),
      lead({ slug: 'coord', role: 'coordinator', coding_workers: 3, pr_pending: 3, deferred_holds: 3 }),
      lead({ slug: 'live', role: 'lead', paused: false, coding_workers: 0, pr_pending: 0, deferred_holds: 1 }),
    ])
    assert.deepEqual(
      rows.map((r) => r.slug),
      ['live'],
    )
  })

  it('returns nothing for no leads', () => {
    assert.deepEqual(leadCapacityRows([]), [])
    assert.deepEqual(leadCapacityRows(undefined), [])
  })
})

describe('capacityLine', () => {
  it('names each count separately', () => {
    assert.equal(capacityLine({ coding: 3, prPending: 2, deferredHolds: 1 }), '3 coding · 2 PRs in CI or merge queue · 1 deferred hold')
  })

  it('keeps every label distinct when a count is zero rather than dropping it', () => {
    assert.equal(capacityLine({ coding: 0, prPending: 0, deferredHolds: 0 }), '0 coding · 0 PRs in CI or merge queue · 0 deferred holds')
  })

  it('pluralises PR and hold separately from coding', () => {
    assert.equal(capacityLine({ coding: 1, prPending: 1, deferredHolds: 1 }), '1 coding · 1 PR in CI or merge queue · 1 deferred hold')
  })
})
