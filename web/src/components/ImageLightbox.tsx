/**
 * Full-screen image lightbox shared by decision-card screenshot compare and
 * session-widget galleries. The image is already validated at its source
 * (https only); this only presents it with a close control and Escape support.
 */
import { X } from 'lucide-react'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'

export interface LightboxImage {
  src: string
  alt: string
  title: string
  caption?: string
}

export function ImageLightbox({
  open,
  onClose,
  testId,
  closeLabel = 'Close image',
  fallback = 'lightbox',
}: {
  open: LightboxImage | null
  onClose: () => void
  testId: string
  closeLabel?: string
  /** Value recorded on the image when its source fails to load. */
  fallback?: string
}) {
  return (
    <Dialog open={open !== null} onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        showCloseButton={false}
        data-testid={testId}
        className="max-w-[min(1200px,calc(100vw-2rem))] sm:max-w-[min(1200px,calc(100vw-2rem))] p-0 overflow-hidden"
      >
        {open && (
          <>
            <DialogTitle className="sr-only">{open.title}</DialogTitle>
            <div className="relative max-h-[85vh] overflow-auto bg-muted">
              <img
                src={open.src}
                alt={open.alt}
                loading="lazy"
                decoding="async"
                referrerPolicy="no-referrer"
                onError={(e) => {
                  const el = e.currentTarget
                  el.onerror = null
                  el.removeAttribute('src')
                  el.setAttribute('data-fallback', fallback)
                  el.alt = open.alt
                }}
                className="mx-auto block max-h-[85vh] w-auto max-w-full object-contain"
              />
            </div>
            {open.caption && (
              <p className="border-t border-border px-4 py-2.5 text-xs text-muted-foreground">{open.caption}</p>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label={closeLabel}
              className="absolute top-2.5 right-2.5 inline-flex size-8 cursor-pointer items-center justify-center rounded-md border border-border bg-background/90 text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              <X className="size-4" />
            </button>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
