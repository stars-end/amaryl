/**
 * Visual + layout gate for Fleet -> Model Evals against the synthetic fixture
 * backend (e2e/fixture-server.mjs). Made-up providers, models, repos and paths only.
 *
 *   node e2e/evals.e2e.mjs     (env: FIXTURE_URL, EVALS_SHOTS_DIR)
 *
 * For each viewport (3440x1440, 1440x900, 390x844) and every state:
 *   (a) absent optional projection sections -> nothing rendered for them: no
 *       placeholder cards, no "not yet produced" text, no amber banner; active
 *       behavioral_findings + coverage stay present;
 *   (b) genuine error -> the amber coverage banner stays visible and no
 *       placeholder cards render;
 *   (c) stale active section -> the stale warning stays visible and no
 *       placeholder cards render;
 *   (d) active behavioral_findings/coverage absent -> missing-section warnings
 *       surface for both active sections while optional placeholders stay hidden.
 * Asserts zero horizontal overflow at every size/state, and writes PNGs to
 * EVALS_SHOTS_DIR for lead review (CI artifact, never committed).
 */
import { chromium } from 'playwright'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const BASE = process.env.FIXTURE_URL || 'http://127.0.0.1:8799'
const SHOTS = process.env.EVALS_SHOTS_DIR || ''
if (SHOTS) mkdirSync(SHOTS, { recursive: true })

const failures = []
const fail = (msg) => {
  failures.push(msg)
  console.error(`FAIL ${msg}`)
}
const log = (msg) => console.log(`  ok ${msg}`)

const VIEWPORTS = [
  { width: 3440, height: 1440, tag: '3440x1440' },
  { width: 1440, height: 900, tag: '1440x900' },
  { width: 390, height: 844, tag: '390x844' },
]

const OPTIONAL_MISSING = ['weekly_report', 'founder_questions', 'pairing', 'lead_overhead', 'clobber_events']
const QUALITY_KEYS = [
  'churn_3d_pct',
  'churn_3d_fix_pct',
  'churn_7d_pct',
  'churn_7d_fix_pct',
  'churn_3d_finalized_rows',
  'churn_7d_finalized_rows',
  'lead_defect_escape_rate',
  'ic_drift_call_ratio',
  'founder_steering_per_10_beads',
  'lead_hold_catches_total',
  'companion_hold_catches_total',
  'lead_review_verdicts_total',
  'companion_review_verdicts_total',
  'lead_hold_rate',
  'companion_hold_rate',
  'escaped_beads',
  'total_defect_beads',
  'merged_beads',
  'steered_beads',
  'founder_steering_count',
  'founder_kickoff_count',
  'founder_steering_unknown_merged',
  'post_merge_escape_unknown',
]
const stripQuality = (row) => {
  const copy = { ...row }
  for (const key of QUALITY_KEYS) delete copy[key]
  if (Array.isArray(copy.by_repo)) copy.by_repo = copy.by_repo.map(stripQuality)
  return copy
}

const browser = await chromium.launch()
const errors = []

const base = await (await fetch(`${BASE}/api/evals?window=7d`)).json()
if (!base.behavioral_findings || !base.coverage) {
  fail('fixture must provide active behavioral_findings and coverage sections')
}
// Simulate an older producer that still emits placeholder missing_section banners
// for optional sections: the view must ignore them rather than render placeholder chrome.
const missingBanners = OPTIONAL_MISSING.map((source) => ({
  source,
  reason: 'missing_section',
  detail: `Projection section '${source}' not provided by the producer.`,
}))
// Clean fixture: active behavioral_findings + coverage stay present; only the five
// optional projection sections are absent.
const unproducedPayload = {
  ...base,
  weekly_report: null,
  founder_questions: [],
  founder_questions_cap: 5,
  founder_questions_deferred_count: 0,
  pairing: null,
  lead_overhead: null,
  clobber_events: null,
  coverage_banners: missingBanners,
}
const genuinePayload = {
  ...unproducedPayload,
  coverage_banners: [
    { source: 'ledger', reason: 'not_configured', detail: 'No eval ledger file found.' },
    ...missingBanners,
  ],
}
const stalePayload = {
  ...unproducedPayload,
  coverage_banners: [
    { source: 'summary', reason: 'stale', detail: 'summary.json not used (stale); falling back to the raw ledger.' },
    ...missingBanners,
  ],
}
const activeMissingPayload = {
  ...unproducedPayload,
  behavioral_findings: null,
  coverage: null,
  coverage_banners: [
    ...missingBanners,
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
}
const legacyPayload = {
  ...unproducedPayload,
  quality: null,
  workers: unproducedPayload.workers.map((worker, index) => {
    const copy = stripQuality(worker)
    if (index === 1) {
      // Partial producer: explicitly null quality fields must render dashes, never 0.
      for (const key of QUALITY_KEYS) copy[key] = null
    }
    return copy
  }),
  leads: unproducedPayload.leads.map(stripQuality),
}
const policyAmbiguousPayload = {
  ...unproducedPayload,
  policy: { source_revision: null, experimental_arm: null, source: 'unknown', available: false },
  policy_economics: {
    cost_per_accepted_outcome: null,
    accepted_outcomes_per_worker_hour: null,
    total_requests_per_outcome: null,
    inputs: {
      accepted_outcomes: 25,
      total_cost_usd: 62.5,
      worker_cost_usd: 40.0,
      total_requests: 106,
      worker_hours: 16.6667,
      unfinalized: false,
      lead_attribution_ambiguous: true,
    },
    blocked_reason: 'lead_attribution_ambiguous',
  },
}
const policyMissingPayload = {
  ...unproducedPayload,
  policy: null,
  policy_economics: null,
}
const cov578 = { known: 0, partial: 0, unknown: 578, total: 578, label: '578/578 unknown' }
const cov44 = { known: 4, partial: 0, unknown: 0, total: 4, label: '4/4 known' }
const coverageDimension = (overrides = {}) => ({
  status: 'unknown',
  reason: 'quality_evidence_unknown',
  window: '7d',
  source: 'ledger',
  coverage: cov578,
  value: null,
  proxy: false,
  verified: false,
  ...overrides,
})

const coverageAllUnknownPayload = {
  ...unproducedPayload,
  coverage_status: {
    schema: 'fleet-evals-coverage-status/v1',
    window: '7d',
    generated_at: '2030-06-15T16:00:00Z',
    status: 'unknown',
    reason: 'evidence_unknown',
    coverage: cov578,
    dimensions: {
      quality: coverageDimension({ reason: 'quality_evidence_unknown' }),
      worker_hours: coverageDimension({ reason: 'missing_worker_hours' }),
      pricing: coverageDimension({ reason: 'missing_price', source: 'routing' }),
      lead_attribution: coverageDimension({ reason: 'lead_attribution_unknown' }),
      acceptance: coverageDimension({ reason: 'missing_accepted_outcomes' }),
    },
  },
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
}

const coveragePartialPayload = {
  ...unproducedPayload,
  coverage_status: {
    schema: 'fleet-evals-coverage-status/v1',
    window: '7d',
    generated_at: '2030-06-15T16:00:00Z',
    status: 'partial',
    reason: 'evidence_partial',
    coverage: { known: 4, partial: 1, unknown: 0, total: 5, label: '4/5 known · 1/5 partial · 0/5 unknown' },
    dimensions: {
      quality: coverageDimension({
        status: 'partial',
        reason: 'quality_evidence_partial',
        coverage: { known: 2, partial: 1, unknown: 1, total: 4, label: '2/4 known · 1/4 partial · 1/4 unknown' },
        value: { churn_7d_pct: 12.5 },
      }),
      worker_hours: coverageDimension({
        status: 'verified_zero',
        reason: 'worker_hours_verified_zero',
        source: 'summary',
        coverage: { known: 4, partial: 0, unknown: 0, total: 4, label: '4/4 verified zero' },
        value: 0,
        verified: true,
      }),
      pricing: coverageDimension({
        status: 'known',
        reason: 'pricing_known',
        source: 'routing',
        coverage: cov44,
        value: 12.5,
        verified: true,
      }),
      lead_attribution: coverageDimension({
        status: 'known',
        reason: 'lead_attribution_clean',
        coverage: cov44,
        value: 'clean_100',
        verified: true,
      }),
      acceptance: coverageDimension({
        status: 'known',
        reason: 'accepted_outcomes_known',
        coverage: cov44,
        value: 12,
        verified: true,
      }),
    },
  },
  policy_economics: {
    cost_per_accepted_outcome: 1.0417,
    accepted_outcomes_per_worker_hour: null,
    total_requests_per_outcome: 4.25,
    inputs: {
      accepted_outcomes: 12,
      total_cost_usd: 12.5,
      worker_cost_usd: 40.0,
      total_requests: 51,
      worker_hours: 0,
      unfinalized: false,
      lead_attribution_ambiguous: false,
    },
    proxy_inputs: { accepted_outcomes: null, worker_hours: null },
    blocked_reason: 'no_worker_hours',
    blocked_reasons: {
      cost_per_accepted_outcome: null,
      accepted_outcomes_per_worker_hour: 'no_worker_hours',
      total_requests_per_outcome: null,
    },
    verified: { accepted_outcomes: true, worker_hours: true, pricing: true },
  },
}

const coverageStaleSchemaPayload = {
  ...unproducedPayload,
  coverage_status: {
    schema: 'fleet-evals-coverage-status/v1',
    window: '7d',
    generated_at: '2030-06-15T16:00:00Z',
    status: 'stale_schema',
    reason: 'stale_schema',
    coverage: { known: 0, partial: 0, unknown: 2, total: 2, label: '2/2 unknown' },
    dimensions: Object.fromEntries(
      ['quality', 'worker_hours', 'pricing', 'lead_attribution', 'acceptance'].map((name) => [
        name,
        coverageDimension({
          status: 'stale_schema',
          reason: 'stale_schema',
          source: 'summary',
          coverage: { known: 0, partial: 0, unknown: 2, total: 2, label: '2/2 unknown' },
        }),
      ]),
    ),
  },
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
    blocked_reason: 'stale_schema',
    blocked_reasons: {
      cost_per_accepted_outcome: 'stale_schema',
      accepted_outcomes_per_worker_hour: 'stale_schema',
      total_requests_per_outcome: 'stale_schema',
    },
    verified: { accepted_outcomes: false, worker_hours: false, pricing: false },
  },
}

const coverageMissingPricePayload = {
  ...unproducedPayload,
  coverage_status: {
    schema: 'fleet-evals-coverage-status/v1',
    window: '7d',
    generated_at: '2030-06-15T16:00:00Z',
    status: 'partial',
    reason: 'evidence_partial',
    coverage: { known: 4, partial: 0, unknown: 1, total: 5, label: '4/5 known · 0/5 partial · 1/5 unknown' },
    dimensions: {
      quality: coverageDimension({
        status: 'known',
        reason: 'quality_evidence_known',
        coverage: cov44,
        value: { churn_7d_pct: 12.5 },
        verified: true,
      }),
      worker_hours: coverageDimension({
        status: 'known',
        reason: 'worker_hours_known',
        source: 'summary',
        coverage: cov44,
        value: 40,
        verified: true,
      }),
      pricing: coverageDimension({
        status: 'missing',
        reason: 'missing_price',
        source: 'routing',
        coverage: { known: 0, partial: 0, unknown: 1, total: 1, label: '1/1 unknown' },
      }),
      lead_attribution: coverageDimension({
        status: 'known',
        reason: 'lead_attribution_clean',
        coverage: cov44,
        value: 'clean_100',
        verified: true,
      }),
      acceptance: coverageDimension({
        status: 'known',
        reason: 'accepted_outcomes_known',
        coverage: cov44,
        value: 12,
        verified: true,
      }),
    },
  },
  policy_economics: {
    cost_per_accepted_outcome: null,
    accepted_outcomes_per_worker_hour: 0.3,
    total_requests_per_outcome: 4.25,
    inputs: {
      accepted_outcomes: 12,
      total_cost_usd: null,
      worker_cost_usd: 40.0,
      total_requests: 51,
      worker_hours: 40,
      unfinalized: false,
      lead_attribution_ambiguous: false,
    },
    proxy_inputs: { accepted_outcomes: null, worker_hours: null },
    blocked_reason: 'missing_price',
    blocked_reasons: {
      cost_per_accepted_outcome: 'missing_price',
      accepted_outcomes_per_worker_hour: null,
      total_requests_per_outcome: null,
    },
    verified: { accepted_outcomes: true, worker_hours: true, pricing: false },
  },
}

const coverageImplausibleHoursPayload = {
  ...unproducedPayload,
  coverage_status: {
    schema: 'fleet-evals-coverage-status/v1',
    window: '7d',
    generated_at: '2030-06-15T16:00:00Z',
    status: 'invalid',
    reason: 'invalid',
    coverage: { known: 4, partial: 0, unknown: 1, total: 5, label: '4/5 known · 0/5 partial · 1/5 unknown' },
    dimensions: {
      quality: coverageDimension({
        status: 'known',
        reason: 'quality_evidence_known',
        coverage: cov44,
        value: { churn_7d_pct: 12.5 },
        verified: true,
      }),
      worker_hours: coverageDimension({
        status: 'invalid',
        reason: 'implausible_worker_hours',
        source: 'summary',
        coverage: { known: 2, partial: 0, unknown: 0, total: 2, label: '2/2 known' },
        detail: 'Worker hours exceed plausible window capacity (168h x 1 session(s)).',
      }),
      pricing: coverageDimension({
        status: 'known',
        reason: 'pricing_known',
        source: 'routing',
        coverage: cov44,
        value: 12.5,
        verified: true,
      }),
      lead_attribution: coverageDimension({
        status: 'known',
        reason: 'lead_attribution_clean',
        coverage: cov44,
        value: 'clean_100',
        verified: true,
      }),
      acceptance: coverageDimension({
        status: 'known',
        reason: 'accepted_outcomes_known',
        coverage: cov44,
        value: 12,
        verified: true,
      }),
    },
  },
  policy_economics: {
    cost_per_accepted_outcome: 2.5,
    accepted_outcomes_per_worker_hour: null,
    total_requests_per_outcome: 4.25,
    inputs: {
      accepted_outcomes: 12,
      total_cost_usd: 30,
      worker_cost_usd: 40.0,
      total_requests: 51,
      worker_hours: 400,
      unfinalized: false,
      lead_attribution_ambiguous: false,
    },
    proxy_inputs: { accepted_outcomes: null, worker_hours: 400 },
    blocked_reason: 'implausible_worker_hours',
    blocked_reasons: {
      cost_per_accepted_outcome: null,
      accepted_outcomes_per_worker_hour: 'implausible_worker_hours',
      total_requests_per_outcome: null,
    },
    verified: { accepted_outcomes: true, worker_hours: false, pricing: true },
  },
}

const coverageBoundedHoursPayload = {
  ...unproducedPayload,
  coverage_status: {
    schema: 'fleet-evals-coverage-status/v1',
    window: '7d',
    generated_at: '2030-06-15T16:00:00Z',
    status: 'partial',
    reason: 'evidence_partial',
    coverage: { known: 4, partial: 1, unknown: 0, total: 5, label: '4/5 known · 1/5 partial · 0/5 unknown' },
    dimensions: {
      quality: coverageDimension({
        status: 'known',
        reason: 'quality_evidence_known',
        coverage: cov44,
        value: { churn_7d_pct: 12.5 },
        verified: true,
      }),
      worker_hours: coverageDimension({
        status: 'partial',
        reason: 'worker_hours_bounded',
        source: 'throughput',
        coverage: { known: 0, partial: 4, unknown: 0, total: 4, label: '0/4 known · 4/4 partial · 0/4 unknown' },
        value: 4.0,
        detail: 'Worker-slot hours are bounded: lower bound 4h, observed 6h, upper bound 9h. bounds unresolved; lower bound.',
      }),
      pricing: coverageDimension({
        status: 'known',
        reason: 'pricing_known',
        source: 'routing',
        coverage: cov44,
        value: 12.5,
        verified: true,
      }),
      lead_attribution: coverageDimension({
        status: 'known',
        reason: 'lead_attribution_clean',
        coverage: cov44,
        value: 'clean_100',
        verified: true,
      }),
      acceptance: coverageDimension({
        status: 'known',
        reason: 'accepted_outcomes_known',
        coverage: cov44,
        value: 12,
        verified: true,
      }),
    },
  },
  policy_economics: {
    cost_per_accepted_outcome: 1.0417,
    accepted_outcomes_per_worker_hour: null,
    total_requests_per_outcome: 4.25,
    inputs: {
      accepted_outcomes: 12,
      total_cost_usd: 12.5,
      worker_cost_usd: 40.0,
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
}

const coverageProxyPayload = {
  ...unproducedPayload,
  coverage_status: {
    schema: 'fleet-evals-coverage-status/v1',
    window: '7d',
    generated_at: '2030-06-15T16:00:00Z',
    status: 'proxy',
    reason: 'proxy',
    coverage: cov578,
    dimensions: {
      quality: coverageDimension({ reason: 'quality_evidence_unknown' }),
      worker_hours: coverageDimension({ reason: 'missing_worker_hours' }),
      pricing: coverageDimension({ reason: 'missing_price', source: 'routing' }),
      lead_attribution: coverageDimension({ reason: 'lead_attribution_unknown' }),
      acceptance: coverageDimension({
        status: 'proxy',
        reason: 'merged_outcomes_proxy',
        coverage: cov578,
        proxy: true,
        proxy_value: 25,
      }),
    },
  },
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
    proxy_inputs: { accepted_outcomes: 25, worker_hours: null },
    blocked_reason: 'accepted_outcomes_proxy',
    blocked_reasons: {
      cost_per_accepted_outcome: 'accepted_outcomes_proxy',
      accepted_outcomes_per_worker_hour: 'accepted_outcomes_proxy',
      total_requests_per_outcome: 'accepted_outcomes_proxy',
    },
    verified: { accepted_outcomes: false, worker_hours: false, pricing: false },
  },
}

const COVERAGE_WINDOW = '7d'
const COVERAGE_SCHEMA = 'fleet-evals-coverage-status/v1'
const unknownDims = (reasonByDim, sourceByDim) => {
  const dims = {}
  for (const name of ['quality', 'worker_hours', 'pricing', 'lead_attribution', 'acceptance']) {
    dims[name] = {
      badge: 'Unknown',
      status: 'unknown',
      value: '—',
      coverage: '578/578 unknown',
      source: sourceByDim[name],
      reason: reasonByDim[name].text,
      rawReason: reasonByDim[name].raw,
    }
  }
  return dims
}
const allUnknownReasons = {
  quality: { raw: 'quality_evidence_unknown', text: 'No quality evidence was provided for this window.' },
  worker_hours: { raw: 'missing_worker_hours', text: 'No worker-hours evidence is available for this window.' },
  pricing: { raw: 'missing_price', text: 'Price evidence is missing for this window.' },
  lead_attribution: { raw: 'lead_attribution_unknown', text: 'No lead-attribution evidence is available for this window.' },
  acceptance: { raw: 'missing_accepted_outcomes', text: 'Accepted outcomes are unknown for this window.' },
}
const allUnknownSources = {
  quality: 'ledger',
  worker_hours: 'ledger',
  pricing: 'routing',
  lead_attribution: 'ledger',
  acceptance: 'ledger',
}
const COVERAGE_EXPECTATIONS = {
  'all-unknown': {
    badge: 'Unknown',
    summaryCoverage: '578/578 unknown',
    summaryReason: 'Evidence is unknown for this window.',
    dimensions: unknownDims(allUnknownReasons, allUnknownSources),
    policy: {
      cost: { value: '—', reason: 'Accepted outcomes are unknown for this window; metrics stay —.' },
      perHour: { value: '—', reason: 'Accepted outcomes are unknown for this window; metrics stay —.' },
      requests: { value: '—', reason: 'Request counts are unknown; the requests metric stays —.' },
      note: 'Accepted outcomes are unknown for this window; metrics stay —.',
    },
  },
  'partial-verified-zero': {
    badge: 'Partial',
    summaryCoverage: '4/5 known · 1/5 partial · 0/5 unknown',
    summaryReason: 'Some evidence dimensions are partial, proxy, or unknown.',
    dimensions: {
      quality: {
        badge: 'Partial',
        status: 'partial',
        value: 'reported',
        coverage: '2/4 known · 1/4 partial · 1/4 unknown',
        source: 'ledger',
        reason: 'Quality evidence covers only part of this window.',
        rawReason: 'quality_evidence_partial',
      },
      worker_hours: {
        badge: 'Verified zero',
        status: 'verified_zero',
        value: '0.0h',
        coverage: '4/4 verified zero',
        source: 'summary',
        reason: 'Producer verified zero worker hours for this window.',
        rawReason: 'worker_hours_verified_zero',
      },
      pricing: {
        badge: 'Known',
        status: 'known',
        value: '$12.50',
        coverage: '4/4 known',
        source: 'routing',
        reason: 'Pricing evidence covers this window.',
        rawReason: 'pricing_known',
      },
      lead_attribution: {
        badge: 'Known',
        status: 'known',
        value: 'Clean (100%)',
        coverage: '4/4 known',
        source: 'ledger',
        reason: 'Lead attribution is clean for outcomes in this window.',
        rawReason: 'lead_attribution_clean',
      },
      acceptance: {
        badge: 'Known',
        status: 'known',
        value: '12',
        coverage: '4/4 known',
        source: 'ledger',
        reason: 'Accepted outcomes are verified for this window.',
        rawReason: 'accepted_outcomes_known',
      },
    },
    policy: {
      cost: { value: '$1.04', reason: null },
      perHour: { value: '—', reason: 'No worker hours are available; the rate metric stays —.' },
      requests: { value: '4.25 req', reason: null },
      note: 'No worker hours are available; the rate metric stays —.',
    },
  },
  'stale-schema': {
    badge: 'Stale schema',
    summaryCoverage: '2/2 unknown',
    summaryReason: 'Evidence uses an unsupported schema and was not applied.',
    dimensions: {
      quality: {
        badge: 'Stale schema',
        status: 'stale_schema',
        value: '—',
        coverage: '2/2 unknown',
        source: 'summary',
        reason: 'Evidence uses an unsupported schema and was not applied.',
        rawReason: 'stale_schema',
      },
      worker_hours: {
        badge: 'Stale schema',
        status: 'stale_schema',
        value: '—',
        coverage: '2/2 unknown',
        source: 'summary',
        reason: 'Evidence uses an unsupported schema and was not applied.',
        rawReason: 'stale_schema',
      },
      pricing: {
        badge: 'Stale schema',
        status: 'stale_schema',
        value: '—',
        coverage: '2/2 unknown',
        source: 'summary',
        reason: 'Evidence uses an unsupported schema and was not applied.',
        rawReason: 'stale_schema',
      },
      lead_attribution: {
        badge: 'Stale schema',
        status: 'stale_schema',
        value: '—',
        coverage: '2/2 unknown',
        source: 'summary',
        reason: 'Evidence uses an unsupported schema and was not applied.',
        rawReason: 'stale_schema',
      },
      acceptance: {
        badge: 'Stale schema',
        status: 'stale_schema',
        value: '—',
        coverage: '2/2 unknown',
        source: 'summary',
        reason: 'Evidence uses an unsupported schema and was not applied.',
        rawReason: 'stale_schema',
      },
    },
    policy: {
      cost: { value: '—', reason: 'Evidence schema is stale or unsupported; metrics stay —.' },
      perHour: { value: '—', reason: 'Evidence schema is stale or unsupported; metrics stay —.' },
      requests: { value: '—', reason: 'Evidence schema is stale or unsupported; metrics stay —.' },
      note: 'Evidence schema is stale or unsupported; metrics stay —.',
    },
  },
  'missing-price': {
    badge: 'Partial',
    summaryCoverage: '4/5 known · 0/5 partial · 1/5 unknown',
    summaryReason: 'Some evidence dimensions are partial, proxy, or unknown.',
    dimensions: {
      quality: {
        badge: 'Known',
        status: 'known',
        value: 'reported',
        coverage: '4/4 known',
        source: 'ledger',
        reason: 'Quality evidence covers this window.',
        rawReason: 'quality_evidence_known',
      },
      worker_hours: {
        badge: 'Known',
        status: 'known',
        value: '40.0h',
        coverage: '4/4 known',
        source: 'summary',
        reason: 'Worker-hours evidence covers this window.',
        rawReason: 'worker_hours_known',
      },
      pricing: {
        badge: 'Missing',
        status: 'missing',
        value: '—',
        coverage: '1/1 unknown',
        source: 'routing',
        reason: 'Price evidence is missing for this window.',
        rawReason: 'missing_price',
      },
      lead_attribution: {
        badge: 'Known',
        status: 'known',
        value: 'Clean (100%)',
        coverage: '4/4 known',
        source: 'ledger',
        reason: 'Lead attribution is clean for outcomes in this window.',
        rawReason: 'lead_attribution_clean',
      },
      acceptance: {
        badge: 'Known',
        status: 'known',
        value: '12',
        coverage: '4/4 known',
        source: 'ledger',
        reason: 'Accepted outcomes are verified for this window.',
        rawReason: 'accepted_outcomes_known',
      },
    },
    policy: {
      cost: { value: '—', reason: 'Price evidence is missing; the cost metric stays —.' },
      perHour: { value: '0.30/h', reason: null },
      requests: { value: '4.25 req', reason: null },
      note: 'Price evidence is missing; the cost metric stays —.',
    },
  },
  'implausible-worker-hours': {
    badge: 'Invalid',
    summaryCoverage: '4/5 known · 0/5 partial · 1/5 unknown',
    summaryReason: 'Some evidence dimensions are invalid.',
    dimensions: {
      quality: {
        badge: 'Known',
        status: 'known',
        value: 'reported',
        coverage: '4/4 known',
        source: 'ledger',
        reason: 'Quality evidence covers this window.',
        rawReason: 'quality_evidence_known',
      },
      worker_hours: {
        badge: 'Invalid',
        status: 'invalid',
        value: '—',
        coverage: '2/2 known',
        source: 'summary',
        reason: 'Worker hours are implausible for this window and were rejected.',
        rawReason: 'implausible_worker_hours',
        detail: 'Worker hours exceed plausible window capacity (168h x 1 session(s)).',
      },
      pricing: {
        badge: 'Known',
        status: 'known',
        value: '$12.50',
        coverage: '4/4 known',
        source: 'routing',
        reason: 'Pricing evidence covers this window.',
        rawReason: 'pricing_known',
      },
      lead_attribution: {
        badge: 'Known',
        status: 'known',
        value: 'Clean (100%)',
        coverage: '4/4 known',
        source: 'ledger',
        reason: 'Lead attribution is clean for outcomes in this window.',
        rawReason: 'lead_attribution_clean',
      },
      acceptance: {
        badge: 'Known',
        status: 'known',
        value: '12',
        coverage: '4/4 known',
        source: 'ledger',
        reason: 'Accepted outcomes are verified for this window.',
        rawReason: 'accepted_outcomes_known',
      },
    },
    policy: {
      cost: { value: '$2.50', reason: null },
      perHour: { value: '—', reason: 'Worker hours are implausible; the rate metric stays —.' },
      requests: { value: '4.25 req', reason: null },
      note: 'Worker hours are implausible; the rate metric stays —.',
    },
  },
  'bounded-worker-hours': {
    badge: 'Partial',
    summaryCoverage: '4/5 known · 1/5 partial · 0/5 unknown',
    summaryReason: 'Some evidence dimensions are partial, proxy, or unknown.',
    dimensions: {
      quality: {
        badge: 'Known',
        status: 'known',
        value: 'reported',
        coverage: '4/4 known',
        source: 'ledger',
        reason: 'Quality evidence covers this window.',
        rawReason: 'quality_evidence_known',
      },
      worker_hours: {
        badge: 'Partial',
        status: 'partial',
        value: '4.0h',
        coverage: '0/4 known · 4/4 partial · 0/4 unknown',
        source: 'throughput',
        reason: 'Worker hours are bounded rather than exact for this window.',
        rawReason: 'worker_hours_bounded',
        detail: 'Worker-slot hours are bounded: lower bound 4h, observed 6h, upper bound 9h. bounds unresolved; lower bound.',
      },
      pricing: {
        badge: 'Known',
        status: 'known',
        value: '$12.50',
        coverage: '4/4 known',
        source: 'routing',
        reason: 'Pricing evidence covers this window.',
        rawReason: 'pricing_known',
      },
      lead_attribution: {
        badge: 'Known',
        status: 'known',
        value: 'Clean (100%)',
        coverage: '4/4 known',
        source: 'ledger',
        reason: 'Lead attribution is clean for outcomes in this window.',
        rawReason: 'lead_attribution_clean',
      },
      acceptance: {
        badge: 'Known',
        status: 'known',
        value: '12',
        coverage: '4/4 known',
        source: 'ledger',
        reason: 'Accepted outcomes are verified for this window.',
        rawReason: 'accepted_outcomes_known',
      },
    },
    policy: {
      cost: { value: '$1.04', reason: null },
      perHour: { value: '—', reason: 'Worker hours are bounded, not exact; the rate metric stays —.' },
      requests: { value: '4.25 req', reason: null },
      note: 'Worker hours are bounded, not exact; the rate metric stays —.',
    },
  },
  proxy: {
    badge: 'Proxy',
    summaryCoverage: '578/578 unknown',
    summaryReason: 'Some evidence dimensions are proxies, not verified productivity evidence.',
    dimensions: {
      quality: {
        badge: 'Unknown',
        status: 'unknown',
        value: '—',
        coverage: '578/578 unknown',
        source: 'ledger',
        reason: 'No quality evidence was provided for this window.',
        rawReason: 'quality_evidence_unknown',
      },
      worker_hours: {
        badge: 'Unknown',
        status: 'unknown',
        value: '—',
        coverage: '578/578 unknown',
        source: 'ledger',
        reason: 'No worker-hours evidence is available for this window.',
        rawReason: 'missing_worker_hours',
      },
      pricing: {
        badge: 'Unknown',
        status: 'unknown',
        value: '—',
        coverage: '578/578 unknown',
        source: 'routing',
        reason: 'Price evidence is missing for this window.',
        rawReason: 'missing_price',
      },
      lead_attribution: {
        badge: 'Unknown',
        status: 'unknown',
        value: '—',
        coverage: '578/578 unknown',
        source: 'ledger',
        reason: 'No lead-attribution evidence is available for this window.',
        rawReason: 'lead_attribution_unknown',
      },
      acceptance: {
        badge: 'Proxy',
        status: 'proxy',
        value: 'proxy: 25',
        coverage: '578/578 unknown',
        source: 'ledger',
        reason: 'Merged PR count is a proxy for accepted outcomes, not verified productivity evidence.',
        rawReason: 'merged_outcomes_proxy',
        proxy: true,
      },
    },
    policy: {
      cost: { value: '—', reason: 'Merged PR counts are a proxy for accepted outcomes; verified metrics stay —.' },
      perHour: { value: '—', reason: 'Merged PR counts are a proxy for accepted outcomes; verified metrics stay —.' },
      requests: { value: '—', reason: 'Merged PR counts are a proxy for accepted outcomes; verified metrics stay —.' },
      note: 'Merged PR counts are a proxy for accepted outcomes; verified metrics stay —.',
    },
  },
}

const NO_VERIFIED_RATE_STATES = new Set([
  'all-unknown',
  'partial-verified-zero',
  'implausible-worker-hours',
  'bounded-worker-hours',
  'proxy',
])

const STATES = [
  { key: 'unproduced', payload: unproducedPayload },
  { key: 'genuine-error', payload: genuinePayload },
  { key: 'stale-summary', payload: stalePayload },
  { key: 'active-missing', payload: activeMissingPayload },
  { key: 'legacy-null', payload: legacyPayload },
  { key: 'policy-ambiguous', payload: policyAmbiguousPayload },
  { key: 'policy-missing', payload: policyMissingPayload },
  { key: 'all-unknown', payload: coverageAllUnknownPayload, coverage: COVERAGE_EXPECTATIONS['all-unknown'] },
  { key: 'partial-verified-zero', payload: coveragePartialPayload, coverage: COVERAGE_EXPECTATIONS['partial-verified-zero'] },
  { key: 'stale-schema', payload: coverageStaleSchemaPayload, coverage: COVERAGE_EXPECTATIONS['stale-schema'] },
  { key: 'missing-price', payload: coverageMissingPricePayload, coverage: COVERAGE_EXPECTATIONS['missing-price'] },
  { key: 'implausible-worker-hours', payload: coverageImplausibleHoursPayload, coverage: COVERAGE_EXPECTATIONS['implausible-worker-hours'] },
  { key: 'bounded-worker-hours', payload: coverageBoundedHoursPayload, coverage: COVERAGE_EXPECTATIONS['bounded-worker-hours'] },
  { key: 'proxy', payload: coverageProxyPayload, coverage: COVERAGE_EXPECTATIONS.proxy },
]

async function openEvals(viewport, payload) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`)
  })
  await page.route('**/api/evals*', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(payload) }),
  )
  await page.goto(`${BASE}/#/fleet?tab=evals`)
  await page.getByRole('heading', { name: 'Worker Objective Code Quality' }).waitFor({ state: 'visible', timeout: 8000 })
  await page.waitForTimeout(250)
  return { ctx, page }
}

for (const { width, height, tag } of VIEWPORTS) {
  for (const state of STATES) {
    const { ctx, page } = await openEvals({ width, height }, state.payload)
    try {
      const unproduced = page.locator('[data-testid="evals-unproduced-sections"]')
      if ((await unproduced.count()) !== 0) {
        fail(`${tag} ${state.key}: placeholder line should not render`)
      }
      const bodyText = (await page.locator('body').innerText()).toLowerCase()
      if (bodyText.includes('not yet produced')) {
        fail(`${tag} ${state.key}: page still contains 'not yet produced' placeholder text`)
      }
      for (const deadCard of ['evals-weekly-report', 'evals-pairing']) {
        if ((await page.locator(`[data-testid="${deadCard}"]`).count()) !== 0) {
          fail(`${tag} ${state.key}: absent optional card ${deadCard} should not render`)
        }
      }
      // Policy economics + effective policy provenance: populated values on the fixture,
      // honest dashes + a blocked-reason note on ambiguous/missing payloads (never 0).
      const policyCard = page.locator('[data-testid="evals-policy-economics"]')
      if ((await policyCard.count()) !== 1 || !(await policyCard.isVisible())) {
        fail(`${tag} ${state.key}: policy economics card should stay visible`)
      }
      const metricValue = async (id) => {
        const text = await page.locator(`[data-testid="${id}"] > span`).nth(1).innerText()
        return text.replace(/\s+/g, ' ').trim()
      }
      const policyFacts = {
        cost: await metricValue('evals-cost-per-outcome'),
        perHour: await metricValue('evals-outcomes-per-worker-hour'),
        requests: await metricValue('evals-requests-per-outcome'),
        revision: (await page.locator('[data-testid="evals-policy-revision"]').innerText()).replace(/\s+/g, ' ').trim(),
        arm: (await page.locator('[data-testid="evals-policy-arm"]').innerText()).replace(/\s+/g, ' ').trim(),
        source: (await page.locator('[data-testid="evals-policy-source"]').innerText()).replace(/\s+/g, ' ').trim(),
        noteCount: await page.locator('[data-testid="evals-policy-economics-note"]').count(),
        noteText: (await page.locator('[data-testid="evals-policy-economics-note"]').count())
          ? (await page.locator('[data-testid="evals-policy-economics-note"]').innerText()).replace(/\s+/g, ' ').trim()
          : '',
      }
      if (state.coverage) {
        for (const [key, value] of [
          ['cost', policyFacts.cost],
          ['perHour', policyFacts.perHour],
          ['requests', policyFacts.requests],
        ]) {
          const expected = state.coverage.policy[key]
          if (value !== expected.value) {
            fail(`${tag} ${state.key}: ${key} metric should be ${JSON.stringify(expected.value)}, got ${JSON.stringify(value)}`)
          }
        }
        const uniqueReasons = []
        for (const reason of [
          state.coverage.policy.cost.reason,
          state.coverage.policy.perHour.reason,
          state.coverage.policy.requests.reason,
          state.coverage.policy.note,
        ]) {
          if (reason && !uniqueReasons.includes(reason)) uniqueReasons.push(reason)
        }
        if (uniqueReasons.length) {
          if (policyFacts.noteCount !== 1) {
            fail(`${tag} ${state.key}: expected one deduplicated policy reasons container, got ${policyFacts.noteCount}`)
          } else {
            for (const reason of uniqueReasons) {
              const occurrences = policyFacts.noteText.split(reason).length - 1
              if (occurrences !== 1) {
                fail(`${tag} ${state.key}: blocked reason should appear once: ${JSON.stringify(reason)} count=${occurrences} text=${JSON.stringify(policyFacts.noteText)}`)
              }
            }
          }
        } else if (policyFacts.noteCount !== 0) {
          fail(`${tag} ${state.key}: policy note should not render, got ${JSON.stringify(policyFacts.noteText)}`)
        }
        if (NO_VERIFIED_RATE_STATES.has(state.key) && policyFacts.perHour !== '—') {
          fail(`${tag} ${state.key}: verified rate must stay — when worker hours are unavailable, got ${JSON.stringify(policyFacts.perHour)}`)
        }
        log(`${tag} ${state.key}: policy metrics + deduplicated reasons match coverage state`)
      } else if (state.key === 'policy-ambiguous' || state.key === 'policy-missing') {
        for (const [name, value] of [['cost', policyFacts.cost], ['per hour', policyFacts.perHour], ['requests', policyFacts.requests]]) {
          if (value !== '—') fail(`${tag} ${state.key}: ${name} should render only a dash, got ${JSON.stringify(value)}`)
        }
        if (!policyFacts.revision.includes('—') || !policyFacts.arm.includes('—')) {
          fail(`${tag} ${state.key}: policy provenance should render dashes, got ${JSON.stringify([policyFacts.revision, policyFacts.arm])}`)
        }
        if (!policyFacts.source.includes('unknown')) {
          fail(`${tag} ${state.key}: policy source should read unknown, got ${JSON.stringify(policyFacts.source)}`)
        }
        if (policyFacts.noteCount !== 1) {
          fail(`${tag} ${state.key}: expected the blocked-reason note, got ${policyFacts.noteCount}`)
        } else if (state.key === 'policy-ambiguous' && !/Lead attribution is ambiguous/.test(policyFacts.noteText)) {
          fail(`${tag} ${state.key}: ambiguous note missing: ${policyFacts.noteText}`)
        } else if (state.key === 'policy-missing' && !/Policy economics unavailable/.test(policyFacts.noteText)) {
          fail(`${tag} ${state.key}: missing note missing: ${policyFacts.noteText}`)
        }
        log(`${tag} ${state.key}: policy economics render dashes with an honest blocked-reason note`)
      } else {
        if (policyFacts.cost !== '$2.50') fail(`${tag} ${state.key}: cost/outcome wrong: ${JSON.stringify(policyFacts.cost)}`)
        if (policyFacts.perHour !== '1.50/h') fail(`${tag} ${state.key}: outcomes/worker-hour wrong: ${JSON.stringify(policyFacts.perHour)}`)
        if (policyFacts.requests !== '4.25 req') fail(`${tag} ${state.key}: requests/outcome wrong: ${JSON.stringify(policyFacts.requests)}`)
        if (!policyFacts.revision.includes('fixture-policy-rev-7')) fail(`${tag} ${state.key}: policy revision wrong: ${JSON.stringify(policyFacts.revision)}`)
        if (!policyFacts.arm.includes('fixture-arm-b')) fail(`${tag} ${state.key}: policy arm wrong: ${JSON.stringify(policyFacts.arm)}`)
        if (!policyFacts.source.includes('summary')) fail(`${tag} ${state.key}: policy source wrong: ${JSON.stringify(policyFacts.source)}`)
        if (policyFacts.noteCount !== 0) fail(`${tag} ${state.key}: blocked-reason note should not render when metrics are available`)
        log(`${tag} ${state.key}: policy economics + provenance render`)
      }
      for (const id of ['evals-cost-per-outcome-reason', 'evals-outcomes-per-worker-hour-reason', 'evals-requests-per-outcome-reason']) {
        if ((await page.locator(`[data-testid="${id}"]`).count()) !== 0) {
          fail(`${tag} ${state.key}: per-metric reason span ${id} should not render`)
        }
      }

      const coverageCard = page.locator('[data-testid="evals-coverage-status"]')
      if (state.coverage) {
        const exp = state.coverage
        if ((await coverageCard.count()) !== 1 || !(await coverageCard.isVisible())) {
          fail(`${tag} ${state.key}: evidence coverage card should render and stay visible`)
        } else {
          const clean = async (locator) => (await locator.innerText()).replace(/\s+/g, ' ').trim()
          const badgeText = await clean(page.locator('[data-testid="evals-coverage-status-badge"]'))
          if (badgeText !== exp.badge) {
            fail(`${tag} ${state.key}: coverage status badge wrong: expected ${JSON.stringify(exp.badge)}, got ${JSON.stringify(badgeText)}`)
          }
          const windowText = await clean(page.locator('[data-testid="evals-coverage-status-window"]'))
          if (!windowText.includes(`Window ${COVERAGE_WINDOW}`)) {
            fail(`${tag} ${state.key}: coverage window text wrong: ${JSON.stringify(windowText)}`)
          }
          const schemaText = await clean(page.locator('[data-testid="evals-coverage-status-schema"]'))
          if (!schemaText.includes(COVERAGE_SCHEMA)) {
            fail(`${tag} ${state.key}: coverage schema text wrong: ${JSON.stringify(schemaText)}`)
          }
          const summaryText = await clean(page.locator('[data-testid="evals-coverage-status-summary"]'))
          if (!summaryText.includes(exp.summaryCoverage) || !summaryText.includes(exp.summaryReason)) {
            fail(`${tag} ${state.key}: coverage summary wrong: ${JSON.stringify(summaryText)}`)
          }
          const dimNames = Object.keys(exp.dimensions)
          const renderedDims = await page.locator('[data-testid="evals-coverage-dimensions"] > div').count()
          if (renderedDims !== dimNames.length) {
            fail(`${tag} ${state.key}: expected ${dimNames.length} coverage dimensions, got ${renderedDims}`)
          }
          for (const [name, expected] of Object.entries(exp.dimensions)) {
            const dim = page.locator(`[data-testid="evals-coverage-dimension-${name}"]`)
            if ((await dim.count()) !== 1 || !(await dim.isVisible())) {
              fail(`${tag} ${state.key}: coverage dimension ${name} should render and stay visible`)
              continue
            }
            const dimBadge = await clean(dim.locator('[data-slot="badge"]'))
            if (dimBadge !== expected.badge) {
              fail(`${tag} ${state.key}: ${name} badge wrong: expected ${JSON.stringify(expected.badge)}, got ${JSON.stringify(dimBadge)}`)
            }
            const dimStatus = await dim.getAttribute('data-status')
            if (dimStatus !== expected.status) {
              fail(`${tag} ${state.key}: ${name} status attr wrong: expected ${expected.status}, got ${dimStatus}`)
            }
            const dimValue = await clean(page.locator(`[data-testid="evals-coverage-dimension-${name}-value"]`))
            if (dimValue !== expected.value) {
              fail(`${tag} ${state.key}: ${name} value wrong: expected ${JSON.stringify(expected.value)}, got ${JSON.stringify(dimValue)}`)
            }
            const dimCoverage = await clean(page.locator(`[data-testid="evals-coverage-dimension-${name}-coverage"]`))
            if (dimCoverage !== expected.coverage) {
              fail(`${tag} ${state.key}: ${name} coverage wrong: expected ${JSON.stringify(expected.coverage)}, got ${JSON.stringify(dimCoverage)}`)
            }
            const dimText = await clean(dim)
            if (!dimText.includes(`Window ${COVERAGE_WINDOW}`)) {
              fail(`${tag} ${state.key}: ${name} window text missing: ${JSON.stringify(dimText)}`)
            }
            if (!dimText.includes(`Source ${expected.source}`)) {
              fail(`${tag} ${state.key}: ${name} source text missing: expected ${expected.source}, got ${JSON.stringify(dimText)}`)
            }
            const dimReason = await clean(page.locator(`[data-testid="evals-coverage-dimension-${name}-reason"]`))
            if (!dimReason.includes(expected.reason)) {
              fail(`${tag} ${state.key}: ${name} reason wrong: expected ${JSON.stringify(expected.reason)}, got ${JSON.stringify(dimReason)}`)
            }
            if (expected.rawReason) {
              if (dimReason.includes(expected.rawReason)) {
                fail(`${tag} ${state.key}: ${name} raw reason should not render inline: got ${JSON.stringify(dimReason)}`)
              }
              const rawTitle = await page
                .locator(`[data-testid="evals-coverage-dimension-${name}-reason"]`)
                .getAttribute('title')
              if (rawTitle !== expected.rawReason) {
                fail(`${tag} ${state.key}: ${name} raw reason title wrong: expected ${JSON.stringify(expected.rawReason)}, got ${JSON.stringify(rawTitle)}`)
              }
            }
            if (expected.detail && !dimText.includes(expected.detail)) {
              fail(`${tag} ${state.key}: ${name} detail missing: ${JSON.stringify(dimText)}`)
            }
            const proxyNote = page.locator(`[data-testid="evals-coverage-dimension-${name}-proxy"]`)
            if (expected.proxy) {
              if ((await proxyNote.count()) !== 1 || !(await clean(proxyNote)).includes('Proxy only — not verified productivity evidence.')) {
                fail(`${tag} ${state.key}: ${name} proxy note missing`)
              }
            } else if ((await proxyNote.count()) !== 0) {
              fail(`${tag} ${state.key}: ${name} should not render a proxy note`)
            }
          }
          log(`${tag} ${state.key}: evidence coverage card renders independent status/coverage/window/source/reason`)
        }
      } else if ((await coverageCard.count()) !== 0) {
        fail(`${tag} ${state.key}: coverage card should not render when coverage_status is absent`)
      }

      const behavioralCard = page.locator('[data-testid="evals-behavioral-findings"]')
      if (state.key === 'active-missing') {
        if ((await behavioralCard.count()) !== 0) {
          fail(`${tag} ${state.key}: absent active behavioral_findings card should not render`)
        }
      } else if ((await behavioralCard.count()) !== 1 || !(await behavioralCard.isVisible())) {
        fail(`${tag} ${state.key}: active behavioral_findings card should stay visible`)
      }

      const banners = page.locator('[data-testid="evals-coverage-banners"]')
      const bannerCount = await banners.count()
      if (state.key === 'unproduced' || state.key === 'legacy-null' || state.key === 'policy-ambiguous' || state.key === 'policy-missing' || state.coverage) {
        if (bannerCount !== 0) fail(`${tag} ${state.key}: amber coverage banner should not render`)
        else log(`${tag} ${state.key}: no placeholder chrome, active sections visible, no amber banner`)
      } else if (state.key === 'active-missing') {
        if (bannerCount !== 1) fail(`${tag} active-missing: expected the amber coverage banner, got ${bannerCount}`)
        else if (!(await banners.isVisible())) fail(`${tag} active-missing: amber coverage banner not visible`)
        const activeItems = await page.locator('[data-testid="evals-coverage-banner"]').count()
        if (activeItems !== 2) {
          fail(`${tag} active-missing: expected missing-section banners for both active sections, got ${activeItems}`)
        }
        const bannerText = bannerCount ? await banners.innerText() : ''
        if (!/Projection section 'behavioral_findings' not provided by the producer/.test(bannerText)) {
          fail(`${tag} active-missing: behavioral_findings warning missing: ${bannerText}`)
        } else if (!/Projection section 'coverage' not provided by the producer/.test(bannerText)) {
          fail(`${tag} active-missing: coverage warning missing: ${bannerText}`)
        } else {
          log(`${tag} active-missing: active missing-section warnings visible, optional placeholders hidden`)
        }
      } else {
        if (bannerCount !== 1) fail(`${tag} ${state.key}: expected the amber coverage banner, got ${bannerCount}`)
        else if (!(await banners.isVisible())) fail(`${tag} ${state.key}: amber coverage banner not visible`)
        const genuineItems = await page.locator('[data-testid="evals-coverage-banner"]').count()
        if (genuineItems !== 1) fail(`${tag} ${state.key}: expected only the genuine banner item, got ${genuineItems}`)
        const bannerText = bannerCount ? await banners.innerText() : ''
        if (state.key === 'genuine-error') {
          if (!/No eval ledger file found/.test(bannerText)) {
            fail(`${tag} genuine-error: genuine error text missing: ${bannerText}`)
          } else log(`${tag} genuine-error: genuine amber banner visible, no placeholder chrome`)
        } else {
          if (!/summary\.json not used \(stale\)/.test(bannerText)) {
            fail(`${tag} stale-summary: stale warning text missing: ${bannerText}`)
          } else log(`${tag} stale-summary: stale warning visible, no placeholder chrome`)
        }
      }

      // Quality columns + repo breakdown: populated values on the fixture, dashes on legacy/null rows.
      for (const col of [
        'evals-worker-churn-col',
        'evals-lead-churn-col',
        'evals-lead-defect-escape-col',
        'evals-lead-ic-drift-col',
        'evals-lead-founder-steers-col',
      ]) {
        if ((await page.locator(`[data-testid="${col}"]`).count()) !== 1) {
          fail(`${tag} ${state.key}: missing quality column ${col}`)
        }
      }
      const byRepoButton = page.getByRole('button', { name: 'By repo' })
      if ((await byRepoButton.count()) !== 1) {
        fail(`${tag} ${state.key}: By repo breakdown button missing`)
      } else {
        await byRepoButton.click()
        await page.locator('tr', { hasText: 'repo-alpha' }).waitFor({ state: 'visible', timeout: 4000 })
      }
      const workerChurn = page.locator('[data-testid="evals-worker-churn"]')
      const leadChurn = page.locator('[data-testid="evals-lead-churn"]').first()
      const leadDefect = page.locator('[data-testid="evals-lead-defect-escape"]').first()
      const leadDrift = page.locator('[data-testid="evals-lead-ic-drift"]').first()
      const leadSteers = page.locator('[data-testid="evals-lead-founder-steers"]').first()
      const repoAlphaChurn = page.locator('tr', { hasText: 'repo-alpha' }).locator('[data-testid="evals-worker-churn"]').first()
      const repoBetaChurn = page.locator('tr', { hasText: 'repo-beta' }).locator('[data-testid="evals-worker-churn"]').first()
      const cleanText = async (locator) => (await locator.innerText()).replace(/\s+/g, ' ').trim()
      if (state.key === 'legacy-null') {
        const cells = [
          ['worker churn', workerChurn.first()],
          ['repo-alpha churn', repoAlphaChurn],
          ['repo-beta churn', repoBetaChurn],
          ['lead churn', leadChurn],
          ['lead defect escape', leadDefect],
          ['lead IC drift', leadDrift],
          ['lead founder steers', leadSteers],
        ]
        for (const [label, locator] of cells) {
          const text = await cleanText(locator)
          if (text !== '—' || /\d|%/.test(text)) {
            fail(`${tag} legacy-null: ${label} should render only a dash, got ${JSON.stringify(text)}`)
          }
        }
        log(`${tag} legacy-null: legacy/missing quality fields render dashes, no 0% coercion`)
      } else {
        const modelChurnText = await cleanText(workerChurn.first())
        if (!/11\.4%/.test(modelChurnText) || !/fix 1\.9%/.test(modelChurnText) || !/14\/16 finalized/.test(modelChurnText)) {
          fail(`${tag} ${state.key}: worker churn cell missing expected values: ${modelChurnText}`)
        }
        const modelChurnTitle = await workerChurn.first().locator('[title]').first().getAttribute('title')
        if (modelChurnTitle !== '7d line churn 11.4% · fix churn 1.9% · 14/16 rows finalized') {
          fail(`${tag} ${state.key}: worker churn hover detail wrong: ${modelChurnTitle}`)
        }
        const alphaText = await cleanText(repoAlphaChurn)
        if (!/9\.8%/.test(alphaText) || !/fix 1\.2%/.test(alphaText)) {
          fail(`${tag} ${state.key}: repo-alpha churn row missing expected values: ${alphaText}`)
        }
        const betaText = await cleanText(repoBetaChurn)
        if (!/14\.2%/.test(betaText) || !/fix 3\.1%/.test(betaText) || !/5\/7 finalized/.test(betaText)) {
          fail(`${tag} ${state.key}: repo-beta churn row missing expected values: ${betaText}`)
        }
        if ((await cleanText(leadChurn)) !== '12.8%') {
          fail(`${tag} ${state.key}: lead churn cell wrong: ${await cleanText(leadChurn)}`)
        }
        if ((await cleanText(leadDefect)) !== '8.0%') {
          fail(`${tag} ${state.key}: lead defect escape cell wrong: ${await cleanText(leadDefect)}`)
        }
        const defectTitle = await leadDefect.getAttribute('title')
        if (!/Defect escape 8\.0% · lead HOLD 3 \(20\.0%\) · companion HOLD 1 \(10\.0%\) · escaped 2\/6/.test(defectTitle || '')) {
          fail(`${tag} ${state.key}: lead defect escape breakdown wrong: ${defectTitle}`)
        }
        if ((await cleanText(leadDrift)) !== '6.0%') {
          fail(`${tag} ${state.key}: lead IC drift cell wrong: ${await cleanText(leadDrift)}`)
        }
        if ((await cleanText(leadSteers)) !== '1.3') {
          fail(`${tag} ${state.key}: lead founder steers cell wrong: ${await cleanText(leadSteers)}`)
        }
        const steersTitle = await leadSteers.getAttribute('title')
        if (!/steered 3\/25 · kickoffs excluded \(1\)/.test(steersTitle || '')) {
          fail(`${tag} ${state.key}: lead founder steering breakdown wrong: ${steersTitle}`)
        }
        log(`${tag} ${state.key}: quality columns, hover breakdowns, and repo churn rows render`)
      }

      const overflow = await page.evaluate(() => {
        const root = document.querySelector('[data-testid="fleet-content"]')
        const clipped = (el) => {
          for (let node = el.parentElement; node && node !== document.body; node = node.parentElement) {
            const s = getComputedStyle(node)
            if (['hidden', 'clip', 'auto', 'scroll'].includes(s.overflowX)) return true
          }
          return false
        }
        const offenders = [...(root ? [root, ...root.querySelectorAll('*')] : [])]
          .filter((el) => getComputedStyle(el).position !== 'fixed' && !clipped(el))
          .map((el) => {
            const r = el.getBoundingClientRect()
            return { tag: el.tagName.toLowerCase(), testid: el.getAttribute('data-testid') || '', cls: String(el.className || '').slice(0, 80), right: r.right }
          })
          .filter((el) => el.right > window.innerWidth + 1)
          .sort((a, b) => b.right - a.right)
          .slice(0, 5)
        return {
          doc: document.documentElement.scrollWidth,
          body: document.body.scrollWidth,
          inner: window.innerWidth,
          offenders,
        }
      })
      if (overflow.doc > overflow.inner + 1 || overflow.body > overflow.inner + 1) {
        fail(`${tag} ${state.key}: horizontal overflow doc=${overflow.doc} body=${overflow.body} viewport=${overflow.inner}`)
      } else if (overflow.offenders.length) {
        fail(`${tag} ${state.key}: content paints past viewport ${JSON.stringify(overflow.offenders)}`)
      } else {
        log(`${tag} ${state.key}: zero horizontal overflow (scrollWidth=${overflow.doc}, viewport=${overflow.inner})`)
      }

      if (SHOTS) {
        const shotName = state.coverage ? `evals-coverage-${state.key}-${tag}.png` : `evals-${state.key}-${tag}.png`
        if (state.coverage && width <= 480) {
          await page.locator('[data-testid="evals-coverage-status"]').scrollIntoViewIfNeeded()
          await page.waitForTimeout(150)
        }
        await page.screenshot({ path: path.join(SHOTS, shotName) })
      }
    } finally {
      await ctx.close()
    }
  }
}

await browser.close()

const realErrors = errors.filter((e) => !/favicon|404|net::ERR|Failed to load resource/.test(e))
if (realErrors.length) fail(`browser errors:\n  ${realErrors.slice(0, 10).join('\n  ')}`)

if (failures.length) {
  console.error(`\n${failures.length} failure(s)`)
  process.exit(1)
}
const summary = 'model evals e2e: all gates passed'
console.log(`\n${summary}`)
if (SHOTS) writeFileSync(path.join(SHOTS, 'summary.txt'), `${summary}\n`)
