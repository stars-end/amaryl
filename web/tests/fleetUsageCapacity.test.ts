import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import type { ComputeColabQuota, UsageResponse } from '../src/types.ts'
import {
  buildCapacityCardModel,
  capacityPaceModel,
  capacityPaceTone,
  capacityPoolModel,
} from '../src/views/fleetUsageModel.ts'

function colab(overrides: Partial<ComputeColabQuota>): ComputeColabQuota {
  return {
    available: true,
    configured: true,
    cu_balance: 1599.58,
    cu_floor: 100,
    burn_24h: 18.4,
    active_vms: 1,
    draining_vms: 0,
    stopped_vms: 1,
    max_vms: 3,
    remote_active_workers: 2,
    remote_capacity: 4,
    max_capacity: 12,
    ...overrides,
  }
}

function usage(overrides: Partial<UsageResponse>): UsageResponse {
  return {
    as_of: '2026-12-16T12:00:00Z',
    unit: 'left',
    gateway: { available: true, gateway_alive: true, version: '', providers: [] },
    agy: { available: false, updated_at: '', stale: false, error: '', groups: [] },
    ...overrides,
  } as UsageResponse
}

describe('Capacity & Concurrency (24h) model', () => {
  it('pool saturation: % time >=80% full, saturated/full and Allocation refused counts', () => {
    const m = capacityPoolModel(
      colab({ pool_samples_24h: 288, pct_time_high_util: 12.5, pool_saturated_24h: 3, pool_full_24h: 1, allocation_refused_24h: 1 }),
    )
    assert.equal(m.pctHigh, 12.5)
    assert.equal(m.saturated, 3)
    assert.equal(m.poolFull, 1)
    assert.equal(m.allocRefused, 1)
    assert.equal(m.text, '12.5% time >=80% full')
    assert.equal(m.tone, 'attn')

    assert.equal(capacityPoolModel(colab({ pool_samples_24h: 10, pct_time_high_util: 45 })).tone, 'risk')
    assert.equal(capacityPoolModel(colab({ pool_samples_24h: 10, pct_time_high_util: 4 })).tone, 'live')
  })

  it('pool saturation returns null/zero shape when pool_sample rows are absent', () => {
    const m = capacityPoolModel(colab({}))
    assert.equal(m.pctHigh, null)
    assert.equal(m.samples, 0)
    assert.equal(m.saturated, 0)
    assert.equal(m.allocRefused, 0)
    assert.equal(m.tone, 'muted')
    assert.equal(m.text, 'No pool samples')
    const legacy = capacityPoolModel(colab({ pool_samples_24h: 40 }))
    assert.equal(legacy.pctHigh, null)
    assert.equal(legacy.text, 'No occupancy samples')
  })

  it('burn pace badge thresholds', () => {
    assert.equal(capacityPaceTone(0.5), 'live')
    assert.equal(capacityPaceTone(1.0), 'attn')
    assert.equal(capacityPaceTone(1.25), 'risk')
    assert.deepEqual(capacityPaceModel(1.42), { pace: 1.42, tone: 'risk', text: '1.42x pace' })
    assert.deepEqual(capacityPaceModel(null), { pace: null, tone: 'muted', text: 'pace n/a' })
    assert.deepEqual(capacityPaceModel(Number.NaN), { pace: null, tone: 'muted', text: 'pace n/a' })
  })

  it('status hint priority: Scale up > Quota pace high > Concurrency limited > Healthy', () => {
    const scaleUp = buildCapacityCardModel(
      usage({
        compute: {
          host: {} as never,
          colab: colab({ pool_samples_24h: 10, pct_time_high_util: 40 }),
          cloudflare: {} as never,
          sailbox: {} as never,
        },
        capacity: { window: '24h', available: true, configured: true, files_scanned: 1, providers: [], lockouts: [], burn_pace: 2 },
      }),
    )
    assert.equal(scaleUp.hint, 'Scale up')
    assert.equal(scaleUp.tone, 'risk')

    const allocRefused = buildCapacityCardModel(
      usage({
        compute: {
          host: {} as never,
          colab: colab({ pool_samples_24h: 10, pct_time_high_util: 5, allocation_refused_24h: 2 }),
          cloudflare: {} as never,
          sailbox: {} as never,
        },
      }),
    )
    assert.equal(allocRefused.hint, 'Scale up')

    const quotaPace = buildCapacityCardModel(
      usage({ capacity: { window: '24h', available: true, configured: true, files_scanned: 1, providers: [], lockouts: [], burn_pace: 1.6 } }),
    )
    assert.equal(quotaPace.hint, 'Quota pace high')
    assert.equal(quotaPace.tone, 'risk')

    const concurrency = buildCapacityCardModel(
      usage({
        capacity: {
          window: '24h',
          available: true,
          configured: true,
          files_scanned: 1,
          providers: [
            { provider: 'prov-a', peak_inflight: 5, rate_limit_429_count: 3, upstream_error_count: 0, pace: 0.8 },
          ],
          lockouts: [{ provider: 'prov-a', model: 'm', why: 'quota lockout', status: 'active', until: '' }],
          burn_pace: 0.8,
        },
      }),
    )
    assert.equal(concurrency.hint, 'Concurrency limited')
    assert.equal(concurrency.tone, 'attn')
    assert.equal(concurrency.lockoutCount, 1)
    assert.equal(concurrency.providers[0].peakInflight, 5)
    assert.equal(concurrency.providers[0].rateLimited, 3)
    assert.equal(concurrency.pace.pace, 0.8)

    const healthy = buildCapacityCardModel(
      usage({
        capacity: {
          window: '24h',
          available: true,
          configured: true,
          files_scanned: 1,
          providers: [{ provider: 'prov-a', peak_inflight: 2, rate_limit_429_count: 0, upstream_error_count: 0, pace: 0.4 }],
          lockouts: [],
          burn_pace: 0.4,
        },
      }),
    )
    assert.equal(healthy.hint, 'Healthy')
    assert.equal(healthy.tone, 'live')
  })

  it('falls back to max provider pace when gateway burn_pace is missing', () => {
    const m = buildCapacityCardModel(
      usage({
        capacity: {
          window: '24h',
          available: true,
          configured: true,
          files_scanned: 1,
          providers: [
            { provider: 'a', peak_inflight: 1, rate_limit_429_count: 0, upstream_error_count: 0, pace: 0.3 },
            { provider: 'b', peak_inflight: 1, rate_limit_429_count: 0, upstream_error_count: 0, pace: 1.1 },
          ],
          lockouts: [],
          burn_pace: null,
        },
      }),
    )
    assert.equal(m.pace.pace, 1.1)
    assert.equal(m.hint, 'Quota pace high') // >=1x pace with no concurrency signal
    assert.equal(m.tone, 'attn')
  })

  it('drops lockouts that still carry an email and tolerates missing capacity block', () => {
    const m = buildCapacityCardModel(
      usage({
        capacity: {
          window: '24h',
          available: true,
          configured: true,
          files_scanned: 1,
          providers: [],
          lockouts: [
            { provider: 'someone@example.com', model: '', why: 'x', status: 'active', until: '' },
            { provider: 'prov', model: '', why: 'mail me at a@example.com', status: 'active', until: '' },
            { provider: 'prov', model: 'm', why: '429', status: 'active', until: '' },
          ],
          burn_pace: null,
        },
      }),
    )
    assert.equal(m.lockoutCount, 1)
    assert.deepEqual(m.lockouts.map((l) => l.why), ['429'])

    const empty = buildCapacityCardModel(null)
    assert.equal(empty.hint, 'Healthy')
    assert.equal(empty.tone, 'muted')
    assert.equal(empty.hasData, false)
    assert.deepEqual(empty.providers, [])
  })
})
