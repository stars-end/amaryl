/**
 * Offline HTML prototype viewer.
 *
 * The artifact bytes are fetched through the authenticated `/api/artifacts`
 * client and mounted as `srcdoc` inside an iframe whose sandbox is exactly
 * `allow-scripts`: opaque origin, no same-origin, top navigation, popups,
 * forms, or downloads. The srcDoc builder puts the CSP meta first in head and
 * embeds only this artifact's HTML plus the allowlisted theme variables.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { getArtifactFile } from '../../api'
import { ARTIFACT_THEME_VAR_NAMES, buildArtifactSrcDoc, type ArtifactThemeVars } from '../../lib/artifactSrcDoc'
import { ANNOTATE_TOGGLE_TYPE, parseAnnotatePickEvent, type HtmlAnnotatePick } from '../../lib/annotationMessages'
import {
  ARTIFACT_HELLO_TYPE,
  createArtifactDraftRateLimiter,
  parseArtifactDraftEvent,
  parseArtifactMessageEvent,
  sha256Text,
  type ArtifactDraft,
  type ArtifactError,
} from '../../lib/artifactMessages'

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
  /**
   * Annotate mode: tell the parent-owned shim inside the srcDoc to outline and
   * swallow clicks, and accept a strict pick only from this frame's window.
   * Off by default; the sandbox stays `allow-scripts` alone.
   */
  annotate?: boolean
  onAnnotatePick?: (pick: HtmlAnnotatePick) => void
  /**
   * A runtime error, `console.error`, an unhandled rejection or a CSP violation
   * raised inside the frame. Always on: a prototype that throws used to fail in
   * silence, because nothing outside an opaque frame can see in. The report was
   * accepted only from this frame's own window and only naming the sha of the
   * text this frame was built from, so it cannot be forged from elsewhere.
   */
  onArtifactError?: (error: ArtifactError) => void
  /**
   * A draft the artifact handed to `window.amaryl.sendDraft(payload)`: text
   * only, accepted only from this frame's own window naming the sha it was
   * built from, and rate-limited. The parent queues it as an unsent draft in
   * the owning session's composer; nothing is ever sent.
   */
  onArtifactDraft?: (draft: ArtifactDraft) => void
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
  annotate = false,
  onAnnotatePick,
  onArtifactError,
  onArtifactDraft,
}: SandboxedArtifactFrameProps) {
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const draftLimiterRef = useRef(createArtifactDraftRateLimiter())
  const [html, setHtml] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  // The sha of the text that runs, in the store's shape. It is what the frame
  // names in every message and what the parent checks it against; it is hashed
  // here from the fetched bytes, not read off a listing, so it cannot disagree
  // with the document. Null until the text has arrived and been hashed.
  const [artifactSha, setArtifactSha] = useState<string | null>(null)
  useEffect(() => {
    let active = true
    setHtml(null)
    setError(null)
    setArtifactSha(null)
    draftLimiterRef.current.reset()
    getArtifactFile(artifactId, fileName)
      .then(async (text) => {
        const sha = await sha256Text(text)
        if (active) {
          setHtml(text)
          setArtifactSha(sha)
        }
      })
      .catch((err: unknown) => {
        if (active) setError(err instanceof Error ? err.message : 'Failed to load artifact')
      })
    return () => {
      active = false
    }
  }, [artifactId, fileName])

  const srcDoc = useMemo(() => {
    if (html === null || artifactSha === null) return ''
    return buildArtifactSrcDoc(html, themeVars ?? readArtifactThemeVars(), artifactSha)
  }, [html, artifactSha, themeVars])

  // A frame report is untrusted input, and this listener is on whatever mode the
  // frame is in: accept only a message whose source is this frame's own window,
  // that names the sha this frame was built from, and that passes the strict
  // validator. It is installed before the frame can load (srcDoc stays empty
  // until the sha is ready, and the listener depends on the sha), so no report
  // is missed; and the frame re-posts on hello besides.
  useEffect(() => {
    if (typeof onArtifactError !== 'function') return
    const handleMessage = (event: MessageEvent) => {
      const frame = iframeRef.current
      if (!frame || !artifactSha) return
      const report = parseArtifactMessageEvent(event.source, event.data, frame.contentWindow, artifactSha)
      if (report) onArtifactError(report)
    }
    window.addEventListener('message', handleMessage)
    return () => window.removeEventListener('message', handleMessage)
  }, [artifactSha, onArtifactError])

  // A draft is untrusted input too, and this listener is on whatever mode the
  // frame is in: accept only a draft whose source is this frame's own window,
  // that names the sha this frame was built from, and that passes the strict
  // payload rules; then apply the per-frame burst limit before handing it on.
  useEffect(() => {
    if (typeof onArtifactDraft !== 'function') return
    const handleMessage = (event: MessageEvent) => {
      const frame = iframeRef.current
      if (!frame || !artifactSha) return
      const draft = parseArtifactDraftEvent(event.source, event.data, frame.contentWindow, artifactSha)
      if (!draft) return
      if (!draftLimiterRef.current.allow()) return
      onArtifactDraft(draft)
    }
    window.addEventListener('message', handleMessage)
    return () => window.removeEventListener('message', handleMessage)
  }, [artifactSha, onArtifactDraft])

  // Toggle the shim as soon as the document (re)loads or the mode changes. The
  // frame is opaque, so the target origin is '*': the message carries only the
  // boolean mode, and only that frame's contentWindow receives it.
  useEffect(() => {
    const frame = iframeRef.current
    if (frame?.contentWindow) {
      frame.contentWindow.postMessage({ type: ANNOTATE_TOGGLE_TYPE, on: annotate }, '*')
    }
  }, [annotate, srcDoc])

  // A pick is untrusted input: accept only messages whose source is this
  // frame's own window and whose payload passes the strict validator.
  useEffect(() => {
    if (!annotate || typeof onAnnotatePick !== 'function') return
    const handleMessage = (event: MessageEvent) => {
      const frame = iframeRef.current
      const pick = frame ? parseAnnotatePickEvent(event.source, event.data, frame.contentWindow) : null
      if (pick) onAnnotatePick(pick)
    }
    window.addEventListener('message', handleMessage)
    return () => window.removeEventListener('message', handleMessage)
  }, [annotate, onAnnotatePick])

  const onLoad = () => {
    const frame = iframeRef.current
    if (frame?.contentWindow) {
      // Hello: the parent is listening. The frame answers by re-posting what it
      // has reported so far, in case its first script threw before this moment.
      frame.contentWindow.postMessage({ type: ARTIFACT_HELLO_TYPE }, '*')
      frame.contentWindow.postMessage({ type: ANNOTATE_TOGGLE_TYPE, on: annotate }, '*')
    }
  }

  return (
    <div className={['relative h-full w-full', className].filter(Boolean).join(' ')} data-testid="sandboxed-artifact-frame">
      {error ? (
        <div role="alert" className="p-3 text-xs text-muted-foreground">
          {error}
        </div>
      ) : (
        <>
          <iframe
            ref={iframeRef}
            // Out of the tab order when shielded: the keyboard must never land in the frame.
            tabIndex={shieldClicks ? -1 : undefined}
            title={title}
            sandbox="allow-scripts"
            srcDoc={srcDoc}
            onLoad={onLoad}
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
