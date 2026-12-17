import type {
  CanaryVerdict,
  EvalsBehavioralFindings,
  EvalsCoverageBanner,
  EvalsFounderQuestion,
  EvalsPairing,
  EvalsPairingRole,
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

const UNPRODUCED_SECTION_ORDER = [
  'weekly_report',
  'founder_questions',
  'behavioral_findings',
  'pairing',
  'coverage',
] as const

const UNPRODUCED_SECTION_LABELS: Record<string, string> = {
  weekly_report: 'weekly report',
  founder_questions: 'founder questions',
  behavioral_findings: 'behavioral findings',
  pairing: 'pairing',
  coverage: 'coverage',
}

export function unproducedSectionLabel(section: string): string {
  return UNPRODUCED_SECTION_LABELS[section] ?? section.replace(/_/g, ' ')
}

/** Optional projection sections the producer has not emitted yet: collapsed into one muted line. */
export function deriveUnproducedSections(data: EvalsResponse | null | undefined): string[] {
  if (!data) return []
  const found = new Set<string>()
  for (const banner of data.coverage_banners ?? []) {
    if (banner.reason === 'missing_section') found.add(banner.source)
  }
  if (!data.weekly_report) found.add('weekly_report')
  const founderQuestions = data.founder_questions ?? data.weekly_report?.founder_questions ?? []
  const founderDeferred =
    data.founder_questions_deferred_count ?? data.weekly_report?.founder_questions_deferred_count ?? 0
  if (founderQuestions.length === 0 && founderDeferred === 0) found.add('founder_questions')
  if (!data.behavioral_findings) found.add('behavioral_findings')
  if (!data.pairing || data.pairing.available === false) found.add('pairing')
  if (!data.coverage) found.add('coverage')
  const ordered = UNPRODUCED_SECTION_ORDER.filter((section) => found.has(section))
  const extras = [...found].filter((section) => !(UNPRODUCED_SECTION_ORDER as readonly string[]).includes(section))
  return [...ordered, ...extras]
}

/** Genuine coverage/data-quality errors: missing optional sections are collapsed separately. */
export function deriveCoverageBanners(data: EvalsResponse | null | undefined): EvalsCoverageBanner[] {
  if (!data) return []
  if (data.coverage_banners && data.coverage_banners.length > 0) {
    return data.coverage_banners.filter((banner) => banner.reason !== 'missing_section')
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
