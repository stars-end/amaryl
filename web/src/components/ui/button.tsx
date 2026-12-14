import * as React from 'react'
import { Slot } from '@radix-ui/react-slot'
import { cva, type VariantProps } from 'class-variance-authority'

import { cn } from '@/lib/utils'

const buttonVariants = cva(
  'inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-md text-[13px] font-medium tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*="size-"])]:size-3.5',
  {
    variants: {
      variant: {
        default:
          'border border-[var(--color-accent-border)] bg-primary text-primary-foreground hover:bg-[var(--color-accent-deep)]',
        secondary:
          'border border-border bg-secondary text-secondary-foreground hover:bg-accent hover:border-input',
        outline:
          'border border-input bg-transparent text-foreground hover:bg-accent hover:text-accent-foreground',
        ghost:
          'border border-transparent bg-transparent text-muted-foreground hover:bg-accent hover:text-accent-foreground',
        destructive:
          'border border-[var(--risk-border)] bg-[var(--risk-bg)] text-destructive hover:bg-destructive hover:text-destructive-foreground',
        subtle:
          'border border-border bg-muted text-muted-foreground hover:bg-accent hover:text-foreground',
      },
      size: {
        default: 'h-7 max-sm:h-11 px-2.5 py-1',
        sm: 'h-7 px-2 text-xs',
        lg: 'h-8 max-sm:h-11 px-3.5 text-[13px]',
        icon: 'size-7 max-sm:size-11 p-0',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  },
)

export interface ButtonProps
  extends React.ComponentProps<'button'>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean
}

function Button({ className, variant, size, asChild = false, ...props }: ButtonProps) {
  const Comp = asChild ? Slot : 'button'

  return (
    <Comp
      data-slot="button"
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  )
}

export { Button, buttonVariants }
