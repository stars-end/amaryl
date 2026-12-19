/**
 * Read-only Decision Artifact v1 renderer for the Ask card.
 *
 * The server validates + locally hydrates `decision_view` (layout, artifacts,
 * resolved_live, warnings). This component re-validates the layout defensively
 * (fallback: one column in artifact order + warning), renders responsive
 * Canvas/GridRow containers via Tailwind container queries, reuses WidgetView
 * for inline table/compare/diagram/gallery artifacts, and shows explicit
 * `Live · <as_of>` or `Unavailable` chrome for live refs.
 *
 * Invariant: this view never writes to Beads. Group C shapes (param_picker,
 * approval_matrix) are passed through as display-only text until the next
 * milestone; nothing here renders a gate action or form control.
 */
import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'
import { bindDecisionLayout, type DecisionGridRowNode, type DecisionLayoutNode } from '../../lib/decisionLayout'
import { WidgetView } from '../../inbox/WidgetView'
import type {
  DecisionArtifact,
  DecisionApprovalMatrixArtifact,
  DecisionCompareArtifact,
  DecisionDiagramArtifact,
  DecisionGalleryArtifact,
  DecisionParamPickerArtifact,
  DecisionTableArtifact,
  DecisionView,
  LiveArtifactResult,
  WidgetV1,
} from '../../types'

export interface DecisionArtifactViewProps {
  view?: DecisionView | null
  /** `per <owner> · <age>` shown under inline artifacts. */
  provenance?: string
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

function LiveQuota({ result }: { result: LiveArtifactResult }) {
  const providers = Array.isArray(result.providers) ? (result.providers as Array<Record<string, unknown>>) : []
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
      {result.limit_notices !== undefined && (
        <div className="text-[11px] text-muted-foreground">Notices · {formatValue(result.limit_notices)}</div>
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
  const bindOptions = artifact.bind_options ?? []
  return (
    <div data-testid="decision-artifact-passthrough" className="flex min-w-0 flex-col gap-2">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <h3 className="m-0 text-[14px] leading-5 font-semibold tracking-tight text-foreground">
          {artifact.title}
        </h3>
        <span className="rounded-full border border-border bg-muted/40 px-2 py-0.5 text-[10.5px] text-muted-foreground">
          Display only · controls next milestone
        </span>
      </div>
      {bindOptions.length > 0 && (
        <div className="text-[11px] text-muted-foreground">Binds options · {bindOptions.join(' · ')}</div>
      )}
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

function ArtifactBody({
  artifact,
  view,
  provenance,
  span2,
}: {
  artifact: DecisionArtifact
  view: DecisionView
  provenance?: string
  span2?: boolean
}) {
  const widget = asWidget(artifact)
  const live = artifact.kind.startsWith('live_')
  const showProvenance = !live && Boolean(provenance)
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
      {!widget && !live && (artifact.kind === 'param_picker' || artifact.kind === 'approval_matrix') && (
        <PassthroughArtifact artifact={artifact} />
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

export function DecisionArtifactView({ view, provenance }: DecisionArtifactViewProps) {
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

  const renderArtifactById = (artifactId: string, span2?: boolean): ReactNode => {
    const artifact = byId.get(artifactId)
    // Keep artifact containers keyed by node wrapper; missing artifact ids render nothing.
    return artifact ? (
      <ArtifactBody artifact={artifact} view={view} provenance={provenance} span2={span2} />
    ) : null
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
