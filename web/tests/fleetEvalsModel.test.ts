import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { parseHash, routeHash } from '../src/app/route.ts'
import type { EvalsResponse, EvalsWorkerScorecard } from '../src/types.ts'
import {
  buildSparkline,
  canaryTone,
  computeEvalsVerdict,
  errorRateTone,
  filterTelemetryRows,
  firstPassTone,
  formatDurationCompact,
  formatLatencyMs,
  formatPct,
  formatRatePct,
  formatTps,
  formatUsd,
  resolveCanarySummary,
  roleBadgeLabels,
  summarizeTabBadge,
  tpsTone,
  ttftTone,
} from '../src/views/fleetEvalsModel.ts'

describe('Fleet Model Evals hash routing (#/fleet?tab=evals)', () => {
  it('parses and serializes #/fleet?tab=evals alongside activity and usage', () => {
    assert.deepEqual(parseHash('#/fleet?tab=evals'), { name: 'fleet', tab: 'evals' })
    assert.deepEqual(parseHash('#/fleet?tab=usage'), { name: 'fleet', tab: 'usage' })
    assert.deepEqual(parseHash('#/fleet'), { name: 'fleet', tab: 'activity' })

    assert.equal(routeHash({ name: 'fleet', tab: 'evals' }), '#/fleet?tab=evals')
    assert.equal(routeHash({ name: 'fleet', tab: 'usage' }), '#/fleet?tab=usage')
    assert.equal(routeHash({ name: 'fleet' }), '#/fleet')
  })
})

describe('Fleet Model Evals formatting, tones, filtering, and sparklines', () => {
  it('formats latencies, TPS, percentages, durations, and USD cleanly', () => {
    assert.equal(formatLatencyMs(450), '450ms')
    assert.equal(formatLatencyMs(2450), '2.45s')
    assert.equal(formatLatencyMs(null), '—')

    assert.equal(formatTps(142.4), '142')
    assert.equal(formatTps(64.28), '64.3')
    assert.equal(formatTps(0), '—')

    assert.equal(formatPct(85.74), '85.7%')
    assert.equal(formatPct(null), '—')
    assert.equal(formatRatePct(0.024), '2.4%')

    assert.equal(formatDurationCompact(45), '45s')
    assert.equal(formatDurationCompact(900), '15m')
    assert.equal(formatDurationCompact(5400), '1.5h')
    assert.equal(formatDurationCompact(null), '—')

    assert.equal(formatUsd(0), '—')
    assert.equal(formatUsd(0.0042), '$0.0042')
    assert.equal(formatUsd(1.85), '$1.85')
  })

  it('classifies canary, first-pass, error-rate, TTFT, and TPS tones accurately', () => {
    assert.equal(canaryTone('PASS'), 'live')
    assert.equal(canaryTone('WARN'), 'attn')
    assert.equal(canaryTone('FAIL'), 'risk')
    assert.equal(canaryTone('NONE'), 'muted')

    assert.equal(firstPassTone(84), 'live')
    assert.equal(firstPassTone(65), 'attn')
    assert.equal(firstPassTone(45), 'risk')
    assert.equal(firstPassTone(null), 'muted')

    assert.equal(errorRateTone(0.005), 'live')
    assert.equal(errorRateTone(0.025), 'attn')
    assert.equal(errorRateTone(0.08), 'risk')

    assert.equal(ttftTone(1200), 'live')
    assert.equal(ttftTone(4000), 'attn')
    assert.equal(ttftTone(7000), 'risk')

    assert.equal(tpsTone(130), 'live')
    assert.equal(tpsTone(70), 'attn')
    assert.equal(tpsTone(25), 'risk')
  })

  it('filters telemetry by role, extracts role badges, builds sparklines, and summarizes tab badge', () => {
    const sample: EvalsResponse = {
      window: '7d',
      generated_at: '2030-06-15T16:00:00Z',
      cached: false,
      sources: {
        ledger: { configured: true, path: '/tmp/beads.jsonl', row_count: 10 },
        routing: { configured: true, path: '/tmp/routing', files_scanned: 7 },
      },
      summary: {
        active_models: 2,
        worker_models: 1,
        lead_models: 1,
        total_calls: 250,
        total_errors: 2,
        error_rate: 0.008,
        total_beads: 10,
        merged_beads: 9,
        worker_first_pass_pct: 88.9,
        substantial_first_pass_pct: 80.0,
        median_ttft_ms: 1800,
        median_decode_tps: 140,
        canary_status: 'PASS',
        total_cost_usd: 1.2,
      },
      workers: [],
      leads: [],
      telemetry: {
        overall: [
          {
            provider: 'provider-a',
            model: 'coder-flash',
            role: 'all',
            roles: ['worker', 'lead'],
            calls: 200,
            errors: 1,
            error_rate: 0.005,
            sessions: 8,
            ttft_p50_ms: 1400,
            ttft_p90_ms: 2800,
            decode_tps_p50: 155,
            decode_tps_mean: 150,
            cache_hit_pct: 91.2,
            input_tokens: 10000,
            output_tokens: 4000,
            cached_tokens: 90000,
            cost_usd: 0,
            series: [
              { bucket: '2030-06-13', calls: 50, ttft_p50_ms: 1500, decode_tps_p50: 140, error_rate: 0 },
              { bucket: '2030-06-14', calls: 0, ttft_p50_ms: null, decode_tps_p50: null, error_rate: 0 },
              { bucket: '2030-06-15', calls: 150, ttft_p50_ms: 1350, decode_tps_p50: 160, error_rate: 0.0067 },
            ],
          },
        ],
        by_role: [
          {
            provider: 'provider-a',
            model: 'coder-flash',
            role: 'worker',
            roles: ['worker'],
            calls: 180,
            errors: 1,
            error_rate: 0.0056,
            sessions: 6,
            ttft_p50_ms: 1350,
            ttft_p90_ms: 2500,
            decode_tps_p50: 158,
            decode_tps_mean: 152,
            cache_hit_pct: 90.0,
            input_tokens: 9000,
            output_tokens: 3500,
            cached_tokens: 80000,
            cost_usd: 0,
            series: [],
          },
          {
            provider: 'anthropic',
            model: 'claude-opus',
            role: 'lead',
            roles: ['lead'],
            calls: 50,
            errors: 1,
            error_rate: 0.02,
            sessions: 3,
            ttft_p50_ms: 2400,
            ttft_p90_ms: 4200,
            decode_tps_p50: 190,
            decode_tps_mean: 185,
            cache_hit_pct: 98.0,
            input_tokens: 1000,
            output_tokens: 500,
            cached_tokens: 49000,
            cost_usd: 1.2,
            series: [],
          },
        ],
      },
    }

    assert.equal(filterTelemetryRows(sample, 'all').length, 1)
    assert.deepEqual(roleBadgeLabels(sample.telemetry.overall[0]), ['worker', 'lead'])
    assert.equal(filterTelemetryRows(sample, 'worker')[0].model, 'coder-flash')
    assert.equal(filterTelemetryRows(sample, 'lead')[0].model, 'claude-opus')

    const spark = buildSparkline(sample.telemetry.overall[0].series, 'decode_tps_p50', 200, 42)
    assert.equal(spark.hasData, true)
    assert.equal(spark.points.length, 2)
    assert.equal(spark.min, 140)
    assert.equal(spark.max, 160)
    assert.ok(spark.polyline.includes(','))
    assert.ok(spark.area.length > 0)

    const emptySpark = buildSparkline([], 'decode_tps_p50')
    assert.equal(emptySpark.hasData, false)

    assert.deepEqual(summarizeTabBadge(sample), { countText: '2', tone: 'live' })
    assert.equal(summarizeTabBadge(null), null)
  })

  it('wires FleetView tab, FleetEvalsView tokens, and App.tsx refresh cleanly', () => {
    const srcRoot = path.resolve(import.meta.dirname, '../src')
    const fleetView = readFileSync(path.join(srcRoot, 'views/FleetView.tsx'), 'utf8')
    const evalsView = readFileSync(path.join(srcRoot, 'views/FleetEvalsView.tsx'), 'utf8')
    const appSrc = readFileSync(path.join(srcRoot, 'App.tsx'), 'utf8')

    assert.match(fleetView, /Model Evals/)
    assert.match(fleetView, /<FleetEvalsView/)
    assert.match(evalsView, /EVALS_SCHEMA\.md/)
    assert.match(evalsView, /Worker Objective Code Quality/)
    assert.match(evalsView, /Lead Model Evaluation/)
    assert.match(evalsView, /Provider \/ Model Telemetry/)
    assert.match(evalsView, /ChartContainer/)
    assert.match(evalsView, /Scored Tasks/)
    assert.match(evalsView, /Avg Fix Loops/)
    assert.match(evalsView, /evals-verdict-banner/)
    assert.match(evalsView, /showLeadCost/)
    assert.match(appSrc, /getEvals\(/)
    assert.match(appSrc, /routeTabRef\.current === 'evals'/)
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(evalsView), false)
  })

  it('computes plain-English founder verdict and avoids false red canary alarms from low-volume/retired models', () => {
    const makeWorker = (overrides: Partial<EvalsWorkerScorecard>): EvalsWorkerScorecard => ({
      model: 'provider-a/coder-flash',
      beads: 24,
      clean_100_beads: 20,
      dominant_85_beads: 4,
      merged: 23,
      merge_rate: 0.958,
      first_pass_pct: 88.0,
      substantial_beads: 10,
      substantial_first_pass_pct: 85.0,
      rework_tax_avg: 0.18,
      ci_fail_rate: 0.04,
      regressions_7d: 0,
      med_merge_s: 780,
      ttft_p50_ms: 1400,
      decode_tps: 165,
      cache_hit_pct: 92,
      premature_stop_pct: 0,
      canary_verdict: 'PASS',
      graduation_ready: true,
      ...overrides,
    })

    const baseResponse = (workers: EvalsWorkerScorecard[], summaryCanary = 'PASS'): EvalsResponse => ({
      window: '14d',
      generated_at: '2030-06-15T16:00:00Z',
      cached: false,
      sources: {
        ledger: { configured: true, path: '/tmp/beads.jsonl', row_count: workers.reduce((s, w) => s + w.beads, 0) },
        routing: { configured: true, path: '/tmp/routing', files_scanned: 14 },
      },
      summary: {
        active_models: workers.length,
        worker_models: workers.length,
        lead_models: 0,
        total_calls: 400,
        total_errors: 2,
        error_rate: 0.005,
        total_beads: workers.reduce((s, w) => s + w.beads, 0),
        merged_beads: workers.reduce((s, w) => s + w.merged, 0),
        worker_first_pass_pct: 82.0,
        substantial_first_pass_pct: 80.0,
        median_ttft_ms: 1600,
        median_decode_tps: 150,
        canary_status: summaryCanary,
        total_cost_usd: 0,
      },
      workers,
      leads: [],
      telemetry: { overall: [], by_role: [] },
    })

    // 1. Primary models PASS + low-volume retired model (n=4, not grad_ready) FAIL -> calm PASS + subtitle
    const withRetiredFail = baseResponse(
      [
        makeWorker({ model: 'provider-a/coder-flash', beads: 28, first_pass_pct: 89.3, regressions_7d: 0, canary_verdict: 'PASS', graduation_ready: true }),
        makeWorker({ model: 'provider-b/glm-coder', beads: 14, first_pass_pct: 78.6, regressions_7d: 1, canary_verdict: 'PASS', graduation_ready: false }),
        makeWorker({ model: 'provider-c/legacy-v1', beads: 4, first_pass_pct: 50.0, regressions_7d: 2, canary_verdict: 'FAIL', graduation_ready: false }),
      ],
      'FAIL',
    )

    const canary = resolveCanarySummary(withRetiredFail)
    assert.equal(canary.status, 'PASS')
    assert.equal(canary.tone, 'live')
    assert.equal(canary.subtitle, '1 low-n/retired fail')
    assert.equal(canary.lowVolumeFailCount, 1)
    assert.deepEqual(summarizeTabBadge(withRetiredFail), { countText: '3', tone: 'live' })

    const verdict = computeEvalsVerdict(withRetiredFail)
    assert.equal(verdict.tone, 'live')
    assert.equal(
      verdict.text,
      'Verdict: provider-a/coder-flash leads (89.3% vs 78.6% 1st-pass clean, 0 vs 1 7d regressions). · provider-b/glm-coder still gathering sample (n=14/20).',
    )

    // 2. Primary model (grad_ready or beads >= 10) FAIL -> red FAIL alarm
    const primaryFail = baseResponse(
      [
        makeWorker({ model: 'provider-a/coder-flash', beads: 24, first_pass_pct: 88, canary_verdict: 'PASS', graduation_ready: true }),
        makeWorker({ model: 'provider-b/glm-coder', beads: 12, first_pass_pct: 62, regressions_7d: 2, canary_verdict: 'FAIL', graduation_ready: false }),
      ],
      'FAIL',
    )
    const failCanary = resolveCanarySummary(primaryFail)
    assert.equal(failCanary.status, 'FAIL')
    assert.equal(failCanary.tone, 'risk')
    assert.deepEqual(summarizeTabBadge(primaryFail), { countText: '2', tone: 'risk' })

    // 3. Only 1 qualified model -> truthful gathering sample fallback
    const singleQualified = baseResponse([
      makeWorker({ model: 'provider-a/coder-flash', beads: 16, first_pass_pct: 86.7, canary_verdict: 'PASS', graduation_ready: true }),
      makeWorker({ model: 'provider-b/glm-coder', beads: 6, first_pass_pct: 75.0, canary_verdict: 'PASS', graduation_ready: false }),
    ])
    const fallbackVerdict = computeEvalsVerdict(singleQualified)
    assert.equal(fallbackVerdict.tone, 'muted')
    assert.equal(fallbackVerdict.text, 'Verdict: Gathering sample size — 22 scored tasks in window.')
  })
})
