import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { parseHash, routeHash } from '../src/app/route.ts'
import type { EvalsResponse, EvalsWorkerScorecard } from '../src/types.ts'
import {
  behavioralUnavailableSources,
  buildSparkline,
  canaryTone,
  churnCoverage,
  churnTone,
  computeEvalsVerdict,
  defectEscapeTone,
  deriveCoverageBanners,
  deriveFounderQueue,
  errorRateTone,
  filterTelemetryRows,
  firstPassTone,
  formatChurnDetail,
  formatDurationCompact,
  formatLatencyMs,
  formatMetricValue,
  formatPairingRole,
  formatPct,
  formatRatePct,
  formatSteersPer10,
  formatTps,
  formatTurns,
  formatUsd,
  formatCostPerOutcome,
  formatOutcomesPerWorkerHour,
  formatRequestsPerOutcome,
  policyArmText,
  policyEconomicsBlockedReason,
  policyRevisionText,
  policySourceText,
  founderSteerTone,
  icDriftTone,
  leadDefectEscapeDetail,
  leadFounderSteeringDetail,
  leadIcDriftDetail,
  metricVerdictTone,
  pairingRole,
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


describe('Fleet Model Evals versioned projection: weekly report, question queue, findings, pairing, coverage', () => {
  const projectionResponse = (overrides: Partial<EvalsResponse> = {}): EvalsResponse => ({
    window: '7d',
    generated_at: '2030-06-15T16:00:00Z',
    cached: false,
    sources: {
      ledger: { configured: true, path: '.agent-scratch/beads.jsonl', row_count: 12 },
      summary: { configured: true, used: true, path: '.agent-scratch/summary.json', schema_version: 2, fallback_reason: null },
      routing: { configured: true, path: '.agent-scratch/routing', files_scanned: 7 },
    },
    summary: {
      active_models: 2, worker_models: 2, lead_models: 1, total_calls: 300, total_errors: 1, error_rate: 0.003,
      total_beads: 12, merged_beads: 10, worker_first_pass_pct: null, substantial_first_pass_pct: null,
      median_ttft_ms: 1500, median_decode_tps: 140, canary_status: 'PASS', total_cost_usd: 0, first_pass_pending: 2,
    },
    workers: [], leads: [], telemetry: { overall: [], by_role: [] },
    coverage_banners: [
      { source: 'routing', reason: 'not_configured', detail: 'No routing telemetry directory configured.' },
      { source: 'coverage', reason: 'repos_not_covered', detail: '2/3 repos covered; missing: repo-c' },
      { source: 'behavioral_findings:transcripts', reason: 'source_unavailable', detail: "Transcript source 'transcripts' unavailable or scanned 0 sessions on the owning host." },
    ],
    weekly_report: {
      schema_version: 'fleet-weekly-report/v1',
      report_id: 'fleet-weekly-2030-W24',
      window_start: '2030-06-09',
      window_end: '2030-06-15',
      products: ['repo-a', 'repo-b'],
      questions: [
        { number: 1, evidence_metric_ids: ['pr.clean_merge_at_merge'], answer_ref: 'bead:week-1', answer: 'Clean merges improved.', status: 'answered' },
        { number: 2, evidence_metric_ids: ['pr.clean_merge_at_merge'], answer_ref: 'bead:week-2', answer: null, status: 'answered' },
        { number: 3, evidence_metric_ids: [], answer_ref: null, answer: null, status: 'unanswered' },
        { number: 4, evidence_metric_ids: [], answer_ref: null, answer: null, status: 'unanswered' },
        { number: 5, evidence_metric_ids: [], answer_ref: null, answer: null, status: 'unanswered' },
        { number: 6, evidence_metric_ids: [], answer_ref: null, answer: null, status: 'unanswered' },
      ],
      metric_rows: [
        { metric_id: 'pr.clean_merge_at_merge', product: 'repo-a', kind: 'rate', n: 40, numerator: 30, denominator: 40, rate: 0.75, verdict: 'improved' },
        { metric_id: 'pr.clean_merge_at_merge', product: 'repo-b', kind: 'rate', n: 0, numerator: 0, denominator: 0, rate: null, verdict: 'unavailable', missing_cohort: 'unavailable', missing_count: 40 },
        { metric_id: 'pr.clean_merge_at_merge', product: 'repo-c', kind: 'rate', n: 4, numerator: 1, denominator: 4, rate: null, verdict: 'insufficient_n' },
        { metric_id: 'pr.tier_a_regression_charged', product: 'repo-a', kind: 'event', n: 0, numerator: 0, denominator: null, rate: null, verdict: 'no_change' },
      ],
      founder_questions: [
        { question_id: 'fq-1', raised_by_metric: 'pr.clean_merge_at_merge', question_ref: 'bead:fq-1', options_ref: 'bead:fq-1', recommendation_ref: 'bead:fq-1', consequential: true, status: 'unresolved' },
        { question_id: 'fq-2', raised_by_metric: 'pr.clean_merge_at_merge', question_ref: 'bead:fq-2', options_ref: 'bead:fq-2', recommendation_ref: 'bead:fq-2', consequential: true, status: 'unresolved' },
      ],
      founder_questions_cap: 5,
      founder_questions_deferred_count: 2,
    },
    founder_questions: [
      { question_id: 'fq-1', raised_by_metric: 'pr.clean_merge_at_merge', question_ref: 'bead:fq-1', options_ref: 'bead:fq-1', recommendation_ref: 'bead:fq-1', consequential: true, status: 'unresolved' },
      { question_id: 'fq-2', raised_by_metric: 'pr.clean_merge_at_merge', question_ref: 'bead:fq-2', options_ref: 'bead:fq-2', recommendation_ref: 'bead:fq-2', consequential: true, status: 'unresolved' },
    ],
    founder_questions_cap: 5,
    founder_questions_deferred_count: 2,
    behavioral_findings: {
      schema: 'dx-behavioral-scan/1', engine: 'inspect-scout', complete: false, transcripts: 18,
      findings_total: 4, findings_flagged: 2,
      by_scanner: [
        { scanner: 'objective_drift', polarity: 'neg', flagged: 1, scanned: 2 },
        { scanner: 'failed_recovery', polarity: 'neg', flagged: 1, scanned: 2 },
      ],
      sources: [
        { kind: 'opencode_db', available: 10, scanned: 10 },
        { kind: 'transcripts', available: 4, scanned: 0 },
      ],
      warnings: ['transcripts: source unavailable on the owning host'],
      validation: { ok: true, cases: 12, mismatch_count: 0 },
    },
    pairing: {
      available: true, window: '7d',
      roles: [
        { role: 'lead', sessions: 14, turns_total: 210, duration_s_total: 86400 },
        { role: 'agy', sessions: 9, turns_total: null, duration_s_total: 12600, unknown_event_count: 9 },
        { role: 'worker', sessions: 46, turns_total: 1120, duration_s_total: 259200 },
      ],
      turns_total: null, duration_s_total: null, unknown_event_count_sessions: 9,
    },
    coverage: {
      repos_declared: 3, repos_covered: 2, complete: false, pending_unknown: 2,
      repos: [
        { repo: 'repo-a', prs: 24, covered: true, pending_unknown: 1, reason: null },
        { repo: 'repo-b', prs: 17, covered: true, pending_unknown: 1, reason: null },
        { repo: 'repo-c', prs: null, covered: false, pending_unknown: null, reason: 'git pagination incomplete' },
      ],
    },
    ...overrides,
  })

  it('renders unavailable / insufficient_n metric rows without silent 0.0 coercion', () => {
    const rows = projectionResponse().weekly_report!.metric_rows
    const unavailable = formatMetricValue(rows[1])
    assert.match(unavailable, /^0\/0 · unavailable/)
    assert.match(unavailable, /missing unavailable/)
    assert.match(unavailable, /\(n=40\)/)
    assert.equal(unavailable.includes('0.0%'), false)

    const insufficient = formatMetricValue(rows[2])
    assert.match(insufficient, /^insufficient n \(1\/4\)/)
    assert.equal(insufficient.includes('0/0'), false)

    const improved = formatMetricValue(rows[0])
    assert.equal(improved, '75.0% (30/40)')
    assert.equal(formatMetricValue(rows[3]), 'no events')
    assert.equal(metricVerdictTone('improved'), 'live')
    assert.equal(metricVerdictTone('regressed'), 'risk')
    assert.equal(metricVerdictTone('unavailable'), 'muted')
    assert.equal(metricVerdictTone('insufficient_n'), 'muted')
  })

  it('shows all six questions, a <=5 unresolved founder queue, and deferred counts', () => {
    const data = projectionResponse()
    assert.equal(data.weekly_report!.questions.length, 6)
    assert.deepEqual(data.weekly_report!.questions.map((q) => q.number), [1, 2, 3, 4, 5, 6])

    const queue = deriveFounderQueue(data)
    assert.equal(queue.items.length, 2)
    assert.equal(queue.cap, 5)
    assert.equal(queue.deferredCount, 2)

    // Cap holds even when a producer sends more than five unresolved questions.
    const many = projectionResponse({
      founder_questions: Array.from({ length: 8 }, (_, i) => ({
        question_id: `fq-${i + 1}`, raised_by_metric: 'pr.clean_merge_at_merge',
        question_ref: `bead:fq-${i + 1}`, options_ref: null, recommendation_ref: null,
        consequential: true, status: 'unresolved',
      })),
      founder_questions_deferred_count: 0,
    })
    const capped = deriveFounderQueue(many)
    assert.equal(capped.items.length, 5)
    assert.equal(capped.deferredCount, 3)
  })

  it('derives coverage banners and reports unavailable behavioral sources', () => {
    const data = projectionResponse()
    const banners = deriveCoverageBanners(data)
    assert.equal(banners.some((b) => b.source === 'coverage' && b.reason === 'repos_not_covered'), true)
    assert.equal(banners.some((b) => b.source === 'behavioral_findings:transcripts'), true)

    assert.deepEqual(behavioralUnavailableSources(data.behavioral_findings), ['transcripts'])

    // Absent optional sections never produce banners.
    const derived = deriveCoverageBanners(projectionResponse({ coverage_banners: undefined, weekly_report: null }))
    assert.equal(derived.some((b) => b.source === 'weekly_report'), false)
    assert.equal(derived.some((b) => b.source === 'first_pass' && b.reason === 'pending'), true)
    // Genuine canary/data errors stay visible; missing sections never coerce into healthy zero.
    const legacy = projectionResponse({ coverage_banners: undefined, coverage: undefined, behavioral_findings: null, pairing: null })
    const legacyBanners = deriveCoverageBanners(legacy)
    assert.equal(legacyBanners.some((b) => b.source === 'behavioral_findings'), false)
    assert.equal(legacyBanners.some((b) => b.source === 'pairing'), false)

    // A pairing object with no produced roles yields no card and no banner.
    const pairingUnavailable = projectionResponse({
      coverage_banners: undefined,
      pairing: { available: false, roles: [] },
    })
    assert.equal(deriveCoverageBanners(pairingUnavailable).some((b) => b.source === 'pairing'), false)
  })

  it('ignores legacy missing-section banners for optional sections and keeps active/stale warnings', () => {
    const optional = ['weekly_report', 'founder_questions', 'pairing', 'lead_overhead', 'clobber_events']
    const optionalMissing = optional.map((source) => ({
      source,
      reason: 'missing_section',
      detail: `Projection section '${source}' not provided by the producer.`,
    }))
    // Clean projection: behavioral_findings + coverage present, only the optional sections absent.
    const clean = projectionResponse({
      weekly_report: null,
      founder_questions: [],
      founder_questions_deferred_count: 0,
      pairing: null,
      coverage_banners: optionalMissing,
    })
    assert.deepEqual(deriveCoverageBanners(clean), [])

    // Legacy missing-section banners for active sections are preserved, not hidden.
    const activeMissing = projectionResponse({
      behavioral_findings: null,
      coverage: null,
      coverage_banners: [
        ...optionalMissing,
        {
          source: 'behavioral_findings',
          reason: 'missing_section',
          detail: "Projection section 'behavioral_findings' not provided by the producer.",
        },
        {
          source: 'coverage',
          reason: 'missing_section',
          detail: "Projection section 'coverage' not provided by the producer.",
        },
      ],
    })
    assert.deepEqual(
      deriveCoverageBanners(activeMissing).map((b) => [b.source, b.reason]),
      [
        ['behavioral_findings', 'missing_section'],
        ['coverage', 'missing_section'],
      ],
    )

    const stale = projectionResponse({
      coverage_banners: undefined,
      sources: {
        ...projectionResponse().sources,
        summary: {
          configured: true,
          used: false,
          path: '.agent-scratch/summary.json',
          schema_version: 2,
          fallback_reason: 'stale',
        },
      },
    })
    assert.equal(
      deriveCoverageBanners(stale).some((b) => b.source === 'summary' && b.reason === 'stale'),
      true,
    )
  })

  it('formats pairing turns/time per harness role without inventing zero for unknown counts', () => {
    const pairing = projectionResponse().pairing
    const lead = pairingRole(pairing, 'lead')
    const agy = pairingRole(pairing, 'agy')
    const worker = pairingRole(pairing, 'worker')
    assert.equal(formatTurns(lead?.turns_total ?? null), '210')
    assert.equal(formatTurns(agy?.turns_total ?? null), '—')
    assert.equal(formatTurns(null), '—')
    assert.equal(formatPairingRole(lead), '210 turns · 24.0h')
    assert.match(formatPairingRole(agy), /^turns unknown · /)
    assert.match(formatPairingRole(worker), /^1,120 turns · /)
    assert.equal(formatPairingRole(null), '—')
  })

  it('renders coverage banners, weekly report, founder queue, behavioral findings, and pairing in FleetEvalsView', () => {
    const srcRoot = path.resolve(import.meta.dirname, '../src')
    const view = readFileSync(path.join(srcRoot, 'views/FleetEvalsView.tsx'), 'utf8')
    assert.match(view, /evals-coverage-banners/)
    assert.match(view, /evals-coverage-banner/)
    assert.match(view, /evals-weekly-report/)
    assert.match(view, /Weekly 6-Question Evaluation Report/)
    assert.match(view, /evals-founder-queue/)
    assert.match(view, /Unresolved Founder Judgment Questions/)
    assert.match(view, /evals-behavioral-findings/)
    assert.match(view, /Host-Local Behavioral Findings/)
    assert.match(view, /evals-pairing/)
    assert.match(view, /Paired Orchestration Efficiency/)
    assert.match(view, /formatMetricValue/)
    assert.match(view, /deriveFounderQueue/)
    assert.match(view, /deriveCoverageBanners/)
    assert.match(view, /text-muted-foreground/)
    // Absent optional sections render nothing; no "not yet produced" placeholder copy remains.
    assert.doesNotMatch(view, /not yet produced/i)
    assert.doesNotMatch(view, /evals-unproduced-sections/)
    assert.doesNotMatch(view, /deriveUnproducedSections/)
    assert.doesNotMatch(view, /No fleet-weekly-report\/v1 source yet/)
    assert.doesNotMatch(view, /No host-local behavioral scan summary yet/)
    assert.doesNotMatch(view, /No paired session telemetry yet/)
    // No hex colors anywhere in the view.
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(view), false)
  })
})

describe('Fleet Model Evals quality metrics (churn, defect escape, IC drift, founder steering)', () => {
  it('formats founder steers per 10 without coercing null to zero', () => {
    assert.equal(formatSteersPer10(1.25), '1.3')
    assert.equal(formatSteersPer10(0), '0.0')
    assert.equal(formatSteersPer10(null), '—')
    assert.equal(formatSteersPer10(undefined), '—')
    assert.equal(formatSteersPer10(Number.NaN), '—')
  })

  it('computes churn finalization coverage from finalized rows and merged/bead denominators', () => {
    assert.deepEqual(churnCoverage({ churn_7d_finalized_rows: 10, merged: 10 }), {
      finalized: true,
      finalizedRows: 10,
      expectedRows: 10,
      label: null,
    })
    assert.deepEqual(churnCoverage({ churn_7d_finalized_rows: 4, merged: 10 }), {
      finalized: false,
      finalizedRows: 4,
      expectedRows: 10,
      label: '4/10 finalized',
    })
    // Falls back through merged_beads, beads, and lead overseen_beads.
    assert.equal(churnCoverage({ churn_7d_finalized_rows: 3, merged_beads: 6 }).expectedRows, 6)
    assert.equal(churnCoverage({ churn_7d_finalized_rows: 3, beads: 6 }).expectedRows, 6)
    assert.equal(churnCoverage({ churn_7d_finalized_rows: 3, overseen_beads: 6 }).expectedRows, 6)
    // Unknown finalization stays unknown, never reported as finalized.
    assert.deepEqual(churnCoverage({ churn_7d_pct: 12, merged: 10 }), {
      finalized: null,
      finalizedRows: null,
      expectedRows: 10,
      label: null,
    })
    assert.deepEqual(churnCoverage({ churn_7d_finalized_rows: 4 }), {
      finalized: null,
      finalizedRows: 4,
      expectedRows: null,
      label: '4 finalized',
    })
  })

  it('builds churn hover detail with line churn, fix churn, and coverage', () => {
    assert.equal(
      formatChurnDetail({ churn_7d_pct: 11.4, churn_7d_fix_pct: 1.9, churn_7d_finalized_rows: 9, merged: 11 }),
      '7d line churn 11.4% · fix churn 1.9% · 9/11 rows finalized',
    )
    assert.equal(
      formatChurnDetail({ churn_7d_pct: null, churn_7d_fix_pct: null }),
      '7d line churn — · fix churn — · finalization unknown',
    )
  })

  it('classifies churn, defect escape, IC drift, and founder steering tones', () => {
    assert.equal(churnTone(null), 'muted')
    assert.equal(churnTone(15), 'live')
    assert.equal(churnTone(15.1), 'attn')
    assert.equal(churnTone(30), 'attn')
    assert.equal(churnTone(30.1), 'risk')

    assert.equal(defectEscapeTone(null), 'muted')
    assert.equal(defectEscapeTone(0.05), 'live')
    assert.equal(defectEscapeTone(0.1), 'attn')
    assert.equal(defectEscapeTone(0.2), 'risk')

    assert.equal(icDriftTone(null), 'muted')
    assert.equal(icDriftTone(0.05), 'live')
    assert.equal(icDriftTone(0.1), 'attn')
    assert.equal(icDriftTone(0.2), 'risk')

    assert.equal(founderSteerTone(null), 'muted')
    assert.equal(founderSteerTone(0.5), 'live')
    assert.equal(founderSteerTone(1.0), 'attn')
    assert.equal(founderSteerTone(2.0), 'risk')
  })

  it('builds lead quality hover breakdowns and keeps unknown values as dashes', () => {
    const lead = {
      churn_7d_pct: 12.8,
      churn_7d_fix_pct: 2.1,
      churn_7d_finalized_rows: 8,
      merged_beads: 10,
      lead_defect_escape_rate: 0.08,
      ic_drift_call_ratio: 0.06,
      founder_steering_per_10_beads: 1.25,
      lead_hold_catches_total: 3,
      companion_hold_catches_total: 1,
      lead_hold_rate: 0.2,
      companion_hold_rate: 0.1,
      escaped_beads: 2,
      total_defect_beads: 6,
      steered_beads: 3,
      founder_steering_count: 4,
      founder_kickoff_count: 1,
      founder_steering_unknown_merged: false,
      post_merge_escape_unknown: false,
    }
    assert.equal(
      leadDefectEscapeDetail(lead),
      'Defect escape 8.0% · lead HOLD 3 (20.0%) · companion HOLD 1 (10.0%) · escaped 2/6',
    )
    assert.match(leadIcDriftDetail(lead), /^IC drift 6\.0% of lead calls/)
    assert.equal(
      leadFounderSteeringDetail(lead),
      'Founder steers 1.3 per 10 merged beads · steered 3/10 · kickoffs excluded (1)',
    )
    assert.match(
      leadDefectEscapeDetail({ ...lead, post_merge_escape_unknown: true }),
      /post-merge escape unknown/,
    )
    assert.match(
      leadFounderSteeringDetail({ ...lead, founder_steering_unknown_merged: true }),
      /merged count unknown/,
    )
    // Missing fields render dashes, never fabricated 0% / 0.0 values.
    const empty = {}
    assert.equal(
      leadDefectEscapeDetail(empty),
      'Defect escape — · lead HOLD — (—) · companion HOLD — (—) · escaped —/—',
    )
    assert.equal(
      leadFounderSteeringDetail(empty),
      'Founder steers — per 10 merged beads · steered —/— · kickoffs excluded (—)',
    )
    assert.equal(leadIcDriftDetail(empty).includes('0.0%'), false)
    assert.equal(leadIcDriftDetail(empty).includes('—'), true)
  })
})


describe('Fleet Model Evals policy economics formatting', () => {
  it('formats populated policy metrics and renders honest dashes for missing values', () => {
    assert.equal(formatCostPerOutcome(1.234), '$1.23')
    assert.equal(formatCostPerOutcome(null), '—')
    assert.equal(formatCostPerOutcome(undefined), '—')
    assert.equal(formatOutcomesPerWorkerHour(2.5), '2.50/h')
    assert.equal(formatOutcomesPerWorkerHour(null), '—')
    assert.equal(formatOutcomesPerWorkerHour(0), '—')
    assert.equal(formatRequestsPerOutcome(12.5), '12.5 req')
    assert.equal(formatRequestsPerOutcome(null), '—')
    assert.equal(formatRequestsPerOutcome(0), '—')
  })

  it('formats policy provenance with null-safe dashes and unknown source', () => {
    assert.equal(policyRevisionText({ source_revision: 'rev-7', experimental_arm: 'arm-b', source: 'config', available: true }), 'rev-7')
    assert.equal(policyArmText({ source_revision: null, experimental_arm: 'arm-b', source: 'config', available: true }), 'arm-b')
    assert.equal(policyRevisionText(null), '—')
    assert.equal(policyArmText({ source_revision: null, experimental_arm: null, source: 'unknown', available: false }), '—')
    assert.equal(policySourceText(null), 'unknown')
    assert.equal(policySourceText({ source_revision: null, experimental_arm: null, source: 'unknown', available: false }), 'unknown')
    assert.equal(
      policyEconomicsBlockedReason({
        cost_per_accepted_outcome: null,
        accepted_outcomes_per_worker_hour: null,
        total_requests_per_outcome: null,
        inputs: {
          accepted_outcomes: null,
          total_cost_usd: null,
          worker_cost_usd: null,
          total_requests: null,
          worker_hours: null,
          unfinalized: true,
          lead_attribution_ambiguous: false,
        },
        blocked_reason: 'unfinalized',
      }),
      'Accepted outcomes are not finalized yet; metrics stay —.',
    )
  })
})
