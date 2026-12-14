import * as React from 'react'
import { Slot } from '@radix-ui/react-slot'
import { cva, type VariantProps } from 'class-variance-authority'

import { cn } from '@/lib/utils'

const badgeVariants = cva(
  'inline-flex w-fit shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-sm border px-1.5 py-0.5 text-[11px] font-medium leading-4 tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring [&>svg]:pointer-events-none [&>svg]:size-3',
  {
    variants: {
      variant: {
        default:
          'border-[var(--color-accent-border)] bg-primary text-primary-foreground',
        secondary:
          'border-border bg-secondary text-secondary-foreground',
        outline:
          'border-input bg-transparent text-muted-foreground',
        live:
          'border-[var(--color-live)]/30 bg-[var(--live-bg)] text-[var(--color-live)]',
        attn:
          'border-[var(--attn-border)] bg-[var(--attn-bg)] text-[var(--color-attn)]',
        risk:
          'border-[var(--risk-border)] bg-[var(--risk-bg)] text-destructive',
        accent:
          'border-[var(--accent-ink-line)] bg-[var(--accent-ink-bg)] text-[var(--color-accent-ink)]',
      },
    },
    defaultVariants: {
      variant: 'secondary',
    },
  },
)

export interface BadgeProps
  extends React.ComponentProps<'span'>,
    VariantProps<typeof badgeVariants> {
  asChild?: boolean
}

function Badge({ className, variant, asChild = false, ...props }: BadgeProps) {
  const Comp = asChild ? Slot : 'span'

  return (
    <Comp
      data-slot="badge"
      className={cn(badgeVariants({ variant }), className)}
      {...props}
    />
  )
}

export { Badge, badgeVariants }
