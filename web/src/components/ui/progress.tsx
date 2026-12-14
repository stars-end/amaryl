import * as React from 'react'
import * as ProgressPrimitive from '@radix-ui/react-progress'

import { cn } from '@/lib/utils'

export type ProgressTone = 'default' | 'live' | 'attn' | 'risk' | 'accent'

const toneClasses: Record<ProgressTone, string> = {
  default: 'bg-muted-foreground/75',
  live: 'bg-[var(--color-live)]',
  attn: 'bg-[var(--color-attn)]',
  risk: 'bg-destructive',
  accent: 'bg-[var(--color-accent-ink)]',
}

export interface ProgressProps
  extends React.ComponentProps<typeof ProgressPrimitive.Root> {
  tone?: ProgressTone
}

function Progress({
  className,
  value,
  tone = 'default',
  ...props
}: ProgressProps) {
  const clamped = Math.max(0, Math.min(100, value ?? 0))

  return (
    <ProgressPrimitive.Root
      data-slot="progress"
      value={clamped}
      className={cn(
        'relative h-1.5 w-full overflow-hidden rounded-full border border-border/60 bg-accent/90',
        className,
      )}
      {...props}
    >
      <ProgressPrimitive.Indicator
        data-slot="progress-indicator"
        className={cn('h-full w-full flex-1 transition-transform', toneClasses[tone])}
        style={{ transform: `translateX(-${100 - clamped}%)` }}
      />
    </ProgressPrimitive.Root>
  )
}

export { Progress }
