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
        <iframe
          title={title}
          sandbox="allow-scripts"
          srcDoc={srcDoc}
          className="h-full w-full border-0"
        />
      )}
    </div>
  )
}
