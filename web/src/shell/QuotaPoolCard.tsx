import { ArrowUpRight } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Progress, type ProgressTone } from '@/components/ui/progress'
import { cn } from '@/lib/utils'
import type { UsageResponse } from '../types'
import {
  buildQuotaPoolMetrics,
  buildQuotaProviderRows,
  extractQuotaLockouts,
  type SidebarGaugeTone,
} from './sidebarRailModel'

function barTone(tone: SidebarGaugeTone): ProgressTone {
  if (tone === 'risk') return 'risk'
  if (tone === 'attn') return 'attn'
  if (tone === 'live') return 'live'
  return 'default'
}

function valueClass(tone: SidebarGaugeTone): string {
  if (tone === 'risk') return 'text-destructive'
  if (tone === 'attn') return 'text-[var(--color-attn)]'
  if (tone === 'live') return 'text-foreground/85'
  return 'text-muted-foreground'
}

/**
 * Full "Quota & pool" block for tall desktop sidebars: bars for every active
 * provider returned by `/api/usage` plus Colab CU, worker slots, and host RAM/CPU.
 */
export function QuotaPoolCard({
  usage,
  onOpenUsage,
}: {
  usage?: UsageResponse | null
  onOpenUsage: () => void
}) {
  if (!usage) return null
  const providers = buildQuotaProviderRows(usage)
  const metrics = buildQuotaPoolMetrics(usage)
  const lockouts = extractQuotaLockouts(usage)

  return (
    <button
      type="button"
      className="flex w-full shrink-0 cursor-pointer flex-col gap-2 border-t border-sidebar-border px-2.5 py-2 text-left text-[11px] transition-colors hover:bg-sidebar-accent/40 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      data-testid="sidebar-quota-pool"
      aria-label="Quota and pool. Open Usage and Quotas"
      onClick={onOpenUsage}
    >
      <span className="flex items-center justify-between gap-1 text-[10.5px] font-semibold tracking-wide text-muted-foreground uppercase">
        <span className="inline-flex items-center gap-1">
          <span>Quota &amp; pool</span>
          {lockouts.count > 0 && (
            <Badge
              variant="attn"
              className="px-1 py-0 text-[10px] normal-case"
              data-testid="quota-lockout-badge"
              title={lockouts.labels.length ? `Active lockouts: ${lockouts.labels.join(', ')}` : 'Active quota lockout'}
            >
              {lockouts.count === 1 ? 'Lockout' : `${lockouts.count} lockouts`}
            </Badge>
          )}
        </span>
        <ArrowUpRight size={11} className="shrink-0" aria-hidden />
      </span>

      {providers.length > 0 && (
        <span className="flex flex-col gap-1.5">
          {providers.map((p) => (
            <span
              key={p.key}
              className="flex min-w-0 flex-col gap-0.5"
              data-testid="quota-provider-row"
              data-provider={p.key}
              data-quota-tone={p.tone}
              data-unlimited={p.unlimited ? 'true' : undefined}
              title={p.title}
            >
              <span className="flex min-w-0 items-center justify-between gap-1.5 text-[10.5px]">
                <span
                  className="min-w-0 max-w-[55%] shrink-0 truncate text-foreground/85"
                  data-testid="quota-provider-label"
                >
                  {p.label}
                </span>
                <span
                  className={cn(
                    'min-w-0 flex-1 truncate text-right font-mono tabular-nums',
                    p.unlimited ? 'text-[var(--color-live)]' : valueClass(p.tone),
                  )}
                  data-testid="quota-provider-summary"
                >
                  {p.windowsText}
                </span>
              </span>
              <Progress
                value={Math.max(2, Math.round(p.tightestPct))}
                tone={barTone(p.tone)}
                className="h-1"
                aria-label={`${p.label} ${p.windowsText}`}
              />
            </span>
          ))}
        </span>
      )}

      <span className="flex flex-col gap-1 border-t border-sidebar-border/60 pt-1.5">
        <span className="flex min-w-0 flex-col gap-0.5" data-testid="quota-colab" data-quota-tone={metrics.colab.cuTone}>
          <span className="flex min-w-0 items-center justify-between gap-1 text-[10.5px]">
            <span className="text-foreground/85">Colab CU</span>
            <span className={cn('shrink-0 font-mono tabular-nums', valueClass(metrics.colab.cuTone))}>
              {metrics.colab.cuText}
            </span>
          </span>
          <Progress
            value={Math.max(2, metrics.colab.cuPct)}
            tone={barTone(metrics.colab.cuTone)}
            className="h-1"
            aria-label={`Colab compute units ${metrics.colab.cuText}`}
          />
        </span>

        <span className="flex min-w-0 flex-col gap-0.5" data-testid="quota-slots" data-quota-tone={metrics.colab.slotsTone}>
          <span className="flex min-w-0 items-center justify-between gap-1 text-[10.5px]">
            <span className="text-foreground/85">Worker slots</span>
            <span className={cn('shrink-0 font-mono tabular-nums', valueClass(metrics.colab.slotsTone))}>
              {metrics.colab.slotsText}
            </span>
          </span>
          <Progress
            value={Math.max(2, metrics.colab.slotsPct)}
            tone={barTone(metrics.colab.slotsTone)}
            className="h-1"
            aria-label={`Active worker slots ${metrics.colab.slotsText}`}
          />
        </span>
      </span>

      <span className="flex flex-col gap-1 border-t border-sidebar-border/60 pt-1.5" data-testid="quota-host">
        <span className="flex min-w-0 items-center justify-between gap-1 text-[10.5px]">
          <span className="min-w-0 truncate text-foreground/85">{metrics.host.label}</span>
          <span className="shrink-0 text-[10px] text-muted-foreground">Host</span>
        </span>
        <span className="flex min-w-0 flex-col gap-0.5" data-quota-tone={metrics.host.memoryTone}>
          <span className="flex min-w-0 items-center justify-between gap-1 text-[10.5px]">
            <span className="text-muted-foreground">RAM</span>
            <span className={cn('shrink-0 font-mono tabular-nums', valueClass(metrics.host.memoryTone))}>
              {metrics.host.memoryText}
            </span>
          </span>
          <Progress
            value={Math.max(2, metrics.host.memoryPct ?? 0)}
            tone={barTone(metrics.host.memoryTone)}
            className="h-1"
            aria-label={`Host RAM ${metrics.host.memoryText}`}
          />
        </span>
        <span className="flex min-w-0 flex-col gap-0.5" data-quota-tone={metrics.host.cpuTone}>
          <span className="flex min-w-0 items-center justify-between gap-1 text-[10.5px]">
            <span className="text-muted-foreground">CPU</span>
            <span className={cn('shrink-0 font-mono tabular-nums', valueClass(metrics.host.cpuTone))}>
              {metrics.host.cpuText}
            </span>
          </span>
          <Progress
            value={Math.max(2, metrics.host.cpuPct ?? 0)}
            tone={barTone(metrics.host.cpuTone)}
            className="h-1"
            aria-label={`Host CPU ${metrics.host.cpuText}`}
          />
        </span>
      </span>
    </button>
  )
}
