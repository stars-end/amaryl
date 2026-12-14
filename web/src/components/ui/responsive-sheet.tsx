import * as React from 'react'

import { useMediaQuery } from '@/hooks/useMediaQuery'
import { cn } from '@/lib/utils'
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui/drawer'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet'

const ResponsiveSheetContext = React.createContext<{ isMobile: boolean }>({ isMobile: false })

function useResponsiveSheetMode() {
  return React.useContext(ResponsiveSheetContext)
}

export interface ResponsiveSheetProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  children: React.ReactNode
  side?: 'right' | 'left'
  snapPoints?: (number | string)[]
  showCloseButton?: boolean
  className?: string
}

function ResponsiveSheet({
  open,
  onOpenChange,
  children,
  side = 'right',
  snapPoints = [0.55, 1],
  showCloseButton = true,
  className,
}: ResponsiveSheetProps) {
  const isMobile = useMediaQuery('(max-width: 640px)')

  if (isMobile) {
    return (
      <ResponsiveSheetContext.Provider value={{ isMobile: true }}>
        <Drawer open={open} onOpenChange={onOpenChange} snapPoints={snapPoints} fadeFromIndex={0}>
          <DrawerContent className={className}>{children}</DrawerContent>
        </Drawer>
      </ResponsiveSheetContext.Provider>
    )
  }

  return (
    <ResponsiveSheetContext.Provider value={{ isMobile: false }}>
      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetContent side={side} showCloseButton={showCloseButton} className={className}>
          {children}
        </SheetContent>
      </Sheet>
    </ResponsiveSheetContext.Provider>
  )
}

function ResponsiveSheetHeader({ className, ...props }: React.ComponentProps<'div'>) {
  const { isMobile } = useResponsiveSheetMode()
  if (isMobile) {
    return <DrawerHeader className={className} {...props} />
  }
  return <SheetHeader className={className} {...props} />
}

function ResponsiveSheetTitle({ className, ...props }: React.ComponentProps<'h2'>) {
  const { isMobile } = useResponsiveSheetMode()
  if (isMobile) {
    return <DrawerTitle className={className} {...props} />
  }
  return <SheetTitle className={className} {...props} />
}

function ResponsiveSheetDescription({ className, ...props }: React.ComponentProps<'p'>) {
  const { isMobile } = useResponsiveSheetMode()
  if (isMobile) {
    return <DrawerDescription className={className} {...props} />
  }
  return <SheetDescription className={className} {...props} />
}

function ResponsiveSheetBody({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="responsive-sheet-body"
      className={cn('min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3', className)}
      {...props}
    />
  )
}

function ResponsiveSheetFooter({ className, ...props }: React.ComponentProps<'div'>) {
  const { isMobile } = useResponsiveSheetMode()
  if (isMobile) {
    return <DrawerFooter className={className} {...props} />
  }
  return (
    <SheetFooter
      className={cn('pb-[env(safe-area-inset-bottom,0px)]', className)}
      {...props}
    />
  )
}

export {
  ResponsiveSheet,
  ResponsiveSheetHeader,
  ResponsiveSheetTitle,
  ResponsiveSheetDescription,
  ResponsiveSheetBody,
  ResponsiveSheetFooter,
}
