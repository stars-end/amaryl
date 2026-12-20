import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import type { EvalsResponse } from '../src/types.ts'
import { loadTsx } from './helpers/loadTsx.ts'

const { FleetEvalsView } = (await loadTsx('src/views/FleetEvalsView.tsx')) as Record<
  string,
  (props: never) => unknown
>

const OPTIONAL_SECTIONS = [
  'weekly_report',
  'founder_questions',
  'pairing',
  'lead_overhead',
  'clobber_events',
]

const behavioralFindings = {
  schema: 'dx-behavioral-scan/1',
  engine: 'inspect-scout',
  complete: true,
  transcripts: 12,
  findings_total: 4,
  findings_flagged: 1,
  by_scanner: [{ scanner: 'objective_drift', polarity: 'neg', flagged: 1, scanned: 2 }],
  sources: [{ kind: 'opencode_db', available: 12, scanned: 12 }],
  warnings: [],
  validation: { ok: true, cases: 12, mismatch_count: 0 },
}

const coverage = {
  repos_declared: 3,
  repos_covered: 3,
  complete: true,
  pending_unknown: 0,
  repos: [
    { repo: 'repo-a', prs: 24, covered: true, pending_unknown: 0, reason: null },
    { repo: 'repo-b', prs: 17, covered: true, pending_unknown: 0, reason: null },
    { repo: 'repo-c', prs: 11, covered: true, pending_unknown: 0, reason: null },
  ],
}

const worker = {
  model: 'provider-a/worker-one',
  beads: 12,
  clean_100_beads: 10,
  dominant_85_beads: 2,
  merged: 11,
  merge_rate: 11 / 12,
  first_pass_pct: 85,
  substantial_beads: 4,
  substantial_merged: 4,
  substantial_first_pass_pct: 100,
  rework_tax_avg: 0.2,
  first_pass_pending: 0,
  ci_fail_rate: 0.05,
  ci_red_runs_total: 0,
  ci_pending: 0,
  regressions_7d: 0,
  regressions_pending: 0,
  med_merge_s: 600,
  ttft_p50_ms: 900,
  decode_tps: 120,
  cache_hit_pct: 80,
  premature_stop_pct: 0,
  canary_verdict: 'PASS',
  graduation_ready: true,
}

const telemetryRow = {
  provider: 'provider-a',
  model: 'worker-one',
  role: 'worker',
  roles: ['worker'],
  calls: 20,
  errors: 0,
  error_rate: 0,
  sessions: 3,
  ttft_p50_ms: 900,
  ttft_p90_ms: 1500,
  decode_tps_p50: 120,
  decode_tps_mean: 115,
  cache_hit_pct: 80,
  input_tokens: 1000,
  output_tokens: 500,
  cached_tokens: 800,
  cost_usd: 0,
  avg_tokens_per_turn: 900,
  series: [],
}

const lead = {
  ...telemetryRow,
  model: 'lead-one',
  role: 'lead',
  roles: ['lead'],
  calls: 5,
}

function payload(overrides: Partial<EvalsResponse> = {}): EvalsResponse {
  return {
    window: '7d',
    generated_at: '2030-06-15T16:00:00Z',
    cached: false,
    sources: {
      ledger: { configured: true, path: 'ledger.jsonl', row_count: 12, total_rows: 12 },
      summary: {
        configured: true,
        used: true,
        path: 'summary.json',
        schema_version: 2,
        generated_at: '2030-06-15T15:00:00Z',
        fallback_reason: null,
      },
      routing: { configured: true, path: 'routing', files_scanned: 2 },
    },
    summary: {
      active_models: 2,
      worker_models: 1,
      lead_models: 1,
      total_calls: 25,
      total_errors: 0,
      error_rate: 0,
      total_beads: 12,
      merged_beads: 11,
      worker_first_pass_pct: 85,
      substantial_first_pass_pct: 100,
      median_ttft_ms: 900,
      median_decode_tps: 120,
      canary_status: 'PASS',
      total_cost_usd: 0,
      first_pass_pending: 0,
    },
    workers: [worker],
    leads: [lead],
    telemetry: { overall: [telemetryRow], by_role: [telemetryRow, lead] },
    coverage_banners: [],
    weekly_report: null,
    founder_questions: [],
    founder_questions_cap: 5,
    founder_questions_deferred_count: 0,
    behavioral_findings: behavioralFindings,
    pairing: null,
    coverage,
    projection_warnings: [],
    ...overrides,
  } as EvalsResponse
}

function render(data: EvalsResponse): string {
  return renderToStaticMarkup(
    createElement(FleetEvalsView as never, {
      data,
      window: '7d',
      loading: false,
      refreshing: false,
      error: null,
      onChangeWindow: () => {},
      onRefresh: () => {},
    } as never),
  )
}

describe('FleetEvalsView optional projection sections', () => {
  it('renders no placeholder chrome when optional sections are absent', () => {
    const legacyMissingBanners = OPTIONAL_SECTIONS.map((source) => ({
      source,
      reason: 'missing_section',
      detail: `Projection section '${source}' not provided by the producer.`,
    }))
    const html = render(
      payload({
        weekly_report: null,
        founder_questions: [],
        founder_questions_deferred_count: 0,
        pairing: null,
        coverage_banners: legacyMissingBanners,
      }),
    )

    // Active sections stay visible, including behavioral findings and coverage.
    assert.match(html, /Worker Objective Code Quality/)
    assert.match(html, /Lead Model Evaluation/)
    assert.match(html, /Provider \/ Model Telemetry/)
    assert.match(html, /data-testid="evals-behavioral-findings"/)

    // Absent optional sections render nothing at all: no muted line, no card, no banner.
    assert.doesNotMatch(html, /not yet produced/i)
    assert.doesNotMatch(html, /evals-unproduced-sections/)
    for (const deadCard of ['evals-weekly-report', 'evals-pairing']) {
      assert.doesNotMatch(html, new RegExp(`data-testid="${deadCard}"`), deadCard)
    }
    assert.doesNotMatch(html, /data-testid="evals-coverage-banners"/)
  })

  it('surfaces missing-section warnings when active behavioral_findings or coverage are absent', () => {
    const legacyMissingBanners = OPTIONAL_SECTIONS.map((source) => ({
      source,
      reason: 'missing_section',
      detail: `Projection section '${source}' not provided by the producer.`,
    }))
    const activeMissingBanners = ['behavioral_findings', 'coverage'].map((source) => ({
      source,
      reason: 'missing_section',
      detail: `Projection section '${source}' not provided by the producer.`,
    }))
    const html = render(
      payload({
        weekly_report: null,
        founder_questions: [],
        founder_questions_deferred_count: 0,
        pairing: null,
        behavioral_findings: null,
        coverage: null,
        coverage_banners: [...legacyMissingBanners, ...activeMissingBanners],
      }),
    )
    const text = html.replace(/&#x27;/g, "'")

    assert.match(html, /data-testid="evals-coverage-banners"/)
    assert.match(text, /Projection section 'behavioral_findings' not provided by the producer\./)
    assert.match(text, /Projection section 'coverage' not provided by the producer\./)
    const bannerItems = html.match(/data-testid="evals-coverage-banner"/g) ?? []
    assert.equal(bannerItems.length, 2)
    assert.doesNotMatch(html, /not yet produced/i)
    assert.doesNotMatch(html, /evals-unproduced-sections/)
    for (const deadCard of ['evals-weekly-report', 'evals-behavioral-findings', 'evals-pairing']) {
      assert.doesNotMatch(html, new RegExp(`data-testid="${deadCard}"`), deadCard)
    }
  })

  it('keeps genuine stale and degraded warnings for active sections', () => {
    const html = render(
      payload({
        coverage_banners: [
          {
            source: 'summary',
            reason: 'stale',
            detail: 'summary.json not used (stale); falling back to the raw ledger.',
          },
          {
            source: 'weekly_report',
            reason: 'missing_section',
            detail: "Projection section 'weekly_report' not provided by the producer.",
          },
        ],
        behavioral_findings: {
          schema: 'dx-behavioral-scan/1',
          engine: 'inspect-scout',
          complete: false,
          transcripts: 4,
          findings_total: 2,
          findings_flagged: 1,
          by_scanner: [{ scanner: 'objective_drift', polarity: 'neg', flagged: 1, scanned: 2 }],
          sources: [{ kind: 'transcripts', available: 4, scanned: 0 }],
          warnings: ['transcripts: source unavailable on the owning host'],
          validation: { ok: true, cases: 2, mismatch_count: 0 },
        },
      }),
    )

    assert.match(html, /data-testid="evals-coverage-banners"/)
    assert.match(html, /summary\.json not used \(stale\)/)
    assert.match(html, /data-testid="evals-behavioral-findings"/)
    assert.match(html, /incomplete/)
    assert.match(html, /warning: transcripts: source unavailable/)
    assert.doesNotMatch(html, /not yet produced/i)
    assert.doesNotMatch(html, /data-testid="evals-weekly-report"/)
    assert.doesNotMatch(html, /data-testid="evals-pairing"/)
  })
})
