/**
 * Offline HTML prototype viewer.
 *
 * The artifact bytes are fetched through the authenticated `/api/artifacts`
 * client and mounted as `srcdoc` inside an iframe whose sandbox is exactly
 * `allow-scripts`: opaque origin, no same-origin, top navigation, popups,
 * forms, or downloads. The srcDoc builder puts the CSP meta first in head and
 * embeds only this artifact's HTML plus the allowlisted theme variables.
 */
import { useEffect, useMemo, useState } from 'react'
import { getArtifactFile } from '../../api'
import {
  ARTIFACT_THEME_VAR_NAMES,
  buildArtifactSrcDoc,
  type ArtifactThemeVars,
} from '../../lib/artifactSrcDoc'

export interface SandboxedArtifactFrameProps {
  artifactId: string
  fileName: string
  title?: string
  className?: string
  /** Overrides for the host theme variables; defaults to the live document tokens. */
  themeVars?: ArtifactThemeVars
  /**
   * For a surface that owns the keyboard (the carousel: arrows step, Esc closes).
   *
   * The host can never hear a keystroke that goes into this frame: an opaque frame is
   * the sandbox working, and once a click has put the browser's focus inside it, the
   * arrows and Escape are dead to the host for good. So with this on, the frame is not
   * the thing the founder clicks: a transparent shield sits over it and the surface's
   * `onInteract` is called instead. The surface decides what interaction means (the
   * carousel offers it as an explicit mode). Off by default; the gallery viewer, where
   * clicking a prototype is the point, is unchanged.
   *
   * The shield carries a visible pill that says what it is ("Click to interact…"): a
   * click eaten by an invisible layer is a click the founder cannot account for.
   */
  shieldClicks?: boolean
  onInteract?: () => void
}

function readArtifactThemeVars(): ArtifactThemeVars {
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') return {}
  const styles = getComputedStyle(document.documentElement)
  const vars: ArtifactThemeVars = {}
  for (const name of ARTIFACT_THEME_VAR_NAMES) {
    const value = styles.getPropertyValue(name).trim()
    if (value) vars[name] = value
  }
  return vars
}

export function SandboxedArtifactFrame({
  artifactId,
  fileName,
  title = 'Artifact preview',
  className,
  themeVars,
  shieldClicks = false,
  onInteract,
}: SandboxedArtifactFrameProps) {
  const [html, setHtml] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let active = true
    setHtml(null)
    setError(null)
    getArtifactFile(artifactId, fileName)
      .then((text) => {
        if (active) setHtml(text)
      })
      .catch((err: unknown) => {
        if (active) setError(err instanceof Error ? err.message : 'Failed to load artifact')
      })
    return () => {
      active = false
    }
  }, [artifactId, fileName])

  const srcDoc = useMemo(() => {
    if (html === null) return ''
    return buildArtifactSrcDoc(html, themeVars ?? readArtifactThemeVars())
  }, [html, themeVars])

  return (
    <div className={['relative h-full w-full', className].filter(Boolean).join(' ')} data-testid="sandboxed-artifact-frame">
      {error ? (
        <div role="alert" className="p-3 text-xs text-muted-foreground">
          {error}
        </div>
      ) : (
        <>
          <iframe
            // Out of the tab order when shielded: the keyboard must never land in the frame.
            tabIndex={shieldClicks ? -1 : undefined}
            title={title}
            sandbox="allow-scripts"
            srcDoc={srcDoc}
            className="h-full w-full border-0"
          />
          {shieldClicks && (
            // The shield: the same box as the frame, transparent, and the click's target.
            // It is never silent. A click on the prototype lands here, not on the frame, so
            // it has to be seen before it is understood: a pill sits on it and says what it
            // is. The pill is a span inside the one button (not a button of its own), so a
            // click on it is the shield's click and nothing else.
            <button
              type="button"
              aria-label="Interact with this prototype (arrow keys and Esc pause while you do)"
              data-testid="artifact-frame-shield"
              onClick={onInteract}
              className="absolute inset-0 cursor-pointer border-0 bg-transparent"
            >
              <span
                aria-hidden="true"
                data-testid="artifact-frame-shield-pill"
                className="pointer-events-none absolute left-1/2 flex max-w-[calc(100%-24px)] -translate-x-1/2 items-center gap-2 whitespace-nowrap rounded-md border border-[var(--line-strong)] bg-popover px-3 py-1.5 text-[11.5px] text-foreground shadow-[var(--shadow-popover)] bottom-[calc(env(safe-area-inset-bottom,0px)+16px)]"
              >
                <span className="font-medium">Click to interact</span>
                <span aria-hidden="true" className="text-muted-foreground">
                  ·
                </span>
                <span className="truncate text-muted-foreground">←/→ step · Esc close</span>
              </span>
            </button>
          )}
        </>
      )}
    </div>
  )
}
