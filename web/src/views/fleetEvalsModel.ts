import type {
  CanaryVerdict,
  EvalsResponse,
  EvalsRoleFilter,
  EvalsSeriesPoint,
  EvalsTelemetryRow,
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
  let text = `Verdict: ${winner.model} leads (${formatVerdictPct(winner.first_pass_pct!)} vs ${formatVerdictPct(runnerUp.first_pass_pct!)} 1st-pass clean, ${winner.regressions_7d} vs ${runnerUp.regressions_7d} 7d regressions).`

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
  const tone: EvalTone =
    winnerVerdict === 'FAIL'
      ? 'risk'
      : winner.regressions_7d > 0 || (winner.first_pass_pct ?? 0) < 75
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
