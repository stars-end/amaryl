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

function cellHtml(html: string, testId: string): string {
  const match = html.match(new RegExp(`<td[^>]*data-testid="${testId}"[^>]*>[\\s\\S]*?</td>`))
  assert.ok(match, `missing cell ${testId}`)
  return match[0]
}

function cellText(html: string, testId: string): string {
  return cellHtml(html, testId)
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

describe('FleetEvalsView upstream quality metrics', () => {
  it('renders 7d churn on workers and the four lead quality columns with hover breakdowns', () => {
    const qualityWorker = {
      ...worker,
      churn_7d_pct: 11.4,
      churn_7d_fix_pct: 1.9,
      churn_7d_finalized_rows: 9,
      merged: 11,
    }
    const qualityLead = {
      ...lead,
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
    const html = render(payload({ workers: [qualityWorker], leads: [qualityLead] }))

    // New worker + lead headers are present.
    assert.match(html, /data-testid="evals-worker-churn-col"/)
    assert.match(html, /data-testid="evals-lead-churn-col"/)
    assert.match(html, /data-testid="evals-lead-defect-escape-col"/)
    assert.match(html, /data-testid="evals-lead-ic-drift-col"/)
    assert.match(html, /data-testid="evals-lead-founder-steers-col"/)

    // Worker churn cell: line churn, fix churn sublabel, and unfinalized coverage badge.
    const workerCell = cellHtml(html, 'evals-worker-churn')
    assert.match(workerCell, /11\.4%/)
    assert.match(workerCell, /fix 1\.9%/)
    assert.match(workerCell, /9\/11 finalized/)
    assert.match(workerCell, /title="7d line churn 11\.4% · fix churn 1\.9% · 9\/11 rows finalized"/)

    // Lead churn cell + compact quality metrics.
    const leadChurn = cellHtml(html, 'evals-lead-churn')
    assert.match(leadChurn, /12\.8%/)
    assert.match(leadChurn, /8\/10 finalized/)
    assert.match(leadChurn, /title="7d line churn 12\.8% · fix churn 2\.1% · 8\/10 rows finalized"/)
    assert.equal(cellText(html, 'evals-lead-defect-escape'), '8.0%')
    assert.match(
      cellHtml(html, 'evals-lead-defect-escape'),
      /title="Defect escape 8\.0% · lead HOLD 3 \(20\.0%\) · companion HOLD 1 \(10\.0%\) · escaped 2\/6"/,
    )
    assert.equal(cellText(html, 'evals-lead-ic-drift'), '6.0%')
    assert.match(
      cellHtml(html, 'evals-lead-ic-drift'),
      /title="IC drift 6\.0% of lead calls/,
    )
    assert.equal(cellText(html, 'evals-lead-founder-steers'), '1.3')
    assert.match(
      cellHtml(html, 'evals-lead-founder-steers'),
      /title="Founder steers 1\.3 per 10 merged beads · steered 3\/10 · kickoffs excluded \(1\)"/,
    )
  })

  it('renders dashes for legacy quality rows without fabricating 0% or 0.0 values', () => {
    const html = render(payload())
    assert.equal(cellText(html, 'evals-worker-churn'), '—')
    assert.equal(cellText(html, 'evals-lead-churn'), '—')
    assert.equal(cellText(html, 'evals-lead-defect-escape'), '—')
    assert.equal(cellText(html, 'evals-lead-ic-drift'), '—')
    assert.equal(cellText(html, 'evals-lead-founder-steers'), '—')
    for (const id of [
      'evals-worker-churn',
      'evals-lead-churn',
      'evals-lead-defect-escape',
      'evals-lead-ic-drift',
      'evals-lead-founder-steers',
    ]) {
      const cell = cellHtml(html, id)
      assert.doesNotMatch(cell, />\s*0(?:\.0)?%?\s*</, `${id} coerced null into zero`)
      assert.doesNotMatch(cell, /finalized/, `${id} claimed finalized coverage without data`)
    }
  })
})


describe('FleetEvalsView policy economics and provenance', () => {
  it('renders the three derived policy metrics and effective policy revision/arm', () => {
    const html = render(
      payload({
        policy: {
          source_revision: 'policy-rev-12',
          experimental_arm: 'treatment-b',
          source: 'config',
          available: true,
        },
        policy_economics: {
          cost_per_accepted_outcome: 1.25,
          accepted_outcomes_per_worker_hour: 2.5,
          total_requests_per_outcome: 4.5,
          inputs: {
            accepted_outcomes: 11,
            total_cost_usd: 13.75,
            worker_cost_usd: 10,
            total_requests: 49.5,
            worker_hours: 4.4,
            unfinalized: false,
            lead_attribution_ambiguous: false,
          },
          blocked_reason: null,
        },
      }),
    )
    assert.match(html, /data-testid="evals-policy-economics"/)
    assert.match(html, /data-testid="evals-cost-per-outcome"[^>]*>[\s\S]*?\$1\.25/)
    assert.match(html, /data-testid="evals-outcomes-per-worker-hour"[^>]*>[\s\S]*?2\.50\/h/)
    assert.match(html, /data-testid="evals-requests-per-outcome"[^>]*>[\s\S]*?4\.50 req/)
    assert.match(html, /data-testid="evals-policy-revision"[^>]*>[\s\S]*?policy-rev-12/)
    assert.match(html, /data-testid="evals-policy-arm"[^>]*>[\s\S]*?treatment-b/)
    assert.match(html, /data-testid="evals-policy-source"[^>]*>[\s\S]*?config/)
    assert.doesNotMatch(html, /data-testid="evals-policy-economics-note"/)
  })

  it('keeps honest em-dash fallbacks for missing or ambiguous policy economics', () => {
    const html = render(
      payload({
        policy: { source_revision: null, experimental_arm: null, source: 'unknown', available: false },
        policy_economics: {
          cost_per_accepted_outcome: null,
          accepted_outcomes_per_worker_hour: null,
          total_requests_per_outcome: null,
          inputs: {
            accepted_outcomes: null,
            total_cost_usd: null,
            worker_cost_usd: null,
            total_requests: null,
            worker_hours: null,
            unfinalized: false,
            lead_attribution_ambiguous: true,
          },
          blocked_reason: 'lead_attribution_ambiguous',
        },
      }),
    )
    const block = (id: string) => {
      const m = new RegExp(`data-testid="${id}"[^>]*>([\\s\\S]*?)</div>`).exec(html)
      assert.ok(m, `${id} should render`)
      return m[1]
    }
    for (const id of ['evals-cost-per-outcome', 'evals-outcomes-per-worker-hour', 'evals-requests-per-outcome']) {
      assert.match(block(id), /—/, `${id} renders a dash instead of 0`)
      assert.doesNotMatch(block(id), />\s*0(\.0+)?\s*</, `${id} never fabricates 0`)
    }
    assert.match(html, /data-testid="evals-policy-revision"[^>]*>[\s\S]*?—/)
    assert.match(html, /data-testid="evals-policy-arm"[^>]*>[\s\S]*?—/)
    assert.match(html, /data-testid="evals-policy-source"[^>]*>[\s\S]*?unknown/)
    assert.match(html, /data-testid="evals-policy-economics-note"[\s\S]*?Lead attribution is ambiguous/)
  })
})
