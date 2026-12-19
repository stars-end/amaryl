import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { parseHash, routeHash } from '../src/app/route.ts'
import type { ShippingSpeedResponse } from '../src/types.ts'
import {
  PRIMITIVE_LABELS,
  STAGE_ORDER,
  asArray,
  bannerStatus,
  bottleneck,
  deltaTone,
  formatSeconds,
  formatSigned,
  hasPrimitiveData,
  hasSourceError,
  metricValue,
  panelStatus,
  reasonText,
  sourceErrorList,
  sourceErrorsText,
  speedBadgeVariant,
  formatReasonValue,
  reasonUnit,
  stageDurations,
  syntheticWakeSummary,
  thrashingBeads,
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
    assert.match(text, /oldest_open_pr_age_red/)
    assert.doesNotMatch(text, /oldest_open_pr_age_s_red/)
    assert.match(text, /52\.0h/)
    assert.match(text, /48\.0h/)
    // a count metric keeps its plain numbers (120 >= 50, never 2m)
    assert.match(text, /pool_saturated_warn 120 ≥ 50/)
    assert.doesNotMatch(text, /pool_saturated_warn 2m|2m ≥ 50/)
    assert.equal(reasonText(fixture.primitives.control_plane), 'source unavailable')
    assert.equal(reasonText(fixture.primitives.waterfall), 'ttm_p90_warn 4.3h ≥ 4.0h · clean_dirty_penalty_warn 40m ≥ 30m · first_pass_clean_below_warn 55% ≤ 60%')
    assert.equal(reasonText(fixture.primitives.ci_burn), 'ci_burn_repo_unavailable_warn 2/3 ≥ 3')
    assert.equal(
      reasonText(fixture.primitives.friction),
      'blocked_pct_warn 22.4% ≥ 15.0% · queued_while_busy_warn 38 ≥ 25 · thrash_top_score_warn 14 ≥ 10 · friction_backfilling 88.4% ≥ 100.0%',
    )
    // a null observed (source unavailable) never prints as 0
    assert.equal(reasonText({ status: 'unknown', status_reasons: [{ rule: 'x_warn', observed: null, threshold: 5 }], metrics: {}, source_errors: {} }), 'x_warn unknown ≥ 5')
  })

  it('formats a reason chip in its metric unit: counts as numbers, durations as durations', () => {
    const reason = (rule: string, observed: number | string | null, threshold: number | null, unit?: string) => ({
      status: 'warn' as const,
      status_reasons: [{ rule, observed, threshold, ...(unit ? { unit } : {}) }],
      metrics: {},
      source_errors: {},
    })
    // count metrics: never minutes/hours, even when the number is large
    assert.equal(reasonText(reason('worker_tool_errors_red', 420, 120)), 'worker_tool_errors_red 420 ≥ 120')
    assert.equal(reasonText(reason('pool_saturated_warn', 120, 50)), 'pool_saturated_warn 120 ≥ 50')
    assert.equal(reasonText(reason('queued_while_busy_warn', 38, 25)), 'queued_while_busy_warn 38 ≥ 25')
    // time metrics: formatted as durations
    assert.equal(reasonText(reason('ttm_p90_warn', 15480, 14400)), 'ttm_p90_warn 4.3h ≥ 4.0h')
    assert.equal(reasonText(reason('oldest_open_pr_age_red', 187200, 172800)), 'oldest_open_pr_age_red 52.0h ≥ 48.0h')
    assert.equal(reasonText(reason('oldest_open_pr_age_s_red', 187200, 172800)), 'oldest_open_pr_age_s_red 52.0h ≥ 48.0h')
    // the backend's unit field decides formatting, even for an otherwise unknown rule
    assert.equal(reasonText(reason('mystery_warn', 120, 60, 'count')), 'mystery_warn 120 ≥ 60')
    assert.equal(reasonText(reason('mystery_warn', 120, 60, 'seconds')), 'mystery_warn 2m ≥ 1m')
  })

  it('formats every reason unit: percent, ratio, usd/day, megabytes, milliseconds and score', () => {
    assert.equal(formatReasonValue(420, 'count'), '420')
    assert.equal(formatReasonValue(4.2, 'percent'), '4.2%')
    assert.equal(formatReasonValue(0.55, 'ratio'), '55%')
    assert.equal(formatReasonValue(20, 'usd_per_day'), '$20.00/d')
    assert.equal(formatReasonValue(512, 'megabytes'), '512 MB')
    assert.equal(formatReasonValue(850, 'milliseconds'), '850ms')
    assert.equal(formatReasonValue(2500, 'milliseconds'), '2.50s')
    assert.equal(formatReasonValue(14, 'score'), '14')
    assert.equal(formatReasonValue(14.5, 'score'), '14.5')
  })

  it('falls back to the explicit live rule table when a snapshot has no unit field', () => {
    assert.equal(reasonUnit({ rule: 'oldest_open_pr_age_red' }), 'seconds')
    assert.equal(reasonUnit({ rule: 'first_pass_clean_below_warn' }), 'ratio')
    assert.equal(reasonUnit({ rule: 'friction_backfilling' }), 'percent')
    assert.equal(reasonUnit({ rule: 'ci_burn_repo_unavailable_warn' }), 'count')
    assert.equal(reasonUnit({ rule: 'ci_burn_usd_per_day_warn' }), 'usd_per_day')
    assert.equal(reasonUnit({ rule: 'max_rss_mb_red' }), 'megabytes')
    assert.equal(reasonUnit({ rule: 'amaryl_p95_ms_warn' }), 'milliseconds')
    assert.equal(reasonUnit({ rule: 'thrash_top_score_red' }), 'score')
    assert.equal(reasonUnit({ rule: 'blocked_pct_warn' }), 'percent')
    assert.equal(reasonUnit({ rule: 'unit_fail_pct_max_red' }), 'percent')
    const reason = (rule: string, observed: number | string | null, threshold: number | null) => ({
      status: 'warn' as const,
      status_reasons: [{ rule, observed, threshold }],
      metrics: {},
      source_errors: {},
    })
    assert.equal(reasonText(reason('ci_burn_usd_per_day_warn', 31.5, 25)), 'ci_burn_usd_per_day_warn $31.50/d ≥ $25.00/d')
    assert.equal(reasonText(reason('first_pass_clean_below_warn', 0.55, 0.6)), 'first_pass_clean_below_warn 55% ≤ 60%')
    assert.equal(reasonText(reason('friction_backfilling', 88.4, 100)), 'friction_backfilling 88.4% ≥ 100.0%')
    assert.equal(reasonText(reason('max_rss_mb_warn', 2500, 2048)), 'max_rss_mb_warn 2500 MB ≥ 2048 MB')
    assert.equal(reasonText(reason('amaryl_p95_ms_warn', 2500, 2000)), 'amaryl_p95_ms_warn 2.50s ≥ 2.00s')
    assert.equal(reasonText(reason('thrash_top_score_warn', 14, 10)), 'thrash_top_score_warn 14 ≥ 10')
    assert.equal(reasonText(reason('zero_worker_pct_warn', 12.5, 10)), 'zero_worker_pct_warn 12.5% ≥ 10.0%')
  })

  it('renders non-numeric and non-finite observed values raw, never calling toFixed on strings', () => {
    assert.equal(formatReasonValue('2/3', 'count'), '2/3')
    assert.equal(formatReasonValue('4.2', 'percent'), '4.2')
    assert.equal(formatReasonValue(Number.NaN, 'seconds'), 'NaN')
    assert.equal(formatReasonValue(Number.POSITIVE_INFINITY, 'percent'), 'Infinity')
    const reason = (rule: string, observed: number | string | null, threshold: number | null) => ({
      status: 'warn' as const,
      status_reasons: [{ rule, observed, threshold }],
      metrics: {},
      source_errors: {},
    })
    assert.equal(reasonText(reason('ci_burn_repo_unavailable_warn', '2/3', 3)), 'ci_burn_repo_unavailable_warn 2/3 ≥ 3')
    assert.equal(reasonText(reason('mystery_warn', 'raw-value', 5)), 'mystery_warn raw-value ≥ 5')
    assert.equal(reasonText(reason('mystery_warn', Number.NaN, 5)), 'mystery_warn NaN ≥ 5')
    assert.equal(reasonText(reason('mystery_warn', null, 5)), 'mystery_warn unknown ≥ 5')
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
    assert.equal(hasPrimitiveData({ status: 'unknown', status_reasons: [], metrics: { a: null }, source_errors: {} }), false)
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

describe('Shipping Speed: live dx-shipping-speed producer schema (dict source_errors, object wakes, bead_id)', () => {
  it('fixture matches the live producer shape, not the old synthetic arrays', () => {
    const friction = fixture.primitives.friction
    assert.equal(Array.isArray(friction.source_errors), false)
    assert.deepEqual(friction.source_errors, { worker_db: 'missing' })
    assert.equal(Array.isArray(friction.top_synthetic_wakes), false)
    assert.deepEqual(friction.top_synthetic_wakes, {
      count: 6,
      top_sessions: [
        { session: 'lead-one', count: 4 },
        { session: 'lead-two', count: 2 },
      ],
    } as never)
    const beads = friction.top_thrashing_beads as Array<Record<string, unknown>>
    assert.equal(beads[0].bead_id, 'bead-alpha')
    assert.equal(beads[0].bead, undefined)
    assert.equal(beads[0].score, 14)
  })

  it('normalizes dict and legacy array source_errors without crashing or dropping entries', () => {
    assert.deepEqual(sourceErrorList(fixture.primitives.friction), [{ source: 'worker_db', message: 'missing' }])
    assert.equal(sourceErrorsText(fixture.primitives.friction), 'source: worker_db: missing')
    assert.equal(hasSourceError(fixture.primitives.friction, 'worker_db'), true)
    assert.equal(hasSourceError(fixture.primitives.friction, 'amaryl_latency'), false)
    assert.deepEqual(sourceErrorList({ status: 'unknown', status_reasons: [], metrics: {}, source_errors: { amaryl_latency: 'missing' } }), [
      { source: 'amaryl_latency', message: 'missing' },
    ])
    // Legacy string[] still renders.
    const legacy = { status: 'unknown' as const, status_reasons: [], metrics: {}, source_errors: ['missing', 'worker_db'] }
    assert.deepEqual(sourceErrorList(legacy), [
      { source: 'missing', message: null },
      { source: 'worker_db', message: null },
    ])
    assert.equal(sourceErrorsText(legacy), 'source: missing, worker_db')
    assert.equal(hasSourceError(legacy, 'worker_db'), true)
    assert.deepEqual(sourceErrorList({ status: 'ok', status_reasons: [], metrics: {} }), [])
    assert.equal(sourceErrorsText({ status: 'ok', status_reasons: [], metrics: {} }), '')
  })

  it('normalizes object top_synthetic_wakes ({count, top_sessions}) and legacy arrays', () => {
    assert.deepEqual(syntheticWakeSummary(fixture.primitives.friction), {
      total: 6,
      sessions: [
        { session: 'lead-one', count: 4 },
        { session: 'lead-two', count: 2 },
      ],
    })
    const legacy = {
      status: 'warn' as const,
      status_reasons: [],
      metrics: {},
      top_synthetic_wakes: [{ total: 5, sessions: [{ ref: 'lead-one', count: 5 }] }],
    }
    assert.deepEqual(syntheticWakeSummary(legacy), { total: 5, sessions: [{ session: 'lead-one', count: 5 }] })
    assert.equal(syntheticWakeSummary({ status: 'ok', status_reasons: [], metrics: {} }), null)
    assert.deepEqual(syntheticWakeSummary({ status: 'ok', status_reasons: [], metrics: {}, top_synthetic_wakes: [] }), { total: 0, sessions: [] })
  })

  it('normalizes top_thrashing_beads with bead_id and falls back to legacy bead', () => {
    const normalized = thrashingBeads(fixture.primitives.friction)
    assert.equal(normalized[0].id, 'bead-alpha')
    assert.equal(normalized[0].repo, 'lumen-park')
    assert.equal(normalized[0].score, 14)
    assert.equal(normalized[1].id, 'bead-beta')
    const legacy = {
      status: 'warn' as const,
      status_reasons: [],
      metrics: {},
      top_thrashing_beads: [{ bead: 'bead-legacy', score: 9 }],
    }
    assert.deepEqual(thrashingBeads(legacy), [{ id: 'bead-legacy', repo: null, score: 9, ci_red_runs: null, resumes: null, max_turns: null }])
    assert.deepEqual(thrashingBeads({ status: 'ok', status_reasons: [], metrics: {}, top_thrashing_beads: {} as never }), [])
  })

  it('guards every list with asArray so objects degrade to empty instead of throwing', () => {
    assert.deepEqual(asArray([1, 2]), [1, 2])
    assert.deepEqual(asArray({ length: 2 }), [])
    assert.deepEqual(asArray('abc'), [])
    assert.deepEqual(asArray(null), [])
    assert.deepEqual(asArray(undefined), [])
  })
})
