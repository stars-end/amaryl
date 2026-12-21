import { useEffect, useState } from 'react'
import { ArrowUpRight } from 'lucide-react'
import { getEvals } from '../api'
import { cn } from '@/lib/utils'
import type { EvalsResponse } from '../types'
import {
  buildModelQualityRows,
  modelQualityStaleTitle,
  modelQualityVisible,
  type SidebarGaugeTone,
} from './sidebarRailModel'

function pillClass(tone: SidebarGaugeTone): string {
  switch (tone) {
    case 'attn':
      return 'border-[var(--attn-border)] bg-[var(--attn-bg)] text-[var(--color-attn)]'
    case 'live':
      return 'border-[var(--color-live)]/30 bg-[var(--live-bg)] text-[var(--color-live)]'
    case 'risk':
      return 'border-[var(--risk-border)] bg-[var(--risk-bg)] text-destructive'
    default:
      return 'border-border bg-muted text-muted-foreground'
  }
}

/**
 * Compact "Model quality (24h)" micro-card for tall desktop sidebars.
 * Reuses the existing `/api/evals` endpoint (24h window) and stays hidden when
 * eval telemetry is unconfigured or empty.
 *
 * Each row is a two-line left stack (concise model name over the exact vendor
 * name) with the metric pill vertically centred on the right, so vendors stay
 * readable and comparable in the ~220px sidebar. The full verbatim
 * provider/model plus calls/errors/first-pass stays in the row's hover title.
 */
export function ModelQualityCard({
  evals,
  onOpenModelEvals,
}: {
  evals?: EvalsResponse | null
  onOpenModelEvals: () => void
}) {
  const [local, setLocal] = useState<EvalsResponse | null>(null)
  const [stale, setStale] = useState(false)

  useEffect(() => {
    if (evals !== undefined) return
    let cancelled = false
    const load = async () => {
      if (document.visibilityState !== 'visible') return
      try {
        const snapshot = await getEvals('24h', false)
        if (!cancelled) {
          setLocal(snapshot)
          setStale(false)
        }
      } catch {
        // Quietly keep the last snapshot and flag it stale; the card still hides
        // when no snapshot exists or telemetry is unconfigured/empty.
        if (!cancelled) setStale(true)
      }
    }
    void load()
    const timer = window.setInterval(() => void load(), 120_000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [evals])

  const data = evals !== undefined ? evals : local
  if (!modelQualityVisible(data)) return null
  const rows = buildModelQualityRows(data, 4)
  const staleTitle = stale && evals === undefined ? modelQualityStaleTitle(data?.generated_at) : ''

  return (
    <button
      type="button"
      className="flex w-full shrink-0 cursor-pointer flex-col gap-1 border-t border-sidebar-border px-2.5 py-2 text-left text-[11px] transition-colors hover:bg-sidebar-accent/40 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      data-testid="sidebar-model-quality"
      aria-label="Model quality, 24 hours. Open Model Evals"
      onClick={onOpenModelEvals}
    >
      <span className="flex items-center justify-between gap-1 text-[10.5px] font-semibold tracking-wide text-muted-foreground uppercase">
        <span className="flex items-center gap-1">
          <span>Model quality (24h)</span>
          {staleTitle && (
            <span
              className="rounded-sm border border-[var(--attn-border)] bg-[var(--attn-bg)] px-1 font-mono text-[9px] font-normal normal-case text-[var(--color-attn)]"
              data-testid="model-quality-stale"
              title={staleTitle}
            >
              stale
            </span>
          )}
        </span>
        <ArrowUpRight size={11} className="shrink-0" aria-hidden />
      </span>
      <span className="flex flex-col gap-0.5">
        {rows.map((row) => (
          <span
            key={row.id}
            className={cn(
              'flex min-w-0 items-center justify-between gap-1.5 rounded-sm px-0.5 py-0.5 text-[11px]',
              row.tone === 'attn' && 'bg-[var(--attn-bg)]',
            )}
            data-testid="model-quality-row"
            data-model={row.label}
            data-vendor={row.vendor}
            data-model-tone={row.tone}
            data-metric={row.metricKind}
            title={row.title}
          >
            {/* Two-line stack: concise model name, then the exact vendor underneath. */}
            <span className="flex min-w-0 flex-1 flex-col gap-px text-left">
              <span
                className={cn(
                  'min-w-0 truncate leading-tight',
                  row.tone === 'attn' ? 'font-medium text-[var(--color-attn)]' : 'text-foreground',
                )}
                data-testid="model-quality-name"
              >
                {row.label}
              </span>
              {row.vendor && (
                <span
                  className="min-w-0 truncate font-mono text-[9.5px] leading-tight text-muted-foreground"
                  data-testid="model-quality-vendor"
                >
                  {row.vendor}
                </span>
              )}
            </span>
            <span
              className={cn(
                'shrink-0 rounded-sm border px-1 font-mono text-[10px] tabular-nums',
                pillClass(row.tone),
              )}
            >
              {row.metricText}
            </span>
          </span>
        ))}
      </span>
    </button>
  )
}
