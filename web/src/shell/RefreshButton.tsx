import { RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

export interface RefreshButtonProps {
  refreshing?: boolean
  reconnecting?: boolean
  onRefresh: (shiftKey: boolean) => void
  variant?: 'topbar' | 'ghost' | 'phone'
  className?: string
}

export function RefreshButton({
  refreshing = false,
  reconnecting = false,
  onRefresh,
  variant = 'topbar',
  className = '',
}: RefreshButtonProps) {
  const variantClasses =
    variant === 'phone'
      ? 'size-9 border-transparent bg-transparent text-foreground active:bg-accent'
      : variant === 'ghost'
        ? 'size-7 border-transparent bg-transparent text-muted-foreground hover:bg-accent hover:text-foreground'
        : 'size-7 border-border bg-card text-muted-foreground hover:border-input hover:bg-accent hover:text-foreground'

  return (
    <Button
      type="button"
      variant={variant === 'topbar' ? 'outline' : 'ghost'}
      size="icon"
      className={cn(
        'am-refresh-btn relative shrink-0 p-0',
        variant === 'phone' ? 'max-sm:size-9' : 'max-sm:size-7',
        variantClasses,
        refreshing && 'cursor-wait opacity-65',
        className,
      )}
      data-testid="top-refresh-btn"
      data-refreshing={refreshing ? 'true' : undefined}
      data-reconnecting={reconnecting ? 'true' : undefined}
      aria-label="Refresh"
      aria-busy={refreshing || undefined}
      title="Refresh (Shift+click for full reload)"
      disabled={refreshing}
      onClick={(e) => onRefresh(e.shiftKey)}
    >
      <RefreshCw
        size={variant === 'phone' ? 16 : 13}
        strokeWidth={1.85}
        className={cn('am-refresh-btn__icon', refreshing && 'motion-safe:animate-spin')}
        aria-hidden="true"
      />
      {reconnecting && !refreshing && (
        <span
          className="pointer-events-none absolute top-0.5 right-0.5 size-1.5 rounded-full bg-[var(--color-attn)]"
          aria-hidden="true"
        />
      )}
    </Button>
  )
}
