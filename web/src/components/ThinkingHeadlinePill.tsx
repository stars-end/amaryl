import { memo } from 'react'
import { Sparkles } from 'lucide-react'
import { cn } from '@/lib/utils'

/** One calm single-line thinking status pill for Compact view. */
export const ThinkingHeadlinePill = memo(function ThinkingHeadlinePill({
  headline,
  tooltip,
  live = false,
  onClick,
  testId = 'thinking-headline-pill',
}: {
  headline: string
  tooltip?: string
  live?: boolean
  onClick?: () => void
  testId?: string
}) {
  if (!headline) return null
  const inner = (
    <>
      {live ? (
        <span className="sb-dot sb-dot--live shrink-0" aria-hidden />
      ) : (
        <Sparkles size={10} className="shrink-0 text-[var(--color-accent-ink)]" aria-hidden />
      )}
      <span className="min-w-0 truncate">{headline}</span>
    </>
  )
  const className = cn(
    'inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-full border border-border bg-muted/60 px-2 py-0.5 text-[11px] leading-4 text-muted-foreground',
    onClick && 'cursor-pointer text-left transition-colors hover:bg-accent hover:text-foreground',
  )
  if (onClick) {
    return (
      <button
        type="button"
        className={cn(className, 'self-start')}
        title={tooltip || headline}
        onClick={onClick}
        data-testid={testId}
      >
        {inner}
      </button>
    )
  }
  return (
    <span className={className} title={tooltip || headline} data-testid={testId}>
      {inner}
    </span>
  )
})
