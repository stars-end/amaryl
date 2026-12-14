import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

interface FeedButtonProps {
  alertsCount?: number
  unreadFeed?: boolean
  onClick: () => void
}

export function FeedButton({ alertsCount = 0, unreadFeed = false, onClick }: FeedButtonProps) {
  const title =
    alertsCount > 0
      ? `Toggle Feedbar (⌘I) · ${alertsCount} active blocker ${alertsCount === 1 ? 'alert' : 'alerts'}`
      : 'Toggle Feedbar (⌘I)'

  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className={cn(
        'oc-feed-btn h-7 gap-1.5 border-border bg-card px-2 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground',
        alertsCount > 0 && 'border-[var(--attn-border)] bg-[var(--attn-bg)] text-foreground',
      )}
      data-has-alerts={alertsCount > 0 ? 'true' : undefined}
      title={title}
      onClick={onClick}
    >
      {alertsCount > 0 && (
        <span
          className="inline-flex items-center gap-1 font-mono text-[11px] font-semibold tabular-nums text-[var(--color-attn)]"
          data-testid="feed-alerts-badge"
          aria-label={`${alertsCount} blocker ${alertsCount === 1 ? 'alert' : 'alerts'}`}
        >
          <span className="sb-dot--attn size-1.5 shrink-0 rounded-full bg-[var(--color-attn)]" aria-hidden />
          <span>{alertsCount}</span>
        </span>
      )}
      {unreadFeed && (
        <span className="size-1.5 shrink-0 rounded-full bg-[var(--color-accent-ink)]" aria-hidden />
      )}
      <span>Feed</span>
      <kbd className="oc-feed-kbd rounded-sm border border-border bg-muted px-1 font-mono text-[10px] leading-4 text-muted-foreground max-md:hidden">
        ⌘I
      </kbd>
    </Button>
  )
}
