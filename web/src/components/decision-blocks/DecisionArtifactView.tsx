/**
 * Decision Artifact v1 renderer for the Ask card.
 *
 * The server validates + locally hydrates `decision_view` (layout, artifacts,
 * resolved_live, warnings). This component re-validates the layout defensively
 * (fallback: one column in artifact order + warning), renders responsive
 * Canvas/GridRow containers via Tailwind container queries, reuses WidgetView
 * for inline table/compare/diagram/gallery/kpi_strip/chart/diff/checklist artifacts, and shows explicit
 * `Live · <as_of>` or `Unavailable` chrome for live refs.
 *
 * Group C blocks (param_picker, approval_matrix) are controlled components:
 * the parent owns `value` and receives the full next map through `onChange`.
 * Without a handler they stay display-only. Invariant: this view never renders
 * a gate submit action, never writes to Beads, and never calls `/api/answer`;
 * derived SafeExpr values recompute locally from hydrated live snapshots.
 */
import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'
import { Input } from '@/components/ui/input'
import { Slider } from '@/components/ui/slider'
import { Switch } from '@/components/ui/switch'
import { bindDecisionLayout, type DecisionGridRowNode, type DecisionLayoutNode } from '../../lib/decisionLayout'
import {
  computeDerivedValues,
  nextApprovalValues,
  nextParamValues,
  resolveApprovalValues,
  resolveParamValues,
  type ApprovalMatrixValue,
  type ParamPickerValue,
} from '../../lib/decisionBindings'
import { WidgetView } from '../../inbox/WidgetView'
import type {
  DecisionArtifact,
  DecisionApprovalMatrixArtifact,
  DecisionChartArtifact,
  DecisionCompareArtifact,
  DecisionDiagramArtifact,
  DecisionGalleryArtifact,
  DecisionParamPickerArtifact,
  DecisionTableArtifact,
  DecisionView,
  LiveArtifactResult,
  WidgetV1,
} from '../../types'

export interface ParamPickerBlockProps {
  artifact: DecisionParamPickerArtifact
  /** Controlled param values keyed by `param.key`; defaults fill omitted keys. */
  value?: ParamPickerValue | Record<string, unknown> | null
  /** Parent updates state; without this handler (or with readOnly) the block stays display-only. */
  onChange?: (next: ParamPickerValue) => void
  /** Already-hydrated live snapshots keyed by live artifact id (for SafeExpr `live_ref`). */
  liveData?: Record<string, unknown> | null
  readOnly?: boolean
  className?: string
}

export interface ApprovalMatrixBlockProps {
  artifact: DecisionApprovalMatrixArtifact
  /** Controlled per-row states keyed by `item.key`; defaults fill omitted keys. */
  value?: ApprovalMatrixValue | Record<string, unknown> | null
  /** Parent updates state; without this handler (or with readOnly) the block stays display-only. */
  onChange?: (next: ApprovalMatrixValue) => void
  readOnly?: boolean
  className?: string
}

export interface DecisionArtifactViewProps {
  view?: DecisionView | null
  /** `per <owner> · <age>` shown under inline artifacts. */
  provenance?: string
  /**
   * Controlled Group C binding values. Either keyed by artifact id
   * (`{ [artifactId]: values }`) or, when the card has one Group C artifact,
   * the values for that artifact directly.
   */
  value?: Record<string, unknown> | null
  /** Alias for `value` (artifact-keyed map). */
  values?: Record<string, unknown> | null
  onChange?: (artifactId: string, next: Record<string, unknown>) => void
  /** Per-kind controlled maps keyed by artifact id (take precedence over `value`). */
  paramValues?: Record<string, ParamPickerValue> | null
  onParamChange?: (artifactId: string, next: ParamPickerValue) => void
  approvalValues?: Record<string, ApprovalMatrixValue> | null
  onApprovalChange?: (artifactId: string, next: ApprovalMatrixValue) => void
  /** Optional extra live snapshots merged over `view.resolved_live` for derived `live_ref`s. */
  liveData?: Record<string, unknown> | null
  readOnly?: boolean
}

function formatValue(value: unknown): string {
  if (value === null || value === undefined) return '—'
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return '—'
    return String(value)
  }
  if (typeof value === 'boolean') return value ? 'yes' : 'no'
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function asWidget(artifact: DecisionArtifact): WidgetV1 | null {
  switch (artifact.kind) {
    case 'table':
      return artifact as DecisionTableArtifact as unknown as WidgetV1
    case 'compare':
      return artifact as DecisionCompareArtifact as unknown as WidgetV1
    case 'diagram':
      return artifact as DecisionDiagramArtifact as unknown as WidgetV1
    case 'gallery':
      return artifact as DecisionGalleryArtifact as unknown as WidgetV1
    case 'kpi_strip':
      return {
        kind: 'kpi_strip',
        ...(artifact.title !== undefined ? { title: artifact.title } : {}),
        items: artifact.items,
      }
    case 'chart': {
      const chart = artifact as DecisionChartArtifact
      return {
        kind: 'chart',
        ...(chart.title !== undefined ? { title: chart.title } : {}),
        chart_type: chart.chart_type,
        ...(chart.unit !== undefined ? { unit: chart.unit } : {}),
        labels: chart.labels,
        series: chart.series,
        ...(chart.reference_line !== undefined ? { reference_line: chart.reference_line } : {}),
      }
    }
    case 'diff': {
      // Strip the artifact id; WidgetView re-validates the closed diff shape
      // defensively (any extra or mode-mismatched key falls back).
      const rest: Record<string, unknown> = { ...(artifact as unknown as Record<string, unknown>) }
      delete rest.id
      return rest as unknown as WidgetV1
    }
    case 'checklist': {
      // Strip the artifact id; WidgetView re-validates the closed checklist
      // shape defensively (any extra key or malformed item falls back).
      const rest: Record<string, unknown> = { ...(artifact as unknown as Record<string, unknown>) }
      delete rest.id
      return rest as unknown as WidgetV1
    }
    default:
      return null
  }
}

function Metric({ label, value }: { label: string; value: unknown }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5 rounded-md border border-border bg-card px-2.5 py-1.5">
      <span className="text-[10px] font-semibold tracking-wider text-muted-foreground uppercase">{label}</span>
      <span className="min-w-0 break-words font-mono text-[12.5px] text-foreground">{formatValue(value)}</span>
    </div>
  )
}

function LiveEvals({ result }: { result: LiveArtifactResult }) {
  const summary = (result.summary && typeof result.summary === 'object'
    ? (result.summary as Record<string, unknown>)
    : {}) as Record<string, unknown>
  const arms = Array.isArray(result.arms) ? (result.arms as Array<Record<string, unknown>>) : []
  const metrics: Array<[string, unknown]> = [
    ['total calls', summary.total_calls],
    ['errors', summary.total_errors],
    ['error rate', summary.error_rate],
    ['beads', summary.total_beads],
    ['merged', summary.merged_beads],
    ['cost', summary.total_cost_usd],
  ]
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {result.window !== undefined && result.window !== null && result.window !== '' && (
        <div className="text-[11px] text-muted-foreground">Window · {formatValue(result.window)}</div>
      )}
      <div className="grid min-w-0 grid-cols-2 gap-2 @[560px]:grid-cols-3">
        {metrics
          .filter(([, value]) => value !== undefined && value !== null)
          .map(([label, value]) => (
            <Metric key={label} label={label} value={value} />
          ))}
      </div>
      {arms.length > 0 && (
        <div className="min-w-0 overflow-x-auto rounded-md border border-border bg-card">
          <table className="w-full border-collapse text-left text-[12px]">
            <thead>
              <tr className="bg-muted/50 text-[10.5px] uppercase tracking-wide text-muted-foreground">
                <th className="px-2.5 py-1.5 font-medium">Arm</th>
                <th className="px-2.5 py-1.5 font-medium">Beads</th>
                <th className="px-2.5 py-1.5 font-medium">Merged</th>
                <th className="px-2.5 py-1.5 font-medium">First pass</th>
                <th className="px-2.5 py-1.5 font-medium">Canary</th>
              </tr>
            </thead>
            <tbody>
              {arms.map((arm, i) => (
                <tr key={`${formatValue(arm.model)}-${i}`} className="border-t border-border">
                  <td className="px-2.5 py-1.5 font-mono text-[11.5px] text-foreground">{formatValue(arm.model)}</td>
                  <td className="px-2.5 py-1.5 text-muted-foreground">{formatValue(arm.beads)}</td>
                  <td className="px-2.5 py-1.5 text-muted-foreground">{formatValue(arm.merged)}</td>
                  <td className="px-2.5 py-1.5 text-muted-foreground">{formatValue(arm.first_pass_pct)}</td>
                  <td className="px-2.5 py-1.5 text-muted-foreground">{formatValue(arm.canary_verdict)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

function noticeScalar(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : ''
  if (typeof value === 'boolean') return value ? 'yes' : 'no'
  if (Array.isArray(value)) {
    return value.map((item) => noticeScalar(item)).filter(Boolean).join(', ')
  }
  return ''
}

/** Render a live_quota notice as a readable line; never fall through to JSON.stringify. */
function formatNotice(notice: unknown): string {
  if (notice === null || notice === undefined) return ''
  if (typeof notice !== 'object') return formatValue(notice)
  if (Array.isArray(notice)) return notice.map(formatNotice).filter(Boolean).join(' · ')
  const obj = notice as Record<string, unknown>
  const used = new Set<string>()
  const take = (keys: string[]): string => {
    for (const key of keys) {
      if (used.has(key) || !(key in obj) || obj[key] === null || obj[key] === undefined) continue
      used.add(key)
      const text = noticeScalar(obj[key])
      if (text) return text
    }
    return ''
  }
  const parts: string[] = []
  const provider = take(['provider', 'provider_id', 'vendor'])
  const model = take(['model', 'served'])
  if (provider || model) parts.push(provider && model ? `${provider}/${model}` : provider || model)
  const message = take(['message', 'label', 'why', 'reason', 'error', 'detail', 'text'])
  if (message) parts.push(message)
  const until = take(['until', 'expires_at', 'expiry', 'expires', 'resets_at'])
  if (until) parts.push(`until ${until}`)
  const status = take(['status', 'state'])
  if (status && status.toLowerCase() !== 'active') parts.push(status)
  for (const [key, value] of Object.entries(obj)) {
    if (used.has(key) || value === null || value === undefined) continue
    const text = typeof value === 'object' ? formatNotice(value) : noticeScalar(value)
    if (text) parts.push(`${key.replace(/_/g, ' ')}: ${text}`)
  }
  return parts.join(' · ')
}

function LiveQuota({ result }: { result: LiveArtifactResult }) {
  const providers = Array.isArray(result.providers) ? (result.providers as Array<Record<string, unknown>>) : []
  const rawNotices = result.limit_notices
  const noticeLines = Array.isArray(rawNotices)
    ? rawNotices.map(formatNotice).filter(Boolean)
    : rawNotices !== undefined && rawNotices !== null && rawNotices !== ''
      ? [formatNotice(rawNotices)].filter(Boolean)
      : []
  const structuredNotices = rawNotices !== null && typeof rawNotices === 'object'
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {providers.map((provider, i) => {
        const windows = Array.isArray(provider.windows) ? (provider.windows as Array<Record<string, unknown>>) : []
        return (
          <div key={`${formatValue(provider.id)}-${i}`} className="min-w-0 rounded-md border border-border bg-card px-2.5 py-2">
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-[12.5px] font-medium text-foreground">{formatValue(provider.label || provider.id)}</span>
              {provider.primary === true && <span className="text-[10.5px] text-muted-foreground">primary</span>}
            </div>
            {windows.length > 0 && (
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {windows.map((win, j) => (
                  <span
                    key={`${formatValue(win.id)}-${j}`}
                    className="rounded border border-border bg-muted/40 px-2 py-1 font-mono text-[11px] text-muted-foreground"
                  >
                    {formatValue(win.label || win.id)}
                    {win.left_pct !== undefined && ` · ${formatValue(win.left_pct)}% left`}
                    {win.resets_at !== undefined && ` · resets ${formatValue(win.resets_at)}`}
                  </span>
                ))}
              </div>
            )}
          </div>
        )
      })}
      {structuredNotices ? (
        noticeLines.length > 0 && (
          <div className="flex min-w-0 flex-col gap-1 text-[11px] text-muted-foreground">
            <span>Notices</span>
            <ul className="m-0 flex list-none flex-col gap-1 p-0" data-testid="decision-live-quota-notices">
              {noticeLines.map((line, i) => (
                <li key={i} data-testid="decision-live-quota-notice" className="min-w-0 break-words">
                  {line}
                </li>
              ))}
            </ul>
          </div>
        )
      ) : (
        rawNotices !== undefined && (
          <div className="text-[11px] text-muted-foreground">Notices · {formatValue(rawNotices)}</div>
        )
      )}
    </div>
  )
}

function LivePool({ result }: { result: LiveArtifactResult }) {
  const workers = Array.isArray(result.workers) ? (result.workers as Array<Record<string, unknown>>) : []
  const counts = (result.counts && typeof result.counts === 'object'
    ? (result.counts as Record<string, unknown>)
    : {}) as Record<string, unknown>
  const host = (result.host && typeof result.host === 'object'
    ? (result.host as Record<string, unknown>)
    : {}) as Record<string, unknown>
  const memory = (host.memory && typeof host.memory === 'object'
    ? (host.memory as Record<string, unknown>)
    : {}) as Record<string, unknown>
  const hosts = Array.isArray(result.hosts)
    ? (result.hosts as Array<Record<string, unknown>>).filter((h) => h && typeof h === 'object')
    : []
  const finiteNumber = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) ? value : undefined
  const cuBalance = finiteNumber(result.cu_balance)
  const cuFloor = finiteNumber(result.cu_floor)
  const maxVms = finiteNumber(result.max_vms)
  const maxWorkersPerHost = finiteNumber(result.max_workers_per_host)
  const activeCount = finiteNumber(result.active_count)
  const totalActiveWorkers = finiteNumber(result.total_active_workers)
  const hostedActiveWorkers = hosts.reduce((sum, h) => sum + (finiteNumber(h.active_workers) ?? 0), 0)
  const hostedCapacity = hosts.reduce((sum, h) => sum + (finiteNumber(h.max_workers) ?? 0), 0)
  const usedSlots = totalActiveWorkers ?? (hosts.length > 0 ? hostedActiveWorkers : undefined)
  const totalSlots = maxVms !== undefined && maxVms > 0 && maxWorkersPerHost !== undefined && maxWorkersPerHost > 0
    ? maxVms * maxWorkersPerHost
    : hostedCapacity > 0 ? hostedCapacity : undefined
  const cuText = cuBalance !== undefined
    ? `${cuBalance.toFixed(1)} CU${cuFloor !== undefined && cuFloor > 0 ? ` (floor ${Math.round(cuFloor)})` : ''}`
    : undefined
  const slotsText = usedSlots !== undefined
    ? `${usedSlots}/${totalSlots !== undefined && totalSlots > 0 ? totalSlots : '—'}`
    : undefined
  const vmsText = activeCount !== undefined
    ? `${activeCount}/${maxVms !== undefined && maxVms > 0 ? maxVms : '—'}`
    : undefined
  const metrics: Array<[string, unknown]> = [
    ['CU balance', cuText],
    ['used / total slots', slotsText],
    ['VMs', vmsText],
    ['workers', counts.total ?? totalActiveWorkers ?? (workers.length > 0 ? workers.length : undefined)],
    ['running', counts.running],
    ['host memory', memory.total_gb !== undefined ? `${formatValue(memory.total_gb)} GB` : undefined],
    ['used', memory.used_pct !== undefined ? `${formatValue(memory.used_pct)}%` : undefined],
  ]
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="grid min-w-0 grid-cols-2 gap-2 @[560px]:grid-cols-4">
        {metrics
          .filter(([, value]) => value !== undefined && value !== null && value !== '')
          .map(([label, value]) => (
            <Metric key={label} label={label} value={value} />
          ))}
      </div>
      {hosts.length > 0 && (
        <ul className="m-0 flex list-none flex-col gap-1 p-0">
          {hosts.map((poolHost, i) => (
            <li
              key={`${formatValue(poolHost.name)}-${i}`}
              data-testid="decision-live-pool-host"
              className="flex min-w-0 flex-wrap items-center gap-1.5 rounded-md border border-border bg-card px-2.5 py-1.5 text-[11.5px]"
            >
              <span className="font-mono text-foreground">{formatValue(poolHost.name)}</span>
              <span className="rounded border border-border bg-muted/40 px-1.5 py-0.5 text-muted-foreground">
                {formatValue(poolHost.state)}
              </span>
              {poolHost.backend !== undefined && <span className="text-muted-foreground">{formatValue(poolHost.backend)}</span>}
              <span className="font-mono text-muted-foreground tabular-nums">
                workers {formatValue(poolHost.active_workers)}/{formatValue(poolHost.max_workers)}
              </span>
            </li>
          ))}
        </ul>
      )}
      {workers.length > 0 && (
        <ul className="m-0 flex list-none flex-col gap-1 p-0">
          {workers.map((worker, i) => (
            <li
              key={`${formatValue(worker.session_id)}-${i}`}
              className="flex min-w-0 flex-wrap items-center gap-1.5 rounded-md border border-border bg-card px-2.5 py-1.5 text-[11.5px]"
            >
              <span className="font-mono text-foreground">{formatValue(worker.bead_id || worker.session_id)}</span>
              <span className="rounded border border-border bg-muted/40 px-1.5 py-0.5 text-muted-foreground">
                {formatValue(worker.state)}
              </span>
              <span className="text-muted-foreground">{formatValue(worker.backend)}</span>
              {worker.host !== undefined && <span className="text-muted-foreground">· {formatValue(worker.host)}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function LiveShipping({ result }: { result: LiveArtifactResult }) {
  const primitives = (result.primitives && typeof result.primitives === 'object'
    ? (result.primitives as Record<string, unknown>)
    : {}) as Record<string, unknown>
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="grid min-w-0 grid-cols-2 gap-2 @[560px]:grid-cols-4">
        <Metric label="shipping" value={result.shipping_status} />
        <Metric label="repo" value={result.repo} />
        <Metric label="window" value={result.window} />
      </div>
      {Object.keys(primitives).length > 0 && (
        <div className="grid min-w-0 grid-cols-2 gap-2 @[560px]:grid-cols-3">
          {Object.entries(primitives).map(([key, value]) => {
            if (value && typeof value === 'object' && !Array.isArray(value)) {
              const row = value as Record<string, unknown>
              const summary = row.status ?? row.score ?? row.value ?? row.elapsed_ms ?? row.count
              return <Metric key={key} label={key.replace(/_/g, ' ')} value={summary !== undefined ? summary : value} />
            }
            return <Metric key={key} label={key.replace(/_/g, ' ')} value={value} />
          })}
        </div>
      )}
    </div>
  )
}

function LiveBeadTree({ result }: { result: LiveArtifactResult }) {
  const nodes = Array.isArray(result.nodes) ? (result.nodes as Array<Record<string, unknown>>) : []
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="text-[11px] text-muted-foreground">
        Root · <span className="font-mono text-foreground">{formatValue(result.root_id)}</span> · {nodes.length} nodes
      </div>
      <ul className="m-0 flex list-none flex-col gap-1 p-0">
        {nodes.map((node, i) => {
          const depth = typeof node.depth === 'number' && Number.isFinite(node.depth) ? Math.max(0, Math.min(6, node.depth)) : 0
          return (
            <li
              key={`${formatValue(node.id)}-${i}`}
              data-testid="decision-tree-node"
              data-node-id={formatValue(node.id)}
              className="flex min-w-0 flex-wrap items-center gap-1.5 rounded-md border border-border bg-card px-2.5 py-1.5 text-[11.5px]"
              style={{ marginLeft: depth * 12 }}
            >
              <span className="font-mono text-foreground">{formatValue(node.id)}</span>
              <span className="min-w-0 break-words text-muted-foreground">{formatValue(node.title)}</span>
              {node.status !== undefined && (
                <span className="rounded border border-border bg-muted/40 px-1.5 py-0.5 text-muted-foreground">
                  {formatValue(node.status)}
                </span>
              )}
              {node.relation !== undefined && node.depth !== 0 && (
                <span className="text-[10.5px] text-muted-foreground">{formatValue(node.relation)}</span>
              )}
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function LiveArtifactBlock({
  artifact,
  result,
}: {
  artifact: DecisionArtifact
  result: LiveArtifactResult | undefined
}) {
  const title = artifact.title || 'Live data'
  const ok = Boolean(result && result.status === 'ok')
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <h3 className="m-0 text-[14px] leading-5 font-semibold tracking-tight text-foreground">{title}</h3>
        {ok ? (
          <span
            data-testid="decision-live-live"
            className="inline-flex shrink-0 items-center gap-1 rounded-full border border-[var(--color-live)]/30 bg-[var(--live-bg)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--color-live)]"
          >
            <span aria-hidden className="size-1.5 rounded-full bg-[var(--color-live)]" />
            Live · {formatValue(result?.as_of)}
          </span>
        ) : (
          <span
            data-testid="decision-live-unavailable"
            className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border bg-muted/50 px-2 py-0.5 font-mono text-[10.5px] text-muted-foreground"
          >
            Unavailable{result?.reason ? ` · ${formatValue(result.reason)}` : ''}
          </span>
        )}
      </div>
      {ok && result ? (
        <div className="min-w-0">
          {artifact.kind === 'live_evals' && <LiveEvals result={result} />}
          {artifact.kind === 'live_quota' && <LiveQuota result={result} />}
          {artifact.kind === 'live_pool' && <LivePool result={result} />}
          {artifact.kind === 'live_shipping' && <LiveShipping result={result} />}
          {artifact.kind === 'live_bead_tree' && <LiveBeadTree result={result} />}
        </div>
      ) : (
        <p className="m-0 rounded-md border border-dashed border-border bg-muted/30 px-2.5 py-2 text-[11.5px] text-muted-foreground">
          {result?.reason ? formatValue(result.reason) : 'No live snapshot was attached to this artifact.'}
        </p>
      )}
    </div>
  )
}

function PassthroughArtifact({ artifact }: { artifact: DecisionParamPickerArtifact | DecisionApprovalMatrixArtifact }) {
  return (
    <div data-testid="decision-artifact-passthrough" className="flex min-w-0 flex-col gap-2">
      <BindingHeader artifact={artifact} interactive={false} />
      {artifact.kind === 'param_picker' ? (
        <div className="flex min-w-0 flex-col gap-2">
          <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
            {artifact.params.map((param, i) => (
              <li key={`${param.key}-${i}`} className="min-w-0 rounded-md border border-border bg-card px-2.5 py-1.5">
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <span className="text-[12px] font-medium text-foreground">{param.label}</span>
                  <span className="font-mono text-[10.5px] text-muted-foreground">{param.key}</span>
                  <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">{param.type}</span>
                </div>
                <div className="mt-1 flex min-w-0 flex-wrap gap-x-2.5 gap-y-0.5 text-[11.5px] text-muted-foreground">
                  <span>default {formatValue(param.default)}</span>
                  {param.choices && param.choices.length > 0 && <span>choices · {param.choices.join(' / ')}</span>}
                  {param.min !== undefined && <span>min {formatValue(param.min)}</span>}
                  {param.max !== undefined && <span>max {formatValue(param.max)}</span>}
                  {param.step !== undefined && <span>step {formatValue(param.step)}</span>}
                  {param.unit && <span>unit {param.unit}</span>}
                </div>
              </li>
            ))}
          </ul>
          {(artifact.derived ?? []).length > 0 && (
            <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
              {(artifact.derived ?? []).map((derived, i) => (
                <li key={`${derived.key}-${i}`} className="min-w-0 rounded-md border border-dashed border-border bg-muted/20 px-2.5 py-1.5">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <span className="text-[12px] font-medium text-foreground">{derived.label}</span>
                    <span className="font-mono text-[10.5px] text-muted-foreground">{derived.key}</span>
                    <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">{derived.format}</span>
                  </div>
                  <div className="mt-1 flex min-w-0 flex-wrap gap-x-2.5 gap-y-0.5 text-[11.5px] text-muted-foreground">
                    {derived.warn_above !== undefined && <span>warn above {formatValue(derived.warn_above)}</span>}
                    {derived.warn_below !== undefined && <span>warn below {formatValue(derived.warn_below)}</span>}
                    <span className="break-all font-mono text-[10.5px]">expr · {formatValue(derived.expr)}</span>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : (
        <div className="min-w-0 overflow-x-auto rounded-md border border-border bg-card">
          <table className="w-full border-collapse text-left text-[12px]">
            <thead>
              <tr className="bg-muted/50 text-[10.5px] uppercase tracking-wide text-muted-foreground">
                <th className="px-2.5 py-1.5 font-medium">Item</th>
                <th className="px-2.5 py-1.5 font-medium">Key</th>
                <th className="px-2.5 py-1.5 font-medium">Default</th>
                <th className="px-2.5 py-1.5 font-medium">Detail</th>
              </tr>
            </thead>
            <tbody>
              {artifact.items.map((item, i) => (
                <tr key={`${item.key}-${i}`} className="border-t border-border">
                  <td className="px-2.5 py-1.5 font-medium text-foreground">{item.label}</td>
                  <td className="px-2.5 py-1.5 font-mono text-[11px] text-muted-foreground">{item.key}</td>
                  <td className="px-2.5 py-1.5 text-muted-foreground">{formatValue(item.default)}</td>
                  <td className="px-2.5 py-1.5 text-muted-foreground">{item.detail ? formatValue(item.detail) : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

function BindingHeader({
  artifact,
  interactive = true,
}: {
  artifact: DecisionParamPickerArtifact | DecisionApprovalMatrixArtifact
  interactive?: boolean
}) {
  const bindOptions = artifact.bind_options ?? []
  return (
    <>
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <h3 className="m-0 text-[14px] leading-5 font-semibold tracking-tight text-foreground">
          {artifact.title}
        </h3>
        <span className="rounded-full border border-border bg-muted/40 px-2 py-0.5 text-[10.5px] text-muted-foreground">
          {interactive ? 'Local binding · no write' : 'Display only · controls next milestone'}
        </span>
      </div>
      {bindOptions.length > 0 && (
        <div className="text-[11px] text-muted-foreground">Binds options · {bindOptions.join(' · ')}</div>
      )}
    </>
  )
}

function clampSliderValue(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.max(min, Math.min(max, value))
}

/**
 * Interactive, controlled parameter picker. Values come from the parent and
 * every edit emits the full next map; derived SafeExpr values (including
 * already-hydrated `live_ref`s) recompute locally. No network calls, no submit
 * authority, and display-only passthrough when `onChange` is absent/readOnly.
 */
export function ParamPickerBlock({
  artifact,
  value,
  onChange,
  liveData,
  readOnly,
  className,
}: ParamPickerBlockProps) {
  if (typeof onChange !== 'function' || readOnly) {
    return <PassthroughArtifact artifact={artifact} />
  }
  const values = resolveParamValues(artifact, value)
  const derived = computeDerivedValues(artifact, values, liveData)
  const emit = (key: string, raw: unknown): void => {
    const next = nextParamValues(artifact, values, key, raw)
    if (next) onChange(next)
  }

  return (
    <div
      data-testid="decision-param-picker"
      data-binding-kind="param_picker"
      className={cn('flex min-w-0 flex-col gap-2', className)}
    >
      <BindingHeader artifact={artifact} />
      <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
        {artifact.params.map((param) => {
          const current = values[param.key]
          const numeric = param.type === 'int' || param.type === 'number'
          const numericValue = typeof current === 'number'
            ? current
            : typeof current === 'boolean'
              ? (current ? 1 : 0)
              : Number(current)
          const min = param.min
          const max = param.max
          const useSlider = numeric && typeof min === 'number' && typeof max === 'number' && max > min
          const step = param.step !== undefined ? param.step : 1
          return (
            <li
              key={param.key}
              data-testid={`decision-param-${param.key}`}
              data-param-key={param.key}
              data-param-type={param.type}
              className="min-w-0 rounded-md border border-border bg-card px-2.5 py-1.5"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <span className="text-[12px] font-medium text-foreground">{param.label}</span>
                <span className="font-mono text-[10.5px] text-muted-foreground">{param.key}</span>
                <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">{param.type}</span>
                {param.unit && <span className="text-[10.5px] text-muted-foreground">{param.unit}</span>}
              </div>
              <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-2">
                {useSlider && (
                  <Slider
                    className="min-w-[140px] flex-1"
                    min={min}
                    max={max}
                    step={step}
                    value={[clampSliderValue(numericValue, min, max)]}
                    onValueChange={(nextValues) => {
                      const next = nextValues[0]
                      if (typeof next === 'number') emit(param.key, next)
                    }}
                    aria-label={param.label}
                    thumbProps={{
                      'data-testid': `decision-param-slider-${param.key}`,
                      'aria-label': param.label,
                      'aria-valuetext': `${formatValue(current)}${param.unit ? ` ${param.unit}` : ''}`,
                    }}
                  />
                )}
                {numeric && (
                  <Input
                    type="number"
                    className="w-24 shrink-0"
                    min={min}
                    max={max}
                    step={param.type === 'int' ? step : param.step ?? 'any'}
                    value={formatValue(current)}
                    onChange={(event) => emit(param.key, event.target.value)}
                    aria-label={param.label}
                    data-testid={`decision-param-input-${param.key}`}
                  />
                )}
                {param.type === 'bool' && (
                  <Switch
                    checked={Boolean(current)}
                    onCheckedChange={(checked) => emit(param.key, checked === true)}
                    aria-label={param.label}
                    data-testid={`decision-param-switch-${param.key}`}
                  />
                )}
                {param.type === 'enum' && (
                  <select
                    className="h-7 min-w-36 rounded-md border border-input bg-muted px-2 py-1 text-[12px] text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    value={typeof current === 'string' ? current : ''}
                    onChange={(event) => emit(param.key, event.target.value)}
                    aria-label={param.label}
                    data-testid={`decision-param-select-${param.key}`}
                  >
                    {(param.choices ?? []).map((choice) => (
                      <option key={choice} value={choice}>
                        {choice}
                      </option>
                    ))}
                  </select>
                )}
              </div>
              <div className="mt-1 flex min-w-0 flex-wrap gap-x-2.5 gap-y-0.5 text-[11.5px] text-muted-foreground">
                <span>default {formatValue(param.default)}</span>
                {param.choices && param.choices.length > 0 && <span>choices · {param.choices.join(' / ')}</span>}
                {param.min !== undefined && <span>min {formatValue(param.min)}</span>}
                {param.max !== undefined && <span>max {formatValue(param.max)}</span>}
                {param.step !== undefined && <span>step {formatValue(param.step)}</span>}
              </div>
            </li>
          )
        })}
      </ul>
      {derived.length > 0 && (
        <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
          {derived.map((item) => (
            <li
              key={item.key}
              data-testid="decision-derived"
              data-derived-key={item.key}
              data-derived-value={item.value === null ? '' : String(item.value)}
              data-derived-warning={item.warning ?? undefined}
              className="min-w-0 rounded-md border border-dashed border-border bg-muted/20 px-2.5 py-1.5"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <span className="text-[12px] font-medium text-foreground">{item.label}</span>
                <span className="font-mono text-[10.5px] text-muted-foreground">{item.key}</span>
                <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">{item.format}</span>
                <span
                  data-testid={`decision-derived-value-${item.key}`}
                  className="ml-auto font-mono text-[12.5px] font-semibold text-foreground tabular-nums"
                >
                  {item.text}
                </span>
              </div>
              <div className="mt-1 flex min-w-0 flex-wrap gap-x-2.5 gap-y-0.5 text-[11.5px] text-muted-foreground">
                {item.warning && (
                  <span className="text-destructive" data-testid={`decision-derived-warning-${item.key}`}>
                    {item.warning === 'above' ? 'above warning threshold' : 'below warning threshold'}
                  </span>
                )}
                {item.spec.warn_above !== undefined && <span>warn above {formatValue(item.spec.warn_above)}</span>}
                {item.spec.warn_below !== undefined && <span>warn below {formatValue(item.spec.warn_below)}</span>}
                <span className="break-all font-mono text-[10.5px]">expr · {formatValue(item.spec.expr)}</span>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/**
 * Interactive, controlled approval matrix with one local toggle per row.
 * It only emits the next row map to the parent; it never renders a submit
 * action or writes to the server.
 */
export function ApprovalMatrixBlock({
  artifact,
  value,
  onChange,
  readOnly,
  className,
}: ApprovalMatrixBlockProps) {
  if (typeof onChange !== 'function' || readOnly) {
    return <PassthroughArtifact artifact={artifact} />
  }
  const values = resolveApprovalValues(artifact, value)
  const emit = (key: string, checked: boolean): void => {
    const next = nextApprovalValues(artifact, values, key, checked ? 'approve' : 'hold')
    if (next) onChange(next)
  }

  return (
    <div
      data-testid="decision-approval-matrix"
      data-binding-kind="approval_matrix"
      className={cn('flex min-w-0 flex-col gap-2', className)}
    >
      <BindingHeader artifact={artifact} />
      <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
        {artifact.items.map((item) => {
          const state = values[item.key]
          const checked = state === 'approve'
          return (
            <li
              key={item.key}
              data-testid={`decision-approval-row-${item.key}`}
              data-item-key={item.key}
              data-approval-state={state}
              className="flex min-w-0 items-center gap-2 rounded-md border border-border bg-card px-2.5 py-1.5"
            >
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <span className="text-[12px] font-medium text-foreground">{item.label}</span>
                  <span className="font-mono text-[10.5px] text-muted-foreground">{item.key}</span>
                </div>
                {item.detail && <span className="text-[11.5px] text-muted-foreground">{item.detail}</span>}
              </div>
              <span
                data-testid={`decision-approval-state-${item.key}`}
                className="font-mono text-[10.5px] text-muted-foreground"
              >
                {state}
              </span>
              <Switch
                checked={checked}
                onCheckedChange={(next) => emit(item.key, next === true)}
                aria-label={item.label}
                data-testid={`decision-approval-toggle-${item.key}`}
              />
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function ArtifactBody({
  artifact,
  view,
  provenance,
  span2,
  value,
  onChange,
  liveData,
  readOnly,
}: {
  artifact: DecisionArtifact
  view: DecisionView
  provenance?: string
  span2?: boolean
  value?: Record<string, unknown>
  onChange?: (next: Record<string, unknown>) => void
  liveData?: Record<string, unknown> | null
  readOnly?: boolean
}) {
  const widget = asWidget(artifact)
  const live = artifact.kind.startsWith('live_')
  const showProvenance = !live && Boolean(provenance)
  const baseLive = (view.resolved_live as unknown as Record<string, unknown> | undefined) ?? {}
  const resolvedLive = liveData ? { ...baseLive, ...liveData } : baseLive
  return (
    <div
      data-testid="decision-artifact"
      data-artifact-id={artifact.id}
      data-artifact-kind={artifact.kind}
      className={cn(
        '@container flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-card p-3',
        span2 && 'min-w-0 @[560px]:col-span-2',
      )}
    >
      {widget && <WidgetView widget={widget} />}
      {live && (
        <LiveArtifactBlock
          artifact={artifact}
          result={view.resolved_live ? view.resolved_live[artifact.id] : undefined}
        />
      )}
      {!widget && !live && artifact.kind === 'param_picker' && (
        <ParamPickerBlock
          artifact={artifact}
          value={value}
          onChange={onChange as ((next: ParamPickerValue) => void) | undefined}
          liveData={resolvedLive}
          readOnly={readOnly}
        />
      )}
      {!widget && !live && artifact.kind === 'approval_matrix' && (
        <ApprovalMatrixBlock
          artifact={artifact}
          value={value}
          onChange={onChange as ((next: ApprovalMatrixValue) => void) | undefined}
          readOnly={readOnly}
        />
      )}
      {!widget && !live && artifact.kind !== 'param_picker' && artifact.kind !== 'approval_matrix' && (
        <div data-testid="decision-artifact-passthrough" className="text-[12px] text-muted-foreground">
          {artifact.title || artifact.kind}
        </div>
      )}
      {showProvenance && (
        <div data-testid="decision-artifact-provenance" className="text-[10.5px] text-muted-foreground">
          {provenance}
        </div>
      )}
    </div>
  )
}

function GridRow({
  node,
  renderChild,
}: {
  node: DecisionGridRowNode
  renderChild: (id: string) => ReactNode
}) {
  const columns = node.columns === 2 ? 2 : 1
  return (
    <div
      data-testid="decision-grid-row"
      data-columns={columns}
      data-ratio={node.ratio || undefined}
      className={cn(
        'decision-grid-row grid min-w-0 gap-3',
        columns === 2 ? 'grid-cols-1 @[560px]:grid-cols-2' : 'grid-cols-1',
      )}
    >
      {node.children.map((id) => (
        <div key={id} className="contents">
          {renderChild(id)}
        </div>
      ))}
    </div>
  )
}

export function DecisionArtifactView({
  view,
  provenance,
  value,
  values,
  onChange,
  paramValues,
  onParamChange,
  approvalValues,
  onApprovalChange,
  liveData,
  readOnly,
}: DecisionArtifactViewProps) {
  if (!view || !Array.isArray(view.artifacts) || view.artifacts.length === 0) {
    const warnings = view && Array.isArray(view.warnings) ? view.warnings : []
    if (warnings.length === 0) return null
    return (
      <section data-testid="decision-artifacts" className="@container min-w-0 space-y-2">
        <div data-testid="decision-artifact-warnings" role="status" className="rounded-md border border-border bg-muted/40 px-3 py-2 text-[11.5px] text-muted-foreground">
          {warnings.map((warning, i) => (
            <div key={i}>{warning}</div>
          ))}
        </div>
      </section>
    )
  }
  const artifacts = view.artifacts
  const binding = bindDecisionLayout(view.layout, artifacts)
  const warnings = [...(Array.isArray(view.warnings) ? view.warnings : []), ...binding.warnings]
  const byId = new Map(artifacts.map((artifact) => [artifact.id, artifact] as const))
  const layout = binding.layout
  const elements = layout?.elements || {}
  const rootId = layout?.root || ''

  // Pre-order traversal of the bound layout's artifact refs (React hasn't rendered the
  // child components yet, so compute placement statically). Anything unreferenced by a
  // valid partial layout is appended below in artifact order, never silently hidden.
  const referencedRefs = new Set<string>()
  const visitedNodes = new Set<string>()
  const collectRefs = (nodeId: string): void => {
    if (visitedNodes.has(nodeId)) return
    visitedNodes.add(nodeId)
    const node: DecisionLayoutNode | undefined = elements[nodeId]
    if (!node) return
    if (node.type === 'Artifact') {
      referencedRefs.add(node.artifact_ref)
      return
    }
    for (const child of node.children) collectRefs(child)
  }
  if (rootId) collectRefs(rootId)

  const sharedValues = values ?? value
  const bindingValueFor = (artifactId: string): Record<string, unknown> | undefined => {
    if (sharedValues && typeof sharedValues === 'object') {
      const scoped = sharedValues[artifactId]
      if (scoped && typeof scoped === 'object' && !Array.isArray(scoped)) {
        return scoped as Record<string, unknown>
      }
      // A single Group C artifact may be controlled with its values directly.
      return sharedValues as Record<string, unknown>
    }
    return undefined
  }
  const paramValueFor = (artifactId: string, kind: string): Record<string, unknown> | undefined => {
    const scoped = paramValues && typeof paramValues === 'object' ? paramValues[artifactId] : undefined
    if (scoped) return scoped as Record<string, unknown>
    if (kind === 'param_picker') return bindingValueFor(artifactId)
    return undefined
  }
  const approvalValueFor = (artifactId: string, kind: string): Record<string, unknown> | undefined => {
    const scoped = approvalValues && typeof approvalValues === 'object' ? approvalValues[artifactId] : undefined
    if (scoped) return scoped as Record<string, unknown>
    if (kind === 'approval_matrix') return bindingValueFor(artifactId)
    return undefined
  }
  const bindingHandlerFor = (
    artifactId: string,
    kind: string,
  ): ((next: Record<string, unknown>) => void) | undefined => {
    if (kind === 'param_picker' && onParamChange) {
      return (next) => onParamChange(artifactId, next as ParamPickerValue)
    }
    if (kind === 'approval_matrix' && onApprovalChange) {
      return (next) => onApprovalChange(artifactId, next as ApprovalMatrixValue)
    }
    if (onChange) return (next) => onChange(artifactId, next)
    return undefined
  }

  const renderArtifactById = (artifactId: string, span2?: boolean): ReactNode => {
    const artifact = byId.get(artifactId)
    // Keep artifact containers keyed by node wrapper; missing artifact ids render nothing.
    if (!artifact) return null
    const valueFor = artifact.kind === 'param_picker'
      ? paramValueFor(artifactId, artifact.kind)
      : artifact.kind === 'approval_matrix'
        ? approvalValueFor(artifactId, artifact.kind)
        : undefined
    const handler = artifact.kind === 'param_picker' || artifact.kind === 'approval_matrix'
      ? bindingHandlerFor(artifactId, artifact.kind)
      : undefined
    return (
      <ArtifactBody
        artifact={artifact}
        view={view}
        provenance={provenance}
        span2={span2}
        value={valueFor}
        onChange={handler}
        liveData={liveData}
        readOnly={readOnly}
      />
    )
  }

  const renderNode = (nodeId: string): ReactNode => {
    const node: DecisionLayoutNode | undefined = elements[nodeId]
    if (!node) return null
    if (node.type === 'Canvas') {
      return (
        <div key={nodeId} data-testid="decision-canvas" className="flex min-w-0 flex-col gap-3">
          {node.children.map((childId) => (
            <div key={childId} className="contents">
              {renderNode(childId)}
            </div>
          ))}
        </div>
      )
    }
    if (node.type === 'GridRow') {
      return <GridRow key={nodeId} node={node} renderChild={(childId) => renderNode(childId)} />
    }
    if (node.type === 'Artifact') {
      return <div key={nodeId} className="contents">{renderArtifactById(node.artifact_ref, node.span === 2)}</div>
    }
    return null
  }

  // Render the bound layout first. Artifacts the layout did not reference (valid, but
  // never silently hidden) follow in artifact order in a single column.
  const rootNode = layout && rootId ? renderNode(rootId) : null
  const missing = artifacts.filter((artifact) => !referencedRefs.has(artifact.id))
  const canvasFallback = !rootNode ? (
    <div data-testid="decision-canvas" className="flex min-w-0 flex-col gap-3">
      <div data-testid="decision-grid-row" data-columns="1" className="decision-grid-row grid min-w-0 grid-cols-1 gap-3">
        {missing.map((artifact) => (
          <div key={artifact.id} className="contents">
            {renderArtifactById(artifact.id)}
          </div>
        ))}
      </div>
    </div>
  ) : null

  return (
    <section
      data-testid="decision-artifacts"
      aria-label="Decision artifacts"
      className="@container flex min-w-0 flex-col gap-3"
    >
      {warnings.length > 0 && (
        <div
          data-testid="decision-artifact-warnings"
          role="status"
          className="flex min-w-0 flex-col gap-0.5 rounded-md border border-border bg-muted/40 px-3 py-2 text-[11.5px] text-muted-foreground"
        >
          {warnings.map((warning, i) => (
            <div key={i}>{warning}</div>
          ))}
        </div>
      )}
      {rootNode}
      {canvasFallback}
      {rootNode && missing.length > 0 && (
        <div data-testid="decision-grid-row" data-columns="1" className="decision-grid-row grid min-w-0 grid-cols-1 gap-3">
          {missing.map((artifact) => (
            <div key={artifact.id} className="contents">
              {renderArtifactById(artifact.id)}
            </div>
          ))}
        </div>
      )}
    </section>
  )
}
