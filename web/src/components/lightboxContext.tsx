/**
 * One lightbox per surface. Deep renderers (inline markdown images, Mermaid diagrams in
 * session replies, briefings and decision cards) call `useLightbox()` and hand it a subject;
 * the surface mounts a single `<LightboxHost>` so no component between them threads an
 * `onOpen` callback through its props. Without a host above it, `useLightbox()` is a no-op.
 */
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react'
import { ImageLightbox, type LightboxSubject } from './ImageLightbox'

const LightboxContext = createContext<((subject: LightboxSubject) => void) | null>(null)

export function LightboxHost({
  children,
  testId = 'surface-lightbox',
  closeLabel = 'Close image',
}: {
  children: ReactNode
  testId?: string
  closeLabel?: string
}) {
  const [subject, setSubject] = useState<LightboxSubject | null>(null)
  const value = useMemo(() => ({ open: (s: LightboxSubject) => setSubject(s) }), [])
  return (
    <LightboxContext.Provider value={value.open}>
      {children}
      <ImageLightbox open={subject} onClose={() => setSubject(null)} testId={testId} closeLabel={closeLabel} />
    </LightboxContext.Provider>
  )
}

/** Open the nearest mounted lightbox; returns a no-op when no host is above the caller. */
export function useLightbox(): (subject: LightboxSubject) => void {
  const open = useContext(LightboxContext)
  return useCallback((subject: LightboxSubject) => open?.(subject), [open])
}
