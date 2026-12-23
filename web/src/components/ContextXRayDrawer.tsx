import { memo } from 'react'
import { Activity, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import {
  CONTEXT_SOURCE_KEYS,
  CONTEXT_SOURCE_LABELS,
  GROWTH_HINT_LABELS,
  formatCompactTokens,
  growthHint,
  sourceShare,
  windowFillPct,
  type ContextSourceKey,
  type ContextXrayStats,
} from '../lib/contextXray'

const SOURCE_BAR_CLASS: Record<ContextSourceKey, string> = {
  system: 'bg-[var(--color-accent-ink)]',
  tools: 'bg-[var(--color-live)]',
  messages: 'bg-[var(--color-attn)]',
  cache: 'bg-muted-foreground/60',
  media: 'bg-destructive/70',
}

export interface ContextXRayDrawerProps {
  open: boolean
  onClose: () => void
  stats: ContextXrayStats | null
  sessionLabel: string
  model?: string
}

/** In-pane Context X-Ray drawer: proportional context bar, source breakdown, compactions, turn growth. */
export const ContextXRayDrawer = memo(function ContextXRayDrawer({
  open,
  onClose,
  stats,
  sessionLabel,
  model,
}: ContextXRayDrawerProps) {
  if (!open) return null
  const sourceTotal = stats
    ? CONTEXT_SOURCE_KEYS.reduce((sum, key) => sum + Math.max(0, stats.sources[key] || 0), 0)
    : 0
  const fillPct = stats ? windowFillPct(stats) : 0
  const maxTurn = stats && stats.turns.length > 0 ? Math.max(...stats.turns.map((t) => t.tokens), 1) : 1
  const hint = stats ? growthHint(stats) : 'steady'

  return (
    <aside
      className="absolute inset-y-0 right-0 z-30 flex w-[380px] max-w-full min-w-0 flex-col overflow-y-auto border-l border-border bg-card text-foreground shadow-xl"
      role="dialog"
      aria-label="Context X-Ray"
      data-testid="context-xray-drawer"
    >
      <div className="sticky top-0 z-10 flex items-start justify-between gap-2 border-b border-border bg-card px-3 py-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
            <Activity size={14} className="shrink-0 text-[var(--color-accent-ink)]" aria-hidden />
            <span>Context X-Ray</span>
          </div>
          <div className="truncate text-[11px] text-muted-foreground" title={model ? `${sessionLabel} · ${model}` : sessionLabel}>
            {sessionLabel}
            {model ? ` · ${model}` : ''}
          </div>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-6 shrink-0"
          aria-label="Close Context X-Ray"
          data-testid="context-xray-close"
          onClick={onClose}
        >
          <X size={12} />
        </Button>
      </div>

      {!stats ? (
        <div className="px-3 py-4 text-xs text-muted-foreground" data-testid="context-xray-unavailable">
          Context stats are not available from this server.
        </div>
      ) : (
        <div className="flex flex-col gap-4 px-3 py-3 text-xs">
          <section className="flex flex-col gap-1.5" data-testid="context-xray-window">
            <div className="flex items-baseline justify-between gap-2">
              <span className="font-medium text-foreground">Context window</span>
              <span className="font-mono text-[11px] tabular-nums text-muted-foreground" data-testid="context-xray-used">
                {formatCompactTokens(stats.used)}
                {stats.size > 0 ? ` / ${formatCompactTokens(stats.size)}` : ''}
                {stats.size > 0 ? ` · ${fillPct}%` : ''}
              </span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-muted" role="presentation" data-testid="context-xray-window-bar">
              <div
                className={cn(
                  'h-full rounded-full transition-[width]',
                  fillPct >= 85 ? 'bg-destructive' : fillPct >= 65 ? 'bg-[var(--color-attn)]' : 'bg-[var(--color-accent-ink)]',
                )}
                style={{ width: `${stats.size > 0 ? Math.max(2, fillPct) : 0}%` }}
              />
            </div>
          </section>

          <section className="flex flex-col gap-1.5" data-testid="context-xray-sources">
            <div className="flex items-baseline justify-between gap-2">
              <span className="font-medium text-foreground">Source breakdown</span>
              <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                {formatCompactTokens(sourceTotal)} total
              </span>
            </div>
            <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-muted" role="presentation" data-testid="context-xray-source-bar">
              {CONTEXT_SOURCE_KEYS.map((key) => {
                const share = sourceShare(stats, key)
                if (share <= 0) return null
                return (
                  <div
                    key={key}
                    className={SOURCE_BAR_CLASS[key]}
                    style={{ width: `${Math.max(1, share * 100)}%` }}
                    title={`${CONTEXT_SOURCE_LABELS[key]} ${Math.round(share * 100)}%`}
                    data-testid={`xray-source-segment-${key}`}
                  />
                )
              })}
            </div>
            <ul className="m-0 flex list-none flex-col gap-1 p-0">
              {CONTEXT_SOURCE_KEYS.map((key) => {
                const value = stats.sources[key] || 0
                const pct = Math.round(sourceShare(stats, key) * 100)
                return (
                  <li
                    key={key}
                    className="flex min-w-0 items-center justify-between gap-2"
                    data-testid={`xray-source-${key}`}
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className={cn('size-2 shrink-0 rounded-sm', SOURCE_BAR_CLASS[key])} aria-hidden />
                      <span className="truncate text-foreground">{CONTEXT_SOURCE_LABELS[key]}</span>
                    </span>
                    <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                      {formatCompactTokens(value)} · {pct}%
                    </span>
                  </li>
                )
              })}
            </ul>
          </section>

          <section className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-2.5 py-2" data-testid="xray-compactions">
            <div className="min-w-0">
              <div className="font-medium text-foreground">Compactions</div>
              <div className="text-[11px] text-muted-foreground">Context resets in this session</div>
            </div>
            <span className="shrink-0 font-mono text-sm font-semibold tabular-nums text-foreground" data-testid="xray-compaction-count">
              {stats.compactions}
            </span>
          </section>

          <section className="flex flex-col gap-1.5" data-testid="context-xray-turns">
            <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
              <span className="font-medium text-foreground">Per-turn token growth</span>
              <span className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground">
                <span data-testid="xray-growth-hint">{GROWTH_HINT_LABELS[hint]}</span>
                {stats.cache_busts > 0 && (
                  <span className="text-[var(--color-attn)]" data-testid="xray-cache-busts">
                    · {stats.cache_busts} cache bust{stats.cache_busts === 1 ? '' : 's'}
                  </span>
                )}
              </span>
            </div>
            {stats.turns.length === 0 ? (
              <div className="text-[11px] text-muted-foreground" data-testid="xray-turns-empty">
                No per-turn token data yet.
              </div>
            ) : (
              <div className="flex h-20 items-end gap-1 rounded-md border border-border bg-muted/30 px-2 py-1.5" role="img" aria-label="Per-turn token growth" data-testid="xray-turn-strip">
                {stats.turns.map((turn, idx) => {
                  const heightPct = Math.max(6, Math.round((turn.tokens / maxTurn) * 100))
                  return (
                    <div
                      key={`${turn.turn}-${idx}`}
                      className={cn(
                        'min-w-0 flex-1 rounded-t-sm',
                        turn.cache_bust ? 'bg-destructive/75' : 'bg-[var(--color-accent-ink)]/75',
                      )}
                      style={{ height: `${heightPct}%` }}
                      title={`Turn ${turn.turn}: ${formatCompactTokens(turn.tokens)} tokens${turn.cache_bust ? ' · cache bust' : ''}`}
                      data-testid="xray-turn-bar"
                      data-cache-bust={turn.cache_bust ? 'true' : undefined}
                    />
                  )
                })}
              </div>
            )}
            <div className="text-[11px] text-muted-foreground">
              {stats.origin === 'upstream' ? 'Reported by the server context panel.' : 'Derived from session tokens and messages.'}
            </div>
          </section>
        </div>
      )}
    </aside>
  )
})
