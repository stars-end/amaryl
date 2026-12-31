import type {
  CanaryVerdict,
  EvalsBehavioralFindings,
  EvalsCoverageBanner,
  EvalsFounderQuestion,
  EvalsPairing,
  EvalsPairingRole,
  EvalsPolicyEconomics,
  EvalsPolicyMetadata,
  EvalsResponse,
  EvalsRoleFilter,
  EvalsSeriesPoint,
  EvalsTelemetryRow,
  EvalsWeeklyMetricRow,
  EvalsWindow,
  EvalsWorkerScorecard,
} from '../types.ts'

export type EvalTone = 'live' | 'attn' | 'risk' | 'muted'

export const EVAL_WINDOWS: Array<{ key: EvalsWindow; label: string }> = [
  { key: '24h', label: '24h' },
  { key: '7d', label: '7d' },
  { key: '14d', label: '14d' },
  { key: '30d', label: '30d' },
]

export const EVAL_ROLES: Array<{ key: EvalsRoleFilter; label: string }> = [
  { key: 'all', label: 'All' },
  { key: 'worker', label: 'Workers' },
  { key: 'lead', label: 'Leads' },
]

export function formatLatencyMs(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '—'
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`
  return `${Math.round(ms)}ms`
}

export function formatTps(tps: number | null | undefined): string {
  if (typeof tps !== 'number' || !Number.isFinite(tps) || tps <= 0) return '—'
  return tps >= 100 ? tps.toFixed(0) : tps.toFixed(1)
}

export function formatPct(pct: number | null | undefined, digits = 1): string {
  if (typeof pct !== 'number' || !Number.isFinite(pct)) return '—'
  return `${pct.toFixed(digits)}%`
}

export function formatRatePct(rate: number | null | undefined, digits = 1): string {
  if (typeof rate !== 'number' || !Number.isFinite(rate)) return '—'
  return `${(rate * 100).toFixed(digits)}%`
}

/** Founder steering interventions per 10 merged Beads (e.g. 1.25 -> "1.3"); unknown stays "—". */
export function formatSteersPer10(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  return value.toFixed(1)
}

export interface EvalsChurnFields {
  churn_7d_pct?: number | null
  churn_7d_fix_pct?: number | null
  churn_7d_finalized_rows?: number | null
  merged?: number | null
  merged_beads?: number | null
  beads?: number | null
  overseen_beads?: number | null
}

export interface ChurnCoverage {
  finalized: boolean | null
  finalizedRows: number | null
  expectedRows: number | null
  label: string | null
}

/** Compare finalized churn rows against merged/bead rows; unknown coverage is never reported as finalized. */
export function churnCoverage(row: EvalsChurnFields): ChurnCoverage {
  const finalizedRows =
    typeof row.churn_7d_finalized_rows === 'number' && Number.isFinite(row.churn_7d_finalized_rows)
      ? row.churn_7d_finalized_rows
      : null
  const merged =
    typeof row.merged === 'number' && Number.isFinite(row.merged) && row.merged > 0 ? row.merged : null
  const mergedBeads =
    typeof row.merged_beads === 'number' && Number.isFinite(row.merged_beads) && row.merged_beads > 0
      ? row.merged_beads
      : null
  const beads =
    typeof row.beads === 'number' && Number.isFinite(row.beads) && row.beads > 0 ? row.beads : null
  const overseenBeads =
    typeof row.overseen_beads === 'number' && Number.isFinite(row.overseen_beads) && row.overseen_beads > 0
      ? row.overseen_beads
      : null
  const expectedRows = merged ?? mergedBeads ?? beads ?? overseenBeads
  if (finalizedRows === null) {
    return { finalized: null, finalizedRows: null, expectedRows, label: null }
  }
  if (expectedRows === null) {
    return { finalized: null, finalizedRows, expectedRows: null, label: `${finalizedRows} finalized` }
  }
  const finalized = finalizedRows >= expectedRows
  return {
    finalized,
    finalizedRows,
    expectedRows,
    label: finalized ? null : `${finalizedRows}/${expectedRows} finalized`,
  }
}

/** Hover/detail copy for 7d churn: line churn, fix churn, and finalization coverage. */
export function formatChurnDetail(row: EvalsChurnFields): string {
  const cov = churnCoverage(row)
  const coverageText =
    cov.finalizedRows !== null
      ? cov.expectedRows !== null
        ? `${cov.finalizedRows}/${cov.expectedRows} rows finalized`
        : `${cov.finalizedRows} rows finalized`
      : 'finalization unknown'
  return `7d line churn ${formatPct(row.churn_7d_pct)} · fix churn ${formatPct(row.churn_7d_fix_pct)} · ${coverageText}`
}

export function churnTone(pct: number | null | undefined): EvalTone {
  if (typeof pct !== 'number' || !Number.isFinite(pct)) return 'muted'
  if (pct <= 15) return 'live'
  if (pct <= 30) return 'attn'
  return 'risk'
}

export interface EvalsLeadQualityFields {
  churn_7d_pct?: number | null
  churn_7d_fix_pct?: number | null
  churn_7d_finalized_rows?: number | null
  total_lead_calls?: number | null
  lead_defect_escape_rate?: number | null
  ic_drift_call_ratio?: number | null
  founder_steering_per_10_beads?: number | null
  lead_hold_catches_total?: number | null
  companion_hold_catches_total?: number | null
  lead_review_verdicts_total?: number | null
  companion_review_verdicts_total?: number | null
  lead_hold_rate?: number | null
  companion_hold_rate?: number | null
  escaped_beads?: number | null
  total_defect_beads?: number | null
  merged_beads?: number | null
  steered_beads?: number | null
  founder_steering_count?: number | null
  founder_kickoff_count?: number | null
  founder_steering_unknown_merged?: boolean | null
  post_merge_escape_unknown?: boolean | null
}

function formatCountOrDash(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  return value.toLocaleString()
}

/** Hover/detail copy for Defect Escape: lead-HOLD vs companion-HOLD breakdown. */
export function leadDefectEscapeDetail(lead: EvalsLeadQualityFields): string {
  const parts = [
    `Defect escape ${formatRatePct(lead.lead_defect_escape_rate)}`,
    `lead HOLD ${formatCountOrDash(lead.lead_hold_catches_total)} (${formatRatePct(lead.lead_hold_rate)})`,
    `companion HOLD ${formatCountOrDash(lead.companion_hold_catches_total)} (${formatRatePct(lead.companion_hold_rate)})`,
    `escaped ${formatCountOrDash(lead.escaped_beads)}/${formatCountOrDash(lead.total_defect_beads)}`,
  ]
  if (lead.post_merge_escape_unknown === true) parts.push('post-merge escape unknown')
  return parts.join(' · ')
}

export function leadIcDriftDetail(lead: EvalsLeadQualityFields): string {
  return `IC drift ${formatRatePct(lead.ic_drift_call_ratio)} of lead calls run inline builds/tests/edits/heavy greps`
}

export function leadFounderSteeringDetail(lead: EvalsLeadQualityFields): string {
  const parts = [
    `Founder steers ${formatSteersPer10(lead.founder_steering_per_10_beads)} per 10 merged beads`,
    `steered ${formatCountOrDash(lead.steered_beads)}/${formatCountOrDash(lead.merged_beads)}`,
    `kickoffs excluded (${formatCountOrDash(lead.founder_kickoff_count)})`,
  ]
  if (lead.founder_steering_unknown_merged === true) parts.push('merged count unknown')
  return parts.join(' · ')
}

export function defectEscapeTone(rate: number | null | undefined): EvalTone {
  if (typeof rate !== 'number' || !Number.isFinite(rate)) return 'muted'
  if (rate <= 0.05) return 'live'
  if (rate <= 0.15) return 'attn'
  return 'risk'
}

export function icDriftTone(ratio: number | null | undefined): EvalTone {
  if (typeof ratio !== 'number' || !Number.isFinite(ratio)) return 'muted'
  if (ratio <= 0.05) return 'live'
  if (ratio <= 0.15) return 'attn'
  return 'risk'
}

export function founderSteerTone(per10: number | null | undefined): EvalTone {
  if (typeof per10 !== 'number' || !Number.isFinite(per10)) return 'muted'
  if (per10 <= 0.5) return 'live'
  if (per10 <= 1.5) return 'attn'
  return 'risk'
}

export function formatDurationCompact(seconds: number | null | undefined): string {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return '—'
  if (seconds < 60) return `${Math.round(seconds)}s`
  const mins = Math.round(seconds / 60)
  if (mins < 60) return `${mins}m`
  const hrs = seconds / 3600
  if (hrs < 48) return `${hrs.toFixed(1)}h`
  return `${(hrs / 24).toFixed(1)}d`
}

export function formatUsd(cost: number | null | undefined): string {
  if (typeof cost !== 'number' || !Number.isFinite(cost) || cost <= 0) return '—'
  if (cost < 0.01) return `$${cost.toFixed(4)}`
  return `$${cost.toFixed(2)}`
}

/** Policy economics: USD per accepted outcome; null/missing renders an honest em dash. */
export function formatCostPerOutcome(value: number | null | undefined): string {
  return formatUsd(value)
}

/** Accepted outcomes per worker-hour; null/missing renders an honest em dash. */
export function formatOutcomesPerWorkerHour(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '—'
  return `${value >= 10 ? value.toFixed(1) : value.toFixed(2)}/h`
}

/** Total provider requests per accepted outcome; null/missing renders an honest em dash. */
export function formatRequestsPerOutcome(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '—'
  return `${value >= 10 ? value.toFixed(1) : value.toFixed(2)} req`
}

export function policyRevisionText(policy: EvalsPolicyMetadata | null | undefined): string {
  const rev = policy?.source_revision
  return typeof rev === 'string' && rev.trim() ? rev.trim() : '—'
}

export function policyArmText(policy: EvalsPolicyMetadata | null | undefined): string {
  const arm = policy?.experimental_arm
  return typeof arm === 'string' && arm.trim() ? arm.trim() : '—'
}

export function policySourceText(policy: EvalsPolicyMetadata | null | undefined): string {
  if (!policy) return 'unknown'
  const source = typeof policy.source === 'string' ? policy.source.trim() : ''
  if (source) return source
  return policy.available ? 'configured' : 'unknown'
}

export interface EvalsCoverageCounts {
  known: number
  partial: number
  unknown: number
  total: number
  label: string
}

export interface EvalsCoverageDimension {
  status: string
  reason: string | null
  window: string
  source?: string | null
  coverage: EvalsCoverageCounts
  value?: unknown
  proxy_value?: unknown
  proxy?: boolean
  verified?: boolean
  detail?: string | null
}

export interface EvalsCoverageStatus {
  schema: string
  window: string
  generated_at?: string | null
  status: string
  reason: string | null
  coverage: EvalsCoverageCounts
  dimensions: Record<string, EvalsCoverageDimension>
}

export interface EvalsPolicyEconomicsProxyInputs {
  accepted_outcomes: number | null
  worker_hours: number | null
}

export interface EvalsPolicyEconomicsExtended extends EvalsPolicyEconomics {
  proxy_inputs?: EvalsPolicyEconomicsProxyInputs
  blocked_reasons?: Record<string, string | null>
  verified?: {
    accepted_outcomes: boolean
    worker_hours: boolean
    pricing: boolean
  }
}

export type EvalsResponseWithCoverage = EvalsResponse & {
  coverage_status?: EvalsCoverageStatus | null
}

export const COVERAGE_DIMENSION_ORDER = [
  'quality',
  'worker_hours',
  'pricing',
  'lead_attribution',
  'acceptance',
] as const

export function evalsCoverageStatus(data: EvalsResponse | null | undefined): EvalsCoverageStatus | null {
  const status = (data as EvalsResponseWithCoverage | null | undefined)?.coverage_status
  return status && typeof status === 'object' ? status : null
}

export function orderedCoverageDimensionNames(
  dimensions: Record<string, EvalsCoverageDimension> | null | undefined,
): string[] {
  if (!dimensions) return []
  const known = COVERAGE_DIMENSION_ORDER.filter((name) =>
    Object.prototype.hasOwnProperty.call(dimensions, name),
  )
  const extra = Object.keys(dimensions).filter(
    (name) => !(COVERAGE_DIMENSION_ORDER as readonly string[]).includes(name),
  )
  return [...known, ...extra]
}

export function coverageStatusLabel(status: string | null | undefined): string {
  switch (String(status || '').toLowerCase()) {
    case 'known':
      return 'Known'
    case 'partial':
      return 'Partial'
    case 'verified_zero':
      return 'Verified zero'
    case 'unknown':
      return 'Unknown'
    case 'missing':
      return 'Missing'
    case 'stale_schema':
      return 'Stale schema'
    case 'invalid':
      return 'Invalid'
    case 'proxy':
      return 'Proxy'
    case 'ambiguous':
      return 'Ambiguous'
    default:
      return status ? String(status) : 'Unknown'
  }
}

export function coverageStatusTone(status: string | null | undefined): EvalTone {
  const norm = String(status || '').toLowerCase()
  if (norm === 'known' || norm === 'verified_zero') return 'live'
  if (norm === 'partial' || norm === 'proxy' || norm === 'ambiguous') return 'attn'
  if (norm === 'stale_schema' || norm === 'invalid') return 'risk'
  return 'muted'
}

export function coverageDimensionTitle(name: string): string {
  switch (name) {
    case 'quality':
      return 'Quality'
    case 'worker_hours':
      return 'Worker hours'
    case 'pricing':
      return 'Pricing'
    case 'lead_attribution':
      return 'Lead attribution'
    case 'acceptance':
      return 'Acceptance'
    default:
      return name.replace(/_/g, ' ')
  }
}

export function formatCoverageLabel(coverage: EvalsCoverageCounts | null | undefined): string {
  if (!coverage) return 'coverage unknown'
  const label = typeof coverage.label === 'string' ? coverage.label.trim() : ''
  if (label) return label
  const total = typeof coverage.total === 'number' && Number.isFinite(coverage.total) ? coverage.total : 0
  const known = typeof coverage.known === 'number' && Number.isFinite(coverage.known) ? coverage.known : 0
  const partial = typeof coverage.partial === 'number' && Number.isFinite(coverage.partial) ? coverage.partial : 0
  const unknown = typeof coverage.unknown === 'number' && Number.isFinite(coverage.unknown) ? coverage.unknown : 0
  if (total > 0 && unknown >= total && known === 0 && partial === 0) return `${total}/${total} unknown`
  if (partial > 0) return `${known}/${total} known · ${partial}/${total} partial · ${unknown}/${total} unknown`
  if (total > 0 && known >= total) return `${known}/${total} known`
  return `${known}/${total} known · ${unknown}/${total} unknown`
}

const COVERAGE_SOURCE_VOCABULARY = new Set([
  'summary',
  'summary.pairing',
  'ledger',
  'routing',
  'cost_coverage',
  'catalog',
  'throughput',
  'config',
  'none',
])

const COVERAGE_SOURCE_DENY_TOKENS = [
  '~',
  '/',
  '\\',
  'host',
  'home',
  'users',
  'cache',
  'state',
  'magpie',
  'config',
]

/** Display-safe coverage source; raw producer strings (e.g. host paths) are never rendered. */
export function sanitizeCoverageSource(source: string | null | undefined): string | null {
  const raw = typeof source === 'string' ? source.trim() : ''
  if (!raw) return null
  const norm = raw.toLowerCase().replace(/ /g, '_')
  if (COVERAGE_SOURCE_VOCABULARY.has(norm)) return norm
  if (COVERAGE_SOURCE_DENY_TOKENS.some((token) => norm.includes(token))) return 'none'
  for (const key of ['cost_coverage', 'throughput', 'routing', 'ledger', 'catalog', 'summary']) {
    if (norm.includes(key)) return key
  }
  return 'none'
}

export function coverageReasonText(reason: string | null | undefined): string {
  switch (String(reason || '')) {
    case 'quality_evidence_known':
      return 'Quality evidence covers this window.'
    case 'quality_evidence_partial':
      return 'Quality evidence covers only part of this window.'
    case 'quality_evidence_unknown':
      return 'No quality evidence was provided for this window.'
    case 'quality_evidence_missing':
      return 'Quality evidence is missing for this window.'
    case 'quality_verified_zero':
      return 'Producer verified zero quality evidence.'
    case 'quality_proxy':
      return 'Quality evidence is a proxy.'
    case 'quality_ambiguous':
      return 'Quality evidence is ambiguous.'
    case 'invalid_quality':
      return 'Quality evidence is invalid.'
    case 'missing_worker_hours':
      return 'No worker-hours evidence is available for this window.'
    case 'worker_hours_known':
      return 'Worker-hours evidence covers this window.'
    case 'worker_hours_partial':
      return 'Worker-hours evidence covers only part of this window.'
    case 'worker_hours_proxy':
      return 'Worker hours are a proxy, not verified productivity evidence.'
    case 'worker_hours_role_duration_proxy':
      return 'Pairing role duration is a proxy, not verified worker hours.'
    case 'worker_hours_merge_s_proxy':
      return 'Ledger merge duration is a proxy, not verified worker hours.'
    case 'worker_hours_verified_zero':
      return 'Producer verified zero worker hours for this window.'
    case 'worker_hours_ambiguous':
      return 'Worker-hours evidence is ambiguous.'
    case 'worker_hours_bounded':
      return 'Worker hours are bounded rather than exact for this window.'
    case 'slot_hours_invalid_coverage':
      return 'Worker-slot coverage is invalid for this window.'
    case 'summary_worker_hours':
      return 'Producer summary reports worker hours for this window.'
    case 'implausible_worker_hours':
      return 'Worker hours are implausible for this window and were rejected.'
    case 'missing_price':
      return 'Price evidence is missing for this window.'
    case 'pricing_known':
      return 'Pricing evidence covers this window.'
    case 'pricing_partial':
      return 'Pricing evidence covers only part of this window.'
    case 'pricing_proxy':
      return 'Pricing is a proxy value.'
    case 'pricing_verified_zero':
      return 'Producer verified zero price for this window.'
    case 'routing_cost_telemetry':
      return 'Routing telemetry reports total cost for this window.'
    case 'invalid_price':
      return 'Price evidence is invalid.'
    case 'lead_attribution_clean':
      return 'Lead attribution is clean for outcomes in this window.'
    case 'lead_attribution_ambiguous':
      return 'Lead attribution is ambiguous for at least one outcome.'
    case 'lead_attribution_unknown':
      return 'No lead-attribution evidence is available for this window.'
    case 'lead_attribution_partial':
      return 'Lead-attribution evidence covers only part of this window.'
    case 'lead_attribution_proxy':
      return 'Lead attribution is a proxy, not verified evidence.'
    case 'lead_attribution_invalid':
      return 'Lead-attribution evidence is invalid.'
    case 'accepted_outcomes_known':
      return 'Accepted outcomes are verified for this window.'
    case 'accepted_outcomes_partial':
      return 'Accepted-outcome evidence covers only part of this window.'
    case 'accepted_outcomes_verified_zero':
      return 'Producer verified zero accepted outcomes for this window.'
    case 'accepted_outcomes_proxy':
      return 'Merged PR count is a proxy for accepted outcomes, not verified productivity evidence.'
    case 'merged_outcomes_proxy':
      return 'Merged PR count is a proxy for accepted outcomes, not verified productivity evidence.'
    case 'summary_accepted_outcomes':
      return 'Producer summary reports accepted outcomes for this window.'
    case 'missing_accepted_outcomes':
      return 'Accepted outcomes are unknown for this window.'
    case 'unfinalized':
      return 'Accepted outcomes are not finalized yet.'
    case 'unverified_zero':
      return 'Zero without verified-zero coverage is treated as unknown.'
    case 'unsupported_schema':
      return 'Evidence uses an unsupported schema and was not applied.'
    case 'invalid_accepted_outcomes':
      return 'Accepted outcomes are non-finite, negative, or not an integer count.'
    case 'contradicted_by_coverage':
      return 'Coverage says all rows are unknown; the producer value was not used.'
    case 'no_price':
      return 'No price is available for this window.'
    case 'no_worker_hours':
      return 'No worker hours are available for this window.'
    case 'missing_requests':
      return 'Request counts are unknown for this window.'
    case 'evidence_known':
      return 'All evidence dimensions are known for this window.'
    case 'evidence_partial':
      return 'Some evidence dimensions are partial, proxy, or unknown.'
    case 'evidence_unknown':
      return 'Evidence is unknown for this window.'
    case 'partial':
      return 'Some evidence dimensions are partial, proxy, or unknown.'
    case 'proxy':
      return 'Some evidence dimensions are proxies, not verified productivity evidence.'
    case 'unknown':
      return 'Evidence is unknown for this window.'
    case 'missing':
      return 'Some evidence dimensions are missing.'
    case 'stale_schema':
      return 'Evidence uses an unsupported schema and was not applied.'
    case 'invalid':
      return 'Some evidence dimensions are invalid.'
    case 'ambiguous':
      return 'Some evidence dimensions are ambiguous.'
    case 'known':
      return 'All evidence dimensions are known for this window.'
    case 'verified_zero':
      return 'Producer verified zero evidence for this window.'
    default:
      return reason ? String(reason).replace(/_/g, ' ') : 'No reason recorded.'
  }
}

function formatCoverageNumber(name: string, value: number): string {
  if (name === 'pricing') {
    if (value < 0.01) return `$${value.toFixed(4)}`
    return `$${value.toFixed(2)}`
  }
  if (name === 'worker_hours') {
    return value >= 100 ? `${value.toFixed(0)}h` : `${value.toFixed(1)}h`
  }
  if (name === 'acceptance') return String(Math.round(value))
  return String(value)
}

export function formatCoverageDimensionValue(name: string, dim: EvalsCoverageDimension): string {
  if (dim.status === 'verified_zero') {
    if (name === 'pricing') return '$0.00'
    if (name === 'worker_hours') return '0.0h'
    if (name === 'acceptance') return '0'
    return '0 verified'
  }
  if (dim.proxy && typeof dim.proxy_value === 'number' && Number.isFinite(dim.proxy_value)) {
    return `proxy: ${formatCoverageNumber(name, dim.proxy_value)}`
  }
  if (typeof dim.value === 'number' && Number.isFinite(dim.value)) {
    return formatCoverageNumber(name, dim.value)
  }
  if (name === 'lead_attribution' && typeof dim.value === 'string' && dim.value.trim()) {
    const value = dim.value.trim()
    if (value === 'clean_100') return 'Clean (100%)'
    return value
  }
  if (name === 'quality' && dim.value != null) return 'reported'
  return '—'
}

export function policyBlockedReasonText(reason: string | null | undefined): string {
  if (reason === 'unfinalized') return 'Accepted outcomes are not finalized yet; metrics stay —.'
  if (reason === 'lead_attribution_ambiguous') return 'Lead attribution is ambiguous; metrics stay —.'
  if (reason === 'no_accepted_outcomes') return 'No accepted outcomes in this window; metrics stay —.'
  if (reason === 'missing_accepted_outcomes') return 'Accepted outcomes are unknown for this window; metrics stay —.'
  if (reason === 'accepted_outcomes_proxy') return 'Merged PR counts are a proxy for accepted outcomes; verified metrics stay —.'
  if (reason === 'stale_schema') return 'Evidence schema is stale or unsupported; metrics stay —.'
  if (reason === 'missing_price') return 'Price evidence is missing; the cost metric stays —.'
  if (reason === 'invalid_price') return 'Price evidence is invalid; the cost metric stays —.'
  if (reason === 'no_price') return 'No price is available for this window; the cost metric stays —.'
  if (reason === 'pricing_partial') return 'Price evidence covers only part of this window; the cost metric stays —.'
  if (reason === 'pricing_proxy') return 'Price evidence is a proxy; the cost metric stays —.'
  if (reason === 'implausible_worker_hours') return 'Worker hours are implausible; the rate metric stays —.'
  if (reason === 'worker_hours_proxy') return 'Worker hours are a proxy; the rate metric stays —.'
  if (reason === 'worker_hours_bounded') return 'Worker hours are bounded, not exact; the rate metric stays —.'
  if (reason === 'slot_hours_invalid_coverage') return 'Worker-slot coverage is invalid; the rate metric stays —.'
  if (reason === 'worker_hours_partial') return 'Worker-hours evidence covers only part of this window; the rate metric stays —.'
  if (reason === 'worker_hours_ambiguous') return 'Worker hours are ambiguous; the rate metric stays —.'
  if (reason === 'missing_worker_hours') return 'Worker hours are unknown; the rate metric stays —.'
  if (reason === 'no_worker_hours') return 'No worker hours are available; the rate metric stays —.'
  if (reason === 'accepted_outcomes_partial') return 'Accepted-outcome evidence covers only part of this window; metrics stay —.'
  if (reason === 'contradicted_by_coverage') return 'Coverage says all rows are unknown; the producer value was not used, so metrics stay —.'
  if (reason === 'invalid_accepted_outcomes') return 'Accepted-outcome evidence is invalid; metrics stay —.'
  if (reason === 'missing_requests') return 'Request counts are unknown; the requests metric stays —.'
  return ''
}

export function policyEconomicsBlockedReason(econ: EvalsPolicyEconomics | null | undefined): string {
  if (!econ) return 'Policy economics unavailable for this window.'
  return policyBlockedReasonText(econ.blocked_reason)
}

export function policyMetricBlockedReason(
  econ: EvalsPolicyEconomicsExtended | null | undefined,
  metric: 'cost_per_accepted_outcome' | 'accepted_outcomes_per_worker_hour' | 'total_requests_per_outcome',
): string {
  const reason = econ?.blocked_reasons?.[metric]
  if (!reason) return ''
  return policyBlockedReasonText(reason)
}

export function canaryTone(verdict: CanaryVerdict | null | undefined): EvalTone {
  const norm = String(verdict || '').toUpperCase()
  if (norm === 'PASS') return 'live'
  if (norm === 'FAIL') return 'risk'
  if (norm === 'WARN') return 'attn'
  return 'muted'
}

export function firstPassTone(pct: number | null | undefined): EvalTone {
  if (typeof pct !== 'number' || !Number.isFinite(pct)) return 'muted'
  if (pct >= 80) return 'live'
  if (pct >= 60) return 'attn'
  return 'risk'
}

export function errorRateTone(rate: number | null | undefined): EvalTone {
  if (typeof rate !== 'number' || !Number.isFinite(rate)) return 'muted'
  if (rate >= 0.05) return 'risk'
  if (rate >= 0.02) return 'attn'
  return 'live'
}

export function ttftTone(ms: number | null | undefined): EvalTone {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return 'muted'
  if (ms >= 6000) return 'risk'
  if (ms >= 3500) return 'attn'
  return 'live'
}

export function tpsTone(tps: number | null | undefined): EvalTone {
  if (typeof tps !== 'number' || !Number.isFinite(tps) || tps <= 0) return 'muted'
  if (tps >= 100) return 'live'
  if (tps >= 50) return 'attn'
  return 'risk'
}

export function filterTelemetryRows(
  data: EvalsResponse | null | undefined,
  roleFilter: EvalsRoleFilter,
): EvalsTelemetryRow[] {
  if (!data?.telemetry) return []
  if (roleFilter === 'all') {
    return data.telemetry.overall ?? []
  }
  return (data.telemetry.by_role ?? []).filter((row) => row.role === roleFilter)
}

export function roleBadgeLabels(row: EvalsTelemetryRow): string[] {
  if (row.role === 'all') {
    return row.roles && row.roles.length > 0 ? row.roles : ['all']
  }
  return [row.role]
}

export interface SparklinePoint {
  x: number
  y: number
  value: number
  bucket: string
}

export interface SparklineGeometry {
  polyline: string
  area: string
  points: SparklinePoint[]
  min: number
  max: number
  hasData: boolean
}

export function buildSparkline(
  series: EvalsSeriesPoint[] | undefined,
  metric: 'decode_tps_p50' | 'ttft_p50_ms' | 'calls',
  width = 200,
  height = 42,
): SparklineGeometry {
  const list = series ?? []
  const valid: Array<{ idx: number; val: number; bucket: string }> = []
  list.forEach((pt, idx) => {
    const raw = pt[metric]
    if (typeof raw === 'number' && Number.isFinite(raw) && (metric === 'calls' ? raw >= 0 : raw > 0)) {
      valid.push({ idx, val: raw, bucket: pt.bucket })
    }
  })

  if (valid.length === 0) {
    return { polyline: '', area: '', points: [], min: 0, max: 0, hasData: false }
  }

  const padX = 4
  const padY = 5
  const innerW = Math.max(1, width - padX * 2)
  const innerH = Math.max(1, height - padY * 2)
  const min = Math.min(...valid.map((v) => v.val))
  const max = Math.max(...valid.map((v) => v.val))
  const span = max - min
  const denom = Math.max(1, list.length - 1)

  const points: SparklinePoint[] = valid.map((item) => {
    const x = list.length === 1 ? width / 2 : padX + (item.idx / denom) * innerW
    const norm = span > 0 ? (item.val - min) / span : 0.5
    const y = padY + (1 - norm) * innerH
    return {
      x: Number(x.toFixed(1)),
      y: Number(y.toFixed(1)),
      value: item.val,
      bucket: item.bucket,
    }
  })

  const polyline = points.map((p) => `${p.x},${p.y}`).join(' ')
  const area =
    points.length >= 2
      ? `${points[0].x},${height - 2} ${polyline} ${points[points.length - 1].x},${height - 2}`
      : ''

  return { polyline, area, points, min, max, hasData: true }
}

export const PRIMARY_WORKER_MIN_BEADS = 10
export const SAMPLE_CONFIDENCE_TARGET_BEADS = 20

export function isPrimaryWorkerModel(
  worker: Pick<EvalsWorkerScorecard, 'beads' | 'graduation_ready'>,
): boolean {
  return Boolean(worker.graduation_ready) || (worker.beads ?? 0) >= PRIMARY_WORKER_MIN_BEADS
}

function normCanary(verdict: CanaryVerdict | null | undefined): string {
  return String(verdict || '').trim().toUpperCase()
}

export interface CanarySummary {
  status: CanaryVerdict
  tone: EvalTone
  subtitle: string
  lowVolumeFailCount: number
}

/**
 * Aggregate top-level Canary Status prioritizing primary/active worker models
 * (`graduation_ready` or `beads >= 10`) so a low-volume/retired model failure
 * never triggers a false red fleet-wide FAIL alarm when primary models pass.
 */
export function resolveCanarySummary(data: EvalsResponse | null | undefined): CanarySummary {
  const workers = data?.workers ?? []
  const totalBeads = data?.summary?.total_beads ?? workers.reduce((sum, w) => sum + (w.beads ?? 0), 0)
  const scoredLabel = `${totalBeads} scored ${totalBeads === 1 ? 'task' : 'tasks'}`

  if (workers.length === 0) {
    const fallbackStatus = data?.summary?.canary_status || 'NONE'
    return {
      status: fallbackStatus,
      tone: canaryTone(fallbackStatus),
      subtitle: scoredLabel,
      lowVolumeFailCount: 0,
    }
  }

  const primary = workers.filter((w) => isPrimaryWorkerModel(w))
  const lowVolume = workers.filter((w) => !isPrimaryWorkerModel(w))
  const lowVolumeFailCount = lowVolume.filter((w) => normCanary(w.canary_verdict) === 'FAIL').length

  if (primary.length > 0) {
    const primaryVerdicts = primary.map((w) => normCanary(w.canary_verdict))
    if (primaryVerdicts.includes('FAIL')) {
      return {
        status: 'FAIL',
        tone: 'risk',
        subtitle: scoredLabel,
        lowVolumeFailCount,
      }
    }
    if (primaryVerdicts.includes('WARN')) {
      return {
        status: 'WARN',
        tone: 'attn',
        subtitle: lowVolumeFailCount > 0 ? `${lowVolumeFailCount} low-n/retired fail` : scoredLabel,
        lowVolumeFailCount,
      }
    }
    if (primaryVerdicts.includes('PASS')) {
      return {
        status: 'PASS',
        tone: 'live',
        subtitle: lowVolumeFailCount > 0 ? `${lowVolumeFailCount} low-n/retired fail` : scoredLabel,
        lowVolumeFailCount,
      }
    }
    return {
      status: 'NONE',
      tone: 'muted',
      subtitle: scoredLabel,
      lowVolumeFailCount,
    }
  }

  const allVerdicts = workers.map((w) => normCanary(w.canary_verdict))
  if (lowVolumeFailCount > 0) {
    return {
      status: 'WARN',
      tone: 'attn',
      subtitle: `${lowVolumeFailCount} low-n/retired fail`,
      lowVolumeFailCount,
    }
  }
  if (allVerdicts.includes('WARN')) {
    return { status: 'WARN', tone: 'attn', subtitle: scoredLabel, lowVolumeFailCount: 0 }
  }
  if (allVerdicts.includes('PASS')) {
    return { status: 'PASS', tone: 'live', subtitle: scoredLabel, lowVolumeFailCount: 0 }
  }
  return { status: 'NONE', tone: 'muted', subtitle: scoredLabel, lowVolumeFailCount: 0 }
}

export interface EvalsVerdict {
  text: string
  tone: EvalTone
}

function formatVerdictPct(pct: number): string {
  const rounded = Math.round(pct * 10) / 10
  return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)}%`
}

/**
 * Produce a single plain-English founder bottom-line verdict comparing top primary/grad-ready
 * worker models by first-pass clean rate and 7d regressions.
 */
export function computeEvalsVerdict(data: EvalsResponse | null | undefined): EvalsVerdict {
  const workers = data?.workers ?? []
  const totalScored = data?.summary?.total_beads ?? workers.reduce((sum, w) => sum + (w.beads ?? 0), 0)

  const qualified = workers
    .filter(
      (w) =>
        isPrimaryWorkerModel(w) &&
        typeof w.first_pass_pct === 'number' &&
        Number.isFinite(w.first_pass_pct),
    )
    .sort((a, b) => {
      const aFail = normCanary(a.canary_verdict) === 'FAIL' ? 1 : 0
      const bFail = normCanary(b.canary_verdict) === 'FAIL' ? 1 : 0
      if (aFail !== bFail) return aFail - bFail

      const fpDiff = (b.first_pass_pct ?? -1) - (a.first_pass_pct ?? -1)
      if (Math.abs(fpDiff) >= 0.05) return fpDiff

      const regrDiff = (a.regressions_7d ?? 0) - (b.regressions_7d ?? 0)
      if (regrDiff !== 0) return regrDiff

      const beadsDiff = (b.beads ?? 0) - (a.beads ?? 0)
      if (beadsDiff !== 0) return beadsDiff

      return a.model.localeCompare(b.model)
    })

  if (qualified.length < 2) {
    return {
      text: `Verdict: Gathering sample size — ${totalScored} scored ${totalScored === 1 ? 'task' : 'tasks'} in window.`,
      tone: 'muted',
    }
  }

  const winner = qualified[0]
  const runnerUp = qualified[1]
  const fmtRegr = (n: number | null | undefined) => (typeof n === 'number' && Number.isFinite(n) ? String(n) : 'unknown')
  let text = `Verdict: ${winner.model} leads (${formatVerdictPct(winner.first_pass_pct!)} vs ${formatVerdictPct(runnerUp.first_pass_pct!)} 1st-pass clean, ${fmtRegr(winner.regressions_7d)} vs ${fmtRegr(runnerUp.regressions_7d)} 7d regressions).`

  const gathering = workers
    .filter(
      (w) =>
        (w.beads ?? 0) > 0 &&
        (w.beads ?? 0) < SAMPLE_CONFIDENCE_TARGET_BEADS &&
        normCanary(w.canary_verdict) !== 'FAIL',
    )
    .sort((a, b) => {
      const aNonWinner = a.model === winner.model ? 1 : 0
      const bNonWinner = b.model === winner.model ? 1 : 0
      if (aNonWinner !== bNonWinner) return aNonWinner - bNonWinner
      return (b.beads ?? 0) - (a.beads ?? 0)
    })

  if (gathering.length > 0) {
    const g = gathering[0]
    text += ` · ${g.model} still gathering sample (n=${g.beads}/${SAMPLE_CONFIDENCE_TARGET_BEADS}).`
  }

  const winnerVerdict = normCanary(winner.canary_verdict)
  const winnerRegr = typeof winner.regressions_7d === 'number' ? winner.regressions_7d : 0
  const tone: EvalTone =
    winnerVerdict === 'FAIL'
      ? 'risk'
      : winnerRegr > 0 || (winner.first_pass_pct ?? 0) < 75
        ? 'attn'
        : 'live'

  return { text, tone }
}

export function summarizeTabBadge(data: EvalsResponse | null | undefined): {
  countText: string
  tone: EvalTone
} | null {
  if (!data) return null
  const models = data.summary?.active_models ?? 0
  const calls = data.summary?.total_calls ?? 0
  if (models === 0 && calls === 0) return null
  return {
    countText: String(models),
    tone: resolveCanarySummary(data).tone,
  }
}


// --- Versioned projection helpers: weekly report, question queue, behavioral, pairing, coverage ---

/**
 * Format a weekly-report metric row without ever coercing unknown/unavailable to `0.0`.
 * - `unavailable` rate rows show `0/0 · unavailable` plus missing cohort/count.
 * - `insufficient_n` rows are labelled as such (not `0/0`).
 */
export function formatMetricValue(row: EvalsWeeklyMetricRow): string {
  const verdict = String(row.verdict || '').toLowerCase()
  const ratio =
    row.kind === 'rate'
      ? `${row.numerator ?? 0}/${row.denominator ?? 0}`
      : typeof row.n === 'number'
        ? `${row.n} ${row.n === 1 ? 'event' : 'events'}`
        : 'n/a'
  if (verdict === 'unavailable') {
    const missing = row.missing_cohort ? ` · missing ${row.missing_cohort}` : ''
    const count = typeof row.missing_count === 'number' ? ` (n=${row.missing_count})` : ''
    return `${ratio} · unavailable${missing}${count}`
  }
  if (verdict === 'insufficient_n') {
    return `insufficient n (${ratio})`
  }
  if (row.kind === 'event') {
    if (verdict === 'no_change' && (row.n ?? 0) === 0) return 'no events'
    return typeof row.n === 'number' ? `${row.n} ${row.n === 1 ? 'event' : 'events'}` : ratio
  }
  if (typeof row.rate === 'number' && Number.isFinite(row.rate)) {
    return `${(row.rate * 100).toFixed(1)}% (${ratio})`
  }
  return `${ratio} · unavailable`
}

export function metricVerdictTone(verdict: string | null | undefined): EvalTone {
  const v = String(verdict || '').toLowerCase()
  if (v === 'improved') return 'live'
  if (v === 'regressed') return 'risk'
  if (v === 'unavailable' || v === 'insufficient_n') return 'muted'
  return 'attn'
}

export interface FounderQuestionQueue {
  items: EvalsFounderQuestion[]
  cap: number
  deferredCount: number
}

/**
 * Finder-facing unresolved judgment questions, capped at 5 (fleet-wide, per week).
 * The deferred count always reflects questions beyond the cap, never dropped silently.
 */
export function deriveFounderQueue(data: EvalsResponse | null | undefined): FounderQuestionQueue {
  const cap = data?.founder_questions_cap ?? data?.weekly_report?.founder_questions_cap ?? 5
  const raw = data?.founder_questions ?? data?.weekly_report?.founder_questions ?? []
  const unresolved = raw.filter((q) => String(q.status || 'unresolved') === 'unresolved')
  const overflow = Math.max(0, unresolved.length - cap)
  const declared = data?.founder_questions_deferred_count ?? data?.weekly_report?.founder_questions_deferred_count ?? 0
  return {
    items: unresolved.slice(0, cap),
    cap,
    deferredCount: Math.max(declared, overflow),
  }
}

const OPTIONAL_PROJECTION_SECTIONS = new Set([
  'weekly_report',
  'founder_questions',
  'pairing',
  'lead_overhead',
  'clobber_events',
])

/** Genuine coverage/data-quality errors; placeholder banners for unproduced optional sections are ignored. */
export function deriveCoverageBanners(data: EvalsResponse | null | undefined): EvalsCoverageBanner[] {
  if (!data) return []
  if (data.coverage_banners && data.coverage_banners.length > 0) {
    return data.coverage_banners.filter(
      (banner) =>
        !(banner.reason === 'missing_section' && OPTIONAL_PROJECTION_SECTIONS.has(banner.source)),
    )
  }
  const banners: EvalsCoverageBanner[] = []
  if (!data.sources?.routing?.configured) {
    banners.push({ source: 'routing', reason: 'not_configured', detail: 'No routing telemetry directory configured.' })
  }
  if (!data.sources?.ledger?.configured) {
    banners.push({ source: 'ledger', reason: 'not_configured', detail: 'No eval ledger file found.' })
  }
  const summarySrc = data.sources?.summary
  if (summarySrc?.configured && !summarySrc.used) {
    banners.push({
      source: 'summary',
      reason: summarySrc.fallback_reason || 'unavailable',
      detail: `summary.json not used (${summarySrc.fallback_reason || 'unavailable'}); falling back to the raw ledger.`,
    })
  }
  const coverage = data.coverage
  if (coverage && !coverage.complete) {
    const missing = coverage.repos.filter((r) => !r.covered).map((r) => r.repo)
    banners.push({
      source: 'coverage',
      reason: 'repos_not_covered',
      detail: `${coverage.repos_covered}/${coverage.repos_declared} repos covered` + (missing.length ? `; missing: ${missing.join(', ')}` : ''),
    })
  }
  if ((data.summary?.first_pass_pending ?? 0) > 0) {
    banners.push({ source: 'first_pass', reason: 'pending', detail: `${data.summary.first_pass_pending} merged task(s) have unknown first-pass outcome (excluded from the rate).` })
  }
  return banners
}

/** Content-free behavioral scan summary checks: incomplete scans and unavailable sources. */
export function behavioralUnavailableSources(findings: EvalsBehavioralFindings | null | undefined): string[] {
  if (!findings) return []
  return findings.sources.filter((s) => s.available === null || s.available === 0 || s.scanned === 0).map((s) => s.kind)
}

export function formatTurns(n: number | null | undefined): string {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '—'
  return n.toLocaleString()
}

export function pairingRole(data: EvalsPairing | null | undefined, role: string): EvalsPairingRole | null {
  return data?.roles?.find((r) => r.role === role) ?? null
}

/** Render paired turns/time without ever rendering a missing value as 0. */
export function formatPairingRole(role: EvalsPairingRole | null | undefined): string {
  if (!role) return '—'
  const turns = typeof role.turns_total === 'number' ? `${role.turns_total.toLocaleString()} turns` : 'turns unknown'
  const dur = formatDurationCompact(role.duration_s_total)
  return `${turns} · ${dur}`
}
