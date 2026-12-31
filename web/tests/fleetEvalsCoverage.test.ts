import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import {
  coverageReasonText,
  coverageStatusLabel,
  coverageStatusTone,
  evalsCoverageStatus,
  formatCoverageDimensionValue,
  formatCoverageLabel,
  orderedCoverageDimensionNames,
  policyBlockedReasonText,
  sanitizeCoverageSource,
} from '../src/views/fleetEvalsModel.ts'
import { loadTsx } from './helpers/loadTsx.ts'

const { FleetEvalsView } = (await loadTsx('src/views/FleetEvalsView.tsx')) as Record<
  string,
  (props: never) => unknown
>

const dimension = (overrides: Record<string, unknown> = {}) => ({
  status: 'unknown',
  reason: 'quality_evidence_unknown',
  window: '7d',
  source: 'summary',
  coverage: { known: 0, partial: 0, unknown: 578, total: 578, label: '578/578 unknown' },
  value: null,
  proxy: false,
  verified: false,
  detail: 'Synthetic coverage detail.',
  ...overrides,
})

function payload(coverageStatus: Record<string, unknown> | null, overrides: Record<string, unknown> = {}) {
  return {
    window: '7d',
    generated_at: '2030-06-15T16:00:00Z',
    cached: false,
    sources: {
      ledger: { configured: true, path: 'ledger.jsonl', row_count: 12, total_rows: 12 },
      summary: { configured: true, used: true, path: 'summary.json', schema_version: 2, generated_at: null, fallback_reason: null },
      routing: { configured: true, path: 'routing', files_scanned: 2 },
    },
    summary: {
      active_models: 1,
      worker_models: 1,
      lead_models: 0,
      total_calls: 25,
      total_errors: 0,
      error_rate: 0,
      total_beads: 578,
      merged_beads: 200,
      worker_first_pass_pct: null,
      substantial_first_pass_pct: null,
      median_ttft_ms: null,
      median_decode_tps: null,
      canary_status: 'NONE',
      total_cost_usd: 0,
      first_pass_pending: 0,
    },
    workers: [],
    leads: [],
    telemetry: { overall: [], by_role: [] },
    coverage_banners: [],
    weekly_report: null,
    founder_questions: [],
    founder_questions_cap: 5,
    founder_questions_deferred_count: 0,
    behavioral_findings: null,
    pairing: null,
    coverage: null,
    projection_warnings: [],
    ...(coverageStatus ? { coverage_status: coverageStatus } : {}),
    ...overrides,
  }
}

function render(data: Record<string, unknown>): string {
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

function blockText(html: string, testId: string): string {
  const marker = `data-testid="${testId}"`
  const start = html.indexOf(marker)
  assert.ok(start >= 0, `missing ${testId}`)
  const afterMarker = html.slice(start + marker.length)
  const tagEnd = afterMarker.indexOf('>')
  const rest = tagEnd >= 0 ? afterMarker.slice(tagEnd + 1) : afterMarker
  let end = rest.length
  if (testId.startsWith('evals-coverage-dimension-')) {
    const name = testId.slice('evals-coverage-dimension-'.length)
    const nextDim = new RegExp(`data-testid="evals-coverage-dimension-(?!${name}-)`).exec(rest)
    if (nextDim) end = nextDim.index
  } else {
    const next = /data-testid="evals-/.exec(rest)
    if (next) end = next.index
  }
  return rest.slice(0, end).replace(/<[^>]+>/g, ' ').replace(/\\s+/g, ' ').trim()
}

describe('Fleet Model Evals coverage helpers', () => {
  it('maps statuses, labels, and independent reasons without coercing unknown to zero', () => {
    assert.equal(coverageStatusTone('known'), 'live')
    assert.equal(coverageStatusTone('verified_zero'), 'live')
    assert.equal(coverageStatusTone('partial'), 'attn')
    assert.equal(coverageStatusTone('proxy'), 'attn')
    assert.equal(coverageStatusTone('stale_schema'), 'risk')
    assert.equal(coverageStatusTone('invalid'), 'risk')
    assert.equal(coverageStatusTone('unknown'), 'muted')
    assert.equal(coverageStatusLabel('verified_zero'), 'Verified zero')
    assert.equal(coverageStatusLabel('stale_schema'), 'Stale schema')
    assert.equal(coverageStatusLabel('missing'), 'Missing')
    assert.match(coverageReasonText('missing_price'), /Price evidence is missing/)
    assert.match(coverageReasonText('implausible_worker_hours'), /implausible/)
    assert.match(coverageReasonText('unsupported_schema'), /unsupported schema/)
    assert.match(coverageReasonText('lead_attribution_ambiguous'), /ambiguous/)
    assert.match(coverageReasonText('worker_hours_bounded'), /bounded/)
    assert.match(coverageReasonText('slot_hours_invalid_coverage'), /invalid/i)
    assert.match(coverageReasonText('pricing_partial'), /part of this window/)
    assert.match(policyBlockedReasonText('accepted_outcomes_proxy'), /proxy/)
    assert.match(policyBlockedReasonText('stale_schema'), /stale/)
    assert.match(policyBlockedReasonText('missing_price'), /Price evidence is missing/)
    assert.match(policyBlockedReasonText('implausible_worker_hours'), /implausible/)
    assert.match(policyBlockedReasonText('pricing_partial'), /part of this window/)
    assert.match(policyBlockedReasonText('worker_hours_bounded'), /bounded/)
    assert.match(policyBlockedReasonText('slot_hours_invalid_coverage'), /invalid/i)
    assert.equal(sanitizeCoverageSource('/fixtures/worker/.cache/magpie/pricing.json'), 'none')
    assert.equal(sanitizeCoverageSource('summary'), 'summary')
    assert.equal(sanitizeCoverageSource('throughput'), 'throughput')
    assert.equal(sanitizeCoverageSource(null), null)
    assert.equal(
      formatCoverageDimensionValue('lead_attribution', dimension({ value: 'clean_100' }) as never),
      'Clean (100%)',
    )
    assert.equal(evalsCoverageStatus(payload(null) as never), null)
    assert.equal(formatCoverageLabel(null), 'coverage unknown')
    assert.equal(
      formatCoverageLabel({ known: 0, partial: 0, unknown: 578, total: 578, label: '' }),
      '578/578 unknown',
    )
    assert.equal(
      formatCoverageLabel({ known: 2, partial: 1, unknown: 1, total: 4, label: '' }),
      '2/4 known · 1/4 partial · 1/4 unknown',
    )
    assert.equal(
      formatCoverageDimensionValue('worker_hours', dimension({
        status: 'proxy',
        proxy: true,
        proxy_value: 2.0,
        value: null,
      }) as never),
      'proxy: 2.0h',
    )
    assert.equal(
      formatCoverageDimensionValue('pricing', dimension({ status: 'verified_zero', value: 0 }) as never),
      '$0.00',
    )
    assert.equal(
      orderedCoverageDimensionNames({
        acceptance: dimension() as never,
        pricing: dimension() as never,
        quality: dimension() as never,
      }).join(','),
      'quality,pricing,acceptance',
    )
  })
})

describe('FleetEvalsView evidence coverage states', () => {
  it('renders 578/578 unknown with independent reasons, window, and responsive layout', () => {
    const html = render(payload({
      schema: 'fleet-evals-coverage-status/v1',
      window: '7d',
      generated_at: '2030-06-15T16:00:00Z',
      status: 'unknown',
      reason: 'evidence_unknown',
      coverage: { known: 0, partial: 0, unknown: 578, total: 578, label: '578/578 unknown' },
      dimensions: {
        quality: dimension(),
        worker_hours: dimension({ reason: 'missing_worker_hours' }),
        pricing: dimension({
          status: 'missing',
          reason: 'missing_price',
          source: null,
          coverage: { known: 0, partial: 0, unknown: 1, total: 1, label: '1/1 unknown' },
        }),
        lead_attribution: dimension({ reason: 'lead_attribution_unknown' }),
        acceptance: dimension({ reason: 'missing_accepted_outcomes' }),
      },
    }))
    assert.match(html, /data-testid="evals-coverage-status"/)
    assert.match(html, /Evidence Coverage/)
    assert.match(html, /data-testid="evals-coverage-status-badge"[^>]*>[\s\S]*?Unknown/)
    assert.match(html, /data-testid="evals-coverage-status-window"[^>]*>[\s\S]*?7d/)
    assert.match(html, /data-testid="evals-coverage-status-summary"[\s\S]*?578\/578 unknown/)
    assert.match(html, /grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-5/)
    for (const name of ['quality', 'worker_hours', 'pricing', 'lead_attribution', 'acceptance']) {
      assert.match(html, new RegExp(`data-testid="evals-coverage-dimension-${name}"`))
      assert.match(html, new RegExp(`data-testid="evals-coverage-dimension-${name}-reason"`))
    }
    assert.match(blockText(html, 'evals-coverage-dimension-pricing'), /Price evidence is missing/)
    assert.match(blockText(html, 'evals-coverage-dimension-pricing'), /1\/1 unknown/)
    assert.match(blockText(html, 'evals-coverage-dimension-acceptance'), /Accepted outcomes are unknown/)
    assert.doesNotMatch(blockText(html, 'evals-coverage-dimension-acceptance'), />\s*0\s*</)
    assert.match(html, /data-testid="evals-cost-per-outcome"[\s\S]*?—/)
    assert.match(html, /data-testid="evals-outcomes-per-worker-hour"[\s\S]*?—/)
    assert.match(html, /data-testid="evals-requests-per-outcome"[\s\S]*?—/)
  })

  it('renders partial and verified-zero dimensions independently', () => {
    const html = render(payload({
      schema: 'fleet-evals-coverage-status/v1',
      window: '7d',
      generated_at: '2030-06-15T16:00:00Z',
      status: 'partial',
      reason: 'partial',
      coverage: { known: 4, partial: 0, unknown: 0, total: 4, label: '4/4 known' },
      dimensions: {
        quality: dimension({
          status: 'partial',
          reason: 'quality_evidence_partial',
          coverage: { known: 2, partial: 1, unknown: 1, total: 4, label: '2/4 known · 1/4 partial · 1/4 unknown' },
          value: { churn_7d_pct: 12.5 },
        }),
        worker_hours: dimension({
          status: 'verified_zero',
          reason: 'worker_hours_verified_zero',
          coverage: { known: 4, partial: 0, unknown: 0, total: 4, label: '4/4 verified zero' },
          value: 0,
          verified: true,
        }),
        pricing: dimension({
          status: 'known',
          reason: 'pricing_known',
          coverage: { known: 4, partial: 0, unknown: 0, total: 4, label: '4/4 known' },
          value: 12.5,
          verified: true,
        }),
        lead_attribution: dimension({
          status: 'known',
          reason: 'lead_attribution_clean',
          coverage: { known: 4, partial: 0, unknown: 0, total: 4, label: '4/4 known' },
          value: 'clean_100',
          verified: true,
        }),
        acceptance: dimension({
          status: 'verified_zero',
          reason: 'accepted_outcomes_verified_zero',
          coverage: { known: 4, partial: 0, unknown: 0, total: 4, label: '4/4 verified zero' },
          value: 0,
          verified: true,
        }),
      },
    }, {
      policy_economics: {
        cost_per_accepted_outcome: null,
        accepted_outcomes_per_worker_hour: null,
        total_requests_per_outcome: null,
        inputs: {
          accepted_outcomes: 0,
          total_cost_usd: 12.5,
          worker_cost_usd: null,
          total_requests: null,
          worker_hours: 0,
          unfinalized: false,
          lead_attribution_ambiguous: false,
        },
        proxy_inputs: { accepted_outcomes: null, worker_hours: null },
        blocked_reason: 'no_accepted_outcomes',
        blocked_reasons: {
          cost_per_accepted_outcome: 'no_accepted_outcomes',
          accepted_outcomes_per_worker_hour: 'no_accepted_outcomes',
          total_requests_per_outcome: 'no_accepted_outcomes',
        },
        verified: { accepted_outcomes: true, worker_hours: true, pricing: true },
      },
    }))
    assert.match(blockText(html, 'evals-coverage-dimension-quality'), /Partial/)
    assert.match(blockText(html, 'evals-coverage-dimension-quality'), /2\/4 known · 1\/4 partial · 1\/4 unknown/)
    assert.match(blockText(html, 'evals-coverage-dimension-worker_hours'), /Verified zero/)
    assert.match(blockText(html, 'evals-coverage-dimension-worker_hours'), /4\/4 verified zero/)
    assert.match(blockText(html, 'evals-coverage-dimension-worker_hours'), /0\.0h/)
    assert.match(blockText(html, 'evals-coverage-dimension-acceptance'), /Verified zero/)
    assert.match(blockText(html, 'evals-coverage-dimension-acceptance'), /4\/4 verified zero/)
    assert.match(blockText(html, 'evals-coverage-dimension-pricing'), /Known/)
    assert.match(blockText(html, 'evals-coverage-dimension-pricing'), /\$12\.50/)
    assert.match(blockText(html, 'evals-coverage-dimension-lead_attribution'), /Clean \(100%\)/)
    assert.doesNotMatch(blockText(html, 'evals-coverage-dimension-lead_attribution'), /clean_100/)
  })

  it('renders stale schema, missing price, and implausible worker-hours failures without fake zeros', () => {
    const html = render(payload({
      schema: 'fleet-evals-coverage-status/v1',
      window: '7d',
      generated_at: '2030-06-15T16:00:00Z',
      status: 'partial',
      reason: 'stale_schema',
      coverage: { known: 0, partial: 0, unknown: 2, total: 2, label: '2/2 unknown' },
      dimensions: {
        quality: dimension({
          status: 'stale_schema',
          reason: 'unsupported_schema',
          coverage: { known: 0, partial: 0, unknown: 2, total: 2, label: '2/2 unknown' },
        }),
        worker_hours: dimension({
          status: 'invalid',
          reason: 'implausible_worker_hours',
          coverage: { known: 2, partial: 0, unknown: 0, total: 2, label: '2/2 known' },
          detail: 'Worker hours exceed plausible window capacity (168h x 1 session(s)).',
        }),
        pricing: dimension({
          status: 'missing',
          reason: 'missing_price',
          coverage: { known: 0, partial: 0, unknown: 1, total: 1, label: '1/1 unknown' },
        }),
        lead_attribution: dimension({
          status: 'ambiguous',
          reason: 'lead_attribution_ambiguous',
          coverage: { known: 0, partial: 2, unknown: 0, total: 2, label: '0/2 known · 2/2 partial · 0/2 unknown' },
        }),
        acceptance: dimension({
          status: 'proxy',
          reason: 'merged_outcomes_proxy',
          coverage: { known: 0, partial: 0, unknown: 2, total: 2, label: '2/2 unknown' },
          proxy: true,
          proxy_value: 2,
        }),
      },
    }, {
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
        proxy_inputs: { accepted_outcomes: 2, worker_hours: 2.0 },
        blocked_reason: 'lead_attribution_ambiguous',
        blocked_reasons: {
          cost_per_accepted_outcome: 'lead_attribution_ambiguous',
          accepted_outcomes_per_worker_hour: 'lead_attribution_ambiguous',
          total_requests_per_outcome: 'lead_attribution_ambiguous',
        },
        verified: { accepted_outcomes: false, worker_hours: false, pricing: false },
      },
    }))
    assert.match(blockText(html, 'evals-coverage-dimension-quality'), /Stale schema/)
    assert.match(blockText(html, 'evals-coverage-dimension-quality'), /unsupported schema/i)
    assert.match(html, /data-testid="evals-coverage-dimension-quality-reason"[^>]*title="unsupported_schema"/)
    assert.doesNotMatch(blockText(html, 'evals-coverage-dimension-quality'), /unsupported_schema/)
    assert.match(blockText(html, 'evals-coverage-dimension-worker_hours'), /Invalid/)
    assert.match(blockText(html, 'evals-coverage-dimension-worker_hours'), /implausible/i)
    assert.match(html, /data-testid="evals-coverage-dimension-worker_hours-reason"[^>]*title="implausible_worker_hours"/)
    assert.doesNotMatch(blockText(html, 'evals-coverage-dimension-worker_hours'), /implausible_worker_hours/)
    assert.match(blockText(html, 'evals-coverage-dimension-pricing'), /Missing/)
    assert.match(html, /data-testid="evals-coverage-dimension-pricing-reason"[^>]*title="missing_price"/)
    assert.doesNotMatch(blockText(html, 'evals-coverage-dimension-pricing'), /missing_price/)
    assert.match(blockText(html, 'evals-coverage-dimension-lead_attribution'), /Ambiguous/)
    assert.match(html, /data-testid="evals-coverage-dimension-lead_attribution-reason"[^>]*title="lead_attribution_ambiguous"/)
    assert.doesNotMatch(blockText(html, 'evals-coverage-dimension-lead_attribution'), /lead_attribution_ambiguous/)
    assert.match(blockText(html, 'evals-coverage-dimension-acceptance'), /Proxy/)
    assert.match(blockText(html, 'evals-coverage-dimension-acceptance'), /proxy: 2/)
    assert.match(blockText(html, 'evals-coverage-dimension-acceptance'), /Proxy only — not verified productivity evidence/)
    assert.doesNotMatch(blockText(html, 'evals-coverage-dimension-quality'), />\s*0\s*</)
    assert.doesNotMatch(blockText(html, 'evals-coverage-dimension-worker_hours'), />\s*0(\.0)?h?\s*</)
    assert.match(blockText(html, 'evals-cost-per-outcome'), /—/)
    assert.match(blockText(html, 'evals-outcomes-per-worker-hour'), /—/)
    assert.match(blockText(html, 'evals-requests-per-outcome'), /—/)
  })

  it('sanitizes coverage sources and renders bounded worker-hours reasons without a verified rate', () => {
    const html = render(payload({
      schema: 'fleet-evals-coverage-status/v1',
      window: '7d',
      generated_at: '2030-06-15T16:00:00Z',
      status: 'partial',
      reason: 'evidence_partial',
      coverage: { known: 4, partial: 4, unknown: 0, total: 8, label: '4/8 known · 4/8 partial · 0/8 unknown' },
      dimensions: {
        quality: dimension({
          status: 'known',
          reason: 'quality_evidence_known',
          source: 'ledger',
          coverage: { known: 4, partial: 0, unknown: 0, total: 4, label: '4/4 known' },
          value: { churn_7d_pct: 12.5 },
          verified: true,
        }),
        worker_hours: dimension({
          status: 'partial',
          reason: 'worker_hours_bounded',
          source: 'throughput',
          coverage: { known: 0, partial: 4, unknown: 0, total: 4, label: '0/4 known · 4/4 partial · 0/4 unknown' },
          value: 4,
          detail: 'Worker-slot hours are bounded: lower bound 4h, observed 6h, upper bound 9h.',
        }),
        pricing: dimension({
          status: 'known',
          reason: 'pricing_known',
          source: '/fixtures/worker/.cache/magpie/pricing-catalog.json',
          coverage: { known: 4, partial: 0, unknown: 0, total: 4, label: '4/4 known' },
          value: 12.5,
          verified: true,
        }),
        lead_attribution: dimension({
          status: 'known',
          reason: 'lead_attribution_clean',
          value: 'clean_100',
          coverage: { known: 4, partial: 0, unknown: 0, total: 4, label: '4/4 known' },
          verified: true,
        }),
        acceptance: dimension({
          status: 'known',
          reason: 'accepted_outcomes_known',
          value: 12,
          coverage: { known: 4, partial: 0, unknown: 0, total: 4, label: '4/4 known' },
          verified: true,
        }),
      },
    }, {
      policy_economics: {
        cost_per_accepted_outcome: 2.5,
        accepted_outcomes_per_worker_hour: null,
        total_requests_per_outcome: 4.25,
        inputs: {
          accepted_outcomes: 12,
          total_cost_usd: 30,
          worker_cost_usd: null,
          total_requests: 51,
          worker_hours: null,
          unfinalized: false,
          lead_attribution_ambiguous: false,
        },
        proxy_inputs: { accepted_outcomes: null, worker_hours: null },
        blocked_reason: 'worker_hours_bounded',
        blocked_reasons: {
          cost_per_accepted_outcome: null,
          accepted_outcomes_per_worker_hour: 'worker_hours_bounded',
          total_requests_per_outcome: null,
        },
        verified: { accepted_outcomes: true, worker_hours: false, pricing: true },
      },
    }))
    assert.doesNotMatch(html, /\/fixtures\/worker/)
    assert.doesNotMatch(html, /pricing-catalog/)
    assert.match(blockText(html, 'evals-coverage-dimension-pricing'), /Source\s+none/)
    assert.match(blockText(html, 'evals-coverage-dimension-worker_hours'), /bounded rather than exact/)
    assert.match(html, /data-testid="evals-coverage-dimension-worker_hours-reason"[^>]*title="worker_hours_bounded"/)
    assert.match(blockText(html, 'evals-coverage-dimension-lead_attribution'), /Clean \(100%\)/)
    assert.match(blockText(html, 'evals-outcomes-per-worker-hour'), /—/)
    assert.equal((html.match(/Worker hours are bounded, not exact; the rate metric stays —\./g) || []).length, 1)
    assert.doesNotMatch(html, /evals-cost-per-outcome-reason/)
    assert.doesNotMatch(html, /evals-outcomes-per-worker-hour-reason/)
    assert.doesNotMatch(html, /evals-requests-per-outcome-reason/)
  })

  it('deduplicates policy economics blocked reasons in a single note', () => {
    const html = render(payload(null, {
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
          lead_attribution_ambiguous: false,
        },
        proxy_inputs: { accepted_outcomes: null, worker_hours: null },
        blocked_reason: 'missing_accepted_outcomes',
        blocked_reasons: {
          cost_per_accepted_outcome: 'missing_accepted_outcomes',
          accepted_outcomes_per_worker_hour: 'missing_accepted_outcomes',
          total_requests_per_outcome: 'missing_requests',
        },
        verified: { accepted_outcomes: false, worker_hours: false, pricing: false },
      },
    }))
    const note = blockText(html, 'evals-policy-economics-note')
    assert.equal((note.match(/Accepted outcomes are unknown for this window; metrics stay —\./g) || []).length, 1)
    assert.equal((note.match(/Request counts are unknown; the requests metric stays —\./g) || []).length, 1)
    assert.doesNotMatch(html, /evals-cost-per-outcome-reason/)
    assert.doesNotMatch(html, /evals-outcomes-per-worker-hour-reason/)
    assert.doesNotMatch(html, /evals-requests-per-outcome-reason/)
  })
})
