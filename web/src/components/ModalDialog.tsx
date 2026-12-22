import { useRef, type ReactNode } from 'react'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet'
import { cn } from '@/lib/utils'

interface ModalDialogProps {
  open: boolean
  title: string
  subtitle?: string
  size?: 'md' | 'lg' | 'xl'
  variant?: 'modal' | 'drawer'
  headerActions?: ReactNode
  contentClassName?: string
  bodyClassName?: string
  onClose: () => void
  children: ReactNode
}

export function ModalDialog({
  open,
  title,
  subtitle,
  size = 'md',
  variant = 'modal',
  headerActions,
  contentClassName,
  bodyClassName,
  onClose,
  children,
}: ModalDialogProps) {
  const openerRef = useRef<HTMLElement | null>(null)
  const handleOpenAutoFocus = (e: Event) => {
    const active = typeof document !== 'undefined' ? document.activeElement : null
    openerRef.current = active instanceof HTMLElement && active !== document.body ? active : null
    const target = e.currentTarget as HTMLElement | null
    const focusEl = target?.querySelector<HTMLElement>('[data-autofocus]')
    if (focusEl) {
      e.preventDefault()
      focusEl.focus()
    }
  }
  const handleCloseAutoFocus = (e: Event) => {
    const opener = openerRef.current
    openerRef.current = null
    if (opener && opener.isConnected) {
      e.preventDefault()
      opener.focus()
    }
  }

  if (variant === 'drawer') {
    return (
      <Sheet open={open} onOpenChange={(next) => { if (!next) onClose() }}>
        <SheetContent
          side="right"
          className="flex flex-col p-0 sm:w-[480px]"
          onOpenAutoFocus={handleOpenAutoFocus}
          onCloseAutoFocus={handleCloseAutoFocus}
        >
          <SheetHeader className="flex-row items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <SheetTitle className="truncate">{title}</SheetTitle>
              <SheetDescription className={subtitle ? 'mt-0.5' : 'sr-only'}>
                {subtitle || title}
              </SheetDescription>
            </div>
            {headerActions && <div className="flex shrink-0 items-center gap-1.5">{headerActions}</div>}
          </SheetHeader>
          <div className={cn('min-h-0 flex-1 overflow-y-auto px-4 py-3', bodyClassName)}>{children}</div>
        </SheetContent>
      </Sheet>
    )
  }

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose() }}>
      <DialogContent
        className={cn(
          'flex max-h-[calc(100dvh-48px)] flex-col gap-0 p-0',
          size === 'xl' ? 'sm:max-w-4xl' : size === 'lg' ? 'sm:max-w-2xl' : 'sm:max-w-lg',
          contentClassName,
        )}
        onOpenAutoFocus={handleOpenAutoFocus}
        onCloseAutoFocus={handleCloseAutoFocus}
      >
        <DialogHeader className="flex-row items-start justify-between gap-3 border-b border-border px-4 py-3 pr-10">
          <div className="min-w-0 flex-1">
            <DialogTitle className="truncate">{title}</DialogTitle>
            <DialogDescription className={subtitle ? 'mt-0.5' : 'sr-only'}>
              {subtitle || title}
            </DialogDescription>
          </div>
          {headerActions && <div className="flex shrink-0 items-center gap-1.5">{headerActions}</div>}
        </DialogHeader>
        <div className={cn('min-h-0 flex-1 overflow-y-auto px-4 py-3.5', bodyClassName)}>{children}</div>
      </DialogContent>
    </Dialog>
  )
}
