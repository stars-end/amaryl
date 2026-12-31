import { useMemo, useState } from 'react'
import { Activity, Clock, Cpu, Gauge, ListChecks, RefreshCw, ScanSearch, ShieldCheck, Terminal } from 'lucide-react'
import { Area, AreaChart, Bar, BarChart, CartesianGrid, XAxis, YAxis } from 'recharts'
import { ListSkeleton } from '../components/issues/EmptyState'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader } from '@/components/ui/card'
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from '@/components/ui/chart'
import { Progress } from '@/components/ui/progress'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { cn } from '@/lib/utils'
import { FLEET_CONTENT_CAP } from '../lib/layoutCaps'
import type {
  EvalsResponse,
  EvalsRoleFilter,
  EvalsWindow,
  EvalsWorkerScorecard,
} from '../types'
import { formatPT, formatPTTooltip } from '../utils/time'
import { formatCompactCount } from './fleetUsageModel'
import {
  buildSparkline,
  behavioralUnavailableSources,
  canaryTone,
  churnCoverage,
  churnTone,
  computeEvalsVerdict,
  defectEscapeTone,
  deriveCoverageBanners,
  deriveFounderQueue,
  errorRateTone,
  formatChurnDetail,
  formatMetricValue,
  formatPairingRole,
  formatSteersPer10,
  formatTurns,
  founderSteerTone,
  icDriftTone,
  leadDefectEscapeDetail,
  leadFounderSteeringDetail,
  leadIcDriftDetail,
  metricVerdictTone,
  pairingRole,
  EVAL_ROLES,
  EVAL_WINDOWS,
  filterTelemetryRows,
  firstPassTone,
  coverageDimensionTitle,
  coverageReasonText,
  coverageStatusLabel,
  coverageStatusTone,
  evalsCoverageStatus,
  formatCostPerOutcome,
  formatCoverageDimensionValue,
  formatCoverageLabel,
  formatDurationCompact,
  formatLatencyMs,
  formatOutcomesPerWorkerHour,
  formatRequestsPerOutcome,
  orderedCoverageDimensionNames,
  policyArmText,
  policyEconomicsBlockedReason,
  policyMetricBlockedReason,
  policyRevisionText,
  policySourceText,
  type EvalsPolicyEconomicsExtended,
  formatPct,
  formatRatePct,
  formatTps,
  formatUsd,
  resolveCanarySummary,
  roleBadgeLabels,
  type EvalTone,
} from './fleetEvalsModel'

interface FleetEvalsViewProps {
  data: EvalsResponse | null
  window: EvalsWindow
  loading: boolean
  refreshing: boolean
  error: string | null
  onChangeWindow: (window: EvalsWindow) => void
  onRefresh: (force?: boolean) => void
}

const telemetryChartConfig: ChartConfig = {
  tps: {
    label: 'Decode TPS',
    color: 'var(--chart-1)',
  },
  ttft: {
    label: 'TTFT (ms)',
    color: 'var(--chart-3)',
  },
}

const leadSpeedChartConfig: ChartConfig = {
  tps: {
    label: 'Decode TPS',
    color: 'var(--chart-1)',
  },
}

function toneToBadgeVariant(tone: EvalTone): 'live' | 'attn' | 'risk' | 'secondary' {
  if (tone === 'live') return 'live'
  if (tone === 'attn') return 'attn'
  if (tone === 'risk') return 'risk'
  return 'secondary'
}

function toneToTextClass(tone: EvalTone): string {
  if (tone === 'live') return 'text-[var(--color-live)]'
  if (tone === 'attn') return 'text-[var(--color-attn)]'
  if (tone === 'risk') return 'text-destructive'
  return 'text-muted-foreground'
}

export function FleetEvalsView({
  data,
  window,
  loading,
  refreshing,
  error,
  onChangeWindow,
  onRefresh,
}: FleetEvalsViewProps) {
  const [roleFilter, setRoleFilter] = useState<EvalsRoleFilter>('all')
  const [showRepoBreakdown, setShowRepoBreakdown] = useState(false)

  const telemetryRows = useMemo(() => filterTelemetryRows(data, roleFilter), [data, roleFilter])
  const workers = data?.workers ?? []
  const leads = data?.leads ?? []
  const verdict = useMemo(() => (data ? computeEvalsVerdict(data) : null), [data])
  const canarySummary = useMemo(() => resolveCanarySummary(data), [data])
  const showLeadCost = useMemo(
    () => leads.some((l) => typeof l.cost_usd === 'number' && Number.isFinite(l.cost_usd) && l.cost_usd > 0),
    [leads],
  )
  const coverageBanners = useMemo(() => deriveCoverageBanners(data), [data])
  const coverageStatus = useMemo(() => evalsCoverageStatus(data), [data])
  const policyEcon = data?.policy_economics as EvalsPolicyEconomicsExtended | null | undefined
  const founderQueue = useMemo(() => deriveFounderQueue(data), [data])
  const weeklyReport = data?.weekly_report ?? null
  const behavioral = data?.behavioral_findings ?? null
  const pairing = data?.pairing ?? null
  const behavioralMissingSources = useMemo(() => behavioralUnavailableSources(behavioral), [behavioral])
  const hasPairing = Boolean(pairing && pairing.available !== false)
  const pairingLead = pairingRole(pairing, 'lead')
  const pairingAgy = pairingRole(pairing, 'agy')
  const pairingWorker = pairingRole(pairing, 'worker')
  const showWeeklyCard = Boolean(
    weeklyReport || founderQueue.items.length > 0 || founderQueue.deferredCount > 0,
  )

  const leadBarData = useMemo(
    () =>
      leads
        .filter((l) => (l.decode_tps_p50 ?? 0) > 0)
        .slice(0, 8)
        .map((l) => ({
          name: l.model.length > 22 ? `${l.model.slice(0, 21)}…` : l.model,
          fullName: `${l.provider} · ${l.model}`,
          tps: Math.round((l.decode_tps_p50 ?? 0) * 10) / 10,
        })),
    [leads],
  )

  if (loading && !data) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto p-5">
        <ListSkeleton />
      </div>
    )
  }

  if (error && !data) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        <div
          className="flex items-center justify-between gap-2 rounded-md border border-[var(--attn-border)] bg-[var(--attn-bg)] px-3 py-2 text-xs text-[var(--color-attn)]"
          role="alert"
        >
          <span>Could not load model evals: {error}</span>
          <Button type="button" variant="ghost" size="sm" onClick={() => onRefresh(true)}>
            Retry
          </Button>
        </div>
      </div>
    )
  }

  const summary = data?.summary
  const ledgerSrc = data?.sources?.ledger
  const routingSrc = data?.sources?.routing
  const cTone = canarySummary.tone
  const fpTone = firstPassTone(summary?.worker_first_pass_pct)

  const showWorkers = roleFilter === 'all' || roleFilter === 'worker'
  const showLeads = roleFilter === 'all' || roleFilter === 'lead'

  const renderWorkerRow = (w: EvalsWorkerScorecard, repoName?: string) => {
    const wCanaryTone = canaryTone(w.canary_verdict)
    const wFpTone = firstPassTone(w.first_pass_pct)
    const wChurnTone = churnTone(w.churn_7d_pct)
    const wChurnCov = churnCoverage(w)
    const reworkTone: EvalTone =
      w.rework_tax_avg == null
        ? 'muted'
        : w.rework_tax_avg <= 0.3
          ? 'live'
          : w.rework_tax_avg <= 0.8
            ? 'attn'
            : 'risk'
    const rowKey = repoName ? `${w.model}:${repoName}` : w.model
    return (
      <TableRow key={rowKey} className={repoName ? 'bg-muted/40' : undefined}>
        <TableCell>
          <div className="flex items-center gap-1.5">
            <span className={cn('font-mono text-xs', repoName ? 'pl-2 text-muted-foreground' : 'font-medium text-foreground')}>
              {repoName ? `↳ ${repoName}` : w.model}
            </span>
            {!repoName && w.graduation_ready && (
              <Badge variant="live" title="Meets n>=15 and >=5 substantial Beads">
                grad ready
              </Badge>
            )}
          </div>
        </TableCell>
        <TableCell className="text-right font-mono text-xs tabular-nums">
          <span>{w.beads}</span>
          <span className="ml-1 text-[11px] text-muted-foreground">
            {w.clean_100_beads}+{w.dominant_85_beads}
          </span>
        </TableCell>
        <TableCell className="text-right font-mono text-xs tabular-nums">
          {formatRatePct(w.merge_rate, 0)}
        </TableCell>
        <TableCell className="text-right font-mono text-xs tabular-nums">
          <span className={toneToTextClass(wFpTone)}>{formatPct(w.first_pass_pct)}</span>
          {w.substantial_beads > 0 && (
            <span
              className="ml-1.5 text-[11px] text-muted-foreground"
              title="Substantial PRs (>=100 LOC or >=3 files)"
            >
              Hard: {formatPct(w.substantial_first_pass_pct, 0)}
            </span>
          )}
        </TableCell>
        <TableCell className="text-right font-mono text-xs tabular-nums">
          <span className={toneToTextClass(reworkTone)}>
            {w.rework_tax_avg !== null ? w.rework_tax_avg.toFixed(2) : '—'}
          </span>
        </TableCell>
        <TableCell className="text-right font-mono text-xs tabular-nums">
          <span
            className={toneToTextClass(
              w.regressions_7d == null ? 'muted' : w.regressions_7d > 0 ? 'risk' : 'live',
            )}
          >
            {w.regressions_7d == null ? '—' : w.regressions_7d}
          </span>
        </TableCell>
        <TableCell
          className="text-right font-mono text-xs tabular-nums"
          data-testid="evals-worker-churn"
        >
          <span className={toneToTextClass(wChurnTone)} title={formatChurnDetail(w)}>
            {formatPct(w.churn_7d_pct)}
          </span>
          {typeof w.churn_7d_fix_pct === 'number' && Number.isFinite(w.churn_7d_fix_pct) && (
            <span className="ml-1.5 text-[11px] text-muted-foreground">
              fix {formatPct(w.churn_7d_fix_pct)}
            </span>
          )}
          {wChurnCov.finalized === false && wChurnCov.label && (
            <Badge
              variant="attn"
              className="ml-1.5 text-[10px]"
              title={formatChurnDetail(w)}
            >
              {wChurnCov.label}
            </Badge>
          )}
        </TableCell>
        <TableCell className="text-right font-mono text-xs tabular-nums">
          {formatDurationCompact(w.med_merge_s)}
        </TableCell>
        <TableCell className="text-right font-mono text-xs text-foreground tabular-nums">
          {formatLatencyMs(w.ttft_p50_ms)}
        </TableCell>
        <TableCell className="text-right font-mono text-xs text-foreground tabular-nums">
          {formatTps(w.decode_tps)}
        </TableCell>
        <TableCell className="text-right font-mono text-xs text-foreground tabular-nums">
          {formatPct(w.cache_hit_pct)}
        </TableCell>
        <TableCell>
          <Badge variant={toneToBadgeVariant(wCanaryTone)}>{w.canary_verdict || 'WARN'}</Badge>
        </TableCell>
      </TableRow>
    )
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-4 max-sm:p-3">
      <div className={cn('mx-auto flex flex-col gap-3.5', FLEET_CONTENT_CAP)} data-testid="fleet-content" data-fleet-view="evals">
        {error && (
          <div
            className="flex items-center justify-between gap-2 rounded-md border border-[var(--attn-border)] bg-[var(--attn-bg)] px-3 py-2 text-xs text-[var(--color-attn)]"
            role="alert"
          >
            <span>Refresh warning: {error}</span>
            <Button type="button" variant="ghost" size="sm" onClick={() => onRefresh(true)}>
              Retry
            </Button>
          </div>
        )}

        {/* Controls bar */}
        <div
          className="flex flex-wrap items-center justify-between gap-2.5"
          aria-label="Model evals controls"
        >
          <div className="flex flex-wrap items-center gap-2">
            <div
              className="inline-flex h-7 items-center rounded-md border border-border bg-muted p-0.5 max-sm:h-10"
              role="radiogroup"
              aria-label="Time window"
            >
              {EVAL_WINDOWS.map((opt) => {
                const checked = window === opt.key
                return (
                  <button
                    key={opt.key}
                    type="button"
                    role="radio"
                    aria-checked={checked}
                    onClick={() => onChangeWindow(opt.key)}
                    className={cn(
                      'inline-flex h-full cursor-pointer items-center rounded-sm px-2.5 text-xs font-medium tabular-nums transition-colors',
                      checked
                        ? 'bg-accent text-accent-foreground'
                        : 'text-muted-foreground hover:text-foreground',
                    )}
                  >
                    {opt.label}
                  </button>
                )
              })}
            </div>

            <div
              className="inline-flex h-7 items-center rounded-md border border-border bg-muted p-0.5 max-sm:h-10"
              role="radiogroup"
              aria-label="Role filter"
            >
              {EVAL_ROLES.map((opt) => {
                const checked = roleFilter === opt.key
                return (
                  <button
                    key={opt.key}
                    type="button"
                    role="radio"
                    aria-checked={checked}
                    onClick={() => setRoleFilter(opt.key)}
                    className={cn(
                      'inline-flex h-full cursor-pointer items-center rounded-sm px-2.5 text-xs font-medium transition-colors',
                      checked
                        ? 'bg-accent text-accent-foreground'
                        : 'text-muted-foreground hover:text-foreground',
                    )}
                  >
                    {opt.label}
                  </button>
                )
              })}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {routingSrc && (
              <Badge variant="outline" className="font-mono text-[11px]" title={routingSrc.path}>
                routing: {routingSrc.configured ? `${routingSrc.files_scanned} files` : 'not found'}
              </Badge>
            )}
            {ledgerSrc && (
              <Badge variant="outline" className="font-mono text-[11px]" title={ledgerSrc.path}>
                ledger: {ledgerSrc.configured ? `${ledgerSrc.row_count} beads` : 'not found'}
              </Badge>
            )}
            {data?.generated_at && (
              <Badge
                variant={data.cached ? 'secondary' : 'live'}
                className="font-mono text-[11px]"
                title={formatPTTooltip(data.generated_at) || undefined}
              >
                {data.cached ? 'cached' : 'fresh'} · {formatPT(data.generated_at)}
              </Badge>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onRefresh(true)}
              disabled={refreshing}
              title="Bypass 120s cache and reload evals"
            >
              <RefreshCw size={11} className={refreshing ? 'animate-spin' : undefined} />
              <span>{refreshing ? 'Refreshing' : 'Refresh'}</span>
            </Button>
          </div>
        </div>

        {/* Plain-English Founder Verdict Banner */}
        {verdict && (
          <div
            data-testid="evals-verdict-banner"
            className={cn(
              'flex items-center gap-2 rounded-md border px-3 py-2 text-xs leading-4.5',
              verdict.tone === 'live'
                ? 'border-[var(--color-live)]/30 bg-[var(--live-bg)] text-foreground'
                : verdict.tone === 'attn'
                  ? 'border-[var(--attn-border)] bg-[var(--attn-bg)] text-foreground'
                  : verdict.tone === 'risk'
                    ? 'border-[var(--risk-border)] bg-[var(--risk-bg)] text-foreground'
                    : 'border-border bg-muted/60 text-muted-foreground',
            )}
          >
            <span
              className={cn(
                'size-1.5 shrink-0 rounded-full',
                verdict.tone === 'live'
                  ? 'bg-[var(--color-live)]'
                  : verdict.tone === 'attn'
                    ? 'bg-[var(--color-attn)]'
                    : verdict.tone === 'risk'
                      ? 'bg-destructive'
                      : 'bg-muted-foreground/55',
              )}
              aria-hidden
            />
            <span className="min-w-0 flex-1 font-medium text-foreground/90">{verdict.text}</span>
          </div>
        )}

        {/* Missing-source / coverage banners */}
        {coverageBanners.length > 0 && (
          <div
            data-testid="evals-coverage-banners"
            className="flex flex-col gap-1.5 rounded-md border border-[var(--attn-border)] bg-[var(--attn-bg)] px-3 py-2 text-xs"
            role="status"
          >
            <div className="flex items-center gap-1.5 font-medium text-foreground">
              <ListChecks size={13} className="text-[var(--color-attn)]" />
              <span>Coverage &amp; missing sources</span>
              <Badge variant="outline" className="font-mono text-[10px]">
                {coverageBanners.length}
              </Badge>
            </div>
            <ul className="flex flex-col gap-1">
              {coverageBanners.map((b) => (
                <li
                  key={`${b.source}:${b.reason}`}
                  data-testid="evals-coverage-banner"
                  className="flex flex-wrap items-center gap-1.5 text-[11px] leading-4 text-muted-foreground"
                >
                  <Badge variant="outline" className="font-mono text-[10px]">
                    {b.source}
                  </Badge>
                  <span className="text-foreground">{b.detail}</span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* Top KPI strip */}
        <section
          className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-5"
          aria-label="Model eval summary"
        >
          <Card className="px-3 py-2.5">
            <span className="text-[11px] font-medium text-muted-foreground">Active Models</span>
            <span className="mt-0.5 font-mono text-base font-semibold text-foreground tabular-nums">
              {summary?.active_models ?? 0}
            </span>
            <span className="text-[11px] text-muted-foreground tabular-nums">
              {summary?.worker_models ?? 0} worker · {summary?.lead_models ?? 0} lead
            </span>
          </Card>

          <Card className="px-3 py-2.5">
            <span className="text-[11px] font-medium text-muted-foreground">Total Routed Calls</span>
            <span className="mt-0.5 font-mono text-base font-semibold text-foreground tabular-nums">
              {formatCompactCount(summary?.total_calls ?? 0)}
            </span>
            <span
              className={cn(
                'font-mono text-[11px] tabular-nums',
                toneToTextClass(errorRateTone(summary?.error_rate)),
              )}
            >
              {formatRatePct(summary?.error_rate)} errors
            </span>
          </Card>

          <Card className="px-3 py-2.5">
            <span className="text-[11px] font-medium text-muted-foreground">Worker 1st-Pass Clean</span>
            <span
              className={cn(
                'mt-0.5 font-mono text-base font-semibold tabular-nums',
                fpTone === 'muted' ? 'text-foreground' : toneToTextClass(fpTone),
              )}
            >
              {formatPct(summary?.worker_first_pass_pct)}
            </span>
            <span className="text-[11px] text-muted-foreground tabular-nums">
              {summary?.substantial_first_pass_pct != null
                ? `Hard >=100L: ${formatPct(summary.substantial_first_pass_pct, 0)}`
                : `${summary?.merged_beads ?? 0} merged`}
            </span>
          </Card>

          <Card className="px-3 py-2.5">
            <span className="text-[11px] font-medium text-muted-foreground">Median TTFT / TPS</span>
            <span className="mt-0.5 font-mono text-base font-semibold text-foreground tabular-nums">
              {formatLatencyMs(summary?.median_ttft_ms)} · {formatTps(summary?.median_decode_tps)}
            </span>
            <span className="text-[11px] text-muted-foreground">tok/s decode median</span>
          </Card>

          <Card className="px-3 py-2.5" data-testid="evals-canary-kpi">
            <span className="text-[11px] font-medium text-muted-foreground">Canary Status</span>
            <span
              className={cn(
                'mt-0.5 font-mono text-base font-semibold tabular-nums',
                cTone === 'muted' ? 'text-foreground' : toneToTextClass(cTone),
              )}
            >
              {canarySummary.status && canarySummary.status !== 'NONE'
                ? canarySummary.status
                : 'No data'}
            </span>
            <span
              className={cn(
                'text-[11px] tabular-nums',
                canarySummary.lowVolumeFailCount > 0 && canarySummary.status !== 'FAIL'
                  ? 'text-[var(--color-attn)]'
                  : 'text-muted-foreground',
              )}
            >
              {canarySummary.subtitle}
            </span>
          </Card>
        </section>

        {/* Policy economics + effective policy provenance */}
        <Card aria-labelledby="evals-policy-economics-title" data-testid="evals-policy-economics">
          <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 border-b border-border py-2.5">
            <div className="flex items-center gap-2">
              <Gauge size={13} className="text-muted-foreground" />
              <h2 id="evals-policy-economics-title" className="text-[13px] font-semibold leading-5 tracking-tight text-foreground">
                Policy Economics
              </h2>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
              <span data-testid="evals-policy-revision">
                Policy rev <span className="font-mono text-foreground">{policyRevisionText(data?.policy)}</span>
              </span>
              <span data-testid="evals-policy-arm">
                Arm <span className="font-mono text-foreground">{policyArmText(data?.policy)}</span>
              </span>
              <span data-testid="evals-policy-source">
                Source <span className="font-mono text-foreground">{policySourceText(data?.policy)}</span>
              </span>
            </div>
          </CardHeader>
          <CardContent className="grid grid-cols-1 gap-2.5 px-3 py-3 sm:grid-cols-3">
            <div data-testid="evals-cost-per-outcome">
              <span className="text-[11px] font-medium text-muted-foreground">Cost / accepted outcome</span>
              <span className="mt-0.5 block font-mono text-base font-semibold text-foreground tabular-nums">
                {formatCostPerOutcome(data?.policy_economics?.cost_per_accepted_outcome)}
              </span>
              {policyMetricBlockedReason(policyEcon, 'cost_per_accepted_outcome') && (
                <span className="mt-0.5 block text-[10px] leading-4 text-muted-foreground" data-testid="evals-cost-per-outcome-reason">
                  {policyMetricBlockedReason(policyEcon, 'cost_per_accepted_outcome')}
                </span>
              )}
            </div>
            <div data-testid="evals-outcomes-per-worker-hour">
              <span className="text-[11px] font-medium text-muted-foreground">Accepted outcomes / worker-hour</span>
              <span className="mt-0.5 block font-mono text-base font-semibold text-foreground tabular-nums">
                {formatOutcomesPerWorkerHour(data?.policy_economics?.accepted_outcomes_per_worker_hour)}
              </span>
              {policyMetricBlockedReason(policyEcon, 'accepted_outcomes_per_worker_hour') && (
                <span className="mt-0.5 block text-[10px] leading-4 text-muted-foreground" data-testid="evals-outcomes-per-worker-hour-reason">
                  {policyMetricBlockedReason(policyEcon, 'accepted_outcomes_per_worker_hour')}
                </span>
              )}
            </div>
            <div data-testid="evals-requests-per-outcome">
              <span className="text-[11px] font-medium text-muted-foreground">Requests / outcome</span>
              <span className="mt-0.5 block font-mono text-base font-semibold text-foreground tabular-nums">
                {formatRequestsPerOutcome(data?.policy_economics?.total_requests_per_outcome)}
              </span>
              {policyMetricBlockedReason(policyEcon, 'total_requests_per_outcome') && (
                <span className="mt-0.5 block text-[10px] leading-4 text-muted-foreground" data-testid="evals-requests-per-outcome-reason">
                  {policyMetricBlockedReason(policyEcon, 'total_requests_per_outcome')}
                </span>
              )}
            </div>
            {policyEconomicsBlockedReason(data?.policy_economics) && (
              <p className="text-[11px] text-muted-foreground sm:col-span-3" data-testid="evals-policy-economics-note">
                {policyEconomicsBlockedReason(data?.policy_economics)}
              </p>
            )}
          </CardContent>
        </Card>

        {/* Evidence coverage status: every dimension reports its own coverage and reason */}
        {coverageStatus && (
          <Card aria-labelledby="evals-coverage-status-title" data-testid="evals-coverage-status">
            <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 border-b border-border py-2.5">
              <div className="flex items-center gap-2">
                <ListChecks size={13} className="text-muted-foreground" />
                <h2 id="evals-coverage-status-title" className="text-[13px] font-semibold leading-5 tracking-tight text-foreground">
                  Evidence Coverage
                </h2>
                <Badge
                  variant={toneToBadgeVariant(coverageStatusTone(coverageStatus.status))}
                  data-testid="evals-coverage-status-badge"
                >
                  {coverageStatusLabel(coverageStatus.status)}
                </Badge>
              </div>
              <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                <span data-testid="evals-coverage-status-window">
                  Window <span className="font-mono text-foreground">{coverageStatus.window}</span>
                </span>
                <span data-testid="evals-coverage-status-schema">
                  Schema <span className="font-mono text-foreground">{coverageStatus.schema}</span>
                </span>
              </div>
            </CardHeader>
            <CardContent className="flex flex-col gap-2 px-3 py-3">
              <p className="text-[11px] leading-4 text-muted-foreground" data-testid="evals-coverage-status-summary">
                Coverage <span className="font-mono text-foreground">{formatCoverageLabel(coverageStatus.coverage)}</span>
                {' · '}
                {coverageReasonText(coverageStatus.reason)}
              </p>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-5" data-testid="evals-coverage-dimensions">
                {orderedCoverageDimensionNames(coverageStatus.dimensions).map((name) => {
                  const dim = coverageStatus.dimensions[name]
                  if (!dim) return null
                  const reasonText = coverageReasonText(dim.reason)
                  const showRawReason = Boolean(dim.reason) && reasonText !== dim.reason
                  return (
                    <div
                      key={name}
                      data-testid={`evals-coverage-dimension-${name}`}
                      data-status={dim.status}
                      className="flex min-w-0 flex-col gap-1 rounded-md border border-border px-2.5 py-2"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-1">
                        <span className="text-[11px] font-medium text-muted-foreground">
                          {coverageDimensionTitle(name)}
                        </span>
                        <Badge variant={toneToBadgeVariant(coverageStatusTone(dim.status))} className="text-[10px]">
                          {coverageStatusLabel(dim.status)}
                        </Badge>
                      </div>
                      <span
                        className="break-words font-mono text-sm font-semibold text-foreground tabular-nums"
                        data-testid={`evals-coverage-dimension-${name}-value`}
                      >
                        {formatCoverageDimensionValue(name, dim)}
                      </span>
                      <span
                        className="break-words text-[11px] text-muted-foreground"
                        data-testid={`evals-coverage-dimension-${name}-coverage`}
                      >
                        {formatCoverageLabel(dim.coverage)}
                      </span>
                      <span className="break-words text-[10px] text-muted-foreground">
                        Window <span className="font-mono text-foreground/90">{dim.window}</span>
                        {dim.source ? (
                          <>
                            {' · Source '}
                            <span className="font-mono text-foreground/90">{dim.source}</span>
                          </>
                        ) : null}
                      </span>
                      <span
                        className="break-words text-[10px] leading-4 text-muted-foreground"
                        data-testid={`evals-coverage-dimension-${name}-reason`}
                      >
                        {reasonText}
                        {showRawReason ? (
                          <span className="ml-1 font-mono text-[10px] text-muted-foreground/80">({dim.reason})</span>
                        ) : null}
                      </span>
                      {dim.detail ? (
                        <span className="break-words text-[10px] leading-4 text-muted-foreground">{dim.detail}</span>
                      ) : null}
                      {dim.proxy ? (
                        <span
                          className="break-words text-[10px] leading-4 text-[var(--color-attn)]"
                          data-testid={`evals-coverage-dimension-${name}-proxy`}
                        >
                          Proxy only — not verified productivity evidence.
                        </span>
                      ) : null}
                    </div>
                  )
                })}
              </div>
            </CardContent>
          </Card>
        )}

        {/* Worker Objective Code Quality Card */}
        {showWorkers && (
          <Card aria-labelledby="evals-worker-title">
            <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 border-b border-border py-2.5">
              <div className="flex items-center gap-2">
                <ShieldCheck size={13} className="text-muted-foreground" />
                <h2 id="evals-worker-title" className="text-[13px] font-semibold leading-5 tracking-tight text-foreground">
                  Worker Objective Code Quality
                </h2>
                <Badge variant="secondary">
                  {workers.length} {workers.length === 1 ? 'model' : 'models'}
                </Badge>
              </div>
              <div className="flex items-center gap-1.5">
                {workers.some((w) => (w.by_repo?.length ?? 0) > 0) && (
                  <Button
                    type="button"
                    variant={showRepoBreakdown ? 'secondary' : 'outline'}
                    size="sm"
                    aria-pressed={showRepoBreakdown}
                    onClick={() => setShowRepoBreakdown((v) => !v)}
                  >
                    {showRepoBreakdown ? 'Hide by repo' : 'By repo'}
                  </Button>
                )}
                <Badge variant={toneToBadgeVariant(cTone)}>
                  canary: {canarySummary.status || 'NONE'}
                </Badge>
              </div>
            </CardHeader>

            <CardContent className="p-0">
              {workers.length === 0 ? (
                <p className="px-3.5 py-4 text-xs text-muted-foreground">
                  {!ledgerSrc?.configured
                    ? `No code-quality eval ledger configured yet. Point [evals].ledger_path (or AMARYL_EVALS_LEDGER) at a JSONL ledger (see docs/EVALS_SCHEMA.md) to track 1st-pass clean rates, fix loops, and 7d regressions.`
                    : `Ledger configured (${ledgerSrc.total_rows ?? 0} total rows), but 0 finalized worker tasks fall in the ${window} window. Record new runs or widen the window.`}
                </p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Model</TableHead>
                      <TableHead
                        className="text-right"
                        title="Clean single-model + >=85% dominant-model Beads"
                      >
                        Scored Tasks
                      </TableHead>
                      <TableHead className="text-right">Merge %</TableHead>
                      <TableHead className="text-right">1st-Pass %</TableHead>
                      <TableHead
                        className="text-right"
                        title="Average extra review/repair cycles per merged task"
                      >
                        Avg Fix Loops
                      </TableHead>
                      <TableHead className="text-right">7d Regr</TableHead>
                      <TableHead
                        className="text-right"
                        title="7-day line churn % on merged output; fix churn is the fix-induced subset; unfinalized rows are flagged"
                        data-testid="evals-worker-churn-col"
                      >
                        7d Churn %
                      </TableHead>
                      <TableHead className="text-right">Med Merge</TableHead>
                      <TableHead className="text-right">TTFT p50</TableHead>
                      <TableHead className="text-right">Decode TPS</TableHead>
                      <TableHead className="text-right">Cache %</TableHead>
                      <TableHead>Canary</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {workers.flatMap((w) => {
                      const rows = [renderWorkerRow(w)]
                      if (showRepoBreakdown && w.by_repo && w.by_repo.length > 0) {
                        for (const repoRow of w.by_repo) {
                          rows.push(renderWorkerRow(repoRow, repoRow.repo))
                        }
                      }
                      return rows
                    })}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>
        )}

        {/* Lead Model Evaluation Card */}
        {showLeads && (
          <Card aria-labelledby="evals-lead-title">
            <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 border-b border-border py-2.5">
              <div className="flex items-center gap-2">
                <Terminal size={13} className="text-muted-foreground" />
                <h2 id="evals-lead-title" className="text-[13px] font-semibold leading-5 tracking-tight text-foreground">
                  Lead Model Evaluation
                </h2>
                <Badge variant="secondary">
                  {leads.length} {leads.length === 1 ? 'model' : 'models'}
                </Badge>
              </div>
              <Badge variant="outline" className="font-mono text-[11px]">
                window: {window}
              </Badge>
            </CardHeader>

            <CardContent className="p-0">
              {leads.length === 0 ? (
                <p className="px-3.5 py-4 text-xs text-muted-foreground">
                  No lead routing telemetry found for the {window} window. Enable the optional Magpie adapter and set its routing directory in your config, or emit lead rows to your eval ledger to compare lead models here.
                </p>
              ) : (
                <div className="flex flex-col">
                  {leadBarData.length >= 2 && (
                    <div className="border-b border-border px-3.5 py-3">
                      <div className="mb-1.5 flex items-center justify-between text-[11px] text-muted-foreground">
                        <span>Lead Decode Speed Comparison (tok/s p50)</span>
                        <span className="font-mono">{leadBarData.length} active</span>
                      </div>
                      <ChartContainer
                        config={leadSpeedChartConfig}
                        className="aspect-auto h-36 w-full"
                      >
                        <BarChart
                          data={leadBarData}
                          margin={{ top: 4, right: 12, left: 0, bottom: 2 }}
                        >
                          <CartesianGrid vertical={false} stroke="var(--border)" />
                          <XAxis
                            dataKey="name"
                            axisLine={false}
                            tickLine={false}
                            tick={{ fontSize: 11 }}
                          />
                          <YAxis
                            axisLine={false}
                            tickLine={false}
                            width={36}
                            tick={{ fontSize: 11 }}
                          />
                          <ChartTooltip
                            content={
                              <ChartTooltipContent
                                labelFormatter={(_, payload) =>
                                  String(payload?.[0]?.payload?.fullName ?? '')
                                }
                              />
                            }
                          />
                          <Bar
                            dataKey="tps"
                            fill="var(--chart-1)"
                            radius={[4, 4, 0, 0]}
                            maxBarSize={36}
                            isAnimationActive={false}
                          />
                        </BarChart>
                      </ChartContainer>
                    </div>
                  )}

                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Provider / Model</TableHead>
                        <TableHead className="text-right">Calls</TableHead>
                        <TableHead className="text-right">Sessions</TableHead>
                        <TableHead className="text-right">TTFT p50 / p90</TableHead>
                        <TableHead className="text-right">Decode TPS</TableHead>
                        <TableHead className="text-right">Cache %</TableHead>
                        <TableHead
                          className="text-right"
                          title="7-day line churn % across lead-overseen merged output (fix churn + coverage on hover)"
                          data-testid="evals-lead-churn-col"
                        >
                          7d Churn %
                        </TableHead>
                        <TableHead
                          className="text-right"
                          title="Post-merge defect escape rate (hover for lead/companion HOLD breakdown)"
                          data-testid="evals-lead-defect-escape-col"
                        >
                          Defect Escape %
                        </TableHead>
                        <TableHead
                          className="text-right"
                          title="Share of lead calls running inline builds/tests/edits/heavy greps"
                          data-testid="evals-lead-ic-drift-col"
                        >
                          IC-Drift %
                        </TableHead>
                        <TableHead
                          className="text-right"
                          title="Founder steering interventions per 10 merged Beads (kickoffs excluded)"
                          data-testid="evals-lead-founder-steers-col"
                        >
                          Founder Steers / 10
                        </TableHead>
                        <TableHead className="text-right">4xx/5xx %</TableHead>
                        <TableHead className="text-right">Tok / Turn</TableHead>
                        {showLeadCost && <TableHead className="text-right">Cost</TableHead>}
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {leads.map((l) => {
                        const errTone = errorRateTone(l.error_rate)
                        const leadChurnCov = churnCoverage(l)
                        const speedPct = l.decode_tps_p50
                          ? Math.max(8, Math.min(100, Math.round((l.decode_tps_p50 / 240) * 100)))
                          : 0
                        return (
                          <TableRow key={`${l.provider}:${l.model}`}>
                            <TableCell>
                              <div className="flex flex-wrap items-center gap-1.5">
                                <Badge variant="outline" className="font-mono text-[10px]">
                                  {l.provider}
                                </Badge>
                                <span className="font-mono text-xs font-medium text-foreground">
                                  {l.model}
                                </span>
                                {(l.overseen_beads ?? 0) > 0 && (
                                  <Badge
                                    variant={toneToBadgeVariant(firstPassTone(l.overseen_first_pass_pct))}
                                    title={`Overseen ${l.overseen_beads} beads (${formatPct(l.overseen_first_pass_pct)} 1st-pass, ${l.overseen_rework_tax_avg ?? '—'} fix loops)`}
                                  >
                                    {l.overseen_beads} tasks · {formatPct(l.overseen_first_pass_pct, 0)}
                                  </Badge>
                                )}
                              </div>
                            </TableCell>
                            <TableCell className="text-right font-mono text-xs tabular-nums">
                              {l.calls.toLocaleString()}
                            </TableCell>
                            <TableCell className="text-right font-mono text-xs tabular-nums">
                              {l.sessions.toLocaleString()}
                            </TableCell>
                            <TableCell className="text-right font-mono text-xs tabular-nums">
                              <span className="text-foreground tabular-nums">
                                {formatLatencyMs(l.ttft_p50_ms)}
                              </span>
                              <span className="text-[11px] text-muted-foreground">
                                {' '}
                                / {formatLatencyMs(l.ttft_p90_ms)}
                              </span>
                            </TableCell>
                            <TableCell className="text-right font-mono text-xs tabular-nums">
                              <div className="inline-flex items-center justify-end gap-2">
                                <span className="text-foreground tabular-nums">
                                  {formatTps(l.decode_tps_p50)}
                                </span>
                                <Progress
                                  value={speedPct}
                                  tone="default"
                                  className="h-1.5 w-14"
                                  aria-hidden
                                />
                              </div>
                            </TableCell>
                            <TableCell className="text-right font-mono text-xs text-foreground tabular-nums">
                              {formatPct(l.cache_hit_pct)}
                            </TableCell>
                            <TableCell
                              className="text-right font-mono text-xs tabular-nums"
                              data-testid="evals-lead-churn"
                            >
                              <span
                                className={toneToTextClass(churnTone(l.churn_7d_pct))}
                                title={formatChurnDetail(l)}
                              >
                                {formatPct(l.churn_7d_pct)}
                              </span>
                              {leadChurnCov.finalized === false && leadChurnCov.label && (
                                <Badge
                                  variant="attn"
                                  className="ml-1.5 text-[10px]"
                                  title={formatChurnDetail(l)}
                                >
                                  {leadChurnCov.label}
                                </Badge>
                              )}
                            </TableCell>
                            <TableCell
                              className="text-right font-mono text-xs tabular-nums"
                              data-testid="evals-lead-defect-escape"
                              title={leadDefectEscapeDetail(l)}
                            >
                              <span
                                className={toneToTextClass(
                                  defectEscapeTone(l.lead_defect_escape_rate),
                                )}
                              >
                                {formatRatePct(l.lead_defect_escape_rate)}
                              </span>
                            </TableCell>
                            <TableCell
                              className="text-right font-mono text-xs tabular-nums"
                              data-testid="evals-lead-ic-drift"
                              title={leadIcDriftDetail(l)}
                            >
                              <span className={toneToTextClass(icDriftTone(l.ic_drift_call_ratio))}>
                                {formatRatePct(l.ic_drift_call_ratio)}
                              </span>
                            </TableCell>
                            <TableCell
                              className="text-right font-mono text-xs tabular-nums"
                              data-testid="evals-lead-founder-steers"
                              title={leadFounderSteeringDetail(l)}
                            >
                              <span
                                className={toneToTextClass(
                                  founderSteerTone(l.founder_steering_per_10_beads),
                                )}
                              >
                                {formatSteersPer10(l.founder_steering_per_10_beads)}
                              </span>
                            </TableCell>
                            <TableCell className="text-right font-mono text-xs tabular-nums">
                              <span className={toneToTextClass(errTone)}>
                                {formatRatePct(l.error_rate)}
                              </span>
                            </TableCell>
                            <TableCell className="text-right font-mono text-xs tabular-nums">
                              {l.avg_tokens_per_turn ? formatCompactCount(l.avg_tokens_per_turn) : '—'}
                            </TableCell>
                            {showLeadCost && (
                              <TableCell className="text-right font-mono text-xs tabular-nums">
                                {formatUsd(l.cost_usd)}
                              </TableCell>
                            )}
                          </TableRow>
                        )
                      })}
                    </TableBody>
                  </Table>
                </div>
              )}
            </CardContent>
          </Card>
        )}

        {/* Weekly 6-Question Report & Founder Question Queue */}
        {showWeeklyCard && (
        <Card aria-labelledby="evals-weekly-title" data-testid="evals-weekly-report">
          <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 border-b border-border py-2.5">
            <div className="flex items-center gap-2">
              <ListChecks size={13} className="text-muted-foreground" />
              <h2 id="evals-weekly-title" className="text-[13px] font-semibold leading-5 tracking-tight text-foreground">
                Weekly 6-Question Evaluation Report
              </h2>
              {weeklyReport && (
                <Badge variant="secondary">
                  {weeklyReport.window_start ?? '—'} → {weeklyReport.window_end ?? '—'}
                </Badge>
              )}
            </div>
            {weeklyReport && (
              <Badge variant="outline" className="font-mono text-[11px]">
                {weeklyReport.products.length} products · {weeklyReport.report_id ?? 'weekly'}
              </Badge>
            )}
          </CardHeader>
          <CardContent className="flex flex-col gap-3 p-3.5">
            {weeklyReport && (
              <>
                <div>
                  <div className="mb-1.5 text-[11px] uppercase tracking-wide text-muted-foreground">
                    Six North Star Questions
                  </div>
                  <ul className="grid gap-1.5 sm:grid-cols-2 lg:grid-cols-3" data-testid="evals-weekly-questions">
                    {weeklyReport.questions.map((q) => (
                      <li key={q.number} className="rounded-md border border-border bg-muted/40 px-2.5 py-2 text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-semibold text-foreground">Q{q.number}</span>
                          <Badge variant={q.status === 'answered' ? 'live' : 'secondary'}>
                            {q.status}
                          </Badge>
                        </div>
                        <div className="mt-1 text-[11px] leading-4 text-muted-foreground">
                          {q.answer ?? (q.answer_ref ? `ref ${q.answer_ref}` : 'no answer yet')}
                        </div>
                        {q.evidence_metric_ids.length > 0 && (
                          <div className="mt-1 flex flex-wrap gap-1">
                            {q.evidence_metric_ids.map((m) => (
                              <Badge key={m} variant="outline" className="font-mono text-[10px]">
                                {m}
                              </Badge>
                            ))}
                          </div>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>

                <div>
                  <div className="mb-1.5 text-[11px] uppercase tracking-wide text-muted-foreground">
                    Weekly Metric Rows
                  </div>
                  <div className="overflow-x-auto">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>Metric</TableHead>
                          <TableHead>Product</TableHead>
                          <TableHead>Kind</TableHead>
                          <TableHead>Value</TableHead>
                          <TableHead>Verdict</TableHead>
                          <TableHead>Population / Comparison</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {weeklyReport.metric_rows.map((row, idx) => (
                          <TableRow key={`${row.metric_id}:${row.product}:${idx}`}>
                            <TableCell className="font-mono text-xs text-foreground">{row.metric_id}</TableCell>
                            <TableCell className="text-xs">{row.product}</TableCell>
                            <TableCell className="font-mono text-[11px] text-muted-foreground">{row.kind}</TableCell>
                            <TableCell className="font-mono text-xs tabular-nums text-foreground" data-testid="evals-weekly-metric-value">
                              {formatMetricValue(row)}
                            </TableCell>
                            <TableCell>
                              <Badge variant={toneToBadgeVariant(metricVerdictTone(row.verdict))}>{row.verdict}</Badge>
                            </TableCell>
                            <TableCell className="text-[11px] text-muted-foreground">
                              {[row.population, row.comparison_mode].filter(Boolean).join(' · ') || '—'}
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                </div>
              </>
            )}

            <div data-testid="evals-founder-queue">
              <div className="mb-1.5 flex flex-wrap items-center gap-2 text-[11px] uppercase tracking-wide text-muted-foreground">
                <span>Unresolved Founder Judgment Questions</span>
                <Badge variant="secondary" className="font-mono text-[10px]">
                  {founderQueue.items.length}/{founderQueue.cap}
                </Badge>
                <Badge variant={founderQueue.deferredCount > 0 ? 'attn' : 'outline'} className="font-mono text-[10px]">
                  {founderQueue.deferredCount} deferred
                </Badge>
              </div>
              {founderQueue.items.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  No unresolved consequential founder questions this week (cap {founderQueue.cap}, {founderQueue.deferredCount} deferred).
                </p>
              ) : (
                <ul className="flex flex-col gap-1.5">
                  {founderQueue.items.map((q) => (
                    <li key={q.question_id} className="flex flex-wrap items-center gap-1.5 text-xs">
                      <Badge variant="outline" className="font-mono text-[10px]">
                        {q.question_id}
                      </Badge>
                      <span className="text-muted-foreground">{q.raised_by_metric ?? 'metric'}</span>
                      <span className="font-mono text-[11px] text-foreground">
                        {q.question_ref ?? q.recommendation_ref ?? 'ref pending'}
                      </span>
                      <Badge variant="attn">{q.status}</Badge>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </CardContent>
        </Card>

        )}

        {/* Host-Local Behavioral Findings (content-free) */}
        {behavioral && (
        <Card aria-labelledby="evals-behavioral-title" data-testid="evals-behavioral-findings">
          <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 border-b border-border py-2.5">
            <div className="flex items-center gap-2">
              <ScanSearch size={13} className="text-muted-foreground" />
              <h2 id="evals-behavioral-title" className="text-[13px] font-semibold leading-5 tracking-tight text-foreground">
                Host-Local Behavioral Findings
              </h2>
              <Badge variant="outline" className="font-mono text-[11px]">
                inspect-scout · content-free
              </Badge>
            </div>
            <Badge variant={behavioral.complete ? 'live' : 'attn'}>
              {behavioral.complete ? 'complete' : 'incomplete'}
            </Badge>
          </CardHeader>
          <CardContent className="flex flex-col gap-2 p-3.5">
            <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
              <Badge variant="secondary">{behavioral.transcripts} transcripts</Badge>
              <Badge variant="secondary">{behavioral.findings_total} scanned rows</Badge>
              <Badge variant={behavioral.findings_flagged > 0 ? 'attn' : 'outline'}>
                {behavioral.findings_flagged} flagged
              </Badge>
              {behavioralMissingSources.length > 0 && (
                <span>unavailable sources: {behavioralMissingSources.join(', ')}</span>
              )}
            </div>
            {behavioral.by_scanner.length > 0 && (
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Scanner</TableHead>
                      <TableHead>Polarity</TableHead>
                      <TableHead className="text-right">Flagged</TableHead>
                      <TableHead className="text-right">Scanned</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {behavioral.by_scanner.map((sc) => (
                      <TableRow key={sc.scanner}>
                        <TableCell className="font-mono text-xs text-foreground">{sc.scanner}</TableCell>
                        <TableCell className="font-mono text-[11px] text-muted-foreground">{sc.polarity}</TableCell>
                        <TableCell className="text-right font-mono text-xs tabular-nums">{sc.flagged}</TableCell>
                        <TableCell className="text-right font-mono text-xs tabular-nums">{sc.scanned}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
            {behavioral.warnings.length > 0 && (
              <ul className="flex flex-col gap-1 text-[11px] text-muted-foreground">
                {behavioral.warnings.map((w, i) => (
                  <li key={`${i}:${w}`}>warning: {w}</li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>

        )}

        {/* Paired Orchestration Efficiency (turns/time; never dollars) */}
        {hasPairing && (
        <Card aria-labelledby="evals-pairing-title" data-testid="evals-pairing">
          <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 border-b border-border py-2.5">
            <div className="flex items-center gap-2">
              <Clock size={13} className="text-muted-foreground" />
              <h2 id="evals-pairing-title" className="text-[13px] font-semibold leading-5 tracking-tight text-foreground">
                Paired Orchestration Efficiency
              </h2>
              <Badge variant="outline" className="font-mono text-[11px]">
                paired turns/time
              </Badge>
            </div>
            {pairing?.window && <Badge variant="secondary">{pairing.window}</Badge>}
          </CardHeader>
          <CardContent className="p-3.5">
            <div className="flex flex-col gap-2">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Harness Role</TableHead>
                    <TableHead className="text-right">Sessions</TableHead>
                    <TableHead className="text-right">Turns</TableHead>
                    <TableHead className="text-right">Time</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {([['lead', pairingLead], ['agy', pairingAgy], ['worker', pairingWorker]] as const).map(([role, entry]) => (
                    <TableRow key={role}>
                      <TableCell className="font-mono text-xs text-foreground">{role}</TableCell>
                      <TableCell className="text-right font-mono text-xs tabular-nums">
                        {formatTurns(entry?.sessions ?? null)}
                      </TableCell>
                      <TableCell className="text-right font-mono text-xs tabular-nums">
                        {formatTurns(entry?.turns_total ?? null)}
                        {entry && entry.unknown_event_count ? (
                          <span className="ml-1 text-[10px] text-muted-foreground">
                            unknown for {entry.unknown_event_count}
                          </span>
                        ) : null}
                      </TableCell>
                      <TableCell className="text-right font-mono text-xs tabular-nums">
                        {formatDurationCompact(entry?.duration_s_total ?? null)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              <p className="text-[11px] text-muted-foreground">
                {formatPairingRole(pairingLead)} · {formatPairingRole(pairingAgy)} · {formatPairingRole(pairingWorker)} · paired orchestration efficiency is measured in turns and wall-clock time, not dollars.
              </p>
            </div>
          </CardContent>
        </Card>

        )}

        {/* Provider / Model Telemetry Grid */}
        <Card aria-labelledby="evals-tel-title">
          <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 border-b border-border py-2.5">
            <div className="flex items-center gap-2">
              <Gauge size={13} className="text-muted-foreground" />
              <h2 id="evals-tel-title" className="text-[13px] font-semibold leading-5 tracking-tight text-foreground">
                Provider / Model Telemetry (TPS &amp; TTFT)
              </h2>
              <Badge variant="secondary">
                {telemetryRows.length} {telemetryRows.length === 1 ? 'entry' : 'entries'}
              </Badge>
            </div>
            <div className="flex items-center gap-1.5">
              <Badge variant="outline">
                {roleFilter === 'all' ? 'all roles' : roleFilter === 'worker' ? 'workers only' : 'leads only'}
              </Badge>
              <Badge variant="outline">
                {window === '24h' ? '4h buckets' : 'daily buckets'}
              </Badge>
            </div>
          </CardHeader>

          <CardContent className="pt-3">
            {telemetryRows.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                {!routingSrc?.configured
                  ? `Optional Magpie routing adapter not configured. Set [evals].magpie_routing_dir or AMARYL_MAGPIE_ROUTING_DIR if you use Magpie for multi-provider routing.`
                  : `No ${roleFilter === 'all' ? '' : `${roleFilter} `}routing telemetry found in the ${window} window.`}
              </p>
            ) : (
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
                {telemetryRows.map((row) => {
                  const tpsGeom = buildSparkline(row.series, 'decode_tps_p50')
                  const ttftGeom = buildSparkline(row.series, 'ttft_p50_ms')
                  const roles = roleBadgeLabels(row)
                  const errTone = errorRateTone(row.error_rate)
                  const chartData = (row.series ?? []).map((pt) => ({
                    bucket: pt.bucket,
                    tps: pt.decode_tps_p50 ?? null,
                    ttft: pt.ttft_p50_ms ?? null,
                  }))
                  const hasChartData = chartData.some((d) => d.tps !== null || d.ttft !== null)
                  const gradId = `tps-fill-${row.role}-${row.provider}-${row.model}`.replace(/[^a-zA-Z0-9_-]/g, '-')

                  return (
                    <Card
                      key={`${row.role}:${row.provider}:${row.model}`}
                      className="flex flex-col gap-2.5 bg-muted/40 p-3"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <Badge variant="outline" className="shrink-0 font-mono text-[10px]">
                            {row.provider}
                          </Badge>
                          <span
                            className="truncate font-mono text-xs font-medium text-foreground"
                            title={row.model}
                          >
                            {row.model}
                          </span>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          {roles.map((r) => (
                            <Badge
                              key={r}
                              variant={r === 'lead' ? 'accent' : r === 'worker' ? 'live' : 'secondary'}
                            >
                              {r}
                            </Badge>
                          ))}
                        </div>
                      </div>

                      <div className="grid grid-cols-4 gap-1.5">
                        <div className="flex flex-col rounded-sm border border-border bg-card px-2 py-1">
                          <span className="text-[10px] text-muted-foreground">TTFT p50</span>
                          <span
                            className="font-mono text-xs font-semibold text-foreground tabular-nums"
                            title={`p90: ${formatLatencyMs(row.ttft_p90_ms)}`}
                          >
                            {formatLatencyMs(row.ttft_p50_ms)}
                          </span>
                        </div>
                        <div className="flex flex-col rounded-sm border border-border bg-card px-2 py-1">
                          <span className="text-[10px] text-muted-foreground">Decode TPS</span>
                          <span
                            className="font-mono text-xs font-semibold text-foreground tabular-nums"
                            title={`mean: ${formatTps(row.decode_tps_mean)} tok/s`}
                          >
                            {formatTps(row.decode_tps_p50)}
                          </span>
                        </div>
                        <div className="flex flex-col rounded-sm border border-border bg-card px-2 py-1">
                          <span className="text-[10px] text-muted-foreground">Cache</span>
                          <span className="font-mono text-xs font-semibold text-foreground tabular-nums">
                            {formatPct(row.cache_hit_pct, 0)}
                          </span>
                        </div>
                        <div className="flex flex-col rounded-sm border border-border bg-card px-2 py-1">
                          <span className="text-[10px] text-muted-foreground">Errors</span>
                          <span
                            className={cn(
                              'font-mono text-xs font-semibold tabular-nums',
                              toneToTextClass(errTone),
                            )}
                          >
                            {formatRatePct(row.error_rate)}
                          </span>
                        </div>
                      </div>

                      <div className="flex flex-col gap-1 rounded-md border border-border bg-card px-2 py-1.5">
                        <div className="flex items-center justify-between font-mono text-[10px] text-muted-foreground tabular-nums">
                          <span className="inline-flex items-center gap-1.5">
                            <span className="size-1.5 shrink-0 rounded-full bg-[var(--chart-1)]" aria-hidden />
                            <span>TPS {tpsGeom.hasData ? `${formatTps(tpsGeom.min)}–${formatTps(tpsGeom.max)}` : '—'}</span>
                          </span>
                          <span className="inline-flex items-center gap-1.5">
                            <span className="size-1.5 shrink-0 rounded-full bg-[var(--chart-3)]" aria-hidden />
                            <span>TTFT {ttftGeom.hasData ? `${formatLatencyMs(ttftGeom.min)}–${formatLatencyMs(ttftGeom.max)}` : '—'}</span>
                          </span>
                        </div>

                        {hasChartData ? (
                          <ChartContainer
                            config={telemetryChartConfig}
                            className="aspect-auto h-20 w-full"
                            aria-label={`${row.provider} ${row.model} TPS and TTFT trend`}
                          >
                            <AreaChart
                              data={chartData}
                              margin={{ top: 4, right: 4, left: 4, bottom: 0 }}
                            >
                              <defs>
                                <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
                                  <stop offset="5%" stopColor="var(--chart-1)" stopOpacity={0.32} />
                                  <stop offset="95%" stopColor="var(--chart-1)" stopOpacity={0.02} />
                                </linearGradient>
                              </defs>
                              <CartesianGrid vertical={false} stroke="var(--border)" />
                              <XAxis
                                dataKey="bucket"
                                axisLine={false}
                                tickLine={false}
                                hide
                              />
                              <YAxis yAxisId="tps" hide axisLine={false} tickLine={false} />
                              <YAxis yAxisId="ttft" orientation="right" hide axisLine={false} tickLine={false} />
                              <ChartTooltip content={<ChartTooltipContent />} />
                              <Area
                                yAxisId="tps"
                                type="monotone"
                                dataKey="tps"
                                stroke="var(--chart-1)"
                                strokeWidth={1.75}
                                fill={`url(#${gradId})`}
                                dot={false}
                                connectNulls
                                isAnimationActive={false}
                              />
                              <Area
                                yAxisId="ttft"
                                type="monotone"
                                dataKey="ttft"
                                stroke="var(--chart-3)"
                                strokeWidth={1.5}
                                fill="none"
                                dot={false}
                                connectNulls
                                isAnimationActive={false}
                              />
                            </AreaChart>
                          </ChartContainer>
                        ) : (
                          <div className="flex h-20 items-center justify-center font-mono text-[11px] text-muted-foreground">
                            No time-series buckets
                          </div>
                        )}
                      </div>

                      <div className="flex items-center justify-between font-mono text-[11px] text-muted-foreground tabular-nums">
                        <span className="inline-flex items-center gap-1">
                          <Activity size={10} />
                          {formatCompactCount(row.calls)} calls
                        </span>
                        <span className="inline-flex items-center gap-1">
                          <Cpu size={10} />
                          {row.sessions} sess
                        </span>
                        <span>out {formatCompactCount(row.output_tokens)}</span>
                      </div>
                    </Card>
                  )
                })}
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  )
}
