/**
 * Fleet -> Shipping Speed (`#/fleet?tab=speed`).
 *
 * A thin read-only view of the pre-computed shipping snapshot: a 24h/72h/7d
 * toggle, a top bottleneck banner driven by the snapshot's own status fields,
 * and the five universal primitive panels. Nothing here recomputes a status or
 * a threshold, and nothing is specific to one bug: every number is read from
 * the snapshot, `null` renders as "unknown" (never 0), and a panel with no data
 * collapses to one muted line instead of an empty card.
 */
import { createContext, useContext, useMemo } from 'react'
import { Activity, Clock3, Cpu, GitPullRequest, Server } from 'lucide-react'
import { ListSkeleton } from '../components/issues/EmptyState'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Progress } from '@/components/ui/progress'
import { cn } from '@/lib/utils'
import { FLEET_CONTENT_CAP } from '../lib/layoutCaps'
import type { LeadRow, ShippingSpeedPrimitive, ShippingSpeedResponse } from '../types'
import { formatPT } from '../utils/time'
import { repoDisplayName } from './homeScopesModel'

/**
 * Board lead rows for the repo labels' display text. Provided once by `FleetSpeedView` and read
 * only where a repo name is rendered, so the five panel bodies keep their `prim` / `data` props.
 * Keys, titles and every value stay on the canonical repo.
 */
const LeadRowsContext = createContext<LeadRow[]>([])
import {
  PRIMITIVE_LABELS,
  PRIMITIVE_ORDER,
  SPEED_WINDOWS,
  STAGE_ORDER,
  WINDOW_LABELS,
  asArray,
  bannerStatus,
  bottleneck,
  deltaTone,
  formatFraction,
  formatMs,
  formatSeconds,
  formatSigned,
  formatUsd,
  hasPrimitiveData,
  hasSourceError,
  metricValue,
  panelStatus,
  reasonText,
  sourceErrorsText,
  speedBadgeVariant,
  stageDurations,
  statusDotClass,
  syntheticWakeSummary,
  thrashingBeads,
  unavailableText,
  waterfallScale,
  windowMetrics,
  type PrimitiveName,
  type SpeedStatus,
  type SpeedWindow,
} from './fleetSpeedModel'

export interface FleetSpeedViewProps {
  data: ShippingSpeedResponse | null
  window: SpeedWindow
  loading: boolean
  refreshing: boolean
  error: string | null
  onChangeWindow: (window: SpeedWindow) => void
  onRefresh: (force?: boolean) => void
  /** Board lead rows, for repo labels' display text only (keys and titles stay on the repo). */
  leads?: LeadRow[]
}

const PRIMITIVE_ICONS: Record<PrimitiveName, typeof Activity> = {
  waterfall: GitPullRequest,
  ci_burn: Clock3,
  queue_capacity: Server,
  friction: Activity,
  control_plane: Cpu,
}

function Dot({ status, className }: { status: SpeedStatus | null | undefined; className?: string }) {
  return <span className={cn('size-1.5 shrink-0 rounded-full', statusDotClass(status), className)} aria-hidden />
}

/** A metric chip: label, value (or "unknown"), and the delta vs the prior window when there is one. */
function Metric({
  label,
  value,
  deltaKey,
  data,
  format = (v: number) => String(v),
  hint,
}: {
  label: string
  value: number | null
  deltaKey?: string
  data: ShippingSpeedResponse | null
  format?: (v: number) => string
  hint?: string
}) {
  const wm = deltaKey ? windowMetrics(data, deltaKey) : null
  const tone = wm ? deltaTone(deltaKey ?? '', wm.delta) : 'muted'
  const valueText = value === null ? 'unknown' : format(value)
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <span className="text-[11px] text-muted-foreground">{label}</span>
      <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 font-mono text-sm font-medium tabular-nums text-foreground" title={hint}>
        <span className="whitespace-nowrap">{valueText}</span>
        {wm && wm.delta !== null && wm.delta !== 0 && (
          <span
            className={cn(
              'text-[11px] font-normal',
              tone === 'risk' ? 'text-[var(--color-risk)]' : tone === 'live' ? 'text-[var(--color-live)]' : 'text-muted-foreground',
            )}
            title={`prior window: ${wm.prior === null ? 'unknown' : format(wm.prior)}`}
          >
            <span className="whitespace-nowrap">{formatSigned(wm.delta, deltaKey ?? '')}</span>{' '}vs prior
          </span>
        )}
        {wm && wm.delta === null && wm.prior !== null && (
          <span className="text-[11px] font-normal text-muted-foreground">prior unknown</span>
        )}
      </span>
    </div>
  )
}

/** One panel: header with status + reasons, then `body`, or a single muted line when there is no data. */
function Panel({
  name,
  data,
  children,
}: {
  name: PrimitiveName
  data: ShippingSpeedResponse | null
  children: (args: { prim: ShippingSpeedPrimitive; data: ShippingSpeedResponse | null }) => React.ReactNode
}) {
  const prim = data?.snapshot?.primitives?.[name]
  const status = panelStatus(data, name)
  const hasData = hasPrimitiveData(prim)
  const Icon = PRIMITIVE_ICONS[name]
  const reasons = hasData ? reasonText(prim) : ''
  const errors = sourceErrorsText(prim)
  const headerNote = [reasons, errors].filter(Boolean).join(' · ')
  return (
    <Card data-speed-panel={name} data-status={status} className="min-w-0">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 border-b border-border py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <Icon size={13} className="shrink-0 text-muted-foreground" />
          <CardTitle id={`fleet-speed-${name}`} className="truncate">
            {PRIMITIVE_LABELS[name]}
          </CardTitle>
          <Badge variant={speedBadgeVariant(status)}>{status}</Badge>
        </div>
        {hasData && headerNote && (
          <span className="min-w-0 break-words font-mono text-[11px] text-muted-foreground" title={headerNote}>
            {headerNote}
          </span>
        )}
      </CardHeader>
      <CardContent className="pt-3">
        {!hasData ? (
          <p className="text-xs text-muted-foreground">
            No {PRIMITIVE_LABELS[name].toLowerCase()} data in this snapshot.
            {errors ? ` ${errors.charAt(0).toUpperCase()}${errors.slice(1)}.` : ''}
          </p>
        ) : (
          children({ prim: prim as ShippingSpeedPrimitive, data })
        )}
      </CardContent>
    </Card>
  )
}

/** The labelled value rows of a top-N list; collapses to one muted line when the list is empty. */
function TopN<T>({ items, render, empty = 'No entries in this window.' }: { items: readonly T[] | null | undefined; render: (item: T) => React.ReactNode; empty?: string }) {
  const list = asArray<T>(items)
  if (list.length === 0) return <p className="text-xs text-muted-foreground">{empty}</p>
  return <ul className="flex min-w-0 flex-col divide-y divide-border">{list.map((item, i) => <li key={i} className="min-w-0 py-1.5 first:pt-0 last:pb-0">{render(item)}</li>)}</ul>
}

/** A labelled bar with an accessible name, scaled to `max` (never a one-bug gauge: the scale is the data's own max). */
function Bar({ label, value, max, hint }: { label: string; value: number; max: number; hint?: string }) {
  const pct = max > 0 ? Math.min(100, Math.round((value / max) * 100)) : 0
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex items-baseline justify-between gap-2 text-[11px]">
        <span className="min-w-0 truncate text-muted-foreground" title={label}>
          {label}
        </span>
        <span className="shrink-0 font-mono tabular-nums text-foreground" title={hint}>
          {hint ?? value}
        </span>
      </div>
      <Progress value={pct} aria-label={`${label}: ${hint ?? value}`} className="h-1.5" />
    </div>
  )
}

const BAR_TONE_BY_STATUS: Record<SpeedStatus, 'default' | 'live' | 'attn' | 'risk'> = {
  ok: 'live',
  warn: 'attn',
  red: 'risk',
  unknown: 'default',
}

function WaterfallBody({ prim, data }: { prim: ShippingSpeedPrimitive; data: ShippingSpeedResponse | null }) {
  const leads = useContext(LeadRowsContext)
  const stages = stageDurations(prim.stages)
  const scale = waterfallScale(stages)
  const repos = asArray<NonNullable<ShippingSpeedPrimitive['repos']>[number]>(prim.repos)
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="grid grid-cols-2 gap-x-4 gap-y-3 min-sm:grid-cols-3 lg:grid-cols-5">
        <Metric label="Time to merge p50" value={metricValue(prim, 'ttm_p50_s')} deltaKey="waterfall.ttm_p50_s" data={data} format={formatSeconds} />
        <Metric label="Time to merge p90" value={metricValue(prim, 'ttm_p90_s')} deltaKey="waterfall.ttm_p90_s" data={data} format={formatSeconds} />
        <Metric label="First pass clean" value={metricValue(prim, 'first_pass_clean_pct')} deltaKey="waterfall.first_pass_clean_pct" data={data} format={formatFraction} />
        <Metric label="Clean→dirty penalty" value={metricValue(prim, 'clean_dirty_penalty_s')} data={data} format={formatSeconds} />
        <Metric label="Merged" value={metricValue(prim, 'merged_count')} data={data} />
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {STAGE_ORDER.map((s) => {
          const row = stages[s]
          return (
            <div key={s} className="flex min-w-0 flex-col gap-1 rounded-md border border-border bg-muted/40 px-2.5 py-2" data-stage={s} data-status={row.status ?? 'unknown'}>
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
                  <Dot status={row.status} />
                  <span className="truncate">{row.label}</span>
                </span>
                <span className="shrink-0 font-mono tabular-nums text-muted-foreground">n {row.n === null ? 'unknown' : row.n}</span>
              </div>
              <span className="font-mono text-sm font-medium tabular-nums text-foreground">
                {row.p50_s === null ? 'unknown' : formatSeconds(row.p50_s)}
                {row.p90_s !== null && <span className="ml-1.5 text-[11px] font-normal text-muted-foreground">p90 {formatSeconds(row.p90_s)}</span>}
              </span>
              <Progress
                value={row.p50_s === null ? 0 : Math.min(100, Math.round((row.p50_s / scale) * 100))}
                tone={row.p50_s === null ? 'default' : BAR_TONE_BY_STATUS[row.status ?? 'unknown']}
                aria-label={`${row.label} stage p50`}
                className="h-1.5"
              />
              {row.reason && <span className="truncate text-[11px] text-muted-foreground">{row.reason.replace(/_/g, ' ')}</span>}
            </div>
          )
        })}
      </div>
      {repos.length > 0 && (
        <div className="flex min-w-0 flex-col gap-2">
          <span className="text-[11px] font-medium text-muted-foreground">By repository</span>
          <ul className="flex min-w-0 flex-col divide-y divide-border">
            {repos.map((repo) => {
              const repoStages = stageDurations(repo.stages)
              return (
                <li key={repo.repo} className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 py-1.5 text-xs first:pt-0 last:pb-0">
                  <span className="min-w-0 max-w-[12rem] truncate font-mono font-medium text-foreground" title={repo.repo}>
                    {repoDisplayName(repo.repo, leads)}
                  </span>
                  <span className="min-w-0 font-mono tabular-nums text-muted-foreground">
                    {STAGE_ORDER.map((s) =>
                      repoStages[s].p50_s !== null
                        ? `${repoStages[s].label} ${formatSeconds(repoStages[s].p50_s)}`
                        : `${repoStages[s].label} unknown${repoStages[s].reason ? ` (${repoStages[s].reason.replace(/_/g, ' ')})` : ''}`,
                    ).join(' · ')}
                  </span>
                  <span className="font-mono tabular-nums text-muted-foreground">
                    merged {repo.merged_count === null || repo.merged_count === undefined ? 'unknown' : repo.merged_count} · ttm p50{' '}
                    {repo.ttm_p50_s === null || repo.ttm_p50_s === undefined ? 'unknown' : formatSeconds(repo.ttm_p50_s)}
                  </span>
                </li>
              )
            })}
          </ul>
        </div>
      )}
    </div>
  )
}

function CiBurnBody({ prim, data }: { prim: ShippingSpeedPrimitive; data: ShippingSpeedResponse | null }) {
  const leads = useContext(LeadRowsContext)
  const workflows = asArray<NonNullable<ShippingSpeedPrimitive['top_workflows']>[number]>(prim.top_workflows)
  const steps = asArray<NonNullable<ShippingSpeedPrimitive['slowest_steps']>[number]>(prim.slowest_steps)
  const maxMinutes = Math.max(0, ...workflows.map((w) => w.minutes ?? 0))
  return (
    <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-2">
      <div className="flex min-w-0 flex-col gap-3">
        <div className="grid grid-cols-2 gap-x-4 gap-y-3 min-sm:grid-cols-3">
          <Metric label="Gross burn / day" value={metricValue(prim, 'gross_usd_per_day')} deltaKey="ci_burn.gross_usd_per_day" data={data} format={formatUsd} />
          <Metric label="Standard minutes" value={metricValue(prim, 'std_minutes')} data={data} />
          <Metric label="Slim minutes" value={metricValue(prim, 'slim_minutes')} data={data} />
        </div>
        <div className="flex min-w-0 flex-col gap-2">
          <span className="text-[11px] font-medium text-muted-foreground">Top workflows by minutes</span>
          {workflows.length === 0 ? (
            <p className="text-xs text-muted-foreground">No CI runs sampled in this window.</p>
          ) : (
            <ul className="flex min-w-0 flex-col gap-2">
              {workflows.map((w) => (
                <li key={`${w.workflow}:${w.trigger}`} className="min-w-0">
                  <Bar
                    label={`${w.workflow} · ${w.trigger}`}
                    value={w.minutes}
                    max={maxMinutes}
                    hint={`${formatSeconds(w.minutes * 60)} · ${formatUsd(w.usd_per_day)}/day · p90 ${formatSeconds(w.p90_duration_s)} · ${w.runs} runs`}
                  />
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
      <div className="flex min-w-0 flex-col gap-2">
        <span className="text-[11px] font-medium text-muted-foreground">Slowest steps by average green-run duration</span>
        {steps.length === 0 ? (
          <p className="text-xs text-muted-foreground">No green-run step timings sampled in this window.</p>
        ) : (
          steps.map((entry) => (
            <div key={entry.repo} className="flex min-w-0 flex-col gap-1">
              <span className="font-mono text-[11px] font-medium text-foreground">{repoDisplayName(entry.repo, leads)}</span>
              <TopN
                items={entry.steps}
                render={(s) => (
                  <div className="flex min-w-0 items-baseline justify-between gap-2 text-xs">
                    <span className="min-w-0 truncate text-muted-foreground" title={s.step}>
                      {s.step}
                    </span>
                    <span className="shrink-0 font-mono tabular-nums text-foreground">
                      {formatSeconds(s.avg_s)} <span className="text-muted-foreground">· {s.samples} samples</span>
                    </span>
                  </div>
                )}
              />
            </div>
          ))
        )}
      </div>
    </div>
  )
}

function QueueBody({ prim, data }: { prim: ShippingSpeedPrimitive; data: ShippingSpeedResponse | null }) {
  const readyP0 = metricValue(prim, 'ready_p0')
  const readyP1 = metricValue(prim, 'ready_p1')
  const active = metricValue(prim, 'active_workers')
  const free = metricValue(prim, 'free_slots')
  const capacity = active !== null && free !== null ? active + free : null
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="grid grid-cols-2 gap-x-4 gap-y-3 min-sm:grid-cols-3 lg:grid-cols-4">
        <Metric label="Ready P0" value={readyP0} deltaKey="queue_capacity.ready_p0" data={data} />
        <Metric label="Ready P1" value={readyP1} deltaKey="queue_capacity.ready_p1" data={data} />
        <Metric label="Active workers" value={active} deltaKey="queue_capacity.active_workers" data={data} />
        <Metric label="Free slots" value={free} data={data} />
        <Metric label="Zero-worker ticks" value={metricValue(prim, 'zero_worker_pct')} deltaKey="queue_capacity.zero_worker_pct" data={data} format={(v) => `${v.toFixed(1)}%`} />
        <Metric label="Oldest open PR" value={metricValue(prim, 'oldest_open_pr_age_s')} deltaKey="queue_capacity.oldest_open_pr_age_s" data={data} format={formatSeconds} />
        <Metric label="Stale in progress" value={metricValue(prim, 'stale_in_progress')} deltaKey="queue_capacity.stale_in_progress" data={data} />
        <Metric label="Pool saturated events" value={metricValue(prim, 'pool_saturated_events')} data={data} hint="Intentional capacity signal, not a friction anomaly" />
      </div>
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex items-baseline justify-between gap-2 text-[11px] text-muted-foreground">
          <span>Worker slots in use</span>
          <span className="font-mono tabular-nums">
            {active === null ? 'unknown' : active} / {capacity === null ? 'unknown' : capacity}
          </span>
        </div>
        <Progress
          value={active === null || capacity === null || capacity <= 0 ? 0 : Math.min(100, Math.round((active / capacity) * 100))}
          tone={active === null ? 'default' : capacity !== null && active >= capacity ? 'attn' : 'default'}
          aria-label="Worker slots in use"
          className="h-1.5"
        />
        <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-[11px] text-muted-foreground">
          <span>
            Ready queue:{' '}
            <span className="font-mono tabular-nums text-foreground">
              {readyP0 === null && readyP1 === null ? 'unknown' : `${readyP0 ?? 'unknown'} P0 · ${readyP1 ?? 'unknown'} P1`}
            </span>
          </span>
        </div>
      </div>
    </div>
  )
}

function FrictionBody({ prim, data }: { prim: ShippingSpeedPrimitive; data: ShippingSpeedResponse | null }) {
  const shells = asArray<NonNullable<ShippingSpeedPrimitive['top_blocking_shells']>[number]>(prim.top_blocking_shells)
  const toolErrors = asArray<NonNullable<ShippingSpeedPrimitive['top_worker_tool_errors']>[number]>(prim.top_worker_tool_errors)
  const anomalies = asArray<NonNullable<ShippingSpeedPrimitive['top_anomalies']>[number]>(prim.top_anomalies)
  const wakes = syntheticWakeSummary(prim)
  const beads = thrashingBeads(prim)
  const maxMs = Math.max(0, ...shells.map((s) => s.total_ms ?? 0))
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="grid grid-cols-2 gap-x-4 gap-y-3 min-sm:grid-cols-3 lg:grid-cols-6">
      <Metric label="Blocked" value={metricValue(prim, 'blocked_pct')} deltaKey="friction.blocked_pct" data={data} format={(v) => `${v.toFixed(1)}%`} />
      <Metric label="Queued while busy" value={metricValue(prim, 'queued_while_busy')} deltaKey="friction.queued_while_busy" data={data} />
      <Metric label="Synthetic wakes" value={metricValue(prim, 'synthetic_wakes')} data={data} />
      <Metric label="Worker tool errors" value={metricValue(prim, 'worker_tool_errors')} data={data} />
      <Metric label="Anomalies" value={metricValue(prim, 'anomalies')} data={data} />
      <Metric label="Top thrash score" value={metricValue(prim, 'thrash_top_score')} data={data} />
      </div>
      <div className="grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <ListColumn title="Top blocking shells">
          <TopN
            items={shells}
            empty="No blocking shell patterns recorded."
            render={(s) => (
              <div className="flex min-w-0 flex-col gap-1">
                <div className="flex min-w-0 items-baseline justify-between gap-2 text-xs">
                  <span className="min-w-0 truncate font-mono text-foreground" title={s.pattern}>
                    {s.pattern}
                  </span>
                  <span className="shrink-0 font-mono tabular-nums text-muted-foreground">
                    {formatSeconds(s.total_ms / 1000)} · {s.count}×
                  </span>
                </div>
                <Progress value={maxMs > 0 ? Math.min(100, Math.round((s.total_ms / maxMs) * 100)) : 0} aria-label={`${s.pattern} blocked time`} className="h-1" />
              </div>
            )}
          />
        </ListColumn>
        <ListColumn title="Top worker tool errors">
          <TopN
            items={toolErrors}
            empty={hasSourceError(prim, 'worker_db') ? 'Worker tool errors are unknown: the worker DB source is unavailable.' : 'No worker tool errors recorded.'}
            render={(e) => (
              <div className="flex min-w-0 items-baseline justify-between gap-2 text-xs">
                <span className="min-w-0 truncate font-mono text-foreground">{e.tool}</span>
                <span className="shrink-0 font-mono tabular-nums text-muted-foreground">{e.count}</span>
              </div>
            )}
          />
        </ListColumn>
        <ListColumn title="Top anomalies">
          <TopN
            items={anomalies}
            empty="No anomalies recorded."
            render={(a) => (
              <div className="flex min-w-0 items-baseline justify-between gap-2 text-xs">
                <span className="min-w-0 truncate text-muted-foreground">{a.kind.replace(/_/g, ' ')}</span>
                <span className="shrink-0 font-mono tabular-nums text-foreground">{a.count}</span>
              </div>
            )}
          />
        </ListColumn>
        <ListColumn
          title="Top synthetic wakes"
        >
          {wakes === null ? (
            <p className="text-xs text-muted-foreground">Not reported by this collector.</p>
          ) : wakes.total === 0 && wakes.sessions.length === 0 ? (
            <p className="text-xs text-muted-foreground">No synthetic wakes recorded.</p>
          ) : (
            <div className="flex min-w-0 flex-col gap-1">
              <span className="font-mono text-xs tabular-nums text-foreground">
                {wakes.total === null ? 'unknown' : wakes.total} <span className="font-sans text-muted-foreground">wakes</span>
              </span>
              {wakes.sessions.length > 0 && (
                <TopN
                  items={wakes.sessions}
                  render={(s) => (
                    <div className="flex min-w-0 items-baseline justify-between gap-2 text-xs">
                      <span className="min-w-0 truncate font-mono text-muted-foreground">{s.session}</span>
                      <span className="shrink-0 font-mono tabular-nums text-foreground">{s.count}</span>
                    </div>
                  )}
                />
              )}
            </div>
          )}
        </ListColumn>
        <ListColumn title="Top thrashing beads">
          <TopN
            items={beads}
            empty="No thrashing beads recorded."
            render={(b) => (
              <div className="flex min-w-0 items-baseline justify-between gap-2 text-xs">
                <span className="min-w-0 truncate font-mono text-foreground" title={b.repo ? `${b.id} · ${b.repo}` : b.id}>{b.id}</span>
                <span className="shrink-0 font-mono tabular-nums text-foreground">{b.score === null ? 'unknown' : b.score}</span>
              </div>
            )}
          />
        </ListColumn>
      </div>
    </div>
  )
}

function ListColumn({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-2" data-testid={`speed-list-${title.toLowerCase().replace(/[^a-z]+/g, '-')}`}>
      <span className="text-[11px] font-medium text-muted-foreground">{title}</span>
      {children}
    </div>
  )
}

function ControlPlaneBody({ prim, data }: { prim: ShippingSpeedPrimitive; data: ShippingSpeedResponse | null }) {
  const units = asArray<NonNullable<ShippingSpeedPrimitive['units']>[number]>(prim.units)
  const daemons = asArray<NonNullable<ShippingSpeedPrimitive['daemons']>[number]>(prim.daemons)
  const apiRows = asArray<NonNullable<ShippingSpeedPrimitive['amaryl_api_p95']>[number]>(prim.amaryl_api_p95)
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="grid grid-cols-2 gap-x-4 gap-y-3 min-sm:grid-cols-3 lg:grid-cols-4">
        <Metric label="Unit fail % (max)" value={metricValue(prim, 'unit_fail_pct_max')} data={data} format={(v) => `${v.toFixed(1)}%`} />
        <Metric label="Unit p90 duration (max)" value={metricValue(prim, 'unit_duration_p90_max_s')} data={data} format={formatSeconds} />
        <Metric label="Daemons unhealthy" value={metricValue(prim, 'daemons_unhealthy')} data={data} />
        <Metric label="Operator-stopped units" value={metricValue(prim, 'operator_stopped_units')} data={data} />
        <Metric label="Restarts 24h (max)" value={metricValue(prim, 'max_restarts_24h')} data={data} />
        <Metric label="RSS (max)" value={metricValue(prim, 'max_rss_mb')} data={data} format={(v) => `${Math.round(v)} MB`} />
        <Metric label="Amaryl API p95" value={metricValue(prim, 'amaryl_p95_ms')} data={data} format={formatMs} />
      </div>

      {daemons.length > 0 && (
        <div className="flex min-w-0 flex-col gap-2">
          <span className="text-[11px] font-medium text-muted-foreground">Daemons</span>
          <ul className="flex min-w-0 flex-col divide-y divide-border">
            {daemons.map((d) => {
              const tone: SpeedStatus = d.active === true ? 'ok' : d.active === false ? 'red' : 'unknown'
              return (
                <li key={d.name} className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-0.5 py-1.5 text-xs first:pt-0 last:pb-0">
                  <span className="flex min-w-0 items-center gap-1.5 font-mono font-medium text-foreground">
                    <Dot status={tone} />
                    <span className="truncate">{d.name}</span>
                  </span>
                  <span className="text-muted-foreground">
                    {d.active === 'not_managed' ? 'not managed' : d.active ? 'active' : 'inactive'}
                  </span>
                  <span className="font-mono tabular-nums text-muted-foreground">
                    threads {d.threads ?? 'unknown'} · rss {d.rss_mb === null ? 'unknown' : `${Math.round(d.rss_mb)} MB`} · restarts{' '}
                    {d.restarts_24h ?? 'unknown'}
                  </span>
                </li>
              )
            })}
          </ul>
        </div>
      )}

      {units.length > 0 && (
        <div className="flex min-w-0 flex-col gap-2">
          <span className="text-[11px] font-medium text-muted-foreground">Units (7-day samples)</span>
          <ul className="flex min-w-0 flex-col divide-y divide-border">
            {units.map((u) => {
              const tone: SpeedStatus = u.operator_stopped ? 'unknown' : u.failed ? 'red' : u.active_state === 'active' ? 'ok' : 'warn'
              return (
                <li key={u.unit} className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-0.5 py-1.5 text-xs first:pt-0 last:pb-0">
                  <span className="flex min-w-0 items-center gap-1.5 font-mono font-medium text-foreground">
                    <Dot status={tone} />
                    <span className="truncate" title={u.unit}>
                      {u.unit}
                    </span>
                  </span>
                  <span className="text-muted-foreground">{u.operator_stopped ? 'operator-stopped' : u.active_state}</span>
                  <span className="font-mono tabular-nums text-muted-foreground">
                    fail {u.fail_pct === null ? 'unknown' : `${u.fail_pct.toFixed(1)}%`} · p90 {formatSeconds(u.duration_p90_s)} · last{' '}
                    {u.last_run_age_s === null ? 'unknown' : `${formatSeconds(u.last_run_age_s)} ago`}
                  </span>
                </li>
              )
            })}
          </ul>
        </div>
      )}

      {apiRows.length > 0 && (
        <div className="flex min-w-0 flex-col gap-2">
          <span className="text-[11px] font-medium text-muted-foreground">Amaryl endpoint p95 (from the collector)</span>
          <ul className="flex min-w-0 flex-col divide-y divide-border">
            {apiRows.map((r) => (
              <li key={r.endpoint} className="flex min-w-0 items-baseline justify-between gap-2 py-1.5 text-xs first:pt-0 last:pb-0">
                <span className="min-w-0 truncate font-mono text-muted-foreground">{r.endpoint}</span>
                <span className="shrink-0 font-mono tabular-nums text-foreground">{formatMs(r.p95_ms)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}

const PANEL_BODIES: Record<PrimitiveName, (args: { prim: ShippingSpeedPrimitive; data: ShippingSpeedResponse | null }) => React.ReactNode> = {
  waterfall: WaterfallBody,
  ci_burn: CiBurnBody,
  queue_capacity: QueueBody,
  friction: FrictionBody,
  control_plane: ControlPlaneBody,
}

const BANNER_TEXT: Record<SpeedStatus, string> = {
  ok: 'Shipping flow is healthy across all five primitives.',
  warn: 'Shipping flow needs attention.',
  red: 'Shipping flow is blocked.',
  unknown: 'Shipping speed status is unknown: no primitive has data yet.',
}

const BANNER_CLASS: Record<SpeedStatus, string> = {
  ok: 'border-[var(--color-live)]/30 bg-[var(--live-bg)] text-[var(--color-live)]',
  warn: 'border-[var(--attn-border)] bg-[var(--attn-bg)] text-[var(--color-attn)]',
  red: 'border-[var(--risk-border)] bg-[var(--risk-bg)] text-destructive',
  unknown: 'border-border bg-muted text-muted-foreground',
}

/** The window toggle: a segmented control, one button per window, `aria-pressed` on the active one. */
function WindowToggle({ window: active, onChange }: { window: SpeedWindow; onChange: (w: SpeedWindow) => void }) {
  return (
    <div className="inline-flex h-7 items-center rounded-md border border-border bg-muted p-0.5" role="group" aria-label="Shipping speed window">
      {SPEED_WINDOWS.map((w) => {
        const isActive = w === active
        return (
          <button
            key={w}
            type="button"
            aria-pressed={isActive}
            onClick={() => onChange(w)}
            className={cn(
              'inline-flex h-full cursor-pointer items-center rounded-sm px-2.5 text-xs font-medium tabular-nums transition-colors',
              isActive ? 'bg-accent text-accent-foreground' : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {WINDOW_LABELS[w]}
          </button>
        )
      })}
    </div>
  )
}

/** The status strip: every primitive's status side by side, so the banner's pick is verifiable at a glance. */
function PrimitiveStrip({ data }: { data: ShippingSpeedResponse | null }) {
  return (
    <ul className="flex min-w-0 flex-wrap gap-1.5" aria-label="Primitive statuses">
      {PRIMITIVE_ORDER.map((name) => {
        const status = panelStatus(data, name)
        const prim = data?.snapshot?.primitives?.[name]
        const hasData = hasPrimitiveData(prim)
        return (
          <li key={name}>
            <a
              href={`#fleet-speed-${name}`}
              className={cn(
                'inline-flex max-w-full items-center gap-1.5 rounded-sm border border-border bg-card px-2 py-1 text-[11px] text-muted-foreground transition-colors hover:border-input hover:text-foreground',
              )}
              title={hasData ? reasonText(prim) : 'No data'}
            >
              <Dot status={status} />
              <span className="truncate">{PRIMITIVE_LABELS[name]}</span>
              <span className="font-mono uppercase">{status}</span>
            </a>
          </li>
        )
      })}
    </ul>
  )
}

export function FleetSpeedView({ data, window, loading, refreshing: _refreshing, error, onChangeWindow, onRefresh, leads = [] }: FleetSpeedViewProps) {
  const status = bannerStatus(data)
  const pick = useMemo(() => bottleneck(data), [data])
  const generatedAt = data?.snapshot?.generated_at ?? null
  const rollup = data?.window_rollup ?? null
  const samples = rollup?.samples ?? null
  const alerts = data?.snapshot?.alerts ?? null
  const elapsed = data?.snapshot?.elapsed_ms ?? null
  const unavailable = data && !data.available ? unavailableText(data) : ''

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
          <span>Could not load shipping speed: {error}</span>
          <Button type="button" variant="ghost" size="sm" onClick={() => onRefresh(true)}>
            Retry
          </Button>
        </div>
      </div>
    )
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className={cn('mx-auto flex min-w-0 flex-col gap-4 p-4 max-sm:p-3', FLEET_CONTENT_CAP)} data-testid="fleet-speed-content" data-fleet-view="speed">
        {error && data && (
          <div
            className="flex items-center justify-between gap-2 rounded-md border border-[var(--attn-border)] bg-[var(--attn-bg)] px-3 py-2 text-xs text-[var(--color-attn)]"
            role="alert"
          >
            <span>Could not refresh shipping speed: {error}</span>
            <Button type="button" variant="ghost" size="sm" onClick={() => onRefresh(true)}>
              Retry
            </Button>
          </div>
        )}

        {/* Window toggle + provenance line */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <WindowToggle window={window} onChange={onChangeWindow} />
          <span className="font-mono text-[11px] text-muted-foreground tabular-nums" data-testid="fleet-speed-provenance">
            {unavailable
              ? 'no snapshot'
              : [
                  samples !== null ? `${samples} hourly samples` : null,
                  generatedAt ? `tick ${formatPT(generatedAt)}` : null,
                  elapsed !== null ? `collector ${formatMs(elapsed)}` : null,
                ]
                  .filter(Boolean)
                  .join(' · ')}
          </span>
        </div>

        {/* Top bottleneck banner: driven by the snapshot's status fields only */}
        <section
          role="status"
          aria-live="polite"
          aria-label="Shipping speed status"
          data-testid="fleet-speed-banner"
          data-status={unavailable ? 'unavailable' : status}
          className={cn(
            'flex min-w-0 flex-col gap-1.5 rounded-md border px-3.5 py-3',
            unavailable ? BANNER_CLASS.unknown : BANNER_CLASS[status],
          )}
        >
          {unavailable ? (
            <p className="text-sm font-medium">{unavailable}</p>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-semibold">{BANNER_TEXT[status]}</span>
                <Badge variant={speedBadgeVariant(status)} className="uppercase">
                  {status}
                </Badge>
                {pick && <span className="text-sm font-medium">· {PRIMITIVE_LABELS[pick.name]}</span>}
              </div>
              {pick && (
                <p className="break-words font-mono text-xs" data-testid="fleet-speed-bottleneck">
                  {reasonText(pick.primitive)}
                </p>
              )}
              <PrimitiveStrip data={data} />
              {alerts && (alerts.raised?.length || alerts.suppressed?.length) ? (
                <p className="text-xs">
                  {alerts.raised && alerts.raised.length > 0 ? `${alerts.raised.length} alert${alerts.raised.length === 1 ? '' : 's'} raised` : ''}
                  {alerts.raised?.length && alerts.suppressed?.length ? ' · ' : ''}
                  {alerts.suppressed && alerts.suppressed.length > 0 ? `${alerts.suppressed.length} suppressed (first tick)` : ''}
                </p>
              ) : null}
            </>
          )}
        </section>

        {/* The five universal primitive panels */}
        <LeadRowsContext.Provider value={leads}>
          <div className="grid min-w-0 grid-cols-1 gap-4 xl:grid-cols-2">
            {PRIMITIVE_ORDER.map((name) => (
              <Panel key={name} name={name} data={data}>
                {PANEL_BODIES[name]}
              </Panel>
            ))}
          </div>
        </LeadRowsContext.Provider>
      </div>
    </div>
  )
}
