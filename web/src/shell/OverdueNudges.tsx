import { ClockAlert } from 'lucide-react'
import { describeOverdue, pickOverdueNudges, type TelemetryOverdueRoute } from '../lib/telemetryModel'
import { cn } from '../lib/utils'

/**
 * At most three overdue / stale-unread route nudges. Rendered in the Sidebar
 * (compact rows) and on Home (cards). Text is enum-derived only; no titles.
 */
export function OverdueNudges({
  overdue,
  variant,
  onOpen,
  className,
}: {
  overdue: TelemetryOverdueRoute[] | null | undefined
  variant: 'sidebar' | 'home'
  onOpen: (item: TelemetryOverdueRoute) => void
  className?: string
}) {
  const items = pickOverdueNudges(overdue)
  if (items.length === 0) return null
  const label = items.some((i) => i.reason === 'overdue') ? 'Overdue' : 'Worth a look'
  if (variant === 'sidebar') {
    return (
      <section className={cn('flex flex-col gap-0.5 px-1 py-1', className)} aria-label="Overdue" data-testid="overdue-nudges">
        <div className="flex items-center gap-1 px-1 pb-0.5 text-[10.5px] font-semibold tracking-wider text-muted-foreground uppercase">
          <ClockAlert size={11} strokeWidth={1.75} className="text-[var(--color-attn)]" />
          {label}
        </div>
        {items.map((item) => (
          <button
            key={item.id}
            type="button"
            className="sb-item flex min-h-7 w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 text-left text-[12px] font-medium text-sidebar-accent-foreground transition-colors hover:bg-sidebar-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring max-sm:min-h-10"
            data-testid="overdue-nudge"
            data-overdue-id={item.id}
            data-reason={item.reason}
            title={describeOverdue(item)}
            onClick={() => onOpen(item)}
          >
            <span className="min-w-0 truncate">{item.label}</span>
            <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground">{describeOverdue(item)}</span>
          </button>
        ))}
      </section>
    )
  }
  return (
    <section className={cn('flex flex-col gap-2', className)} aria-label="Overdue" data-testid="overdue-nudges">
      <div className="flex items-center gap-1.5 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
        <ClockAlert size={13} strokeWidth={1.75} className="text-[var(--color-attn)]" />
        {label}
      </div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        {items.map((item) => (
          <div
            key={item.id}
            className="flex items-center justify-between gap-2 rounded-md border border-border bg-card/60 px-3 py-2"
            data-testid="overdue-nudge"
            data-overdue-id={item.id}
            data-reason={item.reason}
          >
            <button
              type="button"
              className="min-w-0 cursor-pointer truncate bg-transparent p-0 text-left text-[12.5px] font-medium text-foreground hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              onClick={() => onOpen(item)}
            >
              {item.label}
            </button>
            <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground">{describeOverdue(item)}</span>
          </div>
        ))}
      </div>
    </section>
  )
}

