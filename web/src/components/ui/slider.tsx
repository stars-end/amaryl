import * as React from 'react'
import * as SliderPrimitive from '@radix-ui/react-slider'

import { cn } from '@/lib/utils'

type SliderThumbProps = React.ComponentProps<typeof SliderPrimitive.Thumb> & {
  'data-testid'?: string
}

type SliderProps = React.ComponentProps<typeof SliderPrimitive.Root> & {
  thumbProps?: SliderThumbProps
}

function Slider({ className, thumbProps, ...props }: SliderProps) {
  return (
    <SliderPrimitive.Root
      data-slot="slider"
      className={cn(
        'relative flex w-full touch-none select-none items-center data-[disabled]:opacity-50',
        className,
      )}
      {...props}
    >
      <SliderPrimitive.Track
        data-slot="slider-track"
        className="relative h-1.5 w-full grow overflow-hidden rounded-full bg-muted"
      >
        <SliderPrimitive.Range data-slot="slider-range" className="absolute h-full bg-primary" />
      </SliderPrimitive.Track>
      <SliderPrimitive.Thumb
        data-slot="slider-thumb"
        {...thumbProps}
        className={cn(
          'block size-4 shrink-0 rounded-full border border-input bg-background shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50',
          thumbProps?.className,
        )}
      />
    </SliderPrimitive.Root>
  )
}

export { Slider }
