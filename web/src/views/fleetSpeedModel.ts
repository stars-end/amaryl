/**
 * Fleet -> Shipping Speed: pure model over the pre-computed shipping snapshot
 * (`schema_version: 1`, served by `/api/shipping-speed`).
 *
 * Nothing here recomputes a status or a threshold: the collector already did
 * that, so every tone and every reason on screen is read from the snapshot.
 * A missing number is `unknown`, never a zero. Field names are the contract's
 * own snake_case keys so the UI can never drift from the data.
 */

import type { ShippingSpeedPrimitive, ShippingSpeedResponse, ShippingSpeedSnapshot } from '../types'

export type SpeedWindow = '24h' | '72h' | '7d'
export type SpeedStatus = 'ok' | 'warn' | 'red' | 'unknown'
export type SpeedTone = 'live' | 'attn' | 'risk' | 'muted'
export type PrimitiveName = keyof ShippingSpeedSnapshot['primitives']

export const SPEED_WINDOWS: readonly SpeedWindow[] = ['24h', '72h', '7d']

export const WINDOW_LABELS: Record<SpeedWindow, string> = {
  '24h': '24h',
  '72h': '72h',
  '7d': '7d',
}

export const PRIMITIVE_LABELS: Record<PrimitiveName, string> = {
  waterfall: 'End-to-End Stage Waterfall',
  ci_burn: 'Top-N CI Burn & Slowest Steps',
  queue_capacity: 'Queue vs Capacity',
  friction: 'Top-N Orchestration & Harness Friction',
  control_plane: 'Control-Plane Golden Signals',
}

/** In reading order: the order the five primitives are always shown in. */
export const PRIMITIVE_ORDER: readonly PrimitiveName[] = [
  'waterfall',
  'ci_burn',
  'queue_capacity',
  'friction',
  'control_plane',
]

export const STAGE_ORDER = ['coding', 'ci', 'merge', 'deploy'] as const
export type StageName = (typeof STAGE_ORDER)[number]
export const STAGE_LABELS: Record<StageName, string> = {
  coding: 'Coding',
  ci: 'CI',
  merge: 'Merge',
  deploy: 'Deploy',
}

const STATUS_RANK: Record<SpeedStatus, number> = { ok: 0, unknown: 1, warn: 2, red: 3 }

/** The part after the last dot of a `primitive.metric` key. */
function lastSegment(key: string): string {
  const i = key.lastIndexOf('.')
  return i === -1 ? key : key.slice(i + 1)
}

/** `unknown` for a missing number, `String` for a real one (so a real 0 stays 0). */
export function unknown(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'unknown'
  return String(value)
}

/** A metric from a primitive, or `null` when the snapshot has no number for it. */
export function metricValue(prim: ShippingSpeedPrimitive | null | undefined, key: string): number | null {
  const raw = prim?.metrics?.[key]
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : null
}

export function speedBadgeVariant(status: SpeedStatus | null | undefined): 'live' | 'attn' | 'risk' | 'secondary' {
  if (status === 'ok') return 'live'
  if (status === 'warn') return 'attn'
  if (status === 'red') return 'risk'
  return 'secondary'
}

/** A dot colour class per status, from the shared design tokens only. */
export function statusDotClass(status: SpeedStatus | null | undefined): string {
  if (status === 'ok') return 'bg-[var(--color-live)]'
  if (status === 'warn') return 'bg-[var(--color-attn)]'
  if (status === 'red') return 'bg-[var(--color-risk)]'
  return 'bg-muted-foreground/60'
}

export interface Bottleneck {
  name: PrimitiveName
  primitive: ShippingSpeedPrimitive
}

/**
 * The one primitive to name in the top banner: the worst known status, ties
 * broken by reading order so it is deterministic. `null` when nothing is known
 * to be wrong (all ok, or everything unknown).
 */
export function bottleneck(res: ShippingSpeedResponse | null): Bottleneck | null {
  const prims = res?.snapshot?.primitives
  if (!prims) return null
  let worst: Bottleneck | null = null
  for (const name of PRIMITIVE_ORDER) {
    const prim = prims[name]
    if (!prim) continue
    if (prim.status !== 'warn' && prim.status !== 'red') continue
    if (!worst || STATUS_RANK[prim.status] > STATUS_RANK[worst.primitive.status]) worst = { name, primitive: prim }
  }
  return worst
}

/**
 * The banner status: the worst known primitive status when the snapshot carries
 * any, otherwise the snapshot's own top-level `status`. Derived from the
 * primitives first so a stale top-level field can never hide (or invent) a
 * bottleneck; `unknown` when every primitive is unknown.
 */
export function bannerStatus(res: ShippingSpeedResponse | null): SpeedStatus {
  const prims = res?.snapshot?.primitives
  if (prims && Object.keys(prims).length > 0) {
    let worst: SpeedStatus = 'unknown'
    let anyKnown = false
    for (const name of PRIMITIVE_ORDER) {
      const status = prims[name]?.status
      if (status === 'ok' || status === 'warn' || status === 'red') {
        anyKnown = true
        if (STATUS_RANK[status] > STATUS_RANK[worst] || worst === 'unknown') worst = status
      }
    }
    if (anyKnown) return worst
  }
  const top = res?.snapshot?.status
  return top === 'ok' || top === 'warn' || top === 'red' ? top : 'unknown'
}

/** Assumed unit when the backend did not attach one to a reason. */
const DEFAULT_REASON_UNIT = 'count'

/**
 * Units for reason rules, mirroring the backend's explicit metric definitions
 * for snapshots that predate the per-reason `unit` field. Every rule the live
 * dx-shipping-speed collector emits is listed explicitly (counts, ratios,
 * percents, USD/day, MB, ms, scores and durations alike), never guessed from a
 * name suffix. Unknown rules still render as plain numbers.
 */
const REASON_RULE_UNITS: Readonly<Record<string, string>> = {
  amaryl_p95_ms: 'milliseconds',
  anomalies: 'count',
  blocked_pct: 'percent',
  ci_burn_repo_unavailable: 'count',
  ci_burn_usd_per_day: 'usd_per_day',
  clean_dirty_penalty: 'seconds',
  collector_error: 'count',
  daemons_unhealthy: 'count',
  deadline_timeout: 'count',
  first_pass_clean_below: 'ratio',
  friction_backfilling: 'percent',
  insufficient_merged_samples: 'count',
  max_restarts_24h: 'count',
  max_rss_mb: 'megabytes',
  no_ci_runs: 'count',
  no_control_samples: 'count',
  no_friction_samples: 'count',
  no_queue_samples: 'count',
  oldest_open_pr_age: 'seconds',
  pool_saturated: 'count',
  queued_while_busy: 'count',
  source_unavailable: 'count',
  stale_in_progress: 'count',
  thrash_top_score: 'score',
  ttm_p90: 'seconds',
  unit_fail_pct_max: 'percent',
  worker_tool_errors: 'count',
  zero_worker_pct: 'percent',
  // older fixture spellings and adjacent metric definitions
  clean_dirty_penalty_s: 'seconds',
  first_pass_clean: 'ratio',
  oldest_open_pr_age_s: 'seconds',
  ttm_p50: 'seconds',
  ttm_p50_s: 'seconds',
  ttm_p90_s: 'seconds',
  unit_duration_p90_max: 'seconds',
  unit_duration_p90_max_s: 'seconds',
  std_minutes: 'minutes',
  slim_minutes: 'minutes',
  runner_minutes: 'minutes',
}

function reasonRuleStem(rule: string): string {
  return rule.replace(/_(warn|red)$/, '')
}

/** The metric unit for a status reason: the backend's `unit`, else the rule definition. */
export function reasonUnit(reason: { rule: string; unit?: string | null }): string {
  if (typeof reason.unit === 'string' && reason.unit.trim()) return reason.unit.trim().toLowerCase()
  return REASON_RULE_UNITS[reasonRuleStem(reason.rule)] ?? DEFAULT_REASON_UNIT
}

function formatDurationReason(value: number): string {
  if (Math.abs(value) >= 3600) return `${(value / 3600).toFixed(1)}h`
  if (Math.abs(value) >= 60) return `${(value / 60).toFixed(0)}m`
  return Number.isInteger(value) ? String(value) : value.toFixed(1)
}

function formatPlainReason(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1)
}

function formatPercentReason(value: number): string {
  return `${value.toFixed(1)}%`
}

function formatRatioReason(value: number): string {
  return `${(value * 100).toFixed(0)}%`
}

function formatUsdPerDayReason(value: number): string {
  const sign = value < 0 ? '-' : ''
  return `${sign}$${Math.abs(value).toFixed(2)}/d`
}

function formatMegabytesReason(value: number): string {
  return `${Math.round(value)} MB`
}

/**
 * Format a reason value in the metric's own unit. Non-numeric and non-finite
 * values are rendered raw (a string observed value is never passed to
 * `toFixed`); only time units become durations.
 */
export function formatReasonValue(value: unknown, unit: string): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return value === null || value === undefined ? 'unknown' : String(value)
  }
  switch (unit) {
    case 'seconds':
    case 'second':
    case 'sec':
    case 's':
    case 'duration':
      return formatDurationReason(value)
    case 'minutes':
    case 'minute':
    case 'min':
      return formatDurationReason(value * 60)
    case 'milliseconds':
    case 'ms':
      return formatMs(value)
    case 'percent':
      return formatPercentReason(value)
    case 'ratio':
    case 'fraction':
      return formatRatioReason(value)
    case 'usd_per_day':
      return formatUsdPerDayReason(value)
    case 'megabytes':
    case 'mb':
      return formatMegabytesReason(value)
    case 'score':
      return formatPlainReason(value)
    case 'count':
    default:
      return formatPlainReason(value)
  }
}

/** Below-threshold rules compare the other way round; every other rule is a lower bound. */
function reasonComparator(rule: string): string {
  return reasonRuleStem(rule).endsWith('_below') ? '≤' : '≥'
}

/**
 * One line explaining a non-ok status from `status_reasons`. A rule with a
 * threshold reads `rule observed ≥ threshold` (or `≤` for a `_below_` rule)
 * formatted in the metric's unit; a source rule (`threshold: null`) reads as
 * the human form of its rule id.
 */
export function reasonText(prim: ShippingSpeedPrimitive | null | undefined): string {
  const reasons = asArray<NonNullable<ShippingSpeedPrimitive['status_reasons']>[number]>(prim?.status_reasons)
  if (reasons.length === 0) return prim?.status === 'ok' ? '' : 'no reasons reported'
  const parts = reasons.map((r) => {
    if (r.threshold === null || r.threshold === undefined) return reasonRuleLabel(r.rule)
    const unit = reasonUnit(r)
    return `${r.rule} ${formatReasonValue(r.observed, unit)} ${reasonComparator(r.rule)} ${formatReasonValue(r.threshold, unit)}`
  })
  return parts.join(' · ')
}

const RULE_LABELS: Record<string, string> = {
  source_unavailable: 'source unavailable',
  no_queue_samples: 'no queue samples',
  no_ci_runs: 'no CI runs',
  no_pr_check_runs: 'no PR check runs',
  no_deploy_duration: 'no deploy duration',
  insufficient_merged_samples: 'insufficient merged samples',
  deadline_timeout: 'collector deadline timeout',
  collector_error: 'collector error',
}

export function reasonRuleLabel(rule: string | null | undefined): string {
  if (!rule) return 'unavailable'
  return RULE_LABELS[rule] ?? rule.replace(/_/g, ' ')
}

/**
 * True when a primitive carries anything worth a panel: a metric, a top-N list,
 * a unit/daemon row or a known status. An all-unknown primitive has none.
 */
export function hasPrimitiveData(prim: ShippingSpeedPrimitive | null | undefined): boolean {
  if (!prim) return false
  if (prim.status === 'ok' || prim.status === 'warn' || prim.status === 'red') return true
  const metrics = prim.metrics
  if (metrics && Object.values(metrics).some((v) => typeof v === 'number' && Number.isFinite(v))) return true
  const lists: unknown[] = [
    prim.top_workflows,
    prim.slowest_steps,
    prim.top_blocking_shells,
    prim.top_worker_tool_errors,
    prim.top_anomalies,
    prim.top_synthetic_wakes,
    prim.top_thrashing_beads,
    prim.units,
    prim.daemons,
    prim.amaryl_api_p95,
    (prim as { repos?: unknown[] }).repos,
  ]
  if (lists.some((list) => Array.isArray(list) && list.length > 0)) return true
  // The live producer reports synthetic wakes as an object, not an array.
  const wakes = prim.top_synthetic_wakes
  return Boolean(wakes && typeof wakes === 'object' && !Array.isArray(wakes) && (wakes.count != null || wakes.total != null || asArray(wakes.top_sessions).length > 0 || asArray(wakes.sessions).length > 0))
}

/** The primitive's own status for its panel header. */
export function panelStatus(res: ShippingSpeedResponse | null, name: PrimitiveName): SpeedStatus {
  const status = res?.snapshot?.primitives?.[name]?.status
  return status === 'ok' || status === 'warn' || status === 'red' ? status : 'unknown'
}

export interface WindowMetric {
  current: number | null
  prior: number | null
  delta: number | null
}

/** Current, prior and delta for a history key (`primitive.metric`) in the selected window. */
export function windowMetrics(
  res: ShippingSpeedResponse | null,
  key: string,
): WindowMetric | null {
  const rollup = res?.available ? res.window_rollup : null
  if (!rollup || !res?.snapshot) return null
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
  const priorMetrics = rollup.prior?.metrics ?? {}
  const current = num(rollup.metrics?.[key])
  const prior = num(priorMetrics?.[key])
  const deltaRaw = rollup.delta?.[key]
  const delta = num(deltaRaw) ?? (current !== null && prior !== null ? current - prior : null)
  if (current === null && prior === null && delta === null) return null
  return { current, prior, delta }
}

/** Keys that appear in the window rollup, in the collector's order. */
export function windowMetricKeys(res: ShippingSpeedResponse | null): string[] {
  const metrics = res?.available && res.snapshot ? res.window_rollup?.metrics : null
  if (!metrics) return []
  return Object.keys(metrics)
}

/** A rise is bad for durations and counts, a fall is bad for a rate that should be high. */
const HIGHER_IS_BETTER = new Set(['first_pass_clean_pct', 'free_slots', 'active_workers'])

export function deltaTone(key: string, delta: number | null): SpeedTone {
  if (delta === null || delta === undefined || !Number.isFinite(delta) || delta === 0) return 'muted'
  const tail = lastSegment(key)
  const rising = delta > 0
  const bad = HIGHER_IS_BETTER.has(tail) ? !rising : rising
  return bad ? 'risk' : 'live'
}

export function formatSeconds(seconds: number | null | undefined): string {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds)) return 'unknown'
  if (seconds < 60) return `${Math.round(seconds)}s`
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`
  if (seconds < 86400) return `${(seconds / 3600).toFixed(1)}h`
  return `${(seconds / 86400).toFixed(1)}d`
}

/** A signed delta for a `primitive.metric` key, in that metric's own unit. */
export function formatSigned(delta: number | null | undefined, key: string): string {
  if (typeof delta !== 'number' || !Number.isFinite(delta)) return 'unknown'
  const tail = lastSegment(key)
  const sign = delta > 0 ? '+' : delta < 0 ? '-' : ''
  const abs = Math.abs(delta)
  if (tail.endsWith('_s') || tail.endsWith('_age_s')) {
    if (abs < 60) return `${sign}${Math.round(abs)}s`
    if (abs < 3600) return `${sign}${Math.round(abs / 60)}m`
    return `${sign}${(abs / 3600).toFixed(1)}h`
  }
  if (tail === 'first_pass_clean_pct') return `${sign}${(abs * 100).toFixed(0)}pt`
  if (tail === 'gross_usd_per_day') return `${sign}$${abs.toFixed(2)}`
  if (tail.endsWith('_pct')) return `${sign}${abs.toFixed(1)}pt`
  const text = Number.isInteger(abs) ? String(abs) : abs.toFixed(1)
  return `${sign}${text}`
}

export interface StageRow {
  name: StageName
  label: string
  p50_s: number | null
  p90_s: number | null
  n: number | null
  status: SpeedStatus | null
  reason: string | null
}

/** The four waterfall stages in order, straight from a `stages` object (aggregate or one repo). */
export function stageDurations(stages: Record<string, unknown> | null | undefined): Record<StageName, StageRow> {
  const out = {} as Record<StageName, StageRow>
  for (const name of STAGE_ORDER) {
    const raw = (stages?.[name] ?? null) as Record<string, unknown> | null
    const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
    out[name] = {
      name,
      label: STAGE_LABELS[name],
      p50_s: num(raw?.p50_s),
      p90_s: num(raw?.p90_s),
      n: num(raw?.n),
      status: (raw?.status as SpeedStatus | null) ?? null,
      reason: typeof raw?.reason === 'string' ? raw.reason : null,
    }
  }
  return out
}

/** The widest p50 across stages, so every waterfall bar shares one scale. */
export function waterfallScale(rows: Record<StageName, StageRow> | null): number {
  if (!rows) return 1
  const max = Math.max(0, ...STAGE_ORDER.map((s) => rows[s].p50_s ?? 0))
  return max > 0 ? max : 1
}

/**
 * Runtime guard for every top-N list: a producer field that drifts from an
 * array (object/string/null) degrades to an empty list instead of throwing.
 */
export function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : []
}

export interface SourceError {
  source: string
  message: string | null
}

/**
 * `source_errors` accepts both shapes: the live producer's `dict[str, str]`
 * (`{"worker_db": "missing"}`) and the legacy `string[]` (`["worker_db"]`).
 */
export function sourceErrorList(prim: ShippingSpeedPrimitive | null | undefined): SourceError[] {
  const raw = prim?.source_errors
  if (Array.isArray(raw)) {
    return raw.filter((item): item is string => typeof item === 'string').map((source) => ({ source, message: null }))
  }
  if (raw && typeof raw === 'object') {
    return Object.entries(raw as Record<string, unknown>).map(([source, message]) => ({
      source,
      message: typeof message === 'string' ? message : message == null ? null : String(message),
    }))
  }
  return []
}

/** True when the source named `key` reported an error (safely checks dict keys and legacy arrays). */
export function hasSourceError(prim: ShippingSpeedPrimitive | null | undefined, key: string): boolean {
  return sourceErrorList(prim).some((entry) => entry.source === key)
}

/** `source_errors` rendered as one muted suffix, e.g. `source: worker_db: missing`. */
export function sourceErrorsText(prim: ShippingSpeedPrimitive | null | undefined): string {
  const errors = sourceErrorList(prim)
  if (errors.length === 0) return ''
  return `source: ${errors.map((entry) => (entry.message ? `${entry.source}: ${entry.message}` : entry.source)).join(', ')}`
}

export interface SyntheticWakeSessionRow {
  session: string
  count: number
}

export interface SyntheticWakeSummary {
  total: number | null
  sessions: SyntheticWakeSessionRow[]
}

function wakeSession(raw: unknown): SyntheticWakeSessionRow | null {
  if (!raw || typeof raw !== 'object') return null
  const row = raw as Record<string, unknown>
  const session = typeof row.session === 'string' ? row.session : typeof row.ref === 'string' ? row.ref : ''
  if (!session) return null
  const count = typeof row.count === 'number' && Number.isFinite(row.count) ? row.count : 0
  return { session, count }
}

/**
 * Normalizes `top_synthetic_wakes`: the live producer shape is
 * `{ count, top_sessions: [{ session, count }] }`; the legacy shape was
 * `Array<{ total, sessions: [{ ref, count }] }>`. `null` means not reported.
 */
export function syntheticWakeSummary(prim: ShippingSpeedPrimitive | null | undefined): SyntheticWakeSummary | null {
  const raw: unknown = prim?.top_synthetic_wakes
  if (raw === null || raw === undefined) return null
  if (Array.isArray(raw)) {
    let total: number | null = null
    const sessions: SyntheticWakeSessionRow[] = []
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue
      const row = item as Record<string, unknown>
      if (typeof row.total === 'number' && Number.isFinite(row.total)) total = (total ?? 0) + row.total
      for (const rawSession of asArray<unknown>(row.sessions)) {
        const session = wakeSession(rawSession)
        if (session) sessions.push(session)
      }
    }
    return { total: total ?? 0, sessions }
  }
  if (typeof raw === 'object') {
    const row = raw as Record<string, unknown>
    const rawTotal = typeof row.count === 'number' ? row.count : typeof row.total === 'number' ? row.total : null
    const total = rawTotal !== null && Number.isFinite(rawTotal) ? rawTotal : null
    const rawSessions = Array.isArray(row.top_sessions) ? row.top_sessions : asArray<unknown>(row.sessions)
    const sessions: SyntheticWakeSessionRow[] = []
    for (const rawSession of rawSessions) {
      const session = wakeSession(rawSession)
      if (session) sessions.push(session)
    }
    return { total, sessions }
  }
  return null
}

export interface ThrashingBeadRow {
  id: string
  repo: string | null
  score: number | null
  ci_red_runs: number | null
  resumes: number | null
  max_turns: number | null
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * Normalizes `top_thrashing_beads`: live rows carry `bead_id` (plus repo,
 * ci_red_runs, resumes, max_turns, score); legacy rows carried `bead`.
 */
export function thrashingBeads(prim: ShippingSpeedPrimitive | null | undefined): ThrashingBeadRow[] {
  const rows: ThrashingBeadRow[] = []
  for (const item of asArray<unknown>(prim?.top_thrashing_beads)) {
    if (!item || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    const id = typeof row.bead_id === 'string' ? row.bead_id : typeof row.bead === 'string' ? row.bead : ''
    if (!id) continue
    rows.push({
      id,
      repo: typeof row.repo === 'string' ? row.repo : null,
      score: finiteNumber(row.score),
      ci_red_runs: finiteNumber(row.ci_red_runs),
      resumes: finiteNumber(row.resumes),
      max_turns: finiteNumber(row.max_turns),
    })
  }
  return rows
}

export function formatMs(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return 'unknown'
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`
}

export function formatUsd(cost: number | null | undefined): string {
  if (typeof cost !== 'number' || !Number.isFinite(cost)) return 'unknown'
  return cost < 0.01 ? `$${cost.toFixed(4)}` : `$${cost.toFixed(2)}`
}

/** A 0-1 fraction as a percentage; `unknown` for null. A real 0 stays `0%`. */
export function formatFraction(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'unknown'
  return `${(value * 100).toFixed(0)}%`
}

/** A human label for a `primitive.metric` key. */
export function metricLabel(key: string): string {
  const tail = lastSegment(key)
  return tail
    .replace(/_pct$/g, ' %')
    .replace(/_p50_s$/g, ' p50')
    .replace(/_p90_s$/g, ' p90')
    .replace(/_age_s$/g, ' age')
    .replace(/_s$/g, '')
    .replace(/_/g, ' ')
    .replace(/^./, (c) => c.toUpperCase())
}

/** The "not available" sentence for a missing/corrupt snapshot, from the server's reason. */
export function unavailableText(res: ShippingSpeedResponse | null): string {
  if (!res) return 'Loading shipping speed…'
  if (res.available) return ''
  switch (res.reason) {
    case 'missing':
      return 'Shipping speed is not available yet: no snapshot has been written. The collector writes one every 15 minutes once installed.'
    case 'corrupt':
      return 'Shipping speed is not available: the snapshot file could not be read. It is re-read on the next refresh.'
    case 'unsupported_schema':
      return 'Shipping speed is not available: the snapshot was written in a newer format than this Amaryl reads.'
    default:
      return 'Shipping speed is not available.'
  }
}
