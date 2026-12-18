import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { parseHash, routeHash } from '../src/app/route.ts'
import type { ShippingSpeedResponse } from '../src/types.ts'
import {
  PRIMITIVE_LABELS,
  STAGE_ORDER,
  bannerStatus,
  bottleneck,
  deltaTone,
  formatSeconds,
  formatSigned,
  hasPrimitiveData,
  metricValue,
  panelStatus,
  reasonText,
  speedBadgeVariant,
  stageDurations,
  unknown,
  windowMetrics,
  WINDOW_LABELS,
} from '../src/views/fleetSpeedModel.ts'

const fixture = JSON.parse(
  readFileSync(path.resolve(import.meta.dirname, '../../amaryl/fixtures/demo_shipping_speed.json'), 'utf8'),
) as ShippingSpeedResponse['snapshot']

const available: ShippingSpeedResponse = { available: true, reason: null, window: '24h', snapshot: fixture, window_rollup: fixture.windows['24h'] }

describe('Fleet sub-tab hash routing (#/fleet?tab=speed)', () => {
  it('parses and serializes the speed tab cleanly', () => {
    assert.deepEqual(parseHash('#/fleet?tab=speed'), { name: 'fleet', tab: 'speed' })
    assert.equal(routeHash({ name: 'fleet', tab: 'speed' }), '#/fleet?tab=speed')
  })
})

describe('Shipping Speed: status is the snapshot, never recomputed', () => {
  it('maps ok/warn/red/unknown to the shared badge variants', () => {
    assert.equal(speedBadgeVariant('ok'), 'live')
    assert.equal(speedBadgeVariant('warn'), 'attn')
    assert.equal(speedBadgeVariant('red'), 'risk')
    assert.equal(speedBadgeVariant('unknown'), 'secondary')
    assert.equal(speedBadgeVariant(undefined), 'secondary')
  })

  it('picks the worst primitive as the deterministic bottleneck', () => {
    assert.equal(bottleneck(available)?.name, 'queue_capacity')
    assert.equal(bottleneck(available)?.primitive.status, 'red')
    // all ok (or nothing known): no bottleneck to name, even if a stale top-level status says otherwise
    const setStatus = (status: 'ok' | 'red') => ({
      ...fixture,
      status,
      primitives: Object.fromEntries(
        Object.entries(fixture.primitives).map(([name, prim]) => [name, { ...prim, status, status_reasons: [] }]),
      ) as typeof fixture.primitives,
    })
    const allOk = setStatus('ok')
    assert.equal(bottleneck({ ...available, snapshot: allOk }), null)
    assert.equal(bottleneck({ ...available, snapshot: { ...fixture, primitives: {} } }), null)
    // ties break by reading order, so the banner is deterministic
    const allRed = setStatus('red')
    assert.equal(bottleneck({ ...available, snapshot: allRed })?.name, 'waterfall')
    // the banner follows the primitives over a stale top-level status
    assert.equal(bannerStatus({ ...available, snapshot: allOk }), 'ok')
    // every primitive unknown -> unknown (the contract: top-level status is unknown then too)
    const allUnknown = { ...setStatus('ok'), status: 'unknown' as const, primitives: { control_plane: fixture.primitives.control_plane } }
    assert.equal(bannerStatus({ ...available, snapshot: allUnknown }), 'unknown')
    assert.equal(bannerStatus(null), 'unknown')
    assert.equal(bannerStatus({ available: false, reason: 'missing', window: '24h', snapshot: null, window_rollup: null }), 'unknown')
    assert.equal(bannerStatus({ ...available, snapshot: { ...fixture, status: 'unknown' } }), 'red')
  })

  it('explains every non-ok status from status_reasons', () => {
    const b = bottleneck(available)
    assert.ok(b)
    const text = reasonText(b.primitive)
    assert.match(text, /oldest_open_pr_age_s_red/)
    assert.match(text, /52\.0h/)
    assert.match(text, /48\.0h/)
    assert.equal(reasonText(fixture.primitives.control_plane), 'source unavailable')
    assert.equal(reasonText(fixture.primitives.waterfall), 'ttm_p90_warn 4.3h ≥ 4.0h · clean_dirty_penalty_warn 40m ≥ 30m')
    // a null observed (source unavailable) never prints as 0
    assert.equal(reasonText({ status: 'unknown', status_reasons: [{ rule: 'x_warn', observed: null, threshold: 5 }], metrics: {}, source_errors: [] }), 'x_warn unknown ≥ 5')
  })

  it('never turns null into zero', () => {
    assert.equal(unknown(null), 'unknown')
    assert.equal(unknown(undefined), 'unknown')
    assert.equal(unknown(0), '0')
    assert.equal(unknown(0.0), '0')
    assert.equal(unknown(12.5), '12.5')
    assert.equal(unknown(140), '140')
  })

  it('passes friction.blocked_pct, the waterfall ci stage and the queue ready counts through faithfully', () => {
    const p = fixture.primitives
    assert.equal(metricValue(p.friction, 'blocked_pct'), 22.4)
    assert.equal(metricValue(p.queue_capacity, 'ready_p0'), 2)
    assert.equal(metricValue(p.queue_capacity, 'ready_p1'), 9)
    // the ci stage: a value for the aggregate, unknown for one repo
    assert.equal(stageDurations(fixture.primitives.waterfall.stages).ci?.p50_s, 1380)
    assert.equal(stageDurations(fixture.primitives.waterfall.stages).ci?.status, 'ok')
    assert.equal(stageDurations(p.waterfall.repos[2].stages).ci?.status, 'unknown')
    assert.equal(stageDurations(p.waterfall.repos[2].stages).ci?.reason, 'no_pr_check_runs')
    assert.deepEqual(STAGE_ORDER, ['coding', 'ci', 'merge', 'deploy'])
  })

  it('collapses a panel with no data to a muted line, never an empty card', () => {
    assert.equal(hasPrimitiveData(fixture.primitives.control_plane), false)
    assert.equal(hasPrimitiveData(fixture.primitives.friction), true)
    assert.equal(hasPrimitiveData({ status: 'unknown', status_reasons: [], metrics: { a: null }, source_errors: [] }), false)
    assert.equal(panelStatus(available, 'control_plane'), 'unknown')
  })
})

describe('Shipping Speed: windows and deltas', () => {
  it('reads the window rollup and computes deltas against the adjacent prior window', () => {
    const m = windowMetrics(available, 'waterfall.ttm_p90_s')
    assert.equal(m?.current, 16200)
    assert.equal(m?.prior, 13200)
    assert.equal(m?.delta, 3000)
    // a null in the snapshot is unknown, with no delta
    // a null current with no prior and no delta is no metric at all
    assert.equal(windowMetrics(available, 'friction.worker_tool_errors'), null)
  })

  it('has no delta without a prior-window rollup', () => {
    const none = { ...available, window_rollup: null }
    assert.equal(windowMetrics(none, 'waterfall.ttm_p90_s'), null)
    assert.equal(windowMetrics({ ...available, snapshot: null }, 'waterfall.ttm_p90_s'), null)
  })

  it('tones a delta: a rise is bad for durations, a fall is bad for a clean rate', () => {
    assert.equal(deltaTone('waterfall.ttm_p90_s', 3000), 'risk')
    assert.equal(deltaTone('waterfall.ttm_p90_s', -3000), 'live')
    assert.equal(deltaTone('waterfall.first_pass_clean_pct', -0.09), 'risk')
    assert.equal(deltaTone('waterfall.first_pass_clean_pct', 0.09), 'live')
    assert.equal(deltaTone('x.y', 0), 'muted')
    assert.equal(deltaTone('x.y', null), 'muted')
  })

  it('formats seconds and signed values for people', () => {
    assert.equal(formatSeconds(45), '45s')
    assert.equal(formatSeconds(540), '9m')
    assert.equal(formatSeconds(15480), '4.3h')
    assert.equal(formatSeconds(187200), '2.2d')
    assert.equal(formatSeconds(null), 'unknown')
    assert.equal(formatSigned(3000, 'waterfall.ttm_p90_s'), '+50m')
    assert.equal(formatSigned(-2, 'queue_capacity.stale_in_progress'), '-2')
    assert.equal(formatSigned(-600, 'waterfall.ttm_p90_s'), '-10m')
    assert.equal(formatSigned(null, 'x'), 'unknown')
  })

  it('labels every primitive and window', () => {
    assert.deepEqual(Object.keys(PRIMITIVE_LABELS).sort(), ['ci_burn', 'control_plane', 'friction', 'queue_capacity', 'waterfall'])
    assert.deepEqual(Object.keys(WINDOW_LABELS), ['24h', '72h', '7d'])
  })
})
