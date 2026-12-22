import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import type { ComputeColabQuota } from '../src/types.ts'
import { colabSlotsModel } from '../src/views/fleetUsageModel.ts'

function colab(overrides: Partial<ComputeColabQuota>): ComputeColabQuota {
  return {
    available: true,
    configured: true,
    cu_balance: 1599.58,
    cu_floor: 100,
    burn_24h: 18.4,
    active_vms: 1,
    draining_vms: 0,
    stopped_vms: 0,
    max_vms: 2,
    remote_active_workers: 7,
    remote_capacity: 8,
    draining_active_workers: 0,
    draining_capacity: 0,
    max_capacity: 8,
    ...overrides,
  }
}

describe('Colab worker slot card model', () => {
  it('shows schedulable ACTIVE-only slots plus a separate draining note with running workers', () => {
    const m = colabSlotsModel(
      colab({
        active_vms: 1,
        draining_vms: 1,
        max_vms: 2,
        remote_active_workers: 7,
        remote_capacity: 8,
        draining_active_workers: 3,
        draining_capacity: 8,
        max_capacity: 16,
      }),
    )
    assert.equal(m.schedulableText, '7/8 schedulable')
    assert.equal(m.maxNote, ' · max 16')
    assert.equal(m.drainingText, '1 VM draining · 3 workers')
    assert.match(m.drainingDetail, /8 slots/)
    assert.match(m.drainingDetail, /3 running workers/)
    assert.equal(m.drainingReduced, true)
    assert.equal(m.tone, 'attn')
    assert.equal(m.pct, 88)
  })

  it('shows no schedulable slots when every VM is draining', () => {
    const m = colabSlotsModel(
      colab({
        active_vms: 0,
        draining_vms: 2,
        max_vms: 2,
        remote_active_workers: 0,
        remote_capacity: 0,
        draining_active_workers: 4,
        draining_capacity: 16,
        max_capacity: 16,
      }),
    )
    assert.equal(m.schedulableText, '0/0 schedulable')
    assert.equal(m.maxNote, ' · max 16')
    assert.equal(m.drainingText, '2 VMs draining · 4 workers')
    assert.equal(m.drainingReduced, true)
    assert.equal(m.tone, 'attn')
    assert.equal(m.pct, 0)
  })

  it('keeps the plain active view when nothing drains', () => {
    const m = colabSlotsModel(
      colab({ remote_active_workers: 5, remote_capacity: 8, max_capacity: 8 }),
    )
    assert.equal(m.schedulableText, '5/8 active')
    assert.equal(m.maxNote, '')
    assert.equal(m.drainingText, '0 draining')
    assert.equal(m.drainingDetail, '')
    assert.equal(m.drainingReduced, false)
    assert.equal(m.tone, 'live')
    assert.equal(m.pct, 63)

    const stopped = colabSlotsModel(
      colab({ active_vms: 1, stopped_vms: 1, remote_active_workers: 2, remote_capacity: 4, max_capacity: 12 }),
    )
    assert.equal(stopped.schedulableText, '2/4 active')
    assert.equal(stopped.maxNote, ' · max 12')
    assert.equal(stopped.drainingReduced, false)
    assert.equal(stopped.tone, 'live')
  })

  it('degrades to a muted empty model when colab is unavailable', () => {
    const m = colabSlotsModel(colab({ available: false, configured: false }))
    assert.equal(m.schedulableText, '')
    assert.equal(m.drainingText, '')
    assert.equal(m.maxNote, '')
    assert.equal(m.tone, 'muted')
    assert.equal(m.pct, 0)
  })
})
